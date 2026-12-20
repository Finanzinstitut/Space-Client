// "Einstellungen": everything saves the moment it changes.

import {
  invoke, clear, put, applyTheme, themeSetting, segmented, h, icon, tr, store, setLang, fail, toast, toggle, pickFile, sorted, openUrl, go,
} from "../core.js";
import { setSpace } from "../space.js";
import { installUpdate } from "../actions.js";

const SECTIONS = [
  ["general", "Allgemein", "General"],
  ["game", "Spiel", "Game"],
  ["backups", "Sicherungen", "Backups"],
  ["sync", "Einstellungs-Sync", "Settings sync"],
  ["sources", "Quellen", "Sources"],
  ["about", "Über", "About"],
];
let section = "general";

async function save(patch) {
  const c = { ...store.config, ...patch };
  try {
    store.config = await invoke("set_settings", {
      maxRamMb: c.max_ram_mb, customJavaPath: c.custom_java_path, language: c.language, checkUpdates: c.check_updates,
      liveLogs: c.live_logs, homeMotion: c.home_motion, skinAnimations: c.skin_animations, backupOnLaunch: c.backup_on_launch,
      backupKeep: c.backup_keep || 5, autoUpdateClientMod: c.auto_update_client_mod, curseforgeKey: c.curseforge_key || "",
    });
    if (patch.language) setLang(store.config.language);
    store.emit();
    return true;
  } catch (e) { fail(e); return false; }
}

const row = (title, hint, control) => h("div.setting", h("div.setting-text", h("strong", title), hint ? h("small", hint) : null), h("div.setting-control", control));
const sw = (key, invert = false) => toggle(invert ? store.config[key] === false : store.config[key] !== false && !!store.config[key], (on) => save({ [key]: on }));
const swDefaultOn = (key) => toggle(store.config[key] !== false, (on) => save({ [key]: on }));

export function renderSettings(view) {
  const page = h("div.page");
  view.appendChild(page);
  const nav = h("div.settings-nav");
  const body = h("div.card");
  put(page, h("div.page-head", h("div", h("h1", tr("Einstellungen", "Settings")), h("p", tr("Änderungen werden sofort gespeichert.", "Changes save right away.")))),
    h("div.settings", nav, body));
  const draw = () => {
    clear(nav, ...SECTIONS.map(([k, de, en]) => h(`button${k === section ? ".on" : ""}`, { onclick: () => { section = k; draw(); } }, tr(de, en))));
    clear(body, );
    ({ general, game, backups, sync, sources, about })[section](body);
  };
  draw();
}

function general(body) {
  const lang = h("select.input", { onchange: async () => { if (await save({ language: lang.value })) go("settings"); } },
    h("option", { value: "de", selected: store.config.language !== "en" }, "Deutsch"),
    h("option", { value: "en", selected: store.config.language === "en" }, "English"));
  put(body, 
    h("h3", tr("Allgemein", "General")),
    row(tr("Sprache", "Language"), null, lang),
    row(tr("Design", "Theme"), tr("Hell, dunkel oder wie dein System eingestellt ist.", "Light, dark, or whatever your system uses."),
      segmented([{ value: "light", label: tr("Hell", "Light") }, { value: "dark", label: tr("Dunkel", "Dark") }, { value: "system", label: "System" }], themeSetting(), async (v) => {
        applyTheme(v);
        try { store.config = (await invoke("set_appearance", { theme: v, bgAnimation: store.config.bg_animation !== false })) || store.config; } catch (e) { fail(e); }
      })),
    row(tr("Weltraum-Hintergrund", "Space backdrop"), tr("Sterne und sanftes Leuchten hinter allen Seiten, passend zu Hell und Dunkel.", "Stars and a soft glow behind every page, in light and dark."),
      toggle(store.config.bg_animation !== false, async (on) => {
        setSpace(on);
        try { store.config = (await invoke("set_appearance", { theme: themeSetting(), bgAnimation: on })) || store.config; } catch (e) { fail(e); }
      })),
    row(tr("Nach Updates suchen", "Check for updates"), tr("Beim Start nach einer neuen Launcher-Version schauen.", "Look for a new launcher version at start."), sw("check_updates")),
    row(tr("Figur bewegen", "Animate the figure"), tr("Die Skin-Figur auf der Startseite dreht sich langsam.", "The skin figure on the home page turns slowly."), swDefaultOn("home_motion")),
    row(tr("Skin-Gesten", "Skin gestures"), tr("Die Figur winkt und schaut sich ab und zu um.", "The figure waves and looks around now and then."), swDefaultOn("skin_animations")));
}

