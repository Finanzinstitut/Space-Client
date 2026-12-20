use anyhow::{anyhow, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};

use crate::launcher::instance;
use crate::launcher::mods;

/// A single thing mclo.gs recognised, with whatever it suggests doing about it.
#[derive(Serialize, Clone)]
pub struct Finding {
    pub message: String,
    pub solutions: Vec<String>,
    /// The log line it was found on, when there is one worth showing.
    pub excerpt: Option<String>,
}

/// Something the player can do about a crash, with the launcher action that
/// does it where there is one.
#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct Fix {
    pub text: String,
    /// "install_deps", "more_ram", "disable_mod" (with `target`), "update_mods",
    /// "drivers" - or empty when it is advice only.
    pub action: String,
    pub target: String,
}

/// What the launcher itself reads out of the log, without any service.
#[derive(Debug, Serialize, Clone, Default)]
pub struct Diagnosis {
    /// One sentence, in plain words: what went wrong.
    pub headline: String,
    /// The exception or error line it is based on, shortened.
    pub cause: String,
    pub fixes: Vec<Fix>,
    /// "high" when a known pattern matched, "low" when it is a best guess.
    pub confidence: String,
}

#[derive(Serialize, Clone)]
pub struct CrashReport {
    /// The launcher's own reading: shown first, works offline.
    pub diagnosis: Diagnosis,
    /// Set when the upload to mclo.gs failed; everything else still stands.
    pub upload_error: String,
    /// Where the log now lives, so the player can hand the link to someone.
    pub url: String,
    /// What the service made of the log: "Fabric 26.2 Client Log" and so on.
    pub title: String,
    pub problems: Vec<Finding>,
    pub information: Vec<String>,
    /// Which file was sent, so it is obvious when the wrong one was picked up.
    pub source: String,
    /// Installed mods whose own code appears in the log, most mentioned first.
    pub suspects: Vec<Suspect>,
}

/// A mod that turns up in the log's own stack traces.
///
/// Deliberately called a suspect and not a cause. A mod appears in a trace
/// whenever it is anywhere on the call stack, which includes every mod that was
/// merely passing the call along when something further down broke. What this
/// buys is a place to start: "Sodium is all over this" is a different morning
/// from four thousand lines naming classes you have never heard of.
#[derive(Debug, Serialize, Clone)]
pub struct Suspect {
    pub name: String,
    pub filename: String,
    /// How often its own package prefix appears.
    pub mentions: usize,
}


/// The package each installed mod's code lives under, read from its own jar.
///
/// Taken from the entrypoints, because that is the one place a mod states which
/// classes are its own. Matching on the mod's id instead would find its name in
/// every "Loading mod x" line in the header and rank the whole load order as
/// suspects.
fn mod_packages(instance_id: &str) -> Vec<(String, String, Vec<String>)> {
    let Some(inst) = instance::get(instance_id) else { return Vec::new() };
    let dir = inst.content_dir("mod");
    let mut out = Vec::new();

    for (filename, enabled) in mods::scan_content(&inst, "mod") {
        if !enabled || !filename.ends_with(".jar") {
            continue;
        }
        let path = dir.join(&filename);
        let Ok(file) = std::fs::File::open(&path) else { continue };
        let Ok(mut archive) = zip::ZipArchive::new(file) else { continue };

        let mut text = String::new();
        {
            let Ok(mut entry) = archive.by_name("fabric.mod.json") else { continue };
            use std::io::Read;
            if entry.read_to_string(&mut text).is_err() {
                continue;
            }
        }
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else { continue };

        let name = json
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(&filename)
            .to_string();

        let mut packages: Vec<String> = Vec::new();
        if let Some(entries) = json.get("entrypoints").and_then(|v| v.as_object()) {
            for list in entries.values() {
                let Some(items) = list.as_array() else { continue };
                for item in items {
                    // An entrypoint is either "a.b.C" or { "value": "a.b.C" }.
                    let class = item
                        .as_str()
                        .or_else(|| item.get("value").and_then(|v| v.as_str()));
                    let Some(class) = class else { continue };

                    // Two segments is the sweet spot: "gg.spaceclient" belongs
                    // to one mod, while "gg" alone would belong to half of them
                    // and the full class name would only match its own crash.
                    let prefix: Vec<&str> = class.split('.').take(2).collect();
                    if prefix.len() == 2 {
                        let prefix = prefix.join(".");
                        if !packages.contains(&prefix) {
                            packages.push(prefix);
                        }
                    }
                }
            }
        }
        if !packages.is_empty() {
            out.push((name, filename, packages));
        }
    }
    out
}

