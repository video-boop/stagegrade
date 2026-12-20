import { readFile } from "node:fs/promises";
import { bakeCameraLut, parseCube } from "../preview/js/color.js";

function loadBinaryLut(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== "SGLT") throw new Error("bad magic");
  const size = view.getUint16(4, true);
  const domainMin = view.getFloat32(8, true);
  const domainMax = view.getFloat32(12, true);
  const data = new Float32Array(buf.buffer, buf.byteOffset + 16, (buf.byteLength - 16) / 4);
  return { size, data, domainMin, domainMax };
}

async function load(name) {
  return loadBinaryLut(await readFile(new URL(`../preview/assets/${name}.bin`, import.meta.url)));
}

const assets = {};
for (const name of [
  "slog3_legal_to_acescct", "slog3_full_to_acescct",
  "canonlog3_legal_to_acescct", "canonlog3_full_to_acescct",
  "display_legal", "display_full",
  "acescct_to_slog3", "acescct_to_canonlog3",
]) {
  assets[name] = await load(name);
}

const film = parseCube(await readFile(new URL("../preview/assets/film_slog3.cube", import.meta.url), "utf8"));
const refs = JSON.parse(await readFile(new URL("../preview/assets/reference_luts.json", import.meta.url), "utf8"));

function check(label, lut, samples) {
  const idx = [0, 3, 100, 1000, 10000, lut.data.length - 3];
  let max = 0;
  for (let i = 0; i < idx.length; i++) {
    max = Math.max(max, Math.abs(lut.data[idx[i]] - samples[i]));
  }
  console.log(`${label}: max sample error ${max.toFixed(5)}`);
  if (max > 0.02) throw new Error(`${label} drifted from the OpenColorIO bake`);
}

const slog = { lutKey: "slog3", boxRange: "legal" };
const identity = { slope: [1, 1, 1], offset: [0, 0, 0], power: [1, 1, 1], sat: 1 };
check("slog3 neutral", bakeCameraLut(assets, slog, { cdl: identity }, { exposure: 0, contrast: 1, saturation: 1, temp: 0, tint: 0 }), refs.samples.slog3_neutral);
check("slog3 trim", bakeCameraLut(assets, slog, { cdl: identity }, { exposure: 0.4, contrast: 1.1, saturation: 1, temp: 0.15, tint: 0 }), refs.samples.slog3_trim);
check("slog3 warm", bakeCameraLut(assets, slog, { cdl: { slope: [1.06, 1, 0.93], offset: [0, 0, 0], power: [1, 1, 1], sat: 1.08 } }, { exposure: 0, contrast: 1, saturation: 1, temp: 0, tint: 0 }), refs.samples.slog3_warm);

const canon = { lutKey: "canonlog3", boxRange: "legal" };
check("canon neutral", bakeCameraLut(assets, canon, { cdl: identity }, { exposure: 0, contrast: 1, saturation: 1, temp: 0, tint: 0 }), refs.samples.canonlog3_neutral);

const filmLut = bakeCameraLut(assets, slog, { cdl: identity, lut: film }, { exposure: 0.2, contrast: 1, saturation: 1, temp: 0, tint: 0 });
if (filmLut.data.length !== 33 ** 3 * 3) throw new Error("film bake size");
console.log("film bake ok", filmLut.data[1000].toFixed(4));
