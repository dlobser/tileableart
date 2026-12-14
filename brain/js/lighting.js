// Point lights with volumetric shadows.
//
// 1. Extinction volume (R16F, half the voxel resolution, LINEAR): per cell the mean over its 2x2x2 voxels of
//    absorb_region * K * w, w = 0 below the region's Window low, else mix(1, windowed intensity, "-> density").
// 2. Light map (RGBA16F, max dimension 64..160, LINEAR): channel i = irradiance of light i at the cell =
//    intensity_i * REF_MM^2 / (r^2 + radius_i^2) * exp(-integral of extinction along the straight segment to the light),
//    marched on the GPU (~1 light-map cell per step, <= MAX_STEPS, jittered start per cell).
// 3. Scatter: separable gaussian blur of the light map, blended with the raw map by the Scatter amount.
// All passes render the layers of 3D textures (framebufferTextureLayer). Units: lengths in mm, extinction per mm.

export const MAX_LIGHTS = 4;
export const REF_MM = 50;          // intensity 1 gives irradiance 1 at 50 mm from the light
// Extinction per mm for Absorption 1 at full density: 100 mm of such tissue leaves exp(-0.03 * 100) = e^-3 (~5%).
export const EXT_PER_MM = 0.03;
const MAX_LABELS = 32;             // labels >= 32 never absorb
const MAX_STEPS = 160;
const BLUR_R = 12;                 // scatter kernel: 2*BLUR_R+1 taps per axis, spaced sigma/4 apart (LINEAR filtering)

const HASH = /* glsl */`
uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float u01(inout uint h) { h = pcg(h); return float(h >> 8u) * (1.0 / 16777216.0); }
`;

const LAYER_VS = /* glsl */`#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const EXT_FS = /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp usampler3D;
precision highp sampler3D;
uniform usampler3D uLab;          // R8UI labels, NEAREST
uniform sampler3D uInt;           // R8 intensity
uniform ivec3 uDims;              // voxel dims
uniform int uLayer;
uniform vec4 uReg[${MAX_LABELS}]; // per label: (extinction per mm at full density, win lo, win hi, -> density)
uniform float uConst;             // test hook: >= 0 gives this constant extinction everywhere
out vec4 o;
void main() {
  if (uConst >= 0.0) { o = vec4(uConst); return; }
  ivec3 c = ivec3(ivec2(gl_FragCoord.xy), uLayer) * 2;
  float s = 0.0;
  for (int dz = 0; dz < 2; dz++) for (int dy = 0; dy < 2; dy++) for (int dx = 0; dx < 2; dx++) {
    ivec3 v = c + ivec3(dx, dy, dz);
    if (any(greaterThanEqual(v, uDims))) continue;
    uint l = texelFetch(uLab, v, 0).r;
    if (l == 0u || l >= ${MAX_LABELS}u) continue;
    vec4 R = uReg[int(l)];
    if (R.x <= 0.0) continue;
    float I = texelFetch(uInt, v, 0).r;
    float t = (I - R.y) / max(R.z - R.y, 1e-4);
    if (t < 0.0) continue;
    s += R.x * mix(1.0, min(t, 1.0), R.w);
  }
  o = vec4(s * 0.125);
}
`;

