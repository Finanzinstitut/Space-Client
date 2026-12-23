use crate::launcher::instance;
use crate::launcher::progress::{emit_progress, InstallProgress};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::PathBuf;
use tauri::AppHandle;
use tokio::fs;
use tokio::io::AsyncWriteExt;

const MODRINTH_API: &str = "https://api.modrinth.com/v2";

/// Modrinth asks API users to identify themselves with a descriptive agent.
const AGENT: &str = "Finanzinstitut/SpaceClient/0.1 (Minecraft launcher)";

fn http() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder().user_agent(AGENT).build()?)
}

#[derive(Debug, Serialize, Clone)]
pub struct ModHit {
    pub project_id: String,
    pub slug: String,
    pub title: String,
    pub description: String,
    pub author: String,
    pub downloads: u64,
    pub icon_url: String,
    pub categories: Vec<String>,
    pub project_type: String,
}

/// One downloadable release of a project.
#[derive(Debug, Serialize, Clone)]
pub struct ProjectVersion {
    pub id: String,
    pub name: String,
    pub version_number: String,
    /// "release" | "beta" | "alpha"
    pub version_type: String,
    pub loaders: Vec<String>,
    pub game_versions: Vec<String>,
    pub filename: String,
    pub downloads: u64,
    pub date_published: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct InstalledMod {
    pub project_id: String,
    pub version_id: String,
    pub title: String,
    pub filename: String,
    pub version_number: String,
    /// "mod" | "resourcepack" | "shader"
    #[serde(default = "default_type")]
    pub project_type: String,
    /// Modrinth project icon. Cached in the manifest so the installed list does
    /// not have to hit the API again on every render.
    #[serde(default)]
    pub icon_url: String,
    /// Derived from disk, never trusted from the manifest: a file is disabled
    /// when it sits next to its slot as `<filename>.disabled`.
    #[serde(default = "default_true", skip_deserializing)]
    pub enabled: bool,
}

fn default_type() -> String {
    "mod".to_string()
}

fn default_true() -> bool {
    true
}

/// Suffix used to park a file so the loader ignores it without deleting it.
const DISABLED_SUFFIX: &str = ".disabled";

/// The name a file has on disk right now, enabled or not.
fn resolve_on_disk(dir: &std::path::Path, filename: &str) -> Option<(PathBuf, bool)> {
    let enabled = dir.join(filename);
    if enabled.exists() {
        return Some((enabled, true));
    }
    let disabled = dir.join(format!("{}{}", filename, DISABLED_SUFFIX));
    if disabled.exists() {
        return Some((disabled, false));
    }
    None
}

/// Strips the marker so the manifest always stores the plain file name.
fn base_filename(name: &str) -> String {
    name.strip_suffix(DISABLED_SUFFIX).unwrap_or(name).to_string()
}

fn manifest_path(inst: &instance::Instance) -> PathBuf {
    inst.dir().join("modrinth.json")
}

pub(crate) fn load_manifest(inst: &instance::Instance) -> Vec<InstalledMod> {
    std::fs::read_to_string(manifest_path(inst))
        .ok()
        .and_then(|d| serde_json::from_str(&d).ok())
        .unwrap_or_default()
}

/// Lets the modpack importer register everything it downloaded, so imported
/// packs take part in update checks like anything else.
pub fn write_manifest(inst: &instance::Instance, mods: &[InstalledMod]) -> anyhow::Result<()> {
    save_manifest(inst, mods)
}

pub(crate) fn save_manifest(inst: &instance::Instance, mods: &[InstalledMod]) -> anyhow::Result<()> {
    std::fs::write(manifest_path(inst), serde_json::to_string_pretty(mods)?)?;
    Ok(())
}

/// Quilt can load most Fabric mods, so Quilt instances search for both.
fn loader_names(loader: &str) -> Vec<String> {
    match loader {
        "fabric" => vec!["fabric".into()],
        "quilt" => vec!["quilt".into(), "fabric".into()],
        "forge" => vec!["forge".into()],
        "neoforge" => vec!["neoforge".into(), "forge".into()],
        _ => vec![],
    }
}

fn loader_facets(loader: &str) -> Vec<String> {
    loader_names(loader)
        .into_iter()
        .map(|l| format!("categories:{}", l))
        .collect()
}

/// Searches Modrinth. An empty query returns Modrinth's own popular listing,
/// which is what the browser shows when it first opens.
pub async fn search(
    query: String,
    mc_version: String,
    loader: String,
    project_type: String,
    categories: Vec<String>,
    offset: u32,
) -> anyhow::Result<Vec<ModHit>> {
    if project_type == "mod" && loader == "vanilla" {
        anyhow::bail!("This instance has no mod loader. Create a Fabric, Quilt, Forge or NeoForge instance to use mods.");
    }

    let mut facets: Vec<Vec<String>> = vec![vec![format!("project_type:{}", project_type)]];

    // Resource packs and shaders are not tied to a mod loader.
    if project_type == "mod" {
        let lf = loader_facets(&loader);
        if !lf.is_empty() {
            facets.push(lf);
        }
    }
    facets.push(vec![format!("versions:{}", mc_version)]);

    // Each selected category is its own AND group, so picking two narrows down
    // to projects carrying both tags.
    for cat in &categories {
        facets.push(vec![format!("categories:{}", cat)]);
    }

    let facets_json = serde_json::to_string(&facets)?;
    // With no search term, sort by downloads so the popular projects lead.
    let index = if query.trim().is_empty() { "downloads" } else { "relevance" };

    let resp: serde_json::Value = http()?
        .get(format!("{}/search", MODRINTH_API))
        .query(&[
            ("query", query.as_str()),
            ("facets", facets_json.as_str()),
            ("limit", "30"),
            ("offset", &offset.to_string()),
            ("index", index),
        ])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    let mut out = Vec::new();
    if let Some(hits) = resp.get("hits").and_then(|v| v.as_array()) {
        for h in hits {
            out.push(ModHit {
                project_id: h.get("project_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                slug: h.get("slug").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                title: h.get("title").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                description: h.get("description").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                author: h.get("author").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                downloads: h.get("downloads").and_then(|v| v.as_u64()).unwrap_or(0),
                icon_url: h.get("icon_url").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                categories: h
                    .get("categories")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|c| c.as_str().map(String::from)).collect())
                    .unwrap_or_default(),
                project_type: h
                    .get("project_type")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&project_type)
                    .to_string(),
            });
        }
    }
    Ok(out)
}

