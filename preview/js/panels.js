/* Panels / I/O: everything that drives the desk from outside the mouse.
 *
 *   Companion   the action and feedback map of src/stagegrade/companion.py, with
 *               copyable OSC / HTTP endpoints, a Test trigger per action and the
 *               Bitfocus Companion page export
 *   MIDI        Web MIDI input with a MIDI Learn mapper
 *   Gamepad     the HTML5 Gamepad API, polled once a frame
 *   Bridge      a WebSocket client for a Tangent / Sony MSU-RCP bridge process
 *
 * A browser tab cannot receive OSC or serve HTTP, so in this preview the Companion
 * actions run locally: the map, the endpoints and the export are the real ones, the
 * transport is simulated. MIDI, gamepad and the bridge socket are real inputs.
 *
 * init takes the desk's control surface (see app.js) and touches nothing else.
 */

import {
  ACTIONS,
  DEFAULT_HTTP_PORT,
  DEFAULT_OSC_PORT,
  FEEDBACKS,
  WHEELS,
  companionConfig,
  curlText,
  oscText,
} from "./companion.js";
import { loadJson, saveJson } from "./workspace.js";

const MIDI_KEY = "stagegrade.midi.v1";
const PAD_KEY = "stagegrade.gamepad.v1";
const IO_KEY = "stagegrade.io.v1";
const LOG_LIMIT = 40;

const COPY_ICON = '<svg viewBox="0 0 14 14" aria-hidden="true" focusable="false"><rect x="4.75" y="4.75" width="7" height="7" rx="1.2"/><path d="M9.25 4.75V3.2a1 1 0 0 0-1-1H3.2a1 1 0 0 0-1 1v5.05a1 1 0 0 0 1 1h1.55"/></svg>';

/* What MIDI Learn can bind. wheel and trim take a fader or absolute encoder across
 * their whole range; trigger fires on a button press; slot does both. */
export const MIDI_TARGETS = [
  { id: "lift", label: "Lift master", kind: "wheel" },
  { id: "gamma", label: "Gamma master", kind: "wheel" },
  { id: "gain", label: "Gain master", kind: "wheel" },
  { id: "offset", label: "Offset master", kind: "wheel" },
  { id: "power", label: "Power master", kind: "wheel" },
  { id: "slope", label: "Slope master", kind: "wheel" },
  { id: "exposure", label: "Exposure", kind: "trim" },
  { id: "contrast", label: "Contrast", kind: "trim" },
  { id: "saturation", label: "Saturation", kind: "trim" },
  { id: "temp", label: "Temp", kind: "trim" },
  { id: "tint", label: "Tint", kind: "trim" },
  { id: "take", label: "Take", kind: "trigger", action: ["take", {}] },
  { id: "bypass", label: "Bypass", kind: "trigger", action: ["grade/bypass", { state: "toggle" }] },
  { id: "false_color", label: "False color", kind: "trigger", action: ["grade/false_color", { state: "toggle" }] },
  { id: "slot", label: "Slot select", kind: "slot" },
];

/* The JSON a bridge process exchanges with the desk, one object per WebSocket text
 * frame. Shown in the drawer and implemented below. */
export const BRIDGE_PROTOCOL = `Bridge to StageGrade
  {"type":"hello","device":"tangent-wave"}
  {"type":"action","id":"wheel/nudge",
   "params":{"wheel":"gain","axis":"x",
             "delta":0.004}}
  {"type":"tally","program":"cam2"}
  {"type":"select","camera":"cam3"}
  {"type":"ping"}

StageGrade to bridge
  {"type":"hello","app":"stagegrade",
   "protocol":1,"cameras":["cam1"],
   "scenes":["walk-in"]}
  {"type":"feedback","selected":"cam1",
   "program":"cam1","scene":"walk-in",
   "preloaded":"","bypass":false,
   "false_color":false,
   "pipeline":"rec709_sdr","monitor":"sdr"}
  {"type":"ack","id":"wheel/nudge",
   "result":"neutral gain x +0.004"}
  {"type":"error","id":"slot/select",
   "message":"no camera cam9"}
  {"type":"pong"}

One JSON object per WebSocket text frame.
"action" takes any id from the Companion map,
with the same parameters. "feedback" is sent
on connect and again on every change.`;

