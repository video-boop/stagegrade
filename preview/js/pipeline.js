/* StageGrade colour pipelines for the browser preview.
 *
 * rec709_sdr     the original chain: one Rec.709 LUT per camera, baked in color.js.
 * rec2020_pq     the same grade rendered to an HDR Rec.2020 PQ signal.
 * rec2020_hlg    the same grade rendered to an HDR Rec.2020 HLG signal.
 * dual_sdr_hdr   grade in the HDR primary and carry a tone-mapped Rec.709 SDR
 *                deliverable alongside it, shaped by the SDR trim pass.
 *
 * The SDR deliverable is the same math as src/stagegrade/hdr.py:
 *
 *   HDR display light (nits, Rec.2020) -> SDR exposure
 *     -> Rec.2020 to Rec.709 with soft gamut compression
 *     -> highlight roll-off (knee) -> BT.1886 encode
 *     -> SDR saturation, lift, gamma, gain
 *
 * The HDR render itself is analytic here (ACEScct decode, AP1 to Rec.2020, a filmic
 * tone scale). The Python engine uses the OpenColorIO ACES HDR output transform for
 * that step, so absolute HDR levels differ a little between the two; the structure,
 * the transfer functions and the SDR derivation are the same.
 *
 * No DOM in this file: it runs under node for the checks in scripts/.
 */

import {
  GREY,
  LEGAL_OFFSET,
  LEGAL_SCALE,
  LUT_SIZE,
  STOP,
  bakeCameraLut,
  clamp,
  clampTrim,
  isIdentityLgg,
  lggToCdl,
  sampleLutInto,
} from "./color.js";

export const PIPELINES = {
  rec709_sdr: { label: "Rec.709 (SDR)", short: "Rec.709 SDR", transfer: "sdr", gamut: "rec709" },
  rec2020_hlg: { label: "Rec.2020 HLG (HDR)", short: "Rec.2020 HLG", transfer: "hlg", gamut: "rec2020" },
  rec2020_pq: { label: "Rec.2020 PQ (HDR)", short: "Rec.2020 PQ", transfer: "pq", gamut: "rec2020" },
  dual_sdr_hdr: { label: "Dual SDR + HDR (Simultaneous)", short: "Dual SDR + HDR" },
};
export const HDR_PIPELINES = ["rec2020_hlg", "rec2020_pq"];

export function isDual(mode) {
  return mode === "dual_sdr_hdr";
}

/* The pipeline of the LUT that is graded and sent to the box. */
export function primaryOf(mode, hdr = "rec2020_pq") {
  return isDual(mode) ? hdr : mode;
}

export function isHdr(mode, hdr = "rec2020_pq") {
  return HDR_PIPELINES.includes(primaryOf(mode, hdr));
}

/* ---- SMPTE ST 2084 (PQ) ------------------------------------------------------ */
const PQ_M1 = 2610 / 16384;
const PQ_M2 = (2523 / 4096) * 128;
const PQ_C1 = 3424 / 4096;
const PQ_C2 = (2413 / 4096) * 32;
const PQ_C3 = (2392 / 4096) * 32;
export const PQ_PEAK_NITS = 10000;

export function pqEncode(nits) {
  const y = clamp(nits / PQ_PEAK_NITS, 0, 1) ** PQ_M1;
  return ((PQ_C1 + PQ_C2 * y) / (1 + PQ_C3 * y)) ** PQ_M2;
}

export function pqDecode(signal) {
  const e = clamp(signal, 0, 1) ** (1 / PQ_M2);
  return PQ_PEAK_NITS * (Math.max(e - PQ_C1, 0) / (PQ_C2 - PQ_C3 * e)) ** (1 / PQ_M1);
}

/* ---- ITU-R BT.2100 HLG -------------------------------------------------------- */
const HLG_A = 0.17883277;
const HLG_B = 1 - 4 * HLG_A;
const HLG_C = 0.5 - HLG_A * Math.log(4 * HLG_A);
export const HLG_SYSTEM_GAMMA = 1.2;

export function hlgOetf(scene) {
  const e = clamp(scene, 0, 1);
  return e <= 1 / 12 ? Math.sqrt(3 * e) : HLG_A * Math.log(12 * e - HLG_B) + HLG_C;
}

export function hlgInverseOetf(signal) {
  const s = clamp(signal, 0, 1);
  return s <= 0.5 ? (s * s) / 3 : (Math.exp((s - HLG_C) / HLG_A) + HLG_B) / 12;
}

