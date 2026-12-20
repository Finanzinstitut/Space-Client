// Things several pages do: start, install, stop, the live console, the crash
// helper and the launcher update.

import {
  invoke, clear, put, h, icon, tr, store, toast, fail, go, dialog, openUrl, installed,
  reloadInstances, reloadAccounts, field,
} from "./core.js";

// ------------------------------------------------------------------ console

/** The last lines of each instance's log, kept whether the console is open or not. */
const logs = new Map();
const killedByUser = new Set();
let consoleView = null;

export function pushLog(id, line, kind = "") {
  let list = logs.get(id);
  if (!list) logs.set(id, (list = []));
  list.push([line, kind]);
  if (list.length > 3000) list.splice(0, list.length - 3000);
  if (consoleView && consoleView.id === id) consoleView.add(line, kind);
}

export function openConsole(inst) {
  const box = h("div.console");
  const add = (line, kind) => {
    const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.appendChild(h(`div${kind ? "." + kind : ""}`, line));
    while (box.childElementCount > 3000) box.firstChild.remove();
    if (stick) box.scrollTop = box.scrollHeight;
  };
  for (const [line, kind] of logs.get(inst.id) || []) add(line, kind);
  if (!box.childElementCount) add(tr("Noch keine Ausgabe. Starte das Spiel, dann erscheint das Log hier.", "No output yet. Start the game and its log shows up here."), "info");

  const stop = h("button.btn.danger.small", { onclick: () => kill(inst) }, icon("stop", 14), tr("Beenden", "Stop"));
  stop.disabled = !store.running[inst.id];
  const off = store.on(() => { stop.disabled = !store.running[inst.id]; });

  const d = dialog(tr(`Konsole · ${inst.name}`, `Console · ${inst.name}`), box, [
    h("button.btn.ghost.small", { onclick: () => { logs.set(inst.id, []); clear(box, ); } }, tr("Leeren", "Clear")),
    h("button.btn.soft.small", { onclick: () => navigator.clipboard?.writeText([...box.children].map((n) => n.textContent).join("\n")).then(() => toast(tr("Log kopiert", "Log copied"), "success")) }, icon("copy", 14), tr("Kopieren", "Copy")),
    h("button.btn.soft.small", { onclick: () => crashHelper(inst) }, icon("sparkle", 14), tr("Absturz analysieren", "Analyse crash")),
    stop,
  ], { wide: true, onClose: () => { consoleView = null; off(); } });
  consoleView = { id: inst.id, add };
  requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
  return d;
}

// ------------------------------------------------------------------ play

export async function install(inst) {
  toast(tr(`${inst.name} wird installiert …`, `Installing ${inst.name} …`));
  try {
    await invoke("install_instance", { id: inst.id });
    toast(tr(`${inst.name} ist bereit`, `${inst.name} is ready`), "success");
    await reloadInstances();
    return true;
  } catch (e) { fail(e); return false; }
}

export async function launch(inst) {
  if (!inst) return;
  if (!store.account) {
    toast(tr("Melde dich zuerst an.", "Sign in first."), "error");
    go("profile");
    return;
  }
  if (!installed(inst) && !(await install(inst))) return;
  if (store.config?.live_logs) openConsole(inst);
  pushLog(inst.id, tr(`— Start von ${inst.name} —`, `— Starting ${inst.name} —`), "info");
  try {
    await invoke("launch_instance", { id: inst.id });
    toast(tr(`${inst.name} startet`, `${inst.name} is starting`), "success");
    await pollRunning();
    reloadInstances().catch(() => {});
  } catch (e) {
    pushLog(inst.id, String(e), "err");
    fail(e);
  }
}

export async function kill(inst) {
  killedByUser.add(inst.id);
  try { await invoke("kill_instance", { id: inst.id }); } catch (e) { fail(e); }
  await pollRunning();
}

export async function updateClientMod(inst) {
  try {
    const tag = await invoke("update_client_mod", { id: inst.id });
    toast(tag ? tr(`Space-Client-Mod ${tag} installiert`, `Space Client mod ${tag} installed`)
      : tr("Für diese Version gibt es keinen passenden Mod-Build.", "There is no mod build for this version."), tag ? "success" : "info");
  } catch (e) { fail(e); }
  finally { hideProgress(); }
}

export async function pollRunning() {
  let counts = {};
  try { counts = (await invoke("running_counts")) || {}; } catch { counts = {}; }
  const before = JSON.stringify(store.running);
  store.running = counts;
  if (JSON.stringify(counts) !== before) store.emit();
}

export const isRunning = (inst) => !!store.running[inst.id];

// ------------------------------------------------------------------ crash helper

