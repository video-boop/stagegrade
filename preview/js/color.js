/* StageGrade browser color core.
 *
 * The hardware path bakes one 33-point LUT per camera. This module does the same
 * bake in the browser from OpenColorIO samples, then the viewer applies that LUT
 * with tetrahedral interpolation, matching a LUT box.
 */

export const LUT_SIZE = 33;
export const STOP = 1 / 17.52;
export const GREY = 0.4135884;
export const LEGAL_SCALE = 876 / 1023;
export const LEGAL_OFFSET = 64 / 1023;
export const LUMA = [0.2126, 0.7152, 0.0722];

export const TRIM_RANGES = {
  exposure: [0, -3, 3],
  contrast: [1, 0.5, 1.5],
  saturation: [1, 0, 2],
  temp: [0, -1, 1],
  tint: [0, -1, 1],
  pivot: [0, -2, 2],
};

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function neutralTrim() {
  return { exposure: 0, contrast: 1, saturation: 1, temp: 0, tint: 0, pivot: 0 };
}

export function identityCdl() {
  return { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], sat: 1 };
}

export function identityLgg() {
  return { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1] };
}

export function isIdentityLgg(lgg) {
  if (!lgg) return true;
  for (let i = 0; i < 3; i++) {
    if (lgg.lift[i] !== 0 || lgg.gamma[i] !== 1 || lgg.gain[i] !== 1) return false;
  }
  return true;
}

/* Lift / gamma / gain, per channel:  out = (gain * (x + lift * (1 - x))) ^ (1 / gamma).
 * That is exactly a CDL with slope = gain * (1 - lift), offset = gain * lift and
 * power = 1 / gamma, which is how the Python chain applies it too. */
export function lggToCdl(lgg) {
  const slope = [1, 1, 1];
  const offset = [0, 0, 0];
  const power = [1, 1, 1];
  for (let i = 0; i < 3; i++) {
    slope[i] = lgg.gain[i] * (1 - lgg.lift[i]);
    offset[i] = lgg.gain[i] * lgg.lift[i];
    power[i] = 1 / Math.max(lgg.gamma[i], 1e-3);
  }
  return { slope, offset, power, sat: 1 };
}

/* A value missing from an older trim object reads as neutral, never as NaN. */
export function clampTrim(trim) {
  const out = { ...trim };
  for (const [name, [neutral, lo, hi]] of Object.entries(TRIM_RANGES)) {
    const value = Number(out[name]);
    out[name] = Number.isFinite(value) && out[name] !== null && out[name] !== undefined
      ? clamp(value, lo, hi)
      : neutral;
  }
  return out;
}

export async function loadBinaryLut(url) {
  const buf = await fetch(url).then((r) => {
    if (!r.ok) throw new Error(`failed to load ${url}`);
    return r.arrayBuffer();
  });
  const view = new DataView(buf);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== "SGLT") throw new Error(`${url} is not a StageGrade LUT`);
  const size = view.getUint16(4, true);
  const channels = view.getUint16(6, true);
  const domainMin = view.getFloat32(8, true);
  const domainMax = view.getFloat32(12, true);
  if (channels !== 3) throw new Error(`${url} has ${channels} channels`);
  const data = new Float32Array(buf, 16);
  if (data.length !== size ** 3 * 3) throw new Error(`${url} has a truncated lattice`);
  return { size, data, domainMin, domainMax };
}

export function parseCube(text) {
  let size = 0;
  const rows = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const key = line.split(/\s+/)[0].toUpperCase();
    if (key === "LUT_3D_SIZE") {
      size = Number(line.split(/\s+/)[1]);
    } else if (key === "LUT_1D_SIZE") {
      throw new Error("1D LUTs are not supported");
    } else if (key === "DOMAIN_MIN" || key === "DOMAIN_MAX") {
      const values = line.split(/\s+/).slice(1, 4).map(Number);
      const expected = key === "DOMAIN_MIN" ? 0 : 1;
      if (values.some((v) => v !== expected)) throw new Error("only the 0..1 input domain is supported");
    } else if (/^[A-Za-z]/.test(key)) {
      continue;
    } else {
      const parts = line.split(/\s+/).map(Number);
      if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) throw new Error(`bad .cube row: ${line}`);
      rows.push(parts[0], parts[1], parts[2]);
    }
  }
  if (!size) throw new Error("no LUT_3D_SIZE line");
  if (rows.length !== size ** 3 * 3) throw new Error(`expected ${size ** 3} rows, found ${rows.length / 3}`);
  return { size, data: Float32Array.from(rows), domainMin: 0, domainMax: 1 };
}

