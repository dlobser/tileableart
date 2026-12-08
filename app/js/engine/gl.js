/* Tileable Art: a small WebGL2 helper layer (programs, textures, render targets). */

export class ShaderError extends Error {
  constructor(message, log, source) {
    super(message);
    this.name = 'ShaderError';
    this.log = log;
    this.source = source;
  }
}

/** Lines of `src` around every line number mentioned in a GLSL info log. */
function excerpt(src, log) {
  const lines = src.split('\n');
  const wanted = new Set();
  for (const m of log.matchAll(/(?:ERROR|WARNING):\s*\d+:(\d+)/g)) {
    const n = +m[1];
    for (let i = n - 2; i <= n + 2; i++) if (i >= 1 && i <= lines.length) wanted.add(i);
  }
  return [...wanted].sort((a, b) => a - b).map(n => `${String(n).padStart(5)}| ${lines[n - 1]}`).join('\n');
}

function shader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  return sh;
}

const SAMPLER_TARGETS = {
  0x8B5E: 0x0DE1, // SAMPLER_2D
  0x8B62: 0x0DE1, // SAMPLER_2D_SHADOW
  0x8DCA: 0x0DE1, // INT_SAMPLER_2D
  0x8DD2: 0x0DE1, // UNSIGNED_INT_SAMPLER_2D
  0x8B5F: 0x806F, // SAMPLER_3D
  0x8DC1: 0x8C1A, // SAMPLER_2D_ARRAY
  0x8B60: 0x8513, // SAMPLER_CUBE
};

/**
 * A linked program with name-based uniform setting.
 *   prog.use().set({ uScale: 4, uColor: [1, 0, 0], uTex: someWebGLTexture });
 * Unknown / optimised-out uniform names are ignored. Each sampler uniform owns a fixed texture unit.
 */
export class Program {
  /**
   * `defer = true` starts compiling without waiting for the result: `await prog.whenReady()` then finishes
   * the job without freezing the page (where the browser compiles shaders on another thread). Using a
   * deferred program before it is ready simply waits for it.
   */
  constructor(gl, vsSrc, fsSrc, label = 'program', defer = false) {
    this.gl = gl;
    this.label = label;
    this.ready = false;
    this.error = null;
    this.uniforms = new Map();
    this.attribs = {};
    this._src = [vsSrc, fsSrc];
    this._shaders = [shader(gl, gl.VERTEX_SHADER, vsSrc), shader(gl, gl.FRAGMENT_SHADER, fsSrc)];
    const p = this.handle = gl.createProgram();
    gl.attachShader(p, this._shaders[0]);
    gl.attachShader(p, this._shaders[1]);
    gl.linkProgram(p);
    if (!defer) this._finish();
  }

  /** Resolves (to this program) once it is compiled and linked; rejects with a ShaderError if it is broken. */
  async whenReady() {
    if (this.ready) return this;
    const gl = this.gl;
    const ext = this.error ? null : gl.getExtension('KHR_parallel_shader_compile');
    if (ext) {
      while (!gl.isContextLost() && !gl.getProgramParameter(this.handle, ext.COMPLETION_STATUS_KHR)) {
        await new Promise(r => setTimeout(r, 6));
      }
    }
    this._finish();
    return this;
  }

  _finish() {
    if (this.ready) return;
    if (this.error) throw this.error;
    const gl = this.gl, p = this.handle, label = this.label;
    const [vs, fs] = this._shaders;
    const drop = () => { gl.deleteShader(vs); gl.deleteShader(fs); this._shaders = null; };
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
      let err = null;
      for (let i = 0; i < 2 && !err; i++) {
        if (gl.getShaderParameter(this._shaders[i], gl.COMPILE_STATUS)) continue;
        const log = gl.getShaderInfoLog(this._shaders[i]) || 'unknown error';
        const src = this._src[i];
        err = new ShaderError(`[${label}] ${i === 0 ? 'vertex' : 'fragment'} shader failed to compile:\n${log}\n${excerpt(src, log)}`, log, src);
      }
      if (!err) {
        const log = gl.getProgramInfoLog(p) || 'unknown error';
        err = new ShaderError(`[${label}] program failed to link:\n${log}`, log, this._src[1]);
      }
      drop();
      gl.deleteProgram(p);
      this.error = err;
      throw err;
    }
    drop();
    this._src = null;
    this.ready = true;
    let unit = 0;
    const nu = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
    for (let i = 0; i < nu; i++) {
      const info = gl.getActiveUniform(p, i);
      if (!info) continue;
      const name = info.name.replace(/\[0\]$/, '');
      const u = { loc: gl.getUniformLocation(p, info.name), type: info.type, size: info.size };
      if (SAMPLER_TARGETS[info.type]) { u.target = SAMPLER_TARGETS[info.type]; u.unit = unit; unit += info.size; }
      this.uniforms.set(name, u);
    }
    const na = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES) || 0;
    for (let i = 0; i < na; i++) {
      const info = gl.getActiveAttrib(p, i);
      if (info) this.attribs[info.name] = gl.getAttribLocation(p, info.name);
    }
  }

  use() {
    if (!this.ready) this._finish();
    this.gl.useProgram(this.handle);
    return this;
  }

  has(name) {
    if (!this.ready) this._finish();
    return this.uniforms.has(name);
  }

  /** Set many uniforms. The program must be in use. */
  set(values) {
    for (const k in values) this.set1(k, values[k]);
    return this;
  }

  set1(name, v) {
    const u = this.uniforms.get(name);
    if (!u || v === undefined || v === null) return;
    const gl = this.gl;
    if (u.target) {
      gl.activeTexture(gl.TEXTURE0 + u.unit);
      gl.bindTexture(u.target, v instanceof WebGLTexture ? v : (v.texture || v.tex || null));
      gl.uniform1i(u.loc, u.unit);
      return;
    }
    const arr = typeof v === 'object';
    switch (u.type) {
      case gl.FLOAT: arr ? gl.uniform1fv(u.loc, v) : gl.uniform1f(u.loc, +v); break;
      case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
      case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
      case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
      case gl.INT: case gl.BOOL: arr ? gl.uniform1iv(u.loc, v) : gl.uniform1i(u.loc, +v | 0); break;
      case gl.INT_VEC2: case gl.BOOL_VEC2: gl.uniform2iv(u.loc, v); break;
      case gl.INT_VEC3: case gl.BOOL_VEC3: gl.uniform3iv(u.loc, v); break;
      case gl.INT_VEC4: case gl.BOOL_VEC4: gl.uniform4iv(u.loc, v); break;
      case gl.UNSIGNED_INT: arr ? gl.uniform1uiv(u.loc, v) : gl.uniform1ui(u.loc, +v >>> 0); break;
      case gl.FLOAT_MAT2: gl.uniformMatrix2fv(u.loc, false, v); break;
      case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, false, v); break;
      case gl.FLOAT_MAT4: gl.uniformMatrix4fv(u.loc, false, v); break;
      default: break;
    }
  }

  dispose() { this.gl.deleteProgram(this.handle); }
}