const TANGENT_MAP = [
  ["Trackball 1 · 2 · 3", "wheel/nudge  lift · gamma · gain  x, y"],
  ["Ring 1 · 2 · 3", "wheel/nudge  lift · gamma · gain  master"],
  ["Alt + balls (Element Tk)", "wheel/nudge  offset · power · slope"],
  ["Knobs (Element Kb, Wave)", "trim/nudge  exposure, contrast, pivot, saturation, temp, tint"],
  ["Ball / ring reset", "grade/reset  wheels"],
  ["Bypass · A/B keys", "grade/bypass · pipeline/toggle_sdr_hdr"],
  ["Transport next / previous", "slot/select  next or previous camera"],
  ["F keys (Element Bt)", "scene/preload <scene> · scene/go · take · grade/false_color"],
];

const SONY_MAP = [
  ["MSU camera select", "select  {camera}  (follows when Follow RCP select is on)"],
  ["RCP panel active / call", "select  {camera}"],
  ["Red tally from the switcher", "tally  {program}  (follows when Follow tally is on)"],
  ["Iris · master black", "trim/nudge exposure · wheel/nudge lift master"],
  ["Master gamma · saturation", "wheel/nudge gamma master · trim/nudge saturation"],
  ["Scene file recall 1–5", "scene/preload <scene>, then scene/go"],
];

function $(id) {
  return document.getElementById(id);
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;         // static icon markup only
    else if (key === "data") Object.assign(node.dataset, value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) node.append(child);
  return node;
}

