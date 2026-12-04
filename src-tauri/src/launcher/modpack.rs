use crate::launcher::config::LauncherConfig;
use crate::launcher::instance::{self, Instance};
use crate::launcher::progress::{emit_progress, InstallProgress};
use futures_util::StreamExt;
use serde::Serialize;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use tauri::AppHandle;
use tokio::fs;
use tokio::io::AsyncWriteExt;

#[derive(Debug, Serialize, Clone)]
pub struct ImportResult {
    pub instance: Instance,
    /// Files the pack referenced that could not be fetched automatically.
    pub skipped: Vec<String>,
    /// Human readable note shown after the import, e.g. about CurseForge keys.
    pub note: String,
}

/// Per-import choices the user made in the UI.
#[derive(Debug, Clone, Default)]
pub struct ImportOptions {
    pub install_client_mod: bool,
    pub install_cosmetica: bool,
    /// An existing instance to add the pack to, by id; None makes a new one.
    pub target: Option<String>,
    /// The entries (PackEntry::key) to take; None takes everything.
    pub selected: Option<std::collections::HashSet<String>>,
    /// Whether the pack's own settings come along: its config files, options
    /// and everything else in the overrides that is not a mod, resource pack
    /// or shader. Always on for a new instance made from the pack.
    pub with_settings: bool,
}

impl ImportOptions {
    /// Whether the entry with this key was chosen.
    fn wants(&self, key: &str) -> bool {
        self.selected.as_ref().is_none_or(|s| s.contains(key))
    }
}

/// One thing in a pack the player can take or leave.
#[derive(Debug, Serialize, Clone)]
pub struct PackEntry {
    /// What import_modpack's selection names it by.
    pub key: String,
    pub name: String,
    /// mod, resourcepack, shader or other.
    pub kind: String,
    /// Bundled in the pack's own files rather than downloaded.
    pub bundled: bool,
}

/// What a pack holds, read without installing anything.
#[derive(Debug, Serialize, Clone)]
pub struct PackPreview {
    /// modrinth, curseforge, norisk or spc.
    pub format: String,
    pub name: String,
    pub mc_version: String,
    pub loader: String,
    pub loader_version: String,
    pub entries: Vec<PackEntry>,
    /// Files beyond mods, resource packs and shaders: configs, options.
    pub settings_files: u32,
    /// False where the pack can only be taken whole (a Space Client .spc).
    pub selectable: bool,
}

/// The content folder a path inside a pack's files lands in, if any.
fn content_kind(rel: &str) -> Option<&'static str> {
    let rel = rel.replace('\\', "/");
    if rel.starts_with("mods/") { Some("mod") }
    else if rel.starts_with("resourcepacks/") { Some("resourcepack") }
    else if rel.starts_with("shaderpacks/") { Some("shader") }
    else { None }
}

/// The new instance a pack makes, or the existing one it is added to.
/// Adding to an instance of another Minecraft version or loader is allowed -
/// the player chose it - but said in the note, since the mods may not load.
#[allow(clippy::too_many_arguments)]
fn target_instance(
    cfg: &LauncherConfig,
    opts: &ImportOptions,
    name: String,
    mc_version: String,
    loader: String,
    loader_version: String,
    ram_mb: u32,
    parent_path: String,
    note: &mut String,
) -> anyhow::Result<(Instance, bool)> {
    if let Some(id) = &opts.target {
        let inst = instance::get(id).ok_or_else(|| anyhow::anyhow!("The chosen instance no longer exists."))?;
        if inst.mc_version != mc_version || (inst.loader != loader && loader != "vanilla") {
            note.push_str(&format!(
                "The pack is for {} {} and {} is {} {}: some mods may not load. ",
                loader, mc_version, inst.name, inst.loader, inst.mc_version
            ));
        }
        return Ok((inst, false));
    }
    let inst = instance::create(cfg, name, mc_version, loader, loader_version, ram_mb, parent_path,
        opts.install_client_mod)?;
    Ok((inst, true))
}

/// Adds manifest entries to an instance's own, replacing any for the same file.
fn merge_manifest(inst: &Instance, entries: &[crate::launcher::mods::InstalledMod]) {
    let mut all = crate::launcher::mods::load_manifest(inst);
    all.retain(|m| !entries.iter().any(|e| e.filename == m.filename
        || (!e.project_id.is_empty() && e.project_id == m.project_id)));
    all.extend(entries.iter().cloned());
    crate::launcher::mods::write_manifest(inst, &all).ok();
}

