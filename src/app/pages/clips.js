// "Clips": the replay buffer settings and the saved clips.

import {
  invoke, clear, put, fmtDate, listen, h, icon, tr, fail, toast, empty, toggleRow, dialog, fileSrc, fmtBytes, confirmDialog, field,
} from "../core.js";

const AUDIO = {
  both_clean: ["Computerton und Mikrofon, Mikrofon gesäubert.", "Computer sound and microphone, microphone cleaned up."],
  both: ["Computerton und Mikrofon.", "Computer sound and microphone."],
  system_only: ["Nur der Computerton.", "Computer sound only."],
  mic_only: ["Nur das Mikrofon – schalte „Stereomischung“ in den Windows-Soundeinstellungen ein, um aufzunehmen, was du hörst.", "Microphone only – turn on \"Stereo Mix\" in the Windows sound settings to record what you hear."],
  none: ["Kein Ton – kein Eingang gefunden.", "No sound – no capture input found."],
};

let page = null;
let ffmpegTried = false;
listen("clip-saved", () => { toast(tr("Clip gespeichert", "Clip saved"), "success"); page?.reload(); });
listen("ffmpeg-progress", (e) => { const { done, total } = e.payload || {}; page?.ffmpeg(total > 0 ? `${Math.floor((done / total) * 100)} %` : fmtBytes(done)); });
listen("ffmpeg-finished", (e) => {
  const { ok, message } = e.payload || {};
  toast(ok ? message || tr("Recorder installiert", "Recorder installed") : tr("Recorder-Installation fehlgeschlagen: ", "Recorder install failed: ") + message, ok ? "success" : "error");
  page?.reload(true);
});

