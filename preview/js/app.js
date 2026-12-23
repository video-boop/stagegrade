/* StageGrade virtual preview: the desk controller.
 *
 * State lives here. The other modules are instruments this file plays:
 *
 *   color.js      the Rec.709 bake, CDL, trim (unchanged contract)
 *   pipeline.js   SDR / HDR / dual pipelines, the SDR deliverable, scope scales
 *   viewer.js     WebGL monitors          scopes.js     waveform and vectorscope
 *   wheels.js     colour wheels           workspace.js  panes, presets, splitters
 *   companion.js  the control map         panels.js     Companion, MIDI, gamepad, bridge
 *
 * Every change marks what it touched (a camera to rebake, the controls to repaint) and
 * the animation frame does the work once, so a wheel drag costs one bake per frame.
 */

import {
  LUT_SIZE,
  TRIM_RANGES,
  clamp,
  clampTrim,
  identityCdl,
  identityLgg,
  loadBinaryLut,
  neutralTrim,
  parseCube,
} from "./color.js";
import { actionById, bindParams, nudgeWheel } from "./companion.js";
import { initPanels } from "./panels.js";
import {
  HDR_PIPELINES,
  PIPELINES,
  SCOPE_SCALES,
  SDR_TRIM_RANGES,
  bakePipeline,
  clampSdrTrim,
  falseColorBands,
  falseColorRamp,
  isDual,
  isHdr,
  lumaFor,
  nativeScale,
  neutralSdrTrim,
  nitsToScale,
  pqEncode,
  primaryOf,
} from "./pipeline.js";
import { loadStills, renderPlate } from "./plates.js";
import { Vectorscope, WAVEFORM_MODES, WaveformScope, neutralResponse, sampleSignal } from "./scopes.js";
import { LutViewer } from "./viewer.js";
import { ColorWheel, joinTriple, splitTriple } from "./wheels.js";
import { PRESETS, Workspace, bindSplitter } from "./workspace.js";

const SHOW = {
  cameras: [
    { id: "cam1", name: "Wide", colorSpace: "S-Log3 S-Gamut3.Cine", lutKey: "slog3", boxRange: "legal", driver: "sim · 2 slot" },
    { id: "cam2", name: "Lead", colorSpace: "S-Log3 S-Gamut3.Cine", lutKey: "slog3", boxRange: "legal", driver: "sim · 2 slot" },
    { id: "cam3", name: "Band", colorSpace: "CanonLog3 CinemaGamut D55", lutKey: "canonlog3", boxRange: "legal", driver: "sim · 2 slot" },
    { id: "cam4", name: "Vocals", colorSpace: "S-Log3 S-Gamut3.Cine", lutKey: "slog3", boxRange: "legal", driver: "sim · 2 slot" },
    { id: "cam5", name: "Crowd", colorSpace: "CanonLog3 CinemaGamut D55", lutKey: "canonlog3", boxRange: "legal", driver: "sim · 2 slot" },
    { id: "cam6", name: "Stage", colorSpace: "S-Log3 S-Gamut3.Cine", lutKey: "slog3", boxRange: "legal", driver: "sim · 2 slot" },
  ],
  looks: {
    neutral: { name: "neutral", cdl: identityCdl(), lgg: identityLgg(), lutFile: null },
    warm: { name: "warm", cdl: { slope: [1.06, 1.0, 0.93], offset: [0, 0, 0], power: [1, 1, 1], sat: 1.08 }, lgg: identityLgg(), lutFile: null },
    intimate: { name: "intimate", cdl: { slope: [1.03, 0.99, 0.95], offset: [0, 0, 0], power: [1.04, 1.04, 1.04], sat: 0.9 }, lgg: identityLgg(), lutFile: null },
    cool: { name: "cool", cdl: { slope: [0.95, 1.0, 1.06], offset: [0, 0, 0], power: [1, 1, 1], sat: 0.95 }, lgg: identityLgg(), lutFile: null },
    film: { name: "film", cdl: identityCdl(), lgg: identityLgg(), lutFile: "per-camera" },
  },
  scenes: {
    "walk-in": { "*": { look: "neutral", trim: neutralTrim() } },
    "praise-warm": { "*": { look: "warm", trim: neutralTrim() }, cam3: { look: "warm", trim: { ...neutralTrim(), exposure: 0.2 } } },
    "praise-intimate": { "*": { look: "intimate", trim: { ...neutralTrim(), contrast: 1.05 } } },
    "sermon-neutral": { "*": { look: "neutral", trim: { ...neutralTrim(), saturation: 0.95 } } },
    prayer: { "*": { look: "cool", trim: { ...neutralTrim(), exposure: -0.2, saturation: 0.85 } } },
  },
};

/* The six wheels. min / max are the limits src/stagegrade/companion.py nudges within;
 * range is the colour offset with the puck at the rim, masterSpan the fader's half travel. */
const WHEEL_SPECS = {
  offset: { label: "Offset", owner: "cdl", neutral: 0, min: -1, max: 1, range: 0.12, masterSpan: 0.2 },
  power: { label: "Power", owner: "cdl", neutral: 1, min: 0.1, max: 4, range: 0.35, masterSpan: 0.6 },
  slope: { label: "Slope", owner: "cdl", neutral: 1, min: 0, max: 4, range: 0.35, masterSpan: 0.6 },
  lift: { label: "Lift", owner: "lgg", neutral: 0, min: -1, max: 1, range: 0.12, masterSpan: 0.2 },
  gamma: { label: "Gamma", owner: "lgg", neutral: 1, min: 0.1, max: 4, range: 0.35, masterSpan: 0.6 },
  gain: { label: "Gain", owner: "lgg", neutral: 1, min: 0, max: 4, range: 0.35, masterSpan: 0.6 },
};
const WHEEL_TAB = { offset: "cdl", power: "cdl", slope: "cdl", lift: "primary", gamma: "primary", gain: "primary" };

const VIEWS = ["graded", "bypass", "log", "split", "false"];
const COMPARES = ["side", "split", "ab"];
const TRIM_DIGITS = { exposure: 2, contrast: 2, pivot: 2, saturation: 2, temp: 2, tint: 2 };
const SDR_DIGITS = { exposure: 2, rolloff: 2, saturation: 2, lift: 3, gamma: 2, gain: 2 };
const NEUTRAL_LOOK = { name: "bypass", cdl: identityCdl(), lgg: identityLgg(), lut: null };
const RAW = { lut: -1, ramp: -1, legal: false };

