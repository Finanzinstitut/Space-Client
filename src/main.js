import { t, setLanguage, applyTranslations } from "./i18n.js";
import { createSkinViewer, renderSkinFlat, renderCape } from "./skinrender.js";
import { setBackground, pauseBackground, THEMES } from "./background.js";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { open, save } = window.__TAURI__.dialog;
const shell = window.__TAURI__.shell;

const $ = (id) => document.getElementById(id);

let config = null;
let account = null;
let allVersions = [];
let instances = [];
let pendingLogin = null;

// ---------------- the opening ----------------

/*
 * A greeting, the time, then the app.
 *
 * Written from script rather than baked into the page because it says your name
 * and the current time, and a launcher that greets you with yesterday's clock is
 * worse than one that greets you with nothing. It dismisses itself on a timer
 * and on the first click, whichever comes first - somebody who opens this to
 * press Play twice a day should never be made to watch it.
 */
function runIntro() {
  const intro = document.getElementById("intro");
  if (!intro) return;

  const clock = document.getElementById("intro-clock");
  if (clock) {
    clock.textContent = new Date().toLocaleString(undefined, {
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  const dismiss = () => intro.classList.add("done");

  // Long enough to read, short enough not to be a toll gate
  const timer = setTimeout(dismiss, 1700);
  intro.addEventListener("click", () => {
    clearTimeout(timer);
    dismiss();
  });
}

/** Puts the account name into the greeting once it is known. */
function introGreeting(name) {
  const line = document.getElementById("intro-greeting");
  if (!line) return;

  const hour = new Date().getHours();
  const part =
    hour < 5 ? "Still up" :
    hour < 12 ? "Good morning" :
    hour < 18 ? "Good afternoon" : "Good evening";

  line.textContent = name ? part + ", " + name : part;
}

/** What the opening says it is doing, so the wait is accounted for. */
function introStep(text) {
  const step = document.getElementById("intro-step");
  if (step) step.textContent = text;
}

runIntro();

// ---------------- navigation ----------------
document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => showView(btn.dataset.view));
});

/*
 * One way in and out of a view, for both the sidebar and anything that jumps
 * you somewhere - they used to do the same work twice with slightly different
 * code, which is how one of them ends up missing a step later.
 */
function showView(name) {
  const target = document.getElementById("view-" + name);
  if (!target || target.classList.contains("active")) return;

  document.querySelectorAll(".nav-item").forEach((b) =>
    b.classList.toggle("active", b.dataset.view === name)
  );
  document.querySelectorAll(".view").forEach((v) =>
    v.classList.toggle("active", v.id === "view-" + name)
  );

  moveNavMark();

  // Read fresh on every opening rather than once at startup: the server list
  // belongs to the game, so it changes while the launcher is running.
  if (name === "servers") loadServerProfiles();
  if (name === "worlds") loadBackups();

  // Der Ordner gehoert nicht dieser Seite: das Spiel legt waehrend der Sitzung
  // Clips hinein, also wird beim Oeffnen gelesen statt einmal beim Start.
  if (name === "clips") refreshClips();

  // The figure's loop stops itself whenever its canvas is off screen, so
  // coming back to this view has to wake it rather than assume it kept going.
  if (name === "instances") homeSkinViewer()?.redraw();

  // The view animates itself in; its contents follow one after another
  stagger(target.querySelectorAll(".instance-card, .mod-card, .account-row"));
}

/*
 * Slides the sidebar's marker to whichever entry is now selected.
 *
 * One bar that travels, rather than a bar per entry that fades in as another
 * fades out. The difference is not decoration: two lights crossing reads as two
 * things, one bar moving reads as the one indicator it actually is - and it
 * shows you where you came from on the way.
 *
 * The position is measured rather than counted, so the marker cannot drift out
 * of step with the rail when a group heading is added or an entry is hidden.
 */
function moveNavMark() {
  const nav = document.querySelector(".sidebar nav");
  const active = nav?.querySelector(".nav-item.active");
  if (!nav || !active) return;

  const top = active.offsetTop + (active.offsetHeight - 16) / 2;
  nav.style.setProperty("--nav-mark", top + "px");
  nav.style.setProperty("--nav-mark-shown", "1");
}

// The rail is laid out by the time this runs, but fonts are not necessarily
// loaded, and a heading that grows by a pixel moves every entry under it.
moveNavMark();
window.addEventListener("load", moveNavMark);

/*
 * Makes a set of elements arrive in turn.
 *
 * Capped on purpose. Past about a dozen the delay stops growing, because a list
 * of forty that takes two seconds to finish appearing is a list you are waiting
 * for rather than one that feels alive.
 */
function stagger(nodes, step = 35) {
  let i = 0;
  nodes.forEach((node) => {
    node.classList.remove("stagger-in");
    // Forces the browser to notice the class went away, so re-entering a view
    // replays the arrival instead of doing nothing
    void node.offsetWidth;
    node.style.setProperty("--stagger-delay", Math.min(i, 12) * step + "ms");
    node.classList.add("stagger-in");
    i++;
  });
}

/*
 * Dropdown lists drawn by the launcher instead of the system.
 *
 * A <select> opens a list the operating system draws, in the system's colours.
 * On a machine set to light mode - and on Linux whatever the GTK theme says -
 * that list came up white in the middle of a black window, which is the
 * "suddenly white on some systems" people saw. The select element stays and
 * keeps its value, its options and its change events, so nothing that reads
 * or fills a select had to change; only the list it opens is ours now.
 */
const selectMenu = {
  el: null,
  select: null,
  active: -1,
};

function closeSelectMenu() {
  if (!selectMenu.el) return;
  selectMenu.el.remove();
  selectMenu.el = null;
  if (selectMenu.select) selectMenu.select.classList.remove("select-open");
  selectMenu.select = null;
  selectMenu.active = -1;
}

function markSelectItem(index) {
  const items = selectMenu.el ? [...selectMenu.el.children] : [];
  items.forEach((item, i) => item.classList.toggle("active", i === index));
  selectMenu.active = index;
  if (items[index]) items[index].scrollIntoView({ block: "nearest" });
}

function chooseSelectItem(index) {
  const select = selectMenu.select;
  const option = select && select.options[index];
  closeSelectMenu();
  if (!option || option.disabled) return;
  select.focus();
  if (select.selectedIndex === index) return;
  select.selectedIndex = index;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function openSelectMenu(select) {
  closeSelectMenu();
  if (select.options.length === 0) return;

  const menu = document.createElement("div");
  menu.className = "select-menu";
  [...select.options].forEach((option, i) => {
    const item = document.createElement("div");
    item.className = "select-item" + (option.disabled ? " disabled" : "") + (i === select.selectedIndex ? " selected" : "");
    item.textContent = option.textContent;
    item.addEventListener("mousedown", (e) => e.preventDefault());
    item.addEventListener("click", () => chooseSelectItem(i));
    item.addEventListener("mousemove", () => {
      if (selectMenu.active !== i) markSelectItem(i);
    });
    menu.appendChild(item);
  });
  document.body.appendChild(menu);

  // Below the field, or above it when the window ends first
  const rect = select.getBoundingClientRect();
  const room = window.innerHeight - rect.bottom - 8;
  const height = Math.min(menu.scrollHeight, 300);
  menu.style.left = rect.left + "px";
  menu.style.minWidth = rect.width + "px";
  menu.style.maxHeight = Math.max(120, room > height || room > rect.top ? room : rect.top - 8) + "px";
  if (room < height && rect.top > room) {
    menu.style.bottom = window.innerHeight - rect.top + 4 + "px";
  } else {
    menu.style.top = rect.bottom + 4 + "px";
  }
  // Kept inside the window on the right as well
  const overflow = menu.getBoundingClientRect().right - (window.innerWidth - 8);
  if (overflow > 0) menu.style.left = Math.max(8, rect.left - overflow) + "px";

  selectMenu.el = menu;
  selectMenu.select = select;
  select.classList.add("select-open");
  markSelectItem(Math.max(0, select.selectedIndex));
}

document.addEventListener(
  "mousedown",
  (e) => {
    if (selectMenu.el && selectMenu.el.contains(e.target)) return;
    const select = e.target.closest && e.target.closest("select");
    if (!select || select.disabled || select.multiple || select.size > 1) {
      closeSelectMenu();
      return;
    }
    e.preventDefault();
    if (selectMenu.select === select) {
      closeSelectMenu();
    } else {
      select.focus();
      openSelectMenu(select);
    }
  },
  true
);

document.addEventListener(
  "keydown",
  (e) => {
    if (selectMenu.el) {
      const count = selectMenu.select.options.length;
      if (e.key === "ArrowDown") markSelectItem(Math.min(count - 1, selectMenu.active + 1));
      else if (e.key === "ArrowUp") markSelectItem(Math.max(0, selectMenu.active - 1));
      else if (e.key === "Enter" || e.key === " ") chooseSelectItem(selectMenu.active);
      else if (e.key === "Escape" || e.key === "Tab") closeSelectMenu();
      else return;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // The keys that would open the system's list open ours instead
    const select = e.target;
    if (
      select instanceof HTMLSelectElement &&
      !select.disabled &&
      (e.key === " " || e.key === "Enter" || (e.altKey && e.key === "ArrowDown"))
    ) {
      e.preventDefault();
      openSelectMenu(select);
    }
  },
  true
);

// A list left floating where its field used to be is worse than no list
window.addEventListener("resize", closeSelectMenu);
document.addEventListener(
  "scroll",
  (e) => {
    if (selectMenu.el && !selectMenu.el.contains(e.target)) closeSelectMenu();
  },
  true
);

/*
 * Die Klassen, die ein Statusfeld schon hatte, bevor hier zum ersten Mal etwas
 * hineingeschrieben wurde.
 *
 * className zu ueberschreiben ist der einfache Weg und war der falsche: in den
 * neuen Einstellungen ist die Update-Zeile zugleich die Beschreibung ihrer
 * Zeile, und die erste Meldung hat ihr genau diese Rolle weggenommen. Gemerkt
 * statt geraten, damit ein Feld seine Herkunft behaelt, ohne dass irgendwo
 * eine Liste gepflegt werden muss.
 */
const statusBase = new WeakMap();

function setStatus(el, msg, kind = "") {
  const node = $(el);
  const changed = node.textContent !== msg;

  if (!statusBase.has(node)) {
    statusBase.set(
      node,
      [...node.classList].filter((c) => c !== "status-line" && c !== "changed")
    );
  }

  node.textContent = msg;
  node.className = [...statusBase.get(node), "status-line", kind]
    .filter(Boolean)
    .join(" ");

  // Only when it actually says something new. Replaying the flash on every
  // repaint would make a line that updates twice a second impossible to read.
  if (changed && msg) {
    node.classList.remove("changed");
    void node.offsetWidth;
    node.classList.add("changed");
  }
}

// ---------------- instances ----------------
function renderInstances() {
  const list = $("instance-list");
  list.innerHTML = "";

  if (instances.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-note";
    empty.textContent = t("instances_empty");
    list.appendChild(empty);
    return;
  }

  sortedInstances().forEach((inst) => {
    const card = document.createElement("div");
    card.className = "instance-card";
    // So the hero can mark whichever tile it is pointing at
    card.dataset.instanceId = inst.id;

    const installed = !!inst.version_id && inst.version_id.length > 0 && inst.installed !== false;

    // Structure only; every value from the instance file goes in as text,
    // since that file is something anything on disk can write to
    card.innerHTML = `
      <div class="instance-top">
        <div class="instance-badge"></div>
        <button class="instance-more icon-btn" type="button"></button>
      </div>
      <div class="instance-name"></div>
      <div class="instance-meta">
        <span class="tag tag-version"></span>
        <span class="tag tag-loader"></span>
        <span class="tag tag-ram"></span>
      </div>
      <div class="instance-actions"></div>
    `;
    card.querySelector(".instance-badge").textContent = (inst.name || "?").trim().charAt(0).toUpperCase();
    card.querySelector(".instance-badge").dataset.loader = inst.loader;
    card.querySelector(".tag-version").textContent = inst.mc_version;
    card.querySelector(".tag-loader").textContent = loaderName(inst.loader);
    card.querySelector(".tag-ram").textContent = inst.ram_mb + " MB";
    card.querySelector(".instance-name").textContent = inst.name;
    card.title = inst.path;

    if (!inst.version_id) {
      const tag = document.createElement("span");
      tag.className = "tag warn";
      tag.textContent = t("needs_install");
      card.querySelector(".instance-meta").appendChild(tag);
    }

    const actions = card.querySelector(".instance-actions");
    const main = document.createElement("button");
    main.className = "btn primary";
    if (installed) {
      main.textContent = t("btn_play");
      main.onclick = () => launchInstance(inst);
    } else {
      main.textContent = t("btn_install");
      main.onclick = () => installInstance(inst);
    }
    actions.appendChild(main);

    // Everything else that can be done to an instance, in one menu instead
    // of a row of seven buttons on every tile
    const canHaveMod =
      inst.install_client_mod !== false &&
      ["fabric", "quilt", "horizon"].includes(inst.loader);
    const more = card.querySelector(".instance-more");
    more.innerHTML = ICON_MORE;
    more.title = t("inst_more");
    more.onclick = (event) => {
      event.stopPropagation();
      openMenu(more, [
        installed && canHaveMod ? { label: t("btn_update_mod"), icon: ICON_UPDATE, run: () => updateClientMod(inst) } : null,
        { label: t("btn_edit"), icon: ICON_EDIT, run: () => openEditModal(inst) },
        { label: t("btn_open_folder"), icon: ICON_FOLDER, run: async () => {
          try { await invoke("open_instance_folder", { id: inst.id }); }
          catch (e) { setStatus("global-status", String(e), "error"); }
        } },
        { label: t("btn_export"), icon: ICON_EXPORT, run: () => openExportModal(inst) },
        { label: t("btn_duplicate"), icon: ICON_COPY, run: () => duplicateInstance(inst, more) },
        { separator: true },
        { label: t("btn_delete"), icon: ICON_TRASH, danger: true, run: async () => {
          if (!confirm(t("confirm_delete", { name: inst.name }))) return;
          await invoke("delete_instance", { id: inst.id, deleteFiles: true });
          await refreshInstances();
        } },
      ]);
    };

    list.appendChild(card);
  });

  stagger(list.querySelectorAll(".instance-card"));
}

function loaderName(loader) {
  return loader === "vanilla" ? "Vanilla" : loader.charAt(0).toUpperCase() + loader.slice(1);
}

const svg = (body) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" width="16" height="16">${body}</svg>`;
const ICON_MORE = svg('<circle cx="5.5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18.5" cy="12" r="1.2"/>');
const ICON_EDIT = svg('<path d="M12.5 5.6 4 14.1V19h4.9l8.5-8.5"/><path d="M15.1 3 21 8.9"/>');
const ICON_FOLDER = svg('<path d="M3.2 6.6a1.8 1.8 0 0 1 1.8-1.8h3.6l2 2.4h7.6a1.8 1.8 0 0 1 1.8 1.8v8.4a1.8 1.8 0 0 1-1.8 1.8H5a1.8 1.8 0 0 1-1.8-1.8z"/>');
const ICON_EXPORT = svg('<path d="M12 15V3.5"/><path d="m7.5 8 4.5-4.5L16.5 8"/><path d="M4.5 13.5v4.7A1.8 1.8 0 0 0 6.3 20h11.4a1.8 1.8 0 0 0 1.8-1.8v-4.7"/>');
const ICON_COPY = svg('<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>');
const ICON_TRASH = svg('<path d="M4 7h16"/><path d="M9.5 7V4.8h5V7"/><path d="M6.5 7l.9 12.2A1.6 1.6 0 0 0 9 20.6h6a1.6 1.6 0 0 0 1.6-1.4L17.5 7"/>');
const ICON_UPDATE = svg('<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/>');

/** A small menu under a button; closes on the next click anywhere. */
function openMenu(anchor, items) {
  document.querySelectorAll(".pop-menu").forEach((m) => m.remove());
  const menu = document.createElement("div");
  menu.className = "pop-menu";
  for (const item of items) {
    if (!item) continue;
    if (item.separator) {
      menu.appendChild(Object.assign(document.createElement("div"), { className: "pop-sep" }));
      continue;
    }
    const row = document.createElement("button");
    row.type = "button";
    row.className = "pop-item" + (item.danger ? " danger" : "");
    row.innerHTML = item.icon || "";
    row.appendChild(Object.assign(document.createElement("span"), { textContent: item.label }));
    row.onclick = () => { menu.remove(); item.run(); };
    menu.appendChild(row);
  }
  document.body.appendChild(menu);
  const box = anchor.getBoundingClientRect();
  const width = menu.offsetWidth, height = menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(box.right - width, window.innerWidth - width - 8)) + "px";
  menu.style.top = (box.bottom + 6 + height > window.innerHeight ? box.top - height - 6 : box.bottom + 6) + "px";
  setTimeout(() => document.addEventListener("click", () => menu.remove(), { once: true }));
}

/// A copy of the instance beside it, worlds and all. The button waits while the
/// copy runs, because a big world takes a moment and a second click would make
/// a second copy.
async function duplicateInstance(inst, button) {
  button.disabled = true;
  setStatus("global-status", t("duplicating", { name: inst.name }));
  try {
    const copy = await invoke("duplicate_instance", { id: inst.id });
    await refreshInstances();
    setStatus("global-status", t("duplicated", { name: copy.name }), "success");
  } catch (e) {
    setStatus("global-status", String(e), "error");
  } finally {
    button.disabled = false;
  }
}

async function refreshInstances() {
  instances = await invoke("list_instances");
  renderInstances();
  renderSync();
  renderModsInstanceOptions();
  renderSpInstanceOptions();
  renderWbInstanceOptions();
  renderRunning();
  renderHome();
  loadHomeProfiles();
}

async function installInstance(inst) {
  setStatus("global-status", t("installing", { name: inst.name }));
  $("progress-wrap").classList.remove("hidden");
  try {
    await invoke("install_instance", { id: inst.id });
    setStatus("global-status", t("install_done", { name: inst.name }), "success");
    await refreshInstances();
  } catch (e) {
    setStatus("global-status", String(e), "error");
  }
}

/** Fetches the newest Space Client mod into one instance.
 *
 *  Separate from installInstance because they cost wildly different things:
 *  this is one jar, that is the whole instance. The progress strip is closed
 *  here rather than left to the "done" stage, which only the version download
 *  ever emits.
 */
async function updateClientMod(inst) {
  setStatus("global-status", t("mod_updating", { name: inst.name }));
  $("progress-wrap").classList.remove("hidden");
  try {
    const tag = await invoke("update_client_mod", { id: inst.id });
    if (tag) {
      setStatus("global-status", t("mod_updated", { version: tag }), "success");
    } else {
      // The release carried no jar that fits this instance. The progress line
      // already said which, so this stays short rather than guessing again.
      setStatus("global-status", t("mod_update_none"));
    }
  } catch (e) {
    setStatus("global-status", String(e), "error");
  } finally {
    $("progress-wrap").classList.add("hidden");
  }
}

async function launchInstance(inst) {
  if (!account) {
    setStatus("global-status", t("signin_required"), "error");
    showView("account");
    return;
  }
  setStatus("global-status", t("launching", { name: inst.name }));
  if (config?.live_logs) openConsole(inst);

  try {
    await invoke("launch_instance", { id: inst.id });
    setStatus("global-status", t("launched", { name: inst.name }), "success");
  } catch (e) {
    setStatus("global-status", String(e), "error");
    if (config?.live_logs) appendConsoleLine(String(e), "err");
  }
}






// ---------------- accounts ----------------
let accounts = [];

async function refreshAccounts() {
  try {
    accounts = await invoke("list_accounts");
  } catch {
    accounts = [];
  }
  renderAccountList();
}

function renderAccountList() {
  const list = $("account-list");
  list.innerHTML = "";
  if (accounts.length === 0) return;

  const heading = document.createElement("label");
  heading.textContent = t("accounts_title");
  list.appendChild(heading);

  accounts.forEach((entry) => {
    const row = document.createElement("div");
    row.className = "account-row" + (entry.active ? " active" : "");

    const avatar = document.createElement("canvas");
    avatar.className = "account-avatar";
    avatar.width = 32;
    avatar.height = 32;
    drawHead(avatar, entry);

    const name = document.createElement("div");
    name.className = "account-name-row";
    name.textContent = entry.username;
    if (entry.offline) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = t("offline_badge");
      name.appendChild(badge);
    }

    const actions = document.createElement("div");
    actions.className = "account-actions";

    if (entry.active) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = t("account_active");
      actions.appendChild(tag);
    } else {
      const swap = document.createElement("button");
      swap.className = "btn secondary small";
      swap.textContent = t("btn_switch");
      swap.onclick = () => switchAccount(entry);
      actions.appendChild(swap);
    }

    const remove = document.createElement("button");
    remove.className = "btn danger small";
    remove.textContent = t("btn_remove_account");
    remove.onclick = async () => {
      if (!confirm(t("confirm_remove_account", { name: entry.username }))) return;
      account = await invoke("remove_account", { uuid: entry.uuid });
      skinProfile = null;
      setStatus("account-status", "");
      await refreshAccounts();
      renderAccount();
      loadSkinProfile();
    };
    actions.appendChild(remove);

    row.appendChild(avatar);
    row.appendChild(name);
    row.appendChild(actions);
    list.appendChild(row);
  });

  stagger($("account-list").querySelectorAll(".account-row"));
}

