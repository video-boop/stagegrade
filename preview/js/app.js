import {
  LUT_SIZE,
  bakeCameraLut,
  clampTrim,
  identityCdl,
  loadBinaryLut,
  neutralTrim,
  parseCube,
  sampleLut,
} from "./color.js";
import { loadStills, renderPlate } from "./plates.js";
import {
  collectLinkedPixels,
  drawVectorscope,
  drawWaveform,
  nextWaveformMode,
  sampleGradedPixel,
  waveformCaption,
} from "./scopes.js";
import { LutViewer } from "./viewer.js";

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
    neutral: { name: "neutral", cdl: identityCdl(), lutFile: null },
    warm: { name: "warm", cdl: { slope: [1.06, 1.0, 0.93], offset: [0, 0, 0], power: [1, 1, 1], sat: 1.08 }, lutFile: null },
    intimate: { name: "intimate", cdl: { slope: [1.03, 0.99, 0.95], offset: [0, 0, 0], power: [1.04, 1.04, 1.04], sat: 0.9 }, lutFile: null },
    cool: { name: "cool", cdl: { slope: [0.95, 1.0, 1.06], offset: [0, 0, 0], power: [1, 1, 1], sat: 0.95 }, lutFile: null },
    film: { name: "film", cdl: identityCdl(), lutFile: "per-camera" },
  },
  scenes: {
    "walk-in": { "*": { look: "neutral", trim: neutralTrim() } },
    "praise-warm": { "*": { look: "warm", trim: neutralTrim() }, cam3: { look: "warm", trim: { ...neutralTrim(), exposure: 0.2 } } },
    "praise-intimate": { "*": { look: "intimate", trim: { ...neutralTrim(), contrast: 1.05 } } },
    "sermon-neutral": { "*": { look: "neutral", trim: { ...neutralTrim(), saturation: 0.95 } } },
    prayer: { "*": { look: "cool", trim: { ...neutralTrim(), exposure: -0.2, saturation: 0.85 } } },
  },
};

const state = {
  assets: null,
  filmLuts: {},
  selected: "cam1",
  program: "cam1",
  preview: "cam2",
  scene: "walk-in",
  preloaded: null,
  plate: "stage",
  split: true,
  linkAll: false,
  cameras: {},
  stills: {},
  bakeMs: 0,
  uploads: 0,
  waveformMode: "parade",
  link: { picture: null, wave: null, vector: null },
};

function $(id) {
  return document.getElementById(id);
}

function camState(id) {
  return state.cameras[id];
}

function selected() {
  return camState(state.selected);
}