/// Raw version list from Modrinth, already filtered to this instance.
async fn fetch_versions(
    project_id: &str,
    mc_version: &str,
    loader: &str,
    project_type: &str,
) -> anyhow::Result<Vec<serde_json::Value>> {
    let versions_json = serde_json::to_string(&vec![mc_version])?;
    let mut req = http()?
        .get(format!("{}/project/{}/version", MODRINTH_API, project_id))
        .query(&[("game_versions", versions_json.as_str())]);

    // Only mods are loader-specific. Filtering shaders by loader would hide
    // most of them, since they are tagged iris/optifine rather than fabric.
    if project_type == "mod" {
        let loaders_json = serde_json::to_string(&loader_names(loader))?;
        req = req.query(&[("loaders", loaders_json.as_str())]);
    }

    let list: serde_json::Value = req.send().await?.error_for_status()?.json().await?;
    Ok(list.as_array().cloned().unwrap_or_default())
}

/// Every version of a project that fits this instance, newest first, so the
/// user can pick a specific one instead of always getting the latest.
pub async fn list_versions(
    project_id: String,
    instance_id: String,
    project_type: String,
) -> anyhow::Result<Vec<ProjectVersion>> {
    let inst = instance::get(&instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let raw = fetch_versions(&project_id, &inst.mc_version, &inst.loader, &project_type).await?;

    let mut out = Vec::new();
    for v in raw {
        let file = v
            .get("files")
            .and_then(|f| f.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|f| f.get("primary").and_then(|p| p.as_bool()).unwrap_or(false))
                    .or_else(|| arr.first())
            });
        let filename = file
            .and_then(|f| f.get("filename"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        out.push(ProjectVersion {
            id: v.get("id").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
            name: v.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
            version_number: v
                .get("version_number")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
            version_type: v
                .get("version_type")
                .and_then(|x| x.as_str())
                .unwrap_or("release")
                .to_string(),
            loaders: v
                .get("loaders")
                .and_then(|x| x.as_array())
                .map(|a| a.iter().filter_map(|l| l.as_str().map(String::from)).collect())
                .unwrap_or_default(),
            game_versions: v
                .get("game_versions")
                .and_then(|x| x.as_array())
                .map(|a| a.iter().filter_map(|g| g.as_str().map(String::from)).collect())
                .unwrap_or_default(),
            filename,
            downloads: v.get("downloads").and_then(|x| x.as_u64()).unwrap_or(0),
            date_published: v
                .get("date_published")
                .and_then(|x| x.as_str())
                .unwrap_or_default()
                .to_string(),
        });
    }
    Ok(out)
}

/// Picks the newest suitable version, preferring a stable release.
async fn best_version(
    project_id: &str,
    mc_version: &str,
    loader: &str,
    project_type: &str,
) -> anyhow::Result<serde_json::Value> {
    let arr = fetch_versions(project_id, mc_version, loader, project_type).await?;
    arr.iter()
        .find(|v| v.get("version_type").and_then(|t| t.as_str()) == Some("release"))
        .or_else(|| arr.first())
        .cloned()
        .ok_or_else(|| {
            anyhow::anyhow!(
                "Nothing available for Minecraft {} with {}",
                mc_version,
                loader
            )
        })
}

async fn fetch_version_by_id(version_id: &str) -> anyhow::Result<serde_json::Value> {
    Ok(http()?
        .get(format!("{}/version/{}", MODRINTH_API, version_id))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

/// Writes one version's primary file into the right folder for its type.
async fn download_version(
    inst: &instance::Instance,
    version: &serde_json::Value,
    project_id: &str,
    project_type: &str,
    fallback_title: &str,
) -> anyhow::Result<InstalledMod> {
    let file = version
        .get("files")
        .and_then(|f| f.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|f| f.get("primary").and_then(|p| p.as_bool()).unwrap_or(false))
                .or_else(|| arr.first())
        })
        .ok_or_else(|| anyhow::anyhow!("This version has no downloadable file"))?;

    let url = file.get("url").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let filename = file
        .get("filename")
        .and_then(|v| v.as_str())
        .unwrap_or("download.jar")
        .to_string();

    let dir = inst.content_dir(project_type);
    fs::create_dir_all(&dir).await?;

    let bytes = http()?.get(&url).send().await?.error_for_status()?.bytes().await?;
    let dest = dir.join(&filename);
    let mut f = fs::File::create(&dest).await?;
    f.write_all(&bytes).await?;
    f.flush().await?;

    Ok(InstalledMod {
        project_id: project_id.to_string(),
        version_id: version.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        title: version
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(fallback_title)
            .to_string(),
        filename,
        version_number: version
            .get("version_number")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        project_type: project_type.to_string(),
        icon_url: String::new(),
        enabled: true,
    })
}

/// Asks Modrinth in bulk for the icon of each project. Used to backfill entries
/// that were written before icons were recorded, and everything that arrived
/// through a modpack import.
pub async fn fetch_project_icons(
    ids: &[String],
) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    let Ok(client) = http() else { return out };

    for chunk in ids.chunks(50) {
        let unique: Vec<&String> = {
            let mut seen = HashSet::new();
            chunk.iter().filter(|id| seen.insert((*id).clone())).collect()
        };
        let Ok(ids_json) = serde_json::to_string(&unique) else { continue };

        let resp = client
            .get(format!("{}/projects", MODRINTH_API))
            .query(&[("ids", ids_json.as_str())])
            .send()
            .await;
        let Ok(resp) = resp else { continue };
        let Ok(json) = resp.json::<serde_json::Value>().await else { continue };

        if let Some(arr) = json.as_array() {
            for p in arr {
                let id = p.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                let icon = p.get("icon_url").and_then(|v| v.as_str()).unwrap_or_default();
                if !id.is_empty() && !icon.is_empty() {
                    out.insert(id.to_string(), icon.to_string());
                }
            }
        }
    }
    out
}

