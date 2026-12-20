// "Bibliothek": every instance as a card, plus creating and importing them.

import {
  invoke, clear, put, h, icon, tr, store, go, badge, sorted, loaderName, fmtAgo, fail, toast, empty, field, select, toggleRow,
  pickFile, reloadInstances, live, menu, confirmDialog, dialog, installed,
} from "../core.js";
import { launch, kill, isRunning, install, updateClientMod, openConsole } from "../actions.js";
import { exportDialog, changeVersionDialog } from "./instance.js";

let query = "";

export function renderLibrary(view) {
  const page = h("div.page");
  view.appendChild(page);
  const grid = h("div.cards");
  const search = h("input", { type: "search", placeholder: tr("Instanzen durchsuchen", "Search instances"), value: query,
    oninput: (e) => { query = e.target.value; draw(); } });

  put(page, 
    h("div.page-head",
      h("div", h("h1", tr("Bibliothek", "Library")), h("p", tr("Deine Minecraft-Installationen. Klick auf eine, um sie zu verwalten.", "Your Minecraft installs. Click one to manage it."))),
      h("div.row",
        h("button.btn.soft", { onclick: () => importModpack() }, icon("upload", 16), tr("Modpack importieren", "Import modpack")),
        h("button.btn.primary", { onclick: () => newInstanceWizard() }, icon("plus", 16), tr("Neue Instanz", "New instance")))),
    store.instances.length > 3 ? h("div.search", { style: { marginBottom: "18px" } }, icon("search", 18), search) : null,
    grid);

  function draw() {
    const q = query.trim().toLowerCase();
    const list = sorted(store.instances).filter((i) => !q || `${i.name} ${i.mc_version} ${i.loader}`.toLowerCase().includes(q));
    if (!store.instances.length) {
      grid.style.display = "block";
      clear(grid, h("div.card", empty("box", tr("Noch keine Instanz", "No instances yet"),
        tr("Leg eine an oder importiere ein Modpack.", "Create one or import a modpack."),
        h("button.btn.primary", { onclick: () => newInstanceWizard() }, icon("plus", 16), tr("Neue Instanz", "New instance")))));
      return;
    }
    grid.style.display = "";
    clear(grid, ...list.map(card),
      h("button.add-card", { onclick: () => newInstanceWizard() }, icon("plus", 26), tr("Neue Instanz", "New instance")));
  }
  live(view, draw);
}

function card(inst) {
  const running = isRunning(inst);
  const more = h("button.icon-btn", { title: tr("Mehr", "More"), onclick: (e) => { e.stopPropagation(); instanceMenu(more, inst); } }, icon("dots"));
  const play = h(`button.btn.${running ? "danger" : "primary"}.small`, {
    onclick: (e) => { e.stopPropagation(); running ? kill(inst) : launch(inst); },
  }, icon(running ? "stop" : installed(inst) ? "play" : "download", 14), running ? tr("Beenden", "Stop") : installed(inst) ? tr("Spielen", "Play") : tr("Installieren", "Install"));
  return h(`div.inst${running ? ".live" : ""}`, { onclick: () => go("instance", inst.id) },
    h("div.spread", badge(inst, 48), more),
    h("div", h("div.inst-name", inst.name),
      h("div.inst-meta", { style: { marginTop: "8px" } }, h("span.chip", inst.mc_version), h("span.chip", loaderName(inst.loader)),
        inst.install_mineos ? h("span.chip.brand", "MineOS") : null)),
    h("div.inst-foot", running ? h("span.row", h("span.pulse"), tr("läuft", "running")) : h("span", fmtAgo(inst.last_played)), play));
}