/// Which installed mods appear in this log, most mentioned first.
fn find_suspects(instance_id: &str, log: &str) -> Vec<Suspect> {
    let mut found: Vec<Suspect> = Vec::new();

    for (name, filename, packages) in mod_packages(instance_id) {
        let mentions: usize = packages.iter().map(|p| log.matches(p.as_str()).count()).sum();
        if mentions > 0 {
            found.push(Suspect { name, filename, mentions });
        }
    }

    found.sort_by(|a, b| b.mentions.cmp(&a.mentions));
    // Past a handful this stops being a lead and becomes a second log to read.
    found.truncate(5);
    found
}

/// The log most likely to explain a crash that just happened.
///
/// A crash report is preferred over the launch log because it is the file the
/// game itself wrote about its own death, and it is far shorter. The launch log
/// is the fallback for the cases with no crash report at all - a silent exit,
/// or a failure early enough that nothing got written.
fn pick_log(dir: &Path) -> Result<(PathBuf, String)> {
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    let mut consider = |folder: PathBuf, wanted: &dyn Fn(&str) -> bool| {
        let Ok(entries) = std::fs::read_dir(&folder) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !wanted(name) {
                continue;
            }
            let modified = entry.metadata().and_then(|m| m.modified()).ok();
            if let Some(time) = modified {
                if newest.as_ref().map_or(true, |(best, _)| time > *best) {
                    newest = Some((time, path));
                }
            }
        }
    };

    // The game's own crash reports
    consider(dir.join(".minecraft").join("crash-reports"), &|n| n.ends_with(".txt"));

    // And the ones the game never got to write. When the crash is below
    // Java - the graphics driver falling over when the window is minimised,
    // say - there is no crash report at all, only the JVM's hs_err file in the
    // working directory. Without looking for it, the analysis picked up some
    // older, unrelated crash report and explained the wrong crash.
    let native = |n: &str| n.starts_with("hs_err_pid") && n.ends_with(".log");
    consider(dir.join(".minecraft"), &native);
    consider(dir.to_path_buf(), &native);

    // A crash file from before this game session describes some other crash.
    // latest.log is created when the game starts, so anything older than that
    // is left alone and the launch log explains this one instead.
    let session_start = std::fs::metadata(dir.join(".minecraft").join("logs").join("latest.log"))
        .ok()
        .and_then(|m| m.created().ok());
    if let (Some((time, _)), Some(start)) = (&newest, session_start) {
        if *time < start {
            newest = None;
        }
    }

    {
        if let Some((_, path)) = newest {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("crash report")
                .to_string();
            return Ok((path, name));
        }
    }

    let launch = dir.join("latest-launch.log");
    if launch.exists() {
        return Ok((launch, "latest-launch.log".to_string()));
    }

    let latest = dir.join(".minecraft").join("logs").join("latest.log");
    if latest.exists() {
        return Ok((latest, "latest.log".to_string()));
    }

    Err(anyhow!(
        "No crash report or log found for this instance yet. Start it once, and if it \
         crashes the log will be here."
    ))
}

/// Uploads the log and asks what is wrong with it.
///
/// Two calls rather than one: the upload gives an id and a link worth keeping,
/// and the insights call turns that id into something readable. The link is
/// half the value on its own - it is what you paste when you end up asking a
/// human anyway.
pub async fn analyse(instance_id: &str) -> Result<CrashReport> {
    let inst = instance::get(instance_id)
        .ok_or_else(|| anyhow!("No instance with id {}", instance_id))?;
    let (path, source) = pick_log(&inst.dir())?;

    let content = std::fs::read_to_string(&path)
        .map_err(|e| anyhow!("Could not read {}: {}", source, e))?;

    if content.trim().is_empty() {
        return Err(anyhow!("{} is empty, so there is nothing to analyse.", source));
    }

    // Worked out from the whole log and before anything is sent, so this part
    // still answers when the upload service is unreachable - which is exactly
    // the evening you most want a name to start from.
    let suspects = find_suspects(instance_id, &content);

    // The service caps uploads, and the end of a log is where a crash is. A
    // truncated tail beats a rejected upload.
    const LIMIT: usize = 8 * 1024 * 1024;
    let content_for_diagnosis = content.clone();
    let trimmed = if content.len() > LIMIT {
        let start = content.len() - LIMIT;
        format!("[trimmed by Space Client]\n{}", &content[start..])
    } else {
        content
    };

    let diagnosis = diagnose(&content_for_diagnosis, &suspects);

    let online = upload_and_ask(&trimmed).await;
    let (url, title, problems, information, upload_error) = match online {
        Ok(found) => (found.0, found.1, found.2, found.3, String::new()),
        Err(e) => (String::new(), String::new(), Vec::new(), Vec::new(), e.to_string()),
    };

    Ok(CrashReport {
        diagnosis,
        upload_error,
        url,
        title,
        problems,
        information,
        source,
        suspects,
    })
}