/// Reads a pack and says what is in it, installing nothing.
pub fn preview(archive_path: &str) -> anyhow::Result<PackPreview> {
    let file = std::fs::File::open(archive_path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|_| anyhow::anyhow!("This file is not a readable archive."))?;

    // Content bundled in the overrides, and how many other files come along
    let overrides_of = |archive: &mut zip::ZipArchive<std::fs::File>, prefixes: &[&str]| {
        let mut entries = Vec::new();
        let mut settings = 0u32;
        for i in 0..archive.len() {
            let Ok(entry) = archive.by_index(i) else { continue };
            let name = entry.name().to_string();
            if name.ends_with('/') || entry.is_dir() { continue; }
            let Some(prefix) = prefixes.iter().find(|p| name.starts_with(**p)) else { continue };
            let rel = name[prefix.len()..].to_string();
            if rel.is_empty() { continue; }
            match content_kind(&rel) {
                Some(kind) => entries.push(PackEntry {
                    key: format!("ovr:{rel}"),
                    name: rel.rsplit('/').next().unwrap_or(&rel).to_string(),
                    kind: kind.into(),
                    bundled: true,
                }),
                None => settings += 1,
            }
        }
        (entries, settings)
    };

    if archive.by_name(crate::launcher::export::SPC_INDEX).is_ok() {
        let raw = read_zip_entry(&mut archive, crate::launcher::export::SPC_INDEX).unwrap_or_default();
        let index: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        let s = |k: &str| index.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        return Ok(PackPreview {
            format: "spc".into(), name: s("name"), mc_version: s("mc_version"), loader: s("loader"),
            loader_version: s("loader_version"), entries: vec![], settings_files: 0, selectable: false,
        });
    }

    if let Some(raw) = read_zip_entry(&mut archive, "modrinth.index.json") {
        let index: serde_json::Value = serde_json::from_slice(&raw)?;
        let deps = index.get("dependencies").cloned().unwrap_or(serde_json::Value::Null);
        let (loader, loader_version) = loader_from_mrpack(&deps);
        let mut entries: Vec<PackEntry> = index.get("files").and_then(|v| v.as_array()).into_iter().flatten()
            .filter(|f| f.pointer("/env/client").and_then(|v| v.as_str()) != Some("unsupported"))
            .filter_map(|f| {
                let path = f.get("path")?.as_str()?.to_string();
                Some(PackEntry {
                    key: format!("file:{path}"),
                    name: path.rsplit('/').next().unwrap_or(&path).to_string(),
                    kind: content_kind(&path).unwrap_or("other").into(),
                    bundled: false,
                })
            })
            .collect();
        let (bundled, settings) = overrides_of(&mut archive, &["overrides/", "client-overrides/"]);
        entries.extend(bundled);
        return Ok(PackPreview {
            format: "modrinth".into(),
            name: index.get("name").and_then(|v| v.as_str()).unwrap_or("Imported pack").into(),
            mc_version: deps.get("minecraft").and_then(|v| v.as_str()).unwrap_or_default().into(),
            loader, loader_version, entries, settings_files: settings, selectable: true,
        });
    }

    if let Some(raw) = read_zip_entry(&mut archive, "profile.json") {
        let profile: serde_json::Value = serde_json::from_slice(&raw)?;
        let s = |k: &str| profile.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let mut entries: Vec<PackEntry> = profile.get("mods").and_then(|v| v.as_array()).into_iter().flatten()
            .filter_map(|m| {
                let file = m.pointer("/source/file_name")?.as_str()?.to_string();
                let name = m.get("display_name").and_then(|v| v.as_str()).unwrap_or(&file).to_string();
                Some(PackEntry {
                    key: format!("nr:{file}"),
                    name,
                    kind: if file.ends_with(".jar") { "mod".into() } else { "resourcepack".into() },
                    bundled: false,
                })
            })
            .collect();
        let (bundled, settings) = overrides_of(&mut archive, &["overrides/"]);
        entries.extend(bundled);
        return Ok(PackPreview {
            format: "norisk".into(), name: s("name"), mc_version: s("game_version"),
            loader: if s("loader").is_empty() { "vanilla".into() } else { s("loader") },
            loader_version: s("loader_version"), entries, settings_files: settings, selectable: true,
        });
    }

    if let Some(raw) = read_zip_entry(&mut archive, "manifest.json") {
        let manifest: serde_json::Value = serde_json::from_slice(&raw)?;
        let loader_id = manifest.pointer("/minecraft/modLoaders").and_then(|v| v.as_array())
            .and_then(|a| a.iter().find(|l| l.get("primary").and_then(|p| p.as_bool()).unwrap_or(false)).or_else(|| a.first()))
            .and_then(|l| l.get("id")).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let (loader, loader_version) = loader_from_curseforge(&loader_id);
        let overrides = format!("{}/", manifest.get("overrides").and_then(|v| v.as_str()).unwrap_or("overrides"));
        let (bundled, settings) = overrides_of(&mut archive, &[overrides.as_str()]);
        // The listed mods need the CurseForge API to download (see
        // import_curseforge): only what the pack bundles can be chosen
        return Ok(PackPreview {
            format: "curseforge".into(),
            name: manifest.get("name").and_then(|v| v.as_str()).unwrap_or("Imported pack").into(),
            mc_version: manifest.pointer("/minecraft/version").and_then(|v| v.as_str()).unwrap_or_default().into(),
            loader, loader_version, entries: bundled, settings_files: settings, selectable: true,
        });
    }

    anyhow::bail!("Unrecognised modpack. Expected a Space Client .spc, a Modrinth .mrpack, a NoRisk .noriskpack/.nrc, or a CurseForge .zip with a manifest.json.")
}