export function instanceMenu(anchor, inst) {
  menu(anchor, [
    { label: tr("Öffnen", "Open"), icon: "box", run: () => go("instance", inst.id) },
    { label: tr("Ordner öffnen", "Open folder"), icon: "folder", run: () => invoke("open_instance_folder", { id: inst.id }).catch(fail) },
    { label: tr("Konsole", "Console"), icon: "terminal", run: () => openConsole(inst) },
    "-",
    { label: tr("Neu installieren", "Reinstall"), icon: "refresh", run: () => install(inst) },
    ["fabric", "quilt", "forge", "neoforge", "horizon"].includes(inst.loader) && inst.install_client_mod !== false
      ? { label: tr("Space-Client-Mod aktualisieren", "Update Space Client mod"), icon: "sparkle", run: () => updateClientMod(inst) } : null,
    inst.loader !== "horizon" ? { label: tr("Version ändern", "Change version"), icon: "edit", run: () => changeVersionDialog(inst) } : null,
    { label: tr("Duplizieren", "Duplicate"), icon: "copy", run: async () => {
      try { await invoke("duplicate_instance", { id: inst.id }); await reloadInstances(); toast(tr("Kopie angelegt", "Copy created"), "success"); } catch (e) { fail(e); }
    } },
    { label: tr("Exportieren", "Export"), icon: "share", run: () => exportDialog(inst) },
    "-",
    { label: tr("Löschen", "Delete"), icon: "trash", danger: true, run: () => deleteInstance(inst) },
  ]);
}

export async function deleteInstance(inst) {
  const files = toggleRow(tr("Auch die Dateien löschen", "Delete the files too"), tr("Welten, Mods und Einstellungen dieser Instanz sind dann weg.", "Worlds, mods and settings of this instance will be gone."), true);
  const ok = await new Promise((resolve) => {
    let done = false;
    const d = dialog(tr(`${inst.name} löschen?`, `Delete ${inst.name}?`), [h("p.muted", tr("Das kann nicht rückgängig gemacht werden.", "This cannot be undone.")), files.row], [
      h("button.btn.ghost", { onclick: () => { done = true; d.close(); resolve(false); } }, tr("Abbrechen", "Cancel")),
      h("button.btn.danger", { onclick: () => { done = true; d.close(); resolve(true); } }, icon("trash", 16), tr("Löschen", "Delete")),
    ], { onClose: () => { if (!done) resolve(false); } });
  });
  if (!ok) return false;
  try {
    await invoke("delete_instance", { id: inst.id, deleteFiles: files.input.checked });
    await reloadInstances();
    toast(tr(`${inst.name} gelöscht`, `${inst.name} deleted`), "success");
    return true;
  } catch (e) { fail(e); return false; }
}

// ------------------------------------------------------------------ new instance

let builds = null;
async function modBuilds() {
  if (builds) return builds;
  try { builds = await invoke("mod_builds"); } catch { builds = null; }
  if (!Array.isArray(builds) || !builds.length) {
    builds = ["1.21.11", "26.1", "26.2", "26.3", "26.4"].flatMap((mc) => ["fabric", "neoforge", "forge"].map((l) => [mc, l]));
  }
  return builds;
}
const modFits = (list, version, loader) => {
  const flavour = loader === "quilt" ? "fabric" : loader;
  return list.some(([mc, l]) => l === flavour && (version === mc || version.startsWith(mc + ".")));
};

export async function loaderVersionSelect(sel, loader, mcVersion, preselect = "") {
  clear(sel, h("option", { value: "" }, tr("Automatisch (neueste stabile)", "Automatic (latest stable)")));
  if (!loader || loader === "vanilla" || loader === "horizon" || !mcVersion) { sel.disabled = true; return; }
  sel.disabled = false;
  try {
    const list = await invoke("list_loaders", { loaderName: loader, mcVersion });
    for (const v of list) sel.appendChild(h("option", { value: v.version, selected: v.version === preselect }, v.version + (v.stable ? "" : " (beta)")));
    if (!list.length) sel.appendChild(h("option", { disabled: true }, tr("Keine Version für diese Minecraft-Version", "None for this Minecraft version")));
  } catch { /* offline: automatic still works later */ }
}