async function switchAccount(entry) {
  try {
    account = await invoke("switch_account", { uuid: entry.uuid });
    skinProfile = null;
    await refreshAccounts();
    renderAccount();
    refreshAccounts();
    loadSkinProfile();
    setStatus("account-status", t("account_switched", { name: entry.username }), "success");
  } catch (e) {
    setStatus("account-status", String(e), "error");
  }
}

/// Small head render for the account rows. Offline profiles have no texture,
/// so they get a plain placeholder instead of a failed request.
async function drawHead(canvas, entry) {
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;

  if (entry.offline) {
    ctx.fillStyle = "#241f57";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return;
  }

  try {
    const profile = entry.active && skinProfile ? skinProfile : null;
    const url = profile?.skin_url;
    if (!url) {
      ctx.fillStyle = "#241f57";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 8, 8, 8, 8, 0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 40, 8, 8, 8, 0, 0, canvas.width, canvas.height);
    };
    image.src = url;
  } catch {
    // A missing avatar is cosmetic; leave the canvas blank.
  }
}

// ---------------- skin & capes ----------------
let skinProfile = null;

function renderSkinView() {
  const warning = $("skin-warning");
  const panel = $("skin-panel");

  if (!account) {
    warning.textContent = t("signin_required");
    warning.classList.remove("hidden");
    panel.classList.add("hidden");
    return;
  }
  if (account.offline) {
    warning.textContent = t("skin_needs_ms");
    warning.classList.remove("hidden");
    panel.classList.add("hidden");
    return;
  }
  warning.classList.add("hidden");
  panel.classList.remove("hidden");

  if (!skinProfile) return;

  $("skin-name").textContent = skinProfile.username;

  const isSlimModel = (skinProfile.variant || "").toUpperCase() === "SLIM";
  const activeCape = skinProfile.capes.find((c) => c.active);
  if (skinProfile.skin_url) {
    skinViewer()
      .setSkin(skinProfile.skin_url, isSlimModel, activeCape ? activeCape.url : "")
      .catch(() => {
        setStatus("skin-status", t("skin_render_failed"), "error");
      });
  }

  const isSlim = (skinProfile.variant || "").toUpperCase() === "SLIM";
  $("model-classic").classList.toggle("active", !isSlim);
  $("model-slim").classList.toggle("active", isSlim);

  renderCapes();
}

/**
 * The 3D preview is built once and kept, so dragging it does not get reset
 * every time the profile is re-rendered after a cape or model change.
 */
let viewer = null;
function skinViewer() {
  if (!viewer) viewer = createSkinViewer($("skin-canvas"));
  return viewer;
}

/** Everything in the local skin library, newest first. */
let savedSkins = [];

async function loadSavedSkins() {
  try {
    savedSkins = await invoke("list_saved_skins");
    renderSkinLibrary();
  } catch (e) {
    setStatus("skin-status", String(e), "error");
  }
}

/** Which library skin is on the account, as far as this launcher knows. */
function activeSkinKey() {
  return "spaceclient.activeSkin." + (account?.uuid || "");
}
function activeSkinId() {
  try { return localStorage.getItem(activeSkinKey()) || ""; } catch { return ""; }
}
function rememberActiveSkin(id) {
  try { localStorage.setItem(activeSkinKey(), id); } catch { /* only a highlight */ }
}

/** The 3D preview on its own, without touching the model buttons. */
function showInViewer(url, slim) {
  const cape = skinProfile?.capes?.find((c) => c.active);
  skinViewer().setSkin(url, slim, cape ? cape.url : "").catch(() => {});
}

/** Back to the skin on the account, after hovering over another one. */
function restoreViewer() {
  if (skinBusy || !skinProfile?.skin_url) return;
  showInViewer(skinProfile.skin_url, (skinProfile.variant || "").toUpperCase() === "SLIM");
}

function renderSkinLibrary() {
  const grid = $("skin-library");
  grid.innerHTML = "";

  // Search only once there is something to search through
  const search = $("skin-search");
  search.classList.toggle("hidden", savedSkins.length <= 8);
  const query = savedSkins.length > 8 ? search.value.trim().toLowerCase() : "";
  const shown = query ? savedSkins.filter((s) => s.name.toLowerCase().includes(query)) : savedSkins;

  if (shown.length === 0) {
    const note = document.createElement("p");
    note.className = "empty-note";
    note.textContent = savedSkins.length === 0 ? t("skin_library_empty") : t("skin_search_none");
    grid.appendChild(note);
    return;
  }

  const active = activeSkinId();
  shown.forEach((skin) => {
    const item = document.createElement("div");
    item.className = "skin-item" + (skin.id === active ? " active" : "");

    const button = document.createElement("button");
    button.className = "skin-item-apply";
    button.title = t("skin_apply_hint", { name: skin.name });

    const thumb = document.createElement("canvas");
    thumb.className = "skin-thumb";
    // The PNG arrives as a data URL, so the thumbnail works with no network.
    renderSkinFlat(thumb, skin.data_url, skin.variant === "slim", 4).catch(() => {});

    const label = document.createElement("span");
    label.textContent = skin.name;

    button.appendChild(thumb);
    button.appendChild(label);
    button.onclick = () => applySavedSkin(skin);
    item.appendChild(button);

    // Hovering shows the skin on the big figure, as it would look applied
    item.onmouseenter = () => showInViewer(skin.data_url, skin.variant === "slim");
    item.onmouseleave = restoreViewer;

    // The model each skin goes up with, switchable right here
    const model = document.createElement("button");
    model.className = "skin-item-model" + (skin.variant === "slim" ? " slim" : "");
    model.textContent = skin.variant === "slim" ? t("model_slim_short") : t("model_classic_short");
    model.title = t("skin_model_toggle_hint");
    model.onclick = async (event) => {
      event.stopPropagation();
      const variant = skin.variant === "slim" ? "classic" : "slim";
      try {
        await invoke("set_saved_skin_variant", { id: skin.id, variant });
        skin.variant = variant;
        renderSkinLibrary();
        showInViewer(skin.data_url, variant === "slim");
        // The skin on the account is this one: it changes with it
        if (skin.id === activeSkinId()) applySavedSkin(skin);
      } catch (e) {
        setStatus("skin-status", String(e), "error");
      }
    };
    item.appendChild(model);

    const del = document.createElement("button");
    del.className = "skin-item-remove";
    del.textContent = "×";
    del.title = t("skin_forget_hint");
    del.onclick = async (event) => {
      event.stopPropagation();
      try {
        await invoke("delete_saved_skin", { id: skin.id });
        setStatus("skin-status", t("skin_forgotten", { name: skin.name }), "success");
        await loadSavedSkins();
      } catch (e) {
        setStatus("skin-status", String(e), "error");
      }
    };
    item.appendChild(del);

    // Renaming is the only edit worth having, and a prompt keeps it out of the
    // way of the one-click apply that the grid is really for.
    item.ondblclick = async () => {
      const name = window.prompt(t("skin_rename_prompt"), skin.name);
      if (name === null) return;
      try {
        await invoke("rename_saved_skin", { id: skin.id, name });
        await loadSavedSkins();
      } catch (e) {
        setStatus("skin-status", String(e), "error");
      }
    };

    grid.appendChild(item);
  });

  stagger($("skin-library").querySelectorAll(".skin-item"));
}

$("skin-search").addEventListener("input", renderSkinLibrary);

$("skin-import-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = $("skin-import-name").value.trim();
  if (!name) return;
  setStatus("skin-status", t("skin_importing", { name }));
  try {
    const skin = await invoke("import_player_skin", { name });
    $("skin-import-name").value = "";
    setStatus("skin-status", t("skin_imported", { name: skin.name }), "success");
    await loadSavedSkins();
    showInViewer(skin.data_url, skin.variant === "slim");
  } catch (e) {
    setStatus("skin-status", String(e), "error");
  }
});

async function addSkinFiles(paths) {
  try {
    const added = await invoke("add_skin_files", { paths });
    setStatus("skin-status", t("skin_files_added", { n: added }), "success");
    await loadSavedSkins();
  } catch (e) {
    setStatus("skin-status", String(e), "error");
  }
}

$("btn-add-skin-files").addEventListener("click", async () => {
  const selected = await open({
    multiple: true,
    filters: [{ name: "Skin", extensions: ["png"] }],
  });
  if (!selected) return;
  addSkinFiles(Array.isArray(selected) ? selected : [selected]);
});

/**
 * Skin changes, one at a time. Each one is a request to Mojang that takes a
 * moment; clicking through skins used to start one per click, all at once,
 * and they got in each other's way or ran into Mojang's limit. Now the
 * preview follows every click straight away, and only the newest choice that
 * came in while a change was under way is sent after it.
 */
let skinBusy = false;
let skinNext = null;

function queueSkinChange(change) {
  if (skinBusy) {
    skinNext = change;
    return;
  }
  runSkinChange(change);
}

async function runSkinChange(change) {
  skinBusy = true;
  setStatus("skin-status", change.pending);
  try {
    skinProfile = await change.run();
    if (!skinNext) {
      setStatus("skin-status", change.done, "success");
      renderSkinView();
    }
  } catch (e) {
    setStatus("skin-status", String(e), "error");
    // Back to what the account really has
    if (!skinNext) renderSkinView();
  } finally {
    skinBusy = false;
    const next = skinNext;
    skinNext = null;
    if (next) runSkinChange(next);
  }
}

/** Shows a skin in the 3D preview before Mojang has it. */
function previewSkin(url, slim) {
  const cape = skinProfile?.capes?.find((c) => c.active);
  skinViewer().setSkin(url, slim, cape ? cape.url : "").catch(() => {});
  $("model-classic").classList.toggle("active", !slim);
  $("model-slim").classList.toggle("active", slim);
}

function applySavedSkin(skin) {
  previewSkin(skin.data_url, skin.variant === "slim");
  queueSkinChange({
    pending: t("skin_uploading", { name: skin.name }),
    done: t("skin_uploaded"),
    run: async () => {
      const profile = await invoke("apply_saved_skin", { id: skin.id, variant: "" });
      rememberActiveSkin(skin.id);
      renderSkinLibrary();
      return profile;
    },
  });
}

$("btn-save-current-skin").addEventListener("click", async () => {
  const suggested = skinProfile?.username ? `${skinProfile.username} skin` : "";
  const name = window.prompt(t("skin_save_prompt"), suggested);
  if (name === null) return;
  try {
    await invoke("save_current_skin", { name });
    setStatus("skin-status", t("skin_saved"), "success");
    await loadSavedSkins();
  } catch (e) {
    setStatus("skin-status", String(e), "error");
  }
});

function renderCapes() {
  const list = $("cape-list");
  list.innerHTML = "";

  const none = document.createElement("button");
  none.className = "cape-item" + (skinProfile.capes.every((c) => !c.active) ? " active" : "");
  none.innerHTML = `<div class="cape-thumb empty"></div><span></span>`;
  none.querySelector("span").textContent = t("cape_none");
  none.onclick = () => applyCape("");
  list.appendChild(none);

  if (skinProfile.capes.length === 0) {
    const note = document.createElement("p");
    note.className = "empty-note";
    note.textContent = t("skin_no_capes");
    list.appendChild(note);
    return;
  }

  skinProfile.capes.forEach((cape) => {
    const item = document.createElement("button");
    item.className = "cape-item" + (cape.active ? " active" : "");

    const thumb = document.createElement("canvas");
    thumb.className = "cape-thumb";
    if (cape.url) renderCape(thumb, cape.url).catch(() => {});

    const label = document.createElement("span");
    label.textContent = cape.alias;

    item.appendChild(thumb);
    item.appendChild(label);
    item.onclick = () => applyCape(cape.id);
    list.appendChild(item);
  });
}

async function loadSkinProfile() {
  if (!account || account.offline) {
    renderSkinView();
    return;
  }
  setStatus("skin-status", t("skin_loading"));
  try {
    skinProfile = await invoke("get_skin_profile");
    setStatus("skin-status", "");
    renderSkinView();
    renderAccountList();
    await loadSavedSkins();
  } catch (e) {
    setStatus("skin-status", String(e), "error");
  }
}

async function uploadSkinFile(path) {
  const fileName = path.split(/[\\/]/).pop();
  const variant = $("model-slim").classList.contains("active") ? "slim" : "classic";
  setStatus("skin-status", t("skin_uploading", { name: fileName }));
  try {
    skinProfile = await invoke("upload_skin", { path, variant });
    rememberActiveSkin("");
    setStatus("skin-status", t("skin_uploaded"), "success");
    renderSkinView();
    // The backend filed a copy on the way through, so the grid has a new entry.
    await loadSavedSkins();
  } catch (e) {
    setStatus("skin-status", String(e), "error");
  }
}

function applyVariant(variant) {
  if (skinProfile?.skin_url) previewSkin(skinProfile.skin_url, variant === "slim");
  queueSkinChange({
    pending: t("skin_model_changing"),
    done: t("skin_model_changed"),
    run: async () => {
      const profile = await invoke("set_skin_variant", { variant });
      // The library copy of this skin goes up with the same model next time
      const active = savedSkins.find((s) => s.id === activeSkinId());
      if (active && active.variant !== variant) {
        await invoke("set_saved_skin_variant", { id: active.id, variant }).catch(() => {});
        active.variant = variant;
        renderSkinLibrary();
      }
      return profile;
    },
  });
}

async function applyCape(capeId) {
  setStatus("skin-status", "");
  try {
    skinProfile = await invoke("set_cape", { capeId });
    setStatus("skin-status", t("skin_cape_changed"), "success");
    renderSkinView();
  } catch (e) {
    setStatus("skin-status", String(e), "error");
  }
}

$("model-classic").addEventListener("click", () => applyVariant("classic"));
$("model-slim").addEventListener("click", () => applyVariant("slim"));

$("skin-drop-zone").addEventListener("click", async () => {
  const selected = await open({
    multiple: false,
    filters: [{ name: "Skin", extensions: ["png"] }],
  });
  if (selected) uploadSkinFile(selected);
});

/**
 * Installs Cosmetica into a freshly created instance.
 *
 * Goes through the same install_mod path as any other mod, so the right build
 * for the instance's version and loader is chosen and dependencies come along
 * on their own - rather than hardcoding a download url that would rot the
 * moment a new Minecraft version lands.
 *
 * Failure is reported and swallowed. The instance is already made and playable
 * by this point, so a cosmetics mod that could not be fetched is a note, not a
 * reason to leave the player with a broken creation.
 */
async function installCosmetica(inst) {
  try {
    setStatus("global-status", t("installing_cosmetica"));
    await invoke("install_mod", {
      instanceId: inst.id,
      projectId: "cosmetica",
      projectType: "mod",
    });
    setStatus("global-status", t("cosmetica_done"), "ok");
  } catch (e) {
    setStatus("global-status", t("cosmetica_failed") + " " + String(e), "error");
  }
}

// ---------------- running instances ----------------

/** Ids currently running, so the strip can be drawn without asking per frame. */
let runningIds = new Set();

/**
 * Refreshes which instances are running and redraws the strip.
 *
 * Polled rather than pushed: the backend already tracks children and exposes
 * is_running, and a poll every couple of seconds is cheaper to get right than
 * a new event channel for something that changes a handful of times a session.
 */
/** How many copies of each running instance are up, by id. */
let runningCounts = {};

async function refreshRunning() {
  try {
    runningCounts = await invoke("running_counts");
  } catch {
    // Nothing that cannot be asked about counts as running
    runningCounts = {};
  }
  runningIds = new Set(Object.keys(runningCounts));
  renderRunning();

  // Everything decorative stops while a game is up. The launcher stays open
  // beside Minecraft, and a turning figure and a breathing button are frames
  // taken from the thing the launcher was opened to start.
  const playing = runningIds.size > 0;
  document.body.classList.toggle("game-running", playing);
  // setQuiet, not setSpinning: this overrides the preferences rather than
  // changing them, so switching back does not undo what the user chose.
  homeSkinViewer()?.setQuiet(playing);
}

