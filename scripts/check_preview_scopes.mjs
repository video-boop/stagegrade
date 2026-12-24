/* Scope math used by the virtual preview. Runs without a browser or hardware. */

import {
  SKIN_LINE_DEGREES,
  luma709,
  nextWaveformMode,
  rgbToCbCr,
  vectorTargets,
  vectorscopeLayout,
  vectorscopePoint,
  waveformCaption,
} from "../preview/js/scopes.js";

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

assert(Math.abs(luma709(1, 1, 1) - 1) < 1e-9, "white luma");
assert(Math.abs(luma709(0, 0, 0)) < 1e-9, "black luma");

const grey = rgbToCbCr(0.5, 0.5, 0.5);
assert(Math.abs(grey.cb) < 1e-9 && Math.abs(grey.cr) < 1e-9, "grey sits on the vectorscope origin");

const red = rgbToCbCr(1, 0, 0);
assert(red.cr > 0.49 && red.cb < 0, "100% red is +Cr, slightly -Cb");
const blue = rgbToCbCr(0, 0, 1);
assert(blue.cb > 0.49 && blue.cr < 0, "100% blue is +Cb, slightly -Cr");
const green = rgbToCbCr(0, 1, 0);
assert(green.cb < 0 && green.cr < 0, "100% green is -Cb and -Cr");

const t75 = vectorTargets(0.75);
assert(t75.map((t) => t.name).join(",") === "R,Yl,G,Cy,B,Mg", "six colour-bar targets");
for (const target of t75) {
  const mag = Math.hypot(target.cb, target.cr);
  assert(mag > 0.2 && mag < 0.45, `${target.name} 75% target sits inside the 100% ring`);
}

assert(SKIN_LINE_DEGREES === 123, "skin line is the 123 degree I-line");
const skin = (SKIN_LINE_DEGREES * Math.PI) / 180;
assert(Math.cos(skin) < 0 && Math.sin(skin) > 0, "I-line sits in the skin quadrant (+Cr, -Cb)");

const canvas = { width: 160, height: 120 };
const mid = vectorscopePoint(0.4, 0.4, 0.4, canvas);
const layout = vectorscopeLayout(canvas);
assert(Math.abs(mid.x - layout.cx) < 1e-6 && Math.abs(mid.y - layout.cy) < 1e-6, "neutral maps to centre");

assert(nextWaveformMode("parade") === "luma", "caption cycles parade to luma");
assert(nextWaveformMode("hist") === "parade", "caption wraps back to parade");
assert(waveformCaption("parade") === "Waveform · Parade", "caption stays in the existing label");

console.log("preview scopes math OK");
