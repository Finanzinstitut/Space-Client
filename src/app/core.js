// Space Client launcher — core: the bridge to the app, a tiny element
// builder, shared state, routing, and the small pieces every page uses
// (toasts, dialogs, menus, progress).

const T = window.__TAURI__;
export const invoke = (cmd, args) => T.core.invoke(cmd, args);
export const listen = (name, fn) => T.event.listen(name, fn);
export const pickFile = (opts) => T.dialog.open(opts);
export const saveFile = (opts) => T.dialog.save(opts);
export const openUrl = (url) => (T.shell?.open ? T.shell.open(url) : window.open(url, "_blank"));
export const fileSrc = (path) => (T.core.convertFileSrc ? T.core.convertFileSrc(path) : path);

// ------------------------------------------------------------------ language

let lang = "de";
export function setLang(code) { lang = code === "en" ? "en" : "de"; document.documentElement.lang = lang; }
export const getLang = () => lang;
/** One string in both languages, right where it is used. */
export const tr = (de, en) => (lang === "en" ? en ?? de : de);

// ------------------------------------------------------------------ elements

/**
 * h("button.btn.primary", { onclick }, "Play")
 * Tag with optional .classes and #id, then props, then children.
 */
export function h(spec, props, ...children) {
  if (props == null || typeof props !== "object" || props instanceof Node || Array.isArray(props)) {
    children.unshift(props);
    props = {};
  }
  const m = spec.match(/^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i);
  const el = document.createElement(m[1] || "div");
  for (const part of (m[2] || "").match(/[.#][\w-]+/g) || []) {
    if (part[0] === ".") el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className += " " + v;
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const clear = (el, ...children) => { el.replaceChildren(); append(el, children); return el; };

/** Inline icons, drawn with one stroke so they all match. */
const PATHS = {
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  user: '<circle cx="12" cy="8.5" r="3.8"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  film: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="M8 5.5v13M16 5.5v13M3.5 12h17"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M6 18l1.6-1.6M16.4 7.6 18 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  box: '<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/>',
  folder: '<path d="M3.5 7a2 2 0 0 1 2-2h3.8l2 2.3h7.2a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  dots: '<circle cx="6" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="18" cy="12" r="1.3" fill="currentColor"/>',
  back: '<path d="M14.5 6 8.5 12l6 6"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  check: '<path d="m5.5 12.5 4 4 9-9"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.3-4.3"/>',
  download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/>',
  upload: '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5 19.5h14"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M7 7l.8 12h8.4L17 7"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4.2h-4.2"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.4 3.6 5.2 3.6 8.5S14.5 18.1 12 20.5C9.5 18.1 8.4 15.3 8.4 12S9.5 5.9 12 3.5z"/>',
  world: '<path d="M4 15.5 12 20l8-4.5v-7L12 4 4 8.5z"/><path d="M4 8.5 12 13l8-4.5M12 13v7"/>',
  terminal: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="m7.5 10 3 2.5-3 2.5M12.5 15h4"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5"/>',
  edit: '<path d="M13 6.5 5 14.5V19h4.5l8-8"/><path d="m15.5 4 4.5 4.5"/>',
  share: '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5.5 13v5.5h13V13"/>',
  shield: '<path d="M12 3.5 19 6v5.5c0 4.2-3 7.6-7 9-4-1.4-7-4.8-7-9V6z"/>',
  logout: '<path d="M14 5h4.5v14H14M10 8.5 6.5 12l3.5 3.5M6.5 12H16"/>',
  sparkle: '<path d="M12 3.5 13.8 10l6.2 2-6.2 2L12 20.5 10.2 14 4 12l6.2-2z"/>',
};
export function icon(name, size = 18) {
  const span = document.createElement("span");
  span.className = "ic";
  span.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${PATHS[name] || ""}</svg>`;
  return span;
}

// ------------------------------------------------------------------ state

/** Everything pages share; pages re-read it and subscribe to changes. */
export const store = {
  config: null,
  account: null,
  accounts: [],
  instances: [],
  versions: null,
  running: {},
  listeners: new Set(),
  emit() { for (const fn of this.listeners) { try { fn(); } catch (e) { console.error(e); } } },
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
};

export async function reloadInstances() {
  store.instances = await invoke("list_instances");
  store.emit();
}
export async function reloadAccounts() {
  store.account = await invoke("get_account");
  store.accounts = await invoke("list_accounts").catch(() => []);
  store.emit();
}

export const sorted = (list) =>
  [...list].sort((a, b) => (b.last_played || 0) - (a.last_played || 0) || a.name.localeCompare(b.name));

const LOADERS = { vanilla: "Vanilla", fabric: "Fabric", quilt: "Quilt", forge: "Forge", neoforge: "NeoForge", horizon: "Horizon" };
export const loaderName = (l) => LOADERS[l] || (l ? l[0].toUpperCase() + l.slice(1) : "");
export const installed = (i) => !!i.version_id && i.installed !== false;
export const canHaveMod = (i) => i.install_client_mod !== false && ["fabric", "quilt", "horizon"].includes(i.loader);
export const head = (uuid, size = 64) => `https://mc-heads.net/avatar/${uuid}/${size}`;

export function fmtBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
export function fmtNum(n) { return new Intl.NumberFormat(lang).format(n || 0); }
export function fmtAgo(seconds) {
  if (!seconds) return tr("noch nie", "never");
  const d = Date.now() / 1000 - seconds;
  if (d < 90) return tr("gerade eben", "just now");
  if (d < 3600) return tr(`vor ${Math.round(d / 60)} Min.`, `${Math.round(d / 60)} min ago`);
  if (d < 86400) return tr(`vor ${Math.round(d / 3600)} Std.`, `${Math.round(d / 3600)} h ago`);
  const days = Math.round(d / 86400);
  return days === 1 ? tr("gestern", "yesterday") : tr(`vor ${days} Tagen`, `${days} days ago`);
}
export const fmtDate = (seconds, withTime = false) => {
  const d = new Date(Number(seconds) * 1000);
  const loc = lang === "en" ? "en-GB" : "de-DE";
  return withTime ? d.toLocaleString(loc, { dateStyle: "medium", timeStyle: "short" }) : d.toLocaleDateString(loc, { dateStyle: "medium" });
};

// ------------------------------------------------------------------ routing

const routes = {};
let current = null;
export function route(name, render) { routes[name] = render; }
export function go(name, param) {
  const target = routes[name] ? name : "home";
  current = { name: target, param };
  document.querySelectorAll("[data-route]").forEach((a) =>
    a.classList.toggle("on", a.dataset.route === (target === "instance" ? "library" : target)));
  const view = $("#view");
  view.classList.remove("in");
  clear(view);
  routes[target](view, param);
  requestAnimationFrame(() => view.classList.add("in"));
  view.scrollTop = 0;
}
export const currentRoute = () => current;
export const refresh = () => current && go(current.name, current.param);

// ------------------------------------------------------------------ feedback

export function toast(message, kind = "info", ms = 4200) {
  if (!message) return;
  const box = h(`div.toast.${kind}`, icon(kind === "error" ? "x" : kind === "success" ? "check" : "sparkle", 16), h("span", String(message)));
  $("#toasts").appendChild(box);
  requestAnimationFrame(() => box.classList.add("in"));
  setTimeout(() => { box.classList.remove("in"); setTimeout(() => box.remove(), 300); }, ms);
}
export const fail = (e) => toast(String(e?.message || e), "error", 7000);

/** Runs a task while a button shows it is busy; errors become a toast. */
export async function busy(button, task) {
  const label = button?.innerHTML;
  if (button) { button.disabled = true; button.classList.add("busy"); }
  try { return await task(); }
  catch (e) { fail(e); return undefined; }
  finally { if (button) { button.disabled = false; button.classList.remove("busy"); button.innerHTML = label; } }
}

/** A centred dialog. Returns { el, close }. */
export function dialog(title, body, actions = [], { wide = false, onClose } = {}) {
  const box = h(`div.dialog${wide ? ".wide" : ""}`,
    h("div.dialog-head", h("h3", title), h("button.icon-btn", { onclick: () => close(), title: tr("Schließen", "Close") }, icon("x"))),
    h("div.dialog-body", body),
    actions.length ? h("div.dialog-foot", actions) : null);
  const shade = h("div.shade", box);
  shade.addEventListener("mousedown", (e) => { if (e.target === shade) close(); });
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  document.body.appendChild(shade);
  requestAnimationFrame(() => shade.classList.add("in"));
  function close() {
    document.removeEventListener("keydown", onKey);
    shade.classList.remove("in");
    setTimeout(() => shade.remove(), 200);
    onClose?.();
  }
  return { el: box, close };
}

export function confirmDialog(title, text, okLabel, danger = false) {
  return new Promise((resolve) => {
    let answered = false;
    const d = dialog(title, h("p.muted", text), [
      h("button.btn.ghost", { onclick: () => { answered = true; d.close(); resolve(false); } }, tr("Abbrechen", "Cancel")),
      h(`button.btn.${danger ? "danger" : "primary"}`, { onclick: () => { answered = true; d.close(); resolve(true); } }, okLabel),
    ], { onClose: () => { if (!answered) resolve(false); } });
  });
}

/** A small menu under a button. items: {label, icon, run, danger} or "-" */
export function menu(anchor, items) {
  document.querySelectorAll(".menu").forEach((m) => m.remove());
  const box = h("div.menu", items.filter(Boolean).map((it) => it === "-"
    ? h("div.menu-sep")
    : h(`button.menu-item${it.danger ? ".danger" : ""}`, { onclick: () => { box.remove(); it.run(); } }, it.icon ? icon(it.icon, 16) : null, h("span", it.label))));
  document.body.appendChild(box);
  const r = anchor.getBoundingClientRect();
  const w = box.offsetWidth, hgt = box.offsetHeight;
  box.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
  box.style.top = (r.bottom + 6 + hgt > innerHeight ? r.top - hgt - 6 : r.bottom + 6) + "px";
  setTimeout(() => document.addEventListener("mousedown", function off(e) {
    if (!box.contains(e.target)) { box.remove(); document.removeEventListener("mousedown", off); }
  }));
}

// ------------------------------------------------------------------ form bits

export function field(label, control, hint) {
  return h("label.field", h("span.field-label", label), control, hint ? h("span.field-hint", hint) : null);
}
export function toggle(checked, onchange) {
  const input = h("input", { type: "checkbox", checked: !!checked });
  if (onchange) input.addEventListener("change", () => onchange(input.checked));
  return h("span.switch", input, h("span.knob"));
}
export function toggleRow(title, hint, checked, onchange) {
  const sw = toggle(checked, onchange);
  return { row: h("label.toggle-row", h("span.toggle-text", h("strong", title), hint ? h("small", hint) : null), sw), input: sw.querySelector("input") };
}
export function select(options, value) {
  const s = h("select.input");
  for (const o of options) {
    const opt = h("option", { value: o.value }, o.label);
    if (o.value === value) opt.selected = true;
    s.appendChild(opt);
  }
  return s;
}
export function segmented(options, value, onpick) {
  const box = h("div.segmented");
  const paint = (v) => box.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === v));
  for (const o of options) box.appendChild(h("button", { "data-v": o.value, onclick: () => { paint(o.value); onpick(o.value); } }, o.label));
  paint(value);
  return box;
}
export const empty = (iconName, title, text, action) =>
  h("div.empty", h("div.empty-ic", icon(iconName, 26)), h("strong", title), text ? h("p", text) : null, action || null);

/** Instance tile picture: a colour by loader and the first letter. */
export function badge(inst, size = 44) {
  return h(`div.badge.l-${inst.loader}`, { style: { width: size + "px", height: size + "px", fontSize: Math.round(size * 0.42) + "px" } },
    (inst.name || "?").trim().charAt(0).toUpperCase());
}

/** Draws a page now and again whenever shared state changes, until the page is left. */
export function live(view, draw, onLeave) {
  draw();
  const off = store.on(draw);
  const watch = new MutationObserver(() => { if (!view.contains(watch.el)) { off(); watch.disconnect(); onLeave?.(); } });
  watch.el = view.firstElementChild;
  watch.observe(view, { childList: true });
}

/** Element.append, but nested arrays are flattened and null/false left out. */
export const put = (el, ...children) => { append(el, children); return el; };

/** Light, dark, or whatever the system says; anything else (an old 1.x theme name) is light. */
const darkQuery = window.matchMedia?.("(prefers-color-scheme: dark)");
let themeChoice = "light";
export function applyTheme(choice) {
  themeChoice = choice === "dark" || choice === "system" ? choice : "light";
  const dark = themeChoice === "dark" || (themeChoice === "system" && darkQuery?.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
export const themeSetting = () => themeChoice;
darkQuery?.addEventListener?.("change", () => applyTheme(themeChoice));