/* ---- levels and matrices ------------------------------------------------------ */
export const HDR_REFERENCE_WHITE_NITS = 203;   // BT.2408: where SDR peak white sits in HDR
export const SDR_PEAK_NITS = 100;
export const SDR_GAMMA = 2.4;                  // BT.1886
export const HDR_GREY_NITS = 26;               // BT.2408: an 18% grey card

export const LUMA_709 = [0.2126, 0.7152, 0.0722];
export const LUMA_2020 = [0.2627, 0.678, 0.0593];

export function lumaFor(gamut) {
  return gamut === "rec2020" ? LUMA_2020 : LUMA_709;
}

// ACEScg (AP1, D60) to linear Rec.2020 (D65), Bradford adapted.
const AP1_TO_REC2020 = [
  1.0258247, -0.0200532, -0.0057716,
  -0.0022344, 1.0045865, -0.0023521,
  -0.0050134, -0.0252901, 1.0303034,
];
// ITU-R BT.2087.
export const REC2020_TO_REC709 = [
  1.660491, -0.587641, -0.07285,
  -0.12455, 1.1329, -0.008349,
  -0.018151, -0.100579, 1.11873,
];

function mul3(m, r, g, b, out) {
  out[0] = m[0] * r + m[1] * g + m[2] * b;
  out[1] = m[3] * r + m[4] * g + m[5] * b;
  out[2] = m[6] * r + m[7] * g + m[8] * b;
  return out;
}

/* ACEScct to scene-linear, per the ACEScct specification (S-2016-001). */
export function acescctToLinear(v) {
  return v <= 0.155251141552511 ? (v - 0.0729055341958355) / 10.5402377416545 : 2 ** (v * 17.52 - 9.72);
}

/* ---- HDR render: scene light to display light --------------------------------- */
const TONE_CONTRAST = 1.2;

/* The scene value that the tone scale sends to half of peak. Chosen so that an 18%
 * grey card always lands on 26 nits, whatever the mastering peak. */
export function toneScaleKnee(peak) {
  const ratio = HDR_GREY_NITS / (peak - HDR_GREY_NITS);
  return 0.18 / ratio ** (1 / TONE_CONTRAST);
}

/* A filmic tone scale: display = peak * x^c / (x^c + k^c). Scene-linear in, nits out. */
export function hdrToneScale(x, peak, knee = toneScaleKnee(peak)) {
  if (x <= 0) return 0;
  const a = (x / knee) ** TONE_CONTRAST;
  return (peak * a) / (a + 1);
}

/* Display light (nits, Rec.2020) to an HDR signal. */
export function encodeHdr(nits, transfer, peak, out = [0, 0, 0]) {
  if (transfer === "pq") {
    out[0] = pqEncode(nits[0]);
    out[1] = pqEncode(nits[1]);
    out[2] = pqEncode(nits[2]);
    return out;
  }
  // HLG: undo the OOTF on luminance, then the OETF per channel.
  const r = Math.max(nits[0], 0) / peak;
  const g = Math.max(nits[1], 0) / peak;
  const b = Math.max(nits[2], 0) / peak;
  const y = Math.max(LUMA_2020[0] * r + LUMA_2020[1] * g + LUMA_2020[2] * b, 1e-9);
  const k = y ** ((1 - HLG_SYSTEM_GAMMA) / HLG_SYSTEM_GAMMA);
  out[0] = hlgOetf(r * k);
  out[1] = hlgOetf(g * k);
  out[2] = hlgOetf(b * k);
  return out;
}

/* An HDR signal to display light (nits, Rec.2020). */
export function decodeHdr(signal, transfer, peak, out = [0, 0, 0]) {
  if (transfer === "pq") {
    out[0] = pqDecode(signal[0]);
    out[1] = pqDecode(signal[1]);
    out[2] = pqDecode(signal[2]);
    return out;
  }
  const r = hlgInverseOetf(signal[0]);
  const g = hlgInverseOetf(signal[1]);
  const b = hlgInverseOetf(signal[2]);
  const y = Math.max(LUMA_2020[0] * r + LUMA_2020[1] * g + LUMA_2020[2] * b, 1e-9);
  const k = peak * y ** (HLG_SYSTEM_GAMMA - 1);
  out[0] = r * k;
  out[1] = g * k;
  out[2] = b * k;
  return out;
}

/* ---- the SDR trim pass --------------------------------------------------------- */
export const SDR_TRIM_RANGES = {
  exposure: [0, -2, 2],
  rolloff: [0.5, 0, 1],
  saturation: [1, 0, 2],
  lift: [0, -0.2, 0.2],
  gamma: [1, 0.5, 2],
  gain: [1, 0.5, 1.5],
};