fn http() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent("Finanzinstitut/SpaceClient/0.1")
        .build()?)
}

/// Rejects absolute paths and anything containing "..", so a malicious archive
/// cannot write outside the instance folder.
fn safe_relative(path: &str) -> Option<PathBuf> {
    let p = PathBuf::from(path.replace('\\', "/"));
    if p.is_absolute() {
        return None;
    }
    for c in p.components() {
        match c {
            Component::Normal(_) => {}
            _ => return None,
        }
    }
    Some(p)
}

fn read_zip_entry(archive: &mut zip::ZipArchive<std::fs::File>, name: &str) -> Option<Vec<u8>> {
    let mut entry = archive.by_name(name).ok()?;
    let mut buf = Vec::new();
    entry.read_to_end(&mut buf).ok()?;
    Some(buf)
}

/// Copies the pack's overrides into the instance's .minecraft folder.
/// `client-overrides` wins over plain `overrides`, matching the mrpack spec.
fn extract_overrides(
    archive: &mut zip::ZipArchive<std::fs::File>,
    game_dir: &Path,
    prefixes: &[&str],
) -> anyhow::Result<u32> {
    extract_overrides_chosen(archive, game_dir, prefixes, &ImportOptions {
        with_settings: true,
        ..Default::default()
    })
}

/// The same, keeping only what the player chose: bundled mods, resource
/// packs and shaders by their entry, everything else with the settings.
fn extract_overrides_chosen(
    archive: &mut zip::ZipArchive<std::fs::File>,
    game_dir: &Path,
    prefixes: &[&str],
    opts: &ImportOptions,
) -> anyhow::Result<u32> {
    let mut count = 0;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let name = entry.name().to_string();

        // Directory entries carry no payload. Some packers write them without
        // a trailing slash, and `mods` or `config` then collided with the
        // folders the instance already has - `fs::write` onto a directory is an
        // error, and it took the whole import down with it.
        if name.ends_with('/') || entry.is_dir() {
            continue;
        }
        let Some(prefix) = prefixes.iter().find(|p| name.starts_with(**p)) else {
            continue;
        };
        let rel = &name[prefix.len()..];
        if rel.is_empty() {
            continue;
        }
        let taken = match content_kind(rel) {
            Some(_) => opts.wants(&format!("ovr:{rel}")),
            None => opts.with_settings,
        };
        if !taken {
            continue;
        }
        let Some(rel_path) = safe_relative(rel) else {
            continue;
        };
        let dest = game_dir.join(rel_path);
        if dest.is_dir() {
            continue;
        }
        let mut buf = Vec::new();
        if entry.read_to_end(&mut buf).is_err() {
            continue;
        }

        // One unreadable or unwritable override is not worth failing the
        // import over - the pack is still perfectly usable without it.
        let written = dest
            .parent()
            .map(std::fs::create_dir_all)
            .transpose()
            .and_then(|_| std::fs::write(&dest, buf));
        if written.is_ok() {
            count += 1;
        } else {
            eprintln!("Skipping override {}", name);
        }
    }
    Ok(count)
}

/// Pulls the project and version id out of a Modrinth CDN link.
///
/// mrpack entries address their files by path, not by project, so an imported
/// pack used to be invisible to the manifest: no update checks, no icons, no
/// dependency resolution, and removing a mod left the manifest untouched.
/// The download URL carries both ids, so they can be recovered for free:
/// `https://cdn.modrinth.com/data/<PROJECT>/versions/<VERSION>/<file>`
fn ids_from_cdn_url(url: &str) -> Option<(String, String)> {
    let rest = url.split("cdn.modrinth.com/data/").nth(1)?;
    let mut parts = rest.split('/');
    let project = parts.next()?;
    if parts.next()? != "versions" {
        return None;
    }
    let version = parts.next()?;
    if project.is_empty() || version.is_empty() {
        return None;
    }
    Some((project.to_string(), version.to_string()))
}

/// Which content folder a mrpack path lands in. The path is authoritative here,
/// so no API lookup is needed.
fn type_from_path(path: &str) -> &'static str {
    let p = path.replace('\\', "/");
    if p.starts_with("resourcepacks/") {
        "resourcepack"
    } else if p.starts_with("shaderpacks/") {
        "shader"
    } else {
        "mod"
    }
}

/// Maps a mrpack dependency block onto our loader names.
fn loader_from_mrpack(deps: &serde_json::Value) -> (String, String) {
    for (key, loader) in [
        ("fabric-loader", "fabric"),
        ("quilt-loader", "quilt"),
        ("neoforge", "neoforge"),
        ("forge", "forge"),
    ] {
        if let Some(v) = deps.get(key).and_then(|v| v.as_str()) {
            return (loader.to_string(), v.to_string());
        }
    }
    ("vanilla".to_string(), String::new())
}

/// CurseForge writes loader ids like "fabric-0.16.9" or "neoforge-21.1.66".
fn loader_from_curseforge(id: &str) -> (String, String) {
    let (name, version) = match id.split_once('-') {
        Some((n, v)) => (n, v.to_string()),
        None => (id, String::new()),
    };
    let loader = match name {
        "fabric" => "fabric",
        "quilt" => "quilt",
        "neoforge" => "neoforge",
        "forge" => "forge",
        _ => "vanilla",
    };
    (loader.to_string(), version)
}

