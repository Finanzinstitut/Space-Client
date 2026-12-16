#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod launcher;

use launcher::auth::{self, Account, AccountInfo, AccountStore, DeviceCodeInfo};
use launcher::config::LauncherConfig;
use launcher::crash;
use launcher::instance::{self, Instance};
use launcher::loader::{self, LoaderVersion};
use launcher::manifest::{fetch_version_manifest, VersionEntry};
use launcher::modpack::{self, ImportResult};
use launcher::mods::{self, InstalledMod, ModHit, ModUpdate, ProjectVersion, RepairReport};
use launcher::skin::{self, SkinProfile};
use launcher::skinlib::{self, SavedSkin};
use launcher::update::{self, UpdateInfo};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};

struct AppState {
    config: Mutex<LauncherConfig>,
    /// Games currently running, by instance, so the live console can stop a
    /// stuck one. A list per instance: the same instance can be started more
    /// than once, and each copy is its own process with its own number.
    running: Arc<Mutex<HashMap<String, Vec<(u64, std::process::Child)>>>>,
}

#[derive(Clone, Serialize)]
struct GameExit {
    instance_id: String,
    code: i32,
}

#[derive(Serialize)]
struct VersionListResponse {
    latest_release: String,
    latest_snapshot: String,
    versions: Vec<VersionEntry>,
}

// ---------------- settings ----------------

#[tauri::command]
async fn get_config(state: State<'_, AppState>) -> Result<LauncherConfig, String> {
    Ok(state.config.lock().unwrap().clone())
}

#[tauri::command]
async fn set_install_path(path: String, state: State<'_, AppState>) -> Result<LauncherConfig, String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.install_path = path;
    cfg.save().map_err(|e| e.to_string())?;
    cfg.ensure_dirs().map_err(|e| e.to_string())?;
    Ok(cfg.clone())
}

#[tauri::command]
async fn set_settings(
    max_ram_mb: u32,
    custom_java_path: String,
    language: String,
    check_updates: bool,
    live_logs: bool,
    home_motion: bool,
    skin_animations: bool,
    backup_on_launch: bool,
    backup_keep: u32,
    auto_update_client_mod: bool,
    curseforge_key: String,
    state: State<'_, AppState>,
) -> Result<LauncherConfig, String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.max_ram_mb = max_ram_mb;
    cfg.custom_java_path = custom_java_path;
    cfg.language = language;
    cfg.check_updates = check_updates;
    cfg.live_logs = live_logs;
    cfg.home_motion = home_motion;
    cfg.skin_animations = skin_animations;
    cfg.backup_on_launch = backup_on_launch;
    cfg.backup_keep = backup_keep.clamp(1, 50);
    cfg.auto_update_client_mod = auto_update_client_mod;
    cfg.curseforge_key = curseforge_key.trim().to_string();
    cfg.save().map_err(|e| e.to_string())?;
    Ok(cfg.clone())
}

// ---------------- updates ----------------

#[tauri::command]
async fn check_update(state: State<'_, AppState>) -> Result<UpdateInfo, String> {
    let enabled = state.config.lock().unwrap().check_updates;
    if !enabled {
        return Ok(UpdateInfo {
            update_available: false,
            current_version: update::CURRENT_VERSION.to_string(),
            latest_version: update::CURRENT_VERSION.to_string(),
            release_url: String::new(),
            notes: String::new(),
            status: "off".to_string(),
        });
    }
    Ok(update::check_for_update().await)
}

/// Fetches the newest installer and returns its path, ready to be started.
#[tauri::command]
async fn download_update(app: tauri::AppHandle) -> Result<String, String> {
    update::download_update(&app).await.map_err(|e| e.to_string())
}

/// Was in einem Paket steckt und ob es in die gewaehlte Instanz passt.
#[tauri::command]
fn bundle_info(bundle: String, instance_id: String) -> launcher::bundles::BundleInfo {
    launcher::bundles::info(&bundle, &instance_id)
}

/// Installiert ein fertiges Paket in eine Instanz.
///
/// Die Seite schickt einen Paketnamen, keine Adresse. Welche Dateien dazu
/// gehoeren, steht in bundles.rs - sonst waere das hier ein Befehl, der alles
/// herunterlaedt, was man ihm nennt.
#[tauri::command]
async fn install_bundle(
    app: tauri::AppHandle,
    instance_id: String,
    bundle: String,
) -> Result<launcher::bundles::BundleReport, String> {
    launcher::bundles::install(&app, instance_id, bundle)
        .await
        .map_err(|e| e.to_string())
}

/// Starts the downloaded installer and steps aside so it can replace us.
///
/// The installer runs without questions and starts the launcher again when it
/// is done, so from the outside this is one click: update, brief progress
/// window, new launcher.
#[tauri::command]
async fn run_installer(app: tauri::AppHandle) -> Result<(), String> {
    // Takes no path. The installer to start is the one download_update
    // fetched and checked; letting the page name the file made this a
    // "run anything" command with a download step attached.
    update::run_installer().map_err(|e| e.to_string())?;

    // The installer cannot overwrite files this process holds open, so the
    // launcher closes itself a moment after handing over. The delay is there
    // so the installer is genuinely up before its parent disappears.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1200));
        app.exit(0);
    });

    Ok(())
}

// ---------------- accounts ----------------

#[tauri::command]
async fn get_account() -> Result<Option<AccountInfo>, String> {
    Ok(Account::load().map(|a| AccountInfo {
        username: a.username,
        uuid: a.uuid,
        offline: a.offline,
        active: true,
    }))
}

/// Every signed-in account, with the active one flagged.
#[tauri::command]
async fn list_accounts() -> Result<Vec<AccountInfo>, String> {
    let store = AccountStore::load();
    Ok(store
        .accounts
        .iter()
        .map(|a| AccountInfo {
            username: a.username.clone(),
            uuid: a.uuid.clone(),
            offline: a.offline,
            active: a.uuid == store.active_uuid,
        })
        .collect())
}

#[tauri::command]
async fn switch_account(uuid: String) -> Result<AccountInfo, String> {
    let mut store = AccountStore::load();
    let account = store
        .accounts
        .iter()
        .find(|a| a.uuid == uuid)
        .cloned()
        .ok_or_else(|| "That account is not signed in.".to_string())?;

    store.active_uuid = uuid;
    store.save().map_err(|e| e.to_string())?;

    Ok(AccountInfo {
        username: account.username,
        uuid: account.uuid,
        offline: account.offline,
        active: true,
    })
}

#[tauri::command]
async fn remove_account(uuid: String) -> Result<Option<AccountInfo>, String> {
    let mut store = AccountStore::load();
    store.remove(&uuid);
    store.save().map_err(|e| e.to_string())?;

    Ok(store.active().map(|a| AccountInfo {
        username: a.username,
        uuid: a.uuid,
        offline: a.offline,
        active: true,
    }))
}