export function neutralSdrTrim() {
  return { exposure: 0, rolloff: 0.5, saturation: 1, lift: 0, gamma: 1, gain: 1 };
}

export function clampSdrTrim(trim) {
  const out = { ...trim };
  for (const [name, [neutral, lo, hi]] of Object.entries(SDR_TRIM_RANGES)) {
    const value = Number(out[name]);
    out[name] = Number.isFinite(value) && out[name] !== null && out[name] !== undefined
      ? clamp(value, lo, hi)
      : neutral;
  }
  return out;
}

const GAMUT_THRESHOLD = 0.1;

/* Pull out-of-gamut colours inside by desaturating toward their own luminance. The
 * scale eases in below the threshold, so the gamut edge does not show as a line. */
export function gamutCompress(rgb, luma = LUMA_709) {
  const y = luma[0] * rgb[0] + luma[1] * rgb[1] + luma[2] * rgb[2];
  if (y <= 0) {
    rgb[0] = 0; rgb[1] = 0; rgb[2] = 0;
    return rgb;
  }
  const low = Math.min(rgb[0], rgb[1], rgb[2]) / y;
  if (low >= GAMUT_THRESHOLD) return rgb;
  const eased = GAMUT_THRESHOLD * Math.exp((low - GAMUT_THRESHOLD) / GAMUT_THRESHOLD);
  const scale = (1 - eased) / Math.max(1 - low, 1e-9);
  rgb[0] = y + scale * (rgb[0] - y);
  rgb[1] = y + scale * (rgb[1] - y);
  rgb[2] = y + scale * (rgb[2] - y);
  return rgb;
}

/* Where the highlight shoulder begins, as a fraction of SDR peak white. */
export function kneeStart(rolloff) {
  return 0.9 - 0.6 * clamp(rolloff, 0, 1);
}

/* Highlight roll-off. Linear in and out, 1.0 is SDR peak white. Untouched below the
 * knee; above it an exponential shoulder leaves with the same slope and approaches 1. */
export function toneMap(x, rolloff) {
  if (x <= 0) return 0;
  const knee = kneeStart(rolloff);
  if (x <= knee) return x;
  const span = 1 - knee;
  return knee + span * (1 - Math.exp(-(x - knee) / span));
}

const scratchA = [0, 0, 0];

/* HDR display light (nits, Rec.2020) to the tone-mapped Rec.709 SDR signal. */
export function sdrFromNits(nits, trim, out = [0, 0, 0]) {
  const gain = 2 ** trim.exposure / HDR_REFERENCE_WHITE_NITS;
  mul3(REC2020_TO_REC709, nits[0] * gain, nits[1] * gain, nits[2] * gain, scratchA);
  gamutCompress(scratchA);
  let r = clamp(toneMap(scratchA[0], trim.rolloff), 0, 1) ** (1 / SDR_GAMMA);
  let g = clamp(toneMap(scratchA[1], trim.rolloff), 0, 1) ** (1 / SDR_GAMMA);
  let b = clamp(toneMap(scratchA[2], trim.rolloff), 0, 1) ** (1 / SDR_GAMMA);
  const y = LUMA_709[0] * r + LUMA_709[1] * g + LUMA_709[2] * b;
  r = y + trim.saturation * (r - y);
  g = y + trim.saturation * (g - y);
  b = y + trim.saturation * (b - y);
  r = trim.gain * (r + trim.lift * (1 - r));
  g = trim.gain * (g + trim.lift * (1 - g));
  b = trim.gain * (b + trim.lift * (1 - b));
  const inv = 1 / trim.gamma;
  out[0] = clamp(r > 0 ? r ** inv : r, 0, 1);
  out[1] = clamp(g > 0 ? g ** inv : g, 0, 1);
  out[2] = clamp(b > 0 ? b ** inv : b, 0, 1);
  return out;
}

/* The SDR deliverable from an encoded HDR signal (what the Python engine does). */
export function sdrFromHdr(signal, transfer, peak, trim = neutralSdrTrim(), out = [0, 0, 0]) {
  return sdrFromNits(decodeHdr(signal, transfer, peak), clampSdrTrim(trim), out);
}

/* How an HDR picture is shown on this SDR canvas: reference white at canvas white and
 * a late, hard knee. It is a monitoring picture only. The scopes and false colour read
 * the real HDR signal, never this. */
const VIEW_TRIM = { exposure: 0, rolloff: 0, saturation: 1, lift: 0, gamma: 1, gain: 1 };

