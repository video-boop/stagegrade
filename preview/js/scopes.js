/* Broadcast-style scopes for the StageGrade preview.
 *
 * The waveform and vectorscope read the selected camera plate after the baked
 * LUT (or the raw plate when the box is bypassed). Density buffers and a
 * saturating phosphor keep a crowded trace readable on the existing canvases.
 */

export const LUMA = [0.2126, 0.7152, 0.0722];
export const SKIN_LINE_DEGREES = 123;
export const WAVEFORM_MODES = ["parade", "luma", "rgb", "hist"];
export const WAVEFORM_LABELS = {
  parade: "Parade",
  luma: "Luma",
  rgb: "RGB",
  hist: "Hist",
};

const WELL = "#141618";
const GRID = "rgba(255, 162, 109, 0.16)";
const GRID_MAJOR = "rgba(255, 162, 109, 0.32)";
const LABEL = "rgba(163, 155, 147, 0.9)";
const AMBER = [255, 162, 109];
const CHANNELS = [
  { name: "R", rgb: [255, 92, 84] },
  { name: "G", rgb: [96, 214, 128] },
  { name: "B", rgb: [92, 150, 255] },
];
const BAR_COLORS = [
  { name: "R", rgb: [1, 0, 0] },
  { name: "Yl", rgb: [1, 1, 0] },
  { name: "G", rgb: [0, 1, 0] },
  { name: "Cy", rgb: [0, 1, 1] },
  { name: "B", rgb: [0, 0, 1] },
  { name: "Mg", rgb: [1, 0, 1] },
];

// 100% Rec.709 bars reach |Cb| or |Cr| of 0.5. Leave a little headroom.
const VECTOR_EXTENT = 0.58;

export function luma709(r, g, b) {
  return LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
}

export function rgbToCbCr(r, g, b) {
  const y = luma709(r, g, b);
  return {
    y,
    cb: (b - y) / (2 * (1 - LUMA[2])),
    cr: (r - y) / (2 * (1 - LUMA[0])),
  };
}

export function vectorTargets(amplitude = 0.75) {
  return BAR_COLORS.map((bar) => {
    const r = bar.rgb[0] * amplitude;
    const g = bar.rgb[1] * amplitude;
    const b = bar.rgb[2] * amplitude;
    const { cb, cr } = rgbToCbCr(r, g, b);
    return { name: bar.name, rgb: bar.rgb, cb, cr };
  });
}

export function nextWaveformMode(mode) {
  const i = WAVEFORM_MODES.indexOf(mode);
  return WAVEFORM_MODES[(i + 1) % WAVEFORM_MODES.length];
}