export async function crashHelper(inst) {
  const body = h("div.stack", h("p.muted", tr("Das Log wird gelesen …", "Reading the log …")));
  const d = dialog(tr("Absturz-Hilfe", "Crash helper"), body, [], { wide: true });
  let r;
  try { r = await invoke("analyse_crash", { id: inst.id }); }
  catch (e) { clear(body, h("p", tr("Die Analyse ging nicht: ", "The analysis failed: ") + String(e))); return d; }

  const run = async (btn, task, done) => {
    btn.disabled = true;
    try { await task(); toast(done, "success"); } catch (e) { fail(e); btn.disabled = false; }
  };
  const actionFor = (f) => {
    switch (f.action) {
      case "install_deps": return (b) => run(b, () => invoke("install_missing_dependencies", { instanceId: inst.id }), tr("Abhängigkeiten installiert", "Dependencies installed"));
      case "update_mods": return (b) => run(b, () => invoke("repair_instance_mods", { instanceId: inst.id }), tr("Mod-Versionen geprüft", "Mod versions checked"));
      case "disable_mod": return (b) => run(b, () => invoke("set_mod_enabled", { instanceId: inst.id, filename: f.target, projectType: "mod", enabled: false }), tr("Mod deaktiviert, starte neu", "Mod disabled, start again"));
      case "more_ram": return () => { d.close(); import("./pages/instance.js").then((m) => m.openInstanceTab(inst.id, "edit")); };
      default: return null;
    }
  };

  const dx = r.diagnosis || {};
  const fixes = (dx.fixes || []).map((f) => {
    const act = actionFor(f);
    return h("div.list-item",
      h("span.empty-ic", { style: { width: "30px", height: "30px", borderRadius: "10px", margin: 0 } }, icon(act ? "sparkle" : "check", 14)),
      h("div.grow", f.text),
      act ? h("button.btn.primary.small", { onclick: (e) => act(e.currentTarget) }, tr("Machen", "Do it")) : null);
  });

  const details = h("div.stack", { hidden: true },
    r.problems?.length ? r.problems.map((p) => h("div.card.flat",
      h("strong", p.message),
      p.excerpt ? h("pre.console", { style: { height: "auto", maxHeight: "140px", marginTop: "10px" } }, p.excerpt) : null,
      ...(p.solutions || []).map((s) => h("p.small", { style: { marginTop: "8px" } }, "→ ", s)))) : null,
    r.suspects?.length ? h("div", h("div.section-title", tr("Mods im Log", "Mods in the log")),
      h("div.row", r.suspects.map((s) => h("span.chip.warn", `${s.name} · ${s.mentions}×`)))) : null,
    r.information?.length ? h("p.muted.small", [].concat(r.information).join(" · ")) : null,
    h("p.muted.small", tr("Gelesen aus: ", "Read from: ") + (r.source || "?")));

  clear(body,
    h("div.card.flat", { style: { background: "var(--brand-soft)", borderColor: "transparent" } },
      h("div.small", { style: { color: "var(--brand)", fontWeight: 700, marginBottom: "6px" } },
        dx.confidence === "high" ? tr("Ursache gefunden", "Cause found") : tr("Wahrscheinliche Ursache", "Likely cause")),
      h("h3", { style: { fontSize: "18px" } }, dx.headline || tr("Unbekannter Absturz", "Unknown crash")),
      dx.cause ? h("pre.console", { style: { height: "auto", maxHeight: "90px", marginTop: "10px" } }, dx.cause) : null),
    fixes.length ? h("div", h("div.section-title", tr("Was du tun kannst", "What you can do")), h("div.list", fixes)) : null,
    h("div.row",
      r.url ? h("button.btn.soft.small", { onclick: () => openUrl(r.url) }, icon("globe", 14), tr("Log-Link öffnen", "Open log link")) : null,
      r.url ? h("button.btn.soft.small", { onclick: () => navigator.clipboard?.writeText(r.url).then(() => toast(tr("Link kopiert", "Link copied"), "success")) }, icon("copy", 14), tr("Link kopieren", "Copy link")) : null,
      h("button.btn.ghost.small", { onclick: (e) => { details.hidden = !details.hidden; e.currentTarget.textContent = details.hidden ? tr("Details zeigen", "Show details") : tr("Details ausblenden", "Hide details"); } }, tr("Details zeigen", "Show details"))),
    r.upload_error ? h("p.muted.small", tr("Log-Upload ging nicht (", "Log upload failed (") + r.upload_error + tr("), die Analyse oben kommt vom Launcher selbst.", "); the analysis above is the launcher's own.")) : null,
    details);
  return d;
}

// ------------------------------------------------------------------ progress

const STAGES = {
  manifest: ["Versionen laden", "Loading versions"],
  java: ["Java laden", "Downloading Java"],
  client: ["Spiel laden", "Downloading the game"],
  libraries: ["Bibliotheken laden", "Downloading libraries"],
  assets: ["Assets laden", "Downloading assets"],
  loader: ["Mod-Loader installieren", "Installing the mod loader"],
  mods: ["Mods laden", "Downloading mods"],
  modpack: ["Modpack importieren", "Importing the modpack"],
  clientmod: ["Space-Client-Mod installieren", "Installing the Space Client mod"],
  repair: ["Mod-Versionen prüfen", "Checking mod versions"],
  export: ["Exportieren", "Exporting"],
  horizon: ["Horizon", "Horizon"],
  done: ["Fertig", "Done"],
};
let hideTimer = 0;
export function showProgress(p) {
  const box = document.getElementById("progress");
  box.classList.add("on");
  const pct = p.total > 0 ? Math.round((p.current / p.total) * 100) : 0;
  const stage = STAGES[p.stage] ? tr(...STAGES[p.stage]) : p.stage;
  document.getElementById("progress-text").textContent = `${stage} · ${pct}%${p.file ? " · " + p.file : ""}`;
  document.getElementById("progress-bar").style.width = pct + "%";
  clearTimeout(hideTimer);
  hideTimer = setTimeout(hideProgress, p.stage === "done" ? 1200 : 20000);
}
export function hideProgress() { document.getElementById("progress").classList.remove("on"); }