export function viewFromNits(nits, out = [0, 0, 0]) {
  return sdrFromNits(nits, VIEW_TRIM, out);
}

/* ---- baking -------------------------------------------------------------------- */
function legalise(data) {
  for (let i = 0; i < data.length; i++) data[i] = data[i] * LEGAL_SCALE + LEGAL_OFFSET;
}

/* The LUT lattice as ACEScct, before any grade. It depends only on the camera, so it
 * is computed once per inbound LUT and reused on every knob move. */
const latticeCache = new WeakMap();

export function inboundLattice(inbound, size = LUT_SIZE) {
  let bySize = latticeCache.get(inbound);
  if (!bySize) {
    bySize = new Map();
    latticeCache.set(inbound, bySize);
  }
  let aces = bySize.get(size);
  if (!aces) {
    aces = new Float32Array(size ** 3 * 3);
    let i = 0;
    for (let b = 0; b < size; b++) {
      for (let g = 0; g < size; g++) {
        for (let r = 0; r < size; r++) {
          sampleLutInto(inbound, r / (size - 1), g / (size - 1), b / (size - 1), aces, i);
          i += 3;
        }
      }
    }
    bySize.set(size, aces);
  }
  return aces;
}

/* color.js applyCdl, on three scalars in v, without allocating. */
function cdlInPlace(v, cdl) {
  let r = v[0] * cdl.slope[0] + cdl.offset[0];
  let g = v[1] * cdl.slope[1] + cdl.offset[1];
  let b = v[2] * cdl.slope[2] + cdl.offset[2];
  if (r > 0 && cdl.power[0] !== 1) r **= cdl.power[0];
  if (g > 0 && cdl.power[1] !== 1) g **= cdl.power[1];
  if (b > 0 && cdl.power[2] !== 1) b **= cdl.power[2];
  const y = LUMA_709[0] * r + LUMA_709[1] * g + LUMA_709[2] * b;
  v[0] = y + cdl.sat * (r - y);
  v[1] = y + cdl.sat * (g - y);
  v[2] = y + cdl.sat * (b - y);
}

/* color.js applyTrim, on three scalars in v, without allocating. */
function trimInPlace(v, trim, pivot) {
  let r = v[0] + (trim.exposure + trim.temp) * STOP;
  let g = v[1] + (trim.exposure - trim.tint) * STOP;
  let b = v[2] + (trim.exposure - trim.temp) * STOP;
  r = (r - pivot) * trim.contrast + pivot;
  g = (g - pivot) * trim.contrast + pivot;
  b = (b - pivot) * trim.contrast + pivot;
  const y = LUMA_709[0] * r + LUMA_709[1] * g + LUMA_709[2] * b;
  v[0] = y + trim.saturation * (r - y);
  v[1] = y + trim.saturation * (g - y);
  v[2] = y + trim.saturation * (b - y);
}

/* Tables. A bake visits 35,937 lattice points and Math.pow is the slow part, so the
 * per-channel curves are tabulated: ACEScct decode on a linear axis, and everything
 * that takes scene or display light on a log2 axis (26 stops, 4096 steps). */
const LOG_LO = -18;
const LOG_HI = 8;
const LOG_N = 4096;
const LOG_SCALE = LOG_N / (LOG_HI - LOG_LO);
const LOG_FLOOR = 2 ** LOG_LO;

function logTable(fn) {
  const table = new Float32Array(LOG_N + 2);
  for (let i = 0; i <= LOG_N; i++) table[i] = fn(2 ** (LOG_LO + i / LOG_SCALE));
  table[LOG_N + 1] = table[LOG_N];
  return table;
}

function logLookup(table, x) {
  if (!(x > LOG_FLOOR)) return x > 0 ? (table[0] * x) / LOG_FLOOR : 0;
  const f = (Math.log2(x) - LOG_LO) * LOG_SCALE;
  if (f >= LOG_N) return table[LOG_N];
  const i = f | 0;
  return table[i] + (table[i + 1] - table[i]) * (f - i);
}

const CCT_LO = -0.5;
const CCT_HI = 1.5;
const CCT_N = 8192;
const CCT_SCALE = CCT_N / (CCT_HI - CCT_LO);
let cctTable = null;

function cctLookup(v) {
  if (!cctTable) {
    cctTable = new Float32Array(CCT_N + 2);
    for (let i = 0; i <= CCT_N + 1; i++) cctTable[i] = acescctToLinear(CCT_LO + i / CCT_SCALE);
  }
  // Far out-of-gamut lattice corners sit well below the table (a saturated blue is a
  // large negative green in AP1). That stretch of ACEScct is a straight line: use it.
  if (v < CCT_LO) return acescctToLinear(v);
  const f = (Math.min(v, CCT_HI) - CCT_LO) * CCT_SCALE;
  const i = f | 0;
  return cctTable[i] + (cctTable[i + 1] - cctTable[i]) * (f - i);
}

