/* WebGL2 viewer: apply a 33-point LUT with tetrahedral interpolation.
 *
 * A viewer holds the camera plate and two LUT slots. Each half of the picture (left
 * and right of the split) shows the raw plate or one of the LUTs, optionally through a
 * false colour ramp. That one model covers every monitor mode: graded, bypass,
 * original log, log / graded split, HDR / SDR split, and false colour.
 */

const VERT = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_plate;
uniform sampler3D u_lut0;
uniform sampler3D u_lut1;
uniform sampler2D u_ramp0;
uniform sampler2D u_ramp1;
uniform float u_size0;
uniform float u_size1;
uniform ivec2 u_lut;       // per side (left, right): -1 raw plate, 0 or 1 a LUT slot
uniform ivec2 u_ramp;      // per side: -1 none, 0 or 1 a false colour ramp
uniform ivec2 u_legal;     // per side: 1 when the LUT output sits in legal range
uniform vec3 u_lumaL;
uniform vec3 u_lumaR;
uniform bool u_split;
uniform float u_splitAt;
uniform float u_line;      // half width of the split line, in uv

const float LEGAL_SCALE = 876.0 / 1023.0;
const float LEGAL_OFFSET = 64.0 / 1023.0;

vec3 tetra(sampler3D lut, float n, vec3 c) {
  vec3 x = clamp(c, 0.0, 1.0) * (n - 1.0);
  vec3 i0 = min(floor(x), vec3(n - 2.0));
  vec3 f = x - i0;
  vec3 p000 = (i0 + 0.5) / n;
  vec3 p111 = (i0 + 1.5) / n;
  vec3 c000 = texture(lut, p000).rgb;
  vec3 c111 = texture(lut, p111).rgb;
  vec3 c100 = texture(lut, vec3(p111.x, p000.y, p000.z)).rgb;
  vec3 c010 = texture(lut, vec3(p000.x, p111.y, p000.z)).rgb;
  vec3 c001 = texture(lut, vec3(p000.x, p000.y, p111.z)).rgb;
  vec3 c110 = texture(lut, vec3(p111.x, p111.y, p000.z)).rgb;
  vec3 c101 = texture(lut, vec3(p111.x, p000.y, p111.z)).rgb;
  vec3 c011 = texture(lut, vec3(p000.x, p111.y, p111.z)).rgb;
  if (f.r > f.g) {
    if (f.g > f.b) return c000 + (c100 - c000) * f.r + (c110 - c100) * f.g + (c111 - c110) * f.b;
    if (f.r > f.b) return c000 + (c100 - c000) * f.r + (c101 - c100) * f.b + (c111 - c101) * f.g;
    return c000 + (c001 - c000) * f.b + (c101 - c001) * f.r + (c111 - c101) * f.g;
  }
  if (f.b > f.g) return c000 + (c001 - c000) * f.b + (c011 - c001) * f.g + (c111 - c011) * f.r;
  if (f.b > f.r) return c000 + (c010 - c000) * f.g + (c011 - c010) * f.b + (c111 - c011) * f.r;
  return c000 + (c010 - c000) * f.g + (c110 - c010) * f.r + (c111 - c110) * f.b;
}