/// Downloads the file list of a Modrinth pack into the instance.
///
/// Returns the files that could not be fetched, plus manifest entries for
/// everything that landed, so the pack takes part in update checks, icon
/// lookups, dependency resolution and removal like anything else.
async fn download_mrpack_files(
    app: &AppHandle,
    game_dir: &Path,
    files: &[serde_json::Value],
) -> (Vec<String>, Vec<crate::launcher::mods::InstalledMod>) {
    let total = files.len() as u64;
    let done = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let skipped = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let installed = std::sync::Arc::new(std::sync::Mutex::new(Vec::<
        crate::launcher::mods::InstalledMod,
    >::new()));

    futures_util::stream::iter(files.iter().cloned())
        .for_each_concurrent(6, |file| {
            let game_dir = game_dir.to_path_buf();
            let done = done.clone();
            let skipped = skipped.clone();
            let installed = installed.clone();
            async move {
                let path = file.get("path").and_then(|v| v.as_str()).unwrap_or_default();

                // Server-only files have no place in a client instance.
                if file.pointer("/env/client").and_then(|v| v.as_str()) == Some("unsupported") {
                    done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return;
                }

                let Some(rel) = safe_relative(path) else {
                    skipped.lock().unwrap().push(path.to_string());
                    done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return;
                };

                let url = file
                    .get("downloads")
                    .and_then(|d| d.as_array())
                    .and_then(|a| a.first())
                    .and_then(|u| u.as_str())
                    .unwrap_or_default()
                    .to_string();

                if url.is_empty() {
                    skipped.lock().unwrap().push(path.to_string());
                    done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return;
                }

                let dest = game_dir.join(&rel);
                let result = async {
                    if let Some(parent) = dest.parent() {
                        fs::create_dir_all(parent).await?;
                    }
                    let bytes = http()?.get(&url).send().await?.error_for_status()?.bytes().await?;
                    let mut f = fs::File::create(&dest).await?;
                    f.write_all(&bytes).await?;
                    f.flush().await?;
                    Ok::<(), anyhow::Error>(())
                }
                .await;

                match result {
                    Ok(_) => {
                        let filename = rel
                            .file_name()
                            .map(|n| n.to_string_lossy().to_string())
                            .unwrap_or_default();
                        if let Some((project_id, version_id)) = ids_from_cdn_url(&url) {
                            installed.lock().unwrap().push(
                                crate::launcher::mods::InstalledMod {
                                    project_id,
                                    version_id,
                                    title: filename.clone(),
                                    filename,
                                    version_number: String::new(),
                                    project_type: type_from_path(path).to_string(),
                                    icon_url: String::new(),
                                    enabled: true,
                                },
                            );
                        }
                    }
                    Err(e) => {
                        eprintln!("mrpack file failed ({}): {}", path, e);
                        skipped.lock().unwrap().push(path.to_string());
                    }
                }

                let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                emit_progress(app, InstallProgress {
                    stage: "modpack".into(),
                    current: n,
                    total,
                    file: path.to_string(),
                });
            }
        })
        .await;

    let out_skipped = skipped.lock().unwrap().clone();
    let out_installed = installed.lock().unwrap().clone();
    (out_skipped, out_installed)
}

/// Shared tail of every import: pull in any required dependency the pack did
/// not ship, then add the Space Client mod and, if wanted, Cosmetica.
async fn finish_import(
    app: &AppHandle,
    inst: &Instance,
    want_cosmetica: bool,
    note: &mut String,
) {
    match crate::launcher::mods::install_missing_dependencies(app, &inst.id).await {
        Ok(added) if !added.is_empty() => {
            note.push_str(&format!(
                "{} missing dependency mod(s) were added automatically. ",
                added.len()
            ));
        }
        Ok(_) => {}
        Err(e) => eprintln!("Dependency resolution after import failed: {}", e),
    }

    let extras = crate::launcher::clientmod::install_extras(app, inst, want_cosmetica).await;
    for n in extras.notes {
        note.push_str(&n);
        note.push(' ');
    }
}

