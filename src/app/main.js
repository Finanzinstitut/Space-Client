// Space Client launcher — start-up, navigation and the app-wide events.

import {
  invoke, clear, put, applyTheme, listen, h, icon, tr, setLang, store, go, route, menu, head, toast, fail, $,
  reloadAccounts, reloadInstances, dialog,
} from "./core.js";
import { setSpace } from "./space.js";
import {
  pushLog, onGameExit, pollRunning, showProgress, switchAccount, installUpdate,
} from "./actions.js";
import { renderHome, forgetSkin } from "./pages/home.js";
import { renderLibrary, importModpack, isPack } from "./pages/library.js";
import { renderInstance } from "./pages/instance.js";
import { renderDiscover } from "./pages/discover.js";
import { renderProfile } from "./pages/profile.js";
import { renderClips } from "./pages/clips.js";
import { renderSettings } from "./pages/settings.js";

route("home", renderHome);
route("library", renderLibrary);
route("instance", renderInstance);
route("discover", renderDiscover);
route("profile", renderProfile);
route("clips", renderClips);
route("settings", renderSettings);

const NAV = [
  ["home", "play", "Spielen", "Play"],
  ["library", "grid", "Bibliothek", "Library"],
  ["discover", "compass", "Entdecken", "Discover"],
  ["clips", "film", "Clips", "Clips"],
  ["settings", "gear", "Einstellungen", "Settings"],
];

function renderNav() {
  const nav = $("#nav");
  const on = nav.querySelector(".on")?.dataset.route;
  clear(nav, ...NAV.map(([r, ic, de, en]) =>
    h("a", { "data-route": r, class: r === on ? "on" : null, onclick: () => go(r) }, icon(ic, 17), h("span", tr(de, en)))));
}

function renderMe() {
  const me = $("#me");
  const acc = store.account;
  clear(me, 
    h("span.me-name", acc ? acc.username : tr("Anmelden", "Sign in")),
    acc ? h("img", { src: head(acc.uuid, 64), alt: "" }) : h("span.ic", { style: { width: "30px", height: "30px", borderRadius: "50%", background: "var(--brand-soft)", color: "var(--brand)" } }, icon("user", 16)));
  me.onclick = () => {
    if (!acc) return go("profile");
    menu(me, [
      { label: tr("Profil & Skins", "Profile & skins"), icon: "user", run: () => go("profile") },
      ...(store.accounts.length > 1 ? ["-", ...store.accounts.filter((a) => !a.active).map((a) => ({
        label: tr(`Wechseln zu ${a.username}`, `Switch to ${a.username}`), icon: "refresh", run: () => switchAccount(a.uuid),
      }))] : []),
      "-",
      { label: tr("Abmelden", "Sign out"), icon: "logout", danger: true, run: async () => {
        try { store.account = await invoke("logout"); await reloadAccounts(); } catch (e) { fail(e); }
      } },
    ]);
  };
}

function renderUpdatePill() {
  const pill = $("#update-pill");
  const info = store.update;
  pill.hidden = !info?.update_available;
  if (pill.hidden) return;
  clear(pill, icon("download", 14), h("span", tr(`Update ${info.latest_version}`, `Update ${info.latest_version}`)));
  pill.onclick = () => {
    const text = h("p.muted", tr(`Version ${info.latest_version} ist da (du hast ${info.current_version}). Der Launcher lädt sie, installiert sie und startet neu.`,
      `Version ${info.latest_version} is out (you have ${info.current_version}). The launcher downloads it, installs it and restarts.`));
    const bar = h("div.bar", h("div"));
    const btn = h("button.btn.primary", {
      onclick: async () => { btn.disabled = true; await installUpdate(info, (t) => { text.textContent = t; }); btn.disabled = false; },
    }, icon("download", 16), tr("Jetzt aktualisieren", "Update now"));
    store.updateBar = bar.firstChild;
    dialog(tr("Neue Version", "New version"), [text, info.notes ? h("p.small.muted", { style: { whiteSpace: "pre-wrap", maxHeight: "200px", overflow: "auto" } }, info.notes) : null, bar], [btn]);
  };
}

let lastLang = null;
store.on(() => {
  renderMe();
  renderUpdatePill();
  if (store.config?.language && store.config.language !== lastLang) { lastLang = store.config.language; renderNav(); }
});

// ------------------------------------------------------------------ events

listen("install://progress", (e) => showProgress(e.payload || {}));
listen("game://log", (e) => { const p = e.payload || {}; pushLog(p.instance_id, p.line, p.error ? "err" : ""); });
listen("game://exit", (e) => onGameExit(e.payload || {}));
listen("ingame-launch", async (e) => {
  const { name, error } = e.payload || {};
  if (error) toast(tr(`Start von ${name || "?"} aus dem Spiel ging nicht: ${error}`, `Starting ${name || "?"} from the game failed: ${error}`), "error", 8000);
  else toast(tr(`${name || "?"} wurde aus dem Spiel gestartet`, `${name || "?"} was started from the game`), "success");
  await pollRunning();
});
listen("update://progress", (e) => {
  const p = e.payload || {};
  if (store.updateBar && p.total > 0) store.updateBar.style.width = Math.min(100, Math.round((p.done / p.total) * 100)) + "%";
});

// Files dropped on the window: a .png is a skin, an archive is a modpack.
(async () => {
  try {
    const webview = window.__TAURI__.webview?.getCurrentWebview?.();
    if (!webview) return;
    await webview.onDragDropEvent(async (event) => {
      const { type, paths = [] } = event.payload || {};
      document.body.classList.toggle("dropping", type === "over" || type === "enter");
      if (type !== "drop") return;
      document.body.classList.remove("dropping");
      const skins = paths.filter((p) => p.toLowerCase().endsWith(".png"));
      if (skins.length) {
        if (!store.account || store.account.offline) { toast(tr("Skins gehen nur mit einem Microsoft-Konto.", "Skins need a Microsoft account."), "error"); return; }
        try {
          if (skins.length === 1) {
            const p = await invoke("get_skin_profile").catch(() => null);
            await invoke("upload_skin", { path: skins[0], variant: (p?.variant || "").toUpperCase() === "SLIM" ? "slim" : "classic" });
            toast(tr("Skin hochgeladen", "Skin uploaded"), "success");
            forgetSkin();
          } else {
            const n = await invoke("add_skin_files", { paths: skins });
            toast(tr(`${n} Skins hinzugefügt`, `${n} skins added`), "success");
          }
          go("profile");
        } catch (e) { fail(e); }
        return;
      }
      const pack = paths.find(isPack);
      if (pack) importModpack(null, pack);
    });
  } catch (e) { console.warn("Drag and drop unavailable:", e); }
})();

// ------------------------------------------------------------------ start

async function init() {
  try {
    store.config = await invoke("get_config");
    setLang(store.config.language);
    applyTheme(store.config.theme);
    setSpace(store.config.bg_animation !== false);
  } catch (e) { fail(e); setSpace(true); }
  renderNav();
  await Promise.all([
    reloadAccounts().catch(fail),
    reloadInstances().catch(fail),
    invoke("list_versions").then((v) => { store.versions = v; }).catch(() => {}),
    pollRunning(),
  ]);
  go("home");
  setTimeout(() => $("#intro").classList.add("done"), 250);
  setInterval(pollRunning, 2500);
  invoke("check_update").then((info) => { store.update = info; store.emit(); }).catch(() => {});
}

init();