/// Turns one dependency entry into a project id.
///
/// Modrinth is inconsistent here: a lot of projects pin a dependency by
/// `version_id` and leave `project_id` null. The old code only read
/// `project_id`, which is exactly why Litematica came in without MaLiLib.
async fn dep_project_id(dep: &serde_json::Value) -> Option<String> {
    if let Some(pid) = dep.get("project_id").and_then(|v| v.as_str()) {
        if !pid.is_empty() {
            return Some(pid.to_string());
        }
    }
    let vid = dep.get("version_id").and_then(|v| v.as_str())?;
    if vid.is_empty() {
        return None;
    }
    let version = fetch_version_by_id(vid).await.ok()?;
    version
        .get("project_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// One node of the install walk.
struct Task {
    project_id: String,
    /// Set when the user picked an exact version; None means "newest that fits".
    pinned: Option<serde_json::Value>,
    /// Roots keep the caller's project type. Dependencies are always mods -
    /// nothing depends on a resource pack.
    is_root: bool,
}

/// Queues every *required* dependency of a version.
async fn queue_dependencies(
    version: &serde_json::Value,
    queue: &mut std::collections::VecDeque<Task>,
) {
    let Some(deps) = version.get("dependencies").and_then(|d| d.as_array()) else {
        return;
    };
    for dep in deps {
        if dep.get("dependency_type").and_then(|v| v.as_str()) != Some("required") {
            continue;
        }
        if let Some(pid) = dep_project_id(dep).await {
            queue.push_back(Task { project_id: pid, pinned: None, is_root: false });
        }
    }
}

/// The id Modrinth files a version under, which a request by slug does not know.
fn real_project_id(version: &serde_json::Value, wanted: &str) -> String {
    version
        .get("project_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(wanted)
        .to_string()
}

/// Installs a set of projects together with the full transitive closure of
/// their required dependencies.
///
/// This is the single place dependency resolution happens. Before, three code
/// paths each had their own half-implementation: `install_mod` walked the graph
/// but only via `project_id`, `install_specific_version` went exactly one level
/// deep, and modpack imports did not resolve dependencies at all. Any project
/// that arrived through one of the latter two ended up without its libraries.
async fn install_graph(
    app: &AppHandle,
    inst: &instance::Instance,
    manifest: &mut Vec<InstalledMod>,
    seeds: Vec<Task>,
    project_type: &str,
) -> anyhow::Result<(Vec<InstalledMod>, Vec<String>)> {
    let mut installed_now: Vec<InstalledMod> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();
    let mut queue: std::collections::VecDeque<Task> = seeds.into_iter().collect();

    while let Some(task) = queue.pop_front() {
        let pid = task.project_id;
        if pid.is_empty() || !visited.insert(pid.clone()) {
            continue;
        }
        let ptype = if task.is_root { project_type } else { "mod" };

        let existing = manifest.iter().find(|m| m.project_id == pid).cloned();

        // Already there and the file really is on disk: do not download it
        // again, but still walk its dependencies. Skipping the whole entry -
        // as the old code did - meant a mod installed earlier never had its
        // libraries checked.
        if task.pinned.is_none() {
            if let Some(entry) = &existing {
                let dir = inst.content_dir(&entry.project_type);
                if resolve_on_disk(&dir, &entry.filename).is_some() {
                    if entry.project_type == "mod" && !entry.version_id.is_empty() {
                        if let Ok(v) = fetch_version_by_id(&entry.version_id).await {
                            queue_dependencies(&v, &mut queue).await;
                        }
                    }
                    continue;
                }
            }
        }

        let version = match task.pinned {
            Some(v) => v,
            None => match best_version(&pid, &inst.mc_version, &inst.loader, ptype).await {
                Ok(v) => v,
                Err(e) => {
                    // A dependency with no matching build must not sink the
                    // whole install - it is reported instead.
                    eprintln!("No version for {}: {}", pid, e);
                    missing.push(pid.clone());
                    continue;
                }
            },
        };

        // Asked for by its slug ("cosmetica"), a project used to be filed under
        // the slug, so the same mod wanted by its id - from the search, or as
        // somebody's dependency - was installed a second time. The id Modrinth
        // answers with is the one that counts.
        let wanted = pid;
        let pid = real_project_id(&version, &wanted);
        let mut existing = existing;
        if pid != wanted {
            if !visited.insert(pid.clone()) {
                continue;
            }
            if existing.is_none() {
                existing = manifest.iter().find(|m| m.project_id == pid).cloned();
                let there = existing.as_ref().is_some_and(|e| {
                    resolve_on_disk(&inst.content_dir(&e.project_type), &e.filename).is_some()
                });
                if there {
                    continue;
                }
            }
        }

        emit_progress(app, InstallProgress {
            stage: "mods".into(),
            current: installed_now.len() as u64,
            total: (installed_now.len() + queue.len() + 1) as u64,
            file: version.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        });

        let entry = match download_version(inst, &version, &pid, ptype, "").await {
            Ok(e) => e,
            Err(e) => {
                eprintln!("Download failed for {}: {}", pid, e);
                missing.push(pid.clone());
                continue;
            }
        };

        // Replacing an entry: drop the old file, in either state.
        if let Some(old) = existing {
            let dir = inst.content_dir(&old.project_type);
            if old.filename != entry.filename {
                if let Some((path, _)) = resolve_on_disk(&dir, &old.filename) {
                    std::fs::remove_file(path).ok();
                }
            }
            manifest.retain(|m| m.project_id != pid && m.project_id != wanted);
        }

        manifest.push(entry.clone());
        installed_now.push(entry);

        if ptype == "mod" {
            queue_dependencies(&version, &mut queue).await;
        }
    }

    Ok((installed_now, missing))
}

/// Installs the newest suitable version of a project, plus every required
/// dependency underneath it.
pub async fn install_mod(
    app: &AppHandle,
    instance_id: String,
    project_id: String,
    project_type: String,
) -> anyhow::Result<Vec<InstalledMod>> {
    let inst = instance::get(&instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    if project_type == "mod" && inst.loader == "vanilla" {
        anyhow::bail!("This instance has no mod loader.");
    }

    let mut manifest = load_manifest(&inst);
    let seeds = vec![Task { project_id, pinned: None, is_root: true }];
    let (installed_now, missing) =
        install_graph(app, &inst, &mut manifest, seeds, &project_type).await?;

    save_manifest(&inst, &manifest)?;
    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });

    if installed_now.is_empty() && !missing.is_empty() {
        anyhow::bail!(
            "Nothing available for Minecraft {} with {}",
            inst.mc_version,
            inst.loader
        );
    }
    Ok(installed_now)
}

/// Installs one specific version the user picked from the version list, and
/// resolves its dependencies the same way as any other install.
pub async fn install_specific_version(
    app: &AppHandle,
    instance_id: String,
    project_id: String,
    version_id: String,
    project_type: String,
) -> anyhow::Result<InstalledMod> {
    let inst = instance::get(&instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let version = fetch_version_by_id(&version_id).await?;

    let mut manifest = load_manifest(&inst);
    let seeds = vec![Task {
        project_id: project_id.clone(),
        pinned: Some(version),
        is_root: true,
    }];
    let (installed_now, _) =
        install_graph(app, &inst, &mut manifest, seeds, &project_type).await?;

    save_manifest(&inst, &manifest)?;
    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });

    // The root is installed first, whatever name it was asked for by
    let at = installed_now.iter().position(|m| m.project_id == project_id).unwrap_or(0);
    installed_now
        .into_iter()
        .nth(at)
        .ok_or_else(|| anyhow::anyhow!("This version could not be installed"))
}

/// Walks everything already in the manifest and pulls in whatever required
/// dependency is still missing.
///
/// This is what modpack imports call. A pack lists the files it wants by name;
/// if the author forgot a library, or a file was skipped, the instance would
/// otherwise start into a Fabric error screen.
pub async fn install_missing_dependencies(
    app: &AppHandle,
    instance_id: &str,
) -> anyhow::Result<Vec<InstalledMod>> {
    let inst = instance::get(instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    if inst.loader == "vanilla" {
        return Ok(Vec::new());
    }

    let mut manifest = load_manifest(&inst);
    let seeds: Vec<Task> = manifest
        .iter()
        .filter(|m| m.project_type == "mod" && !m.project_id.is_empty())
        .map(|m| Task {
            project_id: m.project_id.clone(),
            pinned: None,
            is_root: true,
        })
        .collect();

    if seeds.is_empty() {
        return Ok(Vec::new());
    }

    let (installed_now, _) = install_graph(app, &inst, &mut manifest, seeds, "mod").await?;
    save_manifest(&inst, &manifest)?;
    Ok(installed_now)
}

/// Lists installed content of one type, including files added by hand and
/// files that are currently disabled.
///
/// Icons are backfilled from Modrinth and written straight back into the
/// manifest, so entries that predate icon support - and everything that came in
/// through a modpack - get a picture on the next render for free.
pub async fn list_installed(
    instance_id: &str,
    project_type: &str,
) -> anyhow::Result<Vec<InstalledMod>> {
    let inst = instance::get(instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let mut manifest = load_manifest(&inst);

    let dir = inst.content_dir(project_type);

    let mut out: Vec<InstalledMod> = Vec::new();
    for m in manifest.iter().filter(|m| m.project_type == project_type) {
        let mut entry = m.clone();
        entry.enabled = match resolve_on_disk(&dir, &m.filename) {
            Some((_, enabled)) => enabled,
            None => true,
        };
        out.push(entry);
    }

    // Files the user dropped in themselves, plus anything a pack wrote that the
    // manifest does not know about. `.disabled` counts too, otherwise a mod
    // would vanish from the list the moment it was switched off.
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let base = base_filename(&name);
            let is_content = base.ends_with(".jar") || base.ends_with(".zip");
            if !is_content || manifest.iter().any(|m| m.filename == base) {
                continue;
            }
            out.push(InstalledMod {
                project_id: String::new(),
                version_id: String::new(),
                title: base.clone(),
                filename: base,
                version_number: "manual".into(),
                project_type: project_type.to_string(),
                icon_url: String::new(),
                enabled: !name.ends_with(DISABLED_SUFFIX),
            });
        }
    }

    // Backfill missing icons in one bulk request.
    let needs_icon: Vec<String> = out
        .iter()
        .filter(|m| m.icon_url.is_empty() && !m.project_id.is_empty())
        .map(|m| m.project_id.clone())
        .collect();

    if !needs_icon.is_empty() {
        let icons = fetch_project_icons(&needs_icon).await;
        if !icons.is_empty() {
            for m in out.iter_mut() {
                if m.icon_url.is_empty() {
                    if let Some(url) = icons.get(&m.project_id) {
                        m.icon_url = url.clone();
                    }
                }
            }
            let mut changed = false;
            for m in manifest.iter_mut() {
                if m.icon_url.is_empty() {
                    if let Some(url) = icons.get(&m.project_id) {
                        m.icon_url = url.clone();
                        changed = true;
                    }
                }
            }
            if changed {
                save_manifest(&inst, &manifest).ok();
            }
        }
    }

    Ok(out)
}

/// Rejects anything that could climb out of the content folder.
fn check_filename(filename: &str) -> anyhow::Result<()> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        anyhow::bail!("Invalid file name");
    }
    Ok(())
}