const LM_FS = /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
uniform sampler3D uExt;           // extinction per mm, cell c covers voxels [2c, 2c+2)
uniform vec3 uExtInv;             // 1 / (2 * extinction dims): voxel coords -> texture coords
uniform vec3 uDims;               // voxel dims
uniform vec3 uLmDims;
uniform int uLayer;
uniform float uSpacing;           // mm per voxel
uniform float uStep;              // march step in voxels (~ one light-map cell)
uniform vec4 uLPos[${MAX_LIGHTS}];  // light position in voxel coords, w = enabled
uniform vec4 uLPar[${MAX_LIGHTS}];  // (intensity, source radius mm, -, -)
out vec4 o;
${HASH}
void main() {
  vec3 p = vec3(gl_FragCoord.xy, float(uLayer) + 0.5) / uLmDims * uDims;   // cell centre, voxel coords
  uint hs = pcg(uint(gl_FragCoord.x) * 73856093u ^ uint(gl_FragCoord.y) * 19349663u ^ uint(uLayer) * 83492791u);
  vec4 res = vec4(0.0);
  for (int i = 0; i < ${MAX_LIGHTS}; i++) {
    if (uLPos[i].w < 0.5) continue;
    vec3 d = uLPos[i].xyz - p;
    float len = length(d);
    float r = len * uSpacing;
    float fall = uLPar[i].x * ${(REF_MM * REF_MM).toFixed(1)} / (r * r + uLPar[i].y * uLPar[i].y);
    // only the part of the segment inside the volume box can absorb
    vec3 dd = vec3(abs(d.x) < 1e-6 ? 1e-6 : d.x, abs(d.y) < 1e-6 ? 1e-6 : d.y, abs(d.z) < 1e-6 ? 1e-6 : d.z);
    vec3 ta = -p / dd, tb = (uDims - p) / dd;
    vec3 tn = min(ta, tb), tx = max(ta, tb);
    float t0 = max(max(max(tn.x, tn.y), tn.z), 0.0), t1 = min(min(min(tx.x, tx.y), tx.z), 1.0);
    float tau = 0.0;
    float u = u01(hs);
    if (t1 > t0 && len > 1e-4) {
      float n = clamp(ceil((t1 - t0) * len / uStep), 1.0, ${MAX_STEPS}.0);
      float dt = (t1 - t0) / n;
      for (int s = 0; s < ${MAX_STEPS}; s++) {
        if (float(s) >= n) break;
        tau += texture(uExt, (p + d * (t0 + (float(s) + u) * dt)) * uExtInv).r;
      }
      tau *= dt * len * uSpacing;
    }
    res[i] = fall * exp(-tau);
  }
  o = res;
}
`;

const BLUR_FS = /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
// Extinction-weighted blur: scattered light = blur(L * sigma) / blur(sigma), i.e. the local average of the
// irradiance inside nearby tissue (air does not scatter, so unabsorbed light outside the head cannot leak in).
// Pass 0 reads the raw map and the extinction volume; passes 1-2 carry (L*sigma, sigma) in two targets;
// pass 2 divides and blends with the raw map.
uniform sampler3D uSrc, uSrcW, uRaw, uExt;
uniform vec3 uDims, uExtInv;      // voxel dims; voxel coords -> extinction texture coords
uniform int uLayer;
uniform ivec3 uAxis, uSize;
uniform float uStride;            // tap spacing in cells
uniform float uW[${BLUR_R + 1}];
uniform float uMix;               // final pass: mix(raw, scattered, uMix)
uniform int uPass;
layout(location = 0) out vec4 o;
layout(location = 1) out vec4 ow;
void main() {
  ivec3 c = ivec3(ivec2(gl_FragCoord.xy), uLayer);
  vec4 s = vec4(0.0);
  float sw = 0.0;
  vec3 base = (vec3(c) + 0.5) / vec3(uSize), stp = vec3(uAxis) * uStride / vec3(uSize);
  for (int t = -${BLUR_R}; t <= ${BLUR_R}; t++) {
    vec3 q = base + stp * float(t);
    float w = uW[abs(t)];
    if (uPass == 0) {
      float sig = texture(uExt, q * uDims * uExtInv).r;
      s += texture(uSrc, q) * (sig * w);
      sw += sig * w;
    } else {
      s += texture(uSrc, q) * w;
      sw += texture(uSrcW, q).r * w;
    }
  }
  if (uPass == 2) {
    vec4 raw = texelFetch(uRaw, c, 0);
    // weight -> 1 where there is enough tissue nearby, 0 in empty air (keep the raw value there)
    o = sw > 1e-6 ? mix(raw, s / sw, uMix * clamp(sw / 1e-3, 0.0, 1.0)) : raw;
  } else {
    o = s;
  }
  ow = vec4(sw);
}
`;

