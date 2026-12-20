/* WebGL2 viewer: apply a 33-point LUT with tetrahedral interpolation. */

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
uniform sampler3D u_lut;
uniform float u_size;
uniform bool u_bypass;
uniform bool u_split;
uniform float u_splitAt;

vec3 tetra(vec3 c) {
  float n = u_size;
  vec3 x = clamp(c, 0.0, 1.0) * (n - 1.0);
  vec3 i0 = min(floor(x), vec3(n - 2.0));
  vec3 f = x - i0;
  vec3 p000 = (i0 + 0.5) / n;
  vec3 p111 = (i0 + 1.5) / n;
  vec3 c000 = texture(u_lut, p000).rgb;
  vec3 c111 = texture(u_lut, p111).rgb;
  vec3 c100 = texture(u_lut, vec3(p111.x, p000.y, p000.z)).rgb;
  vec3 c010 = texture(u_lut, vec3(p000.x, p111.y, p000.z)).rgb;
  vec3 c001 = texture(u_lut, vec3(p000.x, p000.y, p111.z)).rgb;
  vec3 c110 = texture(u_lut, vec3(p111.x, p111.y, p000.z)).rgb;
  vec3 c101 = texture(u_lut, vec3(p111.x, p000.y, p111.z)).rgb;
  vec3 c011 = texture(u_lut, vec3(p000.x, p111.y, p111.z)).rgb;
  if (f.r > f.g) {
    if (f.g > f.b) return c000 + (c100 - c000) * f.r + (c110 - c100) * f.g + (c111 - c110) * f.b;
    if (f.r > f.b) return c000 + (c100 - c000) * f.r + (c101 - c100) * f.b + (c111 - c101) * f.g;
    return c000 + (c001 - c000) * f.b + (c101 - c001) * f.r + (c111 - c101) * f.g;
  }
  if (f.b > f.g) return c000 + (c001 - c000) * f.b + (c011 - c001) * f.g + (c111 - c011) * f.r;
  if (f.b > f.r) return c000 + (c010 - c000) * f.g + (c011 - c010) * f.b + (c111 - c011) * f.r;
  return c000 + (c010 - c000) * f.g + (c110 - c010) * f.r + (c111 - c110) * f.b;
}

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec3 src = texture(u_plate, uv).rgb;
  vec3 graded = u_bypass ? src : tetra(src);
  if (u_split && uv.x < u_splitAt) graded = src;
  outColor = vec4(graded, 1.0);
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
    this.buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.plateTex = gl.createTexture();
    this.lutTex = gl.createTexture();
    this.lutSize = 33;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  uploadPlate(imageData) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.plateTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, imageData.width, imageData.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, imageData.data);
  }

  uploadLut(lut) {
    const gl = this.gl;
    const n = lut.size;
    const rgba = new Float32Array(n ** 3 * 4);
    for (let i = 0, j = 0; i < lut.data.length; i += 3, j += 4) {
      rgba[j] = lut.data[i];
      rgba[j + 1] = lut.data[i + 1];
      rgba[j + 2] = lut.data[i + 2];
      rgba[j + 3] = 1;
    }
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA32F, n, n, n, 0, gl.RGBA, gl.FLOAT, rgba);
    this.lutSize = n;
  }

  draw({ bypass = false, split = false, splitAt = 0.5 } = {}) {
    const gl = this.gl;
    const canvas = this.canvas;
    if (canvas.width !== canvas.clientWidth || canvas.height !== canvas.clientHeight) {
      canvas.width = Math.max(1, canvas.clientWidth);
      canvas.height = Math.max(1, canvas.clientHeight);
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(this.prog);
    const loc = gl.getAttribLocation(this.prog, "a_pos");
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.plateTex);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_plate"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_lut"), 1);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_size"), this.lutSize);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_bypass"), bypass ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_split"), split ? 1 : 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_splitAt"), splitAt);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