/** Hands the two motion settings to the figure and to the stylesheet. */
function applyMotionPrefs() {
  const motion = config?.home_motion !== false;
  const gestures = config?.skin_animations !== false;
  document.body.classList.toggle("no-motion", !motion);
  if (homeViewer) {
    homeViewer.setSpinning(motion);
    homeViewer.setAnimations(gestures);
  }
}

function renderRunning() {
  const strip = $("running-strip");
  const list = $("running-list");
  const button = $("btn-running");
  const label = $("btn-running-label");

  // refreshInstances calls this, and refreshInstances is on the path to
  // installing anything. Missing markup must degrade to no strip, not to a
  // broken launcher.
  if (!strip || !list || !button) return;

  const active = instances.filter((i) => runningIds.has(i.id));
  pauseBackground(active.length > 0);

  button.classList.toggle("hidden", active.length === 0);
  if (label) {
    const total = active.reduce((n, i) => n + (runningCounts[i.id] || 1), 0);
    label.textContent = t("running_button") + " (" + total + ")";
  }

  if (active.length === 0) {
    strip.classList.add("hidden");
    list.innerHTML = "";
    return;
  }

  list.innerHTML = "";
  for (const inst of active) {
    const row = document.createElement("button");
    row.className = "running-item";
    row.innerHTML =
      '<span class="run-dot"></span>' +
      '<span class="running-name"></span>' +
      '<span class="running-version"></span>' +
      '<span class="running-open" data-i18n="running_open"></span>';
    const copies = runningCounts[inst.id] || 1;
    row.querySelector(".running-name").textContent =
      copies > 1 ? `${inst.name} ×${copies}` : inst.name;
    row.querySelector(".running-version").textContent =
      inst.mc_version + " " + inst.loader;
    row.querySelector(".running-open").textContent = t("running_open");
    row.addEventListener("click", () => openConsole(inst));
    list.appendChild(row);
  }
}

// Guarded because this runs the moment the file loads. An unguarded call on a
// missing element throws here, and a throw at the top level takes the whole
// script with it - which would stop instances installing, mods downloading and
// everything else, for the sake of a button.
const runningButton = $("btn-running");
if (runningButton) {
  runningButton.addEventListener("click", () => {
    const strip = $("running-strip");
    if (strip) strip.classList.toggle("hidden");
  });
}

// A game can also exit on its own, so the strip is polled rather than only
// refreshed when the launcher does something.
setInterval(() => {
  try {
    refreshRunning().catch(() => {});
  } catch {
    // Never let the poll be the reason something else stops working
  }
}, 3000);

// ---------------- crash analysis ----------------

/**
 * Sends this instance's newest crash report to mclo.gs and shows what it found.
 *
 * The log goes to a third party, which is the whole point - their analyser is
 * what turns a wall of stack traces into a sentence - but it is worth being
 * plain about, so the panel says where the log went and links to it.
 */
async function analyseCrash() {
  var panel = $("crash-report");
  var button = $("btn-crash-analyse");
  if (!panel || !consoleInstanceId) return;

  panel.classList.remove("hidden");
  panel.innerHTML = '<div class="crash-busy">' + t("crash_working") + "</div>";
  if (button) button.disabled = true;

  try {
    var report = await invoke("analyse_crash", { id: consoleInstanceId });
    renderCrashReport(report);
  } catch (e) {
    panel.innerHTML =
      '<div class="crash-head"><b>' + t("crash_failed") + "</b></div>" +
      '<div class="crash-note"></div>';
    panel.querySelector(".crash-note").textContent = String(e);
  } finally {
    if (button) button.disabled = false;
  }
}

function renderCrashReport(report) {
  var panel = $("crash-report");
  panel.innerHTML = "";

  var head = document.createElement("div");
  head.className = "crash-head";
  var title = document.createElement("b");
  title.textContent = report.title || t("crash_result");
  head.appendChild(title);

  var src = document.createElement("span");
  src.className = "crash-source";
  src.textContent = report.source;
  head.appendChild(src);

  var link = document.createElement("a");
  link.className = "crash-link";
  link.href = report.url;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = t("crash_open");
  head.appendChild(link);

  var close = document.createElement("button");
  close.className = "crash-close";
  close.textContent = "\u00d7";
  close.addEventListener("click", function () {
    panel.classList.add("hidden");
  });
  head.appendChild(close);

  panel.appendChild(head);

  if (!report.problems || report.problems.length === 0) {
    var none = document.createElement("div");
    none.className = "crash-note";
    // Nothing recognised is genuinely useful to know, and not the same as a
    // failure - it means look at the log yourself, or share the link.
    none.textContent = t("crash_none");
    panel.appendChild(none);
  }

  (report.problems || []).forEach(function (problem) {
    var item = document.createElement("div");
    item.className = "crash-item";

    var msg = document.createElement("div");
    msg.className = "crash-msg";
    msg.textContent = problem.message;
    item.appendChild(msg);

    if (problem.excerpt) {
      var code = document.createElement("code");
      code.className = "crash-excerpt";
      code.textContent = problem.excerpt;
      item.appendChild(code);
    }

    (problem.solutions || []).forEach(function (solution) {
      var fix = document.createElement("div");
      fix.className = "crash-fix";
      fix.textContent = solution;
      item.appendChild(fix);
    });

    panel.appendChild(item);
  });

  if (report.information && report.information.length) {
    var info = document.createElement("div");
    info.className = "crash-info";
    info.textContent = report.information.slice(0, 6).join("  ·  ");
    panel.appendChild(info);
  }
}

var crashButton = $("btn-crash-analyse");
if (crashButton) crashButton.addEventListener("click", analyseCrash);

// ---------------- live console ----------------
let consoleInstanceId = null;
const MAX_CONSOLE_LINES = 2000;

function openConsole(inst) {
  consoleInstanceId = inst.id;
  $("console-instance").textContent = inst.name;
  $("console-output").innerHTML = "";
  $("console-backdrop").classList.remove("hidden");
  $("btn-console-kill").disabled = false;
}

function closeConsole() {
  $("console-backdrop").classList.add("hidden");
  consoleInstanceId = null;
}

function appendConsoleLine(text, kind = "") {
  const out = $("console-output");
  const line = document.createElement("div");
  line.className = "console-line " + kind;
  line.textContent = text;
  out.appendChild(line);

  // Keep the DOM from growing without bound during long sessions
  while (out.childElementCount > MAX_CONSOLE_LINES) {
    out.removeChild(out.firstChild);
  }
  if ($("console-autoscroll").checked) {
    out.scrollTop = out.scrollHeight;
  }
}

listen("game://log", (event) => {
  const p = event.payload;
  if (!consoleInstanceId || p.instance_id !== consoleInstanceId) return;
  appendConsoleLine(p.line, p.error ? "err" : "");
});

/** Instances the player stopped with the kill button - that exit is no crash. */
const killedByUser = new Set();

// Said wherever you are, not only with the console open: a game that just
// vanished - minimised, say, and never came back - otherwise leaves nothing
// behind but a closed window and no idea what to send anyone.
// A start asked for from inside the game (the mod's Accounts screen)
listen("ingame-launch", async (event) => {
  const { name, error } = event.payload || {};
  if (error) {
    setStatus("global-status", t("ingame_launch_failed", { name: name || "?", error }), "error");
  } else {
    setStatus("global-status", t("ingame_launch_done", { name: name || "?" }), "success");
  }
  await refreshRunning();
});

listen("game://exit", (event) => {
  const p = event.payload;
  // The source may just have handed its settings to the shared folder
  renderSync();
  const killed = killedByUser.delete(p.instance_id);
  if (p.code != null && p.code !== 0 && !killed) {
    setStatus("global-status", t("game_crashed", { code: p.code }), "error");
  }
});

listen("game://exit", (event) => {
  const p = event.payload;
  if (!consoleInstanceId || p.instance_id !== consoleInstanceId) return;
  appendConsoleLine(t("console_exited", { code: p.code }), "info");
  // Another copy of the same instance may still be running
  invoke("is_running", { id: p.instance_id })
    .then((running) => { $("btn-console-kill").disabled = !running; })
    .catch(() => { $("btn-console-kill").disabled = true; });
});

$("btn-console-close").addEventListener("click", closeConsole);

$("btn-console-clear").addEventListener("click", () => {
  $("console-output").innerHTML = "";
});

$("btn-console-kill").addEventListener("click", async () => {
  if (!consoleInstanceId) return;
  try {
    killedByUser.add(consoleInstanceId);
    await invoke("kill_instance", { id: consoleInstanceId });
    appendConsoleLine(t("console_killed"), "info");
    $("btn-console-kill").disabled = true;
  } catch (e) {
    appendConsoleLine(String(e), "err");
  }
});

// ---------------- instance export ----------------
//
// The tree is loaded a folder at a time. What is ticked is kept as decisions:
// a path set on or off, inherited by everything below it until something
// below says otherwise. Ticking a folder clears the decisions inside it, so
// "this folder" always means all of it.
const exportState = {
  inst: null,
  children: new Map(), // folder path ("" for the root) -> nodes
  open: new Set(),
  decisions: new Map(),
  defaults: new Map(), // top-level name -> default_on
  busy: false,
};

function humanBytes(n) {
  if (n < 1024) return n + " B";
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return (v >= 10 ? v.toFixed(0) : v.toFixed(1)) + " " + units[i];
}

function exportDecided(path) {
  let p = path;
  for (;;) {
    if (exportState.decisions.has(p)) return exportState.decisions.get(p);
    const cut = p.lastIndexOf("/");
    if (cut < 0) break;
    p = p.slice(0, cut);
  }
  return exportState.defaults.get(path.split("/")[0]) === true;
}

function exportMixedBelow(path) {
  const own = exportDecided(path);
  for (const [key, value] of exportState.decisions) {
    if (key.startsWith(path + "/") && value !== own) return true;
  }
  return false;
}

function exportSet(path, on) {
  for (const key of [...exportState.decisions.keys()]) {
    if (key.startsWith(path + "/")) exportState.decisions.delete(key);
  }
  exportState.decisions.set(path, on);
}

/// What goes to the backend: whole folders where nothing inside differs,
/// single entries where something does.
function exportPicks(parent = "") {
  const picks = [];
  let files = 0;
  let size = 0;
  for (const node of exportState.children.get(parent) || []) {
    if (node.is_dir && exportMixedBelow(node.path) && exportState.children.has(node.path)) {
      const inner = exportPicks(node.path);
      picks.push(...inner.picks);
      files += inner.files;
      size += inner.size;
    } else if (exportDecided(node.path)) {
      picks.push(node.path);
      files += 1;
      size += node.size;
    }
  }
  return { picks, files, size };
}

async function exportLoad(path) {
  if (exportState.children.has(path)) return;
  const nodes = await invoke("export_list", { id: exportState.inst.id, path });
  exportState.children.set(path, nodes);
  if (path === "") {
    exportState.defaults = new Map(nodes.map((n) => [n.name, n.default_on]));
  }
}

function renderExportTree() {
  const tree = $("export-tree");
  const scroll = tree.scrollTop;
  tree.innerHTML = "";

  const addRows = (parent, depth) => {
    const nodes = exportState.children.get(parent) || [];
    if (nodes.length === 0 && parent !== "") {
      const empty = document.createElement("div");
      empty.className = "export-row empty";
      empty.style.paddingLeft = 12 + depth * 18 + "px";
      empty.textContent = t("export_empty_dir");
      tree.appendChild(empty);
      return;
    }
    for (const node of nodes) {
      const row = document.createElement("div");
      row.className = "export-row" + (node.is_dir ? " dir" : "");
      row.style.paddingLeft = 12 + depth * 18 + "px";

      const twisty = document.createElement("button");
      twisty.className = "export-twisty";
      if (node.is_dir) {
        twisty.textContent = exportState.open.has(node.path) ? "\u25BE" : "\u25B8";
        twisty.onclick = async () => {
          if (exportState.open.has(node.path)) {
            exportState.open.delete(node.path);
          } else {
            await exportLoad(node.path);
            exportState.open.add(node.path);
          }
          renderExportTree();
        };
      } else {
        twisty.disabled = true;
      }

      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = exportDecided(node.path);
      box.indeterminate = node.is_dir && exportMixedBelow(node.path);
      box.onchange = () => {
        exportSet(node.path, box.checked);
        renderExportTree();
      };

      const name = document.createElement("span");
      name.className = "export-name";
      name.textContent = node.name;
      name.onclick = () => box.click();

      const size = document.createElement("span");
      size.className = "export-size";
      size.textContent = humanBytes(node.size);

      row.append(twisty, box, name, size);
      tree.appendChild(row);

      if (node.is_dir && exportState.open.has(node.path)) addRows(node.path, depth + 1);
    }
  };
  addRows("", 0);
  tree.scrollTop = scroll;

  const { picks, size } = exportPicks();
  $("export-summary").textContent = t("export_summary", { files: picks.length, size: humanBytes(size) });
}

async function openExportModal(inst) {
  exportState.inst = inst;
  exportState.children = new Map();
  exportState.open = new Set();
  exportState.decisions = new Map();
  exportState.busy = false;

  const loader = inst.loader === "vanilla" ? "Vanilla" : inst.loader.charAt(0).toUpperCase() + inst.loader.slice(1);
  $("export-sub").textContent = t("export_sub", { name: inst.name, mc: inst.mc_version, loader });
  setStatus("export-status", "");
  $("btn-confirm-export").disabled = false;
  $("export-tree").innerHTML = "";
  $("export-backdrop").classList.remove("hidden");

  try {
    await exportLoad("");
    renderExportTree();
  } catch (e) {
    setStatus("export-status", String(e), "error");
  }
}

function closeExportModal() {
  if (exportState.busy) return;
  $("export-backdrop").classList.add("hidden");
}

$("btn-cancel-export").addEventListener("click", closeExportModal);

$("btn-export-all").addEventListener("click", () => {
  exportState.decisions = new Map();
  for (const node of exportState.children.get("") || []) exportState.decisions.set(node.path, true);
  renderExportTree();
});
$("btn-export-none").addEventListener("click", () => {
  exportState.decisions = new Map();
  for (const node of exportState.children.get("") || []) exportState.decisions.set(node.path, false);
  renderExportTree();
});
$("btn-export-default").addEventListener("click", () => {
  exportState.decisions = new Map();
  renderExportTree();
});

$("btn-confirm-export").addEventListener("click", async () => {
  const inst = exportState.inst;
  if (!inst || exportState.busy) return;
  const { picks } = exportPicks();
  if (picks.length === 0) {
    setStatus("export-status", t("export_nothing"), "error");
    return;
  }
  const format = document.querySelector('input[name="export-format"]:checked').value;
  const safeName = inst.name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "instance";

  const dest = await save({
    title: t("export_choose"),
    defaultPath: `${safeName}.${format}`,
    filters: [{ name: format === "spc" ? "Space Client" : "Modrinth", extensions: [format] }],
  });
  if (!dest) return;

  exportState.busy = true;
  $("btn-confirm-export").disabled = true;
  setStatus("export-status", t("export_running"));
  try {
    const report = await invoke("export_instance", { id: inst.id, paths: picks, format, dest });
    setStatus(
      "export-status",
      t("export_done", { path: report.path, files: report.files, linked: report.linked }),
      "success"
    );
  } catch (e) {
    setStatus("export-status", String(e), "error");
  } finally {
    exportState.busy = false;
    $("btn-confirm-export").disabled = false;
  }
});

// ---------------- modpack import ----------------
const PACK_EXTENSIONS = ["spc", "mrpack", "noriskpack", "nrc", "zip"];

// The import dialog: what the pack holds (modpack_preview), where it goes
// (a new instance or one the player has) and which of it.
const pack = { path: "", preview: null, picked: new Set(), kind: "all", query: "" };

function packEntriesShown() {
  const q = pack.query.trim().toLowerCase();
  return (pack.preview?.entries || []).filter((e) =>
    (pack.kind === "all" || e.kind === pack.kind) && (!q || e.name.toLowerCase().includes(q))
  );
}

function renderPackEntries() {
  const list = $("pack-entries");
  list.innerHTML = "";
  for (const e of packEntriesShown()) {
    const row = document.createElement("label");
    row.className = "pack-entry" + (pack.picked.has(e.key) ? " on" : "");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = pack.picked.has(e.key);
    box.addEventListener("change", () => {
      if (box.checked) pack.picked.add(e.key); else pack.picked.delete(e.key);
      row.classList.toggle("on", box.checked);
      updatePackCount();
    });
    const name = document.createElement("span");
    name.className = "pack-entry-name";
    name.textContent = e.name;
    const kind = document.createElement("span");
    kind.className = "pack-entry-kind";
    kind.textContent = t("pack_kind_" + (["mod", "resourcepack", "shader"].includes(e.kind) ? e.kind : "all"))
      + (e.bundled ? " · " + t("pack_bundled") : "");
    row.append(box, name, kind);
    list.append(row);
  }
  updatePackCount();
}

function updatePackCount() {
  const total = pack.preview?.entries.length || 0;
  $("pack-count").textContent = t("pack_count", { n: pack.picked.size, total });
}

function updatePackTarget() {
  const id = $("pack-target").value;
  const existing = !!id;
  const p = pack.preview;
  $("pack-settings-row").classList.toggle("hidden", !existing || !p || p.settings_files === 0);
  $("pack-settings-label").textContent = t("pack_settings_label", { n: p?.settings_files || 0 });
  const inst = instances.find((i) => i.id === id);
  if (inst && p && (inst.mc_version !== p.mc_version || (p.loader !== "vanilla" && inst.loader !== p.loader))) {
    setStatus("pack-status", t("pack_mismatch", {
      pack: `${p.loader} ${p.mc_version}`, inst: `${inst.loader} ${inst.mc_version}`,
    }), "error");
  } else {
    setStatus("pack-status", "");
  }
}