async fn upload_and_ask(trimmed: &str) -> Result<(String, String, Vec<Finding>, Vec<String>)> {
    let client = reqwest::Client::builder()
        .user_agent("SpaceClient-Launcher/0.1.0")
        .build()?;

    let upload: serde_json::Value = client
        .post("https://api.mclo.gs/1/log")
        .form(&[("content", trimmed)])
        .send()
        .await?
        .json()
        .await?;

    if upload.get("success").and_then(|s| s.as_bool()) != Some(true) {
        let why = upload
            .get("error")
            .and_then(|e| e.as_str())
            .unwrap_or("the service refused the upload");
        return Err(anyhow!("Upload failed: {}", why));
    }

    let id = upload
        .get("id")
        .and_then(|i| i.as_str())
        .ok_or_else(|| anyhow!("The service returned no log id"))?;
    let url = upload
        .get("url")
        .and_then(|u| u.as_str())
        .unwrap_or("https://mclo.gs")
        .to_string();

    let insights: serde_json::Value = client
        .get(format!("https://api.mclo.gs/1/insights/{}", id))
        .send()
        .await?
        .json()
        .await?;

    let title = insights
        .get("title")
        .and_then(|t| t.as_str())
        .unwrap_or("Log")
        .to_string();

    let analysis = insights.get("analysis");

    let problems = analysis
        .and_then(|a| a.get("problems"))
        .and_then(|p| p.as_array())
        .map(|items| items.iter().map(read_finding).collect())
        .unwrap_or_default();

    let information = analysis
        .and_then(|a| a.get("information"))
        .and_then(|i| i.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("message").and_then(|m| m.as_str()))
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    Ok((url, title, problems, information))
}

fn read_finding(item: &serde_json::Value) -> Finding {
    let message = item
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("Unnamed problem")
        .to_string();

    let solutions = item
        .get("solutions")
        .and_then(|s| s.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|s| s.get("message").and_then(|m| m.as_str()))
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    // One line is enough to recognise where it came from; the full log is a
    // click away and pasting more here would bury the message.
    let excerpt = item
        .get("entry")
        .and_then(|e| e.get("lines"))
        .and_then(|l| l.as_array())
        .and_then(|lines| lines.first())
        .and_then(|line| line.get("content"))
        .and_then(|c| c.as_str())
        .map(|s| s.trim().chars().take(160).collect());

    Finding {
        message,
        solutions,
        excerpt,
    }
}

fn fix(text: &str, action: &str, target: &str) -> Fix {
    Fix { text: text.to_string(), action: action.to_string(), target: target.to_string() }
}

/// The deepest "Caused by", or the first exception line, or the crash report's
/// own description - the one line that says what actually broke.
fn root_cause(log: &str) -> String {
    let mut cause = String::new();
    for line in log.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("Caused by: ") {
            cause = rest.to_string();
        }
    }
    if cause.is_empty() {
        for line in log.lines() {
            let t = line.trim();
            let looks = (t.contains("Exception") || t.contains("Error"))
                && !t.starts_with("at ")
                && (t.contains(": ") || t.ends_with("Exception") || t.ends_with("Error"));
            if looks && !t.starts_with('[') {
                cause = t.to_string();
                break;
            }
        }
    }
    if cause.is_empty() {
        if let Some(line) = log.lines().find(|l| l.starts_with("Description: ")) {
            cause = line.trim_start_matches("Description: ").to_string();
        }
    }
    cause.chars().take(220).collect()
}