function clock() {
  const now = new Date();
  return [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function log(list, text, error = false) {
  const item = el("li", error ? { class: "err" } : {}, [el("b", { text: clock() }), ` ${text}`]);
  list.prepend(item);
  while (list.children.length > LOG_LIMIT) list.lastElementChild.remove();
}

function setPill(pill, text, kind = "") {
  pill.textContent = text;
  pill.className = kind ? `pill ${kind}` : "pill";
}

function setButtonText(button, text) {
  button.lastChild.textContent = text;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API needs a secure context and focus; fall back to a selection copy.
    const area = el("textarea", { "aria-hidden": "true", style: "position:fixed;left:-999px;top:0" });
    area.value = text;
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    area.remove();
    return ok;
  }
}

function port(input, fallback) {
  const n = Math.round(Number(input.value));
  return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : fallback;
}

/* MIDI bytes to something bindable. key names the physical control. */
export function parseMidi(data) {
  if (!data || data.length < 2) return null;
  const status = data[0] & 0xf0;
  const ch = (data[0] & 0x0f) + 1;
  const d1 = data[1];
  const d2 = data[2] ?? 0;
  if (status === 0xb0) {
    return { key: `cc:${ch}:${d1}`, value: d2 / 127, on: d2 >= 64, kind: "cc", text: `CC ${d1} ch ${ch} = ${d2}` };
  }
  if (status === 0x90 && d2 > 0) {
    return { key: `note:${ch}:${d1}`, value: d2 / 127, on: true, kind: "note", text: `Note ${d1} on ch ${ch} vel ${d2}` };
  }
  if (status === 0x80 || status === 0x90) {
    return { key: `note:${ch}:${d1}`, value: 0, on: false, kind: "note", text: `Note ${d1} off ch ${ch}` };
  }
  if (status === 0xe0) {
    const v = (d2 << 7) | d1;
    return { key: `pb:${ch}:0`, value: v / 16383, on: v > 8192, kind: "pb", text: `Pitch bend ch ${ch} = ${v}` };
  }
  return null;
}

export function bindingLabel(key) {
  if (!key) return "unbound";
  const [kind, ch, number] = key.split(":");
  if (kind === "cc") return `CC ${number} · ch ${ch}`;
  if (kind === "note") return `Note ${number} · ch ${ch}`;
  return `Bend · ch ${ch}`;
}

/* Stick deflection with the deadzone taken out and the rest rescaled to 0..1. */
export function deadzone(value, zone) {
  const mag = Math.abs(value);
  if (mag <= zone) return 0;
  return Math.sign(value) * Math.min(1, (mag - zone) / Math.max(1e-6, 1 - zone));
}

export function initPanels(surface) {
  const show = surface.show();
  const live = { midi: false, pad: false, bridge: false };

  /* ---- drawer state ------------------------------------------------------------- */
  function paintState() {
    const names = [live.bridge && "BRIDGE", live.midi && "MIDI", live.pad && "GAMEPAD"].filter(Boolean);
    if (names.length) setPill($("io-state"), `CONNECTED · ${names.join(" + ")}`, "ok");
    else setPill($("io-state"), "SIMULATED", "sim");
    $("io-state").title = names.length
      ? "Live input from hardware. Companion OSC / HTTP is still simulated in the browser."
      : "No hardware attached: actions run locally in this tab.";
  }

  const tabs = [...document.querySelectorAll("#io-tabs [data-io]")];
  function showTab(name) {
    for (const tab of tabs) {
      const on = tab.dataset.io === name;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      $(`io-${tab.dataset.io}`).hidden = !on;
    }
    saveJson(IO_KEY, { tab: name });
  }
  for (const tab of tabs) tab.addEventListener("click", () => showTab(tab.dataset.io));
  $("io-tabs").addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const at = tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
    const next = tabs[(at + step + tabs.length) % tabs.length];
    showTab(next.dataset.io);
    next.focus();
  });
  const savedTab = loadJson(IO_KEY, {}).tab;
  showTab(tabs.some((tab) => tab.dataset.io === savedTab) ? savedTab : "companion");

  /* ---- Companion ------------------------------------------------------------------ */
  let transport = "osc";
  const rows = new Map();
  const defaults = {
    "slot/select": { camera: show.cameras[1]?.[0] ?? show.cameras[0][0] },
    "scene/preload": { scene: show.scenes[1] ?? show.scenes[0] },
    "wheel/nudge": { wheel: "gain", axis: "master", delta: 0.02 },
    "trim/nudge": { param: "exposure", delta: 0.1 },
  };

  function choicesFor(param) {
    if (param.name === "camera") return show.cameras.map(([id]) => id);
    if (param.name === "scene") return show.scenes;
    return param.choices || null;
  }

  function rowParams(row) {
    const params = {};
    for (const [name, control] of row.controls) {
      params[name] = control.type === "number" ? Number(control.value) : control.value;
    }
    return params;
  }

  function endpointText(row) {
    const host = $("cmp-host").value.trim() || "127.0.0.1";
    try {
      if (transport === "http") {
        return curlText(row.action.id, rowParams(row), `http://${host}:${port($("cmp-http-port"), DEFAULT_HTTP_PORT)}`);
      }
      return `${host}:${port($("cmp-osc-port"), DEFAULT_OSC_PORT)} ${oscText(row.action.id, rowParams(row))}`;
    } catch (err) {
      return err.message;
    }
  }

  function paintEndpoints() {
    for (const row of rows.values()) {
      const text = endpointText(row);
      row.endpoint.textContent = text;
      row.endpoint.title = text;
    }
    for (const btn of $("cmp-transport").querySelectorAll("[data-transport]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.transport === transport));
    }
  }

  function fire(row) {
    const params = rowParams(row);
    try {
      const result = surface.execute(row.action.id, params);
      log($("cmp-log"), `${row.action.id} → ${result}`);
      row.node.classList.add("fired");
      setTimeout(() => row.node.classList.remove("fired"), 260);
    } catch (err) {
      log($("cmp-log"), `${row.action.id} failed: ${err.message}`, true);
    }
  }

  for (const action of ACTIONS) {
    const controls = new Map();
    const paramBox = el("div", { class: "act-params" });
    for (const param of action.params) {
      const choices = choicesFor(param);
      const preset = defaults[action.id]?.[param.name] ?? param.default;
      let control;
      if (choices) {
        control = el("select", { "aria-label": `${action.id} ${param.name}`, title: param.description });
        for (const choice of choices) control.append(el("option", { value: choice, text: choice }));
        if (preset !== undefined) control.value = String(preset);
      } else {
        control = el("input", { type: "number", step: "any", "aria-label": `${action.id} ${param.name}`, title: param.description });
        control.value = String(preset ?? 0);
      }
      control.addEventListener("input", paintEndpoints);
      control.addEventListener("change", paintEndpoints);
      controls.set(param.name, control);
      paramBox.append(control);
    }
    const test = el("button", { type: "button", class: "act-test", title: `Run ${action.id} on this desk`, text: "Test" });
    const endpoint = el("code");
    const copy = el("button", { type: "button", class: "icon-btn act-copy", title: "Copy endpoint", "aria-label": `Copy ${action.id} endpoint`, html: COPY_ICON });
    const node = el("div", { class: "io-action", data: { action: action.id } }, [
      el("div", { class: "io-action-head" }, [el("code", { text: action.id, title: action.description }), paramBox, test]),
      el("div", { class: "io-endpoint" }, [endpoint, copy]),
    ]);
    const row = { action, controls, endpoint, node };
    rows.set(action.id, row);
    test.addEventListener("click", () => fire(row));
    copy.addEventListener("click", async () => {
      const ok = await copyText(endpointText(row));
      copy.classList.toggle("copied", ok);
      copy.title = ok ? "Copied" : "Copy failed: select the text instead";
      setTimeout(() => { copy.classList.remove("copied"); copy.title = "Copy endpoint"; }, 1400);
    });
    $("cmp-actions").append(node);
  }

  const feedbackCells = new Map();
  for (const fb of FEEDBACKS) {
    const value = el("dd", { text: "" });
    feedbackCells.set(fb.id, value);
    $("cmp-feedback").append(el("div", { title: `${fb.description} OSC ${fb.osc.address}` }, [el("dt", { text: fb.id }), value]));
  }

  function paintFeedback(values) {
    for (const [id, cell] of feedbackCells) {
      const value = values[id];
      cell.textContent = typeof value === "boolean" ? (value ? "1" : "0") : value === "" ? "—" : String(value);
    }
  }

  for (const id of ["cmp-host", "cmp-osc-port", "cmp-http-port"]) $(id).addEventListener("input", paintEndpoints);
  $("cmp-transport").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-transport]");
    if (!btn) return;
    transport = btn.dataset.transport;
    paintEndpoints();
  });

  function exportConfig() {
    return companionConfig({
      cameras: show.cameras,
      scenes: show.scenes,
      host: $("cmp-host").value.trim() || "127.0.0.1",
      oscPort: port($("cmp-osc-port"), DEFAULT_OSC_PORT),
      httpPort: port($("cmp-http-port"), DEFAULT_HTTP_PORT),
      transport,
    });
  }

  $("cmp-download").addEventListener("click", () => {
    const text = `${JSON.stringify(exportConfig(), null, 2)}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const link = el("a", { href: url, download: `stagegrade-${transport}.companionconfig` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    log($("cmp-log"), `exported stagegrade-${transport}.companionconfig (${text.length} bytes)`);
  });
  paintEndpoints();

  /* ---- MIDI ------------------------------------------------------------------------ */
  const midi = { bindings: loadJson(MIDI_KEY, {}).bindings || {}, learning: null, held: new Map(), access: null };
  const midiRows = new Map();

  function saveMidi() {
    saveJson(MIDI_KEY, { bindings: midi.bindings });
  }

  function paintMidiMap() {
    for (const [id, row] of midiRows) {
      const key = midi.bindings[id];
      row.code.textContent = midi.learning === id ? "move a control…" : bindingLabel(key);
      row.code.classList.toggle("bound", !!key);
      row.learn.classList.toggle("learning", midi.learning === id);
      row.learn.textContent = midi.learning === id ? "Cancel" : "Learn";
      row.clear.disabled = !key;
    }
  }

  for (const target of MIDI_TARGETS) {
    const code = el("code");
    const learn = el("button", { type: "button", text: "Learn", title: `Bind a MIDI control to ${target.label}` });
    const clear = el("button", { type: "button", class: "icon-btn", title: `Clear ${target.label}`, "aria-label": `Clear ${target.label}`, html: '<svg viewBox="0 0 14 14" aria-hidden="true" focusable="false"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7"/></svg>' });
    learn.addEventListener("click", () => {
      midi.learning = midi.learning === target.id ? null : target.id;
      paintMidiMap();
    });
    clear.addEventListener("click", () => {
      delete midi.bindings[target.id];
      saveMidi();
      paintMidiMap();
    });
    midiRows.set(target.id, { code, learn, clear });
    $("midi-map").append(el("div", { class: "io-map-row", data: { target: target.id } }, [el("span", { text: target.label }), code, learn, clear]));
  }
  $("midi-clear").addEventListener("click", () => {
    midi.bindings = {};
    midi.learning = null;
    saveMidi();
    paintMidiMap();
  });

  function applyMidi(target, msg, rising) {
    if (target.kind === "wheel") {
      if (msg.kind !== "note") surface.setWheelMasterAt(target.id, msg.value);
    } else if (target.kind === "trim") {
      if (msg.kind !== "note") surface.setTrimAt(target.id, msg.value);
    } else if (target.kind === "trigger") {
      if (rising) surface.execute(...target.action);
    } else if (target.kind === "slot") {
      if (msg.kind === "note") { if (rising) surface.stepSlot(1); }
      else surface.selectSlotAt(msg.value);
    }
  }

  /* One MIDI message in: learn it or run what is bound to it. */
  function handleMidi(data, source = "") {
    const msg = parseMidi(data);
    if (!msg) return null;
    const was = midi.held.get(msg.key) || false;
    midi.held.set(msg.key, msg.on);
    const rising = msg.on && !was;
    if (midi.learning) {
      if (msg.kind === "note" && !msg.on) return msg;
      for (const [id, key] of Object.entries(midi.bindings)) {
        if (key === msg.key) delete midi.bindings[id];      // one control, one target
      }
      midi.bindings[midi.learning] = msg.key;
      log($("midi-log"), `${msg.text} → learned ${MIDI_TARGETS.find((t) => t.id === midi.learning).label}`);
      midi.learning = null;
      saveMidi();
      paintMidiMap();
      return msg;
    }
    const hits = MIDI_TARGETS.filter((target) => midi.bindings[target.id] === msg.key);
    try {
      for (const target of hits) applyMidi(target, msg, rising);
      log($("midi-log"), `${source ? `${source} · ` : ""}${msg.text}${hits.length ? ` → ${hits.map((t) => t.label).join(", ")}` : ""}`);
    } catch (err) {
      log($("midi-log"), `${msg.text} failed: ${err.message}`, true);
    }
    return msg;
  }

  function paintMidiInputs() {
    const inputs = midi.access ? [...midi.access.inputs.values()] : [];
    for (const input of inputs) {
      input.onmidimessage = (e) => handleMidi(e.data, input.name || "");
    }
    $("midi-inputs").textContent = inputs.length
      ? inputs.map((input) => input.name || "Unnamed input").join(" · ")
      : "No inputs";
    live.midi = inputs.length > 0;
    if (midi.access) setPill($("midi-state"), inputs.length ? `${inputs.length} INPUT${inputs.length === 1 ? "" : "S"}` : "NO DEVICES", inputs.length ? "ok" : "");
    paintState();
  }

  async function enableMidi() {
    if (typeof navigator.requestMIDIAccess !== "function") {
      setPill($("midi-state"), "NOT SUPPORTED", "warn");
      $("midi-inputs").textContent = "This browser has no Web MIDI. Chrome, Edge and Firefox do.";
      log($("midi-log"), "Web MIDI is not available in this browser", true);
      return;
    }
    setPill($("midi-state"), "REQUESTING");
    try {
      midi.access = await navigator.requestMIDIAccess({ sysex: false });
      midi.access.onstatechange = paintMidiInputs;
      setButtonText($("midi-enable"), "Rescan");
      paintMidiInputs();
      log($("midi-log"), `Web MIDI ready · ${midi.access.inputs.size} input${midi.access.inputs.size === 1 ? "" : "s"}`);
    } catch (err) {
      setPill($("midi-state"), "BLOCKED", "warn");
      $("midi-inputs").textContent = "MIDI access was refused. Allow it in the site permissions and press Enable again.";
      log($("midi-log"), `MIDI access refused: ${err.message || err.name}`, true);
    }
  }
  $("midi-enable").addEventListener("click", enableMidi);
  paintMidiMap();

  /* ---- Gamepad ---------------------------------------------------------------------- */
  const savedPad = loadJson(PAD_KEY, {});
  const pad = {
    enabled: savedPad.enabled !== false,
    deadzone: Number.isFinite(savedPad.deadzone) ? Math.min(0.5, Math.max(0, savedPad.deadzone)) : 0.12,
    sensitivity: Number.isFinite(savedPad.sensitivity) ? Math.min(3, Math.max(0.1, savedPad.sensitivity)) : 1,
    wheel: WHEELS.includes(savedPad.wheel) ? savedPad.wheel : "offset",
    held: [],
    axisRows: [],
    last: 0,
    name: "",
  };
  const AXIS_NAMES = ["LX", "LY", "RX", "RY"];

  function savePad() {
    saveJson(PAD_KEY, { enabled: pad.enabled, deadzone: pad.deadzone, sensitivity: pad.sensitivity, wheel: pad.wheel });
  }

  function paintPadControls() {
    $("pad-enable").checked = pad.enabled;
    $("pad-deadzone").value = String(pad.deadzone);
    $("pad-deadzone-val").textContent = pad.deadzone.toFixed(2);
    $("pad-sensitivity").value = String(pad.sensitivity);
    $("pad-sensitivity-val").textContent = pad.sensitivity.toFixed(2);
    $("pad-wheel").textContent = surface.wheelSpec(pad.wheel).label;
  }

  function paintAxes(axes) {
    const count = Math.min(axes.length, AXIS_NAMES.length);
    if (pad.axisRows.length !== count) {
      $("pad-axes").textContent = "";
      pad.axisRows = [];
      for (let i = 0; i < count; i++) {
        const bar = el("i");
        const value = el("b", { text: "0.00" });
        $("pad-axes").append(el("div", { class: "pad-axis" }, [AXIS_NAMES[i], bar, value]));
        pad.axisRows.push({ bar, value });
      }
    }
    for (let i = 0; i < count; i++) {
      const v = Math.max(-1, Math.min(1, axes[i] || 0));
      pad.axisRows[i].bar.style.setProperty("--v", v.toFixed(3));
      pad.axisRows[i].value.textContent = v.toFixed(2);
    }
  }

  function cycleWheel(step) {
    pad.wheel = WHEELS[(WHEELS.indexOf(pad.wheel) + step + WHEELS.length) % WHEELS.length];
    surface.showWheel(pad.wheel);
    savePad();
    paintPadControls();
  }

  /* One poll of one pad. source is a Gamepad, or any { axes, buttons } for tests. */
  function stepPad(source, dt) {
    const axes = source.axes || [];
    const pressed = (i) => !!source.buttons?.[i]?.pressed;
    const analog = (i) => Number(source.buttons?.[i]?.value) || 0;
    const edge = (i) => {
      const now = pressed(i);
      const rising = now && !pad.held[i];
      pad.held[i] = now;
      return rising;
    };
    paintAxes(axes);
    const spec = surface.wheelSpec(pad.wheel);
    const k = pad.sensitivity * dt;
    // Left stick: the puck. Radial deadzone, so diagonals are not favoured.
    const lx = axes[0] || 0;
    const ly = axes[1] || 0;
    const mag = Math.hypot(lx, ly);
    const push = deadzone(Math.min(1, mag), pad.deadzone);
    if (push > 0) {
      const scale = (push / mag) * spec.range * 0.9 * k;
      if (lx) surface.execute("wheel/nudge", { wheel: pad.wheel, axis: "x", delta: lx * scale });
      if (ly) surface.execute("wheel/nudge", { wheel: pad.wheel, axis: "y", delta: -ly * scale });
    }
    // Right stick Y, or the twist axis of a three-axis joystick: the master.
    const lift = deadzone(axes.length >= 4 ? -(axes[3] || 0) : (axes[2] || 0), pad.deadzone);
    if (lift) surface.execute("wheel/nudge", { wheel: pad.wheel, axis: "master", delta: lift * spec.masterSpan * 0.6 * k });
    const stops = deadzone(analog(7), pad.deadzone) - deadzone(analog(6), pad.deadzone);
    if (stops) surface.execute("trim/nudge", { param: "exposure", delta: stops * k });
    if (edge(4)) cycleWheel(-1);
    if (edge(5)) cycleWheel(1);
    if (edge(14)) surface.stepSlot(-1);
    if (edge(15)) surface.stepSlot(1);
    if (edge(0)) surface.execute("take");
    if (edge(1)) surface.execute("grade/bypass", { state: "toggle" });
    if (edge(2)) surface.execute("grade/false_color", { state: "toggle" });
    if (edge(3)) surface.execute("grade/reset", { scope: "all" });
  }

  function firstPad() {
    if (typeof navigator.getGamepads !== "function") return undefined;
    try {
      return [...navigator.getGamepads()].find((p) => p && p.connected) || null;
    } catch {
      return undefined;       // blocked by permissions policy
    }
  }

  function pollPad(now) {
    requestAnimationFrame(pollPad);
    const dt = Math.min(0.05, Math.max(0, (now - pad.last) / 1000));
    pad.last = now;
    const source = pad.enabled ? firstPad() : null;
    const wasLive = live.pad;
    live.pad = !!source;
    if (source) {
      if (pad.name !== source.id) {
        pad.name = source.id;
        $("pad-name").textContent = source.id;
        setPill($("pad-state"), "CONNECTED", "ok");
      }
      try {
        stepPad(source, dt);
      } catch (err) {
        console.warn("gamepad", err);
      }
    } else if (wasLive || pad.name !== "") {
      pad.name = "";
      setPill($("pad-state"), pad.enabled ? "NO GAMEPAD" : "OFF");
      $("pad-name").textContent = pad.enabled ? "Press a button on the controller to wake it" : "Gamepad input is off";
    }
    if (wasLive !== live.pad) paintState();
  }

  $("pad-enable").addEventListener("change", (e) => {
    pad.enabled = e.target.checked;
    pad.name = " ";             // force the status line to repaint
    savePad();
  });
  $("pad-deadzone").addEventListener("input", (e) => {
    pad.deadzone = Number(e.target.value);
    savePad();
    paintPadControls();
  });
  $("pad-sensitivity").addEventListener("input", (e) => {
    pad.sensitivity = Number(e.target.value);
    savePad();
    paintPadControls();
  });
  paintPadControls();
  paintAxes([0, 0, 0, 0]);
  if (firstPad() === undefined) {
    setPill($("pad-state"), "NOT SUPPORTED", "warn");
    $("pad-name").textContent = "This browser does not expose the Gamepad API here.";
  } else {
    requestAnimationFrame(pollPad);
  }

  /* ---- Tangent / OSC bridge ------------------------------------------------------------ */
  let socket = null;
  $("bridge-protocol").textContent = BRIDGE_PROTOCOL;
  for (const [table, map] of [[$("bridge-tangent"), TANGENT_MAP], [$("bridge-sony"), SONY_MAP]]) {
    const body = el("tbody");
    for (const [control, message] of map) body.append(el("tr", {}, [el("th", { text: control }), el("td", {}, [el("code", { text: message })])]));
    table.append(body);
  }

  function send(message) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  /* One bridge message in. reply defaults to the socket; tests pass their own. */
  function handleBridge(message, reply = send) {
    if (!message || typeof message !== "object") {
      log($("bridge-log"), "ignored: not a JSON object", true);
      return;
    }
    const list = $("bridge-log");
    if (message.type === "action") {
      try {
        const result = surface.execute(String(message.id), message.params ?? message.args ?? {});
        reply({ type: "ack", id: message.id, result });
        log(list, `${message.id} → ${result}`);
      } catch (err) {
        reply({ type: "error", id: message.id, message: err.message });
        log(list, `${message.id} failed: ${err.message}`, true);
      }
    } else if (message.type === "tally") {
      if (!$("bridge-tally").checked) log(list, `tally ${message.program} ignored (Follow tally is off)`);
      else if (surface.setProgram(String(message.program))) log(list, `tally → program ${message.program}`);
      else log(list, `tally: no camera ${message.program}`, true);
    } else if (message.type === "select") {
      if (!$("bridge-select").checked) {
        log(list, `select ${message.camera} ignored (Follow RCP select is off)`);
        return;
      }
      try {
        log(list, `RCP → ${surface.execute("slot/select", { camera: String(message.camera) })}`);
      } catch (err) {
        reply({ type: "error", id: "slot/select", message: err.message });
        log(list, err.message, true);
      }
    } else if (message.type === "hello") {
      log(list, `bridge says hello${message.device ? ` · ${message.device}` : ""}`);
    } else if (message.type === "ping") {
      reply({ type: "pong" });
    } else {
      log(list, `unknown message type ${JSON.stringify(message.type)}`, true);
    }
  }

  function bridgeClosed(text) {
    socket = null;
    live.bridge = false;
    setPill($("bridge-state"), "DISCONNECTED");
    setButtonText($("bridge-connect"), "Connect");
    if (text) log($("bridge-log"), text);
    paintState();
  }

  function connectBridge() {
    if (socket) {
      socket.close();
      return;
    }
    const url = $("bridge-url").value.trim();
    let next;
    try {
      next = new WebSocket(url);
    } catch (err) {
      log($("bridge-log"), `bad bridge URL: ${err.message}`, true);
      return;
    }
    socket = next;
    setPill($("bridge-state"), "CONNECTING");
    setButtonText($("bridge-connect"), "Cancel");
    next.onopen = () => {
      live.bridge = true;
      setPill($("bridge-state"), "CONNECTED", "ok");
      setButtonText($("bridge-connect"), "Disconnect");
      log($("bridge-log"), `connected to ${url}`);
      send({ type: "hello", app: "stagegrade", protocol: 1, cameras: show.cameras.map(([id]) => id), scenes: show.scenes });
      send({ type: "feedback", ...surface.feedback() });
      paintState();
    };
    next.onmessage = (e) => {
      let message = null;
      try { message = JSON.parse(e.data); } catch { message = null; }
      handleBridge(message);
    };
    next.onerror = () => {
      if (socket === next && next.readyState !== 1) log($("bridge-log"), `no bridge at ${url}`, true);
    };
    next.onclose = () => {
      if (socket === next) bridgeClosed(live.bridge ? "bridge closed the connection" : "");
    };
  }
  $("bridge-connect").addEventListener("click", connectBridge);

  /* ---- feedback fan-out ------------------------------------------------------------------ */
  surface.subscribe((values) => {
    paintFeedback(values);
    send({ type: "feedback", ...values });
  });
  paintFeedback(surface.feedback());
  paintState();

  // For the console and for automated checks: feed the handlers without hardware.
  return {
    midi: (bytes) => handleMidi(bytes, "injected"),
    learn(targetId) { midi.learning = targetId; paintMidiMap(); },
    bindings: () => ({ ...midi.bindings }),
    gamepad: (source, dt = 1 / 60) => stepPad(source, dt),
    bridge: (message, reply) => handleBridge(message, reply),
    exportConfig,
    showTab,
  };
}