const state = {
  assets: null,
  filmLuts: {},
  selected: "cam1",
  program: "cam1",
  preview: "cam2",
  scene: "walk-in",
  preloaded: null,
  plate: "stage",
  plateRev: 0,
  linkAll: false,
  cameras: {},
  stills: {},
  bakeMs: 0,
  uploads: 0,
  pipeline: { mode: "rec709_sdr", hdr: "rec2020_pq", peak: 1000 },
  monitor: "sdr",            // the deliverable on the program monitor and the slots: hdr | sdr
  view: "split",             // graded | bypass | log | split | false
  lastView: "graded",        // where False Color returns to
  compare: "side",           // dual pipeline: side | split | ab
  splitAt: 0.5,
  colorTab: "cdl",
  scope: {
    source: "sel",           // sel | pgm
    signal: "hdr",           // dual pipeline: hdr | sdr | dual
    wfMode: "parade",
    scale: "ire",
    scaleAuto: true,         // follow the pipeline until the operator picks a scale
    wfGain: 1,
    curve: false,
    gamut: "rec709",
    gamutAuto: true,
    zoom: 1,
    vsGain: 1,
  },
};

const wheels = {};
const monitors = {};
const scopeUnits = [];
const dirtyBakes = new Set();
const listeners = new Set();
const rampCache = new Map();
let ws = null;
let needPaint = true;
let scopeDirty = true;
let curveDirty = true;
let lastFeedback = "";
let flashUntil = 0;
let legendKey = "";

function $(id) {
  return document.getElementById(id);
}

function camera(id) {
  return SHOW.cameras.find((c) => c.id === id);
}

function camState(id) {
  return state.cameras[id];
}

function selected() {
  return camState(state.selected);
}

function selectedLook() {
  return SHOW.looks[selected().look];
}

function invalidate() {
  needPaint = true;
  scopeDirty = true;
  curveDirty = true;
}

function flash(message, ms = 2600) {
  $("status-line").textContent = message;
  $("status-line").title = message;
  flashUntil = performance.now() + ms;
}

/* ---- baking ------------------------------------------------------------------------ */
function lookFor(cam, lookName) {
  const look = SHOW.looks[lookName];
  const copy = { name: look.name, cdl: look.cdl, lgg: look.lgg, lut: null };
  if (look.lut) copy.lut = look.lut;
  else if (look.lutFile === "per-camera") copy.lut = state.filmLuts[cam.lutKey];
  return copy;
}

function assignment(sceneName, camId) {
  const scene = SHOW.scenes[sceneName];
  return scene[camId] || scene["*"];
}

async function loadAssets() {
  const names = [
    "slog3_legal_to_acescct", "slog3_full_to_acescct",
    "canonlog3_legal_to_acescct", "canonlog3_full_to_acescct",
    "display_legal", "display_full",
    "acescct_to_slog3", "acescct_to_canonlog3",
    "slog3_to_acescct", "canonlog3_to_acescct",
    "rec709_to_acescct",
  ];
  const assets = {};
  await Promise.all(names.map(async (name) => {
    assets[name] = await loadBinaryLut(`./assets/${name}.bin`);
  }));
  state.assets = assets;
  state.filmLuts.slog3 = parseCube(await fetch("./assets/film_slog3.cube").then((r) => r.text()));
  state.filmLuts.canonlog3 = parseCube(await fetch("./assets/film_canonlog3.cube").then((r) => r.text()));
}

function bakeOptions(cs) {
  const p = state.pipeline;
  return { mode: p.mode, hdr: p.hdr, peak: p.peak, sdrTrim: cs.sdrTrim, size: LUT_SIZE };
}

function rebake(camId) {
  const cam = camera(camId);
  const cs = camState(camId);
  const t0 = performance.now();
  cs.luts = bakePipeline(state.assets, cam, lookFor(cam, cs.look), cs.trim, bakeOptions(cs));
  cs.lut = cs.luts.box;          // what the hardware box would be sent
  cs.slot ^= 1;
  cs.uploads += 1;
  state.uploads += 1;
  const ms = performance.now() - t0;
  if (camId === state.selected || !state.bakeMs) state.bakeMs = ms;
}

function markDirty(ids) {
  for (const id of ids) dirtyBakes.add(id);
  invalidate();
}

function allIds() {
  return SHOW.cameras.map((c) => c.id);
}

function markLook(lookName) {
  markDirty(allIds().filter((id) => camState(id).look === lookName));
}

/* Bake what changed: the selected slot first, then program, then the rest while the
 * frame budget lasts. Anything left over is picked up on the next frame. */
function flushBakes(budgetMs = Infinity) {
  if (!dirtyBakes.size) return;
  const rank = (id) => (id === state.selected ? 0 : id === state.program ? 1 : 2);
  const order = [...dirtyBakes].sort((a, b) => rank(a) - rank(b));
  const t0 = performance.now();
  for (const id of order) {
    rebake(id);
    dirtyBakes.delete(id);
    if (performance.now() - t0 > budgetMs) break;
  }
  invalidate();
}

/* The camera with no look and no trim: what the Bypass view shows, and the reference
 * line under the tone curve. The SDR half is only refreshed when someone looks at it. */
function baseLuts(camId, needSdr = false) {
  const cam = camera(camId);
  const cs = camState(camId);
  const p = state.pipeline;
  const key = `${cam.lutKey}|${cam.boxRange}|${p.mode}|${p.hdr}|${p.peak}`;
  const sdrKey = `${key}|${JSON.stringify(cs.sdrTrim)}`;
  if (cs.baseKey !== key || (needSdr && cs.baseSdrKey !== sdrKey)) {
    cs.base = bakePipeline(state.assets, cam, NEUTRAL_LOOK, neutralTrim(), bakeOptions(cs));
    cs.baseKey = key;
    cs.baseSdrKey = sdrKey;
  }
  return cs.base;
}

/* One deliverable of one camera: the LUT the canvas shows, the LUT that carries the
 * real signal (for scopes and false colour), and how to read that signal. */
function feedOf(camId, which, base = false) {
  const wantSdr = isDual(state.pipeline.mode) && which === "sdr";
  const set = base ? baseLuts(camId, wantSdr) : camState(camId).luts;
  if (wantSdr) return { display: set.sdr, signal: set.sdr, transfer: "sdr", gamut: "rec709" };
  return { display: set.view, signal: set.box, transfer: set.transfer, gamut: set.gamut };
}

function feedLabel(feed) {
  if (feed.transfer === "pq") return "Rec.2020 PQ";
  if (feed.transfer === "hlg") return "Rec.2020 HLG";
  return "Rec.709";
}

/* ---- show actions -------------------------------------------------------------------- */
function targetIds() {
  return state.linkAll ? allIds() : [state.selected];
}

function applyScene(name) {
  state.scene = name;
  state.preloaded = null;
  for (const cam of SHOW.cameras) {
    const a = assignment(name, cam.id);
    if (!a) continue;
    const cs = camState(cam.id);
    cs.look = a.look;
    cs.trim = clampTrim({ ...neutralTrim(), ...a.trim });
    cs.sdrTrim = clampSdrTrim({ ...neutralSdrTrim(), ...(a.sdrTrim || {}) });
    cs.bypass = false;
  }
  markDirty(allIds());
}

function preload(name) {
  state.preloaded = name;
  flash(`Standby ${name} · parked in idle slots`);
  invalidate();
}

function go() {
  if (!state.preloaded) return false;
  applyScene(state.preloaded);
  flash(`Took ${state.scene} · slot flip, no upload`);
  return true;
}

