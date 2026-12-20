// One instance: overview, content, server profiles, worlds and its settings.

import {
  invoke, clear, put, fmtDate, h, icon, tr, store, go, badge, loaderName, fmtAgo, fmtBytes, fail, toast, empty, field, toggleRow,
  segmented, reloadInstances, live, saveFile, confirmDialog, dialog, installed, select, menu,
} from "../core.js";
import { launch, kill, isRunning, install, updateClientMod, openConsole, crashHelper } from "../actions.js";
import { instanceMenu, deleteInstance, loaderVersionSelect, importModpack } from "./library.js";

const TABS = [
  ["overview", "Übersicht", "Overview"],
  ["content", "Inhalte", "Content"],
  ["servers", "Server-Profile", "Server profiles"],
  ["worlds", "Welten", "Worlds"],
  ["edit", "Bearbeiten", "Edit"],
];
let tab = "overview";
let lastId = null;

/** Opens an instance on one of its tabs, e.g. "edit" from the crash helper. */
export function openInstanceTab(id, which) {
  lastId = id;
  tab = which;
  go("instance", id);
}

export function renderInstance(view, id) {
  if (id !== lastId) { tab = "overview"; lastId = id; }
  const page = h("div.page");
  view.appendChild(page);
  const head = h("div");
  const tabs = h("div.tabs");
  const body = h("div");
  put(page, h("button.btn.ghost.small", { style: { marginBottom: "14px" }, onclick: () => go("library") }, icon("back", 14), tr("Bibliothek", "Library")), head, tabs, body);

  const drawTabs = () => clear(tabs, ...TABS.map(([k, de, en]) =>
    h(`button${k === tab ? ".on" : ""}`, { onclick: () => { tab = k; drawTabs(); drawBody(); } }, tr(de, en))));

  let lastBodyKey = "";
  const drawBody = () => {
    const inst = store.instances.find((i) => i.id === id);
    if (!inst) return;
    lastBodyKey = tab;
    clear(body, );
    ({ overview, content, servers, worlds, edit })[tab](body, inst);
  };

  const drawHead = () => {
    const inst = store.instances.find((i) => i.id === id);
    if (!inst) { clear(page, empty("box", tr("Instanz nicht gefunden", "Instance not found"), null, h("button.btn.primary", { onclick: () => go("library") }, tr("Zur Bibliothek", "To the library")))); return; }
    const running = isRunning(inst);
    const more = h("button.btn.soft", { onclick: () => instanceMenu(more, inst) }, icon("dots"));
    clear(head, h("div.detail-head",
      badge(inst, 72),
      h("div.grow",
        h("h1", inst.name),
        h("div.row", { style: { marginTop: "8px" } },
          h("span.chip", inst.mc_version), h("span.chip", loaderName(inst.loader) + (inst.loader_version ? " " + inst.loader_version : "")),
          h("span.chip", `${inst.ram_mb} MB`),
          running ? h("span.chip.ok", h("span.pulse"), tr("läuft", "running")) : null,
          !installed(inst) ? h("span.chip.warn", tr("nicht installiert", "not installed")) : null)),
      h("div.row",
        more,
        running
          ? h("button.btn.danger.big", { onclick: () => kill(inst) }, icon("stop", 18), tr("Beenden", "Stop"))
          : h("button.btn.grad.big", { onclick: () => launch(inst) }, icon(installed(inst) ? "play" : "download", 18), installed(inst) ? tr("Spielen", "Play") : tr("Installieren", "Install")))));
  };

  drawTabs();
  drawBody();
  live(view, () => { drawHead(); if (tab === "overview" && lastBodyKey === "overview") drawBody(); });
}

// ------------------------------------------------------------------ overview