function lookFor(cam, lookName) {
  const look = SHOW.looks[lookName];
  const copy = { name: look.name, cdl: structuredClone(look.cdl), lut: null };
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

function rebake(camId) {
  const cam = SHOW.cameras.find((c) => c.id === camId);
  const cs = camState(camId);
  const t0 = performance.now();
  cs.lut = bakeCameraLut(state.assets, cam, lookFor(cam, cs.look), cs.trim, LUT_SIZE);
  cs.slot = cs.slot ^ 1;
  cs.uploads += 1;
  state.uploads += 1;
  state.bakeMs = performance.now() - t0;
  cs.viewer.uploadLut(cs.lut);
}

function rebakeTargets(ids) {
  for (const id of ids) rebake(id);
  paintHud();
}

function targetIds() {
  return state.linkAll ? SHOW.cameras.map((c) => c.id) : [state.selected];
}

function applyScene(name, fade = false) {
  state.scene = name;
  state.preloaded = null;
  for (const cam of SHOW.cameras) {
    const a = assignment(name, cam.id);
    if (!a) continue;
    const cs = camState(cam.id);
    cs.look = a.look;
    cs.trim = clampTrim({ ...neutralTrim(), ...a.trim });
    cs.bypass = false;
    rebake(cam.id);
  }
  if (fade) $("status-line").textContent = `Crossfading to ${name}`;
  paintAll();
}

function preload(name) {
  state.preloaded = name;
  $("status-line").textContent = `Standby ${name} · parked in idle slots`;
  paintHud();
}

function go() {
  if (!state.preloaded) return;
  applyScene(state.preloaded);
  $("status-line").textContent = `Took ${state.scene} · slot flip, no upload`;
}

function setLook(name) {
  for (const id of targetIds()) {
    camState(id).look = name;
    rebake(id);
  }
  paintAll();
}

function setTrim(partial) {
  for (const id of targetIds()) {
    const cs = camState(id);
    cs.trim = clampTrim({ ...cs.trim, ...partial });
    rebake(id);
  }
  paintControls();
  paintHud();
}

function setCdl(mutator) {
  for (const id of targetIds()) {
    const cs = camState(id);
    const look = SHOW.looks[cs.look];
    if (!look.cdlLive) look.cdlLive = structuredClone(look.cdl);
    mutator(look.cdlLive);
    look.cdl = look.cdlLive;
    rebake(id);
  }
  paintHud();
}

function paintHud() {
  const cs = selected();
  $("hud-scene").textContent = state.scene;
  $("hud-standby").textContent = state.preloaded || "—";
  $("hud-bake").textContent = `${Math.max(state.bakeMs, 0.1).toFixed(1)} ms`;
  $("hud-uploads").textContent = String(state.uploads);
  $("hud-slot").textContent = `LUT ${cs.slot + 1}`;
  $("status-line").textContent = `${SHOW.cameras.find((c) => c.id === state.selected).name} · ${cs.look} · 33-pt bake`;
}

function slider(id, value, digits = 2) {
  const el = $(id);
  if (document.activeElement !== el) el.value = String(value);
  $(`${id}-val`).textContent = Number(value).toFixed(digits);
}

function paintControls() {
  const cs = selected();
  const cam = SHOW.cameras.find((c) => c.id === state.selected);
  $("cam-title").textContent = `${cam.name} · ${cam.colorSpace}`;
  $("look-select").value = cs.look;
  slider("exposure", cs.trim.exposure);
  slider("contrast", cs.trim.contrast);
  slider("saturation", cs.trim.saturation);
  slider("temp", cs.trim.temp);
  slider("tint", cs.trim.tint);
  const cdl = SHOW.looks[cs.look].cdl;
  slider("slope-r", cdl.slope[0]);
  slider("slope-g", cdl.slope[1]);
  slider("slope-b", cdl.slope[2]);
  slider("offset-r", cdl.offset[0], 3);
  slider("offset-g", cdl.offset[1], 3);
  slider("offset-b", cdl.offset[2], 3);
  slider("power-r", cdl.power[0]);
  slider("power-g", cdl.power[1]);
  slider("power-b", cdl.power[2]);
  slider("cdl-sat", cdl.sat);
  $("bypass").checked = cs.bypass;
  $("link-all").checked = state.linkAll;
  $("split").checked = state.split;
  $("range").value = cam.boxRange;
  document.querySelectorAll("[data-scene]").forEach((btn) => {
    btn.classList.toggle("on", btn.dataset.scene === state.scene);
    btn.classList.toggle("standby", btn.dataset.scene === state.preloaded);
  });
  document.querySelectorAll("[data-cam]").forEach((btn) => {
    btn.classList.toggle("on", btn.dataset.cam === state.selected);
    btn.classList.toggle("pgm", btn.dataset.cam === state.program);
  });
}

function gradedLut() {
  const cs = selected();
  return cs.bypass ? null : cs.lut;
}

function paintScopes() {
  const cs = selected();
  const lut = gradedLut();
  const wave = $("waveform");
  const vec = $("vectorscope");
  drawWaveform(wave, cs.plate, lut, sampleLut, state.waveformMode, state.link);
  drawVectorscope(vec, cs.plate, lut, sampleLut, state.link);
  paintLinkedPicture();
}

function canvasPoint(canvas, event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * canvas.width,
    y: ((event.clientY - rect.top) / rect.height) * canvas.height,
  };
}

function ensureLinkOverlay() {
  const host = document.querySelector(".monitor.selected");
  let overlay = $("view-selected-link");
  if (!overlay) {
    overlay = document.createElement("canvas");
    overlay.id = "view-selected-link";
    overlay.setAttribute("aria-hidden", "true");
    host.appendChild(overlay);
  }
  const view = $("view-selected");
  overlay.style.cssText = `position:absolute;left:${view.offsetLeft}px;top:${view.offsetTop}px;width:${view.clientWidth}px;height:${view.clientHeight}px;pointer-events:none;`;
  if (overlay.width !== view.clientWidth || overlay.height !== view.clientHeight) {
    overlay.width = Math.max(1, view.clientWidth);
    overlay.height = Math.max(1, view.clientHeight);
  }
  host.style.position = "relative";
  return overlay;
}