/// Imports a modpack archive and returns the instance it created.
pub async fn import_modpack(
    app: &AppHandle,
    cfg: &LauncherConfig,
    archive_path: String,
    parent_path: String,
    opts: ImportOptions,
) -> anyhow::Result<ImportResult> {
    let path = PathBuf::from(&archive_path);
    if !path.exists() {
        anyhow::bail!("File not found: {}", archive_path);
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    emit_progress(app, InstallProgress {
        stage: "modpack".into(),
        current: 0,
        total: 1,
        file: path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
    });

    let file = std::fs::File::open(&path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|_| anyhow::anyhow!("This file is not a readable archive."))?;

    // Which index file is present tells us what kind of pack this is,
    // which is more reliable than trusting the extension alone.
    let has_modrinth = archive.by_name("modrinth.index.json").is_ok();
    let has_curseforge = archive.by_name("manifest.json").is_ok();
    let has_norisk = archive.by_name("profile.json").is_ok();
    let has_spc = archive.by_name(crate::launcher::export::SPC_INDEX).is_ok();

    match ext.as_str() {
        _ if has_spc && opts.target.is_some() => anyhow::bail!(
            "A Space Client pack is a whole instance and can only be imported as a new one."
        ),
        _ if has_spc => import_spc(app, cfg, &mut archive, parent_path, opts).await,
        _ if has_modrinth => import_modrinth(app, cfg, &mut archive, parent_path, opts).await,
        _ if has_norisk => import_norisk(app, cfg, &mut archive, parent_path, opts).await,
        _ if has_curseforge => import_curseforge(app, cfg, &mut archive, parent_path, opts).await,
        _ => anyhow::bail!(
            "Unrecognised modpack. Expected a Space Client .spc, a Modrinth .mrpack, a NoRisk .noriskpack/.nrc, or a CurseForge .zip with a manifest.json."
        ),
    }
}

/// A Space Client pack: the instance as it was, files and all, so nothing has
/// to be downloaded except the game itself.
async fn import_spc(
    app: &AppHandle,
    cfg: &LauncherConfig,
    archive: &mut zip::ZipArchive<std::fs::File>,
    parent_path: String,
    opts: ImportOptions,
) -> anyhow::Result<ImportResult> {
    use crate::launcher::export::{SPC_FILES, SPC_FORMAT, SPC_INDEX};

    let raw = read_zip_entry(archive, SPC_INDEX)
        .ok_or_else(|| anyhow::anyhow!("{} is missing", SPC_INDEX))?;
    let index: serde_json::Value = serde_json::from_slice(&raw)?;

    let format = index.get("format").and_then(|v| v.as_u64()).unwrap_or(0);
    if format == 0 || format > SPC_FORMAT as u64 {
        anyhow::bail!("This pack was made by a newer Space Client. Update the launcher to import it.");
    }
    let text = |key: &str| index.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string();

    let mc_version = text("mc_version");
    if mc_version.is_empty() {
        anyhow::bail!("The pack does not say which Minecraft version it needs.");
    }
    let name = Some(text("name")).filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "Imported pack".into());
    let loader = Some(text("loader")).filter(|l| !l.is_empty()).unwrap_or_else(|| "vanilla".into());
    let ram_mb = index
        .get("ram_mb")
        .and_then(|v| v.as_u64())
        .map(|v| v as u32)
        .filter(|v| *v >= 512)
        .unwrap_or(cfg.max_ram_mb);

    let inst = instance::create(
        cfg,
        name,
        mc_version,
        loader,
        text("loader_version"),
        ram_mb,
        parent_path,
        opts.install_client_mod,
    )?;

    let game_dir = inst.game_dir();
    std::fs::create_dir_all(&game_dir)?;
    let count = extract_overrides(archive, &game_dir, &[SPC_FILES])?;

    // The launcher's record of which file is which project, kept for the files
    // that actually arrived, so updates and icons work straight away.
    if let Some(raw) = read_zip_entry(archive, "modrinth.json") {
        if let Ok(list) = serde_json::from_slice::<Vec<crate::launcher::mods::InstalledMod>>(&raw) {
            let kept: Vec<_> = list
                .into_iter()
                .filter(|m| {
                    let dir = inst.content_dir(&m.project_type);
                    dir.join(&m.filename).exists()
                        || dir.join(format!("{}.disabled", m.filename)).exists()
                })
                .collect();
            crate::launcher::mods::write_manifest(&inst, &kept).ok();
        }
    }

    let mut note = String::new();
    if count == 0 {
        note.push_str("The pack carried no files. ");
    }
    finish_import(app, &inst, opts.install_cosmetica, &mut note).await;

    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });

    Ok(ImportResult { instance: inst, skipped: Vec::new(), note })
}

async fn import_modrinth(
    app: &AppHandle,
    cfg: &LauncherConfig,
    archive: &mut zip::ZipArchive<std::fs::File>,
    parent_path: String,
    opts: ImportOptions,
) -> anyhow::Result<ImportResult> {
    let raw = read_zip_entry(archive, "modrinth.index.json")
        .ok_or_else(|| anyhow::anyhow!("modrinth.index.json is missing"))?;
    let index: serde_json::Value = serde_json::from_slice(&raw)?;

    let name = index
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Imported pack")
        .to_string();
    let deps = index
        .get("dependencies")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let mc_version = deps
        .get("minecraft")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("The pack does not say which Minecraft version it needs."))?
        .to_string();
    let (loader, loader_version) = loader_from_mrpack(&deps);

    let mut note = String::new();
    let (inst, _new) = target_instance(cfg, &opts, name, mc_version, loader, loader_version,
        cfg.max_ram_mb, parent_path, &mut note)?;

    let game_dir = inst.game_dir();
    std::fs::create_dir_all(&game_dir)?;

    // Overrides first, so pack files can replace them if they overlap.
    extract_overrides_chosen(archive, &game_dir, &["overrides/", "client-overrides/"], &opts)?;

    let empty = vec![];
    let files: Vec<serde_json::Value> = index.get("files").and_then(|v| v.as_array()).unwrap_or(&empty)
        .iter()
        .filter(|f| {
            let path = f.get("path").and_then(|v| v.as_str()).unwrap_or_default();
            opts.wants(&format!("file:{path}"))
        })
        .cloned()
        .collect();
    let (skipped, entries) = download_mrpack_files(app, &game_dir, &files).await;

    // Register what landed. The ids come out of the CDN links, so an imported
    // pack is a first-class citizen: update checks, icons, repair and removal
    // all work on it.
    merge_manifest(&inst, &entries);

    if !skipped.is_empty() {
        note.push_str(&format!("{} file(s) could not be downloaded. ", skipped.len()));
    }

    finish_import(app, &inst, opts.install_cosmetica, &mut note).await;

    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });

    Ok(ImportResult { instance: inst, skipped, note })
}

