/* Colourist scopes: waveform / RGB parade and vectorscope.
 *
 * Both instruments work the way a hardware scope does. Every sampled pixel adds one
 * hit to a density buffer; the buffer is then shown through a saturating phosphor
 * response, so a few stray pixels stay visible and a crowded level does not blow out.
 * Trace intensity is the gain of that response; below 1 it also dims the whole trace,
 * so the control still answers on a test chart whose flat patches saturate the response.
 *
 * The signal they read is the real output of the pipeline (Rec.709, PQ or HLG code
 * values out of the baked LUT), never the canvas picture.
 */

import { LEGAL_OFFSET, LEGAL_SCALE, sampleLutInto } from "./color.js";
import {
  SCOPE_SCALES,
  SKIN_LINE_DEGREES,
  lumaFor,
  scaleTable,
  scaleTicks,
  vectorTargets,
} from "./pipeline.js";

const MONO = "'JetBrains Mono', ui-monospace, monospace";
const WELL = "#0c0d0e";
const GRID = "rgba(255,255,255,0.07)";
const GRID_MAJOR = "rgba(255,255,255,0.16)";
const GRID_REF = "rgba(255,162,109,0.5)";
const LABEL = "rgba(170,163,155,0.95)";
const CHANNELS = [
  { name: "R", trace: [255, 96, 84], line: "#f47c6c" },
  { name: "G", trace: [88, 226, 132], line: "#74cf97" },
  { name: "B", trace: [92, 150, 255], line: "#6ea8f7" },
];
const LUMA_TRACE = [243, 236, 226];

/* Run a camera plate through a signal LUT. Returns { w, h, data } with three floats
 * per sampled pixel. lut null means the raw plate (bypass or original log). */
export function sampleSignal(plate, lut, { legalOut = false, stepX = 1, stepY = 2, into = null } = {}) {
  const w = Math.ceil(plate.width / stepX);
  const h = Math.ceil(plate.height / stepY);
  const data = into && into.length === w * h * 3 ? into : new Float32Array(w * h * 3);
  const src = plate.data;
  let o = 0;
  for (let y = 0; y < plate.height; y += stepY) {
    for (let x = 0; x < plate.width; x += stepX) {
      const i = (y * plate.width + x) * 4;
      if (lut) {
        sampleLutInto(lut, src[i] / 255, src[i + 1] / 255, src[i + 2] / 255, data, o);
        if (legalOut) {
          data[o] = (data[o] - LEGAL_OFFSET) / LEGAL_SCALE;
          data[o + 1] = (data[o + 1] - LEGAL_OFFSET) / LEGAL_SCALE;
          data[o + 2] = (data[o + 2] - LEGAL_OFFSET) / LEGAL_SCALE;
        }
      } else {
        data[o] = src[i] / 255;
        data[o + 1] = src[i + 1] / 255;
        data[o + 2] = src[i + 2] / 255;
      }
      o += 3;
    }
  }
  return { w, h, data };
}

/* The R, G, B response of a LUT to a neutral ramp: what the grade does to grey. */
export function neutralResponse(lut, { legalOut = false, steps = 96 } = {}) {
  const out = new Float32Array((steps + 1) * 3);
  for (let i = 0; i <= steps; i++) {
    const v = i / steps;
    if (lut) sampleLutInto(lut, v, v, v, out, i * 3);
    else { out[i * 3] = v; out[i * 3 + 1] = v; out[i * 3 + 2] = v; }
    if (lut && legalOut) {
      for (let c = 0; c < 3; c++) out[i * 3 + c] = (out[i * 3 + c] - LEGAL_OFFSET) / LEGAL_SCALE;
    }
  }
  return { steps, data: out };
}

function fit(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(2, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(2, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return dpr;
}

/* Density to brightness: a phosphor that saturates, with a soft knee near black so
 * single hits still glow. */
function phosphor(count, gain) {
  const v = 1 - Math.exp(-count * gain);
  return v ** 0.62;
}

/* Overall trace brightness for an intensity setting: full from 1 up, dimmer below. */
function traceLevel(intensity) {
  return Math.min(1, 0.4 + 0.6 * intensity);
}

class Layer {
  constructor() {
    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d");
    this.image = null;
  }

  size(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h || !this.image) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.image = this.ctx.createImageData(w, h);
    }
    return this.image;
  }
}