vec3 side(vec3 src, int lut, int ramp, int legal, vec3 luma) {
  vec3 c = src;
  if (lut == 0) c = tetra(u_lut0, u_size0, src);
  else if (lut == 1) c = tetra(u_lut1, u_size1, src);
  if (ramp < 0) return c;
  if (legal == 1) c = (c - LEGAL_OFFSET) / LEGAL_SCALE;
  float y = clamp(dot(clamp(c, 0.0, 1.0), luma), 0.0, 1.0);
  return ramp == 0 ? texture(u_ramp0, vec2(y, 0.5)).rgb : texture(u_ramp1, vec2(y, 0.5)).rgb;
}

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec3 src = texture(u_plate, uv).rgb;
  bool left = u_split && uv.x < u_splitAt;
  vec3 c = left
    ? side(src, u_lut.x, u_ramp.x, u_legal.x, u_lumaL)
    : side(src, u_lut.y, u_ramp.y, u_legal.y, u_lumaR);
  if (u_split && u_line > 0.0 && abs(uv.x - u_splitAt) < u_line) c = vec3(1.0, 0.635, 0.427);
  outColor = vec4(c, 1.0);
}`;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(sh) || "shader compile failed");
  }
  return sh;
}

const RAW = { lut: -1, ramp: -1, legal: false };
const LUMA_709 = [0.2126, 0.7152, 0.0722];

export class LutViewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true });
    if (!this.gl) throw new Error("WebGL2 is required for the StageGrade preview");
    const gl = this.gl;
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) || "program link failed");
    }
    this.prog = prog;
    this.loc = {};
    for (const name of ["u_plate", "u_lut0", "u_lut1", "u_ramp0", "u_ramp1", "u_size0", "u_size1", "u_lut", "u_ramp",
      "u_legal", "u_lumaL", "u_lumaR", "u_split", "u_splitAt", "u_line"]) {
      this.loc[name] = gl.getUniformLocation(prog, name);
    }
    this.buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.plateTex = gl.createTexture();
    this.lutTex = [gl.createTexture(), gl.createTexture()];
    this.rampTex = [gl.createTexture(), gl.createTexture()];
    this.lutSizes = [2, 2];
    this.lutKeys = [null, null];
    this.rampKeys = [null, null];
    this.plateKey = null;
    // Every sampler needs a complete texture, used or not.
    const identity = { size: 2, data: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1]) };
    this.uploadLut(identity, 0);
    this.uploadLut(identity, 1);
    this.uploadRamp(new Uint8Array([0, 0, 0, 255]), 0);
    this.uploadRamp(new Uint8Array([0, 0, 0, 255]), 1);
  }

  /* key: pass any value that changes when the plate does, to skip redundant uploads. */
  uploadPlate(imageData, key = null) {
    if (key !== null && key === this.plateKey) return;
    this.plateKey = key;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.plateTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, imageData.width, imageData.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, imageData.data);
  }

  /* Upload a LUT into slot 0 or 1. The same LUT object is uploaded only once. */
  uploadLut(lut, slot = 0) {
    if (!lut || this.lutKeys[slot] === lut) return;
    this.lutKeys[slot] = lut;
    const gl = this.gl;
    const n = lut.size;
    const rgba = new Float32Array(n ** 3 * 4);
    for (let i = 0, j = 0; i < lut.data.length; i += 3, j += 4) {
      rgba[j] = lut.data[i];
      rgba[j + 1] = lut.data[i + 1];
      rgba[j + 2] = lut.data[i + 2];
      rgba[j + 3] = 1;
    }
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex[slot]);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA32F, n, n, n, 0, gl.RGBA, gl.FLOAT, rgba);
    this.lutSizes[slot] = n;
  }

  /* Upload an n x 1 RGBA false colour ramp into slot 0 or 1. */
  uploadRamp(rgba, slot = 0) {
    if (!rgba || this.rampKeys[slot] === rgba) return;
    this.rampKeys[slot] = rgba;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.rampTex[slot]);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, rgba.length / 4, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
  }

  /* draw({ bypass, split, splitAt }) is the original call: LUT slot 0, with the raw
   * plate left of the split. Pass left / right as { lut, ramp, legal, luma } to choose
   * what each half shows. */
  draw({ bypass = false, split = false, splitAt = 0.5, left = null, right = null, line = false } = {}) {
    const gl = this.gl;
    const canvas = this.canvas;
    if (canvas.width !== canvas.clientWidth || canvas.height !== canvas.clientHeight) {
      canvas.width = Math.max(1, canvas.clientWidth);
      canvas.height = Math.max(1, canvas.clientHeight);
    }
    const r = right || (bypass ? RAW : { lut: 0, ramp: -1, legal: false });
    const l = left || RAW;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(this.prog);
    const loc = gl.getAttribLocation(this.prog, "a_pos");
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.plateTex);
    gl.uniform1i(this.loc.u_plate, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex[0]);
    gl.uniform1i(this.loc.u_lut0, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex[1]);
    gl.uniform1i(this.loc.u_lut1, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.rampTex[0]);
    gl.uniform1i(this.loc.u_ramp0, 3);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.rampTex[1]);
    gl.uniform1i(this.loc.u_ramp1, 4);
    gl.uniform1f(this.loc.u_size0, this.lutSizes[0]);
    gl.uniform1f(this.loc.u_size1, this.lutSizes[1]);
    gl.uniform2i(this.loc.u_lut, l.lut ?? -1, r.lut ?? -1);
    gl.uniform2i(this.loc.u_ramp, l.ramp ?? -1, r.ramp ?? -1);
    gl.uniform2i(this.loc.u_legal, l.legal ? 1 : 0, r.legal ? 1 : 0);
    gl.uniform3fv(this.loc.u_lumaL, l.luma || LUMA_709);
    gl.uniform3fv(this.loc.u_lumaR, r.luma || LUMA_709);
    gl.uniform1i(this.loc.u_split, split ? 1 : 0);
    gl.uniform1f(this.loc.u_splitAt, splitAt);
    gl.uniform1f(this.loc.u_line, line ? 0.75 / Math.max(1, canvas.width) : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