async function importModpack(archivePath) {
  pack.path = archivePath;
  try {
    pack.preview = await invoke("modpack_preview", { archivePath });
  } catch (e) {
    setStatus("global-status", String(e), "error");
    return;
  }
  const p = pack.preview;
  pack.picked = new Set(p.entries.map((e) => e.key));
  pack.kind = "all";
  pack.query = "";
  $("pack-search").value = "";
  $("pack-kinds").querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c.dataset.kind === "all"));
  $("pack-name").textContent = p.name || archivePath.split(/[\\/]/).pop();
  $("pack-meta").textContent = t("pack_meta", { mc: p.mc_version || "?", loader: p.loader, total: p.entries.length });

  // Where it can go: a new instance, or any Java instance (a Space Client
  // pack is a whole instance and only ever becomes a new one)
  const target = $("pack-target");
  target.innerHTML = "";
  const fresh = document.createElement("option");
  fresh.value = "";
  fresh.textContent = t("pack_new_instance");
  target.append(fresh);
  if (p.selectable) {
    for (const inst of instances.filter((i) => !["horizon", "bedrock"].includes(i.loader))) {
      const o = document.createElement("option");
      o.value = inst.id;
      o.textContent = `${inst.name} (${inst.loader} ${inst.mc_version})`;
      target.append(o);
    }
  }
  target.value = "";
  $("pack-settings").checked = false;
  $("pack-pick").classList.toggle("hidden", !p.selectable || p.entries.length === 0);
  $("pack-whole").classList.toggle("hidden", p.selectable);
  updatePackTarget();
  renderPackEntries();
  $("pack-backdrop").classList.remove("hidden");
}

function closePackDialog() {
  $("pack-backdrop").classList.add("hidden");
}

$("pack-target").addEventListener("change", updatePackTarget);
$("pack-cancel").addEventListener("click", closePackDialog);
$("pack-search").addEventListener("input", (e) => { pack.query = e.target.value; renderPackEntries(); });
$("pack-kinds").querySelectorAll(".chip").forEach((chip) => chip.addEventListener("click", () => {
  pack.kind = chip.dataset.kind;
  $("pack-kinds").querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === chip));
  renderPackEntries();
}));
// "All" and "none" act on what the filter shows, so "only the shaders" is two clicks
$("pack-all").addEventListener("click", () => { packEntriesShown().forEach((e) => pack.picked.add(e.key)); renderPackEntries(); });
$("pack-none").addEventListener("click", () => { packEntriesShown().forEach((e) => pack.picked.delete(e.key)); renderPackEntries(); });

$("pack-import").addEventListener("click", async () => {
  const p = pack.preview;
  if (!p) return;
  const targetId = $("pack-target").value;
  const everything = !p.selectable || pack.picked.size === p.entries.length;
  if (!everything && pack.picked.size === 0 && !(targetId === "" || $("pack-settings").checked)) {
    setStatus("pack-status", t("pack_nothing"), "error");
    return;
  }
  closePackDialog();
  const fileName = pack.path.split(/[\\/]/).pop();
  setStatus("global-status", t("import_running", { name: fileName }));
  $("progress-wrap").classList.remove("hidden");

  try {
    const clientModBox = $("import-client-mod");
    const cosmeticaBox = $("import-cosmetica");
    const result = await invoke("import_modpack", {
      archivePath: pack.path,
      parentPath: "",
      installClientMod: clientModBox ? clientModBox.checked : true,
      installCosmetica: cosmeticaBox ? cosmeticaBox.checked : false,
      targetInstance: targetId || null,
      selected: everything ? null : [...pack.picked],
      withSettings: $("pack-settings").checked,
    });

    await refreshInstances();

    if (result.note) {
      setStatus(
        "global-status",
        t("import_partial", { name: result.instance.name }) + " " + result.note,
        "error"
      );
    } else if (targetId) {
      setStatus("global-status", t("pack_added", {
        n: everything ? p.entries.length : pack.picked.size, pack: p.name, name: result.instance.name,
      }), "success");
    } else {
      setStatus("global-status", t("import_done", { name: result.instance.name }), "success");
    }

    // A new instance still needs its loader profile built; an existing one has it
    if (!targetId) await installInstance(result.instance);
  } catch (e) {
    setStatus("global-status", String(e), "error");
  } finally {
    $("progress-wrap").classList.add("hidden");
  }
});

$("btn-import-modpack").addEventListener("click", async () => {
  const selected = await open({
    multiple: false,
    title: t("import_choose"),
    filters: [{ name: "Modpack", extensions: PACK_EXTENSIONS }],
  });
  if (selected) importModpack(selected);
});

// Native drag and drop: the webview reports real file paths, which is what the
// Rust side needs - a browser File object would not carry one.
(async () => {
  try {
    const webview = window.__TAURI__.webview.getCurrentWebview();
    const zone = $("drop-zone");

    await webview.onDragDropEvent((event) => {
      const type = event.payload.type;

      if (type === "over" || type === "enter") {
        zone.classList.add("active");
        $("skin-drop-zone").classList.add("active");
        return;
      }
      if (type === "leave") {
        zone.classList.remove("active");
        $("skin-drop-zone").classList.remove("active");
        return;
      }
      if (type === "drop") {
        zone.classList.remove("active");
        $("skin-drop-zone").classList.remove("active");
        const paths = event.payload.paths || [];
        // A dropped .png is a skin; anything archive-shaped is a modpack.
        const skins = paths.filter((p) => p.toLowerCase().endsWith(".png"));
        if (skins.length > 1) {
          showView("skin");
          addSkinFiles(skins);
          return;
        }
        if (skins.length === 1) {
          showView("skin");
          uploadSkinFile(skins[0]);
          return;
        }

        const pack = paths.find((p) =>
          PACK_EXTENSIONS.some((ext) => p.toLowerCase().endsWith("." + ext))
        );
        if (pack) importModpack(pack);
      }
    });
  } catch (e) {
    // Drag and drop is a convenience - the button always works.
    console.warn("Drag and drop unavailable:", e);
  }
})();

// ---------------- loader versions ----------------
/// Fills a <select> with the loader builds available for a Minecraft version.
/// The first entry always means "let the launcher pick the newest stable one".
async function fillLoaderVersions(selectId, loader, mcVersion, preselect = "") {
  const select = $(selectId);
  select.innerHTML = "";

  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = t("loader_auto");
  select.appendChild(auto);

  if (!loader || loader === "vanilla" || loader === "horizon" || !mcVersion) return;

  const loading = document.createElement("option");
  loading.textContent = t("loader_loading");
  loading.disabled = true;
  select.appendChild(loading);
  select.value = "";

  try {
    const versions = await invoke("list_loaders", {
      loaderName: loader,
      mcVersion: mcVersion,
    });
    select.innerHTML = "";
    select.appendChild(auto);

    if (versions.length === 0) {
      const none = document.createElement("option");
      none.textContent = t("loader_none");
      none.disabled = true;
      select.appendChild(none);
      return;
    }

    versions.forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v.version;
      opt.textContent = v.stable ? v.version : `${v.version} (beta)`;
      select.appendChild(opt);
    });

    if (preselect && versions.some((v) => v.version === preselect)) {
      select.value = preselect;
    }
  } catch (e) {
    select.innerHTML = "";
    select.appendChild(auto);
    const err = document.createElement("option");
    err.textContent = t("loader_none");
    err.disabled = true;
    select.appendChild(err);
  }
}

function toggleLoaderVersionField(fieldId, loader) {
  // Horizon has no loader versions: it is its own game
  $(fieldId).classList.toggle("hidden", !loader || loader === "vanilla" || loader === "horizon");
}

// ---------------- edit instance ----------------
let editingInstance = null;

async function openEditModal(inst) {
  editingInstance = inst;
  $("edit-name").value = inst.name;
  $("edit-mc").value = `${inst.mc_version} — ${inst.loader}`;
  $("edit-ram").value = inst.ram_mb;
  $("edit-ram-value").textContent = inst.ram_mb + " MB";
  setStatus("edit-status", "");

  toggleLoaderVersionField("edit-loader-version-field", inst.loader);

  // The companion mod is a Fabric mod; Forge and NeoForge cannot load it.
  const modSupported = ["fabric", "quilt", "horizon"].includes(inst.loader);
  $("edit-clientmod-field").classList.toggle("hidden", !modSupported);
  $("edit-client-mod").checked = inst.install_client_mod !== false;
  $("edit-mineos").checked = inst.install_mineos === true;
  $("edit-backdrop").classList.remove("hidden");

  fillUpgradeVersions(inst);

  await fillLoaderVersions(
    "edit-loader-version",
    inst.loader,
    inst.mc_version,
    inst.loader_version
  );
}

/* ---------------- change Minecraft version ---------------- */

/** Releases to move to, newest first, with the instance's own one selected. */
function fillUpgradeVersions(inst) {
  const select = $("edit-upgrade-version");
  select.innerHTML = "";
  allVersions
    .filter((v) => v.type === "release" || v.id === inst.mc_version)
    .forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.id === inst.mc_version ? `${v.id} (${t("upgrade_current")})` : v.id;
      select.appendChild(opt);
    });
  select.value = inst.mc_version;
  resetUpgradeButton();
}

let upgradeArmed = null;

function resetUpgradeButton() {
  upgradeArmed = null;
  $("btn-upgrade-version").textContent = t("upgrade_btn");
}

$("edit-upgrade-version").addEventListener("change", resetUpgradeButton);

$("btn-upgrade-version").addEventListener("click", async () => {
  if (!editingInstance) return;
  const target = $("edit-upgrade-version").value;
  if (!target || target === editingInstance.mc_version) {
    setStatus("edit-status", t("upgrade_same"), "error");
    return;
  }
  // Two clicks: the first says what will happen, the second does it
  if (upgradeArmed !== target) {
    upgradeArmed = target;
    $("btn-upgrade-version").textContent = t("upgrade_confirm", { v: target });
    return;
  }

  const inst = editingInstance;
  resetUpgradeButton();
  $("btn-upgrade-version").disabled = true;
  setStatus("edit-status", t("upgrade_running", { v: target }));
  try {
    const result = await invoke("change_instance_version", { id: inst.id, mcVersion: target });
    $("edit-backdrop").classList.add("hidden");
    editingInstance = null;
    await refreshInstances();
    setStatus(
      "global-status",
      t("upgrade_done", {
        v: target,
        worlds: result.backed_up,
        updated: result.mods.updated.length,
        parked: result.mods.parked.length,
      }),
      "success"
    );
  } catch (e) {
    setStatus("edit-status", String(e), "error");
  } finally {
    $("btn-upgrade-version").disabled = false;
  }
});

$("edit-ram").addEventListener("input", (e) => {
  $("edit-ram-value").textContent = e.target.value + " MB";
});

$("btn-cancel-edit").addEventListener("click", () => {
  $("edit-backdrop").classList.add("hidden");
  editingInstance = null;
});

$("btn-confirm-edit").addEventListener("click", async () => {
  if (!editingInstance) return;
  try {
    const result = await invoke("update_instance", {
      id: editingInstance.id,
      name: $("edit-name").value.trim(),
      ramMb: parseInt($("edit-ram").value, 10),
      loaderVersion: $("edit-loader-version").value,
      installClientMod: $("edit-client-mod").checked,
      installMineos: $("edit-mineos").checked,
    });

    $("edit-backdrop").classList.add("hidden");
    await refreshInstances();
    setStatus("global-status", t("edit_saved"), "success");

    // A new loader version means the profile has to be rebuilt.
    if (result.needs_reinstall) {
      await installInstance(result.instance);
    }
    editingInstance = null;
  } catch (e) {
    setStatus("edit-status", String(e), "error");
  }
});

// ---------------- create instance modal ----------------
function renderVersionOptions() {
  const showAll = $("new-snapshots").checked;
  const select = $("new-version");
  const previous = select.value;
  select.innerHTML = "";

  allVersions
    // NOTE: serde serialises this field as "type", not "kind"
    .filter((v) => (showAll ? true : v.type === "release"))
    .forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.type === "release" ? v.id : `${v.id} (${v.type})`;
      select.appendChild(opt);
    });

  if (previous && [...select.options].some((o) => o.value === previous)) {
    select.value = previous;
  }
}

$("new-snapshots").addEventListener("change", () => {
  renderVersionOptions();
  updateHudCompatNote();
});


/// The release series and loaders the mod has builds for. Known ones first,
/// then replaced by what the newest mod release actually carries - so a new
/// Minecraft version is supported here the day the mod has a build for it,
/// without a launcher update. Quilt takes the Fabric build.
let HUD_BUILDS = ["1.21.11", "26.1", "26.2", "26.3"]
  .flatMap((mc) => ["fabric", "neoforge", "forge"].map((loader) => [mc, loader]));

async function refreshModBuilds() {
  try {
    const builds = await invoke("mod_builds");
    if (Array.isArray(builds) && builds.length) HUD_BUILDS = builds;
  } catch {
    // Offline: the list above stands
  }
  updateHudCompatNote();
}

function modSupports(version, loader) {
  const flavour = loader === "quilt" ? "fabric" : loader;
  return HUD_BUILDS.some(([mc, l]) => l === flavour && (version === mc || version.startsWith(mc + ".")));
}

function updateHudCompatNote() {
  const note = $("hud-compat-note");
  const version = $("new-version").value;
  const loader = $("new-loader").value;
  if (!version || !loader) {
    note.classList.add("hidden");
    return;
  }

  if (loader === "horizon") {
    note.textContent = t("hud_horizon");
    note.className = "compat-note ok";
    return;
  }

  const supported = modSupports(version, loader);
  const flavour = loader === "quilt" ? "fabric" : loader;
  const versions = HUD_BUILDS.filter(([, l]) => l === flavour).map(([mc]) => mc);
  note.textContent = supported
    ? t("hud_supported")
    : t("hud_unsupported", {
        loader: $("new-loader").selectedOptions[0]?.textContent || loader,
        versions: versions.length ? versions.join(", ") : "—",
      });
  note.className = "compat-note " + (supported ? "ok" : "warn");
}

/// Horizon plays 26.3 and nothing else: picking it pins the version.
function pinHorizonVersion() {
  const horizon = $("new-loader").value === "horizon";
  const select = $("new-version");
  if (horizon) {
    if (![...select.options].some((o) => o.value === "26.3")) {
      const option = document.createElement("option");
      option.value = option.textContent = "26.3";
      select.appendChild(option);
    }
    select.value = "26.3";
  }
  select.disabled = horizon;
}

async function refreshNewLoaderVersions() {
  pinHorizonVersion();
  const loader = $("new-loader").value;
  toggleLoaderVersionField("new-loader-version-field", loader);
  await fillLoaderVersions("new-loader-version", loader, $("new-version").value);
  updateHudCompatNote();
}

$("new-loader").addEventListener("change", refreshNewLoaderVersions);
$("new-version").addEventListener("change", refreshNewLoaderVersions);

$("btn-new-instance").addEventListener("click", () => {
  refreshModBuilds();
  $("new-name").value = "";
  $("new-path").value = "";
  $("new-ram").value = config?.max_ram_mb ?? 4096;
  $("new-ram-value").textContent = $("new-ram").value + " MB";
  const cosmeticaBox = $("new-cosmetica");
  if (cosmeticaBox) cosmeticaBox.checked = true;
  const clientModBox = $("new-client-mod");
  if (clientModBox) clientModBox.checked = true;
  if ($("new-mineos")) $("new-mineos").checked = false;
  setStatus("create-status", "");
  $("modal-backdrop").classList.remove("hidden");
  refreshNewLoaderVersions();
  // Only offered where Horizon has a build
  invoke("horizon_supported")
    .then((ok) => {
      const option = $("new-loader").querySelector('option[value="horizon"]');
      if (option) option.hidden = option.disabled = !ok;
    })
    .catch(() => {});
});

$("btn-cancel-create").addEventListener("click", () => {
  $("modal-backdrop").classList.add("hidden");
});

$("new-ram").addEventListener("input", (e) => {
  $("new-ram-value").textContent = e.target.value + " MB";
});

$("btn-pick-instance-path").addEventListener("click", async () => {
  const selected = await open({ directory: true, multiple: false });
  if (selected) $("new-path").value = selected;
});

$("btn-confirm-create").addEventListener("click", async () => {
  const name = $("new-name").value.trim();
  if (!name) {
    setStatus("create-status", t("field_name"), "error");
    return;
  }
  try {
    const clientModBox = $("new-client-mod");
    const inst = await invoke("create_instance", {
      name,
      mcVersion: $("new-version").value,
      loaderName: $("new-loader").value,
      loaderVersion: $("new-loader-version").value,
      ramMb: parseInt($("new-ram").value, 10),
      parentPath: $("new-path").value,
      installClientMod: clientModBox ? clientModBox.checked : true,
      installMineos: $("new-mineos") ? $("new-mineos").checked : false,
    });
    const cosmeticaBox = $("new-cosmetica");
    const wantsCosmetica = cosmeticaBox ? cosmeticaBox.checked : false;

    $("modal-backdrop").classList.add("hidden");
    await refreshInstances();
    await installInstance(inst);

    // After the instance itself, so the mods folder exists and the loader is
    // known. Vanilla instances are skipped rather than failed: there is nowhere
    // for a mod to go, and refusing to create the instance over a checkbox
    // would be a poor trade.
    if (wantsCosmetica && !["vanilla", "horizon"].includes($("new-loader").value)) {
      await installCosmetica(inst);
    }
  } catch (e) {
    setStatus("create-status", String(e), "error");
  }
});

// ---------------- account ----------------
function renderAccount() {
  renderHome();
  refreshHomeSkin();
  // Der Hinzufuegen-Block bleibt immer stehen. Er wurde versteckt, sobald ein
  // Konto angemeldet war - und damit gab es keinen Knopf mehr fuer ein
  // zweites. Mit Konto heisst er nur anders.
  const hasAny = Boolean(account) || accounts.length > 0;
  $("account-signed-out").classList.remove("hidden");
  $("add-account-title").classList.toggle("hidden", !hasAny);
  $("btn-signin").textContent = t(hasAny ? "btn_add_microsoft" : "btn_signin");
  $("btn-signout").textContent = t("btn_signout_this");

  if (account) {
    $("account-signed-in").classList.remove("hidden");
    $("account-username").textContent = account.username;
    $("account-name").textContent = account.username;
    introGreeting(account.username);
    $("account-badge").classList.toggle("hidden", !account.offline);

    // Offline profiles have no Mojang skin to look up
    if (account.offline) {
      $("account-skin").removeAttribute("src");
      $("chip-avatar").removeAttribute("src");
      $("account-skin").classList.add("placeholder");
      $("account-dot").classList.remove("online");
      $("account-dot").classList.add("offline");
    } else {
      $("account-skin").classList.remove("placeholder");
      $("account-skin").src = `https://crafatar.com/avatars/${account.uuid}?size=48&overlay`;
      $("chip-avatar").src = `https://crafatar.com/avatars/${account.uuid}?size=48&overlay`;
      $("account-dot").classList.add("online");
      $("account-dot").classList.remove("offline");
    }
  } else {
    $("account-signed-in").classList.add("hidden");
    $("account-name").textContent = t("not_signed_in");
    introGreeting(null);
    $("account-dot").classList.remove("online", "offline");
    $("account-badge").classList.add("hidden");
  }
}