// light markers drawn over the final image (viewport only, never in captures)
const GIZMO_VS = /* glsl */`#version 300 es
precision highp float;
uniform mat4 uView, uProj;
uniform vec4 uP[${MAX_LIGHTS}];   // world position, w = enabled
uniform vec3 uC[${MAX_LIGHTS}];
out vec3 vC;
void main() {
  vec4 p = uP[gl_VertexID];
  vC = uC[gl_VertexID];
  gl_PointSize = 18.0;
  if (p.w < 0.5) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }   // disabled: clipped
  gl_Position = uProj * uView * vec4(p.xyz, 1.0);
  // always visible through the volume (unless behind the camera)
  if (gl_Position.w > 0.0) gl_Position.z = 0.0;
}
`;
const GIZMO_FS = /* glsl */`#version 300 es
precision highp float;
in vec3 vC;
uniform float uA;   // overall opacity (the markers fade out when the page is idle)
out vec4 o;
void main() {
  float r = length(gl_PointCoord * 2.0 - 1.0);
  if (r > 1.0) discard;
  vec3 c = r > 0.72 ? vec3(0.0) : (r > 0.56 ? vec3(1.0) : vC);
  o = vec4(c, uA);
}
`;

export class Lighting {
  constructor(gl, program) {
    this.gl = gl;
    this.pExt = program(gl, LAYER_VS, EXT_FS);
    this.pLm = program(gl, LAYER_VS, LM_FS);
    this.pBlur = program(gl, LAYER_VS, BLUR_FS);
    this.pGizmo = program(gl, GIZMO_VS, GIZMO_FS);
    this.fbo = gl.createFramebuffer();
    this.vao = gl.createVertexArray();
    this.tex = {};
    this.vol = null;
    this.extKey = this.lmKey = null;
    this.ready = false;
    this.constExt = -1;           // test hook (see EXT_FS)
    this.stats = null;
  }

  // gaussian of sigma (cells) sampled with 2*BLUR_R+1 taps spaced sigma/4 apart (>= 1 cell)
  _blurKernel(sigmaCells) {
    const stride = Math.max(1, sigmaCells / 4), w = [];
    let ws = 0;
    for (let t = 0; t <= BLUR_R; t++) { w.push(Math.exp(-0.5 * (t * stride / sigmaCells) ** 2)); ws += t ? 2 * w[t] : w[t]; }
    return { stride, w: new Float32Array(w.map((x) => x / ws)) };
  }