/// Reads the log for the crashes that come up again and again, and says in
/// plain words what happened and what to do. No network: this works on the
/// evening the upload service does not.
pub fn diagnose(log: &str, suspects: &[Suspect]) -> Diagnosis {
    let lower = log.to_lowercase();
    let cause = root_cause(log);
    let mut d = Diagnosis { cause: cause.clone(), confidence: "high".into(), ..Default::default() };

    // Fabric's own resolution report: a mod needs another that is missing
    if lower.contains("incompatible mods found") || lower.contains("mod resolution failed")
        || (lower.contains("requires") && lower.contains("which is missing"))
        || lower.contains("requires any version of") {
        let mut missing: Vec<String> = Vec::new();
        for line in log.lines() {
            let l = line.to_lowercase();
            if !(l.contains("which is missing") || l.contains("requires any version of") || l.contains("requires version")) {
                continue;
            }
            // "... of mod 'Fabric API' (fabric-api), which is missing!"
            if let Some(start) = line.rfind("mod '") {
                let rest = &line[start + 5..];
                if let Some(end) = rest.find('\'') {
                    let name = rest[..end].to_string();
                    if !missing.contains(&name) && name.to_lowercase() != "minecraft" {
                        missing.push(name);
                    }
                }
            }
        }
        let wants_other_mc = lower.contains("of mod 'minecraft'") || lower.contains("requires version") && lower.contains("minecraft");
        d.headline = if !missing.is_empty() {
            format!("Ein Mod braucht einen anderen Mod, der fehlt: {}.", missing.join(", "))
        } else if wants_other_mc {
            "Ein Mod ist für eine andere Minecraft-Version gemacht.".into()
        } else {
            "Die Mods passen nicht zusammen (Fabric hat den Start abgebrochen).".into()
        };
        if !missing.is_empty() {
            d.fixes.push(fix("Fehlende Abhängigkeiten automatisch installieren", "install_deps", ""));
        }
        if wants_other_mc {
            d.fixes.push(fix("Mod-Versionen reparieren (passende Version für diese Minecraft-Version holen)", "update_mods", ""));
        }
        d.fixes.push(fix("Im Log nach „requires“ suchen: dort steht, welcher Mod was braucht.", "", ""));
        return d;
    }

    if lower.contains("duplicate mod") || lower.contains("duplicatemodsfound") || lower.contains("mods with the same id") {
        d.headline = "Ein Mod ist doppelt installiert.".into();
        d.fixes.push(fix("Im Mods-Ordner die ältere Kopie löschen (gleicher Name, andere Version).", "", ""));
        return d;
    }

    if lower.contains("outofmemoryerror") || lower.contains("java heap space") || lower.contains("gc overhead limit") {
        d.headline = "Minecraft hatte zu wenig Arbeitsspeicher.".into();
        d.fixes.push(fix("Arbeitsspeicher dieser Instanz erhöhen (Bearbeiten → Arbeitsspeicher, z. B. 6–8 GB)", "more_ram", ""));
        d.fixes.push(fix("Große Shader oder Ressourcenpakete testweise ausschalten.", "", ""));
        return d;
    }

    if lower.contains("unsupportedclassversionerror") || lower.contains("has been compiled by a more recent version of the java runtime") {
        d.headline = "Die Java-Version passt nicht zu dieser Minecraft-Version oder einem Mod.".into();
        d.fixes.push(fix("In den Einstellungen „Eigenes Java“ leeren, damit der Launcher das passende Java nimmt.", "", ""));
        return d;
    }

    let graphics = ["nvoglv", "atio6axx", "ig9icd", "ig7icd", "igxelpicd", "amdvlk", "pixel format not accelerated",
        "the driver does not appear to support opengl", "glfw error 65542", "glfw error 65543", "vulkan-1.dll"];
    if graphics.iter().any(|g| lower.contains(g))
        || (lower.contains("exception_access_violation") && (lower.contains("opengl") || lower.contains(".dll"))) {
        d.headline = "Der Grafiktreiber ist abgestürzt (kein Mod-Fehler).".into();
        d.fixes.push(fix("Grafiktreiber aktualisieren (NVIDIA, AMD oder Intel).", "drivers", ""));
        d.fixes.push(fix("Shader ausschalten und das Spiel nicht minimieren, falls es beim Minimieren passiert.", "", ""));
        return d;
    }

    if lower.contains("mixin apply failed") || lower.contains("mixinapplyerror") || lower.contains("invalidinjectionexception")
        || lower.contains("mixintransformererror") || lower.contains("critical injection failure") {
        // The mod the mixin belongs to is named in "from mod x" or in its config
        let mut blamed = String::new();
        for line in log.lines() {
            if let Some(at) = line.find("from mod ") {
                let rest = &line[at + 9..];
                blamed = rest.split(|c: char| c == ' ' || c == ']' || c == ')' || c == ':').next().unwrap_or("").to_string();
                if !blamed.is_empty() { break; }
            }
        }
        let target = suspects.first();
        d.headline = if !blamed.is_empty() {
            format!("Der Mod „{}“ passt nicht zu dieser Minecraft-Version oder zu einem anderen Mod.", blamed)
        } else {
            "Ein Mod greift in Minecraft ein, und das passt nicht zu dieser Version oder zu einem anderen Mod.".into()
        };
        if let Some(s) = target {
            d.fixes.push(fix(&format!("„{}“ deaktivieren und neu starten", s.name), "disable_mod", &s.filename));
        }
        d.fixes.push(fix("Alle Mods auf Updates prüfen", "update_mods", ""));
        return d;
    }

    if lower.contains("noclassdeffounderror") || lower.contains("classnotfoundexception") || lower.contains("nosuchmethoderror")
        || lower.contains("nosuchfielderror") {
        d.headline = "Ein Mod sucht etwas, das es in dieser Version nicht gibt (falsche Mod-Version oder fehlende Bibliothek).".into();
        if let Some(s) = suspects.first() {
            d.fixes.push(fix(&format!("„{}“ deaktivieren und neu starten", s.name), "disable_mod", &s.filename));
        }
        d.fixes.push(fix("Mod-Versionen reparieren", "update_mods", ""));
        d.fixes.push(fix("Fehlende Abhängigkeiten installieren", "install_deps", ""));
        return d;
    }

    if let Some(s) = suspects.first() {
        d.confidence = "low".into();
        d.headline = format!("Der Absturz kommt am wahrscheinlichsten von „{}“.", s.name);
        d.fixes.push(fix(&format!("„{}“ deaktivieren und neu starten", s.name), "disable_mod", &s.filename));
        d.fixes.push(fix("Alle Mods auf Updates prüfen", "update_mods", ""));
        return d;
    }

    d.confidence = "low".into();
    d.headline = if cause.is_empty() {
        "Das Spiel wurde beendet, ohne einen Fehler zu nennen.".into()
    } else {
        "Minecraft ist mit einem Fehler abgestürzt.".into()
    };
    d.fixes.push(fix("Den Log-Link teilen, wenn du Hilfe brauchst.", "", ""));
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    fn suspect(name: &str) -> Vec<Suspect> {
        vec![Suspect { name: name.into(), filename: format!("{}.jar", name.to_lowercase()), mentions: 4 }]
    }

    #[test]
    fn missing_dependency() {
        let log = "Incompatible mods found!\n - Mod 'Sodium Extra' (sodium-extra) 0.6 requires any version of mod 'Sodium' (sodium), which is missing!\n";
        let d = diagnose(log, &[]);
        assert!(d.headline.contains("Sodium"), "{}", d.headline);
        assert_eq!(d.fixes[0].action, "install_deps");
    }

    #[test]
    fn memory() {
        let d = diagnose("java.lang.OutOfMemoryError: Java heap space", &[]);
        assert_eq!(d.fixes[0].action, "more_ram");
    }

    #[test]
    fn driver() {
        let d = diagnose("# EXCEPTION_ACCESS_VIOLATION (0xc0000005)\n# C  [atio6axx.dll+0x1234]", &[]);
        assert!(d.headline.contains("Grafiktreiber"));
    }

    #[test]
    fn mixin_names_the_mod() {
        let log = "Caused by: org.spongepowered.asm.mixin.transformer.throwables.MixinTransformerError: An unexpected critical error was encountered\nMixin apply failed foo.mixins.json:BarMixin from mod foo -> net.minecraft.X";
        let d = diagnose(log, &suspect("Foo"));
        assert!(d.headline.contains("foo"), "{}", d.headline);
        assert_eq!(d.fixes[0].action, "disable_mod");
        assert_eq!(d.fixes[0].target, "foo.jar");
        assert!(d.cause.contains("MixinTransformerError"));
    }

    #[test]
    fn falls_back_to_suspect() {
        let d = diagnose("java.lang.NullPointerException: x is null\n\tat a.b.C", &suspect("Bar"));
        assert!(d.cause.contains("NullPointerException"));
        assert_eq!(d.confidence, "low");
        assert_eq!(d.fixes[0].action, "disable_mod");
    }
}
