// Checks the browser preview's pipeline maths without a browser:
//   node scripts/check_preview_pipeline.mjs
// PQ / HLG against published values, the pipeline bake against color.js and against the
// exact (table-free) render, the SDR deliverable, scope scales, false colour, vectorscope
// targets, the colour wheels and the Companion export.
import { readFile } from "node:fs/promises";
import { bakeCameraLut, identityCdl, identityLgg, lggToCdl, neutralTrim, parseCube } from "../preview/js/color.js";
import {
  HDR_GREY_NITS, HDR_REFERENCE_WHITE_NITS, PIPELINES, REC2020_TO_REC709, bakePipeline, chroma, decodeHdr,
  encodeHdr, falseColorBands, falseColorRamp, gamutCompress, hlgInverseOetf, hlgOetf, inboundLattice, isDual,
  isHdr, kneeStart, nativeScale, neutralSdrTrim, pqDecode, pqEncode, primaryOf, renderHdrExact, scaleTable,
  scaleTicks, sdrFromHdr, signalToScale, toneMap, vectorTargets,
} from "../preview/js/pipeline.js";
import { ACTIONS, COMPANION_EXPORT_VERSION, FEEDBACKS, actionById, companionConfig, controlMap, nudgeWheel } from "../preview/js/companion.js";
import { joinTriple, splitTriple } from "../preview/js/wheels.js";

let checks = 0;
function ok(condition, label, detail = "") {
  checks += 1;
  if (!condition) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
}
function near(got, want, tolerance, label) {
  ok(Math.abs(got - want) <= tolerance, label, `got ${got}, want ${want} (±${tolerance})`);
}

function loadBinaryLut(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== "SGLT") throw new Error("bad magic");
  const data = new Float32Array(buf.buffer, buf.byteOffset + 16, (buf.byteLength - 16) / 4);
  return { size: view.getUint16(4, true), data, domainMin: view.getFloat32(8, true), domainMax: view.getFloat32(12, true) };
}

const assets = {};
for (const name of [
  "slog3_legal_to_acescct", "slog3_full_to_acescct", "canonlog3_legal_to_acescct", "canonlog3_full_to_acescct",
  "display_legal", "display_full", "acescct_to_slog3", "acescct_to_canonlog3", "rec709_to_acescct",
]) {
  assets[name] = loadBinaryLut(await readFile(new URL(`../preview/assets/${name}.bin`, import.meta.url)));
}
const film = parseCube(await readFile(new URL("../preview/assets/film_slog3.cube", import.meta.url), "utf8"));