/* ---- waveform / parade ----------------------------------------------------------- */
export const WAVEFORM_MODES = {
  parade: "RGB Parade",
  luma: "Luma Waveform",
  overlay: "RGB Overlay",
};

// The plot shows a little below 0 and above 100% so the end lines are not on the frame.
const Y_LO = -0.04;
const Y_HI = 1.07;

export class WaveformScope {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.layer = new Layer();
    this.density = [null, null, null];
    this.tableKey = "";
    this.table = null;
  }

  /* signal: { w, h, data } from sampleSignal.
   * opts: mode, scale, transfer, gamut, peak, intensity, curve (neutralResponse or null) */
  draw(signal, opts) {
    const { mode = "parade", scale = "ire", transfer = "sdr", gamut = "rec709", peak = 1000, intensity = 1, curve = null } = opts;
    const canvas = this.canvas;
    const dpr = fit(canvas);
    const ctx = this.ctx;
    const W = canvas.width;
    const H = canvas.height;
    const padL = Math.round(30 * dpr);
    const padR = Math.round(6 * dpr);
    const padT = Math.round(5 * dpr);
    const padB = Math.round(5 * dpr);
    const plotW = Math.max(8, W - padL - padR);
    const plotH = Math.max(8, H - padT - padB);

    const key = `${transfer}|${scale}|${peak}`;
    if (key !== this.tableKey) {
      this.table = scaleTable(transfer, scale, peak);
      this.tableKey = key;
    }
    const table = this.table;
    const toRow = (pos) => (1 - (pos - Y_LO) / (Y_HI - Y_LO)) * (plotH - 1);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = WELL;
    ctx.fillRect(0, 0, W, H);

    // Graticule.
    const ticks = scaleTicks(scale, peak);
    ctx.font = `500 ${Math.round(9.5 * dpr)}px ${MONO}`;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    let lastLabelY = Infinity;
    // Reference marks always get their label; an ordinary mark too close to one gives way.
    const refRows = ticks.filter((tick) => tick.ref).map((tick) => Math.round(padT + toRow(tick.pos)) + 0.5);
    for (const tick of ticks) {
      const y = Math.round(padT + toRow(tick.pos)) + 0.5;
      ctx.strokeStyle = tick.ref ? GRID_REF : tick.major ? GRID_MAJOR : GRID;
      ctx.lineWidth = Math.max(1, Math.round(dpr));
      ctx.setLineDash(tick.ref ? [4 * dpr, 4 * dpr] : []);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      const crowded = !tick.ref && refRows.some((row) => Math.abs(row - y) < 9 * dpr);
      if (tick.ref || (!crowded && lastLabelY - y >= 10 * dpr)) {
        ctx.fillStyle = tick.ref ? "#ffa26d" : LABEL;
        ctx.fillText(tick.label, padL - 5 * dpr, y);
        lastLabelY = y;
      }
    }
    ctx.setLineDash([]);

    // Columns: three for the parade, one otherwise.
    const parade = mode === "parade";
    const gap = parade ? Math.round(6 * dpr) : 0;
    const columns = parade ? 3 : 1;
    const colW = Math.max(4, Math.floor((plotW - gap * (columns - 1)) / columns));
    const buffers = mode === "luma" ? 1 : 3;
    for (let c = 0; c < 3; c++) {
      if (c < buffers) {
        if (!this.density[c] || this.density[c].length !== colW * plotH) this.density[c] = new Float32Array(colW * plotH);
        else this.density[c].fill(0);
      }
    }

    if (signal) {
      const data = signal.data;
      const luma = lumaFor(gamut);
      const rowScale = (plotH - 1) / (Y_HI - Y_LO);
      const count = signal.w * signal.h;
      for (let p = 0; p < count; p++) {
        const sx = p % signal.w;
        const col = Math.min(colW - 1, ((sx * colW) / signal.w) | 0);
        const o = p * 3;
        if (mode === "luma") {
          const v = luma[0] * data[o] + luma[1] * data[o + 1] + luma[2] * data[o + 2];
          const pos = table[v <= 0 ? 0 : v >= 1 ? 1024 : (v * 1024 + 0.5) | 0];
          const row = ((Y_HI - pos) * rowScale + 0.5) | 0;
          if (row >= 0 && row < plotH) this.density[0][row * colW + col] += 1;
        } else {
          for (let c = 0; c < 3; c++) {
            const v = data[o + c];
            const pos = table[v <= 0 ? 0 : v >= 1 ? 1024 : (v * 1024 + 0.5) | 0];
            const row = ((Y_HI - pos) * rowScale + 0.5) | 0;
            if (row >= 0 && row < plotH) this.density[c][row * colW + col] += 1;
          }
        }
      }
      // One column holds about this many hits; spread over the plot height that is
      // the density of a flat field. Gain is relative to it.
      const perColumn = count / colW;
      const gain = (intensity * 9) / Math.max(1, perColumn / plotH * 12);
      const level = traceLevel(intensity);
      const layerW = parade ? plotW : colW;
      const image = this.layer.size(layerW, plotH);
      const px = image.data;
      px.fill(0);
      for (let c = 0; c < buffers; c++) {
        const density = this.density[c];
        const tint = mode === "luma" ? LUMA_TRACE : CHANNELS[c].trace;
        const x0 = parade ? c * (colW + gap) : 0;
        for (let row = 0; row < plotH; row++) {
          for (let col = 0; col < colW; col++) {
            const hits = density[row * colW + col];
            if (!hits) continue;
            const v = phosphor(hits, gain) * level;
            const i = (row * layerW + x0 + col) * 4;
            // Additive, so the overlay turns white where the channels agree.
            px[i] = Math.min(255, px[i] + tint[0] * v);
            px[i + 1] = Math.min(255, px[i + 1] + tint[1] * v);
            px[i + 2] = Math.min(255, px[i + 2] + tint[2] * v);
            px[i + 3] = 255;
          }
        }
      }
      this.layer.ctx.putImageData(image, 0, 0);
      ctx.globalCompositeOperation = "lighter";
      ctx.drawImage(this.layer.canvas, padL, padT);
      ctx.globalCompositeOperation = "source-over";
    }

    // Column dividers and channel letters for the parade.
    if (parade) {
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.font = `600 ${Math.round(9.5 * dpr)}px ${MONO}`;
      for (let c = 0; c < 3; c++) {
        const x0 = padL + c * (colW + gap);
        ctx.fillStyle = CHANNELS[c].line;
        ctx.fillText(CHANNELS[c].name, x0 + 4 * dpr, padT + 3 * dpr);
        if (c > 0) {
          ctx.fillStyle = "rgba(255,255,255,0.05)";
          ctx.fillRect(x0 - gap, padT, gap, plotH);
        }
      }
    }

    // Result curve: the R, G, B response to a neutral ramp, input across the plot.
    if (curve) {
      ctx.lineWidth = Math.max(1, 1.4 * dpr);
      ctx.lineJoin = "round";
      ctx.globalCompositeOperation = "lighter";      // a neutral grade reads as one white line
      for (let c = 0; c < 3; c++) {
        ctx.strokeStyle = CHANNELS[c].line;
        ctx.globalAlpha = 0.95;
        ctx.beginPath();
        for (let i = 0; i <= curve.steps; i++) {
          const v = curve.data[i * 3 + c];
          const pos = table[v <= 0 ? 0 : v >= 1 ? 1024 : (v * 1024 + 0.5) | 0];
          const x = padL + (i / curve.steps) * plotW;
          const y = padT + toRow(pos);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.font = `500 ${Math.round(9 * dpr)}px ${MONO}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillStyle = "rgba(243,239,233,0.78)";
      ctx.fillText("RESULT CURVE · IN →", padL + 18 * dpr, padT + 3 * dpr);
    }

    // Unit, top left of the label gutter.
    ctx.font = `500 ${Math.round(8.5 * dpr)}px ${MONO}`;
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.fillStyle = "rgba(143,136,128,0.9)";
    ctx.fillText(SCOPE_SCALES[scale].unit.toUpperCase(), padL - 5 * dpr, 1 * dpr);

    ctx.strokeStyle = "rgba(255,255,255,0.1)";
    ctx.lineWidth = 1;
    ctx.strokeRect(padL + 0.5, padT + 0.5, plotW - 1, plotH - 1);
  }
}

/* ---- vectorscope ----------------------------------------------------------------- */
// Chroma magnitude at the outer circle at 1x. 100% bars reach about 0.51.
const VECTOR_EXTENT = 0.58;

export class Vectorscope {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.layer = new Layer();
    this.density = null;
  }

  /* opts: gamut ("rec709" | "rec2020"), zoom (1 | 2), intensity */
  draw(signal, opts) {
    const { gamut = "rec709", zoom = 1, intensity = 1 } = opts;
    const canvas = this.canvas;
    const dpr = fit(canvas);
    const ctx = this.ctx;
    const W = canvas.width;
    const H = canvas.height;
    const margin = Math.round(15 * dpr);
    const radius = Math.max(8, Math.floor(Math.min(W, H) / 2 - margin));
    const cx = Math.round(W / 2);
    const cy = Math.round(H / 2);
    const size = radius * 2 + 1;
    const unit = (radius / VECTOR_EXTENT) * zoom;       // pixels per unit of Cb / Cr

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = WELL;
    ctx.fillRect(0, 0, W, H);

    // Trace.
    if (signal) {
      if (!this.density || this.density.length !== size * size) this.density = new Float32Array(size * size);
      else this.density.fill(0);
      const density = this.density;
      const k = lumaFor(gamut);
      const cbScale = unit / (2 * (1 - k[2]));
      const crScale = unit / (2 * (1 - k[0]));
      const data = signal.data;
      const count = signal.w * signal.h;
      const r2 = radius * radius;
      for (let p = 0; p < count; p++) {
        const o = p * 3;
        const y = k[0] * data[o] + k[1] * data[o + 1] + k[2] * data[o + 2];
        const dx = ((data[o + 2] - y) * cbScale + radius + 0.5) | 0;
        const dy = ((y - data[o]) * crScale + radius + 0.5) | 0;
        const ox = dx - radius;
        const oy = dy - radius;
        if (ox * ox + oy * oy > r2 || dx < 0 || dy < 0 || dx >= size || dy >= size) continue;
        density[dy * size + dx] += 1;
      }
      const gain = (intensity * 7) / Math.max(1, (count / (size * size)) * 60);
      const level = traceLevel(intensity);
      const image = this.layer.size(size, size);
      const px = image.data;
      px.fill(0);
      const inv = 1 / unit;
      for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
          const hits = density[row * size + col];
          if (!hits) continue;
          const v = phosphor(hits, gain) * level;
          // Tint each point with the colour it stands for, lifted toward white.
          const cb = (col - radius) * inv;
          const cr = (radius - row) * inv;
          const dR = cr * 2 * (1 - k[0]);
          const dB = cb * 2 * (1 - k[2]);
          const dG = -(k[0] * dR + k[2] * dB) / k[1];
          const i = (row * size + col) * 4;
          px[i] = Math.max(0, Math.min(255, (0.72 + dR * 1.5) * 255 * v));
          px[i + 1] = Math.max(0, Math.min(255, (0.72 + dG * 1.5) * 255 * v));
          px[i + 2] = Math.max(0, Math.min(255, (0.72 + dB * 1.5) * 255 * v));
          px[i + 3] = 255;
        }
      }
      this.layer.ctx.putImageData(image, 0, 0);
    }

    // Graticule under the trace.
    ctx.lineWidth = Math.max(1, Math.round(dpr));
    ctx.strokeStyle = GRID;
    for (const pct of [25, 50, 75]) {
      ctx.beginPath();
      ctx.arc(cx, cy, (unit * 0.5 * pct) / 100, 0, Math.PI * 2);
      if ((unit * 0.5 * pct) / 100 < radius) ctx.stroke();
    }
    ctx.strokeStyle = GRID_MAJOR;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = GRID;
    ctx.beginPath();
    ctx.moveTo(cx - radius, cy + 0.5);
    ctx.lineTo(cx + radius, cy + 0.5);
    ctx.moveTo(cx + 0.5, cy - radius);
    ctx.lineTo(cx + 0.5, cy + radius);
    ctx.stroke();

    // Degree ticks every 10, longer every 30, labelled every 90.
    ctx.font = `500 ${Math.round(8.5 * dpr)}px ${MONO}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let deg = 0; deg < 360; deg += 10) {
      const a = (deg * Math.PI) / 180;
      const long = deg % 30 === 0;
      const inner = radius - (long ? 7 : 4) * dpr;
      ctx.strokeStyle = long ? GRID_MAJOR : GRID;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * inner, cy - Math.sin(a) * inner);
      ctx.lineTo(cx + Math.cos(a) * radius, cy - Math.sin(a) * radius);
      ctx.stroke();
      if (deg % 90 === 0) {
        ctx.fillStyle = LABEL;
        ctx.fillText(`${deg}°`, cx + Math.cos(a) * (radius + 9 * dpr), cy - Math.sin(a) * (radius + 8 * dpr));
      }
    }

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();

    // Skin tone line.
    const skin = (SKIN_LINE_DEGREES * Math.PI) / 180;
    ctx.strokeStyle = "rgba(240,138,168,0.75)";
    ctx.setLineDash([5 * dpr, 4 * dpr]);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(skin) * radius, cy - Math.sin(skin) * radius);
    ctx.stroke();
    ctx.setLineDash([]);

    // Colour bar targets: a box at 75%, a corner mark at 100%.
    ctx.font = `600 ${Math.round(9 * dpr)}px ${MONO}`;
    const box = Math.max(4, Math.round(5.5 * dpr));
    const t75 = vectorTargets(gamut, 0.75);
    const t100 = vectorTargets(gamut, 1.0);
    for (let i = 0; i < t75.length; i++) {
      const tint = `rgb(${t75[i].rgb.map((v) => 110 + v * 130).join(",")})`;
      const x75 = cx + t75[i].cb * unit;
      const y75 = cy - t75[i].cr * unit;
      ctx.strokeStyle = tint;
      ctx.lineWidth = Math.max(1, 1.2 * dpr);
      ctx.strokeRect(Math.round(x75 - box) + 0.5, Math.round(y75 - box) + 0.5, box * 2, box * 2);
      const x100 = cx + t100[i].cb * unit;
      const y100 = cy - t100[i].cr * unit;
      const small = Math.max(2, Math.round(box * 0.55));
      ctx.globalAlpha = 0.7;
      ctx.strokeRect(Math.round(x100 - small) + 0.5, Math.round(y100 - small) + 0.5, small * 2, small * 2);
      ctx.globalAlpha = 1;
      // Label on the inside of the 75% box so it stays inside the circle.
      const a = Math.atan2(t75[i].cr, t75[i].cb);
      ctx.fillStyle = tint;
      ctx.fillText(t75[i].name, x75 - Math.cos(a) * (box + 9 * dpr), y75 + Math.sin(a) * (box + 8 * dpr));
    }

    if (signal) {
      ctx.globalCompositeOperation = "lighter";
      ctx.drawImage(this.layer.canvas, cx - radius, cy - radius);
      ctx.globalCompositeOperation = "source-over";
    }
    ctx.restore();

    // Skin label sits outside the clip so it is always readable.
    ctx.font = `500 ${Math.round(8.5 * dpr)}px ${MONO}`;
    ctx.fillStyle = "rgba(240,138,168,0.95)";
    ctx.textAlign = "center";
    ctx.fillText("SKIN", cx + Math.cos(skin) * (radius - 14 * dpr) - 13 * dpr, cy - Math.sin(skin) * (radius - 14 * dpr) - 2 * dpr);
  }
}
