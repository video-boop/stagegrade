/* Simulated camera plates, encoded as camera log on the LUT box axis. */

import { LEGAL_OFFSET, LEGAL_SCALE, sampleLut } from "./color.js";

function hash(n) {
  const x = Math.sin(n * 127.1) * 43758.5453;
  return x - Math.floor(x);
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function mix3(a, b, t) {
  return [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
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

function put(img, x, y, rgb) {
  const i = (y * img.width + x) * 4;
  img.data[i] = Math.round(Math.min(1, Math.max(0, rgb[0])) * 255);
  img.data[i + 1] = Math.round(Math.min(1, Math.max(0, rgb[1])) * 255);
  img.data[i + 2] = Math.round(Math.min(1, Math.max(0, rgb[2])) * 255);
  img.data[i + 3] = 255;
}

function inEllipse(x, y, cx, cy, rx, ry) {
  const dx = (x - cx) / rx;
  const dy = (y - cy) / ry;
  return dx * dx + dy * dy;
}

function person(x, y, p) {
  const bob = Math.sin(p.t * 1.6 + p.phase) * 0.006;
  const px = p.x;
  const py = p.y + bob;
  const head = inEllipse(x, y, px, py - p.s * 0.78, p.s * 0.22, p.s * 0.26);
  const hair = inEllipse(x, y, px, py - p.s * 0.90, p.s * 0.24, p.s * 0.18);
  const torso = inEllipse(x, y, px, py - p.s * 0.18, p.s * 0.28, p.s * 0.42);
  const armL = inEllipse(x, y, px - p.s * 0.30, py - p.s * 0.22, p.s * 0.10, p.s * 0.32);
  const armR = inEllipse(x, y, px + p.s * 0.30, py - p.s * 0.22, p.s * 0.10, p.s * 0.32);
  if (head < 1) {
    if (y < py - p.s * 0.92) return p.hair;
    const cheek = inEllipse(x, y, px + p.s * 0.08, py - p.s * 0.72, p.s * 0.08, p.s * 0.06);
    return cheek < 1 ? mix3(p.skin, [0.58, 0.36, 0.30], 0.35) : p.skin;
  }
  if (hair < 1) return p.hair;
  if (torso < 1 || armL < 1 || armR < 1) return p.shirt;
  return null;
}

function stageColor(u, v, t, shot) {
  const sway = Math.sin(t * 0.55 + shot * 0.8) * (shot === 2 ? 0.02 : 0.008);
  const zoom = shot === 1 ? 1.55 : shot === 2 ? 1.22 : 1;
  const x = 0.5 + (u - 0.5) / zoom + sway;
  const y = 0.52 + (v - 0.52) / zoom;
  const pulse = 0.5 + 0.5 * Math.sin(t * 1.3 + shot);

  let col = [0.14, 0.13, 0.15];
  if (y < 0.20) col = mix3([0.10, 0.09, 0.11], [0.20, 0.15, 0.12], Math.max(0, y) / 0.20);

  if (y > 0.14 && y < 0.56 && x > 0.10 && x < 0.90) {
    const wx = (x - 0.10) / 0.80;
    const wy = (y - 0.14) / 0.42;
    const wave = 0.5 + 0.5 * Math.sin(wx * 14 + t * 0.7);
    col = mix3([0.22, 0.18, 0.38], [0.70, 0.32, 0.18], wave * 0.55 + wy * 0.25);
    col = mix3(col, [0.78, 0.58, 0.28], pulse * 0.12);
    if (wy > 0.42 && wy < 0.58 && wx > 0.18 && wx < 0.82) {
      const lyric = Math.sin(wx * 40) > 0.1 ? 0.82 : 0.55;
      col = mix3(col, [lyric, lyric * 0.92, lyric * 0.78], 0.55);
    }
  }

  if (y >= 0.56) {
    const plank = 0.5 + 0.5 * Math.sin((x + y * 0.2) * 46);
    col = mix3([0.28, 0.20, 0.13], [0.40, 0.28, 0.16], plank);
    col = mix3(col, [0.18, 0.13, 0.10], Math.min(1, (y - 0.56) / 0.5));
    const reflect = Math.max(0, 1 - Math.abs(y - 0.62) * 8) * 0.12;
    col = mix3(col, [0.55, 0.30, 0.18], reflect);
  }

  const cone = Math.max(0, 1 - Math.hypot((x - 0.5) * 1.3, (y - 0.40) * 1.7));
  col = mix3(col, [0.62, 0.52, 0.38], cone * 0.22);

  const cast = shot === 1
    ? [{ x: 0.50, y: 0.58, s: 0.34, skin: [0.52, 0.40, 0.32], hair: [0.16, 0.11, 0.09], shirt: [0.22, 0.24, 0.32], phase: 0.2 }]
    : shot === 2
      ? [
          { x: 0.36, y: 0.60, s: 0.26, skin: [0.46, 0.35, 0.28], hair: [0.12, 0.09, 0.08], shirt: [0.46, 0.22, 0.18], phase: 1.1 },
          { x: 0.64, y: 0.58, s: 0.25, skin: [0.56, 0.44, 0.35], hair: [0.28, 0.18, 0.10], shirt: [0.18, 0.28, 0.36], phase: 2.0 },
        ]
      : [
          { x: 0.26, y: 0.60, s: 0.18, skin: [0.45, 0.34, 0.28], hair: [0.10, 0.08, 0.07], shirt: [0.16, 0.20, 0.30], phase: 0.4 },
          { x: 0.40, y: 0.58, s: 0.20, skin: [0.54, 0.42, 0.34], hair: [0.22, 0.14, 0.09], shirt: [0.40, 0.20, 0.16], phase: 1.3 },
          { x: 0.55, y: 0.57, s: 0.22, skin: [0.50, 0.39, 0.31], hair: [0.14, 0.10, 0.08], shirt: [0.20, 0.30, 0.24], phase: 0.8 },
          { x: 0.72, y: 0.60, s: 0.18, skin: [0.43, 0.33, 0.27], hair: [0.18, 0.12, 0.08], shirt: [0.32, 0.24, 0.18], phase: 1.9 },
        ];

  for (const p of cast) {
    const drawn = person(x, y, { ...p, t });
    if (drawn) col = drawn;
  }

  if (shot !== 1) {
    for (let i = 0; i < 18; i++) {
      const cx = 0.08 + (i % 9) * 0.10;
      const cy = 0.86 + Math.floor(i / 9) * 0.07;
      const head = inEllipse(x, y, cx, cy, 0.018, 0.024);
      if (head < 1) col = [0.12, 0.11, 0.12];
    }
  }

  for (let i = 0; i < 7; i++) {
    const lx = 0.14 + i * 0.12;
    const d = Math.hypot(x - lx, y - 0.10);
    if (d < 0.018) col = [0.86, 0.70, 0.38];
    else if (d < 0.05) col = mix3(col, [0.70, 0.52, 0.28], (0.05 - d) * 6);
  }

  const grain = (hash(u * 800 + v * 500 + t * 18) - 0.5) * 0.01;
  return [col[0] + grain, col[1] + grain, col[2] + grain];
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

export function renderPlate(img, camera, assets, time, plate) {
  const w = img.width;
  const h = img.height;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const v = y / (h - 1);
      let aces;
      if (plate === "bars") aces = barsColor(u, v);
      else if (plate === "chips") aces = chipColor(u, v);
      else aces = stageColor(u, v, time, camera.shot);
      put(img, x, y, acesPixel(aces, assets, camera));
    }
  }
}