const toneTables = new Map();

function toneTablesFor(peak) {
  let tables = toneTables.get(peak);
  if (!tables) {
    const knee = toneScaleKnee(peak);
    tables = {
      nits: logTable((x) => hdrToneScale(x, peak, knee)),
      pq: logTable((x) => pqEncode(hdrToneScale(x, peak, knee))),
    };
    toneTables.set(peak, tables);
  }
  return tables;
}

/* Linear Rec.709 light (1.0 is SDR peak white) to the encoded signal, knee included. */
function sdrEncodeTable(rolloff) {
  return logTable((x) => clamp(toneMap(x, rolloff), 0, 1) ** (1 / SDR_GAMMA));
}

let viewTable = null;

/* Bake every LUT one camera needs in the given pipeline.
 *
 *   box   the signal LUT that would go to the hardware box (Rec.709, PQ or HLG)
 *   view  what the canvas shows for it (the same LUT in SDR; display-mapped in HDR)
 *   sdr   the tone-mapped Rec.709 deliverable (dual pipeline only, else null)
 *
 * rec709_sdr is the chain of color.js bakeCameraLut, step for step. It is written out
 * again here only to reuse the cached lattice and skip allocations; the node check
 * scripts/check_preview_pipeline.mjs holds the two to the same numbers.
 */