function at(lut, r, g, b) {
  const n = lut.size;
  const i = (r + n * g + n * n * b) * 3;
  return [lut.data[i], lut.data[i + 1], lut.data[i + 2]];
}

export function sampleLut(lut, r, g, b) {
  const n = lut.size;
  const max = n - 1;
  const d0 = lut.domainMin ?? 0;
  const d1 = lut.domainMax ?? 1;
  const span = d1 - d0 || 1;
  const x = clamp((r - d0) / span, 0, 1) * max;
  const y = clamp((g - d0) / span, 0, 1) * max;
  const z = clamp((b - d0) / span, 0, 1) * max;
  const r0 = Math.min(Math.floor(x), max - 1);
  const g0 = Math.min(Math.floor(y), max - 1);
  const b0 = Math.min(Math.floor(z), max - 1);
  const fr = x - r0;
  const fg = y - g0;
  const fb = z - b0;

  const c000 = at(lut, r0, g0, b0);
  const c100 = at(lut, r0 + 1, g0, b0);
  const c010 = at(lut, r0, g0 + 1, b0);
  const c001 = at(lut, r0, g0, b0 + 1);
  const c110 = at(lut, r0 + 1, g0 + 1, b0);
  const c101 = at(lut, r0 + 1, g0, b0 + 1);
  const c011 = at(lut, r0, g0 + 1, b0 + 1);
  const c111 = at(lut, r0 + 1, g0 + 1, b0 + 1);

  const out = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    let v;
    if (fr > fg) {
      if (fg > fb) {
        v = c000[i] + (c100[i] - c000[i]) * fr + (c110[i] - c100[i]) * fg + (c111[i] - c110[i]) * fb;
      } else if (fr > fb) {
        v = c000[i] + (c100[i] - c000[i]) * fr + (c101[i] - c100[i]) * fb + (c111[i] - c101[i]) * fg;
      } else {
        v = c000[i] + (c001[i] - c000[i]) * fb + (c101[i] - c001[i]) * fr + (c111[i] - c101[i]) * fg;
      }
    } else if (fb > fg) {
      v = c000[i] + (c001[i] - c000[i]) * fb + (c011[i] - c001[i]) * fg + (c111[i] - c011[i]) * fr;
    } else if (fb > fr) {
      v = c000[i] + (c010[i] - c000[i]) * fg + (c011[i] - c010[i]) * fb + (c111[i] - c011[i]) * fr;
    } else {
      v = c000[i] + (c010[i] - c000[i]) * fg + (c110[i] - c010[i]) * fr + (c111[i] - c110[i]) * fb;
    }
    out[i] = v;
  }
  return out;
}

/* The same tetrahedral sample, written without allocations for the scopes, which
 * push tens of thousands of pixels through a LUT on every repaint. Writes three
 * floats into out at offset o. */
export function sampleLutInto(lut, r, g, b, out, o) {
  const n = lut.size;
  const max = n - 1;
  const d0 = lut.domainMin ?? 0;
  const span = ((lut.domainMax ?? 1) - d0) || 1;
  let x = (r - d0) / span;
  let y = (g - d0) / span;
  let z = (b - d0) / span;
  x = (x < 0 ? 0 : x > 1 ? 1 : x) * max;
  y = (y < 0 ? 0 : y > 1 ? 1 : y) * max;
  z = (z < 0 ? 0 : z > 1 ? 1 : z) * max;
  let r0 = x | 0;
  let g0 = y | 0;
  let b0 = z | 0;
  if (r0 > max - 1) r0 = max - 1;
  if (g0 > max - 1) g0 = max - 1;
  if (b0 > max - 1) b0 = max - 1;
  const fr = x - r0;
  const fg = y - g0;
  const fb = z - b0;
  const data = lut.data;
  const sr = 3;
  const sg = n * 3;
  const sb = n * n * 3;
  const i000 = (r0 + n * g0 + n * n * b0) * 3;
  const i111 = i000 + sr + sg + sb;
  let ia;
  let ib;
  let fa;
  let fm;
  let fz;
  // Walk from corner 000 to 111 along the axes in order of descending fraction.
  if (fr > fg) {
    if (fg > fb) { ia = i000 + sr; ib = ia + sg; fa = fr; fm = fg; fz = fb; }
    else if (fr > fb) { ia = i000 + sr; ib = ia + sb; fa = fr; fm = fb; fz = fg; }
    else { ia = i000 + sb; ib = ia + sr; fa = fb; fm = fr; fz = fg; }
  } else if (fb > fg) { ia = i000 + sb; ib = ia + sg; fa = fb; fm = fg; fz = fr; }
  else if (fb > fr) { ia = i000 + sg; ib = ia + sb; fa = fg; fm = fb; fz = fr; }
  else { ia = i000 + sg; ib = ia + sr; fa = fg; fm = fr; fz = fb; }
  for (let c = 0; c < 3; c++) {
    const v0 = data[i000 + c];
    const va = data[ia + c];
    const vb = data[ib + c];
    out[o + c] = v0 + (va - v0) * fa + (vb - va) * fm + (data[i111 + c] - vb) * fz;
  }
}