#[tauri::command]
async fn login_offline(username: String) -> Result<AccountInfo, String> {
    let account = auth::login_offline(&username).map_err(|e| e.to_string())?;
    Ok(AccountInfo {
        username: account.username,
        uuid: account.uuid,
        offline: account.offline,
        active: true,
    })
}

#[tauri::command]
async fn start_login() -> Result<DeviceCodeInfo, String> {
    auth::start_device_login().await.map_err(|e| e.to_string())
}

/// What a finished sign-in hands back: the account, and whether it was new.
///
/// The second half is the whole point. Microsoft's code page signs in with
/// whichever account the browser is already logged into, so "add another
/// account" very often comes back with the same one - and without saying so,
/// that looks exactly like the launcher refusing to hold more than one.
#[derive(Serialize)]
struct LoginOutcome {
    #[serde(flatten)]
    account: AccountInfo,
    already_signed_in: bool,
    total: usize,
}

#[tauri::command]
async fn complete_login(info: DeviceCodeInfo) -> Result<LoginOutcome, String> {
    let before = AccountStore::load();
    let account = auth::poll_device_login(info).await.map_err(|e| e.to_string())?;
    let already_signed_in = auth::already_known(&before, &account.uuid);

    Ok(LoginOutcome {
        account: AccountInfo {
            username: account.username,
            uuid: account.uuid,
            offline: account.offline,
            active: true,
        },
        already_signed_in,
        total: AccountStore::load().accounts.len(),
    })
}

// ---------------- skins & capes ----------------

#[tauri::command]
async fn get_skin_profile() -> Result<SkinProfile, String> {
    skin::get_profile().await.map_err(|e| e.to_string())
}

/// Uploads a skin and keeps a copy in the local library.
///
/// The copy is written first: if Mojang rejects the file the user still has it
/// in the grid, and if the upload succeeds they can get back to this exact skin
/// later without hunting for the PNG again.
#[tauri::command]
async fn upload_skin(path: String, variant: String) -> Result<SkinProfile, String> {
    if let Err(e) = skinlib::store_file(&path, &variant).await {
        eprintln!("Could not add the skin to the library: {}", e);
    }
    skin::upload_skin(path, variant).await.map_err(|e| e.to_string())
}

// ---------------- saved skins ----------------

#[tauri::command]
async fn list_saved_skins() -> Result<Vec<SavedSkin>, String> {
    Ok(skinlib::list())
}

/// Applies a skin from the library. An empty `variant` uses the model the skin
/// was saved with.
#[tauri::command]
async fn apply_saved_skin(id: String, variant: String) -> Result<SkinProfile, String> {
    let path = skinlib::path_of(&id).map_err(|e| e.to_string())?;
    let variant = if variant.trim().is_empty() {
        skinlib::variant_of(&id)
    } else {
        variant
    };
    skin::upload_skin(path.to_string_lossy().to_string(), variant)
        .await
        .map_err(|e| e.to_string())
}