export function waveformCaption(mode) {
  return `Waveform · ${WAVEFORM_LABELS[mode] || WAVEFORM_LABELS.parade}`;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function phosphor(count, gain) {
  return (1 - Math.exp(-count * gain)) ** 0.62;
}

function samplePlate(plate, lut, sampleLut, stepX, stepY, visit) {
  const data = plate.data;
  for (let y = 0; y < plate.height; y += stepY) {
    for (let x = 0; x < plate.width; x += stepX) {
      const i = (y * plate.width + x) * 4;
      let r = data[i] / 255;
      let g = data[i + 1] / 255;
      let b = data[i + 2] / 255;
      if (lut) [r, g, b] = sampleLut(lut, r, g, b);
      visit(x, y, r, g, b);
    }
  }
}

function plotWaveform(canvas) {
  const padL = 22;
  const padR = 4;
  const padT = 4;
  const padB = 4;
  return {
    padL,
    padR,
    padT,
    padB,
    plotW: canvas.width - padL - padR,
    plotH: canvas.height - padT - padB,
  };
}

function waveY(value, plot) {
  return plot.padT + Math.round((1 - clamp(value, 0, 1)) * (plot.plotH - 1));
}

function paradeColumn(x, plateW, plot) {
  const gap = 4;
  const colW = Math.floor((plot.plotW - gap * 2) / 3);
  const u = plateW <= 1 ? 0 : x / (plateW - 1);
  const col = Math.min(colW - 1, Math.floor(u * colW));
  return { gap, colW, col };
}

export function waveformPoint(mode, x, plateW, r, g, b, canvas) {
  const plot = plotWaveform(canvas);
  if (mode === "hist") {
    const yv = luma709(r, g, b);
    return { x: plot.padL + Math.round(yv * (plot.plotW - 1)), y: plot.padT + plot.plotH / 2 };
  }
  const u = plateW <= 1 ? 0 : x / (plateW - 1);
  if (mode === "parade") {
    const { gap, colW, col } = paradeColumn(x, plateW, plot);
    return {
      x: plot.padL + col,
      y: waveY(luma709(r, g, b), plot),
      parade: [0, 1, 2].map((c) => ({
        x: plot.padL + c * (colW + gap) + col,
        y: waveY([r, g, b][c], plot),
      })),
    };
  }
  return {
    x: plot.padL + Math.round(u * (plot.plotW - 1)),
    y: waveY(mode === "luma" ? luma709(r, g, b) : g, plot),
  };
}

export function vectorscopeLayout(canvas) {
  const pad = 7;
  const halfW = (canvas.width - pad * 2) / 2;
  const halfH = (canvas.height - pad * 2) / 2;
  return {
    cx: canvas.width / 2,
    cy: canvas.height / 2,
    halfW,
    halfH,
    scaleX: halfW / VECTOR_EXTENT,
    scaleY: halfH / VECTOR_EXTENT,
  };
}

export function vectorscopePoint(r, g, b, canvas) {
  const { cb, cr } = rgbToCbCr(r, g, b);
  const layout = vectorscopeLayout(canvas);
  return {
    x: layout.cx + cb * layout.scaleX,
    y: layout.cy - cr * layout.scaleY,
    cb,
    cr,
  };
}

function drawWaveGraticule(ctx, canvas, mode) {
  const plot = plotWaveform(canvas);
  ctx.fillStyle = WELL;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = "500 8px 'JetBrains Mono', ui-monospace, monospace";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const ire of [0, 25, 50, 75, 100]) {
    const y = waveY(ire / 100, plot) + 0.5;
    ctx.strokeStyle = ire === 0 || ire === 100 || ire === 50 ? GRID_MAJOR : GRID;
    ctx.beginPath();
    ctx.moveTo(plot.padL, y);
    ctx.lineTo(plot.padL + plot.plotW, y);
    ctx.stroke();
    ctx.fillStyle = LABEL;
    ctx.fillText(String(ire), plot.padL - 3, y);
  }
  if (mode === "parade") {
    const gap = 4;
    const colW = Math.floor((plot.plotW - gap * 2) / 3);
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = "600 8px 'JetBrains Mono', ui-monospace, monospace";
    for (let c = 0; c < 3; c++) {
      const x0 = plot.padL + c * (colW + gap);
      ctx.fillStyle = `rgb(${CHANNELS[c].rgb.join(",")})`;
      ctx.fillText(CHANNELS[c].name, x0 + 3, plot.padT + 2);
      if (c > 0) {
        ctx.fillStyle = "rgba(255,255,255,0.06)";
        ctx.fillRect(x0 - gap, plot.padT, gap, plot.plotH);
      }
    }
  }
}

function paintDensity(ctx, density, tint, gain, x0, y0, plotH, plotW) {
  const image = ctx.createImageData(plotW, plotH);
  const px = image.data;
  for (let row = 0; row < plotH; row++) {
    for (let col = 0; col < plotW; col++) {
      const hits = density[row * plotW + col];
      if (!hits) continue;
      const v = phosphor(hits, gain);
      const i = (row * plotW + col) * 4;
      px[i] = Math.min(255, tint[0] * v);
      px[i + 1] = Math.min(255, tint[1] * v);
      px[i + 2] = Math.min(255, tint[2] * v);
      px[i + 3] = 255;
    }
  }
  const layer = document.createElement("canvas");
  layer.width = plotW;
  layer.height = plotH;
  layer.getContext("2d").putImageData(image, 0, 0);
  ctx.globalCompositeOperation = "lighter";
  ctx.drawImage(layer, x0, y0);
  ctx.globalCompositeOperation = "source-over";
}

function drawHistogram(ctx, canvas, plate, lut, sampleLut) {
  const plot = plotWaveform(canvas);
  const bins = plot.plotW;
  const hist = [new Float32Array(bins), new Float32Array(bins), new Float32Array(bins)];
  let peak = 1;
  samplePlate(plate, lut, sampleLut, 2, 2, (_x, _y, r, g, b) => {
    const vals = [r, g, b];
    for (let c = 0; c < 3; c++) {
      const bin = Math.min(bins - 1, Math.floor(clamp(vals[c], 0, 1) * (bins - 1)));
      hist[c][bin] += 1;
      if (hist[c][bin] > peak) peak = hist[c][bin];
    }
  });
  ctx.globalCompositeOperation = "lighter";
  for (let c = 0; c < 3; c++) {
    ctx.fillStyle = `rgba(${CHANNELS[c].rgb.join(",")}, 0.55)`;
    for (let i = 0; i < bins; i++) {
      const h = Math.round((hist[c][i] / peak) * (plot.plotH - 1));
      if (!h) continue;
      ctx.fillRect(plot.padL + i, plot.padT + plot.plotH - h, 1, h);
    }
  }
  ctx.globalCompositeOperation = "source-over";
}