$("btn-signin").addEventListener("click", async () => {
  setStatus("account-status", "");
  try {
    pendingLogin = await invoke("start_login");
    $("login-url").textContent = pendingLogin.verification_uri;
    $("login-code").textContent = pendingLogin.user_code;
    $("login-flow").classList.remove("hidden");
    $("account-signed-out").classList.add("hidden");

    // Vorher gesagt statt hinterher: wer schon ein Konto hat, landet sonst
    // beim selben wieder, weil Microsoft das Konto des Browsers nimmt
    $("login-private-hint").classList.toggle("hidden", accounts.length === 0);

    // Opens the browser right away so the user only has to paste the code
    shell.open(pendingLogin.verification_uri).catch(() => {});

    const outcome = await invoke("complete_login", { info: pendingLogin });
    account = outcome;
    $("login-flow").classList.add("hidden");
    await refreshAccounts();
    renderAccount();
    skinProfile = null;
    loadSkinProfile();

    if (outcome.already_signed_in) {
      setStatus("account-status", t("login_same_account", { name: outcome.username }), "warn");
    } else {
      setStatus("account-status",
        t("login_added", { name: outcome.username, count: outcome.total }), "success");
    }
  } catch (e) {
    $("login-flow").classList.add("hidden");
    $("account-signed-out").classList.remove("hidden");
    setStatus("account-status", String(e), "error");
  }
});

$("btn-offline-login").addEventListener("click", async () => {
  const name = $("offline-username").value.trim();
  setStatus("account-status", "");
  try {
    account = await invoke("login_offline", { username: name });
    $("offline-username").value = "";
    await refreshAccounts();
    renderAccount();
    setStatus("account-status", t("login_success"), "success");
  } catch (e) {
    setStatus("account-status", String(e), "error");
  }
});

$("offline-username").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("btn-offline-login").click();
});

$("btn-open-browser").addEventListener("click", () => {
  if (pendingLogin) shell.open(pendingLogin.verification_uri).catch(() => {});
});

$("btn-copy-code").addEventListener("click", async () => {
  if (!pendingLogin) return;
  try {
    await navigator.clipboard.writeText(pendingLogin.user_code);
    setStatus("account-status", t("copied"), "success");
  } catch {}
});

$("btn-signout").addEventListener("click", async () => {
  // Nur das Konto, das gerade benutzt wird. Frueher wurden hier alle
  // geloescht - "abmelden und mit dem anderen anmelden" hat so jedes Mal das
  // erste Konto gekostet.
  account = await invoke("logout");
  skinProfile = null;
  // Die letzte Meldung zaehlte noch die Konten von vorher
  setStatus("account-status", "");
  await refreshAccounts();
  renderAccount();
  renderSkinView();
  if (account) loadSkinProfile();
});

$("btn-copy-url").addEventListener("click", async () => {
  if (!pendingLogin) return;
  try {
    await navigator.clipboard.writeText(pendingLogin.verification_uri);
    setStatus("account-status", t("link_copied"), "success");
  } catch {}
});


// ---------------- mods (Modrinth) ----------------
let installedCache = [];
let availableUpdates = [];
let currentType = "mod";
let selectedCategories = [];

// Modrinth's official tag lists per project type. There is no "pvp" category
// on Modrinth - typing "pvp" into the search box is the way to find those.
const CATEGORIES = {
  mod: [
    "adventure", "cursed", "decoration", "economy", "equipment", "food",
    "game-mechanics", "library", "magic", "management", "minigame", "mobs",
    "optimization", "social", "storage", "technology", "transportation",
    "utility", "worldgen",
  ],
  resourcepack: [
    "8x-", "16x", "32x", "48x", "64x", "128x", "256x", "512x+",
    "audio", "blocks", "combat", "decoration", "entities", "fonts", "gui",
    "items", "locale", "modded", "models", "realistic", "simplistic",
    "themed", "tweaks", "vanilla-like",
  ],
  shader: [
    "atmosphere", "bloom", "cartoon", "colored-lighting", "fantasy",
    "foliage", "path-tracing", "pbr", "realistic", "reflections",
    "semi-realistic", "shadows", "vanilla-like", "potato", "low", "medium",
    "high", "screenshot",
  ],
};

function currentModsInstance() {
  const id = $("mods-instance").value;
  return instances.find((i) => i.id === id) || null;
}

function renderModsInstanceOptions() {
  const select = $("mods-instance");
  const previous = select.value;
  select.innerHTML = "";
  instances.forEach((inst) => {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = `${inst.name} — ${inst.mc_version} (${inst.loader})`;
    select.appendChild(opt);
  });
  if (previous && instances.some((i) => i.id === previous)) select.value = previous;
  updateModsPanel();
}

function updateModsPanel() {
  const inst = currentModsInstance();
  const warning = $("mods-warning");
  const panel = $("mods-panel");

  if (!inst) {
    warning.textContent = t("mods_no_instance");
    warning.classList.remove("hidden");
    panel.classList.add("hidden");
    return;
  }
  // Vanilla instances can still take resource packs, just not mods.
  if (inst.loader === "vanilla" && currentType === "mod") {
    warning.textContent = t("mods_vanilla_warning");
    warning.classList.remove("hidden");
    panel.classList.add("hidden");
    return;
  }
  warning.classList.add("hidden");
  panel.classList.remove("hidden");
  renderCategoryChips();
  updateTypeNote();
  loadInstalledMods();
  searchMods();
}

function updateTypeNote() {
  const note = $("type-note");
  if (currentType === "shader") note.textContent = t("shader_note");
  else if (currentType === "resourcepack") note.textContent = t("packs_note");
  else note.textContent = "";
}

function renderCategoryChips() {
  const row = $("category-chips");
  row.innerHTML = "";

  const all = document.createElement("button");
  all.className = "chip" + (selectedCategories.length === 0 ? " active" : "");
  all.textContent = t("cat_all");
  all.onclick = () => {
    selectedCategories = [];
    renderCategoryChips();
    searchMods();
  };
  row.appendChild(all);

  (CATEGORIES[currentType] || []).forEach((cat) => {
    const chip = document.createElement("button");
    chip.className = "chip" + (selectedCategories.includes(cat) ? " active" : "");
    chip.textContent = cat;
    chip.onclick = () => {
      if (selectedCategories.includes(cat)) {
        selectedCategories = selectedCategories.filter((c) => c !== cat);
      } else {
        selectedCategories.push(cat);
      }
      renderCategoryChips();
      searchMods();
    };
    row.appendChild(chip);
  });
}

// Scoped to its own row. The source buttons above carry their own class now,
// but an unscoped ".type-btn" is what let a click on CurseForge run this
// handler and set currentType to undefined - the search then went out without
// a project type at all.
document.querySelectorAll("#type-row .type-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#type-row .type-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentType = btn.dataset.type;
    selectedCategories = [];
    $("mods-query").value = "";
    updateModsPanel();
  });
});

$("mods-instance").addEventListener("change", () => {
  $("mods-results").innerHTML = "";
  availableUpdates = [];
  $("btn-update-all-mods").classList.add("hidden");
  updateModsPanel();
});

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((x) => x.classList.remove("active"));
    tab.classList.add("active");
    $("tab-" + tab.dataset.tab).classList.add("active");
    if (tab.dataset.tab === "installed") loadInstalledMods();
  });
});

function modCard(data, actions) {
  const card = document.createElement("div");
  card.className = "mod-card";
  card.innerHTML = `
    <img class="mod-icon" alt="" />
    <div class="mod-body">
      <div class="mod-title"></div>
      <div class="mod-desc"></div>
      <div class="mod-meta"></div>
    </div>
  `;
  const icon = card.querySelector(".mod-icon");
  if (data.icon_url) icon.src = data.icon_url;
  else icon.classList.add("placeholder");
  card.querySelector(".mod-title").textContent = data.title;
  card.querySelector(".mod-desc").textContent = data.description || "";
  card.querySelector(".mod-meta").textContent = data.meta || "";
  card.appendChild(actions);
  return card;
}

/// Runs with an empty query too - Modrinth then returns its popular listing,
/// so the browser shows something useful the moment it opens.
async function searchMods() {
  const inst = currentModsInstance();
  if (!inst) return;
  const query = $("mods-query").value.trim();
  const list = $("mods-results");
  list.innerHTML = `<p class="empty-note">${t("loading")}</p>`;
  setStatus("mods-status", "");

  try {
    // CurseForge does not answer without a key and has no category facets, so
    // the two sources take different arguments rather than a shared shape that
    // would have to carry fields one of them ignores.
    const hits = modSource === "curseforge"
      ? await invoke("search_curseforge", {
          query,
          mcVersion: inst.mc_version,
          loader: inst.loader,
          projectType: currentType,
          offset: 0,
        })
      : await invoke("search_mods", {
          query,
          instanceId: inst.id,
          projectType: currentType,
          categories: selectedCategories,
          offset: 0,
        });

    list.innerHTML = "";
    if (hits.length === 0) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent = t("mods_no_results");
      list.appendChild(p);
      return;
    }

    hits.forEach((hit) => {
      const already = installedCache.some((m) => m.project_id === hit.project_id);

      const actions = document.createElement("div");
      actions.className = "mod-actions";

      const addBtn = document.createElement("button");
      addBtn.className = already ? "btn secondary small" : "btn primary small";
      addBtn.textContent = already ? t("btn_added") : t("btn_add");
      addBtn.disabled = already;
      addBtn.onclick = () => addMod(hit, addBtn);
      actions.appendChild(addBtn);

      const verBtn = document.createElement("button");
      verBtn.className = "btn secondary small";
      verBtn.textContent = t("btn_versions");
      verBtn.onclick = () => openVersionPicker(hit);
      actions.appendChild(verBtn);

      list.appendChild(
        modCard(
          {
            title: hit.title,
            description: hit.description,
            icon_url: hit.icon_url,
            meta: `${hit.author} · ${hit.downloads.toLocaleString()} ${t("downloads")}`,
          },
          actions
        )
      );
    });
  } catch (e) {
    list.innerHTML = "";
    setStatus("mods-status", String(e), "error");
  }
}

$("btn-mods-search").addEventListener("click", searchMods);
$("mods-query").addEventListener("keydown", (e) => {
  if (e.key === "Enter") searchMods();
});

// ---------------- version picker ----------------
async function openVersionPicker(hit) {
  const inst = currentModsInstance();
  if (!inst) return;

  $("version-project").textContent = hit.title;
  $("version-list").innerHTML = `<p class="empty-note">${t("versions_loading")}</p>`;
  $("version-backdrop").classList.remove("hidden");

  try {
    const versions = modSource === "curseforge"
      ? await invoke("list_curseforge_files", {
          projectId: hit.project_id,
          mcVersion: inst.mc_version,
          loader: inst.loader,
        })
      : await invoke("list_project_versions", {
          projectId: hit.project_id,
          instanceId: inst.id,
          projectType: currentType,
        });

    const list = $("version-list");
    list.innerHTML = "";

    if (versions.length === 0) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent = t("versions_none");
      list.appendChild(p);
      return;
    }

    versions.forEach((v) => {
      const row = document.createElement("div");
      row.className = "version-row";

      const info = document.createElement("div");
      info.className = "version-info";

      const name = document.createElement("div");
      name.className = "version-name";
      name.textContent = v.version_number;

      const badge = document.createElement("span");
      badge.className = "vtype " + v.version_type;
      badge.textContent = v.version_type;
      name.appendChild(badge);

      const meta = document.createElement("div");
      meta.className = "version-meta";
      const loaderPart = v.loaders.length ? v.loaders.join(", ") + " · " : "";
      meta.textContent = `${loaderPart}${t("version_compat", {
        versions: v.game_versions.join(", "),
      })} · ${v.downloads.toLocaleString()} ${t("downloads")}`;

      info.appendChild(name);
      info.appendChild(meta);
      row.appendChild(info);

      const btn = document.createElement("button");
      btn.className = "btn primary small";
      btn.textContent = t("btn_install_version");
      btn.onclick = async () => {
        btn.disabled = true;
        setStatus("mods-status", t("mods_installing", { name: hit.title }));
        try {
          if (modSource === "curseforge") {
            await invoke("install_curseforge_file", {
              instanceId: inst.id,
              projectId: hit.project_id,
              fileId: v.id,
              projectType: currentType,
              title: hit.title,
              iconUrl: hit.icon_url || "",
            });
          } else {
            await invoke("install_project_version", {
              instanceId: inst.id,
              projectId: hit.project_id,
              versionId: v.id,
              projectType: currentType,
            });
          }
          $("version-backdrop").classList.add("hidden");
          setStatus("mods-status", t("mods_installed_msg", { count: 1 }), "success");
          await loadInstalledMods();
          await searchMods();
        } catch (e) {
          btn.disabled = false;
          setStatus("mods-status", String(e), "error");
        }
      };
      row.appendChild(btn);
      list.appendChild(row);
    });
  } catch (e) {
    $("version-list").innerHTML = "";
    setStatus("mods-status", String(e), "error");
    $("version-backdrop").classList.add("hidden");
  }
}

$("btn-close-versions").addEventListener("click", () => {
  $("version-backdrop").classList.add("hidden");
});

async function addMod(hit, btn) {
  const inst = currentModsInstance();
  if (!inst) return;
  btn.disabled = true;
  setStatus("mods-status", t("mods_installing", { name: hit.title }));
  try {
    const added = await invoke("install_mod", {
      instanceId: inst.id,
      projectId: hit.project_id,
      projectType: currentType,
    });
    btn.textContent = t("btn_added");
    btn.className = "btn secondary small";
    setStatus("mods-status", t("mods_installed_msg", { count: added.length }), "success");
    await loadInstalledMods();
  } catch (e) {
    btn.disabled = false;
    setStatus("mods-status", String(e), "error");
  }
}

/** Free-text filter for the installed list. Kept out of installedCache so the
 *  browse tab still knows about everything that is installed. */
let installedFilter = "";

function renderInstalledMods() {
  const inst = currentModsInstance();
  const list = $("mods-installed-list");
  list.innerHTML = "";

  const needle = installedFilter.trim().toLowerCase();
  const shown = needle
    ? installedCache.filter(
        (m) =>
          m.title.toLowerCase().includes(needle) ||
          m.filename.toLowerCase().includes(needle)
      )
    : installedCache;

  const count = $("mods-installed-count");
  if (count) {
    count.textContent = needle
      ? t("installed_count_filtered", {
          shown: shown.length,
          total: installedCache.length,
        })
      : t("installed_count", { total: installedCache.length });
  }

  if (installedCache.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = t("mods_none_installed");
    list.appendChild(p);
    return;
  }
  if (shown.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = t("mods_no_results");
    list.appendChild(p);
    return;
  }

  shown.forEach((m) => {
    const pending = availableUpdates.find(
      (u) => m.project_id && u.project_id === m.project_id
    );

    const actions = document.createElement("div");
    actions.className = "mod-actions";

    if (pending) {
      const upd = document.createElement("button");
      upd.className = "btn primary small";
      upd.textContent = t("btn_update");
      upd.onclick = () => updateOne(pending, upd);
      actions.appendChild(upd);
    }

    // Disabling renames the file to <name>.disabled, so the loader ignores it
    // while the file - and any config it wrote - stays put.
    const toggle = document.createElement("button");
    toggle.className = "btn secondary small";
    toggle.textContent = m.enabled ? t("btn_disable") : t("btn_enable");
    toggle.onclick = async () => {
      toggle.disabled = true;
      try {
        await invoke("set_mod_enabled", {
          instanceId: inst.id,
          filename: m.filename,
          projectType: currentType,
          enabled: !m.enabled,
        });
        setStatus(
          "mods-status",
          m.enabled
            ? t("mod_disabled", { name: m.title })
            : t("mod_enabled", { name: m.title }),
          "success"
        );
        await loadInstalledMods();
      } catch (e) {
        toggle.disabled = false;
        setStatus("mods-status", String(e), "error");
      }
    };
    actions.appendChild(toggle);

    const btn = document.createElement("button");
    btn.className = "btn danger small";
    btn.textContent = t("btn_remove");
    btn.onclick = async () => {
      btn.disabled = true;
      // The old version had no error handling at all, so a locked jar - the
      // usual case being the game still running on Windows - looked like a
      // dead button.
      try {
        await invoke("remove_mod", {
          instanceId: inst.id,
          filename: m.filename,
          projectType: currentType,
        });
        availableUpdates = availableUpdates.filter(
          (u) => u.project_id !== m.project_id
        );
        setStatus("mods-status", t("mod_removed", { name: m.title }), "success");
        await loadInstalledMods();
        await searchMods();
      } catch (e) {
        btn.disabled = false;
        setStatus("mods-status", String(e), "error");
      }
    };
    actions.appendChild(btn);

    const meta = pending
      ? t("update_arrow", { old: m.version_number, new: pending.new_version })
      : m.version_number === "manual"
      ? t("mods_manual")
      : m.version_number;

    const card = modCard(
      {
        title: m.title,
        description: m.filename,
        icon_url: m.icon_url,
        meta: m.enabled ? meta : `${meta} · ${t("mod_is_disabled")}`,
      },
      actions
    );
    if (pending) card.classList.add("has-update");
    if (!m.enabled) card.classList.add("is-disabled");
    list.appendChild(card);
  });
}

async function loadInstalledMods() {
  const inst = currentModsInstance();
  if (!inst) return;
  try {
    installedCache = await invoke("list_installed_mods", {
      instanceId: inst.id,
      projectType: currentType,
    });
    renderInstalledMods();
  } catch (e) {
    setStatus("mods-status", String(e), "error");
  }
}

$("mods-installed-query").addEventListener("input", (e) => {
  installedFilter = e.target.value;
  renderInstalledMods();
});

$("btn-fix-deps").addEventListener("click", async () => {
  const inst = currentModsInstance();
  if (!inst) return;
  $("btn-fix-deps").disabled = true;
  setStatus("mods-status", t("deps_running"));
  try {
    const added = await invoke("install_missing_dependencies", {
      instanceId: inst.id,
    });
    setStatus(
      "mods-status",
      added.length ? t("deps_added", { count: added.length }) : t("deps_none"),
      "success"
    );
    await loadInstalledMods();
  } catch (e) {
    setStatus("mods-status", String(e), "error");
  } finally {
    $("btn-fix-deps").disabled = false;
  }
});

async function checkModUpdates() {
  const inst = currentModsInstance();
  if (!inst) return;
  setStatus("mods-status", t("mods_checking"));
  try {
    availableUpdates = await invoke("check_mod_updates", { instanceId: inst.id });
    if (availableUpdates.length === 0) {
      setStatus("mods-status", t("mods_no_updates"), "success");
      $("btn-update-all-mods").classList.add("hidden");
    } else {
      setStatus("mods-status", t("mods_updates_found", { count: availableUpdates.length }));
      $("btn-update-all-mods").classList.remove("hidden");
    }
    await loadInstalledMods();
  } catch (e) {
    setStatus("mods-status", String(e), "error");
  }
}