async fn import_curseforge(
    app: &AppHandle,
    cfg: &LauncherConfig,
    archive: &mut zip::ZipArchive<std::fs::File>,
    parent_path: String,
    opts: ImportOptions,
) -> anyhow::Result<ImportResult> {
    let raw = read_zip_entry(archive, "manifest.json")
        .ok_or_else(|| anyhow::anyhow!("manifest.json is missing"))?;
    let manifest: serde_json::Value = serde_json::from_slice(&raw)?;

    let name = manifest
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Imported pack")
        .to_string();
    let mc_version = manifest
        .pointer("/minecraft/version")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("The pack does not say which Minecraft version it needs."))?
        .to_string();

    let loader_id = manifest
        .pointer("/minecraft/modLoaders")
        .and_then(|v| v.as_array())
        .and_then(|a| {
            a.iter()
                .find(|l| l.get("primary").and_then(|p| p.as_bool()).unwrap_or(false))
                .or_else(|| a.first())
        })
        .and_then(|l| l.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let (loader, loader_version) = loader_from_curseforge(&loader_id);

    let mut note = String::new();
    let (inst, _new) = target_instance(cfg, &opts, name, mc_version, loader, loader_version,
        cfg.max_ram_mb, parent_path, &mut note)?;

    let game_dir = inst.game_dir();
    std::fs::create_dir_all(&game_dir)?;

    // CurseForge packs name their override folder in the manifest.
    let overrides_name = manifest
        .get("overrides")
        .and_then(|v| v.as_str())
        .unwrap_or("overrides")
        .to_string();
    let prefix = format!("{}/", overrides_name);
    extract_overrides_chosen(archive, &game_dir, &[prefix.as_str()], &opts)?;

    // The mod list only contains numeric project/file ids. Turning those into
    // download URLs requires the CurseForge API, which needs a personal key we
    // do not have - so those mods are listed as skipped rather than silently
    // producing a broken instance.
    let skipped: Vec<String> = manifest
        .get("files")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|f| {
                    format!(
                        "projectID {} / fileID {}",
                        f.get("projectID").and_then(|v| v.as_u64()).unwrap_or(0),
                        f.get("fileID").and_then(|v| v.as_u64()).unwrap_or(0)
                    )
                })
                .collect()
        })
        .unwrap_or_default();

    if !skipped.is_empty() {
        note.push_str(&format!(
            "Config files and overrides were imported, but the {} mod(s) listed in the manifest need the CurseForge API, which requires a personal API key. Add them manually or via the Modrinth browser for now. ",
            skipped.len()
        ));
    }

    finish_import(app, &inst, opts.install_cosmetica, &mut note).await;

    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });

    Ok(ImportResult { instance: inst, skipped, note })
}