export function drawWaveform(canvas, plate, lut, sampleLut, mode = "parade", link = null) {
  const ctx = canvas.getContext("2d");
  const plot = plotWaveform(canvas);
  drawWaveGraticule(ctx, canvas, mode);
  if (!plate) return;

  if (mode === "hist") {
    drawHistogram(ctx, canvas, plate, lut, sampleLut);
  } else if (mode === "parade") {
    const gap = 4;
    const colW = Math.floor((plot.plotW - gap * 2) / 3);
    const density = [0, 1, 2].map(() => new Float32Array(colW * plot.plotH));
    let samples = 0;
    samplePlate(plate, lut, sampleLut, 2, 1, (x, _y, r, g, b) => {
      const { col } = paradeColumn(x, plate.width, plot);
      const vals = [r, g, b];
      for (let c = 0; c < 3; c++) {
        const row = Math.round((1 - clamp(vals[c], 0, 1)) * (plot.plotH - 1));
        density[c][row * colW + col] += 1;
      }
      samples += 1;
    });
    const gain = 7 / Math.max(1, samples / colW / plot.plotH * 10);
    for (let c = 0; c < 3; c++) {
      paintDensity(ctx, density[c], CHANNELS[c].rgb, gain, plot.padL + c * (colW + gap), plot.padT, plot.plotH, colW);
    }
  } else {
    const buffers = mode === "luma" ? 1 : 3;
    const density = Array.from({ length: buffers }, () => new Float32Array(plot.plotW * plot.plotH));
    let samples = 0;
    samplePlate(plate, lut, sampleLut, 2, 1, (x, _y, r, g, b) => {
      const col = Math.min(plot.plotW - 1, Math.round((x / Math.max(1, plate.width - 1)) * (plot.plotW - 1)));
      const vals = mode === "luma" ? [luma709(r, g, b)] : [r, g, b];
      for (let c = 0; c < vals.length; c++) {
        const row = Math.round((1 - clamp(vals[c], 0, 1)) * (plot.plotH - 1));
        density[c][row * plot.plotW + col] += 1;
      }
      samples += 1;
    });
    const gain = 7 / Math.max(1, samples / plot.plotW / plot.plotH * 10);
    if (mode === "luma") paintDensity(ctx, density[0], AMBER, gain, plot.padL, plot.padT, plot.plotH, plot.plotW);
    else {
      for (let c = 0; c < 3; c++) {
        paintDensity(ctx, density[c], CHANNELS[c].rgb, gain, plot.padL, plot.padT, plot.plotH, plot.plotW);
      }
    }
  }

  if (link?.picture) {
    const pt = waveformPoint(mode, link.picture.x, plate.width, link.picture.r, link.picture.g, link.picture.b, canvas);
    ctx.strokeStyle = "rgba(255, 244, 230, 0.95)";
    ctx.lineWidth = 1;
    const marks = pt.parade || [pt];
    for (const mark of marks) {
      ctx.beginPath();
      ctx.moveTo(mark.x + 0.5, mark.y - 4);
      ctx.lineTo(mark.x + 0.5, mark.y + 4);
      ctx.moveTo(mark.x - 4, mark.y + 0.5);
      ctx.lineTo(mark.x + 4, mark.y + 0.5);
      ctx.stroke();
    }
  }
  if (link?.wave) {
    ctx.strokeStyle = "rgba(255, 244, 230, 0.7)";
    ctx.beginPath();
    ctx.moveTo(link.wave.x + 0.5, plot.padT);
    ctx.lineTo(link.wave.x + 0.5, plot.padT + plot.plotH);
    ctx.stroke();
  }
}

