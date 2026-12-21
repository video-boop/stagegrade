/* Camera plates for the StageGrade preview.
 *
 * Live stage plates are Bethel Church production stills, cover-framed to 16:9
 * and encoded as camera log on the LUT box axis. Colour bars and the chip chart
 * stay synthetic so the scopes still have a known reference.
 */

import { LEGAL_OFFSET, LEGAL_SCALE, sampleLut } from "./color.js";

export const STILL_FILES = {
  cam1: "./assets/bethel/bethel-cam1-wide.jpg",
  cam2: "./assets/bethel/bethel-cam2-lead.jpg",
  cam3: "./assets/bethel/bethel-cam3-band.jpg",
  cam4: "./assets/bethel/bethel-cam4-vocals.jpg",
  cam5: "./assets/bethel/bethel-cam5-crowd.jpg",
  cam6: "./assets/bethel/bethel-cam6-stage.jpg",
};

const plateCache = new WeakMap();
let scratch = null;

function scratchCanvas(w, h) {
  if (!scratch) scratch = document.createElement("canvas");
  if (scratch.width !== w || scratch.height !== h) {
    scratch.width = w;
    scratch.height = h;
  }
  return scratch;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`failed to load ${url}`));
    image.src = url;
  });
}

export async function loadStills() {
  const stills = {};
  await Promise.all(Object.entries(STILL_FILES).map(async ([id, url]) => {
    try {
      stills[id] = await loadImage(url);
    } catch (err) {
      console.error(err);
      stills[id] = null;
    }
  }));
  return stills;
}

function acesPixel(rgb, assets, camera) {
  const log = sampleLut(assets[`acescct_to_${camera.lutKey}`], rgb[0], rgb[1], rgb[2]);
  if (camera.boxRange === "legal") {
    return [
      (log[0] - LEGAL_OFFSET) / LEGAL_SCALE,
      (log[1] - LEGAL_OFFSET) / LEGAL_SCALE,
      (log[2] - LEGAL_OFFSET) / LEGAL_SCALE,
    ];
  }
  return log;
}

function displayToLog(rgb, assets, camera) {
  const aces = sampleLut(assets.rec709_to_acescct, rgb[0], rgb[1], rgb[2]);
  return acesPixel(aces, assets, camera);
}

function put(img, x, y, rgb) {
  const i = (y * img.width + x) * 4;
  img.data[i] = Math.round(Math.min(1, Math.max(0, rgb[0])) * 255);
  img.data[i + 1] = Math.round(Math.min(1, Math.max(0, rgb[1])) * 255);
  img.data[i + 2] = Math.round(Math.min(1, Math.max(0, rgb[2])) * 255);
  img.data[i + 3] = 255;
}

function barsColor(u, v) {
  const bars = [
    [0.72, 0.72, 0.72],
    [0.72, 0.72, 0.10],
    [0.10, 0.72, 0.72],
    [0.10, 0.72, 0.10],
    [0.72, 0.10, 0.72],
    [0.72, 0.10, 0.10],
    [0.10, 0.10, 0.72],
  ];
  if (v < 0.67) return bars[Math.min(6, Math.floor(u * 7))];
  if (v < 0.78) return [0.08, 0.08, 0.08];
  return [u * 0.8 + 0.1, u * 0.8 + 0.1, u * 0.8 + 0.1];
}

function chipColor(u, v) {
  const chips = [
    [0.52, 0.40, 0.32],
    [0.44, 0.33, 0.27],
    [0.58, 0.46, 0.37],
    [0.41, 0.41, 0.41],
    [0.64, 0.56, 0.48],
    [0.26, 0.20, 0.16],
    [0.68, 0.22, 0.18],
    [0.20, 0.44, 0.28],
    [0.18, 0.28, 0.56],
    [0.72, 0.62, 0.20],
    [0.56, 0.24, 0.48],
    [0.20, 0.50, 0.56],
  ];
  const cx = Math.min(3, Math.floor(u * 4));
  const cy = Math.min(2, Math.floor(v * 3));
  const edge = (u * 4 - cx) < 0.05 || (v * 3 - cy) < 0.07;
  return edge ? [0.14, 0.14, 0.14] : chips[cy * 4 + cx];
}

function drawCover(ctx, image, w, h) {
  const srcRatio = image.width / image.height;
  const dstRatio = w / h;
  let sx = 0;
  let sy = 0;
  let sw = image.width;
  let sh = image.height;
  if (srcRatio > dstRatio) {
    sw = image.height * dstRatio;
    sx = (image.width - sw) / 2;
  } else if (srcRatio < dstRatio) {
    sh = image.width / dstRatio;
    sy = (image.height - sh) / 2;
  }
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, w, h);
}

function drawFallback(ctx, w, h, camera) {
  ctx.fillStyle = "#191b1d";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(255, 162, 109, 0.38)";
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 10, w - 20, h - 20);
  ctx.fillStyle = "#ffa26d";
  ctx.font = "600 13px 'JetBrains Mono', ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(`${camera.name.toUpperCase()}  ·  LOADING STILL`, w / 2, h / 2);
}

function paintChart(img, plate) {
  const w = img.width;
  const h = img.height;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const v = y / (h - 1);
      const aces = plate === "bars" ? barsColor(u, v) : chipColor(u, v);
      const i = (y * w + x) * 4;
      img.data[i] = Math.round(Math.min(1, Math.max(0, aces[0])) * 255);
      img.data[i + 1] = Math.round(Math.min(1, Math.max(0, aces[1])) * 255);
      img.data[i + 2] = Math.round(Math.min(1, Math.max(0, aces[2])) * 255);
      img.data[i + 3] = 255;
    }
  }
}

function encodeDisplayPlate(src, img, camera, assets) {
  const w = img.width;
  const h = img.height;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const rgb = [src.data[i] / 255, src.data[i + 1] / 255, src.data[i + 2] / 255];
      put(img, x, y, displayToLog(rgb, assets, camera));
    }
  }
}

function encodeChartPlate(src, img, camera, assets) {
  const w = img.width;
  const h = img.height;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const aces = [src.data[i] / 255, src.data[i + 1] / 255, src.data[i + 2] / 255];
      put(img, x, y, acesPixel(aces, assets, camera));
    }
  }
}

function cacheKey(img, camera, plate, stills) {
  const still = plate === "stage" ? stills?.[camera.id] : null;
  const stillId = still ? still.src : "fallback";
  return `${plate}|${camera.id}|${camera.lutKey}|${camera.boxRange}|${img.width}x${img.height}|${stillId}`;
}

export function renderPlate(img, camera, assets, time, plate, stills = {}) {
  const key = cacheKey(img, camera, plate, stills);
  if (plateCache.get(img) === key) return;

  if (plate === "bars" || plate === "chips") {
    paintChart(img, plate);
    const chart = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
    encodeChartPlate(chart, img, camera, assets);
    plateCache.set(img, key);
    return;
  }

  const canvas = scratchCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const still = stills?.[camera.id];
  if (still) drawCover(ctx, still, img.width, img.height);
  else drawFallback(ctx, img.width, img.height, camera);
  encodeDisplayPlate(ctx.getImageData(0, 0, img.width, img.height), img, camera, assets);
  plateCache.set(img, key);
}