async function updateOne(pending, btn) {
  const inst = currentModsInstance();
  if (!inst) return;
  btn.disabled = true;
  setStatus("mods-status", t("mods_updating", { name: pending.title }));
  try {
    await invoke("update_mod", { instanceId: inst.id, projectId: pending.project_id });
    availableUpdates = availableUpdates.filter((u) => u.project_id !== pending.project_id);
    if (availableUpdates.length === 0) $("btn-update-all-mods").classList.add("hidden");
    setStatus("mods-status", t("mods_updated", { count: 1 }), "success");
    await loadInstalledMods();
  } catch (e) {
    btn.disabled = false;
    setStatus("mods-status", String(e), "error");
  }
}

$("btn-check-mod-updates").addEventListener("click", checkModUpdates);

$("btn-repair-mods").addEventListener("click", async () => {
  const inst = currentModsInstance();
  if (!inst) return;
  $("btn-repair-mods").disabled = true;
  setStatus("mods-status", t("repair_running"));
  try {
    const report = await invoke("repair_instance_mods", { instanceId: inst.id });
    const clean = report.replaced.length === 0 && report.incompatible.length === 0;
    setStatus(
      "mods-status",
      clean
        ? t("repair_clean", { checked: report.checked })
        : t("repair_done", {
            checked: report.checked,
            replaced: report.replaced.length,
            incompatible: report.incompatible.length,
          }),
      report.incompatible.length > 0 ? "error" : "success"
    );
    availableUpdates = [];
    await loadInstalledMods();
  } catch (e) {
    setStatus("mods-status", String(e), "error");
  } finally {
    $("btn-repair-mods").disabled = false;
  }
});

$("btn-update-all-mods").addEventListener("click", async () => {
  const inst = currentModsInstance();
  if (!inst) return;
  $("btn-update-all-mods").disabled = true;
  try {
    const count = await invoke("update_all_mods", { instanceId: inst.id });
    availableUpdates = [];
    $("btn-update-all-mods").classList.add("hidden");
    setStatus("mods-status", t("mods_updated", { count }), "success");
    await loadInstalledMods();
  } catch (e) {
    setStatus("mods-status", String(e), "error");
  } finally {
    $("btn-update-all-mods").disabled = false;
  }
});

// ---------------- appearance ----------------
//
// Picked and saved in one go, without the settings' Save button: a theme is
// judged by looking at it, and a look that reverts on leaving the page would
// make every choice a guess.

/** What each theme's tile shows: its background, the two animation colours and the accent. */
const THEME_LOOK = {
  space: { bg: "#000000", a: "#ffffff", b: "#8a8a98", accent: "#e9e9ef" },
  nebula: { bg: "#05030a", a: "#8b5cf6", b: "#ec4899", accent: "#b794ff" },
  ocean: { bg: "#02070b", a: "#0ea5e9", b: "#2dd4bf", accent: "#4cc9f0" },
  ember: { bg: "#080402", a: "#f97316", b: "#fbbf24", accent: "#ff8a3d" },
  forest: { bg: "#030805", a: "#22c55e", b: "#d9f99d", accent: "#6ee7a0" },
  sakura: { bg: "#0a0508", a: "#f472b6", b: "#fecdd3", accent: "#ff9ec7" },
};

function currentTheme() {
  return THEMES.includes(config?.theme) ? config.theme : "space";
}

function applyAppearance() {
  const theme = currentTheme();
  if (theme === "space") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  setBackground(theme, config?.bg_animation !== false);
}

function renderThemeGrid() {
  const grid = $("theme-grid");
  if (!grid) return;
  grid.innerHTML = "";
  for (const name of THEMES) {
    const look = THEME_LOOK[name];
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "theme-swatch" + (name === currentTheme() ? " active" : "");
    const preview = document.createElement("div");
    preview.className = "theme-preview";
    preview.style.background =
      `radial-gradient(60px 40px at 25% 35%, ${look.a}55, transparent 70%),` +
      `radial-gradient(70px 40px at 75% 70%, ${look.b}44, transparent 70%), ${look.bg}`;
    preview.style.setProperty("--swatch-accent", look.accent);
    const label = document.createElement("span");
    label.textContent = t("theme_" + name);
    tile.append(preview, label);
    tile.onclick = () => saveAppearance(name, $("bg-animation").checked);
    grid.appendChild(tile);
  }
}

async function saveAppearance(theme, animated) {
  // Shown first, saved after: the change should feel instant even if writing
  // the settings file takes a moment
  config = { ...config, theme, bg_animation: animated };
  applyAppearance();
  renderThemeGrid();
  try {
    config = await invoke("set_appearance", { theme, bgAnimation: animated });
  } catch (e) {
    setStatus("settings-status", String(e), "error");
  }
}

$("bg-animation").addEventListener("change", (e) => saveAppearance(currentTheme(), e.target.checked));

// ---------------- shared settings ----------------

async function renderSync() {
  let st;
  try {
    st = await invoke("get_sync_status");
  } catch (e) {
    setStatus("sync-status", String(e), "error");
    return;
  }
  $("sync-settings").checked = st.enabled;

  const select = $("sync-source");
  select.innerHTML = "";
  const auto = document.createElement("option");
  auto.value = "auto";
  auto.textContent = st.source === "auto" && st.source_name
    ? t("sync_source_auto_named", { name: st.source_name })
    : t("sync_source_auto");
  select.appendChild(auto);
  for (const inst of sortedInstances()) {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = `${inst.name} (${inst.mc_version})`;
    select.appendChild(opt);
  }
  select.value = st.source === "auto" || !instances.some((i) => i.id === st.source) ? "auto" : st.source;
  select.disabled = !st.enabled;
  $("btn-sync-now").disabled = !st.enabled;

  setStatus("sync-status", st.source_name
    ? t("sync_status_from", { name: st.source_name })
    : t("sync_status_none"));

  const present = st.files.filter((f) => f.present).map((f) => f.path.replace(/^config\//, ""));
  setStatus("sync-files", present.length
    ? t("sync_files", { files: present.join(", ") })
    : t("sync_files_none"));
}

async function saveSync() {
  try {
    await invoke("set_sync", { enabled: $("sync-settings").checked, source: $("sync-source").value });
  } catch (e) {
    setStatus("sync-status", String(e), "error");
  }
  renderSync();
}

$("sync-settings").addEventListener("change", saveSync);
$("sync-source").addEventListener("change", saveSync);
$("btn-sync-folder").addEventListener("click", () =>
  invoke("open_shared_settings").catch((e) => setStatus("sync-status", String(e), "error")));
$("btn-sync-now").addEventListener("click", async () => {
  try {
    const count = await invoke("sync_now");
    await renderSync();
    setStatus("sync-files", t("sync_done", { count }), "success");
  } catch (e) {
    setStatus("sync-files", String(e), "error");
  }
});

// ---------------- settings ----------------
$("btn-pick-path").addEventListener("click", async () => {
  const selected = await open({ directory: true, multiple: false });
  if (!selected) return;
  config = await invoke("set_install_path", { path: selected });
  $("install-path").value = config.install_path;
});

$("ram-slider").addEventListener("input", (e) => {
  $("ram-value").textContent = e.target.value + " MB";
});

$("btn-save-settings").addEventListener("click", async () => {
  try {
    config = await invoke("set_settings", {
      maxRamMb: parseInt($("ram-slider").value, 10),
      customJavaPath: $("java-path").value.trim(),
      language: $("language-select").value,
      checkUpdates: $("check-updates").checked,
      liveLogs: $("live-logs").checked,
      homeMotion: $("home-motion").checked,
      skinAnimations: $("skin-animations").checked,
      backupOnLaunch: $("backup-on-launch").checked,
      curseforgeKey: $("curseforge-key").value,
      autoUpdateClientMod: $("auto-update-mod").checked,
      backupKeep: parseInt($("backup-keep").value, 10) || 5,
    });
    setLanguage(config.language);
    applyTranslations();
    renderThemeGrid();
    applyMotionPrefs();
    refreshCurseforgeReady();
    renderInstances();
    renderAccount();
    renderModsInstanceOptions();
    renderSpInstanceOptions();
    renderWbInstanceOptions();
    setStatus("settings-status", t("saved"), "success");
  } catch (e) {
    setStatus("settings-status", String(e), "error");
  }
});

// ---------------- progress ----------------
listen("install://progress", (event) => {
  const p = event.payload;
  $("progress-wrap").classList.remove("hidden");
  const pct = p.total > 0 ? Math.round((p.current / p.total) * 100) : 0;
  $("progress-label").textContent = `${t("stage_" + p.stage)} ${pct}% — ${p.file}`;
  $("progress-fill").style.width = pct + "%";
  if (p.stage === "done") setTimeout(() => $("progress-wrap").classList.add("hidden"), 1500);
});

// ---------------- updates ----------------
async function checkUpdate() {
  try {
    const info = await invoke("check_update");
    $("version-label").textContent = "v" + info.current_version;
    if (info.update_available) {
      $("update-text").textContent = t("update_text", {
        v: info.latest_version,
        c: info.current_version,
      });
      $("update-banner").classList.remove("hidden");
      $("btn-update-download").onclick = () => installUpdate(info);
      $("btn-update-later").onclick = () => $("update-banner").classList.add("hidden");
    }
    // Said out loud in the settings, where somebody who is wondering will
    // look. Not a banner: "you are up to date" is not news, and a check that
    // could not run is not an emergency - but neither should be silence,
    // because silence is what "there is no update" looked like too.
    setStatus("update-status", t("update_status_" + (info.status || "current"), {
      v: info.latest_version,
    }), info.status === "offline" ? "error" : "");

    // A release whose installer is still uploading is looked at again
    // shortly, so the banner turns up by itself once it can actually work
    if (info.status === "uploading") setTimeout(checkUpdate, 60000);
  } catch {
    // A failed check must never block playing - but it must not look like
    // good news either.
    setStatus("update-status", t("update_status_offline"), "error");
  }
}

// The download reports how far it has got; shown as a bar in the banner.
listen("update://progress", (event) => {
  const p = event.payload || {};
  const bar = $("update-bar");
  if (!bar) return;
  bar.classList.remove("hidden");
  const mb = (n) => (n / 1048576).toFixed(1);
  if (p.total > 0) {
    const pct = Math.min(100, Math.round((p.done / p.total) * 100));
    $("update-bar-fill").style.width = pct + "%";
    $("update-text").textContent = t("update_downloading_pct", {
      pct, done: mb(p.done), total: mb(p.total),
    });
  } else {
    $("update-text").textContent = t("update_downloading_mb", { done: mb(p.done) });
  }
});

/**
 * Downloads the new version, installs it and restarts - one click.
 *
 * The launcher cannot overwrite itself while running, so the installer is
 * fetched first and then started in passive mode: a small progress window,
 * nothing to click, and it starts the new launcher itself when it is done.
 * This window closes in the meantime. Anything already playing keeps playing:
 * the game runs in its own process.
 */
async function installUpdate(info) {
  var button = $("btn-update-download");
  var later = $("btn-update-later");
  var text = $("update-text");
  var original = text ? text.textContent : "";

  if (button) button.disabled = true;
  if (later) later.disabled = true;
  if (text) text.textContent = t("update_downloading");

  try {
    // The path comes back for the message only; the Rust side keeps its own
    // copy and starts that, so nothing here can redirect what gets executed.
    await invoke("download_update");
    $("update-bar-fill").style.width = "100%";
    if (text) text.textContent = t("update_ready");

    // Started on the Rust side: the shell plugin only opens URLs, and a local
    // file path is rejected by its scope check.
    await invoke("run_installer");
  } catch (e) {
    $("update-bar").classList.add("hidden");
    if (text) text.textContent = t("update_failed") + " " + String(e);
    // Not yet uploaded is a wait, not a failure: pressing again in a minute
    // works, and sending people to GitHub to install by hand does not help
    var waiting = String(e).indexOf("still being uploaded") >= 0;
    if (!waiting && info && info.release_url) {
      shell.open(info.release_url).catch(function () {});
    }
    if (button) button.disabled = false;
    if (later) later.disabled = false;
    if (text && !original) text.textContent = "";
  }
}

// ---------------- init ----------------
async function init() {
  config = await invoke("get_config");
  // Before anything else is drawn, so the window does not flash the default
  // colours first
  applyAppearance();
  setLanguage(config.language || "en");
  applyTranslations();

  $("install-path").value = config.install_path;
  $("java-path").value = config.custom_java_path || "";
  $("ram-slider").value = config.max_ram_mb;
  $("ram-value").textContent = config.max_ram_mb + " MB";
  $("language-select").value = config.language || "en";
  $("check-updates").checked = config.check_updates !== false;
  $("live-logs").checked = config.live_logs === true;
  $("home-motion").checked = config.home_motion !== false;
  $("skin-animations").checked = config.skin_animations !== false;
  $("backup-on-launch").checked = config.backup_on_launch === true;
  $("auto-update-mod").checked = config.auto_update_client_mod !== false;
  $("curseforge-key").value = config.curseforge_key || "";
  $("backup-keep").value = config.backup_keep || 5;
  $("bg-animation").checked = config.bg_animation !== false;
  renderThemeGrid();
  applyMotionPrefs();
  applyEdition(config.edition === "bedrock" ? "bedrock" : "java");

  account = await invoke("get_account");
  renderAccount();
  await refreshAccounts();
  loadSkinProfile();

  await refreshInstances();

  try {
    const data = await invoke("list_versions");
    allVersions = data.versions;
    renderVersionOptions();
    $("new-version").value = data.latest_release;
  } catch (e) {
    setStatus("global-status", String(e), "error");
  }

  checkUpdate();
}

init();

/* ===========================================================================
 * Server profiles
 *
 * Which mods load for which server. The restart is not a shortcoming of this
 * screen, it is the shape of the loader: Fabric puts every jar on the classpath
 * before Minecraft exists and weaves mixins in as classes load, so there is
 * nothing to unload later. Deciding the set before Java starts is the only
 * moment that exists, and it belongs here.
 * ======================================================================== */

let spServers = [];
let spFiles = [];
let spData = { profiles: [], active: "" };

const SP_CLIENT_MOD = "spaceclient.jar";

function currentSpInstance() {
  const id = $("sp-instance").value;
  return instances.find((i) => i.id === id) || null;
}

function renderSpInstanceOptions() {
  const select = $("sp-instance");
  if (!select) return;
  const previous = select.value;
  select.innerHTML = "";
  instances.forEach((inst) => {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = `${inst.name} — ${inst.mc_version} (${inst.loader})`;
    select.appendChild(opt);
  });
  if (previous && instances.some((i) => i.id === previous)) select.value = previous;
}

/** The profile for whatever server is selected, made on demand but not stored
 *  until Save - so clicking through the list does not litter the file. */
function spCurrentProfile() {
  const address = $("sp-server").value;
  if (!address) return null;

  let profile = spData.profiles.find((p) => p.address === address);
  if (!profile) {
    const known = spServers.find((s) => s.address === address);
    profile = {
      address,
      name: known ? known.name : address,
      disabled: [],
      auto_join: false,
    };
  }
  return profile;
}

async function loadServerProfiles() {
  const inst = currentSpInstance();
  const warning = $("sp-warning");
  const panel = $("sp-panel");

  if (!inst) {
    warning.textContent = t("mods_no_instance");
    warning.classList.remove("hidden");
    panel.classList.add("hidden");
    return;
  }
  warning.classList.add("hidden");
  panel.classList.remove("hidden");

  setStatus("sp-status", "");
  try {
    const [list, data, files] = await Promise.all([
      invoke("list_game_servers", { instanceId: inst.id }),
      invoke("get_server_profiles", { instanceId: inst.id }),
      invoke("list_instance_mod_files", { instanceId: inst.id }),
    ]);
    spServers = list.servers || [];
    spData = data || { profiles: [], active: "" };
    spFiles = files || [];
    $("sp-server-note").textContent = list.note || "";
  } catch (e) {
    setStatus("sp-status", String(e), "error");
    return;
  }

  const select = $("sp-server");
  select.innerHTML = "";

  const none = document.createElement("option");
  none.value = "";
  none.textContent = t("servers_none");
  select.appendChild(none);

  spServers.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s.address;
    opt.textContent = s.name === s.address ? s.address : `${s.name} — ${s.address}`;
    select.appendChild(opt);
  });

  // A profile whose server has since been removed in game would otherwise be
  // invisible and still apply on launch, which is the worst of both.
  spData.profiles
    .filter((p) => !spServers.some((s) => s.address === p.address))
    .forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.address;
      opt.textContent = `${p.name || p.address} — ${t("servers_gone")}`;
      select.appendChild(opt);
    });

  select.value = spData.active || "";
  renderSpMods();
}

function renderSpMods() {
  const list = $("sp-mods");
  list.innerHTML = "";

  const profile = spCurrentProfile();
  $("sp-active").checked = !!profile && spData.active === profile.address;
  $("sp-autojoin").checked = !!profile && !!profile.auto_join;
  $("sp-active").disabled = !profile;
  $("sp-autojoin").disabled = !profile;
  $("btn-sp-all-on").disabled = !profile;
  $("btn-sp-all-off").disabled = !profile;

  if (!profile) {
    $("sp-summary").textContent = t("servers_pick_first");
    return;
  }
  if (spFiles.length === 0) {
    $("sp-summary").textContent = "";
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = t("servers_no_mods");
    list.appendChild(p);
    return;
  }

  let off = 0;
  spFiles.forEach(([filename, enabledNow]) => {
    const locked = filename.toLowerCase() === SP_CLIENT_MOD;
    const willLoad = locked || !profile.disabled.includes(filename);
    if (!willLoad) off++;

    const card = document.createElement("div");
    card.className = "mod-card";
    card.innerHTML = `
      <img class="mod-icon placeholder" alt="" />
      <div class="mod-body">
        <div class="mod-title"></div>
        <div class="mod-meta"></div>
      </div>
    `;
    card.querySelector(".mod-title").textContent = filename.replace(/\.jar$/i, "");

    // Two different facts, and the screen used to show neither clearly: what
    // this profile will do on the next launch, and what is in the mods folder
    // right now. They differ until the profile is applied, and hiding that is
    // how somebody ends up not knowing why the game started the way it did.
    const meta = [];
    meta.push(willLoad ? t("servers_will_load") : t("servers_will_park"));
    if (locked) meta.push(t("servers_locked"));
    else if (enabledNow !== willLoad) {
      meta.push(enabledNow ? t("servers_now_on") : t("servers_now_off"));
    }
    card.querySelector(".mod-meta").textContent = meta.join(" · ");

    const actions = document.createElement("div");
    actions.className = "mod-actions";

    // A real checkbox, labelled with what it controls rather than with the
    // state it is in.
    //
    // It used to be a button reading "On" or "Off" - the state, not the
    // action. Which is exactly backwards from how a button is read: you click
    // the one that says what you want, and every click turned something off.
    // Work through a list that way and you arrive at everything disabled,
    // which is what happened.
    const label = document.createElement("label");
    label.className = "checkbox";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = willLoad;
    box.disabled = locked;
    box.onchange = () => {
      if (box.checked) {
        profile.disabled = profile.disabled.filter((f) => f !== filename);
      } else if (!profile.disabled.includes(filename)) {
        profile.disabled.push(filename);
      }
      spStage(profile);
      renderSpMods();
    };
    const text = document.createElement("span");
    text.textContent = t("servers_load_this");
    label.appendChild(box);
    label.appendChild(text);
    actions.appendChild(label);

    card.appendChild(actions);
    list.appendChild(card);
  });

  const on = spFiles.length - off;
  $("sp-summary").textContent = t("servers_summary", { on, off, total: spFiles.length });
}

