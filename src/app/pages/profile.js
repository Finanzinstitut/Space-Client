// "Profil": accounts on the left, the skin studio on the right.

import {
  invoke, clear, put, h, icon, tr, store, head, fail, toast, empty, segmented, dialog, field, pickFile, confirmDialog, live, reloadAccounts, menu,
} from "../core.js";
import { microsoftLogin, offlineLogin, switchAccount } from "../actions.js";
import { createSkinViewer, renderSkinFlat } from "../../skinrender.js";
import { forgetSkin } from "./home.js";

const ACTIVE_KEY = "sc.activeSkin";
const activeSkin = () => { try { return localStorage.getItem(ACTIVE_KEY) || ""; } catch { return ""; } };
let studioViewer = null;
const rememberSkin = (id) => { try { localStorage.setItem(ACTIVE_KEY, id); } catch {} };

export function renderProfile(view) {
  const page = h("div.page");
  view.appendChild(page);
  const accounts = h("div.card");
  const studio = h("div");
  put(page, 
    h("div.page-head", h("div", h("h1", tr("Profil", "Profile")), h("p", tr("Konten, Skins und Capes.", "Accounts, skins and capes.")))),
    h("div.profile-grid", accounts, studio));

  let shownFor = undefined;
  live(view, () => {
    drawAccounts(accounts);
    const key = store.account ? store.account.uuid + (store.account.offline ? "o" : "") : null;
    if (key !== shownFor) { shownFor = key; studioViewer?.destroy?.(); studioViewer = null; drawStudio(studio); }
  }, () => { studioViewer?.destroy?.(); studioViewer = null; });
}

function drawAccounts(box) {
  clear(box, 
    h("h3", { style: { marginBottom: "14px" } }, tr("Konten", "Accounts")),
    h("div.stack", store.accounts.map((a) => h(`div.account${a.active ? ".on" : ""}`,
      h("img", { src: head(a.uuid, 64), alt: "" }),
      h("div.grow", h("div", { style: { fontWeight: 680 } }, a.username), h("div.small.muted", a.offline ? tr("Offline-Konto", "Offline account") : "Microsoft")),
      a.active ? h("span.chip.brand", tr("aktiv", "active")) : h("button.btn.soft.small", { onclick: () => switchAccount(a.uuid) }, tr("Wechseln", "Switch")),
      h("button.icon-btn", { title: tr("Entfernen", "Remove"), onclick: async () => {
        if (!(await confirmDialog(tr("Konto entfernen?", "Remove account?"), a.username, tr("Entfernen", "Remove"), true))) return;
        try { store.account = await invoke("remove_account", { uuid: a.uuid }); forgetSkin(); await reloadAccounts(); } catch (e) { fail(e); }
      } }, icon("trash", 16))))),
    h("div.stack", { style: { marginTop: "16px" } },
      h("button.btn.primary", { onclick: microsoftLogin }, icon("shield", 16), store.accounts.length ? tr("Microsoft-Konto hinzufügen", "Add Microsoft account") : tr("Mit Microsoft anmelden", "Sign in with Microsoft")),
      h("button.btn.ghost", { onclick: offlineLogin }, tr("Offline-Konto", "Offline account"))));
}