function game(body) {
  const ram = h("input", { type: "range", min: 1024, max: 16384, step: 512, value: store.config.max_ram_mb });
  const ramLabel = h("span.chip.brand", store.config.max_ram_mb + " MB");
  ram.oninput = () => { ramLabel.textContent = ram.value + " MB"; };
  ram.onchange = () => save({ max_ram_mb: parseInt(ram.value, 10) });
  const java = h("input", { type: "text", value: store.config.custom_java_path || "", placeholder: tr("Automatisch", "Automatic"), onchange: () => save({ custom_java_path: java.value.trim() }) });
  const path = h("input", { type: "text", value: store.config.install_path || "", readOnly: true });
  put(body, 
    h("h3", tr("Spiel", "Game")),
    row(tr("Installationsordner", "Install folder"), tr("Wo Versionen, Assets und neue Instanzen landen.", "Where versions, assets and new instances go."),
      h("div.row", { style: { flexWrap: "nowrap", width: "100%" } }, path, h("button.btn.soft", { onclick: async () => {
        const p = await pickFile({ directory: true, multiple: false });
        if (!p) return;
        try { store.config = await invoke("set_install_path", { path: p }); path.value = store.config.install_path; toast(tr("Ordner geändert", "Folder changed"), "success"); } catch (e) { fail(e); }
      } }, icon("folder", 16)))),
    row(tr("Standard-Arbeitsspeicher", "Default memory"), tr("Für neue Instanzen.", "For new instances."), h("div.stack", { style: { width: "100%", gap: "6px" } }, ramLabel, ram)),
    row(tr("Eigenes Java", "Custom Java"), tr("Pfad zu java/javaw. Leer = der Launcher lädt das passende.", "Path to java/javaw. Empty = the launcher fetches the right one."), java),
    row(tr("Live-Konsole beim Start", "Live console on launch"), tr("Öffnet beim Spielstart das Log-Fenster.", "Opens the log window when the game starts."), sw("live_logs")),
    row(tr("Space-Client-Mod automatisch aktualisieren", "Auto-update the Space Client mod"), tr("Vor jedem Start die neueste Mod-Version holen.", "Fetch the newest mod before each launch."), swDefaultOn("auto_update_client_mod")));
}

function backups(body) {
  const keep = h("input", { type: "number", min: 1, max: 50, value: store.config.backup_keep || 5, style: { width: "100px" }, onchange: () => save({ backup_keep: parseInt(keep.value, 10) || 5 }) });
  put(body, 
    h("h3", tr("Sicherungen", "Backups")),
    row(tr("Welten vor jedem Start sichern", "Back up worlds before every launch"), tr("Kostet ein paar Sekunden, rettet dafür jede Welt.", "Costs a few seconds, saves every world."), sw("backup_on_launch")),
    row(tr("Sicherungen pro Welt behalten", "Backups to keep per world"), tr("Ältere werden automatisch gelöscht.", "Older ones are deleted automatically."), keep));
}