function selectCamera(id) {
  if (!camera(id) || id === state.selected) return;
  state.preview = state.selected;
  state.selected = id;
  invalidate();
}

function take() {
  state.program = state.selected;
  invalidate();
}

function setLook(name) {
  if (!SHOW.looks[name]) return;
  for (const id of targetIds()) camState(id).look = name;
  markDirty(targetIds());
}

function setTrim(partial) {
  for (const id of targetIds()) {
    const cs = camState(id);
    cs.trim = clampTrim({ ...cs.trim, ...partial });
  }
  markDirty(targetIds());
}

function setSdrTrim(partial) {
  for (const id of targetIds()) {
    const cs = camState(id);
    cs.sdrTrim = clampSdrTrim({ ...cs.sdrTrim, ...partial });
  }
  markDirty(targetIds());
}

/* A wheel edits the selected slot's look, so every camera wearing that look follows. */
function setLookWheel(name, rgb) {
  const spec = WHEEL_SPECS[name];
  const look = selectedLook();
  look[spec.owner] = { ...look[spec.owner], [name]: rgb.map((v) => clamp(Number(v), spec.min, spec.max)) };
  markLook(look.name);
}

function lookWheel(name) {
  return selectedLook()[WHEEL_SPECS[name].owner][name];
}

function setBypass(on) {
  selected().bypass = !!on;
  invalidate();
}

function setView(view) {
  if (!VIEWS.includes(view) || view === state.view) return;
  if (state.view !== "false") state.lastView = state.view;
  state.view = view;
  persist();
  invalidate();
}

function setFalseColor(on) {
  if (on) setView("false");
  else if (state.view === "false") setView(state.lastView === "false" ? "graded" : state.lastView);
}

function setCompare(compare) {
  if (!COMPARES.includes(compare)) return;
  state.compare = compare;
  persist();
  invalidate();
}

function flipMonitor() {
  if (!isDual(state.pipeline.mode)) return;
  state.monitor = state.monitor === "hdr" ? "sdr" : "hdr";
  persist();
  invalidate();
}

function setPipeline(patch) {
  const next = { ...state.pipeline, ...patch };
  if (!PIPELINES[next.mode]) return;
  if (HDR_PIPELINES.includes(next.mode)) next.hdr = next.mode;
  if (!HDR_PIPELINES.includes(next.hdr)) next.hdr = "rec2020_pq";
  next.peak = Number(next.peak) === 4000 ? 4000 : 1000;
  const wasDual = isDual(state.pipeline.mode);
  state.pipeline = next;
  if (!isDual(next.mode)) state.monitor = isHdr(next.mode, next.hdr) ? "hdr" : "sdr";
  else if (!wasDual) state.monitor = "hdr";
  markDirty(allIds());
  ws?.refreshPreset();
  persist();
}

function resetGrade(scope) {
  if (scope === "all" || scope === "trim") {
    for (const id of targetIds()) {
      camState(id).trim = neutralTrim();
      camState(id).sdrTrim = neutralSdrTrim();
    }
    markDirty(targetIds());
  }
  if (scope === "all" || scope === "wheels") {
    const look = selectedLook();
    look.cdl = { ...identityCdl(), sat: look.cdl.sat };
    look.lgg = identityLgg();
    markLook(look.name);
  }
}

/* ---- the control surface: src/stagegrade/companion.py ControlSurface, in the browser ---- */
function execute(actionId, params = {}) {
  const act = actionById(actionId);
  const args = bindParams(act, params);
  switch (act.id) {
    case "slot/select":
      if (!camera(args.camera)) throw new Error(`slot/select: no camera ${args.camera}; have ${allIds().join(", ")}`);
      selectCamera(args.camera);
      return `select ${args.camera}`;
    case "scene/preload":
      if (!SHOW.scenes[args.scene]) throw new Error(`scene/preload: no scene ${args.scene}`);
      preload(args.scene);
      return `preload ${args.scene}`;
    case "scene/go":
      if (!go()) throw new Error("scene/go: nothing is preloaded");
      return `go ${state.scene}`;
    case "take":
      take();
      return `take ${state.program}`;
    case "grade/bypass": {
      const on = args.state === "toggle" ? !selected().bypass : args.state === "on";
      setBypass(on);
      return `${state.selected} bypass ${on ? "on" : "off"}`;
    }
    case "grade/false_color": {
      const on = args.state === "toggle" ? state.view !== "false" : args.state === "on";
      setFalseColor(on);
      return `false colour ${on ? "on" : "off"}`;
    }
    case "grade/reset":
      resetGrade(args.scope);
      return `${state.selected} reset ${args.scope}`;
    case "pipeline/toggle_sdr_hdr":
      if (isDual(state.pipeline.mode)) {
        flipMonitor();
        return `monitor ${state.monitor}`;
      }
      setPipeline({ mode: state.pipeline.mode === "rec709_sdr" ? state.pipeline.hdr : "rec709_sdr" });
      return `pipeline ${state.pipeline.mode}`;
    case "wheel/nudge": {
      const spec = WHEEL_SPECS[args.wheel];
      setLookWheel(args.wheel, nudgeWheel(lookWheel(args.wheel), args.axis, args.delta, spec.min, spec.max));
      return `${selected().look} ${args.wheel} ${args.axis} ${args.delta > 0 ? "+" : ""}${args.delta}`;
    }
    case "trim/nudge":
      setTrim({ [args.param]: selected().trim[args.param] + args.delta });
      return `${state.selected} nudge ${args.param} ${args.delta > 0 ? "+" : ""}${args.delta}`;
    default:
      throw new Error(`unknown action ${act.id}`);
  }
}

function feedback() {
  return {
    selected: state.selected,
    program: state.program,
    scene: state.scene || "",
    preloaded: state.preloaded || "",
    bypass: selected().bypass,
    false_color: state.view === "false",
    pipeline: state.pipeline.mode,
    monitor: state.monitor,
  };
}

/* What the hardware panels drive besides the control map: absolute positions. */
const surface = {
  execute,
  feedback,
  show: () => ({ cameras: SHOW.cameras.map((c) => [c.id, c.name]), scenes: Object.keys(SHOW.scenes) }),
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  /* t is 0..1 across the control's whole range, as a fader sends it. */
  setTrimAt(param, t) {
    const [, lo, hi] = TRIM_RANGES[param];
    setTrim({ [param]: lo + clamp(t, 0, 1) * (hi - lo) });
  },
  setWheelMasterAt(name, t) {
    const spec = WHEEL_SPECS[name];
    const parts = splitTriple(lookWheel(name), spec.range);
    const master = spec.neutral + (clamp(t, 0, 1) * 2 - 1) * spec.masterSpan;
    setLookWheel(name, joinTriple(master, parts.x, parts.y, spec.range));
  },
  wheelSpec: (name) => WHEEL_SPECS[name],
  showWheel(name) {
    setColorTab(WHEEL_TAB[name]);
  },
  stepSlot(step) {
    const ids = allIds();
    selectCamera(ids[(ids.indexOf(state.selected) + step + ids.length) % ids.length]);
  },
  selectSlotAt(t) {
    const ids = allIds();
    selectCamera(ids[Math.min(ids.length - 1, Math.floor(clamp(t, 0, 1) * ids.length))]);
  },
  setProgram(id) {
    if (!camera(id)) return false;
    state.program = id;
    invalidate();
    return true;
  },
};

