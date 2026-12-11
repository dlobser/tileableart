// WebGL2 particle renderer with progressive accumulation.
import { PARTICLE_VS, PARTICLE_FS, SURFACE_VS, SURFACE_FS, FULLSCREEN_VS, COPY_FS, DISPLAY_FS } from './shaders.js';
import { transformPoint } from './camera.js';
import { Lighting, MAX_LIGHTS } from './lighting.js';

const VOX_W = 4096;
const BOTH_DEPTH_BIAS = 2.0;   // voxels: particles of a "both" region within this shell show over its own surface

function halton(i, b) { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; }

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    const numbered = src.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n');
    throw new Error(`Shader compile error:\n${log}\n${numbered}`);
  }
  return s;
}

export function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Link error: ' + gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name);
  }
  return { p, u };
}

export function hexToRgb(hex) {
  const v = parseInt(hex.slice(1), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

export class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;
    this.canvas = canvas;
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('EXT_color_buffer_float is required (float render targets).');
    this.floatBlend = !!gl.getExtension('EXT_float_blend');
    this.accFormat = this.floatBlend ? gl.RGBA32F : gl.RGBA16F;
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const vp = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    this.maxRb = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
    this.maxCapture = Math.min(this.maxTex, this.maxRb, vp[0], vp[1]);

    this.part = program(gl, PARTICLE_VS, PARTICLE_FS);
    this.copy = program(gl, FULLSCREEN_VS, COPY_FS);
    this.disp = program(gl, FULLSCREEN_VS, DISPLAY_FS);
    this.surf = program(gl, SURFACE_VS, SURFACE_FS);
    this.vao = gl.createVertexArray();
    this.vol = null;
    this.tex = {};
    this.meshes = new Map();   // region id -> { vao, bufs, n (indices) }
    this.lighting = new Lighting(gl, program);
    this.lighting.renderer = this;
  }

  // ---- surface meshes -------------------------------------------------
  setMesh(id, m) {
    const gl = this.gl;
    this.deleteMesh(id);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = (target, data) => { const b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW); return b; };
    const bp = buf(gl.ARRAY_BUFFER, m.pos);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    const bn = buf(gl.ARRAY_BUFFER, m.nrm);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    const bi = buf(gl.ELEMENT_ARRAY_BUFFER, m.tris);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.meshes.set(id, { vao, bufs: [bp, bn, bi], n: m.tris.length });
  }

  deleteMesh(id) {
    const m = this.meshes.get(id);
    if (!m) return;
    this.gl.deleteVertexArray(m.vao);
    for (const b of m.bufs) this.gl.deleteBuffer(b);
    this.meshes.delete(id);
  }

  clearMeshes() { for (const id of [...this.meshes.keys()]) this.deleteMesh(id); }

  // ---- volume upload --------------------------------------------------
  setVolume(vol) {
    const gl = this.gl;
    for (const t of Object.values(this.tex)) gl.deleteTexture(t);
    this.tex = {};
    this.vol = vol;
    const [X, Y, Z] = vol.dims;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    const t3 = (w, h, d, ifmt, fmt, data, filter) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, t);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, filter);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
      gl.texImage3D(gl.TEXTURE_3D, 0, ifmt, w, h, d, 0, fmt, gl.UNSIGNED_BYTE, data);
      return t;
    };
    this.tex.int = t3(X, Y, Z, gl.R8, gl.RED, vol.intensity, gl.LINEAR);
    const [dx, dy, dz] = vol.dirDims;
    this.tex.nrm = t3(dx, dy, dz, gl.RGB8, gl.RGB, vol.normal, gl.NEAREST);
    this.tex.tan = t3(dx, dy, dz, gl.RGB8, gl.RGB, vol.tangent, gl.NEAREST);

    const rows = Math.max(1, Math.ceil(vol.voxCount / VOX_W));
    if (rows > this.maxTex) throw new Error('Too many voxels for voxel texture');
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, VOX_W, rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, vol.voxels);
    this.tex.vox = t;
    this.lighting.setVolume(vol);
  }

  // ---- render targets ------------------------------------------------
  createTargets(w, h) {
    const gl = this.gl;
    const mk = (ifmt) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, ifmt, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      return t;
    };
    const T = { w, h };
    T.passTex = mk(gl.RGBA16F);
    T.depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, T.depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    T.passFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.passFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, T.passTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, T.depth);
    this._check('pass');
    T.accTex = mk(this.accFormat);
    T.accFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.accFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, T.accTex, 0);
    this._check('accum');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return T;
  }

  createOutputTarget(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    this._check('output');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, w, h };
  }

  deleteTargets(T) {
    if (!T) return;
    const gl = this.gl;
    for (const k of ['passTex', 'accTex', 'tex']) if (T[k]) gl.deleteTexture(T[k]);
    for (const k of ['passFbo', 'accFbo', 'fbo']) if (T[k]) gl.deleteFramebuffer(T[k]);
    if (T.depth) gl.deleteRenderbuffer(T.depth);
  }

  _check(what) {
    const gl = this.gl;
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (st !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`Framebuffer ${what} incomplete: 0x${st.toString(16)}`);
  }

  // ---- one progressive pass -------------------------------------------
  // scene: { view, proj, fovDeg, radius, global, regions:[{rid,start,count,s}] }
  renderPass(T, k, scene) {
    const gl = this.gl, P = this.part, u = P.u, g = scene.global, vol = this.vol;
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.passFbo);
    gl.viewport(0, 0, T.w, T.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // per-pass sub-pixel jitter (Halton 2,3) of the projection: accumulated passes anti-alias
    // surface edges; particles get the same jitter so they stay registered
    const proj = new Float32Array(scene.proj);
    proj[8] -= (halton(k + 1, 2) - 0.5) * 2 / T.w;
    proj[9] -= (halton(k + 1, 3) - 0.5) * 2 / T.h;
    const c = transformPoint(scene.view, [0, 0, 0]);

    // opaque surfaces first (depth test + write, no blending)
    let surfTris = 0;
    const surfRegions = scene.regions.filter((r) => r.s.visible && r.s.display && r.s.display !== 'particles' && this.meshes.has(r.rid) && this.meshes.get(r.rid).n);
    if (surfRegions.length) {
      const S = this.surf, su = S.u;
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
      gl.useProgram(S.p);
      gl.uniformMatrix4fv(su.uView, false, scene.view);
      gl.uniformMatrix4fv(su.uProj, false, proj);
      gl.uniform2f(su.uDepthRef, -c[2], scene.radius);
      gl.uniform2f(su.uClip, g.clipNear, g.clipFar);
      gl.uniform1f(su.uExposure, g.exposure);
      this._lightUniforms(su, g, true);
      for (const r of surfRegions) {
        const m = this.meshes.get(r.rid);
        // surfaces use only their own settings (surface colour, offset); particle look settings never apply
        gl.uniform3fv(su.uCol, hexToRgb(r.s.surfColor || r.s.color));
        gl.uniform1f(su.uOffset, +r.s.offset || 0);
        gl.bindVertexArray(m.vao);
        gl.drawElements(gl.TRIANGLES, m.n, gl.UNSIGNED_INT, 0);
        surfTris += m.n / 3;
      }
      gl.bindVertexArray(null);
    }
    this.lastSurfTris = surfTris;

    const mode = g.blend === 'screen' ? 1 : g.blend === 'over' ? 2 : 0;
    if (mode === 2) {
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
    } else {
      // particles are occluded by surfaces (test only, no write) but not by each other
      if (surfRegions.length) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); } else gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      if (mode === 0) gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      else gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    gl.useProgram(P.p);
    gl.bindVertexArray(this.vao);
    const bind = (unit, target, tex, loc) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, tex); gl.uniform1i(loc, unit); };
    bind(0, gl.TEXTURE_2D, this.tex.vox, u.uVox);
    bind(1, gl.TEXTURE_3D, this.tex.int, u.uInt);
    bind(2, gl.TEXTURE_3D, this.tex.nrm, u.uNrm);
    bind(3, gl.TEXTURE_3D, this.tex.tan, u.uTan);

    gl.uniformMatrix4fv(u.uView, false, scene.view);
    gl.uniformMatrix4fv(u.uProj, false, proj);
    gl.uniform3f(u.uDims, vol.dims[0], vol.dims[1], vol.dims[2]);
    gl.uniform3f(u.uDirDims, vol.dirDims[0], vol.dirDims[1], vol.dirDims[2]);
    gl.uniform2f(u.uViewportPx, T.w, T.h);
    gl.uniform1f(u.uTanHalfFov, Math.tan(scene.fovDeg * Math.PI / 360));
    gl.uniform2f(u.uDepthRef, -c[2], scene.radius);
    gl.uniform2f(u.uClip, g.clipNear, g.clipFar);
    gl.uniform3f(u.uDof, g.dofFocus, g.dofRange, g.dofBlur);
    gl.uniform1f(u.uGSize, g.sizeMul);
    gl.uniform1ui(u.uSeed, (g.seed + k) >>> 0);
    gl.uniform1i(u.uMode, mode);
    gl.uniform1i(u.uShowFocus, g.showFocus && !scene.isCapture ? 1 : 0);
    this._lightUniforms(u, g, false);

    let drawn = 0;
    for (const r of scene.regions) {
      const s = r.s;
      const n = Math.max(0, Math.round(s.count * g.countMul));
      if (!s.visible || n === 0 || r.count === 0 || s.display === 'surface') continue;
      gl.uniform1f(u.uDepthBias, s.display === 'both' && this.meshes.has(r.rid) ? BOTH_DEPTH_BIAS : 0);
      gl.uniform1i(u.uRegion, r.rid);
      gl.uniform1i(u.uStart, r.start);
      gl.uniform1i(u.uCount, r.count);
      gl.uniform3fv(u.uColA, hexToRgb(s.color));
      gl.uniform3fv(u.uColB, hexToRgb(s.color2));
      gl.uniform1f(u.uColorMix, s.colorMix);
      gl.uniform1f(u.uColorVar, s.colorVar);
      // opacity is normalised by particle density (particles per voxel) so the particle
      // count only trades noise for speed instead of changing brightness
      gl.uniform1f(u.uOpacity, s.opacity * r.count / n);
      gl.uniform2f(u.uWin, s.winLo / 255, s.winHi / 255);
      gl.uniform1f(u.uIDens, s.iDensity);
      gl.uniform1f(u.uISize, s.iSize);
      gl.uniform1f(u.uIOpac, s.iOpacity);
      gl.uniform1f(u.uSizeMin, Math.min(s.sizeMin, s.sizeMax));
      gl.uniform1f(u.uSizeMax, Math.max(s.sizeMin, s.sizeMax));
      gl.uniform1f(u.uStretch, s.stretch);
      gl.uniform1f(u.uAngleJit, s.angleJitter);
      gl.uniform1f(u.uPosJit, s.posJitter);
      gl.uniform1i(u.uOrient, s.orient === 'tangent' ? 1 : s.orient === 'normal' ? 2 : 0);
      gl.uniform1f(u.uSoft, s.softness);
      gl.uniform1f(u.uBrush, s.brush);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      drawn += n;
    }

    // fold pass into running average: acc = pass/(k+1) + acc*(1-1/(k+1))
    gl.disable(gl.DEPTH_TEST); gl.depthMask(true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.accFbo);
    gl.viewport(0, 0, T.w, T.h);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendColor(0, 0, 0, 1 / (k + 1));
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    gl.useProgram(this.copy.p);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, T.passTex);
    gl.uniform1i(this.copy.u.uTex, 4);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.disable(gl.BLEND);
    return drawn;
  }

  // point-light uniforms; the light map always sits on unit 6 (a sampler3D must not share a unit with
  // the particle program's other sampler types, even when lighting is off)
  _lightUniforms(u, g, surface) {
    const gl = this.gl, Lt = this.lighting;
    const on = !!(g.lightOn && Lt.ready && Lt.lmTex);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_3D, on ? Lt.lmTex : null);
    gl.uniform1i(u.uLm, 6);
    gl.uniform1i(u.uLightOn, on ? 1 : 0);
    if (!on) return;
    gl.uniform1f(u.uAmbient, g.ambient);
    const cols = new Float32Array(MAX_LIGHTS * 3), lw = new Float32Array(MAX_LIGHTS * 4), sp = this.vol.spacing;
    g.lights.slice(0, MAX_LIGHTS).forEach((l, i) => {
      if (l.on) cols.set(hexToRgb(l.color), i * 3);
      lw.set([l.x / sp, l.y / sp, l.z / sp, l.on ? 1 : 0], i * 4);
    });
    gl.uniform3fv(u.uLCol, cols);
    if (surface) {
      gl.uniform1f(u.uHeadlight, g.headlight);
      gl.uniform4fv(u.uLW, lw);
      gl.uniform3f(u.uDims, ...this.vol.dims);
    }
  }

  // composite accumulation to the screen (out=null) or an RGBA8 target
  display(T, out, opts) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.fbo : null);
    gl.viewport(0, 0, T.w, T.h);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.disp.p);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, T.accTex);
    gl.uniform1i(this.disp.u.uAcc, 5);
    gl.uniform1f(this.disp.u.uExposure, opts.exposure);
    gl.uniform3fv(this.disp.u.uBg, hexToRgb(opts.background));
    gl.uniform1i(this.disp.u.uTransparent, opts.transparent ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  readPixels(out) {
    const gl = this.gl;
    const px = new Uint8Array(out.w * out.h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.readPixels(0, 0, out.w, out.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return px;
  }
}