async function sync(body) {
  put(body, h("h3", tr("Einstellungs-Sync", "Settings sync")), h("p.muted.small", { style: { margin: "6px 0 10px" } },
    tr("Teilt Optionen, Tastenbelegung und Space-Client-Einstellungen zwischen allen Instanzen.", "Shares options, key binds and Space Client settings between all instances.")));
  let st;
  try { st = await invoke("get_sync_status"); } catch (e) { put(body, h("p", String(e))); return; }
  const source = h("select.input", { disabled: !st.enabled },
    h("option", { value: "auto" }, st.source === "auto" && st.source_name ? tr(`Automatisch (gerade ${st.source_name})`, `Automatic (now ${st.source_name})`) : tr("Automatisch (zuletzt gespielt)", "Automatic (last played)")),
    sorted(store.instances).map((i) => h("option", { value: i.id }, `${i.name} (${i.mc_version})`)));
  source.value = st.source === "auto" || !store.instances.some((i) => i.id === st.source) ? "auto" : st.source;
  const set = async (enabled) => {
    try { await invoke("set_sync", { enabled, source: source.value }); } catch (e) { fail(e); }
    clear(body, ); sync(body);
  };
  source.onchange = () => set(st.enabled);
  const present = st.files.filter((f) => f.present).map((f) => f.path.replace(/^config\//, ""));
  put(body, 
    row(tr("Einstellungen teilen", "Share settings"), st.source_name ? tr(`Quelle: ${st.source_name}`, `Source: ${st.source_name}`) : tr("Noch keine Quelle.", "No source yet."), toggle(st.enabled, (on) => set(on))),
    row(tr("Quelle", "Source"), tr("Von welcher Instanz die Einstellungen kommen.", "Which instance the settings come from."), source),
    row(tr("Geteilte Dateien", "Shared files"), present.length ? present.join(", ") : tr("Noch keine.", "None yet."),
      h("div.row", { style: { flexWrap: "nowrap" } },
        h("button.btn.soft.small", { onclick: () => invoke("open_shared_settings").catch(fail) }, icon("folder", 14)),
        h("button.btn.primary.small", { disabled: !st.enabled, onclick: async () => {
          try { const n = await invoke("sync_now"); toast(tr(`${n} Instanzen abgeglichen`, `${n} instances synced`), "success"); clear(body, ); sync(body); } catch (e) { fail(e); }
        } }, icon("refresh", 14), tr("Jetzt abgleichen", "Sync now")))));
}

function sources(body) {
  const key = h("input", { type: "password", value: store.config.curseforge_key || "", placeholder: tr("Leer = eingebauter Schlüssel", "Empty = built-in key"), autocomplete: "off" });
  const state = h("span.chip");
  const check = () => invoke("curseforge_ready").then((ok) => { state.className = "chip " + (ok ? "ok" : "warn"); state.textContent = ok ? tr("bereit", "ready") : tr("nicht verfügbar", "unavailable"); }).catch(() => {});
  key.onchange = async () => { await save({ curseforge_key: key.value.trim() }); check(); };
  check();
  put(body, 
    h("h3", tr("Quellen", "Sources")),
    row("Modrinth", tr("Immer an, ohne Schlüssel.", "Always on, no key needed."), h("span.chip.ok", tr("bereit", "ready"))),
    row("CurseForge", tr("Optional ein eigener API-Schlüssel. Er bleibt nur auf diesem PC.", "Optionally your own API key. It stays on this PC."), h("div.stack", { style: { width: "100%", gap: "6px", alignItems: "flex-end" } }, state, key)));
}

function about(body) {
  const info = store.update;
  const status = h("span.muted.small");
  const checkBtn = h("button.btn.soft.small", { onclick: async () => {
    checkBtn.disabled = true;
    try { store.update = await invoke("check_update"); store.emit(); status.textContent = store.update.update_available ? tr(`Version ${store.update.latest_version} ist da.`, `Version ${store.update.latest_version} is out.`) : tr("Du bist auf dem neuesten Stand.", "You are up to date."); }
    catch (e) { fail(e); }
    checkBtn.disabled = false;
  } }, icon("refresh", 14), tr("Jetzt prüfen", "Check now"));
  put(body, 
    h("div.row", { style: { gap: "16px", marginBottom: "10px" } },
      h("div.brand-mark", { style: { width: "56px", height: "56px", borderRadius: "18px" } }, icon("sparkle", 26)),
      h("div", h("h2", "Space Client"), h("div.muted", tr("Version ", "Version ") + (info?.current_version || "–")))),
    row(tr("Updates", "Updates"), status, h("div.row", checkBtn, info?.update_available ? h("button.btn.primary.small", { onclick: () => installUpdate(info, (t) => { status.textContent = t; }) }, icon("download", 14), info.latest_version) : null)),
    row(tr("Webseite", "Website"), tr("Ränge, Downloads und mehr.", "Ranks, downloads and more."), h("button.btn.soft.small", { onclick: () => openUrl("https://finanzinstitut.github.io/space-client-website/") }, icon("globe", 14), tr("Öffnen", "Open"))));
}