/* ---- persistence --------------------------------------------------------------------- */
function persist() {
  ws?.remember("desk", {
    pipeline: state.pipeline,
    monitor: state.monitor,
    view: state.view,
    compare: state.compare,
    splitAt: state.splitAt,
    colorTab: state.colorTab,
    scope: state.scope,
  });
}

function restore() {
  const saved = ws.recall("desk", null);
  if (!saved || typeof saved !== "object") return;
  const p = saved.pipeline;
  if (p && PIPELINES[p.mode]) {
    state.pipeline = {
      mode: p.mode,
      hdr: HDR_PIPELINES.includes(p.hdr) ? p.hdr : "rec2020_pq",
      peak: Number(p.peak) === 4000 ? 4000 : 1000,
    };
  }
  const dual = isDual(state.pipeline.mode);
  state.monitor = dual && saved.monitor === "sdr" ? "sdr"
    : dual ? "hdr"
      : isHdr(state.pipeline.mode, state.pipeline.hdr) ? "hdr" : "sdr";
  if (VIEWS.includes(saved.view)) state.view = saved.view;
  if (COMPARES.includes(saved.compare)) state.compare = saved.compare;
  if (Number.isFinite(saved.splitAt)) state.splitAt = clamp(saved.splitAt, 0.02, 0.98);
  if (["cdl", "primary", "log"].includes(saved.colorTab)) state.colorTab = saved.colorTab;
  const s = saved.scope;
  if (s && typeof s === "object") {
    const sc = state.scope;
    if (s.source === "sel" || s.source === "pgm") sc.source = s.source;
    if (["hdr", "sdr", "dual"].includes(s.signal)) sc.signal = s.signal;
    if (WAVEFORM_MODES[s.wfMode]) sc.wfMode = s.wfMode;
    if (SCOPE_SCALES[s.scale]) sc.scale = s.scale;
    sc.scaleAuto = s.scaleAuto !== false;
    if (Number.isFinite(s.wfGain)) sc.wfGain = clamp(s.wfGain, 0.2, 4);
    sc.curve = !!s.curve;
    if (s.gamut === "rec709" || s.gamut === "rec2020") sc.gamut = s.gamut;
    sc.gamutAuto = s.gamutAuto !== false;
    sc.zoom = s.zoom === 2 ? 2 : 1;
    if (Number.isFinite(s.vsGain)) sc.vsGain = clamp(s.vsGain, 0.2, 4);
  }
}

/* ---- painting: controls ---------------------------------------------------------------- */
function slider(id, value, digits = 2) {
  const el = $(id);
  if (document.activeElement !== el) el.value = String(value);
  $(`${id}-val`).textContent = Number(value).toFixed(digits);
}

function press(container, attr, value) {
  container.querySelectorAll(`[data-${attr}]`).forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset[attr] === String(value)));
  });
}

function setColorTab(tab) {
  if (state.colorTab === tab) return;
  state.colorTab = tab;
  persist();
  invalidate();
}

function effectiveView() {
  // The HDR | SDR wipe already owns the split; log | graded would fight it.
  if (isDual(state.pipeline.mode) && state.compare === "split" && state.view === "split") return "graded";
  return state.view;
}

function unitFeeds() {
  const dual = isDual(state.pipeline.mode);
  const camId = state.scope.source === "pgm" ? state.program : state.selected;
  const list = dual ? (state.scope.signal === "dual" ? ["hdr", "sdr"] : [state.scope.signal]) : ["hdr"];
  const view = state.scope.source === "sel" ? effectiveView() : "graded";
  const cs = camState(camId);
  return list.map((which) => {
    const base = view === "bypass";
    const feed = feedOf(camId, which, base);
    let lut = feed.signal;
    let note = base ? " · BYPASS" : "";
    let transfer = feed.transfer;
    if (cs.bypass) { lut = null; note = " · BOX BYPASS"; transfer = "sdr"; }
    else if (view === "log") { lut = null; note = " · LOG"; transfer = "sdr"; }
    return { camId, which, feed, lut, transfer, gamut: feed.gamut, note };
  });
}

function paintControls() {
  const cs = selected();
  const cam = camera(state.selected);
  const look = SHOW.looks[cs.look];
  const p = state.pipeline;
  const dual = isDual(p.mode);
  const hdr = isHdr(p.mode, p.hdr);

  $("look-select").value = cs.look;
  $("lut-name").textContent = look.lutFile === "per-camera"
    ? "film · camera log to Rec.709"
    : look.lutFile || "No file LUT on this look";
  for (const name of Object.keys(TRIM_DIGITS)) slider(name, cs.trim[name], TRIM_DIGITS[name]);
  for (const name of Object.keys(SDR_DIGITS)) slider(`sdr-${name}`, cs.sdrTrim[name], SDR_DIGITS[name]);
  slider("cdl-sat", look.cdl.sat);
  for (const [name, wheel] of Object.entries(wheels)) wheel.set(look[WHEEL_SPECS[name].owner][name]);
  $("color-target").textContent = `${cam.name} · ${cs.look}`;
  $("bypass").checked = cs.bypass;
  $("link-all").checked = state.linkAll;
  $("range").value = cam.boxRange;
  $("plate").value = state.plate;
  $("pipeline").value = p.mode;
  $("peak").value = String(p.peak);

  document.querySelectorAll("[data-scene]").forEach((btn) => {
    btn.classList.toggle("on", btn.dataset.scene === state.scene);
    btn.classList.toggle("standby", btn.dataset.scene === state.preloaded);
  });
  document.querySelectorAll("[data-cam]").forEach((btn) => {
    btn.classList.toggle("on", btn.dataset.cam === state.selected);
    btn.classList.toggle("pgm", btn.dataset.cam === state.program);
  });

  // Colour tabs.
  document.querySelectorAll("#color-tabs [data-tab]").forEach((btn) => {
    const on = btn.dataset.tab === state.colorTab;
    btn.setAttribute("aria-selected", String(on));
    btn.tabIndex = on ? 0 : -1;
    $(`panel-${btn.dataset.tab}`).hidden = !on;
  });

  // Monitor bar.
  press($("view-mode"), "view", state.view);
  $("view-mode").querySelector('[data-view="split"]').disabled = dual && state.compare === "split";
  $("compare-mode").hidden = !dual;
  press($("compare-mode"), "compare", state.compare);
  $("ab-flip").hidden = !dual;
  $("ab-label").textContent = state.monitor.toUpperCase();
  document.body.classList.toggle("compare-side", dual && state.compare === "side");
  document.body.dataset.pipeline = p.mode;

  // HDR master and the SDR trim pass.
  $("hdr-section").hidden = !hdr;
  $("hdr-transfer-field").hidden = !dual;
  press($("hdr-transfer"), "hdr", p.hdr);
  $("hdr-chip").textContent = hdr ? `${PIPELINES[primaryOf(p.mode, p.hdr)].short} · ${p.peak} nits` : "";
  $("sdr-trim-section").hidden = !dual;
  $("curve-target").textContent = dual
    ? `${PIPELINES[p.hdr].short} + SDR`
    : PIPELINES[p.mode].short;

  paintMonitorLabels(cam, dual);
  paintScopeBar(dual);
  paintLegend(dual);
}

