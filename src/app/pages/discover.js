// "Entdecken": Modrinth and CurseForge search, plus the curated bundles.

import {
  invoke, clear, put, h, icon, tr, store, sorted, loaderName, fmtNum, fail, toast, empty, segmented, dialog, field, select,
  reloadInstances,
} from "../core.js";
import { install } from "../actions.js";
import { selectedInstance } from "./home.js";

const CATEGORIES = {
  mod: ["adventure", "decoration", "economy", "equipment", "food", "game-mechanics", "library", "magic", "management", "minigame", "mobs", "optimization", "social", "storage", "technology", "transportation", "utility", "worldgen"],
  resourcepack: ["16x", "32x", "64x", "128x", "audio", "blocks", "combat", "decoration", "entities", "fonts", "gui", "items", "models", "realistic", "simplistic", "themed", "tweaks", "vanilla-like"],
  shader: ["atmosphere", "bloom", "cartoon", "colored-lighting", "fantasy", "foliage", "path-tracing", "pbr", "realistic", "reflections", "semi-realistic", "shadows", "vanilla-like", "potato", "low", "medium", "high"],
};
const TYPES = [["mod", "Mods", "Mods"], ["resourcepack", "Ressourcenpakete", "Resource packs"], ["shader", "Shader", "Shaders"]];

const BUNDLES = [
  { id: "strengthsmp", title: "Strength SMP Mod Pack", text: () => tr("Performance-Mods für den Strength SMP: mehr FPS, sonst ändert sich nichts am Spiel.", "Performance mods for the Strength SMP: more FPS, nothing else about the game changes."), credits: () => tr("die Entwickler der Mods, geladen von Modrinth", "the mods' authors, downloaded from Modrinth"),
    fresh: { name: "Strength SMP", mc: "26.3", loader: "fabric" } },
  { id: "umbaria", title: "Custom PvP Ressourcenpack", text: () => tr("Ein Ressourcenpaket für PvP.", "A resource pack for PvP."), credits: "real_Umbaria",
    warning: () => tr("Muss im Spiel unter Optionen → Ressourcenpakete aktiviert werden.", "Has to be turned on in game under Options → Resource packs.") },
  { id: "finanzinstitut", title: "Finanzinstitut's best creations", text: () => tr("Alle Mods von Finanzinstitut auf einmal.", "Every mod made by Finanzinstitut at once."), credits: "Finanzinstitut" },
  { id: "doktorsam", title: "DoktorSam's PvP textures", text: () => tr("Alle Ressourcenpakete von DoktorSam.", "All of DoktorSam's resource packs."), credits: "DoktorSam", blocked: "Currently not available" },
];

const creditsOf = (b) => (typeof b.credits === "function" ? b.credits() : b.credits);
const packButton = (b) => h(`button.pack.${b.id}${b.blocked ? ".off" : ""}`, { onclick: () => bundleDialog(b) },
  h("strong", b.title), h("small", b.text()), h("small", { style: { marginTop: "auto" } }, "Credits: " + creditsOf(b)));

const state = { source: "modrinth", type: "mod", query: "", cats: [], instance: null };

