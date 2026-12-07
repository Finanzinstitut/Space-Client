//! Starts asked for from inside the game.
//!
//! The Space Client mod's account screen can start an instance - another
//! one, or the same one again - as any account the launcher has signed in.
//! The mod has no way to call the launcher, so it leaves a request in
//! `<config dir>/launch-requests/<anything>.json`:
//!
//! ```json
//! { "instance": "<instance id>", "account": "<account uuid>", "created": 1733580000 }
//! ```
//!
//! and the launcher, while it runs, picks each one up, deletes it and starts
//! the game. A request older than two minutes is dropped rather than acted on:
//! a launcher opened tomorrow should not start a game somebody asked for today.

use crate::launcher::config::config_dir;
use serde::Deserialize;
use std::path::PathBuf;

/// How long a request is honoured, in seconds.
const MAX_AGE: i64 = 120;

#[derive(Debug, Deserialize, PartialEq)]
pub struct LaunchRequest {
    pub instance: String,
    pub account: String,
    #[serde(default)]
    pub created: i64,
}

pub fn dir() -> PathBuf {
    config_dir().join("launch-requests")
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Takes every waiting request out of `dir`, oldest first, dropping stale and
/// unreadable ones.
pub fn take_from(dir: &std::path::Path, now: i64) -> Vec<LaunchRequest> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .collect();
    files.sort();
    let mut out = Vec::new();
    for file in files {
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        let _ = std::fs::remove_file(&file);
        let Ok(request) = serde_json::from_str::<LaunchRequest>(&text) else { continue };
        if request.instance.is_empty() || request.account.is_empty() {
            continue;
        }
        if request.created > 0 && now - request.created > MAX_AGE {
            continue;
        }
        out.push(request);
    }
    out
}

/// The requests waiting now.
pub fn take() -> Vec<LaunchRequest> {
    take_from(&dir(), now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_are_taken_once_and_stale_ones_dropped() {
        let dir = std::env::temp_dir().join(format!("sc-launch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.json"), r#"{"instance":"i1","account":"u1","created":1000}"#).unwrap();
        std::fs::write(dir.join("b.json"), r#"{"instance":"i2","account":"u2","created":500}"#).unwrap();
        std::fs::write(dir.join("c.json"), "not json").unwrap();
        std::fs::write(dir.join("d.txt"), "ignored").unwrap();

        let taken = take_from(&dir, 1060);
        assert_eq!(taken, vec![LaunchRequest { instance: "i1".into(), account: "u1".into(), created: 1000 }]);
        assert!(!dir.join("a.json").exists() && !dir.join("b.json").exists() && !dir.join("c.json").exists());
        assert!(dir.join("d.txt").exists());
        assert!(take_from(&dir, 1060).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