/// The content files in an instance folder, as (base filename, enabled now).
///
/// Deliberately separate from `list_installed`: that one merges the manifest and
/// backfills icons from Modrinth, which is right for a screen and wrong for the
/// launch path, where a profile has to be applied before Java starts and a slow
/// API call would sit in front of every single launch.
pub fn scan_content(inst: &instance::Instance, project_type: &str) -> Vec<(String, bool)> {
    let dir = inst.content_dir(project_type);

    // Collected as names first, then asked about one at a time.
    //
    // Reading the state straight off each directory entry looks equivalent and
    // is not: a folder can hold `x.jar` and `x.jar.disabled` at the same time -
    // after a rename that half failed, or an install that wrote over a parked
    // slot - and then the answer depended on which one the directory happened
    // to yield first. Fabric loads `x.jar` in that situation, and a screen that
    // said "off" while the loader was loading it is precisely the kind of lie
    // this whole feature must not tell. resolve_on_disk already decides this,
    // the same way, for the rename - so it decides it here too.
    let mut names: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let base = base_filename(&name);
            if !(base.ends_with(".jar") || base.ends_with(".zip")) {
                continue;
            }
            if !names.contains(&base) {
                names.push(base);
            }
        }
    }

    let mut out: Vec<(String, bool)> = names
        .into_iter()
        .filter_map(|base| resolve_on_disk(&dir, &base).map(|(_, enabled)| (base, enabled)))
        .collect();

    out.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    out
}