export function bakePipeline(assets, camera, look, trim, options = {}) {
  const mode = options.mode || "rec709_sdr";
  const size = options.size || LUT_SIZE;
  const primary = primaryOf(mode, options.hdr);
  const hdr = HDR_PIPELINES.includes(primary);
  const transfer = hdr ? PIPELINES[primary].transfer : "sdr";
  const peak = options.peak || 1000;
  const dual = hdr && isDual(mode);
  const boxRange = camera.boxRange;
  const aces = inboundLattice(assets[`${camera.lutKey}_${boxRange}_to_acescct`], size);
  const display = assets[`display_${boxRange}`];
  const toLog = assets[`acescct_to_${camera.lutKey}`];
  const fromDisplay = assets.rec709_to_acescct;
  const fileLut = look.lut || null;
  if (hdr && fileLut && !fromDisplay) throw new Error("the rec709_to_acescct asset is needed for a file LUT in HDR");
  const cdl = look.cdl;
  const wheels = isIdentityLgg(look.lgg) ? null : lggToCdl(look.lgg);
  const live = clampTrim(trim);
  const pivot = GREY + live.pivot * STOP;
  const n = size ** 3 * 3;
  const box = new Float32Array(n);
  const v = [0, 0, 0];
  const tmp = [0, 0, 0];

  if (!hdr) {
    for (let i = 0; i < n; i += 3) {
      v[0] = aces[i];
      v[1] = aces[i + 1];
      v[2] = aces[i + 2];
      cdlInPlace(v, cdl);
      if (wheels) cdlInPlace(v, wheels);
      trimInPlace(v, live, pivot);
      if (fileLut) {
        sampleLutInto(toLog, v[0], v[1], v[2], tmp, 0);
        sampleLutInto(fileLut, tmp[0], tmp[1], tmp[2], v, 0);
        if (boxRange === "full") {
          v[0] = v[0] * LEGAL_SCALE + LEGAL_OFFSET;
          v[1] = v[1] * LEGAL_SCALE + LEGAL_OFFSET;
          v[2] = v[2] * LEGAL_SCALE + LEGAL_OFFSET;
        }
      } else {
        sampleLutInto(display, v[0], v[1], v[2], tmp, 0);
        v[0] = tmp[0];
        v[1] = tmp[1];
        v[2] = tmp[2];
      }
      box[i] = clamp(v[0], 0, 1);
      box[i + 1] = clamp(v[1], 0, 1);
      box[i + 2] = clamp(v[2], 0, 1);
    }
    const lut = { size, data: box };
    return { box: lut, view: lut, sdr: null, transfer, gamut: "rec709", primary };
  }

  const sdrTrim = clampSdrTrim(options.sdrTrim || neutralSdrTrim());
  const tone = toneTablesFor(peak);
  if (!viewTable) viewTable = sdrEncodeTable(VIEW_TRIM.rolloff);
  const sdrTable = dual ? sdrEncodeTable(sdrTrim.rolloff) : null;
  const viewGain = 1 / HDR_REFERENCE_WHITE_NITS;
  const sdrGain = 2 ** sdrTrim.exposure / HDR_REFERENCE_WHITE_NITS;
  const sdrGamma = 1 / sdrTrim.gamma;
  const view = new Float32Array(n);
  const sdr = dual ? new Float32Array(n) : null;
  const lin = [0, 0, 0];
  const nits = [0, 0, 0];
  const c709 = [0, 0, 0];
  for (let i = 0; i < n; i += 3) {
    v[0] = aces[i];
    v[1] = aces[i + 1];
    v[2] = aces[i + 2];
    cdlInPlace(v, cdl);
    if (wheels) cdlInPlace(v, wheels);
    trimInPlace(v, live, pivot);
    if (fileLut) {
      // A file LUT ends in Rec.709. Take that picture back to ACEScct, then render
      // it through the HDR chain like any other grade.
      sampleLutInto(toLog, v[0], v[1], v[2], tmp, 0);
      sampleLutInto(fileLut, tmp[0], tmp[1], tmp[2], v, 0);
      sampleLutInto(fromDisplay, v[0], v[1], v[2], tmp, 0);
      v[0] = tmp[0];
      v[1] = tmp[1];
      v[2] = tmp[2];
    }
    mul3(AP1_TO_REC2020, cctLookup(v[0]), cctLookup(v[1]), cctLookup(v[2]), lin);
    nits[0] = logLookup(tone.nits, lin[0]);
    nits[1] = logLookup(tone.nits, lin[1]);
    nits[2] = logLookup(tone.nits, lin[2]);
    if (transfer === "pq") {
      box[i] = logLookup(tone.pq, lin[0]);
      box[i + 1] = logLookup(tone.pq, lin[1]);
      box[i + 2] = logLookup(tone.pq, lin[2]);
    } else {
      encodeHdr(nits, transfer, peak, tmp);
      box[i] = clamp(tmp[0], 0, 1);
      box[i + 1] = clamp(tmp[1], 0, 1);
      box[i + 2] = clamp(tmp[2], 0, 1);
    }
    // Rec.709 light, shared by the canvas picture and the SDR deliverable. Gamut
    // compression does not depend on level, so each only differs by its own gain.
    mul3(REC2020_TO_REC709, nits[0], nits[1], nits[2], c709);
    gamutCompress(c709);
    view[i] = logLookup(viewTable, c709[0] * viewGain);
    view[i + 1] = logLookup(viewTable, c709[1] * viewGain);
    view[i + 2] = logLookup(viewTable, c709[2] * viewGain);
    if (sdr) {
      let r = logLookup(sdrTable, c709[0] * sdrGain);
      let g = logLookup(sdrTable, c709[1] * sdrGain);
      let b = logLookup(sdrTable, c709[2] * sdrGain);
      const y = LUMA_709[0] * r + LUMA_709[1] * g + LUMA_709[2] * b;
      r = y + sdrTrim.saturation * (r - y);
      g = y + sdrTrim.saturation * (g - y);
      b = y + sdrTrim.saturation * (b - y);
      r = sdrTrim.gain * (r + sdrTrim.lift * (1 - r));
      g = sdrTrim.gain * (g + sdrTrim.lift * (1 - g));
      b = sdrTrim.gain * (b + sdrTrim.lift * (1 - b));
      if (sdrGamma !== 1) {
        if (r > 0) r **= sdrGamma;
        if (g > 0) g **= sdrGamma;
        if (b > 0) b **= sdrGamma;
      }
      sdr[i] = clamp(r, 0, 1);
      sdr[i + 1] = clamp(g, 0, 1);
      sdr[i + 2] = clamp(b, 0, 1);
    }
  }
  if (boxRange === "full") {       // the box passes code values untouched: picture into legal range
    legalise(box);
    legalise(view);
    if (sdr) legalise(sdr);
  }
  return {
    box: { size, data: box },
    view: { size, data: view },
    sdr: sdr ? { size, data: sdr } : null,
    transfer,
    gamut: "rec2020",
    primary,
  };
}

/* The same HDR render for one ACEScct colour, written with the exact functions and
 * no tables. The node check compares a bake against this. */
export function renderHdrExact(acescct, transfer, peak = 1000, sdrTrim = neutralSdrTrim()) {
  const lin = mul3(AP1_TO_REC2020, acescctToLinear(acescct[0]), acescctToLinear(acescct[1]), acescctToLinear(acescct[2]), [0, 0, 0]);
  const nits = lin.map((x) => hdrToneScale(x, peak));
  const signal = encodeHdr(nits, transfer, peak).map((x) => clamp(x, 0, 1));
  return { nits, signal, view: viewFromNits(nits), sdr: sdrFromNits(nits, clampSdrTrim(sdrTrim)) };
}