function setTag(id, text, pgm) {
  const tag = $(id);
  tag.textContent = text;
  tag.classList.toggle("pgm", pgm);
}

function paintMonitorLabels(cam, dual) {
  const p = state.pipeline;
  const pgmCam = camera(state.program);
  const a = $("monitor-a");
  const primary = PIPELINES[primaryOf(p.mode, p.hdr)].short;
  const side = dual && state.compare === "side";
  a.classList.toggle("pgm", !side);
  a.classList.toggle("selected", side);
  if (side) {
    setTag("monitor-a-tag", "HDR", false);
    $("pgm-name").textContent = `${cam.name} · ${primary} · ${p.peak} nits`;
    setTag("monitor-b-tag", "SDR", false);
    $("cam-title").textContent = `${cam.name} · Rec.709 tone-mapped`;
  } else {
    setTag("monitor-a-tag", "PROGRAM", true);
    $("pgm-name").textContent = dual ? `${pgmCam.name} · ${state.monitor.toUpperCase()}` : pgmCam.name;
    if (dual && state.compare === "split") {
      setTag("monitor-b-tag", "HDR | SDR", false);
      $("cam-title").textContent = `${cam.name} · ${primary} | Rec.709`;
    } else if (dual) {
      setTag("monitor-b-tag", `SELECTED · ${state.monitor.toUpperCase()}`, false);
      $("cam-title").textContent = `${cam.name} · ${state.monitor === "hdr" ? primary : "Rec.709 tone-mapped"}`;
    } else {
      setTag("monitor-b-tag", "SELECTED", false);
      $("cam-title").textContent = `${cam.name} · ${cam.colorSpace}`;
    }
  }
  const view = effectiveView();
  $("view-selected").classList.toggle("wipe", view === "split" || (dual && state.compare === "split"));
  $("view-program").classList.toggle("wipe", side && view === "split");
}

function paintScopeBar(dual) {
  const sc = state.scope;
  const units = unitFeeds();
  press($("scope-source"), "source", sc.source);
  $("scope-signal").hidden = !dual;
  press($("scope-signal"), "signal", sc.signal);
  press($("wf-mode"), "wf", sc.wfMode);
  press($("vs-zoom"), "zoom", sc.zoom);
  const first = units[0];
  const scale = sc.scaleAuto ? nativeScale(first.transfer, state.pipeline.peak) : sc.scale;
  const gamut = sc.gamutAuto ? first.gamut : sc.gamut;
  $("wf-scale").value = scale;
  press($("vs-gamut"), "gamut", gamut);
  if (document.activeElement !== $("wf-gain")) $("wf-gain").value = String(sc.wfGain);
  if (document.activeElement !== $("vs-gain")) $("vs-gain").value = String(sc.vsGain);
  $("wf-curve").checked = sc.curve;
  $("scope-grid").classList.toggle("dual", units.length > 1);
  document.querySelectorAll('#scope-grid [data-unit="b"]').forEach((el) => { el.hidden = units.length < 2; });
  const who = sc.source === "pgm" ? "Program" : "Selected";
  units.forEach((unit, i) => {
    const key = i === 0 ? "a" : "b";
    const unitGamut = sc.gamutAuto ? unit.gamut : sc.gamut;
    const lead = dual ? (unit.which === "hdr" ? "HDR" : "SDR") : who;
    $(`wf-title-${key}`).textContent = WAVEFORM_MODES[sc.wfMode];
    $(`wf-src-${key}`).textContent = `${lead} · ${feedLabel(unit.feed)}${unit.note}`;
    $(`vs-title-${key}`).textContent = units.length > 1 ? "Vector" : "Vectorscope";
    $(`vs-src-${key}`).textContent = `${unitGamut === "rec2020" ? "Rec.2020" : "Rec.709"} · ${sc.zoom}×`;
  });
}

function rampFor(transfer) {
  const key = `${transfer}|${state.pipeline.peak}`;
  if (!rampCache.has(key)) rampCache.set(key, falseColorRamp(transfer, state.pipeline.peak));
  return rampCache.get(key);
}

function levelText(level) {
  if (!Number.isFinite(level)) return "";
  if (level < 1) return String(Math.round(level * 100) / 100);
  return level < 10 ? String(Math.round(level * 10) / 10) : String(Math.round(level));
}

/* The legend is drawn from the same ramp the monitor samples. */
function paintLegend(dual) {
  const on = state.view === "false";
  $("fc-legend").hidden = !on;
  if (!on) return;
  const which = dual && state.compare === "ab" ? state.monitor : "hdr";
  const feed = feedOf(state.selected, which);
  const peak = state.pipeline.peak;
  const key = `${feed.transfer}|${peak}`;
  if (key === legendKey) return;
  legendKey = key;
  const { unit, bands } = falseColorBands(feed.transfer, peak);
  const toCode = (level) => (feed.transfer === "pq" ? pqEncode(level)
    : feed.transfer === "hlg" ? nitsToScale(level, "hlg", peak)
      : level / 100);
  const top = feed.transfer === "pq" ? Math.min(1, pqEncode(peak) * 1.04) : 1;
  $("fc-unit").textContent = feed.transfer === "sdr" ? "IRE" : `${unit} · ${feedLabel(feed)}`;
  const ramp = rampFor(feed.transfer);
  const entries = ramp.length / 4;
  const canvas = $("fc-ramp");
  canvas.width = 512;
  canvas.height = 10;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(canvas.width, 1);
  for (let x = 0; x < canvas.width; x++) {
    const i = Math.min(entries - 1, Math.round((x / (canvas.width - 1)) * top * (entries - 1))) * 4;
    img.data[x * 4] = ramp[i];
    img.data[x * 4 + 1] = ramp[i + 1];
    img.data[x * 4 + 2] = ramp[i + 2];
    img.data[x * 4 + 3] = 255;
  }
  for (let y = 0; y < canvas.height; y++) ctx.putImageData(img, 0, y);
  const ticks = $("fc-ticks");
  ticks.textContent = "";
  let last = -1;
  for (const band of bands) {
    if (!Number.isFinite(band.to)) continue;
    const pos = toCode(band.to) / top;
    if (pos > 1 || pos - last < 0.12) continue;
    last = pos;
    const tick = document.createElement("span");
    tick.style.left = `${(pos * 100).toFixed(2)}%`;
    tick.textContent = levelText(band.to);
    ticks.append(tick);
  }
  const keys = $("fc-keys");
  keys.textContent = "";
  for (const band of bands) {
    if (!band.color) continue;
    const item = document.createElement("span");
    const chip = document.createElement("i");
    chip.style.background = `rgb(${band.color.join(",")})`;
    const range = Number.isFinite(band.to)
      ? (band.from === 0 ? `< ${levelText(band.to)}` : `${levelText(band.from)}–${levelText(band.to)}`)
      : `> ${levelText(band.from)}`;
    item.append(chip, `${band.name} ${range}`);
    keys.append(item);
  }
}

