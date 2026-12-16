// "Spielen": one big card to start the game, recent instances underneath.

import {
  invoke, clear, put, h, icon, tr, store, go, segmented, badge, sorted, loaderName, fmtAgo, fail, toast, empty, installed,
} from "../core.js";
import { launch, kill, isRunning, openConsole } from "../actions.js";
import { createSkinViewer } from "../../skinrender.js";
import { newInstanceWizard } from "./library.js";

const KEY = "sc.selected";
export function selectedInstance() {
  let id = null;
  try { id = localStorage.getItem(KEY); } catch {}
  return store.instances.find((i) => i.id === id) || sorted(store.instances)[0] || null;
}
export function select(inst) { try { localStorage.setItem(KEY, inst.id); } catch {} }

let viewer = null;
let figureBox = null;
let viewerFor = null;
let skinFor = null;

export function renderHome(view) {
  const page = h("div.page");
  view.appendChild(page);
  const draw = () => paint(page);
  draw();
  const off = store.on(draw);
  const stop = new MutationObserver(() => { if (!page.isConnected) { off(); stop.disconnect(); } });
  stop.observe(view, { childList: true });
}

function paint(page) {
  const acc = store.account;
  const edition = store.config?.edition === "bedrock" ? "bedrock" : "java";
  const hello = acc ? tr(`Hallo, ${acc.username}`, `Hi, ${acc.username}`) : tr("Willkommen", "Welcome");

  const left = h("div");
  const editions = segmented([{ value: "java", label: "Java" }, { value: "bedrock", label: "Bedrock" }], edition, async (v) => {
    try { store.config = (await invoke("set_edition", { edition: v })) || { ...store.config, edition: v }; store.emit(); } catch (e) { fail(e); }
  });

  if (edition === "bedrock") {
    put(left, h("div.hero-hello", hello), h("div.hero-name", "Bedrock Edition"), editions, bedrockBlock());
  } else {
    const inst = selectedInstance();
    put(left, h("div.hero-hello", hello), h("div.hero-name", inst ? inst.name : "Space Client"), editions);
    if (!inst) {
      put(left, h("div.hero-pick",
        h("button.btn.big", { onclick: () => { go("library"); newInstanceWizard(); } }, icon("plus", 20), tr("Erste Instanz anlegen", "Create your first instance"))),
        h("p.hero-note", tr("Eine Instanz ist eine eigene Minecraft-Installation mit Version, Loader und Mods.", "An instance is its own Minecraft install with a version, loader and mods.")));
    } else {
      const pick = h("select.hero-select", { onchange: (e) => { select(store.instances.find((i) => i.id === e.target.value)); store.emit(); } },
        sorted(store.instances).map((i) => h("option", { value: i.id, selected: i.id === inst.id }, i.name)));
      const running = isRunning(inst);
      const play = running
        ? h("button.btn.big", { onclick: () => kill(inst) }, icon("stop", 20), tr("Beenden", "Stop"))
        : h("button.btn.big", { onclick: async () => { play.disabled = true; await launch(inst); play.disabled = false; } },
          icon(installed(inst) ? "play" : "download", 20), installed(inst) ? tr("Spielen", "Play") : tr("Installieren & spielen", "Install & play"));
      put(left, 
        h("div.hero-pick", pick, play),
        h("div.hero-meta",
          h("span.chip", inst.mc_version),
          h("span.chip", loaderName(inst.loader)),
          inst.install_client_mod !== false && inst.loader !== "vanilla" ? h("span.chip", icon("sparkle", 12), "Space Client") : null,
          h("span.chip", tr("Gespielt ", "Played ") + fmtAgo(inst.last_played)),
          running ? h("span.chip", h("span.pulse"), tr("läuft", "running")) : null));
    }
  }

  // The figure survives repaints: rebuilding it would restart the turn and reload the skin
  if (!figureBox || !page.contains(figureBox)) { figureBox = h("div.hero-figure"); viewerFor = null; }
  if (acc && viewerFor !== acc.uuid) {
    const canvas = h("canvas", { width: 400, height: 500 });
    clear(figureBox, canvas);
    viewer?.destroy?.();
    viewer = createSkinViewer(canvas, { spin: 0.32, animations: store.config?.skin_animations !== false });
    viewerFor = acc.uuid;
    loadSkin(acc);
  } else if (!acc) { clear(figureBox); viewerFor = null; }
  viewer?.setQuiet?.(Object.keys(store.running).length > 0 || store.config?.home_motion === false);
  const figure = figureBox;

  const hero = h("section.hero", left, figure);

  const recent = sorted(store.instances).slice(0, 6);
  const running = store.instances.filter(isRunning);

  clear(page, 
    hero,
    running.length ? h("div.running", running.map((i) => h("div.running-item",
      h("span.pulse"), h("strong.grow", i.name),
      h("span.small", store.running[i.id] > 1 ? `${store.running[i.id]}×` : ""),
      h("button.btn.soft.small", { onclick: () => openConsole(i) }, icon("terminal", 14), tr("Konsole", "Console")),
      h("button.btn.danger.small", { onclick: () => kill(i) }, icon("stop", 14), tr("Beenden", "Stop"))))) : null,
    edition === "java" && recent.length ? [
      h("div.spread", h("div.section-title", tr("Zuletzt gespielt", "Recently played")),
        h("button.btn.ghost.small", { onclick: () => go("library") }, tr("Alle ansehen", "See all"))),
      h("div.tiles", recent.map((i) => h(`button.tile${i.id === selectedInstance()?.id ? ".on" : ""}`, {
        onclick: () => { select(i); store.emit(); },
        ondblclick: () => launch(i),
      }, badge(i, 42), h("div.grow", h("div.tile-name", i.name), h("div.tile-sub", `${i.mc_version} · ${loaderName(i.loader)}`))))),
    ] : null,
    !store.account ? h("div.card", { style: { marginTop: "22px" } }, empty("user", tr("Noch nicht angemeldet", "Not signed in yet"),
      tr("Melde dich mit deinem Microsoft-Konto an, um zu spielen.", "Sign in with your Microsoft account to play."),
      h("button.btn.primary", { onclick: () => go("profile") }, tr("Anmelden", "Sign in")))) : null,
  );
}