async function drawStudio(box) {
  const acc = store.account;
  if (!acc) { clear(box, h("div.card", empty("user", tr("Nicht angemeldet", "Not signed in"), tr("Melde dich an, um Skins und Capes zu ändern.", "Sign in to change skins and capes.")))); return; }
  if (acc.offline) { clear(box, h("div.card", empty("user", tr("Offline-Konto", "Offline account"), tr("Skins und Capes gibt es nur mit einem Microsoft-Konto.", "Skins and capes need a Microsoft account.")))); return; }

  const canvas = h("canvas", { width: 480, height: 680 });
  const stage = h("div.skin-stage", canvas);
  const viewer = createSkinViewer(canvas, { spin: 0.4, animations: store.config?.skin_animations !== false });
  studioViewer = viewer;
  const side = h("div.stack");
  const library = h("div.skin-grid");
  const capes = h("div.row");
  clear(box, h("div.stack",
    h("div.card", { style: { display: "grid", gridTemplateColumns: "260px 1fr", gap: "20px", alignItems: "start" } }, stage, side),
    h("div.card", h("div.spread", { style: { marginBottom: "14px" } }, h("h3", tr("Meine Skins", "My skins")), h("div.row",
      h("button.btn.ghost.small", { onclick: importPlayer }, icon("search", 14), tr("Von Spieler", "From player")),
      h("button.btn.ghost.small", { onclick: addFiles }, icon("folder", 14), tr("Dateien", "Files")),
      h("button.btn.soft.small", { onclick: saveCurrent }, icon("plus", 14), tr("Aktuellen sichern", "Save current")))), library)));

  let profile = null, saved = [];
  const slim = () => (profile?.variant || "").toUpperCase() === "SLIM";
  const capeUrl = () => (profile?.capes || []).find((c) => c.active)?.url || "";
  const show = (url, isSlim) => viewer.setSkin(url, isSlim, capeUrl()).catch(() => {});

  const drawSide = () => {
    clear(side, 
      h("div", h("div.small.muted", tr("Angemeldet als", "Signed in as")), h("h2", { style: { fontSize: "24px" } }, acc.username)),
      field(tr("Modell", "Model"), segmented([{ value: "classic", label: tr("Klassisch", "Classic") }, { value: "slim", label: tr("Schmal", "Slim") }], slim() ? "slim" : "classic", async (v) => {
        if (profile?.skin_url) show(profile.skin_url, v === "slim");
        try {
          profile = (await invoke("set_skin_variant", { variant: v })) || profile;
          const a = saved.find((s) => s.id === activeSkin());
          if (a && a.variant !== v) { await invoke("set_saved_skin_variant", { id: a.id, variant: v }).catch(() => {}); a.variant = v; drawLibrary(); }
          toast(tr("Modell geändert", "Model changed"), "success");
        } catch (e) { fail(e); }
        forgetSkin();
      })),
      h("button.btn.primary", { onclick: upload }, icon("upload", 16), tr("Skin hochladen", "Upload skin")),
      h("div", h("div.field-label", { style: { marginBottom: "8px" } }, "Cape"), capes),
      h("p.small.muted", tr("Ziehen dreht die Figur. Fahr über einen gespeicherten Skin für eine Vorschau.", "Drag to turn the figure. Hover a saved skin to preview it.")));
    drawCapes();
  };

  const drawCapes = () => {
    const list = profile?.capes || [];
    const pick = async (id) => {
      try { profile = (await invoke("set_cape", { capeId: id })) || profile; toast(tr("Cape geändert", "Cape changed"), "success"); forgetSkin(); drawCapes(); if (profile.skin_url) show(profile.skin_url, slim()); } catch (e) { fail(e); }
    };
    clear(capes, 
      h(`button.chip${list.some((c) => c.active) ? "" : ".on"}`, { onclick: () => pick("") }, tr("Keins", "None")),
      ...list.map((c) => h(`button.chip${c.active ? ".on" : ""}`, { onclick: () => pick(c.id) }, c.alias || c.id)));
    if (!list.length) put(capes, h("span.small.muted", tr("Keine Capes auf diesem Konto.", "No capes on this account.")));
  };

  const drawLibrary = () => {
    const active = activeSkin();
    if (!saved.length) { clear(library, h("p.muted.small", { style: { gridColumn: "1 / -1" } }, tr("Hochgeladene Skins landen hier, damit du jederzeit zurückwechseln kannst.", "Uploaded skins land here so you can switch back any time."))); return; }
    clear(library, ...saved.map((s) => {
      const c = h("canvas", { width: 64, height: 64 });
      renderSkinFlat(c, s.data_url, s.variant === "slim", 4).catch(() => {});
      const more = h("button.icon-btn", { onclick: (e) => { e.stopPropagation(); skinMenu(more, s); } }, icon("dots", 14));
      return h(`div.skin-card${s.id === active ? ".on" : ""}`, {
        title: s.name,
        onmouseenter: () => show(s.data_url, s.variant === "slim"),
        onmouseleave: () => profile?.skin_url && show(profile.skin_url, slim()),
        onclick: () => applySaved(s),
      }, c, h("span", s.name), more);
    }));
  };

  async function applySaved(s) {
    try {
      profile = await invoke("apply_saved_skin", { id: s.id, variant: s.variant });
      rememberSkin(s.id);
      forgetSkin();
      toast(tr(`${s.name} ist jetzt dein Skin`, `${s.name} is now your skin`), "success");
      drawSide(); drawLibrary();
    } catch (e) { fail(e); }
  }

  function skinMenu(anchor, s) {
    menu(anchor, [
      { label: tr("Anziehen", "Wear"), icon: "check", run: () => applySaved(s) },
      { label: tr("Umbenennen", "Rename"), icon: "edit", run: () => renameSkin(s) },
      { label: s.variant === "slim" ? tr("Als klassisch markieren", "Mark as classic") : tr("Als schmal markieren", "Mark as slim"), icon: "user", run: async () => {
        const v = s.variant === "slim" ? "classic" : "slim";
        try { await invoke("set_saved_skin_variant", { id: s.id, variant: v }); s.variant = v; drawLibrary(); } catch (e) { fail(e); }
      } },
      "-",
      { label: tr("Löschen", "Delete"), icon: "trash", danger: true, run: async () => {
        if (!(await confirmDialog(tr("Skin löschen?", "Delete skin?"), s.name, tr("Löschen", "Delete"), true))) return;
        try { await invoke("delete_saved_skin", { id: s.id }); await loadSaved(); } catch (e) { fail(e); }
      } },
    ]);
  }

  function renameSkin(s) {
    const input = h("input", { type: "text", value: s.name });
    const d = dialog(tr("Umbenennen", "Rename"), field(tr("Name", "Name"), input), [
      h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")),
      h("button.btn.primary", { onclick: async () => { try { await invoke("rename_saved_skin", { id: s.id, name: input.value.trim() }); d.close(); await loadSaved(); } catch (e) { fail(e); } } }, tr("Speichern", "Save")),
    ]);
  }

  async function upload() {
    const path = await pickFile({ multiple: false, filters: [{ name: "Skin", extensions: ["png"] }] });
    if (!path) return;
    try {
      profile = await invoke("upload_skin", { path, variant: slim() ? "slim" : "classic" });
      rememberSkin("");
      forgetSkin();
      toast(tr("Skin hochgeladen", "Skin uploaded"), "success");
      drawSide();
      if (profile.skin_url) show(profile.skin_url, slim());
      await loadSaved();
    } catch (e) { fail(e); }
  }

  function saveCurrent() {
    const input = h("input", { type: "text", placeholder: tr("z. B. Sommer-Skin", "e.g. Summer skin") });
    const d = dialog(tr("Aktuellen Skin sichern", "Save current skin"), field(tr("Name", "Name"), input), [
      h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")),
      h("button.btn.primary", { onclick: async () => { try { const s = await invoke("save_current_skin", { name: input.value.trim() }); rememberSkin(s.id); d.close(); await loadSaved(); } catch (e) { fail(e); } } }, tr("Sichern", "Save")),
    ]);
    setTimeout(() => input.focus(), 50);
  }

  function importPlayer() {
    const input = h("input", { type: "text", placeholder: "Notch" });
    const d = dialog(tr("Skin eines Spielers holen", "Get a player's skin"), field(tr("Spielername", "Player name"), input), [
      h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")),
      h("button.btn.primary", { onclick: async () => { try { const s = await invoke("import_player_skin", { name: input.value.trim() }); d.close(); toast(tr(`${s.name} gespeichert`, `${s.name} saved`), "success"); await loadSaved(); } catch (e) { fail(e); } } }, tr("Holen", "Get")),
    ]);
    setTimeout(() => input.focus(), 50);
  }

  async function addFiles() {
    const paths = await pickFile({ multiple: true, filters: [{ name: "Skin", extensions: ["png"] }] });
    if (!paths || !paths.length) return;
    try { const n = await invoke("add_skin_files", { paths: [].concat(paths) }); toast(tr(`${n} Skins hinzugefügt`, `${n} skins added`), "success"); await loadSaved(); } catch (e) { fail(e); }
  }

  async function loadSaved() {
    try { saved = await invoke("list_saved_skins"); } catch { saved = []; }
    drawLibrary();
  }

  try {
    profile = await invoke("get_skin_profile");
    if (profile.skin_url) show(profile.skin_url, slim());
  } catch (e) { clear(side, h("p", String(e))); }
  drawSide();
  loadSaved();
}