/* ---- scope scales --------------------------------------------------------------- */
export const SCOPE_SCALES = {
  ire: { label: "IRE 0–100", unit: "IRE", native: "sdr" },
  pq1000: { label: "PQ nits 0–1000", unit: "nits", native: "pq", top: 1000 },
  pq4000: { label: "PQ nits 0–4000", unit: "nits", native: "pq", top: 4000 },
  hlg: { label: "HLG % 0–100", unit: "%", native: "hlg" },
};

/* The scale a pipeline's signal is normally read on. */
export function nativeScale(transfer, peak = 1000) {
  if (transfer === "pq") return peak > 1000 ? "pq4000" : "pq1000";
  if (transfer === "hlg") return "hlg";
  return "ire";
}

/* One channel of signal to display light, for putting any signal on any scale. HLG
 * is taken per channel here (exact for neutrals), which is what a waveform shows. */
export function signalToNits(v, transfer, peak = 1000) {
  if (transfer === "pq") return pqDecode(v);
  if (transfer === "hlg") return peak * hlgInverseOetf(v) ** HLG_SYSTEM_GAMMA;
  return SDR_PEAK_NITS * clamp(v, 0, 1) ** SDR_GAMMA;
}

/* Display light to a position 0..1 on a scope scale. */
export function nitsToScale(nits, scale, peak = 1000) {
  const def = SCOPE_SCALES[scale];
  if (def.native === "pq") return pqEncode(nits) / pqEncode(def.top);
  if (def.native === "hlg") return hlgOetf(clamp(nits / peak, 0, 1) ** (1 / HLG_SYSTEM_GAMMA));
  return clamp(nits / SDR_PEAK_NITS, 0, 4) ** (1 / SDR_GAMMA);
}

/* Signal code value to scale position. A signal on its own scale is not converted. */
export function signalToScale(v, transfer, scale, peak = 1000) {
  const def = SCOPE_SCALES[scale];
  if (def.native === transfer) {
    return def.native === "pq" ? v / pqEncode(def.top) : v;
  }
  return nitsToScale(signalToNits(v, transfer, peak), scale, peak);
}

/* The same mapping as a 1025-entry table, for the scope inner loops. */
export function scaleTable(transfer, scale, peak = 1000, entries = 1024) {
  const table = new Float32Array(entries + 1);
  for (let i = 0; i <= entries; i++) table[i] = signalToScale(i / entries, transfer, scale, peak);
  return table;
}

/* Graticule marks for a scale: position 0..1, label, and whether it is a major line. */
export function scaleTicks(scale, peak = 1000) {
  const def = SCOPE_SCALES[scale];
  const ticks = [];
  if (def.native === "pq") {
    const top = pqEncode(def.top);
    const marks = def.top > 1000
      ? [0, 1, 10, 100, 203, 400, 1000, 2000, 4000]
      : [0, 1, 10, 50, 100, 203, 400, 1000];
    for (const nits of marks) {
      ticks.push({ pos: pqEncode(nits) / top, label: String(nits), major: nits === 0 || nits === 100 || nits === 203 || nits === def.top, ref: nits === 203 });
    }
    return ticks;
  }
  if (def.native === "hlg") {
    for (let pct = 0; pct <= 100; pct += 10) {
      ticks.push({ pos: pct / 100, label: String(pct), major: pct % 50 === 0 });
    }
    // BT.2408 reference levels: 18% grey at 38% and HDR reference white at 75%.
    ticks.push({ pos: 0.38, label: "38", major: false, ref: true });
    ticks.push({ pos: 0.75, label: "75", major: true, ref: true });
    return ticks.sort((a, b) => a.pos - b.pos);
  }
  for (let ire = 0; ire <= 100; ire += 10) {
    ticks.push({ pos: ire / 100, label: String(ire), major: ire % 50 === 0 });
  }
  return ticks;
}

/* ---- false colour --------------------------------------------------------------- */
const FC = {
  crush: [123, 63, 208],
  shadow: [47, 111, 224],
  under: [31, 167, 160],
  grey: [69, 192, 90],
  skin: [240, 138, 168],
  hot: [242, 213, 60],
  clip: [240, 70, 60],
};