async function loadSkin(acc) {
  try {
    if (!skinFor || skinFor.uuid !== acc.uuid) {
      const p = await invoke("get_skin_profile");
      skinFor = { uuid: acc.uuid, url: p.skin_url, slim: (p.variant || "").toUpperCase() === "SLIM", cape: (p.capes || []).find((c) => c.active)?.url || "" };
    }
    if (skinFor.url) await viewer?.setSkin(skinFor.url, skinFor.slim, skinFor.cape);
  } catch { /* offline accounts have no skin to show */ }
}
export function forgetSkin() { skinFor = null; viewerFor = null; }

function bedrockBlock() {
  const box = h("div", h("p.hero-note", tr("Wird gesucht …", "Looking for it …")));
  invoke("bedrock_info").then((info) => {
    const refresh = (i) => { store.bedrock = i; clear(box, ...content(i)); };
    const content = (i) => [
      h("div.hero-pick",
        h("button.btn.big", { disabled: !i.installed, onclick: () => invoke("launch_bedrock").catch(fail) }, icon("play", 20), tr("Bedrock starten", "Play Bedrock"))),
      h("div.hero-meta",
        h("span.chip", i.installed ? (i.version ? tr(`Version ${i.version}`, `Version ${i.version}`) : tr("Installiert", "Installed")) : tr("Nicht installiert", "Not installed")),
        i.installed ? h("span.chip", i.pack_installed ? tr("Space-Client-Pack aktiv", "Space Client pack active") : tr("Ohne Pack", "No pack")) : null),
      i.installed ? h("div.row", { style: { marginTop: "14px" } },
        i.pack_installed
          ? h("button.btn.soft.small", { onclick: async () => { try { refresh(await invoke("remove_bedrock_pack")); toast(tr("Pack entfernt", "Pack removed"), "success"); } catch (e) { fail(e); } } }, tr("Pack entfernen", "Remove pack"))
          : h("button.btn.soft.small", { onclick: async () => { try { refresh(await invoke("install_bedrock_pack")); toast(tr("Pack installiert", "Pack installed"), "success"); } catch (e) { fail(e); } } }, icon("download", 14), tr("Space-Client-Pack installieren", "Install Space Client pack")))
        : h("p.hero-note", tr("Installiere Minecraft Bedrock aus dem Microsoft Store, dann kannst du es hier starten.", "Install Minecraft Bedrock from the Microsoft Store, then start it here.")),
    ];
    refresh(info);
  }).catch(() => clear(box, h("p.hero-note", tr("Bedrock gibt es nur unter Windows.", "Bedrock is only available on Windows."))));
  return box;
}