function maxDiff(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

// ---- transfer functions ----------------------------------------------------------
near(pqEncode(0), 0, 1e-6, "PQ black");
near(pqEncode(100), 0.5081, 2e-4, "PQ 100 nits");
near(pqEncode(203), 0.5807, 2e-4, "PQ reference white");
near(pqEncode(1000), 0.7518, 2e-4, "PQ 1000 nits");
near(pqEncode(10000), 1, 1e-9, "PQ peak");
for (const nits of [0.01, 1, 26, 203, 1000, 4000]) near(pqDecode(pqEncode(nits)), nits, nits * 1e-6 + 1e-9, `PQ round trip ${nits}`);
near(hlgOetf(1 / 12), 0.5, 1e-6, "HLG knee");
near(hlgOetf(1), 1, 1e-6, "HLG peak");
for (const scene of [0, 0.01, 1 / 12, 0.3, 1]) near(hlgInverseOetf(hlgOetf(scene)), scene, 1e-7, `HLG round trip ${scene}`);
for (const transfer of ["pq", "hlg"]) {
  for (const nits of [[26, 26, 26], [203, 120, 40], [900, 500, 5]]) {
    const back = decodeHdr(encodeHdr(nits, transfer, 1000), transfer, 1000);
    ok(maxDiff(back, nits) < 1e-3 * Math.max(...nits), `${transfer} encode / decode`, `${nits} -> ${back}`);
  }
}
near(encodeHdr([HDR_REFERENCE_WHITE_NITS, HDR_REFERENCE_WHITE_NITS, HDR_REFERENCE_WHITE_NITS], "hlg", 1000)[0], 0.75, 0.005, "HLG reference white is 75%");
near(encodeHdr([HDR_GREY_NITS, HDR_GREY_NITS, HDR_GREY_NITS], "hlg", 1000)[0], 0.38, 0.01, "HLG grey is 38%");

// ---- pipeline names ----------------------------------------------------------------
ok(Object.keys(PIPELINES).join() === "rec709_sdr,rec2020_hlg,rec2020_pq,dual_sdr_hdr", "pipeline ids");
ok(isDual("dual_sdr_hdr") && !isDual("rec2020_pq"), "dual");
ok(primaryOf("dual_sdr_hdr", "rec2020_hlg") === "rec2020_hlg" && primaryOf("rec709_sdr") === "rec709_sdr", "primary");
ok(isHdr("dual_sdr_hdr") && isHdr("rec2020_hlg") && !isHdr("rec709_sdr"), "is hdr");

// ---- the SDR pipeline is color.js, number for number ----------------------------------
const slog = { lutKey: "slog3", boxRange: "legal" };
const canonFull = { lutKey: "canonlog3", boxRange: "full" };
const warm = { cdl: { slope: [1.06, 1, 0.93], offset: [0.01, 0, -0.01], power: [1, 1.05, 1], sat: 1.08 }, lgg: identityLgg() };
const wheelLook = { cdl: identityCdl(), lgg: { lift: [0.02, 0, -0.01], gamma: [1.1, 1, 0.95], gain: [1.05, 1, 0.9] } };
const busyTrim = { ...neutralTrim(), exposure: 0.4, contrast: 1.1, saturation: 1.1, temp: 0.15, tint: -0.05, pivot: 0.5 };
for (const [label, camera, look, trim] of [
  ["neutral", slog, { cdl: identityCdl(), lgg: identityLgg() }, neutralTrim()],
  ["warm + trim", slog, warm, busyTrim],
  ["wheels", slog, wheelLook, busyTrim],
  ["full range", canonFull, warm, busyTrim],
  ["film", slog, { cdl: identityCdl(), lgg: identityLgg(), lut: film }, busyTrim],
  ["film, full range", { lutKey: "slog3", boxRange: "full" }, { cdl: identityCdl(), lgg: identityLgg(), lut: film }, neutralTrim()],
]) {
  const fast = bakePipeline(assets, camera, look, trim, { mode: "rec709_sdr" });
  const slow = bakeCameraLut(assets, camera, look, trim);
  ok(fast.view === fast.box && fast.sdr === null && fast.transfer === "sdr" && fast.gamut === "rec709", `sdr bake shape (${label})`);
  const diff = maxDiff(fast.box.data, slow.data);
  ok(diff < 1e-6, `sdr bake equals color.js (${label})`, `max difference ${diff}`);
}
// Lift / gamma / gain is exactly a CDL: baking the wheels equals baking that CDL.
{
  const asCdl = lggToCdl(wheelLook.lgg);
  near(asCdl.slope[0], 1.05 * (1 - 0.02), 1e-12, "lgg slope");
  near(asCdl.offset[0], 1.05 * 0.02, 1e-12, "lgg offset");
  near(asCdl.power[0], 1 / 1.1, 1e-12, "lgg power");
  const viaWheels = bakeCameraLut(assets, slog, wheelLook, neutralTrim());
  const viaCdl = bakeCameraLut(assets, slog, { cdl: { ...asCdl, sat: 1 }, lgg: identityLgg() }, neutralTrim());
  ok(maxDiff(viaWheels.data, viaCdl.data) < 1e-6, "wheels bake equals the CDL bake");
}

// ---- the HDR bake against the exact render ----------------------------------------------
const neutralLook = { cdl: identityCdl(), lgg: identityLgg() };
const aces = inboundLattice(assets.slog3_legal_to_acescct);
for (const [mode, hdr, peak, sdrTrim] of [
  ["rec2020_pq", undefined, 1000, undefined],
  ["rec2020_pq", undefined, 4000, undefined],
  ["rec2020_hlg", undefined, 1000, undefined],
  ["dual_sdr_hdr", "rec2020_pq", 1000, neutralSdrTrim()],
  ["dual_sdr_hdr", "rec2020_hlg", 1000, { exposure: -0.3, rolloff: 0.8, saturation: 0.9, lift: 0.01, gamma: 1.05, gain: 0.97 }],
]) {
  const bake = bakePipeline(assets, slog, neutralLook, neutralTrim(), { mode, hdr, peak, sdrTrim });
  const transfer = bake.transfer;
  ok(bake.gamut === "rec2020" && (bake.sdr !== null) === isDual(mode), `hdr bake shape (${mode})`);
  let worstBox = 0;
  let worstView = 0;
  let worstSdr = 0;
  for (let i = 0; i < aces.length; i += 3 * 7) {
    const exact = renderHdrExact([aces[i], aces[i + 1], aces[i + 2]], transfer, peak, sdrTrim);
    for (let c = 0; c < 3; c++) {
      worstBox = Math.max(worstBox, Math.abs(bake.box.data[i + c] - exact.signal[c]));
      worstView = Math.max(worstView, Math.abs(bake.view.data[i + c] - exact.view[c]));
      if (bake.sdr) worstSdr = Math.max(worstSdr, Math.abs(bake.sdr.data[i + c] - exact.sdr[c]));
    }
  }
  console.log(`${mode} ${transfer} ${peak} nits: box ${worstBox.toFixed(5)}  view ${worstView.toFixed(5)}  sdr ${worstSdr.toFixed(5)}`);
  ok(worstBox < 0.004, `hdr box bake matches the exact render (${mode} ${transfer} ${peak})`, String(worstBox));
  ok(worstView < 0.006, `hdr view bake matches the exact render (${mode} ${transfer} ${peak})`, String(worstView));
  ok(worstSdr < 0.006, `sdr deliverable bake matches the exact render (${mode} ${transfer})`, String(worstSdr));
}
// An 18% grey card sits at 26 nits in every HDR pipeline and peak (BT.2408).
for (const [transfer, peak] of [["pq", 1000], ["pq", 4000], ["hlg", 1000]]) {
  const grey = renderHdrExact([0.4135884, 0.4135884, 0.4135884], transfer, peak);
  near(grey.nits[1], HDR_GREY_NITS, 0.6, `grey card nits (${transfer} ${peak})`);
  ok(Math.max(...grey.nits) - Math.min(...grey.nits) < 0.05, "grey stays neutral");
  ok(Math.max(...grey.sdr) - Math.min(...grey.sdr) < 1e-3, "grey stays neutral in SDR");
}
// The SDR trim changes the SDR deliverable only.
{
  const base = bakePipeline(assets, slog, warm, busyTrim, { mode: "dual_sdr_hdr", sdrTrim: neutralSdrTrim() });
  const trimmed = bakePipeline(assets, slog, warm, busyTrim, { mode: "dual_sdr_hdr", sdrTrim: { ...neutralSdrTrim(), exposure: -0.5, saturation: 0.8 } });
  ok(maxDiff(base.box.data, trimmed.box.data) === 0, "SDR trim leaves the HDR signal alone");
  ok(maxDiff(base.view.data, trimmed.view.data) === 0, "SDR trim leaves the HDR monitor alone");
  ok(maxDiff(base.sdr.data, trimmed.sdr.data) > 0.02, "SDR trim moves the SDR deliverable");
  const single = bakePipeline(assets, slog, warm, busyTrim, { mode: "rec2020_pq" });
  ok(maxDiff(base.box.data, single.box.data) === 0 && single.sdr === null, "dual HDR equals the single HDR pipeline");
  const filmHdr = bakePipeline(assets, slog, { cdl: identityCdl(), lgg: identityLgg(), lut: film }, neutralTrim(), { mode: "dual_sdr_hdr" });
  ok(filmHdr.box.data.every(Number.isFinite) && filmHdr.sdr.data.every(Number.isFinite), "file LUT bakes in HDR");
  const full = bakePipeline(assets, canonFull, neutralLook, neutralTrim(), { mode: "dual_sdr_hdr" });
  let lo = 1;
  let hi = 0;
  for (const data of [full.box.data, full.sdr.data]) for (const x of data) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
  ok(lo >= 64 / 1023 - 1e-6 && hi <= 940 / 1023 + 1e-6, "full-range boxes get a legal-range picture", `${lo}..${hi}`);
}

// ---- the SDR deliverable ------------------------------------------------------------------
{
  const white = encodeHdr([203, 203, 203], "pq", 1000);
  const grey = sdrFromHdr(encodeHdr([26, 26, 26], "pq", 1000), "pq", 1000);
  near(grey[1], (26 / 203) ** (1 / 2.4), 1e-4, "grey sits under the knee, where SDR expects it");
  const late = sdrFromHdr(white, "pq", 1000, { ...neutralSdrTrim(), rolloff: 0 });
  const kneed = sdrFromHdr(white, "pq", 1000);
  ok(kneed[1] < 1 && kneed[1] > 0.85, "the knee folds reference white under peak", String(kneed[1]));
  ok(late[1] > kneed[1] && late[1] < 1, "less rolloff keeps reference white nearer peak", String(late[1]));
  const bright = sdrFromHdr(encodeHdr([1000, 1000, 1000], "pq", 1000), "pq", 1000);
  ok(bright[1] <= 1 && bright[1] > kneed[1], "highlights stay ordered under the knee");
  ok(sdrFromHdr(white, "pq", 1000, { ...neutralSdrTrim(), exposure: -1 })[1] < kneed[1], "SDR exposure darkens");
  near(toneMap(0.3, 0.5), 0.3, 1e-12, "the knee leaves mid tones alone");
  ok(kneeStart(0) > kneeStart(1), "more rolloff starts the knee earlier");
  let last = -1;
  for (let x = 0; x <= 6; x += 0.05) {
    const y = toneMap(x, 0.7);
    ok(y >= last && y <= 1.0000001, "tone map is monotonic and bounded", `${x} -> ${y}`);
    last = y;
  }
  const row = (m) => m.slice(0, 3).reduce((a, b) => a + b, 0);
  for (let r = 0; r < 3; r++) near(row(REC2020_TO_REC709.slice(r * 3)), 1, 1e-3, "gamut matrix keeps white");
  const squeezed = gamutCompress([1.2, 0.4, -0.15]);
  ok(squeezed.every((x) => x >= 0), "gamut compression removes negative light", String(squeezed));
  const inside = gamutCompress([0.5, 0.4, 0.3]);
  ok(maxDiff(inside, [0.5, 0.4, 0.3]) < 1e-12, "in-gamut colours are untouched");
}

// ---- scope scales ------------------------------------------------------------------------
ok(nativeScale("sdr") === "ire" && nativeScale("pq") === "pq1000" && nativeScale("pq", 4000) === "pq4000" && nativeScale("hlg") === "hlg", "native scales");
near(signalToScale(0.5, "sdr", "ire"), 0.5, 1e-12, "IRE is the signal");
near(signalToScale(pqEncode(1000), "pq", "pq1000"), 1, 1e-9, "1000 nits tops the PQ 1000 scale");
near(signalToScale(pqEncode(4000), "pq", "pq4000"), 1, 1e-9, "4000 nits tops the PQ 4000 scale");
near(signalToScale(0.75, "hlg", "hlg"), 0.75, 1e-12, "HLG % is the signal");
near(signalToScale(1, "sdr", "pq1000"), pqEncode(100) / pqEncode(1000), 1e-9, "SDR white reads 100 nits on a PQ scale");
near(signalToScale(pqEncode(100), "pq", "ire"), 1, 1e-6, "100 nits reads 100 IRE");
for (const scale of ["ire", "pq1000", "pq4000", "hlg"]) {
  const ticks = scaleTicks(scale, 1000);
  ok(ticks.length >= 8 && ticks.every((t) => t.pos >= 0 && t.pos <= 1 && /^\d+$/.test(t.label)), `${scale} ticks`);
  ok(ticks.every((t, i) => i === 0 || t.pos >= ticks[i - 1].pos), `${scale} ticks ascend`);
  ok(ticks[0].pos < 1e-5 && Math.abs(ticks[ticks.length - 1].pos - 1) < 1e-9, `${scale} ticks span the scale`);
}
ok(scaleTicks("pq1000").some((t) => t.label === "203" && t.ref) && scaleTicks("hlg").some((t) => t.label === "75" && t.ref), "reference white is marked");
{
  const table = scaleTable("pq", "pq1000", 1000);
  ok(table.length === 1025 && table[0] < 1e-5, "scale table");
  near(table[512], signalToScale(0.5, "pq", "pq1000"), 1e-6, "scale table entry");
}

// ---- false colour --------------------------------------------------------------------------
{
  const sdr = falseColorBands("sdr");
  ok(sdr.unit === "IRE" && sdr.bands[0].from === 0 && sdr.bands.at(-1).to === Infinity, "SDR bands");
  ok(sdr.bands.every((b, i) => i === 0 || b.from === sdr.bands[i - 1].to), "SDR bands are contiguous");
  const at = (set, level) => set.bands.find((b) => level < b.to).key;
  ok(at(sdr, 1) === "crush" && at(sdr, 43) === "grey" && at(sdr, 60) === "skin" && at(sdr, 95) === "hot" && at(sdr, 99) === "clip", "SDR zones");
  ok(at(sdr, 20) === null && at(sdr, 80) === null, "SDR picture shows through between zones");
  for (const peak of [1000, 4000]) {
    const hdr = falseColorBands("pq", peak);
    ok(hdr.unit === "nits" && hdr.bands.every((b, i) => i === 0 || b.from === hdr.bands[i - 1].to), "HDR bands are contiguous");
    ok(at(hdr, HDR_GREY_NITS) === "grey", "26 nits is green in HDR");
    ok(at(hdr, 0.8 * peak) === "hot" && at(hdr, 0.99 * peak) === "clip" && at(hdr, 0.5 * peak) === null, `HDR warnings follow the peak (${peak})`);
  }
  for (const [transfer, peak] of [["sdr", 1000], ["pq", 1000], ["hlg", 1000]]) {
    const ramp = falseColorRamp(transfer, peak);
    ok(ramp.length === 1024 * 4, "ramp size");
    ok(ramp[0] === 123 && ramp[1] === 63 && ramp[2] === 208 && ramp[3] === 255, `${transfer} ramp starts in crush`);
    const top = 1023 * 4;
    ok(ramp[top] === 240 && ramp[top + 1] === 70 && ramp[top + 2] === 60, `${transfer} ramp ends in clip`);
  }
  const ramp = falseColorRamp("sdr");
  const mid = Math.round(0.2 * 1023) * 4;
  ok(ramp[mid] === ramp[mid + 1] && ramp[mid] === ramp[mid + 2] && Math.abs(ramp[mid] - 51) <= 1, "unbanded SDR levels stay the picture's grey");
}

// ---- vectorscope ---------------------------------------------------------------------------
{
  const targets = vectorTargets("rec709", 0.75);
  ok(targets.map((t) => t.name).join() === "R,Yl,G,Cy,B,Mg", "six targets");
  const red = targets[0];
  near(red.cr, 0.375, 1e-9, "75% red Cr");
  near(red.cb, 0.75 * -0.2126 / 1.8556, 1e-9, "75% red Cb");
  const full = vectorTargets("rec709", 1);
  ok(full.every((t, i) => Math.abs(t.cb - targets[i].cb / 0.75) < 1e-9 && Math.abs(t.angle - targets[i].angle) < 1e-9), "100% targets sit on the same angles");
  const wide = vectorTargets("rec2020", 0.75);
  ok(wide.some((t, i) => Math.abs(t.angle - targets[i].angle) > 0.5), "Rec.2020 targets differ from Rec.709");
  ok(maxDiff(chroma(0.4, 0.4, 0.4, "rec2020"), [0, 0]) < 1e-12, "neutrals sit at the centre");
}

// ---- colour wheels ---------------------------------------------------------------------------
for (const rgb of [[0, 0, 0], [0.02, -0.01, 0.03], [1.1, 0.95, 1.02]]) {
  const { master, x, y } = splitTriple(rgb, 0.35);
  ok(maxDiff(joinTriple(master, x, y, 0.35), rgb) < 1e-12, "wheel split / join round trips", String(rgb));
}
{
  const moved = nudgeWheel([1, 1, 1], "x", 0.05);
  near(0.2126 * moved[0] + 0.7152 * moved[1] + 0.0722 * moved[2], 1, 1e-12, "a puck nudge keeps luma");
  ok(maxDiff(nudgeWheel([3.95, 4, 3.9], "master", 0.2, 0, 4), [4, 4, 4]) < 1e-12, "nudges clamp");
}

// ---- Companion ---------------------------------------------------------------------------
{
  const needed = ["slot/select", "scene/preload", "scene/go", "take", "grade/bypass", "grade/false_color", "grade/reset", "pipeline/toggle_sdr_hdr", "wheel/nudge"];
  ok(needed.every((id) => actionById(id)), "every required action is in the map");
  const map = controlMap();
  ok(map.actions.length === ACTIONS.length && map.feedbacks.length === FEEDBACKS.length, "control map size");
  ok(JSON.stringify(JSON.parse(JSON.stringify(map))) === JSON.stringify(map), "control map is plain JSON");
  for (const transport of ["osc", "http"]) {
    const config = companionConfig({ cameras: [["cam1", "Wide"], ["cam2", "Tight"]], scenes: ["walk-in", "praise"], transport });
    ok(config.version === COMPANION_EXPORT_VERSION && config.type === "page", `${transport} export header`);
    const keys = Object.values(config.page.controls).flatMap((row) => Object.values(row));
    ok(keys.length === 2 + 1 + 2 + 2 + 16, `${transport} export key count`, String(keys.length));
    const [conn] = Object.values(config.instances);
    ok(conn.instance_type === (transport === "osc" ? "generic-osc" : "generic-http"), `${transport} connection`);
    ok(keys.every((key) => key.type === "button" && key.steps["0"].action_sets.down.length > 0), `${transport} keys fire`);
  }
}

console.log(`preview pipeline ok (${checks} checks)`);