/** Attribute-less fullscreen triangle. vPos runs 0..1 across the viewport. */
export const VS_FULLSCREEN = `#version 300 es
out vec2 vPos;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vPos = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Fullscreen triangle whose varying is the tile coordinate of the window being rendered. */
export const VS_TILE = `#version 300 es
uniform vec4 uView;
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = uView.xy + p * uView.zw;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Draw the fullscreen triangle with whatever program is in use. */
export function drawFullscreen(gl) {
  gl.bindVertexArray(null);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function mipLevels(w, h) { return Math.floor(Math.log2(Math.max(w, h))) + 1; }

/**
 * Create a 2D texture.
 * opts: { width, height, data?, source?, internalFormat=RGBA8, format=RGBA, type=UNSIGNED_BYTE,
 *         min=LINEAR, mag=LINEAR, wrap=REPEAT | wrapS/wrapT, mips=false, flipY=false, aniso=0 }
 * `data` is a typed array, `source` a canvas / image / ImageBitmap / ImageData.
 */
export function makeTexture(gl, opts) {
  const o = {
    internalFormat: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE,
    min: gl.LINEAR, mag: gl.LINEAR, wrap: gl.REPEAT, mips: false, flipY: false, aniso: 0, ...opts,
  };
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  const w = o.width, h = o.height;
  gl.texStorage2D(gl.TEXTURE_2D, o.mips ? mipLevels(w, h) : 1, o.internalFormat, w, h);
  if (o.data || o.source) {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, !!o.flipY);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (o.data) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, o.format, o.type, o.data);
    else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, o.format, o.type, o.source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    if (o.mips) gl.generateMipmap(gl.TEXTURE_2D);
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, o.min);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, o.mag);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, o.wrapS ?? o.wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, o.wrapT ?? o.wrap);
  if (o.aniso > 1) {
    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    if (ext) gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(o.aniso, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  }
  return tex;
}

/**
 * A framebuffer with `count` colour textures of one format.
 * opts: { width, height, count=1, internalFormat=RGBA8, min=LINEAR, mag=LINEAR, wrap=CLAMP_TO_EDGE, mips=false }
 */
export class Target {
  constructor(gl, opts) {
    this.gl = gl;
    this.opts = { count: 1, internalFormat: gl.RGBA8, min: gl.LINEAR, mag: gl.LINEAR, wrap: gl.CLAMP_TO_EDGE, mips: false, ...opts };
    this.fbo = gl.createFramebuffer();
    this.textures = [];
    this.width = 0;
    this.height = 0;
    this.resize(opts.width, opts.height);
  }

  get texture() { return this.textures[0]; }

  resize(w, h) {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    if (w === this.width && h === this.height) return this;
    const gl = this.gl, o = this.opts;
    for (const t of this.textures) gl.deleteTexture(t);
    this.textures = [];
    this.width = w;
    this.height = h;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    const bufs = [];
    for (let i = 0; i < o.count; i++) {
      const t = makeTexture(gl, { width: w, height: h, internalFormat: o.internalFormat, min: o.min, mag: o.mag, wrap: o.wrap, mips: o.mips });
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      this.textures.push(t);
      bufs.push(gl.COLOR_ATTACHMENT0 + i);
    }
    this.drawBuffers = bufs;
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
      throw new Error(`Render target ${w}x${h} is incomplete (0x${status.toString(16)})`);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this;
  }

  /** Bind for drawing: sets the framebuffer, the full viewport and the draw buffers. */
  bind() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.drawBuffers(this.drawBuffers);
    return this;
  }

  mipmap(index = 0) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.textures[index]);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  dispose() {
    const gl = this.gl;
    for (const t of this.textures) gl.deleteTexture(t);
    gl.deleteFramebuffer(this.fbo);
    this.textures = [];
  }
}

/** Create the WebGL2 context and report what it can do. Throws when WebGL2 is unavailable. */
export function getContext(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance',
  });
  if (!gl) throw new Error('WebGL2 is not available in this browser.');
  const floatExt = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
  const caps = {
    floatTargets: !!floatExt,
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    maxDrawBuffers: gl.getParameter(gl.MAX_DRAW_BUFFERS),
    aniso: !!gl.getExtension('EXT_texture_filter_anisotropic'),
    floatLinear: !!gl.getExtension('OES_texture_float_linear'),
  };
  return { gl, caps };
}