export function renderClips(view) {
  const root = h("div.page");
  view.appendChild(root);
  const settingsCard = h("div.card");
  const grid = h("div.clip-grid");
  const state = h("div.banner");
  put(root, 
    h("div.page-head",
      h("div", h("h1", "Clips"), h("p", tr("Die letzten Sekunden deines Spiels, auf Knopfdruck gespeichert.", "The last seconds of your game, saved at the press of a key."))),
      h("div.row",
        h("button.btn.soft", { onclick: () => invoke("open_clip_folder").catch(fail) }, icon("folder", 16), tr("Ordner", "Folder")),
        h("button.btn.primary", { onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { await invoke("save_clip_now"); } catch (err) { fail(err); } b.disabled = false; } }, icon("download", 16), tr("Jetzt speichern", "Save now")))),
    state,
    h("div.split", { style: { gridTemplateColumns: "1fr 360px" } }, h("div", grid), settingsCard));

  let settings = null, status = null, devices = null;

  const drawState = () => {
    let text;
    if (!status.ffmpeg) text = status.installing ? tr("Der Recorder wird installiert …", "Installing the recorder …") : tr("Der Recorder (FFmpeg) fehlt.", "The recorder (FFmpeg) is missing.");
    else if (!settings.enabled && !status.wanted_by_game) text = tr("Aus. Schalte es hier oder im Spielmenü ein.", "Off. Switch it on here or in the game menu.");
    else if (!status.recording) text = tr("Eingeschaltet, aber der Recorder läuft nicht.", "Switched on, but the recorder is not running.");
    else text = (status.wanted_by_game && !settings.enabled ? tr("An, vom Spiel angefordert. ", "On, asked for by the game. ") : tr("Nimmt auf. ", "Recording. ")) + tr(...(AUDIO[status.audio_state] || AUDIO.none)) + (status.pipeline ? ` (${status.pipeline})` : "");
    state.className = "banner" + (status.recording ? "" : " warn");
    clear(state, h("span", status.recording ? h("span.pulse") : icon("film", 16)), h("span.grow", text),
      !status.ffmpeg && !status.installing ? h("button.btn.primary.small", { onclick: installFfmpeg }, tr("Installieren", "Install")) : null);
  };

  const save = async (patch) => {
    const next = { ...settings, ...patch };
    try { status = await invoke("set_clip_settings", { settings: next }); settings = next; drawState(); drawSettings(); } catch (e) { fail(e); }
  };

  const drawSettings = () => {
    const fromGame = status.wanted_by_game;
    const seconds = h("input", { type: "range", min: 10, max: 120, step: 5, value: status.seconds, disabled: fromGame });
    const secLabel = h("span.chip.brand", status.seconds + " s");
    seconds.oninput = () => { secLabel.textContent = seconds.value + " s"; };
    seconds.onchange = () => save({ seconds: Number(seconds.value) || 30 });
    const deviceSelect = (value, key) => {
      const s = h("select.input", h("option", { value: "" }, tr("Automatisch", "Automatic")), (devices || []).map((d) => h("option", { value: d.name, selected: d.name === value }, d.name)));
      s.onchange = () => save({ [key]: s.value });
      return s;
    };
    clear(settingsCard, 
      h("h3", tr("Aufnahme", "Recording")),
      toggleRow(tr("Clips aufnehmen", "Record clips"), tr("Hält die letzten Sekunden im Speicher bereit.", "Keeps the last seconds ready in memory."), settings.enabled, (on) => save({ enabled: on })).row,
      toggleRow(tr("Mikrofon aufnehmen", "Record microphone"), tr("Nimmt deine Stimme mit in den Clip.", "Puts your voice in the clip too."), settings.microphone, (on) => save({ microphone: on })).row,
      settings.microphone ? toggleRow(tr("Rauschunterdrückung", "Noise suppression"), null, settings.noise_cancel, (on) => save({ noise_cancel: on })).row : null,
      h("div.stack", { style: { marginTop: "14px" } },
        field(h("span.spread", tr("Länge", "Length"), secLabel), seconds, fromGame ? tr("Das Spiel bestimmt die Länge gerade.", "The game sets the length right now.") : null),
        devices?.length ? field(tr("Computerton", "Computer sound"), deviceSelect(settings.system_device, "system_device")) : null,
        devices?.length && settings.microphone ? field(tr("Mikrofon", "Microphone"), deviceSelect(settings.mic_device, "mic_device")) : null));
  };

  const drawClips = async () => {
    let clips = [];
    try { clips = await invoke("list_clips"); } catch (e) { fail(e); }
    if (!clips.length) { clear(grid, h("div.card", { style: { gridColumn: "1 / -1" } }, empty("film", tr("Noch keine Clips", "No clips yet"), tr("Drück im Spiel die Clip-Taste oder oben auf „Jetzt speichern“.", "Press the clip key in game or \"Save now\" above.")))); return; }
    clear(grid, ...clips.map((c) => h("div.clip",
      c.poster ? h("img", { src: fileSrc(c.poster), alt: "", loading: "lazy", style: { cursor: "pointer" }, onclick: () => play(c) }) : h("div", { style: { aspectRatio: "16/9", background: "#1e1b4b", display: "grid", placeItems: "center", color: "#fff", cursor: "pointer" }, onclick: () => play(c) }, icon("play", 30)),
      h("div.clip-info",
        h("div", h("div", { style: { fontWeight: 650, fontSize: "13px" } }, fmtDate(c.created, true)), h("div.small.muted", `${Math.round(c.seconds)} s · ${fmtBytes(c.bytes)}`)),
        h("button.icon-btn", { onclick: () => play(c) }, icon("play", 16))))));
  };

  const play = (c) => {
    const video = h("video", { src: fileSrc(c.file), controls: true, autoplay: true, style: { width: "100%", borderRadius: "14px", background: "#000" } });
    const d = dialog(fmtDate(c.created, true), video, [
      h("button.btn.danger", { onclick: async () => {
        if (!(await confirmDialog(tr("Clip löschen?", "Delete clip?"), c.name, tr("Löschen", "Delete"), true))) return;
        try { await invoke("delete_clip", { name: c.name }); d.close(); drawClips(); } catch (e) { fail(e); }
      } }, icon("trash", 16), tr("Löschen", "Delete")),
      h("button.btn.soft", { onclick: () => invoke("open_clip_folder").catch(fail) }, icon("folder", 16), tr("Im Ordner zeigen", "Show in folder")),
    ], { wide: true, onClose: () => video.pause() });
  };

  async function installFfmpeg() {
    try { const note = await invoke("install_ffmpeg"); if (note) toast(note); } catch (e) { fail(e); }
    load(false);
  }

  async function load(withList = true) {
    try { [settings, status] = await Promise.all([invoke("clip_settings"), invoke("clip_status")]); } catch (e) { clear(state, String(e)); return; }
    if (devices == null) devices = await invoke("list_audio_devices").catch(() => []);
    if (!status.ffmpeg && !status.installing && !ffmpegTried) { ffmpegTried = true; installFfmpeg(); }
    drawState();
    drawSettings();
    if (withList) drawClips();
  }

  page = {
    reload: (full) => { if (root.isConnected) load(true); else if (full) page = null; },
    ffmpeg: (text) => { if (root.isConnected) clear(state, icon("download", 16), h("span.grow", tr("Recorder wird geladen … ", "Downloading the recorder … ") + text)); },
  };
  load();
}