/// Switches a file between loaded and parked, by renaming it to `.disabled`.
/// Keeping the file means the choice is reversible and survives a restart,
/// which is what every other launcher does too.
pub fn set_mod_enabled(
    instance_id: &str,
    filename: &str,
    project_type: &str,
    enabled: bool,
) -> anyhow::Result<()> {
    let inst = instance::get(instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let base = base_filename(filename);
    check_filename(&base)?;

    let dir = inst.content_dir(project_type);
    let (current, currently_enabled) = resolve_on_disk(&dir, &base)
        .ok_or_else(|| anyhow::anyhow!("{} is no longer in the folder.", base))?;

    if currently_enabled == enabled {
        return Ok(());
    }

    let target = if enabled {
        dir.join(&base)
    } else {
        dir.join(format!("{}{}", base, DISABLED_SUFFIX))
    };
    std::fs::rename(&current, &target)?;
    Ok(())
}

/// Deletes a file and drops it from the manifest.
///
/// Two things went wrong before: a disabled mod is called `<name>.disabled` on
/// disk while the UI hands over the plain name, so nothing was found and the
/// call reported success; and a file that could not be deleted - the usual case
/// being Windows holding the jar open while the game runs - produced an error
/// nobody surfaced. Both are handled now, and a file that genuinely is not
/// there is an error rather than a silent no-op.
pub fn remove_mod(instance_id: &str, filename: &str, project_type: &str) -> anyhow::Result<()> {
    let inst = instance::get(instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let base = base_filename(filename);
    check_filename(&base)?;

    let dir = inst.content_dir(project_type);
    let found = resolve_on_disk(&dir, &base);

    if let Some((path, _)) = &found {
        std::fs::remove_file(path).map_err(|e| {
            anyhow::anyhow!(
                "Could not delete {}: {}. If the game is running, close it first.",
                base,
                e
            )
        })?;
    }

    let before = load_manifest(&inst);
    let had_entry = before.iter().any(|m| m.filename == base);
    let manifest: Vec<InstalledMod> = before.into_iter().filter(|m| m.filename != base).collect();
    save_manifest(&inst, &manifest)?;

    if found.is_none() && !had_entry {
        anyhow::bail!("{} is not in this instance.", base);
    }
    Ok(())
}

#[derive(Debug, Serialize, Clone)]
pub struct ModUpdate {
    pub project_id: String,
    pub title: String,
    pub current_version: String,
    pub new_version: String,
    pub filename: String,
    pub project_type: String,
}

/// Checks every installed project against Modrinth. Manually added files have
/// no project id and are skipped.
pub async fn check_updates(instance_id: String) -> anyhow::Result<Vec<ModUpdate>> {
    let inst = instance::get(&instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let manifest = load_manifest(&inst);
    let mut out = Vec::new();

    for entry in manifest {
        if entry.project_id.is_empty() {
            continue;
        }
        let latest = match best_version(
            &entry.project_id,
            &inst.mc_version,
            &inst.loader,
            &entry.project_type,
        )
        .await
        {
            Ok(v) => v,
            Err(_) => continue,
        };
        let latest_id = latest.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        if latest_id.is_empty() || latest_id == entry.version_id {
            continue;
        }
        out.push(ModUpdate {
            project_id: entry.project_id.clone(),
            title: entry.title.clone(),
            current_version: entry.version_number.clone(),
            new_version: latest
                .get("version_number")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            filename: entry.filename.clone(),
            project_type: entry.project_type.clone(),
        });
    }
    Ok(out)
}

/// Replaces one installed project with its newest matching version.
/// The old file is only deleted once the new one is safely written.
pub async fn update_mod(
    app: &AppHandle,
    instance_id: String,
    project_id: String,
) -> anyhow::Result<InstalledMod> {
    let inst = instance::get(&instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let mut manifest = load_manifest(&inst);

    let old_index = manifest
        .iter()
        .position(|m| m.project_id == project_id)
        .ok_or_else(|| anyhow::anyhow!("This project is not installed"))?;
    let old = manifest[old_index].clone();

    let version = best_version(&project_id, &inst.mc_version, &inst.loader, &old.project_type).await?;

    emit_progress(app, InstallProgress {
        stage: "mods".into(),
        current: 0,
        total: 1,
        file: old.title.clone(),
    });

    let mut entry = download_version(&inst, &version, &project_id, &old.project_type, &old.title).await?;
    entry.icon_url = old.icon_url.clone();

    if old.filename != entry.filename {
        if let Some((old_path, _)) = resolve_on_disk(&inst.content_dir(&old.project_type), &old.filename) {
            std::fs::remove_file(old_path).ok();
        }
    }

    manifest[old_index] = entry.clone();
    save_manifest(&inst, &manifest)?;

    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });
    Ok(entry)
}

/// Updates everything with a newer version. Returns how many were replaced.
pub async fn update_all(app: &AppHandle, instance_id: String) -> anyhow::Result<u32> {
    let updates = check_updates(instance_id.clone()).await?;
    let mut count = 0;
    for u in updates {
        match update_mod(app, instance_id.clone(), u.project_id).await {
            Ok(_) => count += 1,
            Err(e) => eprintln!("Update failed for {}: {}", u.title, e),
        }
    }
    Ok(count)
}

#[derive(Debug, Serialize, Clone)]
pub struct RepairReport {
    pub replaced: Vec<String>,
    /// Files with no version at all for this Minecraft version and loader.
    pub incompatible: Vec<String>,
    pub checked: u32,
}

/// Brings every installed project onto a version that actually fits this
/// instance.
///
/// This is the difference between "update" and "repair": the update check only
/// looks for something *newer*, so a mod pinned to the wrong Minecraft version
/// stays wrong. Repair asks Modrinth for the newest version that matches this
/// instance and swaps it in, whichever direction that is.
///
/// Anything with no compatible version is moved into an `incompatible` folder
/// rather than deleted, so nothing is lost and the game can still start.
pub async fn repair_instance(app: &AppHandle, instance_id: String) -> anyhow::Result<RepairReport> {
    let inst = instance::get(&instance_id).ok_or_else(|| anyhow::anyhow!("Instance not found"))?;
    let mut manifest = load_manifest(&inst);

    let mut replaced = Vec::new();
    let mut incompatible = Vec::new();
    let total = manifest.len() as u64;

    for index in 0..manifest.len() {
        let entry = manifest[index].clone();

        emit_progress(app, InstallProgress {
            stage: "repair".into(),
            current: index as u64,
            total,
            file: entry.title.clone(),
        });

        // Hand-added files have no project to look up
        if entry.project_id.is_empty() {
            continue;
        }

        let best = best_version(
            &entry.project_id,
            &inst.mc_version,
            &inst.loader,
            &entry.project_type,
        )
        .await;

        let dir = inst.content_dir(&entry.project_type);
        let on_disk = resolve_on_disk(&dir, &entry.filename);
        let current_path = on_disk
            .as_ref()
            .map(|(p, _)| p.clone())
            .unwrap_or_else(|| dir.join(&entry.filename));

        match best {
            Ok(version) => {
                let version_id = version
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();

                // Already on the right version, and the file is really there
                if version_id == entry.version_id && current_path.exists() {
                    continue;
                }

                match download_version(&inst, &version, &entry.project_id, &entry.project_type, &entry.title).await {
                    Ok(mut new_entry) => {
                        new_entry.icon_url = entry.icon_url.clone();
                        if new_entry.filename != entry.filename && current_path.exists() {
                            std::fs::remove_file(&current_path).ok();
                        }
                        replaced.push(format!(
                            "{} {} -> {}",
                            entry.title, entry.version_number, new_entry.version_number
                        ));
                        manifest[index] = new_entry;
                    }
                    Err(e) => {
                        eprintln!("Repair failed for {}: {}", entry.title, e);
                    }
                }
            }
            Err(_) => {
                // Nothing fits: park the file so the game can start without it
                if current_path.exists() {
                    let parked = dir.join("incompatible");
                    std::fs::create_dir_all(&parked).ok();
                    std::fs::rename(&current_path, parked.join(&entry.filename)).ok();
                }
                incompatible.push(entry.title.clone());
            }
        }
    }

    // Drop the parked ones from the manifest so update checks skip them
    let parked: std::collections::HashSet<String> = incompatible.iter().cloned().collect();
    manifest.retain(|m| !parked.contains(&m.title));

    save_manifest(&inst, &manifest)?;

    emit_progress(app, InstallProgress {
        stage: "done".into(),
        current: 1,
        total: 1,
        file: String::new(),
    });

    Ok(RepairReport {
        replaced,
        incompatible,
        checked: total as u32,
    })
}

/// What moving an instance to another Minecraft version did to its mods.
#[derive(Debug, Serialize, Clone, Default)]
pub struct MigrationReport {
    /// "Title 1.2 -> 1.3" for every mod swapped for its build for the new version
    pub updated: Vec<String>,
    /// Mods with no build for the new version, moved into mods/incompatible
    pub parked: Vec<String>,
    /// Mods left as they were, because they already fit or say nothing about it
    pub kept: u32,
}

/// The Minecraft requirement a jar declares in fabric.mod.json / quilt.mod.json,
/// as the list of ranges it accepts. None when the jar says nothing.
fn declared_minecraft(path: &std::path::Path) -> Option<Vec<String>> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut text = String::new();
    let name = if archive.by_name("fabric.mod.json").is_ok() {
        "fabric.mod.json"
    } else {
        "quilt.mod.json"
    };
    {
        let mut entry = archive.by_name(name).ok()?;
        entry.read_to_string(&mut text).ok()?;
    }
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let wanted = json
        .pointer("/depends/minecraft")
        .or_else(|| json.pointer("/quilt_loader/depends/minecraft"))?;
    match wanted {
        serde_json::Value::String(s) => Some(vec![s.clone()]),
        serde_json::Value::Array(items) => Some(
            items
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect(),
        ),
        _ => None,
    }
}

/// Whether a jar claims to run on this Minecraft version. A jar that says
/// nothing, or says it in a way we cannot read, is given the benefit of the
/// doubt - the loader has the final word and names the real requirement.
fn fits_version(path: &std::path::Path, mc_version: &str) -> bool {
    match declared_minecraft(path) {
        None => true,
        Some(ranges) if ranges.is_empty() => true,
        Some(ranges) => ranges
            .iter()
            .any(|r| crate::launcher::clientmod::version_matches(r, mc_version)),
    }
}

fn sha1_of(path: &std::path::Path) -> Option<String> {
    use sha1::{Digest, Sha1};
    let bytes = std::fs::read(path).ok()?;
    let mut hasher = Sha1::new();
    hasher.update(&bytes);
    Some(hex::encode(hasher.finalize()))
}

/// Asks Modrinth which project a file is, by its fingerprint, and what that
/// project's newest build for this Minecraft version and loader is.
async fn newer_for_file(sha1: &str, mc_version: &str, loader: &str) -> Option<serde_json::Value> {
    let body = serde_json::json!({
        "hashes": [sha1],
        "algorithm": "sha1",
        "loaders": [loader],
        "game_versions": [mc_version],
    });
    let resp = http()
        .ok()?
        .post(format!("{}/version_files/update", MODRINTH_API))
        .json(&body)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let map: serde_json::Value = resp.json().await.ok()?;
    map.get(sha1).cloned()
}

/// Moves a file into mods/incompatible: out of the game's way, never deleted.
fn park(dir: &std::path::Path, path: &std::path::Path) {
    let parked = dir.join("incompatible");
    std::fs::create_dir_all(&parked).ok();
    if let Some(name) = path.file_name() {
        std::fs::rename(path, parked.join(name)).ok();
    }
}

/// Brings every mod of an instance onto the Minecraft version it has just been
/// switched to.
///
/// Mods installed through the launcher are looked up by their project; mods
/// added by hand are recognised by their fingerprint, so they get their new
/// build too when Modrinth has one. A mod with no build for the new version is
/// moved into mods/incompatible rather than deleted - the game starts without
/// it, and it is there to put back once its author catches up.
///
/// Only mods. Resource packs and shaders usually keep working across versions
/// even when nobody has re-tagged them, so they are left exactly as they are.
/// The Space Client mod is not touched here either; it is chosen per version
/// by clientmod.
pub async fn migrate_mods(app: &AppHandle, inst: &instance::Instance) -> anyhow::Result<MigrationReport> {
    let mut report = MigrationReport::default();
    if inst.loader == "vanilla" {
        return Ok(report);
    }
    let dir = inst.mods_dir();
    let mut manifest = load_manifest(inst);

    // ---- mods the launcher installed ----
    let total = manifest.len() as u64;
    let mut index = 0;
    while index < manifest.len() {
        let entry = manifest[index].clone();
        emit_progress(app, InstallProgress {
            stage: "mods".into(),
            current: index as u64,
            total,
            file: entry.title.clone(),
        });
        if entry.project_type != "mod" || entry.project_id.is_empty() {
            index += 1;
            continue;
        }
        let on_disk = resolve_on_disk(&dir, &entry.filename).map(|(p, _)| p);

        match best_version(&entry.project_id, &inst.mc_version, &inst.loader, "mod").await {
            Ok(version) => {
                let id = version.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                if id == entry.version_id && on_disk.is_some() {
                    report.kept += 1;
                    index += 1;
                    continue;
                }
                match download_version(inst, &version, &entry.project_id, "mod", &entry.title).await {
                    Ok(mut fresh) => {
                        fresh.icon_url = entry.icon_url.clone();
                        if fresh.filename != entry.filename {
                            if let Some(old) = &on_disk {
                                std::fs::remove_file(old).ok();
                            }
                        }
                        report.updated.push(format!(
                            "{} {} -> {}",
                            entry.title, entry.version_number, fresh.version_number
                        ));
                        manifest[index] = fresh;
                        index += 1;
                    }
                    Err(_) => {
                        // Could not fetch the new build right now: keep the old
                        // file where it is rather than lose the mod
                        report.kept += 1;
                        index += 1;
                    }
                }
            }
            Err(_) => {
                if let Some(old) = &on_disk {
                    park(&dir, old);
                }
                report.parked.push(entry.title.clone());
                manifest.remove(index);
            }
        }
    }
    save_manifest(inst, &manifest)?;

    // ---- jars added by hand ----
    let known: std::collections::HashSet<String> = manifest.iter().map(|m| m.filename.clone()).collect();
    let Ok(read) = std::fs::read_dir(&dir) else {
        return Ok(report);
    };
    for item in read.flatten() {
        let path = item.path();
        if !path.is_file() {
            continue;
        }
        let name = item.file_name().to_string_lossy().to_string();
        let base = base_filename(&name);
        if !base.ends_with(".jar") || known.contains(&base) {
            continue;
        }
        if base == crate::launcher::clientmod::FILE_NAME {
            continue;
        }
        if fits_version(&path, &inst.mc_version) {
            report.kept += 1;
            continue;
        }
        let found = match sha1_of(&path) {
            Some(hash) => newer_for_file(&hash, &inst.mc_version, &inst.loader).await,
            None => None,
        };
        match found {
            Some(version) => {
                let project = version
                    .get("project_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                match download_version(inst, &version, &project, "mod", &base).await {
                    Ok(fresh) => {
                        if fresh.filename != base {
                            std::fs::remove_file(&path).ok();
                        }
                        report.updated.push(format!("{} -> {}", base, fresh.version_number));
                        manifest.push(fresh);
                    }
                    Err(_) => {
                        park(&dir, &path);
                        report.parked.push(base);
                    }
                }
            }
            None => {
                park(&dir, &path);
                report.parked.push(base);
            }
        }
    }
    save_manifest(inst, &manifest)?;
    Ok(report)
}

#[cfg(test)]
mod migration_tests {
    use super::*;
    use std::io::Write;

    fn jar_with(dir: &std::path::Path, name: &str, fabric_mod_json: Option<&str>) -> std::path::PathBuf {
        let path = dir.join(name);
        let file = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        if let Some(json) = fabric_mod_json {
            zip.start_file("fabric.mod.json", zip::write::FileOptions::default()).unwrap();
            zip.write_all(json.as_bytes()).unwrap();
        } else {
            zip.start_file("readme.txt", zip::write::FileOptions::default()).unwrap();
            zip.write_all(b"no metadata").unwrap();
        }
        zip.finish().unwrap();
        path
    }

    #[test]
    fn reads_what_a_jar_asks_for() {
        let dir = std::env::temp_dir().join(format!("sc-migrate-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let tilde = jar_with(&dir, "a.jar", Some(r#"{"depends":{"minecraft":"~26.2"}}"#));
        assert!(fits_version(&tilde, "26.2"));
        assert!(fits_version(&tilde, "26.2.1"));
        assert!(!fits_version(&tilde, "26.3"));

        let list = jar_with(&dir, "b.jar", Some(r#"{"depends":{"minecraft":["26.2","26.3"]}}"#));
        assert!(fits_version(&list, "26.3"));
        assert!(!fits_version(&list, "26.4"));

        let any = jar_with(&dir, "c.jar", Some(r#"{"depends":{"minecraft":"*"}}"#));
        assert!(fits_version(&any, "26.3"));

        // Nothing declared, or no metadata at all: left alone
        let silent = jar_with(&dir, "d.jar", Some(r#"{"depends":{"fabricloader":">=0.19"}}"#));
        assert!(fits_version(&silent, "26.3"));
        let bare = jar_with(&dir, "e.jar", None);
        assert!(fits_version(&bare, "26.3"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parking_keeps_the_file() {
        let dir = std::env::temp_dir().join(format!("sc-park-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let jar = jar_with(&dir, "old.jar", None);
        park(&dir, &jar);
        assert!(!jar.exists());
        assert!(dir.join("incompatible").join("old.jar").exists());
        std::fs::remove_dir_all(&dir).ok();
    }
}