export async function newInstanceWizard() {
  const v = store.versions || { versions: [] };
  let snapshots = false;
  const name = h("input", { type: "text", placeholder: tr("z. B. Survival", "e.g. Survival") });
  const version = h("select.input");
  const fillVersions = () => {
    const keep = version.value;
    clear(version, ...v.versions.filter((x) => x.type === "release" || (snapshots && x.type === "snapshot"))
      .map((x) => h("option", { value: x.id }, x.id + (x.type === "snapshot" ? " (Snapshot)" : ""))));
    version.value = keep || v.latest_release || version.options[0]?.value || "";
  };
  fillVersions();

  const loaders = [["vanilla", "Vanilla"], ["fabric", "Fabric"], ["quilt", "Quilt"], ["forge", "Forge"], ["neoforge", "NeoForge"]];
  const loader = select(loaders.map(([value, label]) => ({ value, label })), "fabric");
  invoke("horizon_supported").then((ok) => { if (ok) loader.appendChild(h("option", { value: "horizon" }, "Horizon (Rust)")); }).catch(() => {});
  const loaderVersion = h("select.input");
  const ram = h("input", { type: "range", min: 1024, max: 16384, step: 512, value: store.config?.max_ram_mb ?? 4096 });
  const ramLabel = h("span.chip.brand", ram.value + " MB");
  ram.oninput = () => { ramLabel.textContent = ram.value + " MB"; };
  const path = h("input", { type: "text", placeholder: tr("Standard-Ordner", "Default folder"), readOnly: true });
  const clientMod = toggleRow("Space-Client-Mod", tr("HUD, Module und Kosmetik im Spiel.", "HUD, modules and cosmetics in game."), true);
  const cosmetica = toggleRow("Cosmetica", tr("Capes und Kosmetik von Cosmetica dazu installieren.", "Also install Cosmetica capes and cosmetics."), true);
  const mineos = toggleRow("MineOS", tr("Das Handy-Betriebssystem im Spiel (Fabric/Quilt, 26.3).", "The in-game phone OS (Fabric/Quilt, 26.3)."), false);
  const note = h("p.small");
  const snap = toggleRow(tr("Snapshots zeigen", "Show snapshots"), null, false, (on) => { snapshots = on; fillVersions(); update(); });

  const update = async () => {
    const l = loader.value;
    if (l === "horizon") { if (![...version.options].some((o) => o.value === "26.3")) version.appendChild(h("option", { value: "26.3" }, "26.3")); version.value = "26.3"; }
    version.disabled = l === "horizon";
    const modable = l !== "vanilla";
    clientMod.row.style.display = modable ? "" : "none";
    cosmetica.row.style.display = modable && l !== "horizon" ? "" : "none";
    const mineosOk = ["fabric", "quilt"].includes(l) && version.value.startsWith("26.3");
    mineos.row.style.display = mineosOk ? "" : "none";
    if (!mineosOk) mineos.input.checked = false;
    const list = await modBuilds();
    if (!modable) { note.textContent = ""; }
    else if (l === "horizon") { note.textContent = tr("Horizon bringt den Space Client schon mit.", "Horizon already includes Space Client."); note.style.color = "var(--ok)"; }
    else if (modFits(list, version.value, l)) { note.textContent = tr("Der Space-Client-Mod läuft auf dieser Version.", "The Space Client mod runs on this version."); note.style.color = "var(--ok)"; }
    else {
      const flavour = l === "quilt" ? "fabric" : l;
      note.textContent = tr(`Für ${loaderName(l)} ${version.value} gibt es keinen Space-Client-Mod. Unterstützt: ${list.filter(([, x]) => x === flavour).map(([m]) => m).join(", ") || "—"}`,
        `There is no Space Client mod for ${loaderName(l)} ${version.value}. Supported: ${list.filter(([, x]) => x === flavour).map(([m]) => m).join(", ") || "—"}`);
      note.style.color = "var(--warn)";
    }
    loaderVersionSelect(loaderVersion, l, version.value);
  };
  loader.onchange = update;
  version.onchange = update;
  update();

  const create = h("button.btn.primary", {
    onclick: async () => {
      if (!name.value.trim()) { name.focus(); toast(tr("Gib der Instanz einen Namen.", "Give the instance a name."), "error"); return; }
      create.disabled = true;
      try {
        const inst = await invoke("create_instance", {
          name: name.value.trim(), mcVersion: version.value, loaderName: loader.value, loaderVersion: loaderVersion.value,
          ramMb: parseInt(ram.value, 10), parentPath: path.value, installClientMod: clientMod.input.checked, installMineos: mineos.input.checked,
        });
        d.close();
        await reloadInstances();
        go("instance", inst.id);
        if (await install(inst)) {
          if (cosmetica.input.checked && !["vanilla", "horizon"].includes(inst.loader)) {
            invoke("install_mod", { instanceId: inst.id, projectId: "cosmetica", projectType: "mod" })
              .then(() => toast(tr("Cosmetica installiert", "Cosmetica installed"), "success"))
              .catch((e) => toast(tr("Cosmetica ging nicht: ", "Cosmetica failed: ") + e, "error"));
          }
        }
      } catch (e) { fail(e); create.disabled = false; }
    },
  }, icon("plus", 16), tr("Anlegen", "Create"));

  const d = dialog(tr("Neue Instanz", "New instance"), [
    field(tr("Name", "Name"), name),
    h("div.row", { style: { alignItems: "flex-start" } },
      h("div.grow", field("Minecraft", version)),
      h("div.grow", field("Loader", loader))),
    field(tr("Loader-Version", "Loader version"), loaderVersion),
    note,
    field(h("span.spread", tr("Arbeitsspeicher", "Memory"), ramLabel), ram),
    field(tr("Speicherort", "Location"), h("div.row", { style: { flexWrap: "nowrap" } }, path,
      h("button.btn.soft", { onclick: async () => { const p = await pickFile({ directory: true, multiple: false }); if (p) path.value = p; } }, icon("folder", 16)))),
    h("div", clientMod.row, cosmetica.row, mineos.row, snap.row),
  ], [h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")), create]);
  setTimeout(() => name.focus(), 60);
}

// ------------------------------------------------------------------ modpack import

const PACK_EXT = ["spc", "mrpack", "noriskpack", "nrc", "zip"];
const KIND = { mod: ["Mod", "Mod"], resourcepack: ["Ressourcenpaket", "Resource pack"], shader: ["Shader", "Shader"] };

export const isPack = (path) => PACK_EXT.some((ext) => path.toLowerCase().endsWith("." + ext));

export async function importModpack(target = null, chosen = null) {
  const file = chosen || await pickFile({ multiple: false, title: tr("Modpack wählen", "Choose a modpack"), filters: [{ name: "Modpack", extensions: PACK_EXT }] });
  if (!file) return;
  let p;
  try { p = await invoke("modpack_preview", { archivePath: file }); } catch (e) { fail(e); return; }

  const picked = new Set(p.entries.map((e) => e.key));
  let kind = "all", q = "";
  const dest = h("select.input",
    h("option", { value: "" }, tr("Neue Instanz", "New instance")),
    p.selectable ? store.instances.filter((i) => !["horizon", "bedrock"].includes(i.loader))
      .map((i) => h("option", { value: i.id, selected: i.id === target }, `${i.name} (${loaderName(i.loader)} ${i.mc_version})`)) : null);
  const warn = h("p.small", { style: { color: "var(--warn)" } });
  const settings = toggleRow(tr(`Einstellungen übernehmen (${p.settings_files} Dateien)`, `Take over settings (${p.settings_files} files)`), tr("Optionen, Tastenbelegung und Mod-Konfigs aus dem Pack.", "Options, key binds and mod configs from the pack."), false);
  const clientMod = toggleRow("Space-Client-Mod", null, true);
  const cosmetica = toggleRow("Cosmetica", null, false);
  const count = h("span.muted.small");
  const list = h("div.check-list");

  const shown = () => p.entries.filter((e) => (kind === "all" || e.kind === kind) && (!q || e.name.toLowerCase().includes(q)));
  const drawList = () => {
    clear(list, ...shown().map((e) => {
      const box = h("input", { type: "checkbox", checked: picked.has(e.key), onchange: () => { box.checked ? picked.add(e.key) : picked.delete(e.key); drawCount(); } });
      return h("label.check-item", box, h("span.grow", e.name), h("span.muted.small", (KIND[e.kind] ? tr(...KIND[e.kind]) : e.kind) + (e.bundled ? tr(" · im Pack", " · bundled") : "")));
    }));
    drawCount();
  };
  const drawCount = () => { count.textContent = tr(`${picked.size} von ${p.entries.length} ausgewählt`, `${picked.size} of ${p.entries.length} selected`); };
  const onTarget = () => {
    const inst = store.instances.find((i) => i.id === dest.value);
    settings.row.style.display = inst && p.settings_files ? "" : "none";
    warn.textContent = inst && (inst.mc_version !== p.mc_version || (p.loader !== "vanilla" && inst.loader !== p.loader))
      ? tr(`Achtung: Das Pack ist für ${p.loader} ${p.mc_version}, die Instanz ist ${inst.loader} ${inst.mc_version}.`, `Heads up: the pack is for ${p.loader} ${p.mc_version}, the instance is ${inst.loader} ${inst.mc_version}.`) : "";
    clientMod.row.style.display = cosmetica.row.style.display = inst ? "none" : "";
  };
  dest.onchange = onTarget;

  const kinds = h("div.row", ["all", "mod", "resourcepack", "shader"].map((k) => h(`button.chip${k === kind ? ".on" : ""}`, {
    onclick: (e) => { kind = k; kinds.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c === e.currentTarget)); drawList(); },
  }, k === "all" ? tr("Alles", "All") : tr(...KIND[k]))));

  const go2 = h("button.btn.primary", {
    onclick: async () => {
      const everything = !p.selectable || picked.size === p.entries.length;
      if (!everything && !picked.size && dest.value && !settings.input.checked) { toast(tr("Nichts ausgewählt.", "Nothing selected."), "error"); return; }
      d.close();
      toast(tr("Modpack wird importiert …", "Importing the modpack …"));
      try {
        const r = await invoke("import_modpack", {
          archivePath: file, parentPath: "", installClientMod: clientMod.input.checked, installCosmetica: cosmetica.input.checked,
          targetInstance: dest.value || null, selected: everything ? null : [...picked], withSettings: settings.input.checked,
        });
        await reloadInstances();
        if (r.note) toast(tr(`${r.instance.name} importiert, aber: `, `${r.instance.name} imported, but: `) + r.note, "error", 9000);
        else toast(tr(`${r.instance.name} ist da`, `${r.instance.name} is ready`), "success");
        go("instance", r.instance.id);
        if (!dest.value) await install(r.instance);
      } catch (e) { fail(e); }
    },
  }, icon("download", 16), tr("Importieren", "Import"));

  const d = dialog(p.name || file.split(/[\\/]/).pop(), [
    h("div.row", h("span.chip.brand", p.format), h("span.chip", `${loaderName(p.loader)} ${p.mc_version || "?"}`), h("span.chip", tr(`${p.entries.length} Einträge`, `${p.entries.length} entries`))),
    field(tr("Wohin?", "Where to?"), dest),
    warn,
    p.selectable && p.entries.length ? [
      h("div.spread", kinds, h("div.row",
        h("button.btn.ghost.small", { onclick: () => { shown().forEach((e) => picked.add(e.key)); drawList(); } }, tr("Alle", "All")),
        h("button.btn.ghost.small", { onclick: () => { shown().forEach((e) => picked.delete(e.key)); drawList(); } }, tr("Keine", "None")))),
      h("input", { type: "search", placeholder: tr("Filtern", "Filter"), oninput: (e) => { q = e.target.value.toLowerCase(); drawList(); } }),
      list, count,
    ] : h("p.muted.small", tr("Dieses Pack wird als Ganzes importiert.", "This pack is imported as a whole.")),
    h("div", settings.row, clientMod.row, cosmetica.row),
  ], [h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")), go2], { wide: true });
  drawList();
  onTarget();
}