/// NoRisk packs (.noriskpack / .nrc) are ZIPs with a profile.json describing the
/// profile and an overrides/ folder. Every mod entry carries a ready-made
/// Modrinth download URL and SHA1, so no API lookup is needed to fetch them -
/// only to find out whether an entry is a mod, a resource pack or a shader,
/// since the profile does not record that.
async fn import_norisk(
    app: &AppHandle,
    cfg: &LauncherConfig,
    archive: &mut zip::ZipArchive<std::fs::File>,
    parent_path: String,
    opts: ImportOptions,
) -> anyhow::Result<ImportResult> {
    let raw = read_zip_entry(archive, "profile.json")
        .ok_or_else(|| anyhow::anyhow!("profile.json is missing"))?;
    let profile: serde_json::Value = serde_json::from_slice(&raw)?;

    let name = profile
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Imported pack")
        .to_string();
    let mc_version = profile
        .get("game_version")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("The profile does not say which Minecraft version it needs."))?
        .to_string();
    let loader = profile
        .get("loader")
        .and_then(|v| v.as_str())
        .unwrap_or("vanilla")
        .to_string();
    let loader_version = profile
        .get("loader_version")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    // The profile carries its own memory setting; fall back to our default.
    let ram_mb = profile
        .pointer("/settings/memory/max")
        .and_then(|v| v.as_u64())
        .map(|m| m as u32)
        .unwrap_or(cfg.max_ram_mb);

    let mut early_note = String::new();
    let (inst, new_instance) = target_instance(cfg, &opts, name, mc_version, loader, loader_version,
        ram_mb, parent_path, &mut early_note)?;

    let game_dir = inst.game_dir();
    std::fs::create_dir_all(&game_dir)?;
    extract_overrides_chosen(archive, &game_dir, &["overrides/"], &opts)?;

    let empty = vec![];
    let chosen: Vec<serde_json::Value> = profile.get("mods").and_then(|v| v.as_array()).unwrap_or(&empty)
        .iter()
        .filter(|m| {
            let file = m.pointer("/source/file_name").and_then(|v| v.as_str()).unwrap_or_default();
            opts.wants(&format!("nr:{file}"))
        })
        .cloned()
        .collect();
    let mods = &chosen;

    // One bulk lookup tells us which folder each project belongs in.
    let project_ids: Vec<String> = mods
        .iter()
        .filter_map(|m| m.pointer("/source/project_id").and_then(|v| v.as_str()))
        .map(String::from)
        .collect();
    let types = fetch_project_types(&project_ids).await;

    let total = mods.len() as u64;
    let done = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let skipped = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let installed = std::sync::Arc::new(std::sync::Mutex::new(Vec::<crate::launcher::mods::InstalledMod>::new()));

    futures_util::stream::iter(mods.iter().cloned())
        .for_each_concurrent(6, |m| {
            let inst = inst.clone();
            let types = types.clone();
            let done = done.clone();
            let skipped = skipped.clone();
            let installed = installed.clone();
            async move {
                let src = m.get("source").cloned().unwrap_or(serde_json::Value::Null);
                let file_name = src
                    .get("file_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let url = src
                    .get("download_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let project_id = src
                    .get("project_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let display = m
                    .get("display_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&file_name)
                    .to_string();

                if url.is_empty() || file_name.is_empty() {
                    skipped.lock().unwrap().push(display.clone());
                    done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return;
                }

                // Unknown projects fall back to the extension: jars are mods,
                // zips are far more often resource packs than shaders.
                let project_type = types
                    .get(&project_id)
                    .cloned()
                    .unwrap_or_else(|| {
                        if file_name.ends_with(".jar") { "mod".to_string() } else { "resourcepack".to_string() }
                    });

                // Disabled entries keep the launcher-wide .disabled convention,
                // so they stay in the folder without being loaded.
                let enabled = m.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                let target_name = if enabled {
                    file_name.clone()
                } else {
                    format!("{}.disabled", file_name)
                };

                let Some(rel) = safe_relative(&target_name) else {
                    skipped.lock().unwrap().push(display.clone());
                    done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return;
                };
                let dest = inst.content_dir(&project_type).join(rel);

                let result = async {
                    if let Some(parent) = dest.parent() {
                        fs::create_dir_all(parent).await?;
                    }
                    let bytes = http()?.get(&url).send().await?.error_for_status()?.bytes().await?;
                    let mut f = fs::File::create(&dest).await?;
                    f.write_all(&bytes).await?;
                    Ok::<(), anyhow::Error>(())
                }
                .await;

                match result {
                    Ok(_) => {
                        // The manifest always stores the plain name; whether a
                        // file is disabled is read back off disk. Storing
                        // "x.jar.disabled" here meant remove and update could
                        // never find the file again.
                        installed.lock().unwrap().push(crate::launcher::mods::InstalledMod {
                            project_id,
                            version_id: src
                                .get("version_id")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string(),
                            title: display.clone(),
                            filename: file_name.clone(),
                            version_number: m
                                .get("version")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string(),
                            project_type,
                            icon_url: String::new(),
                            enabled,
                        });
                    }
                    Err(_) => skipped.lock().unwrap().push(display.clone()),
                }

                let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                emit_progress(app, InstallProgress {
                    stage: "modpack".into(),
                    current: n,
                    total,
                    file: display,
                });
            }
        })
        .await;

    // Register everything so imported packs join the normal update checks.
    let entries = installed.lock().unwrap().clone();
    merge_manifest(&inst, &entries);

    // Packs pin exact versions, which are often not the ones this Minecraft
    // version and loader need - that is what makes Fabric refuse to start.
    // Repairing straight after the import puts every mod on a version that
    // actually fits, and parks the ones with no fit at all. Only for a new
    // instance: in one the player already has, it would move their own mods too.
    let repair = if new_instance {
        crate::launcher::mods::repair_instance(app, inst.id.clone()).await
    } else {
        Err(anyhow::anyhow!("not repaired"))
    };

    let mut skipped = skipped.lock().unwrap().clone();
    let mut note = early_note;
    if !skipped.is_empty() {
        note.push_str(&format!("{} item(s) could not be downloaded. ", skipped.len()));
    }

    if let Ok(report) = repair {
        if !report.replaced.is_empty() {
            note.push_str(&format!(
                "{} mod(s) were moved onto a version that fits this instance. ",
                report.replaced.len()
            ));
        }
        if !report.incompatible.is_empty() {
            note.push_str(&format!(
                "{} mod(s) have no version for Minecraft {} and were moved into the 'incompatible' folder so the game can still start. ",
                report.incompatible.len(),
                inst.mc_version
            ));
            skipped.extend(report.incompatible.clone());
        }
    }
    finish_import(app, &inst, opts.install_cosmetica, &mut note).await;

    if profile
        .pointer("/settings/custom_jvm_args")
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false)
    {
        note.push_str("The pack's custom JVM arguments were not imported - Space Client has no per-instance JVM argument field yet.");
    }

    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });

    Ok(ImportResult { instance: inst, skipped, note })
}