function paintHud() {
  const cs = selected();
  $("hud-scene").textContent = state.scene;
  $("hud-standby").textContent = state.preloaded || "—";
  $("hud-bake").textContent = `${Math.max(state.bakeMs, 0.1).toFixed(1)} ms`;
  $("hud-uploads").textContent = String(state.uploads);
  $("hud-slot").textContent = `LUT ${cs.slot + 1}`;
  if (performance.now() > flashUntil) {
    const text = `${camera(state.selected).name} · ${cs.look} · 33-pt bake`;
    $("status-line").textContent = text;
    $("status-line").title = text;
  }
}

function paintAll() {
  paintControls();
  paintHud();
  const fb = feedback();
  const text = JSON.stringify(fb);
  if (text !== lastFeedback) {
    lastFeedback = text;
    for (const fn of listeners) fn(fb);
  }
}

/* ---- painting: pictures ------------------------------------------------------------------ */
/* Draw one camera on one viewer. opts: which (hdr | sdr), view, pair ([left, right]
 * deliverables for the HDR | SDR wipe). */
function drawFeed(viewer, camId, opts) {
  const cs = camState(camId);
  if (cs.bypass || !cs.luts) {          // box bypass: the camera signal passes untouched
    viewer.draw({ right: RAW });
    return;
  }
  const legal = camera(camId).boxRange === "full";
  const view = opts.view;
  const side = (which, slot) => {
    if (view === "log") return RAW;
    const feed = feedOf(camId, which, view === "bypass");
    if (view === "false") {
      viewer.uploadLut(feed.signal, slot);
      viewer.uploadRamp(rampFor(feed.transfer), slot);
      return { lut: slot, ramp: slot, legal, luma: lumaFor(feed.gamut) };
    }
    viewer.uploadLut(feed.display, slot);
    return { lut: slot, ramp: -1, legal: false };
  };
  if (opts.pair) {
    viewer.draw({ split: true, splitAt: state.splitAt, left: side(opts.pair[0], 0), right: side(opts.pair[1], 1), line: true });
  } else if (view === "split") {
    viewer.draw({ split: true, splitAt: state.splitAt, left: RAW, right: side(opts.which, 0), line: true });
  } else {
    viewer.draw({ right: side(opts.which, 0) });
  }
}

function showOn(monitor, camId, opts) {
  const cam = camera(camId);
  renderPlate(monitor.plate, cam, state.assets, 0, state.plate, state.stills);
  monitor.viewer.uploadPlate(monitor.plate, `${state.plateRev}|${camId}|${cam.boxRange}`);
  drawFeed(monitor.viewer, camId, opts);
}

function paintPictures() {
  const dual = isDual(state.pipeline.mode);
  const view = effectiveView();
  const which = dual ? state.monitor : "hdr";
  for (const cam of SHOW.cameras) {
    const cs = camState(cam.id);
    renderPlate(cs.plate, cam, state.assets, 0, state.plate, state.stills);
    if (!ws.panes.slots) continue;
    cs.viewer.uploadPlate(cs.plate, `${state.plateRev}|${cam.boxRange}`);
    drawFeed(cs.viewer, cam.id, { which, view: cam.id === state.selected ? view : "graded" });
  }
  if (!ws.panes.viewer) return;
  if (dual && state.compare === "side") {
    showOn(monitors.a, state.selected, { which: "hdr", view });
    showOn(monitors.b, state.selected, { which: "sdr", view });
    return;
  }
  showOn(monitors.a, state.program, { which, view: "graded" });       // program is always clean
  if (dual && state.compare === "split") showOn(monitors.b, state.selected, { pair: ["hdr", "sdr"], view });
  else showOn(monitors.b, state.selected, { which, view });
}

/* ---- painting: scopes and the tone curve ---------------------------------------------------- */
function paintScopes() {
  const sc = state.scope;
  const peak = state.pipeline.peak;
  unitFeeds().forEach((unit, i) => {
    const set = scopeUnits[i];
    const cam = camera(unit.camId);
    const plate = camState(unit.camId).plate;
    const legal = !!unit.lut && cam.boxRange === "full";
    const key = `${unit.camId}|${state.plateRev}|${cam.boxRange}|${legal}`;
    if (set.lut !== unit.lut || set.key !== key) {
      set.signal = sampleSignal(plate, unit.lut, { legalOut: legal, stepX: 1, stepY: 2, into: set.signal?.data });
      set.lut = unit.lut;
      set.key = key;
    }
    const scale = sc.scaleAuto ? nativeScale(unit.transfer, peak) : sc.scale;
    const gamut = sc.gamutAuto ? unit.gamut : sc.gamut;
    set.wf.draw(set.signal, {
      mode: sc.wfMode,
      scale,
      transfer: unit.transfer,
      gamut: unit.gamut,
      peak,
      intensity: sc.wfGain,
      curve: sc.curve ? neutralResponse(unit.lut, { legalOut: legal }) : null,
    });
    set.vs.draw(set.signal, { gamut, zoom: sc.zoom, intensity: sc.vsGain });
  });
}

const CURVE_COLORS = ["#f47c6c", "#74cf97", "#6ea8f7"];