// ------------------------------------------------------------------ game events

export function onGameExit(p) {
  const inst = store.instances.find((i) => i.id === p.instance_id);
  pushLog(p.instance_id, tr(`— Beendet (Code ${p.code ?? "?"}) —`, `— Exited (code ${p.code ?? "?"}) —`), "info");
  const killed = killedByUser.delete(p.instance_id);
  if (p.code != null && p.code !== 0 && !killed && inst) {
    const d = dialog(tr("Das Spiel ist abgestürzt", "The game crashed"),
      h("p.muted", tr(`${inst.name} wurde mit Code ${p.code} beendet. Der Absturz-Helfer liest das Log und sagt dir, woran es lag.`,
        `${inst.name} exited with code ${p.code}. The crash helper reads the log and tells you what went wrong.`)),
      [h("button.btn.ghost", { onclick: () => { d.close(); openConsole(inst); } }, tr("Log ansehen", "View log")),
        h("button.btn.primary", { onclick: () => { d.close(); crashHelper(inst); } }, icon("sparkle", 16), tr("Analysieren", "Analyse"))]);
  }
  pollRunning();
}

// ------------------------------------------------------------------ accounts

export async function switchAccount(uuid) {
  try {
    store.account = await invoke("switch_account", { uuid });
    await reloadAccounts();
    toast(tr(`Angemeldet als ${store.account?.username}`, `Signed in as ${store.account?.username}`), "success");
  } catch (e) { fail(e); }
}

/** Sign in with Microsoft: shows the code, waits for the browser, done. */
export async function microsoftLogin() {
  let info;
  try { info = await invoke("start_login"); } catch (e) { fail(e); return; }
  const status = h("p.muted.small", tr("Warte auf die Bestätigung im Browser …", "Waiting for you to confirm in the browser …"));
  const d = dialog(tr("Mit Microsoft anmelden", "Sign in with Microsoft"), [
    h("p", tr("Öffne die Seite und gib diesen Code ein:", "Open the page and enter this code:")),
    h("div.code-box", info.user_code),
    h("div.row",
      h("button.btn.primary", { onclick: () => openUrl(info.verification_uri) }, icon("globe", 16), tr("Seite öffnen", "Open page")),
      h("button.btn.soft", { onclick: () => navigator.clipboard?.writeText(info.user_code).then(() => toast(tr("Code kopiert", "Code copied"), "success")) }, icon("copy", 16), tr("Code kopieren", "Copy code"))),
    status,
  ]);
  navigator.clipboard?.writeText(info.user_code).catch(() => {});
  try {
    const acc = await invoke("complete_login", { info });
    d.close();
    await reloadAccounts();
    toast(acc.already_signed_in
      ? tr(`${acc.username} war schon angemeldet`, `${acc.username} was already signed in`)
      : tr(`Willkommen, ${acc.username}!`, `Welcome, ${acc.username}!`), "success");
  } catch (e) {
    status.textContent = String(e);
    status.style.color = "var(--bad)";
  }
}

export function offlineLogin() {
  const input = h("input", { type: "text", placeholder: "Steve", maxLength: 16 });
  const d = dialog(tr("Offline-Konto", "Offline account"), [
    field(tr("Spielername", "Player name"), input, tr("Nur für Einzelspieler und Server im Offline-Modus.", "Only for single player and offline-mode servers.")),
  ], [
    h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")),
    h("button.btn.primary", {
      onclick: async () => {
        try {
          await invoke("login_offline", { username: input.value.trim() });
          d.close();
          await reloadAccounts();
          toast(tr("Offline-Konto angelegt", "Offline account added"), "success");
        } catch (e) { fail(e); }
      },
    }, tr("Anlegen", "Add")),
  ]);
  setTimeout(() => input.focus(), 50);
}

// ------------------------------------------------------------------ update

export async function installUpdate(info, setText) {
  setText?.(tr("Update wird geladen …", "Downloading the update …"));
  try {
    await invoke("download_update");
    setText?.(tr("Update wird installiert …", "Installing the update …"));
    await invoke("run_installer");
  } catch (e) {
    const waiting = String(e).includes("still being uploaded");
    setText?.(waiting ? tr("Das Update wird gerade hochgeladen. Versuch es in einer Minute nochmal.", "The update is still uploading. Try again in a minute.")
      : tr("Update fehlgeschlagen: ", "Update failed: ") + String(e));
    if (!waiting && info?.release_url) openUrl(info.release_url);
  }
}