/** Keeps an edited profile in the in-memory list without writing the file. */
function spStage(profile) {
  const at = spData.profiles.findIndex((p) => p.address === profile.address);
  if (at >= 0) spData.profiles[at] = profile;
  else spData.profiles.push(profile);
}

$("sp-instance").addEventListener("change", loadServerProfiles);
$("sp-server").addEventListener("change", () => {
  // The empty entry is a choice, not an absence of one: picking it means the
  // next launch leaves the mods folder alone. Without this it only cleared the
  // view and the previously active profile still applied on launch.
  if (!$("sp-server").value) spData.active = "";
  renderSpMods();
});

$("sp-active").addEventListener("change", () => {
  const profile = spCurrentProfile();
  if (!profile) return;
  spStage(profile);
  spData.active = $("sp-active").checked ? profile.address : "";
});

$("sp-autojoin").addEventListener("change", () => {
  const profile = spCurrentProfile();
  if (!profile) return;
  profile.auto_join = $("sp-autojoin").checked;
  spStage(profile);
});

$("btn-sp-all-on").addEventListener("click", () => {
  const profile = spCurrentProfile();
  if (!profile) return;
  profile.disabled = [];
  spStage(profile);
  renderSpMods();
});

$("btn-sp-all-off").addEventListener("click", () => {
  const profile = spCurrentProfile();
  if (!profile) return;
  // The client mod is never parked, so it is never in this list either.
  profile.disabled = spFiles
    .map(([filename]) => filename)
    .filter((f) => f.toLowerCase() !== SP_CLIENT_MOD);
  spStage(profile);
  renderSpMods();
});

/**
 * Puts the mods folder back to everything on.
 *
 * Deliberately not a profile operation. Somebody reaching for this has a mods
 * folder in a state they did not intend and wants out of it - asking them to
 * first understand which profile did it, edit that profile, and apply it would
 * be asking them to operate the thing that just went wrong.
 */
$("btn-sp-rescue").addEventListener("click", async () => {
  const inst = currentSpInstance();
  if (!inst) return;
  try {
    const count = await invoke("enable_all_mods", { instanceId: inst.id });
    spData.active = "";
    await invoke("save_server_profiles", { instanceId: inst.id, file: spData });
    setStatus("sp-status", t("servers_rescued", { count }), "success");
    loadServerProfiles();
  } catch (e) {
    setStatus("sp-status", String(e), "error");
  }
});

$("btn-sp-save").addEventListener("click", async () => {
  const inst = currentSpInstance();
  if (!inst) return;
  try {
    await invoke("save_server_profiles", { instanceId: inst.id, file: spData });
    setStatus("sp-status", t("servers_saved"), "success");
  } catch (e) {
    setStatus("sp-status", String(e), "error");
  }
});

$("btn-sp-apply").addEventListener("click", async () => {
  const inst = currentSpInstance();
  const profile = spCurrentProfile();
  if (!inst || !profile) return;
  try {
    // Saved first: applying something other than what is on disk would leave
    // the screen and the mods folder telling two different stories.
    await invoke("save_server_profiles", { instanceId: inst.id, file: spData });
    const applied = await invoke("apply_server_profile", {
      instanceId: inst.id,
      address: profile.address,
    });
    const on = applied.enabled.length;
    const off = applied.disabled.length;
    setStatus(
      "sp-status",
      on + off === 0 ? t("servers_nothing_to_do") : t("servers_applied", { on, off }),
      applied.failed.length ? "error" : "success"
    );
    if (applied.failed.length) {
      setStatus("sp-status", applied.failed.join("; "), "error");
    }
  } catch (e) {
    setStatus("sp-status", String(e), "error");
  }
});

/* ===========================================================================
 * Home
 *
 * One question per screen. This one asks "play?" and everything else on the
 * page is an answer to a question you did not ask yet.
 * ======================================================================== */

let homeViewer = null;

/** The figure, built once and kept, so switching views does not reset its turn. */
function homeSkinViewer() {
  const canvas = $("home-skin");
  if (!canvas) return null;
  if (!homeViewer) {
    // Slow on purpose. A full turn takes about twenty seconds, which reads as
    // alive at a glance and never as something demanding to be watched.
    homeViewer = createSkinViewer(canvas, {
      spin: 0.32,
      animations: config?.skin_animations !== false,
    });
    applyMotionPrefs();
  }
  return homeViewer;
}

/**
 * Instances in the order somebody actually wants them.
 *
 * Most recently played first, because the launcher is opened to carry on. Ties
 * and never-played instances fall back to name, so the list is stable between
 * renders rather than re-ordering itself on every refresh.
 */
function sortedInstances() {
  return [...instances].sort((a, b) => {
    const played = (b.last_played || 0) - (a.last_played || 0);
    if (played !== 0) return played;
    return a.name.localeCompare(b.name);
  });
}

const HOME_PICK_KEY = "spaceclient.home.instance";

function homeSelectedId() {
  const stored = localStorage.getItem(HOME_PICK_KEY);
  if (stored && instances.some((i) => i.id === stored)) return stored;
  const first = sortedInstances()[0];
  return first ? first.id : "";
}

function homeSelectedInstance() {
  const id = $("home-instance").value || homeSelectedId();
  return instances.find((i) => i.id === id) || null;
}

function renderHome() {
  const select = $("home-instance");
  if (!select) return;

  const greeting = $("home-greeting");
  const name = $("home-player");
  if (account) {
    greeting.textContent = t("home_greeting");
    // username, not name: that is what the account carries, and reading the
    // wrong one puts the word "undefined" at the top of the launcher.
    name.textContent = account.username;
  } else {
    greeting.textContent = "";
    name.textContent = t("not_signed_in");
  }

  const previous = select.value || homeSelectedId();
  select.innerHTML = "";
  sortedInstances().forEach((inst) => {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = inst.name;
    select.appendChild(opt);
  });
  if (instances.some((i) => i.id === previous)) select.value = previous;

  renderHomeDetail();
  renderHomeTiles();
}

/** The instances as tiles under the play button: a click picks one. */
function renderHomeTiles() {
  const box = $("home-tiles");
  if (!box) return;
  box.innerHTML = "";
  const current = $("home-instance").value;
  sortedInstances().slice(0, 6).forEach((inst) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "home-tile" + (inst.id === current ? " active" : "");
    tile.innerHTML = `<span class="instance-badge"></span><span class="home-tile-text"><span class="home-tile-name"></span><span class="home-tile-meta"></span></span>`;
    tile.querySelector(".instance-badge").textContent = (inst.name || "?").trim().charAt(0).toUpperCase();
    tile.querySelector(".instance-badge").dataset.loader = inst.loader;
    tile.querySelector(".home-tile-name").textContent = inst.name;
    tile.querySelector(".home-tile-meta").textContent = `${inst.mc_version} · ${loaderName(inst.loader)}`;
    tile.onclick = () => {
      $("home-instance").value = inst.id;
      $("home-instance").dispatchEvent(new Event("change"));
      renderHomeDetail();
      renderHomeTiles();
    };
    box.appendChild(tile);
  });
}

function renderHomeDetail() {
  const inst = homeSelectedInstance();
  const meta = $("home-meta");
  const note = $("home-note");
  const play = $("btn-play");
  meta.innerHTML = "";

  if (!inst) {
    note.textContent = t("instances_empty");
    play.disabled = true;
    return;
  }

  const loaderLabel =
    inst.loader === "vanilla"
      ? "Vanilla"
      : inst.loader.charAt(0).toUpperCase() + inst.loader.slice(1);

  [inst.mc_version, loaderLabel, `${inst.ram_mb} MB`].forEach((text) => {
    const chip = document.createElement("span");
    chip.className = "tag";
    chip.textContent = text;
    meta.appendChild(chip);
  });

  const installed = !!inst.version_id && inst.version_id.length > 0 && inst.installed !== false;
  play.disabled = !installed;

  // The profile decides which mods this launch gets, so it belongs next to the
  // button that starts it rather than only on the screen where it was set.
  let line = installed ? "" : t("home_needs_install");
  const active = homeProfileNote(inst.id);
  if (active) line = line ? `${line} · ${active}` : active;
  note.textContent = line;

  // Mark the matching row below, so the two halves of the screen agree
  document.querySelectorAll(".instance-card").forEach((card) => {
    card.classList.toggle("is-selected", card.dataset.instanceId === inst.id);
  });
}

/** What the saved profile will do to this launch, in one line. */
let homeProfiles = {};
function homeProfileNote(instanceId) {
  const data = homeProfiles[instanceId];
  if (!data || !data.active) return "";
  const profile = (data.profiles || []).find((p) => p.address === data.active);
  if (!profile) return "";
  const off = (profile.disabled || []).length;
  return t("home_profile", { name: profile.name || profile.address, off });
}

async function loadHomeProfiles() {
  const wanted = instances.map((i) => i.id);
  await Promise.all(
    wanted.map(async (id) => {
      try {
        homeProfiles[id] = await invoke("get_server_profiles", { instanceId: id });
      } catch {
        homeProfiles[id] = null;
      }
    })
  );
  renderHomeDetail();
}

async function refreshHomeSkin() {
  const viewer = homeSkinViewer();
  if (!viewer || !account) return;
  // Offline profiles have no Mojang texture to fetch, and asking for one is a
  // request that can only fail.
  if (account.offline) return;

  try {
    const profile = await invoke("get_skin_profile");
    if (!profile?.skin_url) return;

    // The same reading the skin screen does. variant comes back as "CLASSIC"
    // or "SLIM" - upper case - and the cape is whichever entry in the list is
    // marked active rather than a field of its own.
    const slim = (profile.variant || "").toUpperCase() === "SLIM";
    const cape = (profile.capes || []).find((c) => c.active);
    await viewer.setSkin(profile.skin_url, slim, cape?.url || "");
  } catch {
    // A figure that will not load is not worth a message on the main screen
  }
}

$("home-instance").addEventListener("change", () => {
  localStorage.setItem(HOME_PICK_KEY, $("home-instance").value);
  renderHomeDetail();
});

$("btn-play").addEventListener("click", () => {
  const inst = homeSelectedInstance();
  if (inst) launchInstance(inst);
});

$("btn-toggle-import").addEventListener("click", () => {
  $("import-area").classList.toggle("hidden");
});

/* ===========================================================================
 * Edition switch: Java or Bedrock
 *
 * Bedrock is a different home screen rather than a different play button. The
 * switch stores the choice, swaps the two panels, and - on the way into
 * Bedrock - asks the backend what it can see: whether the game is installed,
 * which version, and whether our resource pack is already in its folder. The
 * launcher never touches the running game here; it opens it and offers the
 * pack, nothing more.
 * ======================================================================== */
let bedrockInfo = null;

function applyEdition(edition) {
  const bedrock = edition === "bedrock";
  document.querySelectorAll(".edition-opt").forEach((b) =>
    b.classList.toggle("active", (b.dataset.edition === "bedrock") === bedrock)
  );
  $("edition-java-panel").classList.toggle("hidden", bedrock);
  $("edition-bedrock-panel").classList.toggle("hidden", !bedrock);
  if (bedrock) refreshBedrock();
}

async function refreshBedrock() {
  try {
    bedrockInfo = await invoke("bedrock_info");
  } catch {
    bedrockInfo = { installed: false, version: "", pack_installed: false };
  }
  renderBedrock();
}

function renderBedrock() {
  const info = bedrockInfo || { installed: false, version: "", pack_installed: false };
  const meta = $("bedrock-meta");
  meta.innerHTML = "";
  const line = document.createElement("span");
  line.className = "tag";
  if (!info.installed) line.textContent = t("bedrock_missing");
  else line.textContent = info.version
    ? t("bedrock_found", { v: info.version })
    : t("bedrock_found_nover");
  meta.appendChild(line);

  $("btn-play-bedrock").disabled = !info.installed;

  // The pack card only makes sense once the game is there to receive it
  $("bedrock-pack").classList.toggle("hidden", !info.installed);
  const state = $("bedrock-pack-state");
  state.textContent = info.pack_installed ? t("bedrock_pack_on") : t("bedrock_pack_off");
  state.classList.toggle("on", !!info.pack_installed);
  $("btn-bedrock-pack-install").classList.toggle("hidden", info.pack_installed);
  $("btn-bedrock-pack-remove").classList.toggle("hidden", !info.pack_installed);
}

document.querySelectorAll(".edition-opt").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const edition = btn.dataset.edition;
    applyEdition(edition);
    try {
      config = await invoke("set_edition", { edition });
    } catch (e) {
      setStatus("global-status", String(e), "error");
    }
  });
});

$("btn-play-bedrock").addEventListener("click", async () => {
  setStatus("bedrock-pack-status", "");
  try {
    await invoke("launch_bedrock");
  } catch (e) {
    setStatus("bedrock-pack-status", String(e), "error");
  }
});

$("btn-bedrock-pack-install").addEventListener("click", async () => {
  try {
    bedrockInfo = await invoke("install_bedrock_pack");
    renderBedrock();
    setStatus("bedrock-pack-status", t("bedrock_pack_installed_toast"), "success");
  } catch (e) {
    setStatus("bedrock-pack-status", String(e), "error");
  }
});

$("btn-bedrock-pack-remove").addEventListener("click", async () => {
  try {
    bedrockInfo = await invoke("remove_bedrock_pack");
    renderBedrock();
    setStatus("bedrock-pack-status", t("bedrock_pack_removed_toast"), "success");
  } catch (e) {
    setStatus("bedrock-pack-status", String(e), "error");
  }
});

/* ===========================================================================
 * Worlds and backups
 *
 * The only part of this launcher guarding against a loss nothing else can
 * undo. A wrong mod is a rename away from fixed; a world eaten by a corrupt
 * region file is simply gone.
 * ======================================================================== */

function currentWbInstance() {
  const id = $("wb-instance").value;
  return instances.find((i) => i.id === id) || null;
}

function renderWbInstanceOptions() {
  const select = $("wb-instance");
  if (!select) return;
  const previous = select.value;
  select.innerHTML = "";
  instances.forEach((inst) => {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = `${inst.name} — ${inst.mc_version} (${inst.loader})`;
    select.appendChild(opt);
  });
  if (previous && instances.some((i) => i.id === previous)) select.value = previous;
}