function paintCurve() {
  const canvas = $("tone-curve");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = Math.round(canvas.clientWidth * dpr);
  const H = Math.round(canvas.clientHeight * dpr);
  if (W < 8 || H < 8) return;
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  const ctx = canvas.getContext("2d");
  const pad = Math.round(6 * dpr);
  const w = W - pad * 2;
  const h = H - pad * 2;
  const px = (t) => pad + t * w;
  const py = (v) => pad + (1 - clamp(v, 0, 1)) * h;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = "#0c0d0e";
  ctx.fillRect(0, 0, W, H);
  ctx.lineWidth = Math.max(1, Math.round(dpr));
  ctx.strokeStyle = "rgba(255,255,255,0.07)";
  ctx.beginPath();
  for (let i = 0; i <= 4; i++) {
    const x = Math.round(px(i / 4)) + 0.5;
    const y = Math.round(py(i / 4)) + 0.5;
    ctx.moveTo(x, pad);
    ctx.lineTo(x, pad + h);
    ctx.moveTo(pad, y);
    ctx.lineTo(pad + w, y);
  }
  ctx.stroke();

  const camId = state.selected;
  const cs = camState(camId);
  const legal = camera(camId).boxRange === "full";
  const trace = (response, channel, color, width, dash = []) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width * dpr;
    ctx.setLineDash(dash.map((d) => d * dpr));
    ctx.beginPath();
    for (let i = 0; i <= response.steps; i++) {
      const v = response.data[i * 3 + channel];
      if (i === 0) ctx.moveTo(px(0), py(v));
      else ctx.lineTo(px(i / response.steps), py(v));
    }
    ctx.stroke();
    ctx.setLineDash([]);
  };
  // Ungraded reference: the camera transform alone.
  trace(neutralResponse(baseLuts(camId).box, { legalOut: legal, steps: 64 }), 1, "rgba(170,163,155,0.5)", 1, [3, 3]);
  if (cs.luts && !cs.bypass) {
    ctx.globalCompositeOperation = "lighter";
    if (cs.luts.sdr) {
      const sdr = neutralResponse(cs.luts.sdr, { legalOut: legal, steps: 96 });
      for (let c = 0; c < 3; c++) trace(sdr, c, CURVE_COLORS[c], 1, [5, 3]);
    }
    const graded = neutralResponse(cs.luts.box, { legalOut: legal, steps: 96 });
    for (let c = 0; c < 3; c++) trace(graded, c, CURVE_COLORS[c], 1.5);
    ctx.globalCompositeOperation = "source-over";
  }
  ctx.font = `500 ${Math.round(8.5 * dpr)}px 'JetBrains Mono', ui-monospace, monospace`;
  ctx.fillStyle = "rgba(143,136,128,0.95)";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillText(cs.bypass ? "BOX BYPASS" : cs.luts?.sdr ? "OUT · SOLID HDR · DASHED SDR" : "OUT", pad + 4 * dpr, pad + 3 * dpr);
  ctx.textBaseline = "bottom";
  ctx.textAlign = "right";
  ctx.fillText("CAMERA LOG IN", pad + w - 4 * dpr, pad + h - 3 * dpr);
}

/* ---- binding ------------------------------------------------------------------------------- */
function bindSeg(id, attr, fn) {
  $(id).addEventListener("click", (e) => {
    const btn = e.target.closest(`[data-${attr}]`);
    if (btn && !btn.disabled) fn(btn.dataset[attr]);
  });
}

function setScope(patch) {
  Object.assign(state.scope, patch);
  persist();
  invalidate();
}

/* Drag on a monitor that shows a wipe to move it. */
function bindWipe(canvas) {
  let dragging = false;
  const move = (e) => {
    const rect = canvas.getBoundingClientRect();
    state.splitAt = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0.02, 0.98);
  };
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !canvas.classList.contains("wipe")) return;
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    move(e);
    e.preventDefault();
  });
  canvas.addEventListener("pointermove", (e) => { if (dragging) move(e); });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    if (canvas.hasPointerCapture?.(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    persist();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("dblclick", () => {
    if (!canvas.classList.contains("wipe")) return;
    state.splitAt = 0.5;
    persist();
  });
}

function typing(target) {
  if (!target || !target.tagName) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === "SELECT" || target.tagName === "TEXTAREA") return true;
  return target.tagName === "INPUT" && !["range", "checkbox", "radio", "file"].includes(target.type);
}

function bind() {
  // Workspace bar.
  document.querySelectorAll("[data-pane-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => ws.togglePane(btn.dataset.paneToggle));
  });
  document.querySelectorAll("[data-preset-btn]").forEach((btn) => {
    btn.addEventListener("click", () => ws.applyPreset(btn.dataset.presetBtn));
  });
  $("io-close").addEventListener("click", () => ws.setPane("io", false));
  $("pipeline").addEventListener("change", (e) => setPipeline({ mode: e.target.value }));
  bindSeg("hdr-transfer", "hdr", (hdr) => setPipeline({ hdr }));
  $("peak").addEventListener("change", (e) => setPipeline({ peak: Number(e.target.value) }));

  // Splitters. Both panes sit after their handle, so dragging toward them shrinks them.
  const scopesPane = document.querySelector(".scopes-pane");
  const panel = $("side-panel");
  const presetSizes = () => PRESETS[ws.preset || "full"].sizes;
  bindSplitter($("split-scopes"), {
    axis: "y",
    sign: -1,
    get: () => scopesPane.getBoundingClientRect().height,
    set: (value, final) => { ws.setSize("scopesH", value, { save: final }); invalidate(); },
    reset: () => { ws.setSize("scopesH", presetSizes().scopesH); invalidate(); },
  });
  bindSplitter($("split-panel"), {
    axis: "x",
    sign: -1,
    get: () => panel.getBoundingClientRect().width,
    set: (value, final) => { ws.setSize("panelW", value, { save: final }); invalidate(); },
    reset: () => { ws.setSize("panelW", presetSizes().panelW); invalidate(); },
  });

  // Monitors.
  bindSeg("view-mode", "view", setView);
  bindSeg("compare-mode", "compare", setCompare);
  $("ab-flip").addEventListener("click", flipMonitor);
  bindWipe($("view-selected"));
  bindWipe($("view-program"));
  $("plate").addEventListener("change", (e) => {
    state.plate = e.target.value;
    state.plateRev += 1;
    invalidate();
  });

  // Camera slots.
  document.querySelectorAll("[data-cam]").forEach((btn) => {
    btn.addEventListener("click", () => selectCamera(btn.dataset.cam));
    btn.addEventListener("dblclick", () => {
      state.program = btn.dataset.cam;
      invalidate();
    });
  });
  $("take").addEventListener("click", take);
  $("bypass").addEventListener("change", (e) => setBypass(e.target.checked));
  $("link-all").addEventListener("change", (e) => { state.linkAll = e.target.checked; });
  $("range").addEventListener("change", (e) => {
    camera(state.selected).boxRange = e.target.value;
    state.plateRev += 1;
    markDirty([state.selected]);
  });

  // Scenes and looks.
  document.querySelectorAll("[data-scene]").forEach((btn) => {
    btn.addEventListener("click", () => applyScene(btn.dataset.scene));
  });
  $("preload").addEventListener("click", () => preload($("standby-select").value));
  $("go").addEventListener("click", go);
  $("look-select").addEventListener("change", (e) => setLook(e.target.value));
  $("load-film").addEventListener("click", () => setLook("film"));
  $("lut-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const lut = parseCube(await file.text());
      const look = selectedLook();
      look.lut = lut;
      look.lutFile = file.name;
      markLook(look.name);
      flash(`${file.name} · ${lut.size}-point LUT on ${look.name}`);
    } catch (err) {
      flash(`${file.name}: ${err.message}`, 5000);
    }
  });

  // Colour.
  document.querySelectorAll("#color-tabs [data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setColorTab(btn.dataset.tab));
  });
  $("color-tabs").addEventListener("keydown", (e) => {
    const order = ["cdl", "primary", "log"];
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = order[(order.indexOf(state.colorTab) + step + order.length) % order.length];
    setColorTab(next);
    $(`tab-${next}`).focus();
  });
  for (const name of Object.keys(TRIM_DIGITS)) {
    $(name).addEventListener("input", (e) => setTrim({ [name]: Number(e.target.value) }));
    $(name).addEventListener("dblclick", () => setTrim({ [name]: TRIM_RANGES[name][0] }));
  }
  $("reset-trim").addEventListener("click", () => setTrim(neutralTrim()));
  for (const name of Object.keys(SDR_DIGITS)) {
    $(`sdr-${name}`).addEventListener("input", (e) => setSdrTrim({ [name]: Number(e.target.value) }));
    $(`sdr-${name}`).addEventListener("dblclick", () => setSdrTrim({ [name]: SDR_TRIM_RANGES[name][0] }));
  }
  $("reset-sdr").addEventListener("click", () => setSdrTrim(neutralSdrTrim()));
  $("cdl-sat").addEventListener("input", (e) => {
    const look = selectedLook();
    look.cdl = { ...look.cdl, sat: Number(e.target.value) };
    markLook(look.name);
  });
  $("reset-cdl").addEventListener("click", () => {
    const look = selectedLook();
    look.cdl = identityCdl();
    markLook(look.name);
  });
  $("reset-lgg").addEventListener("click", () => {
    const look = selectedLook();
    look.lgg = identityLgg();
    markLook(look.name);
  });

  // Scopes.
  bindSeg("scope-source", "source", (source) => setScope({ source }));
  bindSeg("scope-signal", "signal", (signal) => setScope({ signal }));
  bindSeg("wf-mode", "wf", (wfMode) => setScope({ wfMode }));
  bindSeg("vs-zoom", "zoom", (zoom) => setScope({ zoom: Number(zoom) }));
  bindSeg("vs-gamut", "gamut", (gamut) => {
    const native = unitFeeds()[0].gamut;
    setScope({ gamut, gamutAuto: gamut === native });
  });
  $("wf-scale").addEventListener("change", (e) => {
    const native = nativeScale(unitFeeds()[0].transfer, state.pipeline.peak);
    setScope({ scale: e.target.value, scaleAuto: e.target.value === native });
  });
  $("wf-gain").addEventListener("input", (e) => setScope({ wfGain: Number(e.target.value) }));
  $("vs-gain").addEventListener("input", (e) => setScope({ vsGain: Number(e.target.value) }));
  $("wf-gain").addEventListener("dblclick", () => setScope({ wfGain: 1 }));
  $("vs-gain").addEventListener("dblclick", () => setScope({ vsGain: 1 }));
  $("wf-curve").addEventListener("change", (e) => setScope({ curve: e.target.checked }));
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => { scopeDirty = true; curveDirty = true; });
    observer.observe($("scope-grid"));
    observer.observe($("tone-curve"));
  }
  window.addEventListener("resize", invalidate);

  // Keys.
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
    const onButton = e.target?.tagName === "BUTTON";
    if (e.key === " " && !onButton) { e.preventDefault(); go(); }
    else if (e.key === "Enter" && !onButton) applyScene($("standby-select").value);
    else if (e.key >= "1" && e.key <= "6") selectCamera(`cam${e.key}`);
    else if (e.key === "t" || e.key === "T") take();
    else if (e.key === "f" || e.key === "F") setFalseColor(state.view !== "false");
    else if (e.key === "g" || e.key === "G") setView("graded");
    else if (e.key === "a" || e.key === "A") flipMonitor();
  });
}