// Band edges in IRE on a Rec.709 picture. null colour means the picture shows through.
const FC_IRE = [
  { to: 2.5, key: "crush", name: "Crush" },
  { to: 10, key: "shadow", name: "Near black" },
  { to: 36, key: null },
  { to: 40, key: "under", name: "Under grey" },
  { to: 46, key: "grey", name: "18% grey" },
  { to: 55, key: null },
  { to: 70, key: "skin", name: "Skin" },
  { to: 90, key: null },
  { to: 98, key: "hot", name: "Highlight" },
  { to: Infinity, key: "clip", name: "Clip" },
];

function ireToHdrNits(ire) {
  return HDR_REFERENCE_WHITE_NITS * (ire / 100) ** SDR_GAMMA;
}

/* The false colour bands for a signal. Levels are IRE for SDR and nits for HDR.
 *
 * SDR uses the usual exposure zones. HDR keeps the same zones below reference white,
 * placed at the light level that reads as that IRE when 203 nits is peak white
 * (so 18% grey, 26 nits, is green in both), and moves the warnings to the top of the
 * mastering range: yellow from 75% of peak, red from 97%.
 */
export function falseColorBands(transfer, peak = 1000) {
  const hdr = transfer !== "sdr";
  const bands = [];
  let from = 0;
  for (const band of FC_IRE) {
    let to = band.to;
    if (hdr) {
      if (band.key === null && band.to === 90) to = 0.75 * peak;
      else if (band.key === "hot") to = 0.97 * peak;
      else if (band.key !== "clip") to = ireToHdrNits(band.to);
    }
    bands.push({ from, to, color: band.key ? FC[band.key] : null, key: band.key, name: band.name || "" });
    from = to;
  }
  return { unit: hdr ? "nits" : "IRE", bands };
}

/* Level (IRE or nits) of a luma code value, for the false colour ramp and legend. */
export function codeToLevel(code, transfer, peak = 1000) {
  if (transfer === "pq") return pqDecode(code);
  if (transfer === "hlg") return peak * hlgInverseOetf(code) ** HLG_SYSTEM_GAMMA;
  return code * 100;
}

/* An n x 1 RGBA ramp indexed by signal luma. Banded entries carry the band colour;
 * the rest carry the grey the canvas should show for that level. */
export function falseColorRamp(transfer, peak = 1000, entries = 1024) {
  const { bands } = falseColorBands(transfer, peak);
  const ramp = new Uint8Array(entries * 4);
  const grey = [0, 0, 0];
  for (let i = 0; i < entries; i++) {
    const code = i / (entries - 1);
    const level = codeToLevel(code, transfer, peak);
    let band = bands[bands.length - 1];
    for (const candidate of bands) {
      if (level < candidate.to) { band = candidate; break; }
    }
    let rgb = band.color;
    if (!rgb) {
      let shown = code;
      if (transfer !== "sdr") shown = viewFromNits([level, level, level], grey)[0];
      const v = Math.round(clamp(shown, 0, 1) * 255);
      rgb = [v, v, v];
    }
    ramp[i * 4] = rgb[0];
    ramp[i * 4 + 1] = rgb[1];
    ramp[i * 4 + 2] = rgb[2];
    ramp[i * 4 + 3] = 255;
  }
  return ramp;
}

/* ---- vectorscope targets -------------------------------------------------------- */
export const VECTOR_TARGETS = [
  { name: "R", rgb: [1, 0, 0] },
  { name: "Yl", rgb: [1, 1, 0] },
  { name: "G", rgb: [0, 1, 0] },
  { name: "Cy", rgb: [0, 1, 1] },
  { name: "B", rgb: [0, 0, 1] },
  { name: "Mg", rgb: [1, 0, 1] },
];
export const SKIN_LINE_DEGREES = 123;

/* Colour-difference coordinates of an R'G'B' signal: Cb to the right, Cr up. */
export function chroma(r, g, b, gamut = "rec709") {
  const k = lumaFor(gamut);
  const y = k[0] * r + k[1] * g + k[2] * b;
  return [(b - y) / (2 * (1 - k[2])), (r - y) / (2 * (1 - k[0]))];
}

/* Where colour bars of a given amplitude land, with their vectorscope angle. */
export function vectorTargets(gamut = "rec709", amplitude = 0.75) {
  return VECTOR_TARGETS.map((target) => {
    const [cb, cr] = chroma(target.rgb[0] * amplitude, target.rgb[1] * amplitude, target.rgb[2] * amplitude, gamut);
    const angle = (Math.atan2(cr, cb) * 180) / Math.PI;
    return { name: target.name, cb, cr, angle: (angle + 360) % 360, rgb: target.rgb };
  });
}