function drawVectorGraticule(ctx, canvas) {
  const layout = vectorscopeLayout(canvas);
  const { cx, cy, halfW, halfH, scaleX, scaleY } = layout;
  ctx.strokeStyle = GRID;
  ctx.lineWidth = 1;
  for (const pct of [0.25, 0.5, 0.75, 1]) {
    ctx.beginPath();
    ctx.ellipse(cx, cy, halfW * pct, halfH * pct, 0, 0, Math.PI * 2);
    ctx.strokeStyle = pct === 1 ? GRID_MAJOR : GRID;
    ctx.stroke();
  }
  ctx.strokeStyle = GRID;
  ctx.beginPath();
  ctx.moveTo(cx - halfW, cy + 0.5);
  ctx.lineTo(cx + halfW, cy + 0.5);
  ctx.moveTo(cx + 0.5, cy - halfH);
  ctx.lineTo(cx + 0.5, cy + halfH);
  ctx.stroke();

  const skin = (SKIN_LINE_DEGREES * Math.PI) / 180;
  const skinCb = Math.cos(skin);
  const skinCr = Math.sin(skin);
  ctx.strokeStyle = "rgba(240, 168, 168, 0.9)";
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + skinCb * scaleX * VECTOR_EXTENT, cy - skinCr * scaleY * VECTOR_EXTENT);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "rgba(240, 168, 168, 0.95)";
  ctx.font = "600 7px 'JetBrains Mono', ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("I", cx + skinCb * scaleX * 0.42, cy - skinCr * scaleY * 0.42);

  const t75 = vectorTargets(0.75);
  const t100 = vectorTargets(1);
  ctx.font = "600 7px 'JetBrains Mono', ui-monospace, monospace";
  for (let i = 0; i < t75.length; i++) {
    const tint = t75[i].rgb.map((v) => Math.round(90 + v * 150));
    const x75 = cx + t75[i].cb * scaleX;
    const y75 = cy - t75[i].cr * scaleY;
    ctx.strokeStyle = `rgb(${tint.join(",")})`;
    ctx.strokeRect(Math.round(x75) - 3.5, Math.round(y75) - 3.5, 7, 7);
    const x100 = cx + t100[i].cb * scaleX;
    const y100 = cy - t100[i].cr * scaleY;
    ctx.globalAlpha = 0.7;
    ctx.strokeRect(Math.round(x100) - 2, Math.round(y100) - 2, 4, 4);
    ctx.globalAlpha = 1;
    const a = Math.atan2(t75[i].cr * scaleY, t75[i].cb * scaleX);
    ctx.fillStyle = `rgb(${tint.join(",")})`;
    ctx.fillText(t75[i].name, x75 - Math.cos(a) * 9, y75 + Math.sin(a) * 8);
  }
}

export function drawVectorscope(canvas, plate, lut, sampleLut, link = null) {
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = WELL;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawVectorGraticule(ctx, canvas);
  if (!plate) return;

  const density = new Float32Array(canvas.width * canvas.height);
  let samples = 0;
  samplePlate(plate, lut, sampleLut, 2, 1, (_x, _y, r, g, b) => {
    const pt = vectorscopePoint(r, g, b, canvas);
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
    density[y * canvas.width + x] += 1;
    samples += 1;
  });
  const gain = 8 / Math.max(1, samples / (canvas.width * canvas.height) * 18);
  paintDensity(ctx, density, AMBER, gain, 0, 0, canvas.height, canvas.width);
  drawVectorGraticule(ctx, canvas);

  if (link?.picture) {
    const pt = vectorscopePoint(link.picture.r, link.picture.g, link.picture.b, canvas);
    ctx.strokeStyle = "rgba(255, 244, 230, 0.95)";
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
    ctx.stroke();
  }
  if (link?.vector) {
    ctx.strokeStyle = "rgba(255, 244, 230, 0.85)";
    ctx.beginPath();
    ctx.arc(link.vector.x, link.vector.y, 5, 0, Math.PI * 2);
    ctx.stroke();
  }
}

export function matchesWaveHover(mode, x, plateW, r, g, b, canvas, hover, radius = 3) {
  const pt = waveformPoint(mode, x, plateW, r, g, b, canvas);
  if (mode === "hist") return Math.abs(pt.x - hover.x) <= radius;
  if (mode === "parade") {
    return pt.parade.some((mark) => Math.abs(mark.x - hover.x) <= radius && Math.abs(mark.y - hover.y) <= radius + 1);
  }
  return Math.abs(pt.x - hover.x) <= radius && Math.abs(pt.y - hover.y) <= radius + 1;
}

export function matchesVectorHover(r, g, b, canvas, hover, radius = 4) {
  const pt = vectorscopePoint(r, g, b, canvas);
  const dx = pt.x - hover.x;
  const dy = pt.y - hover.y;
  return dx * dx + dy * dy <= radius * radius;
}

export function sampleGradedPixel(plate, lut, sampleLut, u, v) {
  const x = clamp(Math.floor(u * plate.width), 0, plate.width - 1);
  const y = clamp(Math.floor(v * plate.height), 0, plate.height - 1);
  const i = (y * plate.width + x) * 4;
  let r = plate.data[i] / 255;
  let g = plate.data[i + 1] / 255;
  let b = plate.data[i + 2] / 255;
  if (lut) [r, g, b] = sampleLut(lut, r, g, b);
  return { x, y, r, g, b };
}

export function collectLinkedPixels(plate, lut, sampleLut, canvasWave, canvasVec, mode, link) {
  const hits = [];
  if (!link?.wave && !link?.vector) return hits;
  samplePlate(plate, lut, sampleLut, 3, 2, (x, y, r, g, b) => {
    const waveHit = link.wave && matchesWaveHover(mode, x, plate.width, r, g, b, canvasWave, link.wave);
    const vecHit = link.vector && matchesVectorHover(r, g, b, canvasVec, link.vector);
    if (waveHit || vecHit) hits.push({ x: x / plate.width, y: y / plate.height });
  });
  return hits;
}