export function renderDiscover(view, param) {
  if (param?.instance) state.instance = param.instance;
  if (param?.type) state.type = param.type;
  if (!store.instances.some((i) => i.id === state.instance)) state.instance = selectedInstance()?.id || null;

  const page = h("div.page");
  view.appendChild(page);

  if (!store.instances.length) {
    put(page, h("div.page-head", h("div", h("h1", tr("Entdecken", "Discover")))),
      h("div.card", empty("compass", tr("Erst eine Instanz anlegen", "Create an instance first"), tr("Mods, Shader und Pakete landen immer in einer Instanz.", "Mods, shaders and packs always go into an instance."))),
      // The one that brings its own instance works without any
      h("div.section-title", tr("Pakete", "Bundles")),
      h("div.packs", BUNDLES.filter((b) => b.fresh).map(packButton)));
    return;
  }

  const target = h("select.input", { style: { width: "260px" }, onchange: () => { state.instance = target.value; search(); } },
    sorted(store.instances).map((i) => h("option", { value: i.id, selected: i.id === state.instance }, `${i.name} · ${i.mc_version} ${loaderName(i.loader)}`)));

  const results = h("div.results");
  const more = h("button.btn.soft", { hidden: true, onclick: () => search(true) }, tr("Mehr laden", "Load more"));
  const note = h("div");
  const input = h("input", { type: "search", placeholder: tr("Suche nach Mods, Shadern, Paketen …", "Search mods, shaders, packs …"), value: state.query });
  let timer = 0;
  input.oninput = () => { state.query = input.value; clearTimeout(timer); timer = setTimeout(() => search(), 350); };

  const cats = h("div.row", { style: { margin: "12px 0 18px" } });
  const drawCats = () => {
    cats.style.display = state.source === "modrinth" ? "" : "none";
    clear(cats, ...CATEGORIES[state.type].map((c) => h(`button.chip${state.cats.includes(c) ? ".on" : ""}`, {
      onclick: () => { state.cats = state.cats.includes(c) ? state.cats.filter((x) => x !== c) : [...state.cats, c]; drawCats(); search(); },
    }, c)));
  };

  const sourceBox = h("span");
  invoke("curseforge_ready").then((ok) => {
    if (!ok) { state.source = "modrinth"; return; }
    clear(sourceBox, segmented([{ value: "modrinth", label: "Modrinth" }, { value: "curseforge", label: "CurseForge" }], state.source, (v) => { state.source = v; drawCats(); search(); }));
  }).catch(() => {});

  put(page, 
    h("div.page-head",
      h("div", h("h1", tr("Entdecken", "Discover")), h("p", tr("Mods, Ressourcenpakete und Shader – direkt in deine Instanz.", "Mods, resource packs and shaders – straight into your instance."))),
      h("div.field", h("span.field-label", tr("Installieren in", "Install into")), target)),
    h("div.section-title", { style: { marginTop: 0 } }, tr("Pakete", "Bundles")),
    h("div.packs", BUNDLES.map(packButton)),
    h("div.section-title", tr("Suche", "Search")),
    h("div.spread", { style: { marginBottom: "12px" } },
      segmented(TYPES.map(([value, de, en]) => ({ value, label: tr(de, en) })), state.type, (v) => { state.type = v; state.cats = []; drawCats(); search(); }),
      sourceBox),
    h("div.search", icon("search", 18), input),
    cats,
    note,
    results,
    h("div.row", { style: { justifyContent: "center", marginTop: "18px" } }, more));
  drawCats();

  let offset = 0, installedIds = new Set(), token = 0;
  async function search(append = false) {
    const inst = store.instances.find((i) => i.id === state.instance);
    if (!inst) return;
    const my = ++token;
    if (!append) {
      offset = 0;
      clear(results, h("p.muted", tr("Sucht …", "Searching …")));
      try { installedIds = new Set((await invoke("list_installed_mods", { instanceId: inst.id, projectType: state.type })).map((m) => m.project_id).filter(Boolean)); } catch { installedIds = new Set(); }
    }
    clear(note, inst.loader === "vanilla" && state.type === "mod"
      ? h("div.banner.warn", icon("box", 16), tr("Vanilla-Instanzen können keine Mods laden. Wähl eine mit Fabric, Quilt, Forge oder NeoForge.", "Vanilla instances cannot load mods. Pick one with Fabric, Quilt, Forge or NeoForge.")) : "");
    let hits = [];
    try {
      hits = state.source === "curseforge"
        ? await invoke("search_curseforge", { query: state.query.trim(), mcVersion: inst.mc_version, loader: inst.loader, projectType: state.type, offset })
        : await invoke("search_mods", { query: state.query.trim(), instanceId: inst.id, projectType: state.type, categories: state.cats, offset });
    } catch (e) { if (my === token) clear(results, h("p", String(e))); return; }
    if (my !== token) return;
    hits = hits || [];
    if (!append) clear(results, );
    offset += hits.length;
    more.hidden = hits.length < 20;
    if (!append && !hits.length) { clear(results, empty("search", tr("Nichts gefunden", "Nothing found"), tr("Versuch einen anderen Suchbegriff.", "Try a different search."))); return; }
    put(results, ...hits.map((hit) => resultCard(hit, inst)));
  }

  function resultCard(hit, inst) {
    const have = installedIds.has(hit.project_id);
    const add = h(`button.btn.${have ? "soft" : "primary"}.small`, { disabled: have, onclick: async () => {
      add.disabled = true;
      add.classList.add("busy");
      try {
        if (state.source === "curseforge") {
          const files = await invoke("list_curseforge_files", { projectId: hit.project_id, mcVersion: inst.mc_version, loader: inst.loader });
          if (!files.length) throw tr("Keine passende Datei für diese Instanz.", "No file that fits this instance.");
          await invoke("install_curseforge_file", { instanceId: inst.id, projectId: hit.project_id, fileId: files[0].id, projectType: state.type, title: hit.title, iconUrl: hit.icon_url || "" });
          toast(tr(`${hit.title} installiert`, `${hit.title} installed`), "success");
        } else {
          const added = await invoke("install_mod", { instanceId: inst.id, projectId: hit.project_id, projectType: state.type });
          toast(added?.length > 1 ? tr(`${hit.title} + ${added.length - 1} Abhängigkeiten installiert`, `${hit.title} + ${added.length - 1} dependencies installed`) : tr(`${hit.title} installiert`, `${hit.title} installed`), "success");
        }
        installedIds.add(hit.project_id);
        add.className = "btn soft small";
        add.textContent = tr("Installiert", "Installed");
      } catch (e) { fail(e); add.disabled = false; }
      finally { add.classList.remove("busy"); }
    } }, have ? tr("Installiert", "Installed") : tr("Hinzufügen", "Add"));
    return h("div.result",
      hit.icon_url ? h("img.thumb", { src: hit.icon_url, alt: "", loading: "lazy" }) : h("div.thumb"),
      h("div.grow",
        h("div.result-title", hit.title),
        h("div.small.muted", [hit.author, fmtNum(hit.downloads) + " Downloads"].filter(Boolean).join(" · ")),
        h("div.result-desc", hit.description || ""),
        h("div.row", add, h("button.btn.ghost.small", { onclick: () => versionsDialog(hit, inst) }, tr("Versionen", "Versions")))));
  }

  function versionsDialog(hit, inst) {
    const list = h("div.list", h("p.muted", tr("Lädt …", "Loading …")));
    const d = dialog(hit.title, list, [], { wide: true });
    const src = state.source, type = state.type;
    (src === "curseforge"
      ? invoke("list_curseforge_files", { projectId: hit.project_id, mcVersion: inst.mc_version, loader: inst.loader })
      : invoke("list_project_versions", { projectId: hit.project_id, instanceId: inst.id, projectType: type })
    ).then((versions) => {
      if (!versions.length) { clear(list, empty("box", tr("Keine passende Version", "No fitting version"), tr(`Nichts für ${inst.mc_version} ${loaderName(inst.loader)}.`, `Nothing for ${inst.mc_version} ${loaderName(inst.loader)}.`))); return; }
      clear(list, ...versions.map((v) => h("div.list-item",
        h("div.grow",
          h("div.title", v.version_number || v.name, " ", h(`span.chip${v.version_type === "release" ? ".ok" : ".warn"}`, v.version_type)),
          h("div.sub", [(v.loaders || []).join(", "), (v.game_versions || []).slice(0, 6).join(", "), fmtNum(v.downloads) + " Downloads"].filter(Boolean).join(" · "))),
        h("button.btn.primary.small", { onclick: async (e) => {
          const b = e.currentTarget; b.disabled = true;
          try {
            if (src === "curseforge") await invoke("install_curseforge_file", { instanceId: inst.id, projectId: hit.project_id, fileId: v.id, projectType: type, title: hit.title, iconUrl: hit.icon_url || "" });
            else await invoke("install_project_version", { instanceId: inst.id, projectId: hit.project_id, versionId: v.id, projectType: type });
            toast(tr(`${hit.title} ${v.version_number} installiert`, `${hit.title} ${v.version_number} installed`), "success");
            d.close();
          } catch (err) { fail(err); b.disabled = false; }
        } }, icon("download", 14), tr("Installieren", "Install")))));
    }).catch((e) => clear(list, h("p", String(e))));
  }

  search();
}