function overview(body, inst) {
  const action = (ic, label, sub, run, cls = "") => h(`button.tile${cls}`, { onclick: run },
    h("span.empty-ic", { style: { width: "40px", height: "40px", borderRadius: "12px", margin: 0 } }, icon(ic, 18)),
    h("div.grow", h("div.tile-name", label), sub ? h("div.tile-sub", sub) : null));

  const modable = ["fabric", "quilt", "forge", "neoforge", "horizon"].includes(inst.loader) && inst.install_client_mod !== false;
  put(body, h("div.split",
    h("div.tiles", { style: { gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" } },
      action("folder", tr("Ordner öffnen", "Open folder"), tr("Mods, Welten, Screenshots", "Mods, worlds, screenshots"), () => invoke("open_instance_folder", { id: inst.id }).catch(fail)),
      action("terminal", tr("Konsole", "Console"), tr("Live-Log des Spiels", "The game's live log"), () => openConsole(inst)),
      action("sparkle", tr("Absturz-Hilfe", "Crash helper"), tr("Log analysieren", "Analyse the log"), () => crashHelper(inst)),
      modable ? action("download", tr("Space-Client-Mod", "Space Client mod"), tr("Auf neuesten Stand bringen", "Bring up to date"), () => updateClientMod(inst)) : null,
      inst.loader !== "horizon" ? action("edit", tr("Version ändern", "Change version"), tr(`Jetzt ${inst.mc_version}`, `Now ${inst.mc_version}`), () => changeVersionDialog(inst)) : null,
      action("share", tr("Exportieren", "Export"), tr("Als .spc oder .mrpack", "As .spc or .mrpack"), () => exportDialog(inst)),
      action("upload", tr("Modpack hinzufügen", "Add a modpack"), tr("Inhalte aus einem Pack", "Content from a pack"), () => importModpack(inst.id)),
      action("copy", tr("Duplizieren", "Duplicate"), null, async () => { try { await invoke("duplicate_instance", { id: inst.id }); await reloadInstances(); toast(tr("Kopie angelegt", "Copy created"), "success"); } catch (e) { fail(e); } }),
      action("refresh", tr("Neu installieren", "Reinstall"), tr("Spieldateien prüfen", "Check game files"), () => install(inst)),
      action("trash", tr("Löschen", "Delete"), null, async () => { if (await deleteInstance(inst)) go("library"); })),
    h("div.card",
      h("h3", { style: { marginBottom: "14px" } }, tr("Details", "Details")),
      h("div.kv",
        h("span", "Minecraft"), h("span", inst.mc_version),
        h("span", "Loader"), h("span", loaderName(inst.loader) + (inst.loader_version ? " " + inst.loader_version : "")),
        h("span", tr("Arbeitsspeicher", "Memory")), h("span", `${inst.ram_mb} MB`),
        h("span", "Space Client"), h("span", inst.install_client_mod !== false && inst.loader !== "vanilla" ? tr("an", "on") : tr("aus", "off")),
        h("span", "MineOS"), h("span", inst.install_mineos ? tr("an", "on") : tr("aus", "off")),
        h("span", tr("Zuletzt gespielt", "Last played")), h("span", fmtAgo(inst.last_played)),
        h("span", tr("Starts", "Launches")), h("span", String(inst.play_count || 0)),
        h("span", tr("Angelegt", "Created")), h("span", inst.created ? fmtDate(inst.created) : "—"),
        h("span", tr("Ordner", "Folder")), h("span.small", inst.path || "—")))));
}

// ------------------------------------------------------------------ content

const TYPES = [["mod", "Mods", "Mods"], ["resourcepack", "Ressourcenpakete", "Resource packs"], ["shader", "Shader", "Shaders"]];
let ctype = "mod";

function content(body, inst) {
  let items = [], updates = [], filter = "";
  const list = h("div.list");
  const status = h("span.muted.small");
  const updateAll = h("button.btn.primary.small", { hidden: true, onclick: () => run(updateAll, async () => {
    const n = await invoke("update_all_mods", { instanceId: inst.id });
    updates = [];
    updateAll.hidden = true;
    toast(tr(`${n} aktualisiert`, `${n} updated`), "success");
  }) }, icon("download", 14), tr("Alle aktualisieren", "Update all"));

  const run = async (btn, task) => {
    btn.disabled = true;
    try { await task(); await load(); } catch (e) { fail(e); } finally { btn.disabled = false; }
  };

  const load = async () => {
    try { items = await invoke("list_installed_mods", { instanceId: inst.id, projectType: ctype }); }
    catch (e) { items = []; fail(e); }
    draw();
  };

  const draw = () => {
    const q = filter.trim().toLowerCase();
    const shown = items.filter((m) => !q || `${m.title} ${m.filename}`.toLowerCase().includes(q));
    status.textContent = tr(`${items.length} installiert`, `${items.length} installed`);
    if (!items.length) {
      clear(list, empty(ctype === "mod" ? "box" : ctype === "shader" ? "sparkle" : "grid",
        tr("Noch nichts installiert", "Nothing installed yet"),
        inst.loader === "vanilla" && ctype === "mod" ? tr("Vanilla-Instanzen haben keine Mods. Ressourcenpakete gehen trotzdem.", "Vanilla instances have no mods. Resource packs still work.") : null,
        inst.loader === "vanilla" && ctype === "mod" ? null : h("button.btn.primary", { onclick: () => go("discover", { instance: inst.id, type: ctype }) }, icon("compass", 16), tr("Entdecken", "Discover"))));
      return;
    }
    clear(list, ...shown.map((m) => {
      const up = updates.find((u) => u.project_id && u.project_id === m.project_id);
      const sw = h("span.switch", h("input", { type: "checkbox", checked: m.enabled, title: tr("Aktiv", "Enabled"),
        onchange: async (e) => {
          try { await invoke("set_mod_enabled", { instanceId: inst.id, filename: m.filename, projectType: ctype, enabled: e.target.checked }); m.enabled = e.target.checked; draw(); }
          catch (err) { fail(err); e.target.checked = !e.target.checked; }
        } }), h("span.knob"));
      return h("div.list-item", { style: { opacity: m.enabled ? 1 : 0.55 } },
        m.icon_url ? h("img.thumb", { src: m.icon_url, alt: "", loading: "lazy" }) : h("div.thumb", { style: { display: "grid", placeItems: "center", color: "var(--faint)" } }, icon("box", 18)),
        h("div.grow", h("div.title", m.title || m.filename), h("div.sub", [m.version_number, m.filename].filter(Boolean).join(" · "))),
        up ? h("button.btn.primary.small", { onclick: (e) => run(e.currentTarget, async () => {
          await invoke("update_mod", { instanceId: inst.id, projectId: up.project_id });
          updates = updates.filter((u) => u !== up);
          if (!updates.length) updateAll.hidden = true;
        }) }, icon("download", 14), up.new_version) : null,
        sw,
        h("button.icon-btn", { title: tr("Entfernen", "Remove"), onclick: async () => {
          if (!(await confirmDialog(tr("Entfernen?", "Remove?"), m.title || m.filename, tr("Entfernen", "Remove"), true))) return;
          try { await invoke("remove_mod", { instanceId: inst.id, filename: m.filename, projectType: ctype }); await load(); } catch (e) { fail(e); }
        } }, icon("trash", 16)));
    }));
  };

  const types = segmented(TYPES.map(([value, de, en]) => ({ value, label: tr(de, en) })), ctype, (v) => { ctype = v; updates = []; updateAll.hidden = true; load(); });
  const tools = h("div.row",
    h("button.btn.soft.small", { onclick: () => go("discover", { instance: inst.id, type: ctype }) }, icon("plus", 14), tr("Hinzufügen", "Add")),
    h("button.btn.soft.small", { onclick: (e) => run(e.currentTarget, async () => {
      updates = await invoke("check_mod_updates", { instanceId: inst.id });
      updateAll.hidden = !updates.length;
      toast(updates.length ? tr(`${updates.length} Updates gefunden`, `${updates.length} updates found`) : tr("Alles aktuell", "Everything is up to date"), "success");
    }) }, icon("refresh", 14), tr("Updates suchen", "Check updates")),
    updateAll,
    h("button.btn.ghost.small", { onclick: (e) => {
      menu2(e.currentTarget, inst, run);
    } }, icon("dots", 14), tr("Werkzeuge", "Tools")));

  put(body, 
    h("div.spread", { style: { marginBottom: "14px" } }, types, tools),
    h("div.card",
      h("div.spread", { style: { marginBottom: "8px" } },
        h("input", { type: "search", placeholder: tr("Installierte filtern", "Filter installed"), style: { maxWidth: "320px" }, oninput: (e) => { filter = e.target.value; draw(); } }),
        status),
      list));
  load();
}

function menu2(anchor, inst, run) {
  menu(anchor, [
    { label: tr("Fehlende Abhängigkeiten installieren", "Install missing dependencies"), icon: "download", run: () => run(anchor, async () => {
      const added = (await invoke("install_missing_dependencies", { instanceId: inst.id })) || [];
      toast(added.length ? tr(`${added.length} Abhängigkeiten installiert`, `${added.length} dependencies installed`) : tr("Nichts fehlt", "Nothing missing"), "success");
    }) },
    { label: tr("Mod-Versionen reparieren", "Repair mod versions"), icon: "shield", run: () => run(anchor, async () => {
      const r = await invoke("repair_instance_mods", { instanceId: inst.id });
      toast(!r.replaced.length && !r.incompatible.length
        ? tr(`${r.checked} geprüft, alles passt`, `${r.checked} checked, all fine`)
        : tr(`${r.checked} geprüft, ${r.replaced.length} ersetzt, ${r.incompatible.length} ohne passende Version`, `${r.checked} checked, ${r.replaced.length} replaced, ${r.incompatible.length} without a fitting version`), "success", 7000);
    }) },
    { label: tr("Alle Mods aktivieren", "Enable all mods"), icon: "check", run: () => run(anchor, async () => {
      const n = await invoke("enable_all_mods", { instanceId: inst.id });
      toast(tr(`${n} wieder aktiviert`, `${n} enabled again`), "success");
    }) },
  ]);
}

// ------------------------------------------------------------------ server profiles

const CLIENT_JAR = "spaceclient.jar";

async function servers(body, inst) {
  put(body, h("p.muted", tr("Lädt …", "Loading …")));
  let list, data, files;
  try {
    [list, data, files] = await Promise.all([
      invoke("list_game_servers", { instanceId: inst.id }),
      invoke("get_server_profiles", { instanceId: inst.id }),
      invoke("list_instance_mod_files", { instanceId: inst.id }),
    ]);
  } catch (e) { clear(body, h("p", String(e))); return; }
  const known = list.servers || [];
  data = data || { profiles: [], active: "" };
  files = files || [];
  let address = data.active || known[0]?.address || "";

  const profileFor = (addr) => {
    let p = data.profiles.find((x) => x.address === addr);
    if (!p && addr) {
      const k = known.find((s) => s.address === addr);
      p = { address: addr, name: k ? k.name : addr, disabled: [], auto_join: false };
    }
    return p;
  };
  const stage = (p) => { if (!data.profiles.includes(p)) data.profiles.push(p); };
  const save = () => invoke("save_server_profiles", { instanceId: inst.id, file: data });

  const left = h("div.card", { style: { padding: "10px" } });
  const right = h("div.card");

  const drawLeft = () => {
    const addrs = [...known.map((s) => s.address), ...data.profiles.map((p) => p.address).filter((a) => !known.some((s) => s.address === a))];
    clear(left, 
      h("div.section-title", { style: { margin: "6px 8px 8px" } }, tr("Server", "Servers")),
      addrs.length ? h("div.settings-nav", addrs.map((a) => {
        const k = known.find((s) => s.address === a);
        const p = data.profiles.find((x) => x.address === a);
        return h(`button${a === address ? ".on" : ""}`, { style: { height: "auto", padding: "10px 14px" }, onclick: () => { address = a; drawLeft(); drawRight(); } },
          h("div", { style: { fontWeight: 650 } }, k?.name || p?.name || a),
          h("div.small.muted", (k ? a : tr("nicht mehr in der Liste", "no longer listed")) + (data.active === a ? tr(" · aktiv", " · active") : "")));
      })) : h("p.muted.small", { style: { padding: "8px" } }, list.note || tr("Füg im Spiel Server hinzu, dann erscheinen sie hier.", "Add servers in game and they show up here.")));
  };

  const drawRight = () => {
    const p = profileFor(address);
    if (!p) { clear(right, empty("globe", tr("Wähle einen Server", "Pick a server"), tr("Lege fest, welche Mods für welchen Server geladen werden.", "Choose which mods load for which server."))); return; }
    const active = toggleRow(tr("Beim nächsten Start anwenden", "Apply on next launch"), tr("Nur ein Profil kann aktiv sein.", "Only one profile can be active."), data.active === p.address, (on) => { stage(p); data.active = on ? p.address : ""; });
    const join = toggleRow(tr("Automatisch verbinden", "Join automatically"), tr("Nach dem Start direkt auf diesen Server.", "Connect to this server right after launch."), !!p.auto_join, (on) => { stage(p); p.auto_join = on; });
    const mods = h("div.list");
    const drawMods = () => clear(mods, ...(files.length ? files.map(([name, enabledNow]) => {
      const locked = name.toLowerCase() === CLIENT_JAR;
      const willLoad = locked || !p.disabled.includes(name);
      const sw = h("span.switch", h("input", { type: "checkbox", checked: willLoad, disabled: locked, onchange: (e) => {
        stage(p);
        p.disabled = e.target.checked ? p.disabled.filter((x) => x !== name) : [...p.disabled, name];
        drawMods();
      } }), h("span.knob"));
      const meta = [willLoad ? tr("wird geladen", "loads") : tr("wird geparkt", "parked")];
      if (locked) meta.push(tr("immer an", "always on"));
      else if (enabledNow !== willLoad) meta.push(enabledNow ? tr("gerade an", "on right now") : tr("gerade aus", "off right now"));
      return h("div.list-item", h("div.grow", h("div.title", name.replace(/\.jar$/i, "")), h("div.sub", meta.join(" · "))), sw);
    }) : [h("p.muted.small", tr("Diese Instanz hat keine Mods.", "This instance has no mods."))]));
    drawMods();
    clear(right, 
      h("div.spread", h("h3", p.name || p.address), h("div.row",
        h("button.btn.ghost.small", { onclick: () => { stage(p); p.disabled = []; drawMods(); } }, tr("Alle an", "All on")),
        h("button.btn.ghost.small", { onclick: () => { stage(p); p.disabled = files.map(([n]) => n).filter((n) => n.toLowerCase() !== CLIENT_JAR); drawMods(); } }, tr("Alle aus", "All off")))),
      h("div", active.row, join.row),
      h("div.section-title", tr("Mods für diesen Server", "Mods for this server")),
      mods,
      h("div.row", { style: { marginTop: "16px", justifyContent: "flex-end" } },
        h("button.btn.ghost", { onclick: async () => {
          try { const n = await invoke("enable_all_mods", { instanceId: inst.id }); data.active = ""; await save(); toast(tr(`Alles zurückgesetzt, ${n} Mods wieder an`, `Reset, ${n} mods back on`), "success"); servers(clear(body, ) || body, inst); } catch (e) { fail(e); }
        } }, tr("Alles zurücksetzen", "Reset everything")),
        h("button.btn.soft", { onclick: async () => { try { await save(); toast(tr("Gespeichert", "Saved"), "success"); } catch (e) { fail(e); } } }, tr("Speichern", "Save")),
        h("button.btn.primary", { onclick: async () => {
          try {
            stage(p); await save();
            const r = await invoke("apply_server_profile", { instanceId: inst.id, address: p.address });
            if (r.failed?.length) toast(r.failed.join("; "), "error", 8000);
            else toast(r.enabled.length + r.disabled.length ? tr(`Angewendet: ${r.enabled.length} an, ${r.disabled.length} aus`, `Applied: ${r.enabled.length} on, ${r.disabled.length} off`) : tr("Schon so eingestellt", "Already set up like that"), "success");
            files = await invoke("list_instance_mod_files", { instanceId: inst.id });
            drawMods();
          } catch (e) { fail(e); }
        } }, tr("Jetzt anwenden", "Apply now"))));
  };

  clear(body, h("div", { style: { display: "grid", gridTemplateColumns: "280px 1fr", gap: "18px", alignItems: "start" } }, left, right));
  drawLeft();
  drawRight();
}

// ------------------------------------------------------------------ worlds

async function worlds(body, inst) {
  const holder = h("div.card");
  const head = h("div.spread", { style: { marginBottom: "14px" } });
  put(body, head, holder);
  const load = async () => {
    let names = [], backups = [];
    try {
      [names, backups] = await Promise.all([invoke("list_worlds", { instanceId: inst.id }), invoke("list_backups", { instanceId: inst.id })]);
    } catch (e) { clear(holder, h("p", String(e))); return; }
    const backupAll = h("button.btn.primary.small", { disabled: !names.length, onclick: async () => {
      backupAll.disabled = true;
      try {
        const r = await invoke("backup_world", { instanceId: inst.id, world: null });
        toast(r.note || tr(`${r.made.length} Sicherungen erstellt`, `${r.made.length} backups made`), r.skipped?.length ? "error" : "success");
        load();
      } catch (e) { fail(e); backupAll.disabled = false; }
    } }, icon("shield", 14), tr("Alle Welten sichern", "Back up all worlds"));
    clear(head, h("div", h("h3", tr(`${names.length} Welten`, `${names.length} worlds`)), h("p.muted.small", tr("Sicherungen liegen neben der Instanz und lassen sich jederzeit zurückholen.", "Backups sit next to the instance and can be restored any time."))), backupAll);
    clear(holder, 
      names.length ? h("div.row", { style: { marginBottom: "10px" } }, names.map((n) => h("button.chip", { title: tr("Diese Welt sichern", "Back up this world"), onclick: async () => {
        try { const r = await invoke("backup_world", { instanceId: inst.id, world: n }); toast(r.note || tr(`${n} gesichert`, `${n} backed up`), "success"); load(); } catch (e) { fail(e); }
      } }, icon("world", 12), n))) : null,
      backups.length ? h("div.list", backups.map((b) => h("div.list-item",
        h("div.thumb", { style: { display: "grid", placeItems: "center", color: "var(--brand)", background: "var(--brand-soft)", border: 0 } }, icon("shield", 18)),
        h("div.grow", h("div.title", b.world), h("div.sub", `${fmtAgo(b.made)} · ${fmtBytes(b.size)} · ${b.file}`)),
        h("button.btn.soft.small", { onclick: async () => {
          if (!(await confirmDialog(tr("Wiederherstellen?", "Restore?"), tr(`${b.world} wird auf diesen Stand zurückgesetzt. Der jetzige Stand wird vorher gesichert.`, `${b.world} goes back to this state. The current state is backed up first.`), tr("Wiederherstellen", "Restore")))) return;
          try { const w = await invoke("restore_backup", { instanceId: inst.id, file: b.file }); toast(tr(`${w} wiederhergestellt`, `${w} restored`), "success"); load(); } catch (e) { fail(e); }
        } }, tr("Wiederherstellen", "Restore")),
        h("button.icon-btn", { title: tr("Löschen", "Delete"), onclick: async () => {
          if (!(await confirmDialog(tr("Sicherung löschen?", "Delete backup?"), b.file, tr("Löschen", "Delete"), true))) return;
          try { await invoke("delete_backup", { instanceId: inst.id, file: b.file }); load(); } catch (e) { fail(e); }
        } }, icon("trash", 16))))) : empty("shield", tr("Noch keine Sicherungen", "No backups yet"), tr("Sichere deine Welten, bevor du etwas Großes änderst.", "Back up your worlds before changing anything big.")));
  };
  load();
}

// ------------------------------------------------------------------ edit

function edit(body, inst) {
  const name = h("input", { type: "text", value: inst.name });
  const ram = h("input", { type: "range", min: 1024, max: 16384, step: 512, value: inst.ram_mb });
  const ramLabel = h("span.chip.brand", inst.ram_mb + " MB");
  ram.oninput = () => { ramLabel.textContent = ram.value + " MB"; };
  const lv = h("select.input");
  loaderVersionSelect(lv, inst.loader, inst.mc_version, inst.loader_version);
  const modable = inst.loader !== "vanilla";
  const clientMod = toggleRow("Space-Client-Mod", tr("HUD, Module und Kosmetik im Spiel.", "HUD, modules and cosmetics in game."), inst.install_client_mod !== false);
  const mineosOk = ["fabric", "quilt"].includes(inst.loader) && inst.mc_version.startsWith("26.3");
  const mineos = toggleRow("MineOS", tr("Das Handy-Betriebssystem im Spiel. Wird beim Speichern heruntergeladen.", "The in-game phone OS. Downloaded when you save."), !!inst.install_mineos);

  const saveBtn = h("button.btn.primary", { onclick: async () => {
    saveBtn.disabled = true;
    try {
      const r = await invoke("update_instance", {
        id: inst.id, name: name.value.trim() || inst.name, ramMb: parseInt(ram.value, 10), loaderVersion: lv.value,
        installClientMod: modable ? clientMod.input.checked : false, installMineos: mineosOk ? mineos.input.checked : false,
      });
      await reloadInstances();
      toast(tr("Gespeichert", "Saved"), "success");
      if (r.needs_reinstall) await install(r.instance);
    } catch (e) { fail(e); } finally { saveBtn.disabled = false; }
  } }, icon("check", 16), tr("Speichern", "Save"));

  put(body, h("div.card", { style: { maxWidth: "640px" } }, h("div.stack",
    field(tr("Name", "Name"), name),
    field(h("span.spread", tr("Arbeitsspeicher", "Memory"), ramLabel), ram),
    modable && inst.loader !== "horizon" ? field(tr("Loader-Version", "Loader version"), lv, tr("Leer lassen für die neueste stabile.", "Leave empty for the latest stable.")) : null,
    h("div", modable ? clientMod.row : null, mineosOk ? mineos.row : null),
    h("div.row", { style: { justifyContent: "flex-end" } }, saveBtn))));
}

// ------------------------------------------------------------------ dialogs used from several places

export function changeVersionDialog(inst) {
  const v = store.versions || { versions: [] };
  const sel = select(v.versions.filter((x) => x.type === "release").map((x) => ({ value: x.id, label: x.id })), v.latest_release);
  const btn = h("button.btn.primary", { onclick: async () => {
    if (sel.value === inst.mc_version) { toast(tr("Das ist schon die Version.", "That is already the version."), "error"); return; }
    btn.disabled = true;
    try {
      const r = await invoke("change_instance_version", { id: inst.id, mcVersion: sel.value });
      d.close();
      await reloadInstances();
      toast(tr(`Jetzt ${sel.value}. ${r.backed_up} Welten gesichert, ${r.mods.updated.length} Mods aktualisiert, ${r.mods.parked.length} geparkt.`,
        `Now ${sel.value}. ${r.backed_up} worlds backed up, ${r.mods.updated.length} mods updated, ${r.mods.parked.length} parked.`), "success", 8000);
    } catch (e) { fail(e); btn.disabled = false; }
  } }, tr("Version ändern", "Change version"));
  const d = dialog(tr("Version ändern", "Change version"), [
    h("p.muted", tr(`${inst.name} läuft gerade auf ${inst.mc_version}. Welten werden vorher gesichert, Mods auf passende Versionen gebracht, und was nicht passt, wird geparkt.`,
      `${inst.name} is on ${inst.mc_version}. Worlds are backed up first, mods move to fitting versions, and whatever does not fit gets parked.`)),
    field(tr("Neue Version", "New version"), sel),
  ], [h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")), btn]);
}

export async function exportDialog(inst) {
  const children = new Map();
  const decisions = new Map();
  const open = new Set();
  let defaults = new Map();
  let format = "spc";

  const loadDir = async (path) => {
    if (children.has(path)) return;
    const nodes = await invoke("export_list", { id: inst.id, path });
    children.set(path, nodes);
    if (path === "") defaults = new Map(nodes.map((n) => [n.name, n.default_on]));
  };
  const decided = (path) => {
    for (let p = path; ; ) {
      if (decisions.has(p)) return decisions.get(p);
      const cut = p.lastIndexOf("/");
      if (cut < 0) break;
      p = p.slice(0, cut);
    }
    return defaults.get(path.split("/")[0]) === true;
  };
  const mixed = (path) => { const own = decided(path); for (const [k, v] of decisions) if (k.startsWith(path + "/") && v !== own) return true; return false; };
  const set = (path, on) => { for (const k of [...decisions.keys()]) if (k.startsWith(path + "/")) decisions.delete(k); decisions.set(path, on); };
  const picks = (parent = "") => {
    const out = { picks: [], size: 0 };
    for (const n of children.get(parent) || []) {
      if (n.is_dir && mixed(n.path) && children.has(n.path)) { const r = picks(n.path); out.picks.push(...r.picks); out.size += r.size; }
      else if (decided(n.path)) { out.picks.push(n.path); out.size += n.size; }
    }
    return out;
  };

  const tree = h("div.check-list");
  const summary = h("span.muted.small");
  const draw = () => {
    const rows = [];
    const add = (parent, depth) => {
      for (const n of children.get(parent) || []) {
        const box = h("input", { type: "checkbox", checked: decided(n.path), onchange: () => { set(n.path, box.checked); draw(); } });
        box.indeterminate = n.is_dir && mixed(n.path);
        const twisty = h("button.icon-btn", { style: { width: "24px", height: "24px", visibility: n.is_dir ? "visible" : "hidden", transform: open.has(n.path) ? "rotate(-90deg)" : "rotate(180deg)" },
          onclick: async (e) => { e.preventDefault(); if (open.has(n.path)) open.delete(n.path); else { await loadDir(n.path); open.add(n.path); } draw(); } }, icon("back", 14));
        rows.push(h("label.check-item", { style: { paddingLeft: 8 + depth * 20 + "px" } }, twisty, box, h("span.grow", n.name), h("span.muted.small", fmtBytes(n.size))));
        if (n.is_dir && open.has(n.path)) add(n.path, depth + 1);
      }
    };
    add("", 0);
    const keep = tree.scrollTop;
    clear(tree, ...rows);
    tree.scrollTop = keep;
    const p = picks();
    summary.textContent = tr(`${p.picks.length} Einträge · ${fmtBytes(p.size)}`, `${p.picks.length} entries · ${fmtBytes(p.size)}`);
  };

  const btn = h("button.btn.primary", { onclick: async () => {
    const p = picks();
    if (!p.picks.length) { toast(tr("Nichts ausgewählt.", "Nothing selected."), "error"); return; }
    const safe = inst.name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "instance";
    const dest = await saveFile({ title: tr("Speichern unter", "Save as"), defaultPath: `${safe}.${format}`, filters: [{ name: format === "spc" ? "Space Client" : "Modrinth", extensions: [format] }] });
    if (!dest) return;
    btn.disabled = true;
    try {
      const r = await invoke("export_instance", { id: inst.id, paths: p.picks, format, dest });
      d.close();
      toast(tr(`Exportiert: ${r.files} Dateien (${r.linked} verlinkt) → ${r.path}`, `Exported: ${r.files} files (${r.linked} linked) → ${r.path}`), "success", 8000);
    } catch (e) { fail(e); btn.disabled = false; }
  } }, icon("share", 16), tr("Exportieren", "Export"));

  const d = dialog(tr(`${inst.name} exportieren`, `Export ${inst.name}`), [
    field(tr("Format", "Format"), segmented([{ value: "spc", label: "Space Client (.spc)" }, { value: "mrpack", label: "Modrinth (.mrpack)" }], format, (v) => { format = v; })),
    h("div.spread", h("strong", tr("Was soll mit?", "What goes in?")), h("div.row",
      h("button.btn.ghost.small", { onclick: () => { decisions.clear(); for (const n of children.get("") || []) decisions.set(n.path, true); draw(); } }, tr("Alles", "All")),
      h("button.btn.ghost.small", { onclick: () => { decisions.clear(); for (const n of children.get("") || []) decisions.set(n.path, false); draw(); } }, tr("Nichts", "None")),
      h("button.btn.ghost.small", { onclick: () => { decisions.clear(); draw(); } }, tr("Standard", "Default")))),
    tree, summary,
  ], [h("button.btn.ghost", { onclick: () => d.close() }, tr("Abbrechen", "Cancel")), btn], { wide: true });
  try { await loadDir(""); draw(); } catch (e) { fail(e); }
}