function paintLinkedPicture() {
  const overlay = ensureLinkOverlay();
  const ctx = overlay.getContext("2d");
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  if (!state.link.wave && !state.link.vector) return;
  const plate = state.selectedPlate;
  const hits = collectLinkedPixels(
    plate,
    gradedLut(),
    sampleLut,
    $("waveform"),
    $("vectorscope"),
    state.waveformMode,
    state.link,
  );
  ctx.fillStyle = "rgba(255, 244, 230, 0.55)";
  for (const hit of hits) {
    ctx.fillRect(hit.x * overlay.width, hit.y * overlay.height, 2, 2);
  }
}

function paintWaveformCaption() {
  const caption = $("waveform-caption");
  caption.dataset.scopeMode = state.waveformMode;
  caption.textContent = waveformCaption(state.waveformMode);
}

function paintAll() {
  paintControls();
  paintHud();
}

function bind() {
  document.querySelectorAll("[data-cam]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.preview = state.selected;
      state.selected = btn.dataset.cam;
      paintAll();
    });
    btn.addEventListener("dblclick", () => {
      state.program = btn.dataset.cam;
      paintAll();
    });
  });
  document.querySelectorAll("[data-scene]").forEach((btn) => {
    btn.addEventListener("click", () => applyScene(btn.dataset.scene));
  });
  $("preload").addEventListener("click", () => {
    const next = $("standby-select").value;
    preload(next);
  });
  $("go").addEventListener("click", go);
  $("look-select").addEventListener("change", (e) => {
    setLook(e.target.value);
    $("lut-name").textContent = e.target.value === "film"
      ? "film · camera log to Rec.709"
      : "No file LUT on this look";
  });
  for (const name of ["exposure", "contrast", "saturation", "temp", "tint"]) {
    $(name).addEventListener("input", (e) => setTrim({ [name]: Number(e.target.value) }));
  }
  $("reset-trim").addEventListener("click", () => setTrim(neutralTrim()));
  const cdlBind = (id, fn) => $(id).addEventListener("input", (e) => setCdl((cdl) => fn(cdl, Number(e.target.value))));
  cdlBind("slope-r", (c, v) => { c.slope[0] = v; });
  cdlBind("slope-g", (c, v) => { c.slope[1] = v; });
  cdlBind("slope-b", (c, v) => { c.slope[2] = v; });
  cdlBind("offset-r", (c, v) => { c.offset[0] = v; });
  cdlBind("offset-g", (c, v) => { c.offset[1] = v; });
  cdlBind("offset-b", (c, v) => { c.offset[2] = v; });
  cdlBind("power-r", (c, v) => { c.power[0] = v; });
  cdlBind("power-g", (c, v) => { c.power[1] = v; });
  cdlBind("power-b", (c, v) => { c.power[2] = v; });
  cdlBind("cdl-sat", (c, v) => { c.sat = v; });
  $("reset-cdl").addEventListener("click", () => {
    const look = SHOW.looks[selected().look];
    look.cdl = identityCdl();
    look.cdlLive = structuredClone(look.cdl);
    rebakeTargets(targetIds());
    paintControls();
  });
  $("bypass").addEventListener("change", (e) => {
    selected().bypass = e.target.checked;
    paintHud();
  });
  $("link-all").addEventListener("change", (e) => { state.linkAll = e.target.checked; });
  $("split").addEventListener("change", (e) => { state.split = e.target.checked; });
  $("plate").addEventListener("change", (e) => { state.plate = e.target.value; });
  $("range").addEventListener("change", (e) => {
    const cam = SHOW.cameras.find((c) => c.id === state.selected);
    cam.boxRange = e.target.value;
    rebake(cam.id);
    paintHud();
  });
  $("take").addEventListener("click", () => {
    state.program = state.selected;
    paintAll();
  });
  $("lut-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const lut = parseCube(await file.text());
    const look = SHOW.looks[selected().look];
    look.lut = lut;
    look.lutFile = file.name;
    rebakeTargets(targetIds());
    $("lut-name").textContent = file.name;
  });
  $("load-film").addEventListener("click", () => {
    setLook("film");
    $("lut-name").textContent = "film · camera log to Rec.709";
  });
  $("waveform-caption").addEventListener("click", () => {
    state.waveformMode = nextWaveformMode(state.waveformMode);
    paintWaveformCaption();
    paintScopes();
  });
  const selectedView = $("view-selected");
  selectedView.addEventListener("mousemove", (event) => {
    const rect = selectedView.getBoundingClientRect();
    const u = (event.clientX - rect.left) / rect.width;
    const v = (event.clientY - rect.top) / rect.height;
    state.link.picture = sampleGradedPixel(state.selectedPlate, gradedLut(), sampleLut, u, v);
    state.link.wave = null;
    state.link.vector = null;
    paintScopes();
  });
  selectedView.addEventListener("mouseleave", () => {
    state.link.picture = null;
    paintScopes();
  });
  $("waveform").addEventListener("mousemove", (event) => {
    state.link.wave = canvasPoint($("waveform"), event);
    state.link.picture = null;
    paintScopes();
  });
  $("waveform").addEventListener("mouseleave", () => {
    state.link.wave = null;
    paintScopes();
  });
  $("vectorscope").addEventListener("mousemove", (event) => {
    state.link.vector = canvasPoint($("vectorscope"), event);
    state.link.picture = null;
    paintScopes();
  });
  $("vectorscope").addEventListener("mouseleave", () => {
    state.link.vector = null;
    paintScopes();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === " ") { e.preventDefault(); go(); }
    if (e.key === "Enter") applyScene($("standby-select").value);
    if (e.key >= "1" && e.key <= "6") {
      state.selected = `cam${e.key}`;
      paintAll();
    }
  });
}