function ago(seconds) {
  const mins = Math.max(0, Math.round((Date.now() / 1000 - seconds) / 60));
  if (mins < 60) return `${mins} min`;
  const hours = Math.round(mins / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

function sizeMb(bytes) {
  return bytes > 1048576
    ? `${(bytes / 1048576).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function loadBackups() {
  const inst = currentWbInstance();
  const warning = $("wb-warning");
  const panel = $("wb-panel");

  if (!inst) {
    warning.textContent = t("mods_no_instance");
    warning.classList.remove("hidden");
    panel.classList.add("hidden");
    return;
  }
  warning.classList.add("hidden");
  panel.classList.remove("hidden");

  let worlds = [];
  let backups = [];
  try {
    [worlds, backups] = await Promise.all([
      invoke("list_worlds", { instanceId: inst.id }),
      invoke("list_backups", { instanceId: inst.id }),
    ]);
  } catch (e) {
    setStatus("wb-status", String(e), "error");
    return;
  }

  $("wb-worlds").textContent = t("worlds_count", { count: worlds.length });

  const list = $("wb-list");
  list.innerHTML = "";
  if (backups.length === 0) {
    const p = document.createElement("p");
    p.className = "empty-note";
    p.textContent = t("worlds_none");
    list.appendChild(p);
    return;
  }

  backups.forEach((b) => {
    const card = document.createElement("div");
    card.className = "mod-card";
    card.innerHTML = `
      <img class="mod-icon placeholder" alt="" />
      <div class="mod-body">
        <div class="mod-title"></div>
        <div class="mod-meta"></div>
      </div>
    `;
    card.querySelector(".mod-title").textContent = b.world;
    card.querySelector(".mod-meta").textContent = `${ago(b.made)} · ${sizeMb(b.size)} · ${b.file}`;

    const actions = document.createElement("div");
    actions.className = "mod-actions";

    const restore = document.createElement("button");
    restore.className = "btn secondary small";
    restore.textContent = t("btn_restore");
    restore.onclick = async () => {
      // Asked every time. Restoring the wrong copy is an easy mistake and the
      // one place in this launcher where a click reaches into a world.
      if (!confirm(t("worlds_confirm_restore", { world: b.world }))) return;
      try {
        const world = await invoke("restore_backup", { instanceId: inst.id, file: b.file });
        setStatus("wb-status", t("worlds_restored", { world }), "success");
        loadBackups();
      } catch (e) {
        setStatus("wb-status", String(e), "error");
      }
    };

    const drop = document.createElement("button");
    drop.className = "btn danger small";
    drop.textContent = t("btn_remove");
    drop.onclick = async () => {
      try {
        await invoke("delete_backup", { instanceId: inst.id, file: b.file });
        loadBackups();
      } catch (e) {
        setStatus("wb-status", String(e), "error");
      }
    };

    actions.appendChild(restore);
    actions.appendChild(drop);
    card.appendChild(actions);
    list.appendChild(card);
  });
}

$("wb-instance").addEventListener("change", loadBackups);

$("btn-backup-all").addEventListener("click", async () => {
  const inst = currentWbInstance();
  if (!inst) return;
  const button = $("btn-backup-all");
  button.disabled = true;
  setStatus("wb-status", "...");
  try {
    const report = await invoke("backup_world", { instanceId: inst.id, world: null });
    setStatus(
      "wb-status",
      report.note || t("worlds_made", { count: report.made.length }),
      report.skipped.length ? "error" : "success"
    );
    if (report.skipped.length) setStatus("wb-status", report.skipped.join("; "), "error");
    loadBackups();
  } catch (e) {
    setStatus("wb-status", String(e), "error");
  } finally {
    button.disabled = false;
  }
});


/* ---------------------------------------------------------------------------
 * Where mods come from
 *
 * Two sources behind one browser. Modrinth needs nothing and is the default;
 * CurseForge needs a key, which is why the row says so instead of returning an
 * empty list and leaving somebody to guess.
 * ------------------------------------------------------------------------ */

let modSource = "modrinth";

function applyModSource() {
  document.querySelectorAll("#source-row .source-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.source === modSource);
  });

  // Categories are Modrinth's own facets; CurseForge sorts by its own tree and
  // the chips would filter nothing.
  const chips = $("category-chips");
  const label = document.querySelector(".cat-label");
  if (chips) chips.classList.toggle("hidden", modSource === "curseforge");
  if (label) label.classList.toggle("hidden", modSource === "curseforge");

  const note = $("source-note");
  if (note) {
    // Asked of the backend rather than read off the local setting: most
    // installs carry a key from the build and have nothing in Settings, and
    // those must not be told to go and find one.
    const needsKey = modSource === "curseforge" && curseforgeReady === false;
    note.textContent = needsKey ? t("cf_needs_key") : "";
    note.classList.toggle("hidden", !needsKey);
  }
}

/** null until asked; the note stays quiet in the meantime. */
let curseforgeReady = null;

async function refreshCurseforgeReady() {
  try {
    curseforgeReady = await invoke("curseforge_ready");
  } catch {
    curseforgeReady = false;
  }
  applyModSource();
}

document.querySelectorAll("#source-row .source-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (modSource === btn.dataset.source) return;
    modSource = btn.dataset.source;
    selectedCategories = [];
    applyModSource();
    searchMods();
  });
});

applyModSource();

refreshCurseforgeReady();

// ---------------- fertige Zusammenstellungen ----------------

/*
 * Drei Knoepfe unter dem Mods-Eintrag, je ein Fenster davor.
 *
 * Das Fenster kommt immer, auch beim gesperrten Knopf. Ein Knopf, der auf
 * einen Klick nichts tut, ist von einem kaputten nicht zu unterscheiden -
 * deshalb sagt dieser, dass es ihn noch nicht gibt, statt zu schweigen.
 *
 * Was tatsaechlich installiert wird, steht im Rust-Teil. Diese Seite schickt
 * einen Paketnamen; sie koennte gar keine Adresse schicken, und das ist der
 * Grund, warum sie es nicht kann.
 */
const BUNDLES = {
  umbaria: {
    title: "Download Custom PVP Ressourcenpack",
    text:
      "Lädt ein Ressourcenpack herunter und legt es in die ausgewählte Instanz.",
    warning:
      "Das ist ein Ressourcenpack — es muss im Spiel unter Optionen → Ressourcenpakete noch aktiviert werden.",
    credits: "Credits: real_Umbaria",
  },
  finanzinstitut: {
    title: "Finanzinstitut's best creations",
    text:
      "When you're pressing install you're installing all mods created by Finanzinstitut.",
    warning: "",
    credits: "Credits: Finanzinstitut",
  },
  doktorsam: {
    title: "DoktorSam's PvP textures",
    text:
      "Lädt alle Ressourcenpacks von DoktorSam herunter und legt sie in die ausgewählte Instanz.",
    warning:
      "Das sind Ressourcenpacks — sie müssen im Spiel unter Optionen → Ressourcenpakete noch aktiviert werden.",
    credits: "Credits: DoktorSam",
    blocked: "Currently not available",
  },
};

let openBundle = null;

function renderBundleInstances() {
  const select = $("bundle-instance");
  select.innerHTML = "";
  instances.forEach((inst) => {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = `${inst.name} — ${inst.mc_version} (${inst.loader})`;
    select.appendChild(opt);
  });
}

async function openBundleModal(id) {
  const bundle = BUNDLES[id];
  if (!bundle) return;
  openBundle = id;

  $("bundle-title").textContent = bundle.title;
  $("bundle-text").textContent = bundle.text;
  $("bundle-credits").textContent = bundle.credits;

  const warning = $("bundle-warning");
  warning.textContent = bundle.warning || "";
  warning.classList.toggle("hidden", !bundle.warning);

  renderBundleInstances();
  await refreshBundleFit();

  $("bundle-backdrop").classList.remove("hidden");
}

/*
 * Passt das Paket in die Instanz, die oben gewaehlt ist?
 *
 * Die Antwort kommt aus dem Rust-Teil und nicht von hier. Dort steht ohnehin,
 * woran ein Paket haengt, und zwei Stellen, die dieselbe Regel kennen, sind
 * eine Stelle zu viel - die eine wird irgendwann geaendert und die andere
 * nicht.
 *
 * Gefragt wird bei jedem Oeffnen und bei jedem Wechsel der Auswahl, denn die
 * Auswahl ist genau das, was die Antwort aendert.
 */
async function refreshBundleFit(renderList = true) {
  const list = $("bundle-list");
  const install = $("btn-bundle-install");
  if (renderList) list.replaceChildren();

  let info = { items: [], blocked: "" };
  try {
    info = await invoke("bundle_info", {
      bundle: openBundle,
      instanceId: $("bundle-instance").value || "",
    });
  } catch (e) {
    setStatus("bundle-status", String(e), "error");
    return;
  }

  if (renderList) {
    info.items.forEach((name) => {
      const li = document.createElement("li");
      li.textContent = name;
      list.appendChild(li);
    });
  }

  const blocked = Boolean(info.blocked);
  install.disabled = blocked;

  // Die Instanzwahl bleibt sichtbar, wenn die Instanz der Grund ist - sonst
  // koennte man die Absage lesen und nicht darauf reagieren.
  const ownBlock = Boolean(BUNDLES[openBundle]?.blocked);
  $("bundle-instance-field").classList.toggle("hidden", ownBlock);

  // Beim stillen Nachfassen nach einer Installation bleibt eine gute Meldung
  // stehen; nur eine Absage muss sich durchsetzen.
  if (blocked || renderList) {
    setStatus("bundle-status", info.blocked || "", blocked ? "warn" : "");
  }
}

function closeBundleModal() {
  $("bundle-backdrop").classList.add("hidden");
  openBundle = null;
}

async function runBundleInstall() {
  if (!openBundle) return;
  const instanceId = $("bundle-instance").value;
  if (!instanceId) {
    setStatus("bundle-status", "Keine Instanz ausgewählt.", "warn");
    return;
  }

  const button = $("btn-bundle-install");
  button.disabled = true;
  setStatus("bundle-status", "Installiere …");

  try {
    const report = await invoke("install_bundle", {
      instanceId,
      bundle: openBundle,
    });

    // Jede Zeile bekommt ihr Ergebnis, statt einer Zahl am Ende. Bei einem
    // Paket aus mehreren Sachen ist "3 von 4" die unbrauchbarste aller
    // Antworten - man will wissen, welches die vierte war.
    const list = $("bundle-list");
    list.innerHTML = "";
    report.items.forEach((item) => {
      const li = document.createElement("li");
      li.className = "bundle-" + item.outcome;
      li.textContent =
        item.name +
        (item.outcome === "installed"
          ? ""
          : " — " + (item.detail || item.outcome));
      list.appendChild(li);
    });

    const failed = report.items.length - report.installed;
    setStatus(
      "bundle-status",
      failed === 0
        ? "Fertig. Alles installiert."
        : `${report.installed} von ${report.items.length} installiert.`,
      failed === 0 ? "done" : "warn"
    );
  } catch (e) {
    setStatus("bundle-status", String(e), "danger");
  } finally {
    // Nur den Knopf neu bewerten. Die Liste traegt jetzt die Ergebnisse, und
    // die sind das Einzige, was der Klick hinterlassen hat - sie hier neu zu
    // bauen hiesse, sie sofort wieder wegzuwerfen.
    await refreshBundleFit(false);
  }
}

$("btn-home-all")?.addEventListener("click", () => showView("instances"));

document.querySelectorAll(".nav-extra").forEach((button) => {
  button.addEventListener("click", () => openBundleModal(button.dataset.bundle));
});
$("bundle-instance").addEventListener("change", () => {
  refreshBundleFit();
});
$("btn-bundle-cancel").addEventListener("click", closeBundleModal);
$("btn-bundle-install").addEventListener("click", runBundleInstall);
$("bundle-backdrop").addEventListener("click", (event) => {
  if (event.target === $("bundle-backdrop")) closeBundleModal();
});

// ---------------------------------------------------------------- Clips

/*
 * Die Aufnahme laeuft hier, nicht im Spiel.
 *
 * Der ganze Computerton gehoert dazu, und eine Mod im Spiel kann ihn nicht
 * hoeren - die Java-Audio-API hat auf keiner Plattform einen Rueckweg vom
 * Lautsprecher. Der Launcher ist ein nativer Prozess, der ohnehin nebenher
 * laeuft, also haelt er FFmpeg auf einem Ring kurzer Stuecke und setzt beim
 * Tastendruck die letzten davon zusammen. Diese Seite ist nur die Bedienung.
 */

const convertFileSrc = window.__TAURI__.core.convertFileSrc;

let clipSettings = null;
let clipStatus = null;
let playingClip = null;

function clipStateText(status, settings) {
  if (!settings.enabled && !status.wanted_by_game) return t("clips_state_off");
  if (!status.recording) return t("clips_state_dead");
  if (status.wanted_by_game && !settings.enabled) return t("clips_state_game");
  return t("clips_state_on");
}

async function refreshClips(reloadList = true) {
  try {
    clipSettings = await invoke("clip_settings");
    clipStatus = await invoke("clip_status");
  } catch (e) {
    setStatus("clips-status", String(e), "error");
    return;
  }

  $("clips-missing").classList.toggle("hidden", clipStatus.ffmpeg);
  if (clipStatus.installing) {
    $("btn-install-ffmpeg").disabled = true;
  } else if (!clipStatus.ffmpeg && !ffmpegAutoTried) {
    ffmpegAutoTried = true;
    installFfmpeg();
  }

  $("clips-enabled").checked = clipSettings.enabled;
  $("clips-mic").checked = clipSettings.microphone;
  $("clips-denoise").checked = clipSettings.noise_cancel;
  $("clips-denoise").disabled = !clipSettings.microphone;

  // Die Laenge gehoert dem Spiel, sobald es eine gesagt hat. Der Regler zeigt
  // dann den geltenden Wert und laesst sich nicht verschieben - eine Zahl, die
  // sich ziehen laesst und nichts tut, waere schlimmer als eine gesperrte.
  const fromGame = clipStatus.wanted_by_game;
  $("clips-seconds").value = clipStatus.seconds;
  $("clips-seconds").disabled = fromGame;
  $("clips-seconds-value").textContent = clipStatus.seconds + "s"
    + (fromGame ? " · " + t("clips_state_game") : "");

  // Die Tonlage steht beim Zustand, nicht beim Mikrofonschalter: sie
  // beschreibt beide Quellen, und unter "Mikrofon aufnehmen" las sie sich, als
  // ginge es nur um das Mikrofon.
  const sound = t("clips_audio_" + (clipStatus.audio_state || "none"));
  // Which way the screen is recorded, once the recorder has chosen: a
  // graphics card encoder costs the game next to nothing, the CPU one does not
  const via = clipStatus.pipeline ? " " + t("clips_pipeline", { p: clipStatus.pipeline }) : "";
  $("clips-state").textContent = clipStateText(clipStatus, clipSettings) + " " + sound + via;
  $("clips-audio-note").textContent = t("clips_mic_hint");

  await fillClipDevices();
  if (reloadList) await loadClipList();
}

async function fillClipDevices() {
  const system = $("clips-system-device");
  const mic = $("clips-mic-device");
  if (system.dataset.filled === "1") {
    system.value = clipSettings.system_device;
    mic.value = clipSettings.mic_device;
    return;
  }

  let devices = [];
  try {
    devices = await invoke("list_audio_devices");
  } catch {
    devices = [];
  }

  // Ohne Geraeteliste - auf allem ausser Windows - haben die Auswahlfelder
  // nichts zu bieten, also stehen sie auch nicht da
  const row = system.closest(".set-row");
  if (row) row.classList.toggle("hidden", devices.length === 0);
  if (devices.length === 0) return;

  const build = (select, chosen) => {
    select.replaceChildren();
    const auto = document.createElement("option");
    auto.value = "";
    auto.textContent = t("clips_auto");
    select.appendChild(auto);
    devices.forEach((device) => {
      const option = document.createElement("option");
      option.value = device.name;
      option.textContent = device.name;
      select.appendChild(option);
    });
    select.value = chosen || "";
  };

  build(system, clipSettings.system_device);
  build(mic, clipSettings.mic_device);
  system.dataset.filled = "1";
}

async function saveClipSettings() {
  const next = {
    ...clipSettings,
    enabled: $("clips-enabled").checked,
    microphone: $("clips-mic").checked,
    noise_cancel: $("clips-denoise").checked,
    system_device: $("clips-system-device").value || "",
    mic_device: $("clips-mic-device").value || "",
  };
  if (!$("clips-seconds").disabled) {
    next.seconds = Number($("clips-seconds").value) || 30;
  }

  try {
    clipStatus = await invoke("set_clip_settings", { settings: next });
    clipSettings = next;
    await refreshClips(false);
  } catch (e) {
    setStatus("clips-status", String(e), "error");
  }
}

function prettySize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1073741824).toFixed(1) + " GB";
  if (bytes >= 1024 * 1024) return Math.round(bytes / 1048576) + " MB";
  return Math.max(1, Math.round(bytes / 1024)) + " KB";
}

function prettyLength(seconds) {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return minutes > 0 ? `${minutes}:${String(rest).padStart(2, "0")}` : `${rest}s`;
}

async function loadClipList() {
  let clips = [];
  try {
    clips = await invoke("list_clips");
  } catch (e) {
    setStatus("clips-status", String(e), "error");
    return;
  }

  const list = $("clip-list");
  list.replaceChildren();
  $("clip-empty").classList.toggle("hidden", clips.length > 0);

  clips.forEach((clip) => {
    const card = document.createElement("button");
    card.className = "clip-card";
    card.innerHTML = `
      <div class="clip-thumb"></div>
      <div class="clip-meta">
        <div class="clip-name"></div>
        <div class="clip-sub"></div>
      </div>`;

    const thumb = card.querySelector(".clip-thumb");
    if (clip.poster) {
      const image = document.createElement("img");
      image.src = convertFileSrc(clip.poster);
      image.alt = "";
      thumb.appendChild(image);
    }

    card.querySelector(".clip-name").textContent = clip.name;
    card.querySelector(".clip-sub").textContent =
      `${prettyLength(clip.seconds)} · ${prettySize(clip.bytes)}`;

    card.addEventListener("click", () => playClip(clip));
    list.appendChild(card);
  });
}

function playClip(clip) {
  playingClip = clip;
  const player = $("clip-player");
  player.src = convertFileSrc(clip.file);
  $("clip-playing").textContent = clip.name;
  $("clip-player-wrap").classList.remove("hidden");
  player.play().catch(() => {
    // Ein Browser, der die Wiedergabe verweigert, ist kein Fehler dieser Seite
  });
}

$("clips-enabled").addEventListener("change", saveClipSettings);
$("clips-mic").addEventListener("change", saveClipSettings);
$("clips-denoise").addEventListener("change", saveClipSettings);
$("clips-system-device").addEventListener("change", saveClipSettings);
$("clips-mic-device").addEventListener("change", saveClipSettings);

$("clips-seconds").addEventListener("input", () => {
  $("clips-seconds-value").textContent = $("clips-seconds").value + "s";
});
$("clips-seconds").addEventListener("change", saveClipSettings);

$("btn-clip-now").addEventListener("click", async () => {
  setStatus("clips-status", "…");
  try {
    await invoke("save_clip_now");
    setStatus("clips-status", t("clips_saved"), "success");
    await loadClipList();
  } catch (e) {
    setStatus("clips-status", String(e), "error");
  }
});

$("btn-clip-folder").addEventListener("click", () => {
  invoke("open_clip_folder").catch((e) => setStatus("clips-status", String(e), "error"));
});

$("btn-clip-delete").addEventListener("click", async () => {
  if (!playingClip) return;
  if (!confirm(t("clips_confirm_delete"))) return;
  try {
    await invoke("delete_clip", { name: playingClip.name });
    $("clip-player").removeAttribute("src");
    $("clip-player-wrap").classList.add("hidden");
    playingClip = null;
    setStatus("clips-status", t("clips_deleted"), "success");
    await loadClipList();
  } catch (e) {
    setStatus("clips-status", String(e), "error");
  }
});

// FFmpeg kommt von selbst: beim ersten Oeffnen der Clips-Seite (oder sobald
// das Spiel Clips will) laedt der Launcher es herunter. Der Knopf bleibt fuer
// einen zweiten Versuch, falls der erste scheitert.
let ffmpegAutoTried = false;

async function installFfmpeg() {
  setStatus("ffmpeg-status", t("ffmpeg_starting"));
  $("btn-install-ffmpeg").disabled = true;
  try {
    const note = await invoke("install_ffmpeg");
    setStatus("ffmpeg-status", note, "success");
  } catch (e) {
    setStatus("ffmpeg-status", t("ffmpeg_failed") + " " + String(e), "error");
  } finally {
    $("btn-install-ffmpeg").disabled = false;
    await refreshClips();
  }
}

$("btn-install-ffmpeg").addEventListener("click", installFfmpeg);

listen("ffmpeg-progress", (event) => {
  const { done, total } = event.payload || {};
  $("btn-install-ffmpeg").disabled = true;
  const mb = (n) => (n / 1048576).toFixed(0);
  const text = total > 0
    ? t("ffmpeg_progress") + " " + Math.floor((done / total) * 100) + " % (" + mb(done) + " / " + mb(total) + " MB)"
    : t("ffmpeg_progress") + " " + mb(done) + " MB";
  setStatus("ffmpeg-status", text);
});

listen("ffmpeg-finished", (event) => {
  const { ok, message } = event.payload || {};
  $("btn-install-ffmpeg").disabled = false;
  setStatus("ffmpeg-status", ok ? message : t("ffmpeg_failed") + " " + message, ok ? "success" : "error");
  refreshClips();
});

// Der Launcher sagt Bescheid, wenn das Spiel einen Clip angefordert hat
listen("clip-saved", () => {
  setStatus("clips-status", t("clips_saved"), "success");
  loadClipList();
});