function buildWheels() {
  for (const [name, spec] of Object.entries(WHEEL_SPECS)) {
    wheels[name] = new ColorWheel($(`wheel-${name}`), {
      name,
      label: spec.label,
      neutral: spec.neutral,
      range: spec.range,
      masterSpan: spec.masterSpan,
      min: spec.min,
      max: spec.max,
      step: 0.001,
      digits: 3,
      onChange: (rgb) => setLookWheel(name, rgb),
    });
  }
}

function formatTc(t) {
  const f = Math.floor(t * 30);
  const ff = String(f % 30).padStart(2, "0");
  const s = Math.floor(f / 30);
  const ss = String(s % 60).padStart(2, "0");
  const m = Math.floor(s / 60);
  const mm = String(m % 60).padStart(2, "0");
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  return `${hh}:${mm}:${ss}:${ff}`;
}

async function main() {
  $("status-line").textContent = "Loading OpenColorIO samples and Bethel stills…";
  ws = new Workspace({
    onChange: () => invalidate(),
    onPreset: (id) => {
      if (id !== "dual") return;
      state.compare = "side";
      state.scope.signal = "dual";
      setPipeline({ mode: "dual_sdr_hdr" });
    },
    // The dual preset is only "on" while the pipeline is dual.
    accepts: (id) => id !== "dual" || isDual(state.pipeline.mode),
  });
  restore();
  ws.apply("init");

  const stillsReady = loadStills().then((stills) => {
    state.stills = stills;
    state.plateRev += 1;
    invalidate();
    const missing = Object.values(stills).filter((still) => !still).length;
    if (missing) flash(`Bethel stills loaded with ${missing} fallback${missing === 1 ? "" : "s"}`, 5000);
  });
  await loadAssets();

  for (const cam of SHOW.cameras) {
    state.cameras[cam.id] = {
      look: "neutral",
      trim: neutralTrim(),
      sdrTrim: neutralSdrTrim(),
      bypass: false,
      slot: 0,
      uploads: 0,
      viewer: new LutViewer($(`view-${cam.id}`)),
      plate: new ImageData(480, 270),
      luts: null,
      lut: null,
      base: null,
      baseKey: "",
      baseSdrKey: "",
    };
  }
  monitors.a = { viewer: new LutViewer($("view-program")), plate: new ImageData(640, 360) };
  monitors.b = { viewer: new LutViewer($("view-selected")), plate: new ImageData(640, 360) };
  scopeUnits.push(
    { wf: new WaveformScope($("waveform")), vs: new Vectorscope($("vectorscope")), signal: null, lut: undefined, key: "" },
    { wf: new WaveformScope($("waveform-b")), vs: new Vectorscope($("vectorscope-b")), signal: null, lut: undefined, key: "" },
  );
  buildWheels();
  bind();
  applyScene("walk-in");
  flushBakes();
  const panels = initPanels(surface);

  // A handle for the console and for automated checks.
  window.stagegrade = { state, show: SHOW, workspace: ws, surface, panels, execute, feedback, flush: () => flushBakes() };

  let lastScope = 0;
  const tick = (now) => {
    flushBakes(22);
    if (needPaint) {
      needPaint = false;
      paintAll();
    } else if (flashUntil && now > flashUntil) {
      flashUntil = 0;
      paintHud();
    }
    paintPictures();
    if (scopeDirty && ws.panes.scopes && now - lastScope > 90) {
      scopeDirty = false;
      lastScope = now;
      paintScopes();
    }
    if (curveDirty && ws.panes.color) {
      curveDirty = false;
      paintCurve();
    }
    $("timecode").textContent = formatTc(now / 1000);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  await stillsReady;
}

main().catch((err) => {
  $("status-line").textContent = err.message;
  console.error(err);
});