/// Stores the skin currently on the account, before it gets replaced.
#[tauri::command]
async fn save_current_skin(name: String) -> Result<SavedSkin, String> {
    let profile = skin::get_profile().await.map_err(|e| e.to_string())?;
    let variant = if profile.variant.eq_ignore_ascii_case("slim") { "slim" } else { "classic" };
    skinlib::store_url(&profile.skin_url, &name, variant)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn rename_saved_skin(id: String, name: String) -> Result<(), String> {
    skinlib::rename(&id, &name).map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_saved_skin(id: String) -> Result<(), String> {
    skinlib::delete(&id).map_err(|e| e.to_string())
}

/// Another player's skin, by name, into the library.
#[tauri::command]
async fn import_player_skin(name: String) -> Result<SavedSkin, String> {
    skinlib::import_player(&name).await.map_err(|e| e.to_string())
}

/// PNG files into the library without applying any of them. Skips what is
/// not a skin and says how many made it.
#[tauri::command]
async fn add_skin_files(paths: Vec<String>) -> Result<usize, String> {
    let mut added = 0;
    let mut last_error = None;
    for path in &paths {
        match skinlib::store_file(path, "classic").await {
            Ok(_) => added += 1,
            Err(e) => last_error = Some(e.to_string()),
        }
    }
    match (added, last_error) {
        (0, Some(e)) => Err(e),
        (n, _) => Ok(n),
    }
}

#[tauri::command]
async fn set_saved_skin_variant(id: String, variant: String) -> Result<(), String> {
    skinlib::set_variant(&id, &variant).map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_skin_variant(variant: String) -> Result<SkinProfile, String> {
    skin::set_variant(variant).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_cape(cape_id: String) -> Result<SkinProfile, String> {
    skin::set_cape(cape_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn logout() -> Result<Option<AccountInfo>, String> {
    // Only the account in use, not every account. This used to wipe the whole
    // list, which made "sign out, then sign in with the other one" - the thing
    // anybody would try first - lose the first account every time.
    let mut store = AccountStore::load();
    let active = store.active_uuid.clone();
    store.remove(&active);
    store.save().map_err(|e| e.to_string())?;

    Ok(store.active().map(|a| AccountInfo {
        username: a.username,
        uuid: a.uuid,
        offline: a.offline,
        active: true,
    }))
}

// ---------------- versions & loaders ----------------

#[tauri::command]
async fn list_versions() -> Result<VersionListResponse, String> {
    let manifest = fetch_version_manifest().await.map_err(|e| e.to_string())?;
    Ok(VersionListResponse {
        latest_release: manifest.latest.release,
        latest_snapshot: manifest.latest.snapshot,
        versions: manifest.versions,
    })
}

#[tauri::command]
async fn list_loaders(loader_name: String, mc_version: String) -> Result<Vec<LoaderVersion>, String> {
    loader::list_versions_for(&loader_name, &mc_version)
        .await
        .map_err(|e| e.to_string())
}

// ---------------- instances ----------------

#[tauri::command]
async fn list_instances() -> Result<Vec<Instance>, String> {
    Ok(instance::load_all())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn create_instance(
    name: String,
    mc_version: String,
    loader_name: String,
    loader_version: String,
    ram_mb: u32,
    parent_path: String,
    install_client_mod: bool,
    install_mineos: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Instance, String> {
    let cfg = state.config.lock().unwrap().clone();
    let created = instance::create(
        &cfg,
        name,
        mc_version,
        loader_name,
        loader_version,
        ram_mb,
        parent_path,
        install_client_mod,
    )
    .map_err(|e| e.to_string())?;
    if !install_mineos.unwrap_or(false) {
        return Ok(created);
    }
    let inst = instance::set_mineos(&created.id, true).map_err(|e| e.to_string())?;
    // Fetched right away when it fits; otherwise it waits for the first start
    if let Err(e) = launcher::mineos::sync(&inst).await {
        eprintln!("MineOS not installed yet: {e}");
    }
    Ok(inst)
}

#[derive(Serialize)]
struct InstanceUpdateResult {
    instance: Instance,
    /// True when the loader version changed, so the UI knows a reinstall is due.
    needs_reinstall: bool,
}

#[tauri::command]
async fn update_instance(
    app: tauri::AppHandle,
    id: String,
    name: String,
    ram_mb: u32,
    loader_version: String,
    install_client_mod: bool,
    install_mineos: Option<bool>,
) -> Result<InstanceUpdateResult, String> {
    let (mut instance, needs_reinstall) =
        instance::update(&id, name, ram_mb, loader_version, install_client_mod)
            .map_err(|e| e.to_string())?;
    if let Some(on) = install_mineos {
        instance = instance::set_mineos(&id, on).map_err(|e| e.to_string())?;
        // Ticking it fetches MineOS now, unticking takes it out now
        if let Err(e) = launcher::mineos::sync(&instance).await {
            eprintln!("MineOS not updated: {e}");
        }
    }

    // Reflect the toggle immediately rather than waiting for a reinstall.
    if install_client_mod {
        launcher::clientmod::install_client_mod(&app, &instance)
            .await
            .ok();
    } else {
        launcher::clientmod::remove_client_mod(&instance).ok();
    }

    Ok(InstanceUpdateResult { instance, needs_reinstall })
}

/// What a modpack holds, for the import dialog: read, nothing installed.
#[tauri::command]
async fn modpack_preview(archive_path: String) -> Result<modpack::PackPreview, String> {
    tauri::async_runtime::spawn_blocking(move || modpack::preview(&archive_path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Imports a modpack: into a new instance, or into `target_instance`; all of
/// it, or only the `selected` entries (PackEntry keys); with or without the
/// pack's own settings (always with them for a new instance).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn import_modpack(
    app: tauri::AppHandle,
    archive_path: String,
    parent_path: String,
    install_client_mod: bool,
    install_cosmetica: bool,
    target_instance: Option<String>,
    selected: Option<Vec<String>>,
    with_settings: Option<bool>,
    state: State<'_, AppState>,
) -> Result<ImportResult, String> {
    let cfg = state.config.lock().unwrap().clone();
    let target = target_instance.filter(|t| !t.is_empty());
    let opts = modpack::ImportOptions {
        install_client_mod,
        install_cosmetica,
        with_settings: target.is_none() || with_settings.unwrap_or(false),
        target,
        selected: selected.map(|s| s.into_iter().collect()),
    };
    modpack::import_modpack(&app, &cfg, archive_path, parent_path, opts)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn export_list(id: String, path: String) -> Result<Vec<launcher::export::ExportNode>, String> {
    tauri::async_runtime::spawn_blocking(move || launcher::export::list(&id, &path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn export_instance(
    app: tauri::AppHandle,
    id: String,
    paths: Vec<String>,
    format: String,
    dest: String,
) -> Result<launcher::export::ExportReport, String> {
    launcher::export::export(&app, &id, paths, &format, dest)
        .await
        .map_err(|e| e.to_string())
}

/// Copies an instance with everything in it. Off the async threads, because a
/// copy of a few gigabytes of worlds takes a while.
#[tauri::command]
async fn duplicate_instance(id: String) -> Result<Instance, String> {
    tauri::async_runtime::spawn_blocking(move || instance::duplicate(&id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_instance(id: String, delete_files: bool) -> Result<(), String> {
    instance::delete(&id, delete_files).map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_instance_folder(id: String) -> Result<(), String> {
    let inst = instance::get(&id).ok_or_else(|| "Instance not found".to_string())?;
    let dir = inst.dir();
    if !dir.exists() {
        return Err(format!("Folder no longer exists: {}", dir.display()));
    }

    let result = if cfg!(target_os = "windows") {
        std::process::Command::new("explorer").arg(&dir).spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(&dir).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(&dir).spawn()
    };

    // Windows explorer.exe returns a non-zero exit code even on success, so we
    // only treat a failure to spawn at all as an error.
    result.map_err(|e| format!("Could not open the folder: {}", e))?;
    Ok(())
}

/// Downloads everything this instance needs: vanilla version, Java runtime,
/// and - if selected - the mod loader.
#[tauri::command]
async fn install_instance(
    app: tauri::AppHandle,
    id: String,
    state: State<'_, AppState>,
) -> Result<Instance, String> {
    let cfg = state.config.lock().unwrap().clone();
    install_instance_with(&app, &cfg, &id).await
}

/// Everything install_instance does, callable from other commands - the
/// version switch below installs the new version through exactly this.
async fn install_instance_with(
    app: &tauri::AppHandle,
    cfg: &LauncherConfig,
    id: &str,
) -> Result<Instance, String> {
    let app = app.clone();
    let cfg = cfg.clone();
    let mut inst = instance::get(id).ok_or_else(|| "Instance not found".to_string())?;

    if inst.loader == launcher::horizon::LOADER {
        return install_horizon(&app, &cfg, inst).await;
    }

    // 1. vanilla base (client jar, libraries, assets, java)
    launcher::download::install_version(app.clone(), cfg.clone(), inst.mc_version.clone())
        .await
        .map_err(|e| e.to_string())?;

    // 2. mod loader on top
    if inst.loader != "vanilla" {
        let loaders = loader::list_versions_for(&inst.loader, &inst.mc_version)
            .await
            .map_err(|e| e.to_string())?;
        // A version the user pinned wins; otherwise take the newest stable one.
        let chosen = if !inst.loader_version.is_empty() {
            loaders
                .iter()
                .find(|l| l.version == inst.loader_version)
                .cloned()
                .unwrap_or(loader::LoaderVersion {
                    version: inst.loader_version.clone(),
                    stable: true,
                })
        } else {
            loaders
                .iter()
                .find(|l| l.stable)
                .or_else(|| loaders.first())
                .cloned()
                .ok_or_else(|| {
                    format!(
                        "No {} version available for Minecraft {}",
                        inst.loader, inst.mc_version
                    )
                })?
        };

        let version_id = match inst.loader.as_str() {
            "fabric" | "quilt" => loader::install_loader(
                &app,
                &cfg,
                &inst.loader,
                &inst.mc_version,
                &chosen.version,
            )
            .await,
            "forge" | "neoforge" => loader::install_forge_like(
                &app,
                &cfg,
                &inst.loader,
                &inst.mc_version,
                &chosen.version,
            )
            .await,
            other => Err(anyhow::anyhow!("Unsupported loader: {}", other)),
        }
        .map_err(|e| e.to_string())?;

        inst.loader_version = chosen.version.clone();
        inst.version_id = version_id;
    } else {
        inst.version_id = inst.mc_version.clone();
    }

    instance::upsert(inst.clone()).map_err(|e| e.to_string())?;

    // The companion mod goes in last, after the loader exists. Cosmetica is
    // not touched here - install_instance also runs on reinstall, and a user
    // who removed Cosmetica should not get it back.
    launcher::clientmod::install_extras(&app, &inst, false).await;

    Ok(inst)
}

/// A Horizon instance: Minecraft 26.3 with its Java runtime (the files
/// Horizon is prepared from), then Horizon itself, its resources, and Space
/// Client for Horizon. See launcher/horizon.rs.
async fn install_horizon(
    app: &tauri::AppHandle,
    cfg: &LauncherConfig,
    mut inst: Instance,
) -> Result<Instance, String> {
    if !launcher::horizon::supported() {
        return Err("Horizon has no build for this computer (it runs on Windows x64, Linux x64 and Apple Silicon Macs).".into());
    }
    launcher::download::install_version(app.clone(), cfg.clone(), launcher::horizon::MC_VERSION.to_string())
        .await
        .map_err(|e| e.to_string())?;
    let progress = launcher::horizon::progress_bar(app);
    launcher::horizon::install_game(&progress, cfg).await.map_err(|e| format!("Horizon could not be installed: {e}"))?;
    launcher::horizon::prepare(&progress, cfg).await.map_err(|e| format!("Horizon could not be prepared: {e}"))?;
    inst.mc_version = launcher::horizon::MC_VERSION.to_string();
    inst.version_id = launcher::horizon::LOADER.to_string();
    instance::upsert(inst.clone()).map_err(|e| e.to_string())?;
    match launcher::horizon::install_mod(cfg, &inst) {
        Ok(Some(note)) => eprintln!("{note}"),
        Ok(None) => {}
        Err(e) => eprintln!("Space Client for Horizon not set up - {e}"),
    }
    launcher::progress::emit_progress(
        app,
        launcher::progress::InstallProgress { stage: "done".into(), current: 1, total: 1, file: "Horizon".into() },
    );
    Ok(inst)
}

/// Whether Horizon has a build for this computer, for the loader list.
#[tauri::command]
fn horizon_supported() -> bool {
    launcher::horizon::supported()
}

#[derive(serde::Serialize)]
struct VersionChange {
    instance: Instance,
    /// How many worlds were backed up before anything changed
    backed_up: usize,
    mods: launcher::mods::MigrationReport,
}

/// Moves an instance to another Minecraft version and keeps everything in it.
///
/// Worlds, settings, resource packs, shaders, screenshots and the mods folder
/// all stay where they are: the instance's folder is not touched, only what it
/// launches. In order:
///
/// 1. Every world is backed up first. A world opened in a newer version cannot
///    be opened in the older one again, so this is the way back.
/// 2. The new version and a loader for it are installed. If that fails the
///    instance goes back to the version it had, untouched.
/// 3. Mods are moved onto their builds for the new version; any without one is
///    parked in mods/incompatible instead of deleted.
/// 4. The Space Client mod for the new version goes in through the usual path.
#[tauri::command]
async fn change_instance_version(
    app: tauri::AppHandle,
    id: String,
    mc_version: String,
    state: State<'_, AppState>,
) -> Result<VersionChange, String> {
    if state.running.lock().unwrap().contains_key(&id) {
        return Err("Close the game first - the version cannot change while it is running.".into());
    }
    let cfg = state.config.lock().unwrap().clone();
    let before = instance::get(&id).ok_or_else(|| "Instance not found".to_string())?;
    let mc_version = mc_version.trim().to_string();
    if mc_version.is_empty() {
        return Err("Pick a Minecraft version.".into());
    }
    if mc_version == before.mc_version {
        return Err(format!("This instance is already on Minecraft {}.", mc_version));
    }
    if before.loader == launcher::horizon::LOADER {
        return Err("Horizon plays Minecraft 26.3 only.".into());
    }

    // Asked before anything is changed: switching to a version the loader does
    // not support yet would leave an instance that cannot start
    if before.loader != "vanilla" {
        let available = loader::list_versions_for(&before.loader, &mc_version)
            .await
            .map_err(|e| e.to_string())?;
        if available.is_empty() {
            return Err(format!(
                "{} is not available for Minecraft {} yet, so the instance stays on {}.",
                before.loader, mc_version, before.mc_version
            ));
        }
    }

    // 1. worlds first
    let backups = launcher::backup::run_all(&id, cfg.backup_keep.max(1) as usize + 1);
    // Without its backup a world opened in the new version has no way back,
    // so a failed one stops the change before anything has been touched
    if !backups.skipped.is_empty() {
        return Err(format!(
            "A world could not be backed up, so nothing was changed: {}",
            backups.skipped.join("; ")
        ));
    }
    let backed_up = backups.made.len();

    // 2. the new version
    let mut switched = before.clone();
    switched.mc_version = mc_version.clone();
    switched.loader_version = String::new();
    switched.version_id = String::new();
    instance::upsert(switched).map_err(|e| e.to_string())?;

    let installed = match install_instance_with(&app, &cfg, &id).await {
        Ok(inst) => inst,
        Err(e) => {
            // Back to how it was: the old version's files are still in the
            // shared cache, so the old record launches as before
            instance::upsert(before.clone()).ok();
            return Err(format!("Minecraft {} could not be installed, the instance stays on {}: {}",
                mc_version, before.mc_version, e));
        }
    };

    // 3. mods
    let mods = launcher::mods::migrate_mods(&app, &installed)
        .await
        .map_err(|e| e.to_string())?;

    // 4. the Space Client mod for this version (install_instance_with already
    // asked once; asking again after the mods folder settled is harmless)
    launcher::clientmod::install_extras(&app, &installed, false).await;

    Ok(VersionChange { instance: installed, backed_up, mods })
}

/// Fetches the newest companion mod into one instance, without the version,
/// libraries and loader that a full reinstall drags along.
///
/// This is what the button on the instance card does. It exists separately
/// because "get me the newest mod" and "build this instance again" are two
/// different wishes, and only one of them should cost a few hundred megabytes.
#[tauri::command]
async fn update_client_mod(
    app: tauri::AppHandle,
    id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let inst = instance::get(&id).ok_or_else(|| "Instance not found".to_string())?;

    // Replacing a jar under a running game does not take effect and can fail
    // outright on Windows, where the file is held open.
    if state.running.lock().unwrap().contains_key(&id) {
        return Err("Close the game first - the mod cannot be replaced while it is running.".into());
    }
    if !inst.install_client_mod {
        return Err("The Space Client mod is switched off for this instance.".into());
    }
    if inst.loader == launcher::horizon::LOADER {
        // Space Client is built into the game: updating it is updating Horizon
        let cfg = state.config.lock().unwrap().clone();
        launcher::horizon::update_before_launch(&app, &cfg, false).await.map_err(|e| e.to_string())?;
        return launcher::horizon::install_mod(&cfg, &inst)
            .map(|note| note.unwrap_or_else(|| "Horizon + Space Client".into()))
            .map_err(|e| e.to_string());
    }
    if !launcher::clientmod::supports_loader(&inst.loader) {
        return Err(format!(
            "The Space Client mod needs Fabric or Quilt, and this instance is {}.",
            inst.loader
        ));
    }

    match launcher::clientmod::install_client_mod(&app, &inst).await {
        Ok(Some(tag)) => Ok(tag),
        // A release that carries no jar, or one built for another Minecraft
        // version. install_client_mod has already said which through the
        // progress channel; the caller gets an empty tag and leaves it at that.
        Ok(None) => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
async fn launch_instance(
    app: tauri::AppHandle,
    id: String,
    // An account other than the active one, by UUID: a start asked for from
    // inside the game (launch_requests). None plays as the active account.
    account: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    // Signing in is mandatory - no offline fallback.
    let account = match account.filter(|a| !a.is_empty()) {
        Some(uuid) => auth::account_for(&uuid)
            .await
            .map_err(|e| format!("That account could not be used: {}", e))?,
        None => auth::current_account()
            .await
            .map_err(|e| format!("Please sign in with Microsoft first. ({})", e))?,
    };

    let cfg = state.config.lock().unwrap().clone();
    let inst = instance::get(&id).ok_or_else(|| "Instance not found".to_string())?;

    // Starting an instance that is already running is allowed - a second copy
    // for a second account, an alt on another server. Everything below that
    // rewrites files is skipped for that copy: the mods folder, the shared
    // settings and the worlds belong to the game that is already reading them.
    let already_running = state.running.lock().unwrap().contains_key(&id);
    let horizon = inst.loader == launcher::horizon::LOADER;

    // The newest companion mod, before Java starts - which is the only moment
    // it can be for the same reason the profile below is applied here: Fabric
    // reads the mods folder once, at startup.
    //
    // Nothing in here is fatal. Being offline, a rate limit, or a release that
    // does not fit this Minecraft version are all reasons to play with the jar
    // that is already in the folder, not reasons to refuse to start the game.
    // Horizon: the newest build (Space Client is in the game itself) and its
    // resources, so an instance made before an update just plays. Not while
    // another Horizon game is open: they share the game's folder.
    if horizon && !already_running {
        let others = {
            let running = state.running.lock().unwrap();
            instance::load_all()
                .iter()
                .any(|i| i.loader == launcher::horizon::LOADER && running.contains_key(&i.id))
        };
        launcher::horizon::update_before_launch(&app, &cfg, others)
            .await
            .map_err(|e| format!("Horizon could not be installed: {e}"))?;
        match launcher::horizon::install_mod(&cfg, &inst) {
            Ok(Some(note)) => eprintln!("{note}"),
            Ok(None) => {}
            Err(e) => eprintln!("Space Client for Horizon not set up - {e}"),
        }
    }
    if !horizon
        && !already_running
        && cfg.auto_update_client_mod
        && inst.install_client_mod
        && launcher::clientmod::supports_loader(&inst.loader)
    {
        match launcher::clientmod::install_client_mod(&app, &inst).await {
            Ok(Some(tag)) => eprintln!("Space Client mod: {tag}"),
            Ok(None) => {}
            Err(e) => eprintln!("Space Client mod not refreshed - {e}"),
        }
    }
    if !horizon && !already_running && inst.install_mineos {
        match launcher::mineos::sync(&inst).await {
            Ok(Some(note)) => eprintln!("{note}"),
            Ok(None) => {}
            Err(e) => eprintln!("MineOS not refreshed - {e}"),
        }
    }

    // The mods folder is put into the chosen server's shape before Java
    // starts, because that is the only moment it can be: Fabric reads the
    // folder once, at startup, and nothing can change the set afterwards.
    // Same reason as apply_server_profile: a second launch of an instance that
    // is already up would rewrite the mods folder under the running one.
    let active = launcher::serverprofiles::load(&id).active;
    if !horizon && !already_running && !active.is_empty() {
        match launcher::serverprofiles::apply(&id, &active) {
            Ok(applied) => {
                if !applied.failed.is_empty() {
                    return Err(format!(
                        "The profile for {} could not be applied: {}",
                        active,
                        applied.failed.join("; ")
                    ));
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }

    // Before the game opens the world, not after: a copy taken while the game
    // holds the files is a copy of a world mid-write.
    if !already_running && cfg.backup_on_launch {
        let report = launcher::backup::run_all(&id, cfg.backup_keep.max(1) as usize);
        for skipped in &report.skipped {
            // Not fatal. Losing a backup is bad; refusing to let somebody play
            // because of it is worse, so it is said out loud and play goes on.
            eprintln!("backup skipped - {skipped}");
        }
    }

    // Shared keybinds, server list and Space Client setup, put in place while
    // nothing is reading them
    // Horizon takes its own share: keybinds, resource packs, server list
    if !already_running {
        let running: Vec<String> = state.running.lock().unwrap().keys().cloned().collect();
        if horizon {
            launcher::settings_sync::before_launch_horizon(&cfg, &inst, &running);
        } else {
            launcher::settings_sync::before_launch(&cfg, &inst, &running);
        }
    }

    let join = launcher::serverprofiles::auto_join_address(&id);

    let child = if horizon {
        launcher::horizon::launch(&app, &cfg, &inst, &account, join.as_deref())
    } else {
        launcher::launch::launch_instance(&app, &cfg, &inst, &account, join.as_deref())
    }
    .map_err(|e| e.to_string())?;

    instance::mark_played(&id);
    static NEXT_RUN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let run = NEXT_RUN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    state.running.lock().unwrap().entry(id.clone()).or_default().push((run, child));

    // Now Playing for Space Client in Horizon: the launcher reads the player
    // and the lyrics for the sandboxed mod while the game runs (music.rs)
    if horizon && inst.install_client_mod {
        let running = state.running.clone();
        let watched = id.clone();
        launcher::music::spawn_bridge(
            inst.game_dir(),
            std::sync::Arc::new(move || running.lock().map(|m| m.contains_key(&watched)).unwrap_or(false)),
        );
    }

    // Poll for the process ending so the console can close itself and the
    // entry does not linger in the registry.
    let running = state.running.clone();
    let app_clone = app.clone();
    let watch_id = id.clone();
    let sync_cfg = cfg.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let mut map = match running.lock() {
            Ok(m) => m,
            Err(_) => return,
        };
        let Some(runs) = map.get_mut(&watch_id) else { return };
        let Some(at) = runs.iter().position(|(n, _)| *n == run) else { return };
        let finished = match runs[at].1.try_wait() {
            Ok(Some(status)) => Some(status.code().unwrap_or(-1)),
            Ok(None) => None,
            Err(_) => Some(-1),
        };
        if let Some(code) = finished {
            runs.remove(at);
            let last = runs.is_empty();
            if last {
                map.remove(&watch_id);
            }
            drop(map);
            // What the source instance changed becomes the shared setup when
            // its last copy closes, not at the next launch
            if last {
                launcher::settings_sync::after_exit(&sync_cfg, &watch_id);
            }
            let _ = app_clone.emit(
                "game://exit",
                GameExit {
                    instance_id: watch_id.clone(),
                    code,
                },
            );
            return;
        }
    });

    Ok(())
}

// ---------------- Bedrock ----------------

/// What the home screen shows in Bedrock mode: whether Bedrock is installed,
/// its version, and whether our resource pack is in place.
#[tauri::command]
fn bedrock_info() -> launcher::bedrock::BedrockInfo {
    launcher::bedrock::info(launcher::bedrock_pack::is_installed())
}

/// Switches the home screen between Java and Bedrock. Anything but "bedrock"
/// is read as Java, so an unexpected value falls back to the safe default.
#[tauri::command]
async fn set_edition(edition: String, state: State<'_, AppState>) -> Result<LauncherConfig, String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.edition = if edition == "bedrock" { "bedrock".into() } else { "java".into() };
    cfg.save().map_err(|e| e.to_string())?;
    Ok(cfg.clone())
}

/// The colour theme and its background animation. Saved the moment it is
/// picked rather than with the settings' Save button: a theme is something you
/// look at while choosing, and having it revert on leaving the page would be
/// a surprise.
#[tauri::command]
async fn set_appearance(
    theme: String,
    bg_animation: bool,
    state: State<'_, AppState>,
) -> Result<LauncherConfig, String> {
    // "light", "dark" and "system" are the 2.x launcher's; the rest are the
    // 1.x colour themes, still accepted so an old config keeps loading.
    const THEMES: [&str; 9] = ["light", "dark", "system", "space", "nebula", "ocean", "ember", "forest", "sakura"];
    let mut cfg = state.config.lock().unwrap();
    cfg.theme = if THEMES.contains(&theme.as_str()) { theme } else { "light".into() };
    cfg.bg_animation = bg_animation;
    cfg.save().map_err(|e| e.to_string())?;
    Ok(cfg.clone())
}

/// Shared settings: what is synced, from where, and when it was last taken.
#[tauri::command]
fn get_sync_status(state: State<'_, AppState>) -> launcher::settings_sync::SyncStatus {
    let cfg = state.config.lock().unwrap().clone();
    launcher::settings_sync::status(&cfg)
}

#[tauri::command]
fn set_sync(
    enabled: bool,
    source: String,
    state: State<'_, AppState>,
) -> Result<launcher::settings_sync::SyncStatus, String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.sync_settings = enabled;
    cfg.sync_source = if source.trim().is_empty() { "auto".into() } else { source };
    cfg.save().map_err(|e| e.to_string())?;
    Ok(launcher::settings_sync::status(&cfg))
}

#[tauri::command]
fn open_shared_settings(state: State<'_, AppState>) -> Result<(), String> {
    let cfg = state.config.lock().unwrap().clone();
    let dir = launcher::settings_sync::shared_dir(&cfg);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    open_folder(&dir)
}

/// Takes the settings from the source now and gives them to every instance
/// that is not running. Returns how many received them.
#[tauri::command]
fn sync_now(state: State<'_, AppState>) -> Result<u32, String> {
    let cfg = state.config.lock().unwrap().clone();
    let running: Vec<String> = state.running.lock().unwrap().keys().cloned().collect();
    launcher::settings_sync::sync_all(&cfg, &running).map_err(|e| e.to_string())
}

/// Opens the installed Minecraft Bedrock. No instance, no account check and no
/// process to watch: Windows owns the game's lifetime once the protocol hands
/// it over, so there is nothing to put in the running list.
#[tauri::command]
fn launch_bedrock() -> Result<(), String> {
    launcher::bedrock::launch()
}

/// Puts the Space Client resource pack into Bedrock's pack folder, then reports
/// the refreshed state so the view can update in one round trip.
#[tauri::command]
fn install_bedrock_pack() -> Result<launcher::bedrock::BedrockInfo, String> {
    launcher::bedrock_pack::install()?;
    Ok(launcher::bedrock::info(launcher::bedrock_pack::is_installed()))
}

#[tauri::command]
fn remove_bedrock_pack() -> Result<launcher::bedrock::BedrockInfo, String> {
    launcher::bedrock_pack::uninstall()?;
    Ok(launcher::bedrock::info(launcher::bedrock_pack::is_installed()))
}

#[tauri::command]
async fn kill_instance(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let mut map = state.running.lock().unwrap();
    match map.get_mut(&id) {
        Some(runs) => {
            // Every copy of this instance; the console that asks shows them all
            for (_, child) in runs.iter_mut() {
                child.kill().map_err(|e| format!("Could not stop the game: {}", e))?;
            }
            map.remove(&id);
            Ok(())
        }
        None => Err("This instance is not running.".to_string()),
    }
}

/// The Minecraft versions and loaders the newest Space Client mod has builds
/// for, as [mc, loader] pairs.
#[tauri::command]
async fn mod_builds() -> Result<Vec<(String, String)>, String> {
    launcher::clientmod::supported_builds().await.map_err(|e| e.to_string())
}

/// How many copies of each instance are running, in one call.
#[tauri::command]
fn running_counts(state: State<'_, AppState>) -> HashMap<String, usize> {
    state
        .running
        .lock()
        .unwrap()
        .iter()
        .map(|(id, runs)| (id.clone(), runs.len()))
        .collect()
}

#[tauri::command]
async fn is_running(id: String, state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.running.lock().unwrap().contains_key(&id))
}

/// Uploads this instance's newest crash report or log and returns what mclo.gs
/// makes of it.
#[tauri::command]
async fn analyse_crash(id: String) -> Result<crash::CrashReport, String> {
    crash::analyse(&id).await.map_err(|e| e.to_string())
}

// ---------------- mods (Modrinth) ----------------

#[tauri::command]
async fn search_mods(
    query: String,
    instance_id: String,
    project_type: String,
    categories: Vec<String>,
    offset: u32,
) -> Result<Vec<ModHit>, String> {
    let inst = instance::get(&instance_id).ok_or_else(|| "Instance not found".to_string())?;
    mods::search(
        query,
        inst.mc_version,
        inst.loader,
        project_type,
        categories,
        offset,
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_project_versions(
    project_id: String,
    instance_id: String,
    project_type: String,
) -> Result<Vec<ProjectVersion>, String> {
    mods::list_versions(project_id, instance_id, project_type)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn install_mod(
    app: tauri::AppHandle,
    instance_id: String,
    project_id: String,
    project_type: String,
) -> Result<Vec<InstalledMod>, String> {
    mods::install_mod(&app, instance_id, project_id, project_type)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn install_project_version(
    app: tauri::AppHandle,
    instance_id: String,
    project_id: String,
    version_id: String,
    project_type: String,
) -> Result<InstalledMod, String> {
    mods::install_specific_version(&app, instance_id, project_id, version_id, project_type)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_installed_mods(
    instance_id: String,
    project_type: String,
) -> Result<Vec<InstalledMod>, String> {
    mods::list_installed(&instance_id, &project_type)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn remove_mod(
    instance_id: String,
    filename: String,
    project_type: String,
) -> Result<(), String> {
    mods::remove_mod(&instance_id, &filename, &project_type).map_err(|e| e.to_string())
}

/// Switches a mod, resource pack or shader on or off without deleting it.
#[tauri::command]
async fn set_mod_enabled(
    instance_id: String,
    filename: String,
    project_type: String,
    enabled: bool,
) -> Result<(), String> {
    mods::set_mod_enabled(&instance_id, &filename, &project_type, enabled)
        .map_err(|e| e.to_string())
}

/// Pulls in every required dependency that is not installed yet.
#[tauri::command]
async fn install_missing_dependencies(
    app: tauri::AppHandle,
    instance_id: String,
) -> Result<Vec<InstalledMod>, String> {
    mods::install_missing_dependencies(&app, &instance_id)
        .await
        .map_err(|e| e.to_string())
}

/// Puts every installed mod onto a version that fits this instance, and parks
/// the ones that have none.
#[tauri::command]
async fn repair_instance_mods(
    app: tauri::AppHandle,
    instance_id: String,
) -> Result<RepairReport, String> {
    mods::repair_instance(&app, instance_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_mod_updates(instance_id: String) -> Result<Vec<ModUpdate>, String> {
    mods::check_updates(instance_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn update_mod(
    app: tauri::AppHandle,
    instance_id: String,
    project_id: String,
) -> Result<InstalledMod, String> {
    mods::update_mod(&app, instance_id, project_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn update_all_mods(app: tauri::AppHandle, instance_id: String) -> Result<u32, String> {
    mods::update_all(&app, instance_id).await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// per-server mod profiles
// ---------------------------------------------------------------------------

#[tauri::command]
fn list_game_servers(instance_id: String) -> Result<launcher::serverlist::ServerList, String> {
    let inst = instance::get(&instance_id).ok_or_else(|| "Instance not found".to_string())?;
    Ok(launcher::serverlist::read(&inst.game_dir()))
}

#[tauri::command]
fn list_instance_mod_files(instance_id: String) -> Result<Vec<(String, bool)>, String> {
    let inst = instance::get(&instance_id).ok_or_else(|| "Instance not found".to_string())?;
    Ok(launcher::mods::scan_content(&inst, "mod"))
}

#[tauri::command]
fn get_server_profiles(instance_id: String) -> Result<launcher::serverprofiles::ProfileFile, String> {
    Ok(launcher::serverprofiles::load(&instance_id))
}

#[tauri::command]
fn save_server_profiles(
    instance_id: String,
    file: launcher::serverprofiles::ProfileFile,
) -> Result<(), String> {
    launcher::serverprofiles::save(&instance_id, &file).map_err(|e| e.to_string())
}

/// Applying means renaming jars. Doing that under a running game is a way to
/// break it from outside: the JVM holds those files open, and what happens next
/// depends on the operating system rather than on anything this code decides -
/// a rename that fails on Windows and silently succeeds elsewhere, leaving a
/// running game whose classes no longer match the files behind them.
///
/// So it is refused while the instance is up. The profile still applies on the
/// next launch, which is the only moment it can take effect anyway.
#[tauri::command]
async fn apply_server_profile(
    instance_id: String,
    address: String,
    state: State<'_, AppState>,
) -> Result<launcher::serverprofiles::Applied, String> {
    if state.running.lock().unwrap().contains_key(&instance_id) {
        return Err("Close the game first - mods cannot be switched while it is running.".into());
    }
    launcher::serverprofiles::apply(&instance_id, &address).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// world backups
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// CurseForge, the second source
// ---------------------------------------------------------------------------

/// Whether the CurseForge source can be used here - a key from the build, or
/// one typed into Settings. The browser asks before it offers the source.
#[tauri::command]
fn curseforge_ready(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(launcher::curseforge::have_key(
        &state.config.lock().unwrap().curseforge_key,
    ))
}

#[tauri::command]
async fn search_curseforge(
    query: String,
    mc_version: String,
    loader: String,
    project_type: String,
    offset: u32,
    state: State<'_, AppState>,
) -> Result<Vec<launcher::mods::ModHit>, String> {
    let key = launcher::curseforge::effective_key(
        &state.config.lock().unwrap().curseforge_key,
    );
    launcher::curseforge::search(&key, query, mc_version, loader, project_type, offset)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_curseforge_files(
    project_id: String,
    mc_version: String,
    loader: String,
    state: State<'_, AppState>,
) -> Result<Vec<launcher::mods::ProjectVersion>, String> {
    let key = launcher::curseforge::effective_key(
        &state.config.lock().unwrap().curseforge_key,
    );
    launcher::curseforge::list_versions(&key, project_id, mc_version, loader)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn install_curseforge_file(
    instance_id: String,
    project_id: String,
    file_id: String,
    project_type: String,
    title: String,
    icon_url: String,
    state: State<'_, AppState>,
) -> Result<launcher::mods::InstalledMod, String> {
    let key = launcher::curseforge::effective_key(
        &state.config.lock().unwrap().curseforge_key,
    );
    launcher::curseforge::install(
        &key, instance_id, project_id, file_id, project_type, title, icon_url,
    )
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn list_worlds(instance_id: String) -> Result<Vec<String>, String> {
    Ok(launcher::backup::list_worlds(&instance_id))
}

#[tauri::command]
fn list_backups(instance_id: String) -> Result<Vec<launcher::backup::BackupEntry>, String> {
    Ok(launcher::backup::list(&instance_id))
}

/// Packs one world, or every world when no name is given.
#[tauri::command]
async fn backup_world(
    instance_id: String,
    world: Option<String>,
    state: State<'_, AppState>,
) -> Result<launcher::backup::BackupReport, String> {
    let keep = state.config.lock().unwrap().backup_keep.max(1) as usize;

    let mut report = launcher::backup::BackupReport::default();
    match world {
        Some(name) => match launcher::backup::create(&instance_id, &name) {
            Ok(file) => {
                report.made.push(file);
                report.removed = launcher::backup::prune(&instance_id, &name, keep);
            }
            Err(e) => return Err(e.to_string()),
        },
        None => report = launcher::backup::run_all(&instance_id, keep),
    }
    Ok(report)
}

/// Puts a world back. Refused while the instance is running, for the same
/// reason the mod profiles are: the game holds those files open.
#[tauri::command]
async fn restore_backup(
    instance_id: String,
    file: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if state.running.lock().unwrap().contains_key(&instance_id) {
        return Err("Close the game first - a world cannot be replaced while it is open.".into());
    }
    launcher::backup::restore(&instance_id, &file).map_err(|e| e.to_string())
}

/// Puts every mod back on. Refused while the game is running, like every other
/// path that renames those files.
#[tauri::command]
async fn enable_all_mods(
    instance_id: String,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    if state.running.lock().unwrap().contains_key(&instance_id) {
        return Err("Close the game first - mods cannot be switched while it is running.".into());
    }
    launcher::serverprofiles::enable_all(&instance_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_backup(instance_id: String, file: String) -> Result<(), String> {
    launcher::backup::remove(&instance_id, &file).map_err(|e| e.to_string())
}

// ---------------- clips ----------------

#[tauri::command]
fn clip_status() -> launcher::clips::ClipStatus {
    launcher::clips::status()
}

#[tauri::command]
fn clip_settings() -> launcher::clips::CaptureSettings {
    launcher::clips::load_capture()
}

#[tauri::command]
fn set_clip_settings(
    settings: launcher::clips::CaptureSettings,
) -> Result<launcher::clips::ClipStatus, String> {
    launcher::clips::save_capture(&settings)?;
    // Applied at once rather than on the next sweep: a person who just moved
    // the length slider expects the next clip to be that long.
    launcher::clips::stop();
    launcher::clips::tend();
    Ok(launcher::clips::status())
}

#[tauri::command]
fn list_audio_devices() -> Vec<launcher::clips::AudioDevice> {
    launcher::clips::list_devices()
}

#[tauri::command]
async fn install_ffmpeg(app: tauri::AppHandle) -> Result<String, String> {
    fetch_ffmpeg(&app).await
}

/// Downloads FFmpeg and tells the window how far along it is, by the button
/// or by itself when clips are wanted and it is missing.
async fn fetch_ffmpeg(app: &tauri::AppHandle) -> Result<String, String> {
    let progress = {
        let app = app.clone();
        move |done: u64, total: u64| {
            let _ = app.emit("ffmpeg-progress", serde_json::json!({ "done": done, "total": total }));
        }
    };
    let result = launcher::clips::ensure_ffmpeg(progress).await;
    let _ = app.emit("ffmpeg-finished", serde_json::json!({
        "ok": result.is_ok(),
        "message": match &result { Ok(m) => m.clone(), Err(e) => e.clone() },
    }));
    result
}

#[tauri::command]
fn list_clips() -> Vec<launcher::clips::Clip> {
    launcher::clips::list_clips()
}

#[tauri::command]
fn save_clip_now() -> Result<String, String> {
    let status = launcher::clips::status();
    launcher::clips::save_clip(status.seconds)
}

#[tauri::command]
fn delete_clip(name: String) -> Result<(), String> {
    launcher::clips::delete_clip(&name)
}

#[tauri::command]
fn open_clip_folder() -> Result<(), String> {
    let dir = launcher::clips::out_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    open_folder(&dir)
}

fn open_folder(dir: &std::path::Path) -> Result<(), String> {
    let result = if cfg!(target_os = "windows") {
        std::process::Command::new("explorer").arg(dir).spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(dir).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(dir).spawn()
    };
    result.map_err(|e| format!("Could not open the folder: {}", e))?;
    Ok(())
}

fn main() {
    // WebKitGTK's DMA-BUF renderer leaves the whole window blank white on a
    // good share of Linux machines - NVIDIA drivers and some Wayland sessions
    // above all. Turning it off costs nothing visible elsewhere. Only set when
    // the user has not chosen for themselves.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    // The file dialogs are GTK windows of their own and follow the desktop's
    // theme, which put a white dialog over the black launcher. Dark unless
    // the user has picked a GTK theme on purpose.
    #[cfg(target_os = "linux")]
    if std::env::var_os("GTK_THEME").is_none() {
        std::env::set_var("GTK_THEME", "Adwaita:dark");
    }

    let config = LauncherConfig::load();
    config.ensure_dirs().ok();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .manage(AppState {
            config: Mutex::new(config),
            running: Arc::new(Mutex::new(HashMap::new())),
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            set_install_path,
            set_settings,
            check_update,
            download_update,
            bundle_info,
            install_bundle,
            run_installer,
            get_account,
            start_login,
            complete_login,
            logout,
            login_offline,
            list_accounts,
            switch_account,
            remove_account,
            get_skin_profile,
            upload_skin,
            list_saved_skins,
            apply_saved_skin,
            save_current_skin,
            rename_saved_skin,
            delete_saved_skin,
            set_skin_variant,
            import_player_skin,
            add_skin_files,
            set_saved_skin_variant,
            set_cape,
            list_versions,
            list_loaders,
            list_instances,
            create_instance,
            update_instance,
            import_modpack,
            modpack_preview,
            export_list,
            duplicate_instance,
            export_instance,
            delete_instance,
            open_instance_folder,
            install_instance,
            change_instance_version,
            update_client_mod,
            horizon_supported,
            launch_instance,
            bedrock_info,
            set_edition,
            set_appearance,
            get_sync_status,
            set_sync,
            sync_now,
            open_shared_settings,
            launch_bedrock,
            install_bedrock_pack,
            remove_bedrock_pack,
            kill_instance,
            is_running,
            running_counts,
            mod_builds,
            analyse_crash,
            search_mods,
            list_project_versions,
            install_mod,
            install_project_version,
            list_installed_mods,
            remove_mod,
            set_mod_enabled,
            install_missing_dependencies,
            repair_instance_mods,
            check_mod_updates,
            update_mod,
            update_all_mods,
            list_game_servers,
            list_instance_mod_files,
            get_server_profiles,
            save_server_profiles,
            apply_server_profile,
            list_worlds,
            list_backups,
            backup_world,
            restore_backup,
            delete_backup,
            enable_all_mods,
            curseforge_ready,
            search_curseforge,
            list_curseforge_files,
            install_curseforge_file,
            clip_status,
            clip_settings,
            set_clip_settings,
            list_audio_devices,
            install_ffmpeg,
            list_clips,
            save_clip_now,
            delete_clip,
            open_clip_folder,
        ])
        .setup(|app| {
            // The clip keeper: starts and stops the recorder as the game and
            // the launcher ask for it, and picks up the key presses the mod
            // left in its folder. A sweep twice a second, which is well under
            // what anybody notices between pressing the key and the clip
            // appearing, and cheap enough to leave running all session.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let made = tauri::async_runtime::spawn_blocking(|| {
                        launcher::clips::tend();
                        launcher::clips::take_requests()
                    })
                    .await
                    .unwrap_or_default();

                    for file in made {
                        let _ = handle.emit("clip-saved", file);
                    }
                    // Clips are wanted and FFmpeg is not there: fetch it now
                    // rather than waiting for somebody to find a button.
                    let auto = tauri::async_runtime::spawn_blocking(launcher::clips::should_auto_install)
                        .await
                        .unwrap_or(false);
                    if auto {
                        let app = handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = fetch_ffmpeg(&app).await;
                        });
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                }
            });

            // Starts asked for from inside the game: an instance as a chosen
            // account (launcher/launch_requests.rs). The window hears of each
            // so its play button and running list follow.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let requests = tauri::async_runtime::spawn_blocking(launcher::launch_requests::take)
                        .await
                        .unwrap_or_default();
                    for request in requests {
                        let name = instance::get(&request.instance).map(|i| i.name).unwrap_or_default();
                        let result = launch_instance(
                            handle.clone(),
                            request.instance.clone(),
                            Some(request.account.clone()),
                            handle.state::<AppState>(),
                        )
                        .await;
                        let _ = handle.emit("ingame-launch", serde_json::json!({
                            "instance": request.instance,
                            "name": name,
                            "error": result.err(),
                        }));
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Space Client");
}