  setVolume(vol) {
    const gl = this.gl;
    for (const k of ['lab', 'ext', 'raw', 'a', 'b', 'wa', 'wb']) if (this.tex[k]) gl.deleteTexture(this.tex[k]);
    this.tex = {};
    this.vol = vol;
    this.extKey = this.lmKey = null;
    this.ready = false;
    const [X, Y, Z] = vol.dims;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8UI, X, Y, Z, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, vol.labels);
    this.tex.lab = t;
    this.extDims = [Math.ceil(X / 2), Math.ceil(Y / 2), Math.ceil(Z / 2)];
    this.tex.ext = this._tex3(this.extDims, gl.R16F);
  }

  _tex3([w, h, d], fmt) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texStorage3D(gl.TEXTURE_3D, 1, fmt, w, h, d);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
    return t;
  }

  // light-map dims for a max dimension, proportional to the volume box
  lmDimsFor(res) {
    const d = this.vol.dims, m = Math.max(...d);
    return d.map((x) => Math.max(4, Math.round(res * x / m)));
  }

  // world position in mm (X right, Y up, Z toward the face, origin at the volume centre) -> voxel coords
  mmToVoxel(p) {
    const [X, Y, Z] = this.vol.dims, s = this.vol.spacing;
    return [p[0] / s + X / 2, -p[2] / s + Y / 2, p[1] / s + Z / 2];
  }

  static extKeyOf(g, regions, rs) {
    return JSON.stringify([g.absScale, g.shadowHidden, regions.map((r) => { const s = rs[r.name]; return [r.id, s.absorb, s.winLo, s.winHi, s.iDensity, s.visible]; })]);
  }

  // rebuild what depends on changed settings; returns ms spent (0 if nothing changed)
  update(g, regions, rs, sync = false) {
    if (!this.vol) return 0;
    const gl = this.gl, t0 = performance.now();
    const extKey = Lighting.extKeyOf(g, regions, rs) + '|' + this.constExt;
    const lights = g.lights.slice(0, MAX_LIGHTS);
    const lmKey = extKey + JSON.stringify([g.lmRes, g.scatter, g.scatterWidth, lights.map((l) => [l.on, l.intensity, l.x, l.y, l.z, l.radius])]);
    if (lmKey === this.lmKey) return 0;
    const prevVp = gl.getParameter(gl.VIEWPORT);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.depthMask(true);
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    let extMs = 0;
    if (extKey !== this.extKey) { this._buildExt(g, regions, rs); this.extKey = extKey; extMs = performance.now() - t0; }
    const dims = this.lmDimsFor(g.lmRes);
    if (!this.lmDims || dims.some((x, i) => x !== this.lmDims[i])) {
      for (const k of ['raw', 'a', 'b']) { if (this.tex[k]) gl.deleteTexture(this.tex[k]); this.tex[k] = this._tex3(dims, gl.RGBA16F); }
      for (const k of ['wa', 'wb']) { if (this.tex[k]) gl.deleteTexture(this.tex[k]); this.tex[k] = this._tex3(dims, gl.R16F); }
      this.lmDims = dims;
    }
    this._buildLm(lights);
    if (g.scatter > 0) this._blur(g.scatter, g.scatterWidth);
    this.lmTex = g.scatter > 0 ? this.tex.a : this.tex.raw;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.viewport(prevVp[0], prevVp[1], prevVp[2], prevVp[3]);
    if (sync) { const px = new Uint8Array(4); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
    this.lmKey = lmKey;
    this.ready = true;
    const ms = performance.now() - t0;
    this.stats = { ms, extMs, dims, synced: sync };
    return ms;
  }

  _layers(tex, [w, h, d], setLayer) {
    const gl = this.gl;
    gl.viewport(0, 0, w, h);
    for (let z = 0; z < d; z++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, z);
      setLayer(z);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  _buildExt(g, regions, rs) {
    const gl = this.gl, P = this.pExt, u = P.u, v = this.vol;
    gl.useProgram(P.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_3D, this.tex.lab); gl.uniform1i(u.uLab, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, this.renderer.tex.int); gl.uniform1i(u.uInt, 1);
    gl.uniform3i(u.uDims, v.dims[0], v.dims[1], v.dims[2]);
    gl.uniform1f(u.uConst, this.constExt);
    const reg = new Float32Array(MAX_LABELS * 4);
    for (const r of regions) {
      if (r.id <= 0 || r.id >= MAX_LABELS) continue;
      const s = rs[r.name];
      const on = s.visible || g.shadowHidden;
      reg.set([on ? (s.absorb || 0) * g.absScale * EXT_PER_MM : 0, s.winLo / 255, s.winHi / 255, s.iDensity], r.id * 4);
    }
    gl.uniform4fv(u.uReg, reg);
    this._layers(this.tex.ext, this.extDims, (z) => gl.uniform1i(u.uLayer, z));
  }

  _buildLm(lights) {
    const gl = this.gl, P = this.pLm, u = P.u, v = this.vol, dims = this.lmDims;
    gl.useProgram(P.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_3D, this.tex.ext); gl.uniform1i(u.uExt, 0);
    gl.uniform3f(u.uExtInv, 1 / (2 * this.extDims[0]), 1 / (2 * this.extDims[1]), 1 / (2 * this.extDims[2]));
    gl.uniform3f(u.uDims, ...v.dims);
    gl.uniform3f(u.uLmDims, ...dims);
    gl.uniform1f(u.uSpacing, v.spacing);
    gl.uniform1f(u.uStep, Math.max(...v.dims) / Math.max(...dims));
    const lp = new Float32Array(MAX_LIGHTS * 4), lpar = new Float32Array(MAX_LIGHTS * 4);
    lights.forEach((l, i) => {
      const p = this.mmToVoxel([l.x, l.y, l.z]);
      lp.set([p[0], p[1], p[2], l.on ? 1 : 0], i * 4);
      lpar.set([l.intensity, Math.max(0.01, l.radius), 0, 0], i * 4);
    });
    gl.uniform4fv(u.uLPos, lp);
    gl.uniform4fv(u.uLPar, lpar);
    this._layers(this.tex.raw, dims, (z) => gl.uniform1i(u.uLayer, z));
  }

  _blur(amount, widthMm) {
    const gl = this.gl, P = this.pBlur, u = P.u, dims = this.lmDims, v = this.vol, T = this.tex;
    const cellMm = Math.max(...v.dims) / Math.max(...dims) * v.spacing;
    const k = this._blurKernel(Math.max(0.5, (widthMm || 40) / cellMm));
    gl.useProgram(P.p);
    gl.uniform1fv(u.uW, k.w);
    gl.uniform1f(u.uStride, k.stride);
    gl.uniform3i(u.uSize, ...dims);
    gl.uniform3f(u.uDims, ...v.dims);
    gl.uniform3f(u.uExtInv, 1 / (2 * this.extDims[0]), 1 / (2 * this.extDims[1]), 1 / (2 * this.extDims[2]));
    gl.uniform1f(u.uMix, amount);
    const bind = (unit, tex, loc) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_3D, tex); gl.uniform1i(loc, unit); };
    bind(2, T.raw, u.uRaw);
    bind(3, T.ext, u.uExt);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    const pass = (n, src, srcW, dst, dstW, axis) => {
      bind(0, src, u.uSrc);
      bind(1, srcW, u.uSrcW);
      gl.uniform3i(u.uAxis, ...axis);
      gl.uniform1i(u.uPass, n);
      gl.viewport(0, 0, dims[0], dims[1]);
      for (let z = 0; z < dims[2]; z++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, dst, 0, z);
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, dstW, 0, z);
        gl.uniform1i(u.uLayer, z);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
    pass(0, T.raw, T.wb, T.a, T.wa, [1, 0, 0]);   // uSrcW unused in pass 0 (any R16F texture that is not a target)
    pass(1, T.a, T.wa, T.b, T.wb, [0, 1, 0]);
    pass(2, T.b, T.wb, T.a, T.wa, [0, 0, 1]);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, null, 0, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    for (let i = 0; i < 4; i++) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_3D, null); }
  }
  // test helper: one light-map layer as floats (RGBA per cell); which = 'raw' | 'final' | 'ext'
  readLayer(z, which = 'final') {
    const gl = this.gl;
    const tex = which === 'ext' ? this.tex.ext : which === 'raw' ? this.tex.raw : this.lmTex;
    const [w, h] = which === 'ext' ? this.extDims : this.lmDims;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, z);
    const px = new Float32Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { w, h, px };
  }

  // light markers over the displayed image (default framebuffer only, so never in captures);
  // alpha < 1 blends them over the image, 0 draws nothing
  drawGizmos(view, proj, g, w, h, alpha = 1) {
    if (!(alpha > 0)) return;
    const gl = this.gl, P = this.pGizmo, u = P.u, s = this.vol.spacing;
    const pts = new Float32Array(MAX_LIGHTS * 4), cols = new Float32Array(MAX_LIGHTS * 3);
    g.lights.slice(0, MAX_LIGHTS).forEach((l, i) => {
      pts.set([l.x / s, l.y / s, l.z / s, l.on ? 1 : 0], i * 4);
      const v = parseInt(l.color.slice(1), 16);
      cols.set([((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255], i * 3);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.DEPTH_TEST);
    if (alpha < 1) { gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); } else gl.disable(gl.BLEND);
    gl.useProgram(P.p);
    gl.uniform1f(u.uA, Math.min(1, alpha));
    gl.uniformMatrix4fv(u.uView, false, view);
    gl.uniformMatrix4fv(u.uProj, false, proj);
    gl.uniform4fv(u.uP, pts);
    gl.uniform3fv(u.uC, cols);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.POINTS, 0, MAX_LIGHTS);
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
  }
}

// default lights: one key light front-right-above; the others off
export function defaultLights() {
  return [
    { on: true, color: '#ffffff', intensity: 8, x: 140, y: 90, z: 160, radius: 10 },
    { on: false, color: '#ffb070', intensity: 6, x: -160, y: 20, z: -80, radius: 10 },
    { on: false, color: '#80a8ff', intensity: 2, x: 0, y: 0, z: 0, radius: 10 },
    { on: false, color: '#ffffff', intensity: 6, x: 0, y: -180, z: 60, radius: 10 },
  ];
}