const NEW = "+new";

function bundleDialog(b) {
  const options = sorted(store.instances).map((i) => ({ value: i.id, label: `${i.name} · ${i.mc_version} ${loaderName(i.loader)}` }));
  if (b.fresh) options.unshift({ value: NEW, label: tr(`Neue Instanz anlegen · ${b.fresh.mc} ${loaderName(b.fresh.loader)}`, `Create a new instance · ${b.fresh.mc} ${loaderName(b.fresh.loader)}`) });
  const current = store.instances.find((i) => i.id === state.instance);
  const usable = current && (!b.fresh || ["fabric", "quilt"].includes(current.loader));
  const pick = select(options, usable ? current.id : options[0]?.value);
  const items = h("div.list");
  const status = h("p.small");
  const btn = h("button.btn.primary", { onclick: async () => {
    btn.disabled = pick.disabled = true;
    status.style.color = "";
    try {
      if (pick.value === NEW) {
        status.textContent = tr("Lege die Instanz an und lade Minecraft …", "Creating the instance and downloading Minecraft …");
        const inst = await invoke("create_instance", {
          name: b.fresh.name, mcVersion: b.fresh.mc, loaderName: b.fresh.loader, loaderVersion: "",
          ramMb: store.config?.max_ram_mb ?? 4096, parentPath: "", installClientMod: true, installMineos: false,
        });
        await reloadInstances();
        // Picked from here on: a second press must not make a second instance
        pick.appendChild(h("option", { value: inst.id }, `${inst.name} · ${inst.mc_version} ${loaderName(inst.loader)}`));
        pick.value = state.instance = inst.id;
        if (!(await install(inst))) throw tr("Die Instanz ist angelegt, aber Minecraft ließ sich nicht laden. Versuch es nochmal.", "The instance exists, but Minecraft could not be downloaded. Try again.");
      }
      status.textContent = tr("Installiere …", "Installing …");
      const r = await invoke("install_bundle", { instanceId: pick.value, bundle: b.id });
      clear(items, ...r.items.map((it) => h("div.list-item", h("div.grow", h("div.title", it.name), it.outcome !== "installed" ? h("div.sub", it.detail || it.outcome) : null),
        h(`span.chip.${it.outcome === "installed" ? "ok" : "warn"}`, it.outcome === "installed" ? tr("installiert", "installed") : it.outcome))));
      const failed = r.items.length - r.installed;
      status.textContent = failed ? tr(`${r.installed} von ${r.items.length} installiert.`, `${r.installed} of ${r.items.length} installed.`) : tr("Fertig, alles installiert.", "Done, everything installed.");
      status.style.color = failed ? "var(--warn)" : "var(--ok)";
    } catch (e) { status.textContent = String(e); status.style.color = "var(--bad)"; }
    pick.disabled = false;
    await check(false);
  } }, icon("download", 16), tr("Installieren", "Install"));
  const check = async (list = true) => {
    try {
      const info = await invoke("bundle_info", { bundle: b.id, instanceId: pick.value === NEW ? "" : pick.value || "" });
      if (list) clear(items, ...info.items.map((n) => h("div.list-item", h("div.grow.title", n))));
      btn.disabled = !!info.blocked;
      if (info.blocked) { status.textContent = info.blocked; status.style.color = "var(--warn)"; }
    } catch (e) { status.textContent = String(e); }
  };
  pick.onchange = () => { status.textContent = ""; status.style.color = ""; check(); };
  const d = dialog(b.title, [
    h("p.muted", b.text()),
    b.warning ? h("div.banner.warn", b.warning()) : null,
    b.blocked ? null : field(tr("Instanz", "Instance"), pick),
    items, status,
    h("p.small.muted", "Credits: " + creditsOf(b)),
  ], [h("button.btn.ghost", { onclick: () => d.close() }, tr("Schließen", "Close")), btn], { wide: true });
  check();
}