/// Asks Modrinth in bulk which project type each id is. Failures are not fatal:
/// the caller falls back to guessing from the file extension.
async fn fetch_project_types(ids: &[String]) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    let client = match http() {
        Ok(c) => c,
        Err(_) => return out,
    };

    // The bulk endpoint takes a JSON array; keep chunks small enough for the URL.
    for chunk in ids.chunks(50) {
        let unique: Vec<&String> = {
            let mut seen = std::collections::HashSet::new();
            chunk.iter().filter(|id| seen.insert((*id).clone())).collect()
        };
        let ids_json = match serde_json::to_string(&unique) {
            Ok(j) => j,
            Err(_) => continue,
        };

        let resp = client
            .get("https://api.modrinth.com/v2/projects")
            .query(&[("ids", ids_json.as_str())])
            .send()
            .await;

        let Ok(resp) = resp else { continue };
        let Ok(json) = resp.json::<serde_json::Value>().await else { continue };

        if let Some(arr) = json.as_array() {
            for p in arr {
                let id = p.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                let ptype = p
                    .get("project_type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("mod");
                if !id.is_empty() {
                    out.insert(id.to_string(), ptype.to_string());
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A small .mrpack: two downloaded files (one server-only), and overrides
    /// holding a bundled mod, a shader and a config file.
    fn sample_pack(dir: &Path) -> PathBuf {
        let path = dir.join("sample.mrpack");
        let file = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::FileOptions::default();
        let index = serde_json::json!({
            "formatVersion": 1, "game": "minecraft", "name": "Sample Pack",
            "dependencies": { "minecraft": "26.3", "fabric-loader": "0.19.5" },
            "files": [
                { "path": "mods/sodium.jar", "downloads": ["https://cdn.modrinth.com/data/AAA/versions/BBB/sodium.jar"] },
                { "path": "mods/server-only.jar", "env": { "client": "unsupported" }, "downloads": ["x"] },
                { "path": "resourcepacks/faithful.zip", "downloads": ["https://cdn.modrinth.com/data/CCC/versions/DDD/faithful.zip"] }
            ]
        });
        zip.start_file("modrinth.index.json", opts).unwrap();
        zip.write_all(index.to_string().as_bytes()).unwrap();
        for (name, body) in [
            ("overrides/mods/bundled.jar", "jar"),
            ("overrides/shaderpacks/complementary.zip", "shader"),
            ("overrides/config/sodium.json", "{}"),
        ] {
            zip.start_file(name, opts).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    #[test]
    fn preview_lists_what_a_pack_holds() {
        let dir = std::env::temp_dir().join(format!("sc-pack-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = preview(sample_pack(&dir).to_str().unwrap()).unwrap();
        assert_eq!(p.format, "modrinth");
        assert_eq!(p.name, "Sample Pack");
        assert_eq!((p.mc_version.as_str(), p.loader.as_str()), ("26.3", "fabric"));
        assert!(p.selectable);
        let keys: Vec<&str> = p.entries.iter().map(|e| e.key.as_str()).collect();
        assert_eq!(keys, [
            "file:mods/sodium.jar",
            "file:resourcepacks/faithful.zip",
            "ovr:mods/bundled.jar",
            "ovr:shaderpacks/complementary.zip",
        ]);
        let kinds: Vec<&str> = p.entries.iter().map(|e| e.kind.as_str()).collect();
        assert_eq!(kinds, ["mod", "resourcepack", "mod", "shader"]);
        assert_eq!(p.settings_files, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_chosen_overrides_are_unpacked() {
        let dir = std::env::temp_dir().join(format!("sc-pack-{}", uuid::Uuid::new_v4()));
        let game = dir.join("game");
        std::fs::create_dir_all(&game).unwrap();
        let path = sample_pack(&dir);
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&path).unwrap()).unwrap();

        // The shader only, without the pack's settings
        let opts = ImportOptions {
            selected: Some(["ovr:shaderpacks/complementary.zip".to_string()].into_iter().collect()),
            with_settings: false,
            ..Default::default()
        };
        let n = extract_overrides_chosen(&mut archive, &game, &["overrides/"], &opts).unwrap();
        assert_eq!(n, 1);
        assert!(game.join("shaderpacks/complementary.zip").exists());
        assert!(!game.join("mods/bundled.jar").exists());
        assert!(!game.join("config/sodium.json").exists());

        // Everything, settings included
        let all = ImportOptions { with_settings: true, ..Default::default() };
        let n = extract_overrides_chosen(&mut archive, &game, &["overrides/"], &all).unwrap();
        assert_eq!(n, 3);
        assert!(game.join("config/sodium.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