function makePlate(w, h) {
  return new ImageData(w, h);
}

async function main() {
  $("status-line").textContent = "Loading OpenColorIO samples and Bethel stills…";
  const stillsReady = loadStills().then((stills) => {
    state.stills = stills;
    const missing = Object.values(stills).filter((still) => !still).length;
    if (missing) {
      $("status-line").textContent = `Bethel stills loaded with ${missing} fallback${missing === 1 ? "" : "s"}`;
    }
  });
  await loadAssets();
  bind();
  for (const cam of SHOW.cameras) {
    const canvas = $(`view-${cam.id}`);
    const viewer = new LutViewer(canvas);
    state.cameras[cam.id] = {
      look: "neutral",
      trim: neutralTrim(),
      bypass: false,
      slot: 0,
      uploads: 0,
      viewer,
      plate: makePlate(480, 270),
      lut: null,
    };
  }
  state.cameras.program = {
    viewer: new LutViewer($("view-program")),
    plate: makePlate(640, 360),
  };
  state.selectedViewer = new LutViewer($("view-selected"));
  state.selectedPlate = makePlate(640, 360);
  applyScene("walk-in");
  paintWaveformCaption();

  let lastScope = 0;
  const tick = (now) => {
    const t = now / 1000;
    for (const cam of SHOW.cameras) {
      const cs = camState(cam.id);
      renderPlate(cs.plate, cam, state.assets, t, state.plate, state.stills);
      cs.viewer.uploadPlate(cs.plate);
      cs.viewer.draw({ bypass: cs.bypass, split: state.split && cam.id === state.selected, splitAt: 0.5 });
    }
    const pgmCam = SHOW.cameras.find((c) => c.id === state.program);
    const pgm = camState(state.program);
    renderPlate(state.cameras.program.plate, pgmCam, state.assets, t, state.plate, state.stills);
    state.cameras.program.viewer.uploadPlate(state.cameras.program.plate);
    state.cameras.program.viewer.uploadLut(pgm.lut);
    state.cameras.program.viewer.draw({ bypass: pgm.bypass, split: false });
    $("pgm-name").textContent = pgmCam.name;
    const selCam = SHOW.cameras.find((c) => c.id === state.selected);
    const sel = selected();
    renderPlate(state.selectedPlate, selCam, state.assets, t, state.plate, state.stills);
    state.selectedViewer.uploadPlate(state.selectedPlate);
    state.selectedViewer.uploadLut(sel.lut);
    state.selectedViewer.draw({ bypass: sel.bypass, split: state.split, splitAt: 0.5 });
    if (now - lastScope > 120) {
      paintScopes();
      lastScope = now;
    }
    $("timecode").textContent = formatTc(t);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  await stillsReady;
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

main().catch((err) => {
  $("status-line").textContent = err.message;
  console.error(err);
});
