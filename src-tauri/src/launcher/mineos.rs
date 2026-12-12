//! MineOS as an option per instance: the "MineOS" tick when creating an
//! instance or editing it (pencil).
//!
//! The jar lives in the public Space-Client-Mod repository at
//! downloads/mineos/mineos.jar. Whether it changed is read from the file's
//! git fingerprint (one small API call), so an instance that is current costs
//! no download, and replacing the file on main updates every instance on its
//! next start.

use crate::launcher::instance::Instance;
use std::path::Path;

pub const FILE_NAME: &str = "mineos.jar";
/// Next to the jar: the fingerprint of the copy that was put there.
const MARKER: &str = ".mineos-version";

const API: &str =
    "https://api.github.com/repos/Finanzinstitut/Space-Client-Mod/contents/downloads/mineos/mineos.jar?ref=main";
const RAW: &str =
    "https://raw.githubusercontent.com/Finanzinstitut/Space-Client-Mod/main/downloads/mineos/mineos.jar";

/// MineOS is built for Minecraft 26.3 with Fabric (Quilt loads Fabric mods).
pub fn fits(instance: &Instance) -> bool {
    matches!(instance.loader.as_str(), "fabric" | "quilt")
        && (instance.mc_version == "26.3" || instance.mc_version.starts_with("26.3."))
}

fn http() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent("SpaceClient-Launcher")
        .timeout(std::time::Duration::from_secs(60))
        .build()?)
}

/// Brings the instance in line with its tick: installs or refreshes MineOS
/// when it is on, removes the copy this put there when it is off.
/// Returns a line for the log, or None when nothing changed.
pub async fn sync(instance: &Instance) -> anyhow::Result<Option<String>> {
    let mods = instance.mods_dir();
    if !instance.install_mineos || !fits(instance) {
        return Ok(remove(&mods).then(|| "MineOS removed".to_string()));
    }

    let client = http()?;
    let jar = mods.join(FILE_NAME);
    let have = std::fs::read_to_string(mods.join(MARKER)).unwrap_or_default();

    // Which version is published; if GitHub cannot be asked, a copy that is
    // already there is good enough to play with
    let latest = match client.get(API).send().await.and_then(|r| r.error_for_status()) {
        Ok(answer) => {
            let body: serde_json::Value = answer.json().await?;
            body.get("sha").and_then(|s| s.as_str()).unwrap_or_default().to_string()
        }
        Err(e) if jar.exists() => return Ok(Some(format!("MineOS kept, update check failed: {e}"))),
        Err(e) => return Err(e.into()),
    };
    if jar.exists() && !latest.is_empty() && have.trim() == latest {
        return Ok(None);
    }

    let bytes = client.get(RAW).send().await?.error_for_status()?.bytes().await?;
    if !is_mineos(&bytes) {
        anyhow::bail!("the downloaded file is not MineOS");
    }
    std::fs::create_dir_all(&mods)?;
    let partial = mods.join(format!("{FILE_NAME}.part"));
    std::fs::write(&partial, &bytes)?;
    std::fs::rename(&partial, &jar)?;
    std::fs::write(mods.join(MARKER), &latest)?;
    Ok(Some("MineOS installed".to_string()))
}

/// Removes the MineOS this installed (only its own file and marker).
pub fn remove(mods: &Path) -> bool {
    let removed = std::fs::remove_file(mods.join(FILE_NAME)).is_ok();
    let _ = std::fs::remove_file(mods.join(MARKER));
    removed
}

fn is_mineos(bytes: &[u8]) -> bool {
    use std::io::Read;
    let Ok(mut archive) = zip::ZipArchive::new(std::io::Cursor::new(bytes)) else { return false };
    let Ok(mut entry) = archive.by_name("fabric.mod.json") else { return false };
    let mut text = String::new();
    if entry.read_to_string(&mut text).is_err() {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|j| j.get("id").and_then(|i| i.as_str()).map(|i| i == "mineos"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fabric_and_quilt_on_26_3_fit() {
        let mut inst: Instance = serde_json::from_str(
            r#"{"id":"a","name":"a","mc_version":"26.3","loader":"fabric","ram_mb":4096,"path":"x"}"#,
        )
        .unwrap();
        assert!(fits(&inst));
        inst.mc_version = "26.3.1".into();
        assert!(fits(&inst));
        inst.mc_version = "26.2".into();
        assert!(!fits(&inst));
        inst.mc_version = "26.3".into();
        inst.loader = "neoforge".into();
        assert!(!fits(&inst));
        assert!(!inst.install_mineos, "off unless ticked");
    }

    /// Fetches the real file from GitHub into a temporary instance, then
    /// takes it out again. Network, so only on request: cargo test -- --ignored
    #[test]
    #[ignore]
    fn installs_refreshes_and_removes() {
        let dir = std::env::temp_dir().join(format!("sc-mineos-live-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut inst: Instance = serde_json::from_str(&format!(
            r#"{{"id":"a","name":"a","mc_version":"26.3","loader":"fabric","ram_mb":4096,"path":{:?},"install_mineos":true}}"#,
            dir.to_string_lossy()
        ))
        .unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        assert_eq!(rt.block_on(sync(&inst)).unwrap().as_deref(), Some("MineOS installed"));
        assert!(inst.mods_dir().join(FILE_NAME).exists());
        assert_eq!(rt.block_on(sync(&inst)).unwrap(), None, "current: nothing downloaded");
        inst.install_mineos = false;
        assert_eq!(rt.block_on(sync(&inst)).unwrap().as_deref(), Some("MineOS removed"));
        assert!(!inst.mods_dir().join(FILE_NAME).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