export function applyCdl(rgb, cdl) {
  const sop = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    let v = rgb[i] * cdl.slope[i] + cdl.offset[i];
    if (v > 0) v = v ** cdl.power[i];
    sop[i] = v;
  }
  const luma = LUMA[0] * sop[0] + LUMA[1] * sop[1] + LUMA[2] * sop[2];
  return [
    luma + cdl.sat * (sop[0] - luma),
    luma + cdl.sat * (sop[1] - luma),
    luma + cdl.sat * (sop[2] - luma),
  ];
}

export function applyTrim(rgb, trim) {
  let r = rgb[0] + (trim.exposure + trim.temp) * STOP;
  let g = rgb[1] + (trim.exposure - trim.tint) * STOP;
  let b = rgb[2] + (trim.exposure - trim.temp) * STOP;
  const pivot = GREY + (trim.pivot || 0) * STOP;
  r = (r - pivot) * trim.contrast + pivot;
  g = (g - pivot) * trim.contrast + pivot;
  b = (b - pivot) * trim.contrast + pivot;
  const luma = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
  return [
    luma + trim.saturation * (r - luma),
    luma + trim.saturation * (g - luma),
    luma + trim.saturation * (b - luma),
  ];
}

export function lattice(size) {
  const data = new Float32Array(size ** 3 * 3);
  let i = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        data[i++] = r / (size - 1);
        data[i++] = g / (size - 1);
        data[i++] = b / (size - 1);
      }
    }
  }
  return { size, data, domainMin: 0, domainMax: 1 };
}

export function bakeCameraLut(assets, camera, look, trim, size = LUT_SIZE) {
  const boxRange = camera.boxRange;
  const inbound = assets[`${camera.lutKey}_${boxRange}_to_acescct`];
  const display = assets[`display_${boxRange}`];
  const toLog = assets[`acescct_to_${camera.lutKey}`];
  const fileLut = look.lut || null;
  const out = new Float32Array(size ** 3 * 3);
  const cdl = look.cdl;
  const wheels = isIdentityLgg(look.lgg) ? null : lggToCdl(look.lgg);
  const live = clampTrim(trim);
  let i = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        let rgb = sampleLut(inbound, r / (size - 1), g / (size - 1), b / (size - 1));
        rgb = applyCdl(rgb, cdl);
        if (wheels) rgb = applyCdl(rgb, wheels);
        rgb = applyTrim(rgb, live);
        if (fileLut) {
          rgb = sampleLut(toLog, rgb[0], rgb[1], rgb[2]);
          rgb = sampleLut(fileLut, rgb[0], rgb[1], rgb[2]);
          if (boxRange === "full") {
            rgb = [
              rgb[0] * LEGAL_SCALE + LEGAL_OFFSET,
              rgb[1] * LEGAL_SCALE + LEGAL_OFFSET,
              rgb[2] * LEGAL_SCALE + LEGAL_OFFSET,
            ];
          }
        } else {
          rgb = sampleLut(display, rgb[0], rgb[1], rgb[2]);
        }
        out[i++] = clamp(rgb[0], 0, 1);
        out[i++] = clamp(rgb[1], 0, 1);
        out[i++] = clamp(rgb[2], 0, 1);
      }
    }
  }
  return { size, data: out };
}

export function applyLutToImage(lut, src, dst) {
  const s = src.data;
  const d = dst.data;
  for (let i = 0; i < s.length; i += 4) {
    const rgb = sampleLut(lut, s[i] / 255, s[i + 1] / 255, s[i + 2] / 255);
    d[i] = Math.round(clamp(rgb[0], 0, 1) * 255);
    d[i + 1] = Math.round(clamp(rgb[1], 0, 1) * 255);
    d[i + 2] = Math.round(clamp(rgb[2], 0, 1) * 255);
    d[i + 3] = 255;
  }
}
