/* Tileable Art: the render engine.
 *
 * One WebGL2 context does everything: the live preview, library thumbnails and tiled export up to 8K.
 * A generator draws a *window* of the infinite, periodic texture plane (the tile is the unit square) into a
 * two-attachment float buffer (colour + height). The engine then resolves supersampling, applies colour
 * adjustments and effects (a blurred layer, levels), derives normal / height maps and writes the result
 * wherever it is needed.
 */
import { getContext, Program, Target, makeTexture, VS_FULLSCREEN, drawFullscreen } from './gl.js';
import { RampCache } from './ramp.js';
import { SourceImage } from './source.js';
import { POST_FS, BLUR_FS, HEIGHT_FS, DISPLAY_FS, BUMP_SCALE } from './post.js';
import { PNGStream, supportsStreamingPng } from './png.js';
import { defaultParams, deepClone, yieldToBrowser, clamp, MAX_PAD } from './util.js';

export const PAD_PX = 4;            // padding around every rendered window, in output pixels
export const TILE_PX = 1024;        // largest window rendered in one pass, in output pixels
export const MIN_SIZE = 32;         // smallest output size (keeps padding inside MAX_PAD)
export const MAPS = { color: 0, normal: 1, height: 2, lit: 3 };
export const POST_DEFAULTS = Object.freeze({
  brightness: 0, contrast: 1, saturation: 1, hue: 0,
  levelsBlack: 0, levelsWhite: 1, levelsMid: 0,
  blur: 0, blurMix: 1, blurMode: 'normal',
  bump: 1, relief: 0, invertHeight: false, flipGreen: false,
});
/** Ways the blurred layer goes over the sharp picture, in the order the shader numbers them. */
export const BLUR_MODES = ['normal', 'screen', 'multiply', 'overlay', 'sharpen', 'even'];
/** Width of the blur (standard deviation, as a fraction of the tile) for a blur setting of 0..100. */
export const blurSigma = (v) => 0.1 * (clamp(+v || 0, 0, 100) / 100) ** 2;

const BLUR_EASE = 4;                // blur settings below this fade the layer in, so no blend mode starts with a jump
const LAYER_MAX = 2048;             // largest blurred layer, in pixels
const FX_NONE = Object.freeze({});
const FX_BASE = Object.freeze({ base: true });           // draw the picture that is about to be blurred
const FX_HEIGHT16 = Object.freeze({ height16: true });   // raw height, for 16-bit export
const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);

const ZERO4 = new Float32Array([0, 0, 0, 0]);
/** A library thumbnail that takes longer than this is abandoned, and that generator's thumbnails are skipped. */
const THUMB_TIMEOUT_MS = 60000;

export class Engine {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    const { gl, caps } = getContext(canvas);
    this.gl = gl;
    this.caps = caps;
    this.defs = new Map();
    this.listeners = new Map();
    this.ramps = new RampCache(gl);
    this.source = new SourceImage(this);
    this.programs = new Map();
    this.previewSize = opts.previewSize || 1024;
    this.doc = { gen: null, params: {}, post: { ...POST_DEFAULTS } };
    this.view = { cx: 0.5, cy: 0.5, tiles: 2, mode: 'tiled', outline: false, map: 'color', bg: [0.047, 0.051, 0.059] };
    this.active = null;
    this.activeDef = null;
    this.error = null;
    this.busy = false;
    this.exporting = false;

    this._genTargets = new Map();
    this._outTargets = new Map();
    this._thumbInst = new Map();
    this._thumbStuck = new Set();
    this._working = new Map();          // generator instance -> its update still in flight
    this._thumbChain = Promise.resolve();
    this._display = null;
    this._dirtyParams = false;
    this._dirtyRender = false;
    this._quality = 'final';
    this._pumpPromise = null;
    this._raf = 0;
    this._refineTimer = 0;

    this._layers = {};                  // render targets of the blurred layer
    this._layerSerial = 0;              // counts the blurred layers made, so a render can tell when its own was replaced

    this._postProg = new Program(gl, VS_FULLSCREEN, POST_FS, 'post');
    this._blurProg = new Program(gl, VS_FULLSCREEN, BLUR_FS, 'blur');
    this._heightProg = new Program(gl, VS_FULLSCREEN, HEIGHT_FS, 'post-height');
    this._displayProg = new Program(gl, VS_FULLSCREEN, DISPLAY_FS, 'display');
    this._dummy = makeTexture(gl, { width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) });

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.error = new Error('The graphics context was lost. Reload the page to continue.');
      this.emit('error', this.error);
    });
  }

  // ------------------------------------------------------------------ events
  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type).delete(fn);
  }

  emit(type, data) {
    const set = this.listeners.get(type);
    if (set) for (const fn of [...set]) { try { fn(data); } catch (e) { console.error(e); } }
  }

  // ------------------------------------------------------------------ registry / resources
  /** Register one generator definition or an array of them. */
  register(defs) {
    for (const def of Array.isArray(defs) ? defs : [defs]) {
      if (!def || !def.id || typeof def.create !== 'function') { console.warn('Ignoring invalid generator definition', def); continue; }
      def.kind = def.kind || 'procedural';
      def.params = def.params || [];
      def.presets = def.presets || [];
      this.defs.set(def.id, def);
    }
  }

  def(id) { return this.defs.get(id); }

  /** Compiled program, cached by source. */
  program(vs, fs, label = 'generator') {
    const key = vs + '\u0000' + fs;
    let p = this.programs.get(key);
    if (p && p.error) { this.programs.delete(key); p = null; }
    if (!p) { p = new Program(this.gl, vs, fs, label); this.programs.set(key, p); }
    return p;
  }

  /**
   * Like program(), for use inside an async update(): compiles on another thread where the browser can, so
   * a heavy shader does not freeze the page. Resolves once the program is ready; rejects if it is broken.
   */
  async programAsync(vs, fs, label = 'generator') {
    const key = vs + '\u0000' + fs;
    let p = this.programs.get(key);
    if (!p) { p = new Program(this.gl, vs, fs, label, true); this.programs.set(key, p); }
    if (p.ready) return p;
    try { await p.whenReady(); } catch (e) { this.programs.delete(key); throw e; }
    return p;
  }

  /** Gradient lookup texture for a list of colour stops (cached). */
  ramp(stops) { return this.ramps.get(stops); }

  // ------------------------------------------------------------------ document
  /** Switch generator (or reload it with new params). Resolves once the preview is up to date. */
  setGenerator(id, params = {}, post = {}) {
    const def = this.defs.get(id);
    if (!def) return Promise.reject(new Error(`Unknown generator "${id}"`));
    if (this.active && this.activeDef !== def) {
      // An update still running on the old generator is left to finish first: it must not find its buffers deleted.
      const old = this.active;
      const drop = () => { try { old.dispose && old.dispose(); } catch (e) { console.warn(e); } };
      const busy = this._working.get(old);
      if (busy) busy.then(drop); else drop();
      this.active = null;
    }
    if (!this.active) { this.active = def.create(this); this.emit('switch', def); }
    this.activeDef = def;
    this.doc = {
      gen: id,
      params: { ...defaultParams(def), ...deepClone(params) },
      post: { ...POST_DEFAULTS, ...(def.post || {}), ...deepClone(post) },
    };
    this.error = null;
    this._dirtyParams = true;
    this._quality = 'final';
    this.emit('doc', this.doc);
    return this._pump();
  }

  /** Change some parameters of the active generator. */
  setParams(partial, { interactive = true } = {}) {
    Object.assign(this.doc.params, partial);
    this._dirtyParams = true;
    this._touch(interactive);
  }

  /** Change post-processing settings (brightness, contrast, saturation, hue, levels, blur, bump, relief, ...). */
  setPost(partial, { interactive = true } = {}) {
    Object.assign(this.doc.post, partial);
    this._dirtyRender = true;
    this._touch(interactive);
  }

  /** Change the viewport (pan / zoom / mode / displayed map). */
  setView(partial) {
    const mapChanged = partial.map !== undefined && partial.map !== this.view.map;
    Object.assign(this.view, partial);
    if (mapChanged) { this._dirtyRender = true; this._quality = 'final'; this._pump(); } else this.draw();
  }

  _touch(interactive) {
    clearTimeout(this._refineTimer);
    if (interactive) {
      this._quality = 'draft';
      if (!this._raf) this._raf = requestAnimationFrame(() => { this._raf = 0; this._pump(); });
      this._refineTimer = setTimeout(() => { this._quality = 'final'; this._dirtyRender = true; this._pump(); }, 260);
    } else {
      this._quality = 'final';
      this._pump();
    }
  }

  /** Resolves when nothing is pending. */
  async whenIdle() {
    while (this._pumpPromise || this._dirtyParams || this._dirtyRender) {
      await (this._pumpPromise || this._pump());
    }
  }

  // ------------------------------------------------------------------ source image
  async setSourceImage(input, name) {
    await this.source.load(input, name);
    this.emit('source', this.source);
    if (this.activeDef && this.activeDef.kind === 'image') { this._dirtyParams = true; this._quality = 'final'; await this._pump(); }
  }

  clearSource() {
    this.source.clear();
    this.emit('source', this.source);
    if (this.activeDef && this.activeDef.kind === 'image') { this._dirtyParams = true; this._pump(); }
  }

  setSourceSettings(partial, { interactive = true } = {}) {
    if (this.source.setSettings(partial)) {
      this.emit('source', this.source);
      if (this.activeDef && this.activeDef.kind === 'image') { this._dirtyParams = true; this._touch(interactive); }
    }
  }

  /**
   * Use only part of the dropped image: { x, y, w, h } in fractions of it. While `interactive` (a drag) the image
   * is a quick low-resolution stand-in; call once more with interactive false when the drag ends.
   */
  setSourceCrop(rect, { interactive = true } = {}) {
    if (!this.source.setCrop(rect, interactive)) return;
    this.emit('source', this.source);
    if (this.activeDef && this.activeDef.kind === 'image') { this._dirtyParams = true; this._touch(interactive); }
  }

  // ------------------------------------------------------------------ update loop
  _ctx(inst, purpose = 'preview') {
    const engine = this;
    return {
      gl: this.gl,
      engine,
      purpose,
      source: this.source.has ? this.source : null,
      cancelled: () => purpose === 'preview' && (engine.active !== inst || engine._dirtyParams),
      progress: (fraction, label) => { if (purpose === 'preview') engine.emit('progress', { fraction, label }); },
      invalidate: () => { if (purpose === 'preview' && engine.active === inst) { try { engine.renderPreview('draft'); } catch (e) { console.warn(e); } } },
      ramp: stops => engine.ramp(stops),
      program: (vs, fs, label) => engine.program(vs, fs, label),
      programAsync: (vs, fs, label) => engine.programAsync(vs, fs, label),
    };
  }

  _setBusy(b) {
    if (this.busy !== b) { this.busy = b; this.emit('busy', b); }
  }

  _pump() {
    if (this._pumpPromise) return this._pumpPromise;
    this._pumpPromise = (async () => {
      // Yield once before doing anything. Without this a pass with nothing to await (a re-render only) runs to
      // the end, `finally` included, before the promise is stored below; the stored promise then never clears
      // and every later change is ignored.
      await null;
      try {
        while (this._dirtyParams || this._dirtyRender) {
          const inst = this.active, def = this.activeDef;
          if (!inst || this.exporting) { this._dirtyParams = this._dirtyRender = false; break; }
          if (def.kind === 'image' && !this.source.has) {
            this._dirtyParams = this._dirtyRender = false;
            this._display = null;
            this.emit('needsource', def);
            break;
          }
          if (this._dirtyParams) {
            this._dirtyParams = false;
            this._setBusy(true);
            try {
              await this._updateOrSwitch(inst, inst.update(this.doc.params, this._ctx(inst)));
            } catch (e) {
              if (this.active === inst && !this._dirtyParams) {
                this._dirtyRender = false;
                this._fail(e);
              }
              continue;
            }
            if (this.active !== inst || this._dirtyParams) continue;
            this._dirtyRender = true;
          }
          if (this._dirtyRender) {
            this._dirtyRender = false;
            try {
              this.renderPreview(this._quality);
              if (this.error) { this.error = null; this.emit('error', null); }
            } catch (e) { this._fail(e); }
          }
        }
      } finally {
        this._pumpPromise = null;
        this._setBusy(false);
      }
      this.draw();
    })();
    return this._pumpPromise;
  }

  /**
   * Waits for a generator's update, but gives up as soon as another generator takes over: an update that is
   * slow or never settles (a worker that died, say) must not freeze the preview.
   */
  _updateOrSwitch(inst, work) {
    const settled = Promise.resolve(work).then(() => {}, () => {});
    this._working.set(inst, settled);
    settled.then(() => { if (this._working.get(inst) === settled) this._working.delete(inst); });
    return new Promise((resolve, reject) => {
      const off = this.on('switch', () => { if (this.active !== inst) { off(); resolve(); } });
      Promise.resolve(work).then(v => { off(); resolve(v); }, e => { off(); reject(e); });
    });
  }

  _fail(e) {
    this.error = e;
    console.error(e);
    this.emit('error', e);
  }

  // ------------------------------------------------------------------ rendering
  _resetState() {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ZERO);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
  }

  _genTarget(w, h) {
    const key = w + 'x' + h;
    let t = this._genTargets.get(key);
    if (t) { this._genTargets.delete(key); this._genTargets.set(key, t); return t; }
    const gl = this.gl;
    t = new Target(gl, { width: w, height: h, count: 2, internalFormat: this.caps.floatTargets ? gl.RGBA16F : gl.RGBA8 });
    this._genTargets.set(key, t);
    while (this._genTargets.size > 4) {
      const oldest = this._genTargets.keys().next().value;
      this._genTargets.get(oldest).dispose();
      this._genTargets.delete(oldest);
    }
    return t;
  }

  /**
   * Render output pixels [x0, x0+w) x [y0, y0+h) of an N x N image (y up) with the given instance, and
   * write the post-processed result into `out` at (ox, oy). `fx` is what _fx() returned for this image: every
   * window of one image is given the same one, and the blurred layer in it is made when the first window needs it.
   */
  _renderWindow(inst, x0, y0, w, h, N, ss, post, map, out, ox = 0, oy = 0, fx = FX_NONE) {
    const plan = fx.plan;
    if (plan && fx.serial !== this._layerSerial) fx.layer = null;       // another render has made its own layer since
    const whole = x0 === 0 && y0 === 0 && w === N && h === N;
    // A window that is only part of the tile cannot provide the picture to blur: that is drawn first, on its own.
    if (plan && !fx.layer && !whole) { fx.layer = this._blurLayer(inst, N, ss, post, plan, null); fx.serial = this._layerSerial; }
    const gen = this._generate(inst, x0, y0, w, h, N, ss);
    if (plan && !fx.layer) { fx.layer = this._blurLayer(inst, N, ss, post, plan, gen); fx.serial = this._layerSerial; }
    this._resolve(gen, x0, y0, w, h, N, ss, post, map, out, ox, oy, fx);
  }

  /** Let the generator draw one padded window into the float buffers (colour + height), which are returned. */
  _generate(inst, x0, y0, w, h, N, ss) {
    const gl = this.gl, pad = PAD_PX;
    const gw = (w + 2 * pad) * ss, gh = (h + 2 * pad) * ss;
    const gen = this._genTarget(gw, gh);
    const bindTarget = () => { gen.bind(); };
    bindTarget();
    this._resetState();
    gl.clearBufferfv(gl.COLOR, 0, ZERO4);
    gl.clearBufferfv(gl.COLOR, 1, ZERO4);
    inst.render({
      gl, engine: this,
      view: [(x0 - pad) / N, (y0 - pad) / N, (w + 2 * pad) / N, (h + 2 * pad) / N],
      origin: [(x0 - pad) * ss, (y0 - pad) * ss],   // the window's first pixel, counted on the res x res grid
      size: [gw, gh],
      res: N * ss,
      pixel: 1 / (N * ss),
      outputSize: N,
      ss,
      source: this.source.has ? this.source : null,
      bindTarget,
    });
    this._resetState();
    return gen;
  }

  /** Post-process a generated window (see _generate) into `out` at (ox, oy). */
  _resolve(gen, x0, y0, w, h, N, ss, post, map, out, ox, oy, fx = FX_NONE) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(ox, oy, w, h);
    const common = {
      uHeight: gen.textures[1], uGenSize: [gen.width, gen.height], uOutSize: [w, h], uSS: ss, uPad: PAD_PX,
      uInvertH: post.invertHeight ? 1 : 0,
    };
    if (fx.height16) {
      this._heightProg.use().set(common);
    } else {
      const base = !!fx.base;
      const layer = !base && fx.plan && fx.layer ? fx.plan : null;
      const black = clamp(num(post.levelsBlack, 0), 0, 0.98);
      const white = clamp(num(post.levelsWhite, 1), black + 0.02, 1);
      const gamma = 3 ** clamp(num(post.levelsMid, 0), -1, 1);          // midtones: -1 darker .. 0 as is .. 1 lighter
      this._postProg.use().set({
        ...common,
        uColor: gen.textures[0], uOrigin: [x0, y0], uTexel: 1 / N, uMap: map,
        uBrightness: post.brightness, uContrast: post.contrast, uSaturation: post.saturation, uHue: post.hue,
        uBump: post.bump, uRelief: post.relief, uFlipG: post.flipGreen ? 1 : 0, uDither: 1, uBumpScale: BUMP_SCALE,
        uBase: base ? 1 : 0,
        uBlur: layer ? fx.layer : this._dummy, uBlurMix: layer ? layer.mix : 0, uBlurMode: layer ? layer.mode : 0,
        uLevels: !base && (black > 0 || white < 1 || gamma !== 1) ? 1 : 0, uLevel: [black, 1 / (white - black), 1 / gamma],
      });
    }
    drawFullscreen(gl);
  }

  // ------------------------------------------------------------------ the blurred layer
  /**
   * What one image needs on top of its windows: for now, the plan for its blurred layer. Make one per image and
   * hand it to every _renderWindow of that image. Normal and height maps have no colour to blur.
   */
  _fx(N, post, map) {
    return { plan: map === MAPS.color || map === MAPS.lit ? this._blurPlan(N, post) : null, layer: null, serial: 0 };
  }

  /** How the blurred layer of an N x N image is made, or null when the blur is off. */
  _blurPlan(N, post) {
    const sigma = blurSigma(post.blur);                       // as a fraction of the tile
    const mix = clamp(num(post.blurMix, 1), 0, 1) * Math.min(1, (+post.blur || 0) / BLUR_EASE);
    if (!(sigma > 0) || !(mix > 0)) return null;
    const top = Math.min(N, LAYER_MAX);
    // A wide blur is worked out on a smaller copy: beyond a few pixels of blur nothing is lost, and the cost stays flat.
    let L = top;
    if (sigma * top > 6) L = Math.min(top, Math.max(64, 2 ** Math.floor(Math.log2(6 / sigma))));
    // A copy smaller than the image is already a little soft (it is reduced, then enlarged again). That softness
    // is counted as part of the blur; where it is more than was asked for, less of the layer is mixed in instead.
    const want = (sigma * L) ** 2, soft = L < N ? 0.25 : 0;
    return {
      L,                                                      // size of the layer, in pixels
      S: Math.min(top, Math.max(2 * L, 512)),                 // size the picture is drawn at when it needs a pass of its own
      sigma: Math.sqrt(Math.max(want - soft, 0)),             // blur still to apply, in layer pixels
      mix: mix * (want < soft ? want / soft : 1),
      mode: Math.max(0, BLUR_MODES.indexOf(post.blurMode)),
    };
  }

  _layerTarget(slot, size, mips) {
    const gl = this.gl;
    let t = this._layers[slot];
    if (!t) t = this._layers[slot] = new Target(gl, { width: size, height: size, wrap: gl.REPEAT, mips, min: mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR });
    return t.resize(size, size);
  }

  /** Free the blurred layer's buffers (they can be large after an export). */
  _dropLayers() {
    for (const k in this._layers) this._layers[k].dispose();
    this._layers = {};
    this._layerSerial++;
  }

  /**
   * Make the blurred copy of the whole tile that `plan` describes and return its texture. The copy repeats the
   * way the tile does, so the blur runs across the edges and cannot leave a seam, and every window of the image
   * reads the same copy. `whole` is the freshly generated buffer of the entire tile when the caller has one;
   * otherwise the tile is drawn again here, smaller where the blur allows.
   */
  _blurLayer(inst, N, ss, post, plan, whole) {
    const gl = this.gl, L = plan.L;
    const S = whole ? N : plan.S;
    const src = this._layerTarget('src', S, true);
    if (whole) {
      this._resolve(whole, 0, 0, N, N, N, ss, post, MAPS.color, src, 0, 0, FX_BASE);
    } else {
      const s2 = S === N ? ss : Math.min(ss, 2);
      const T = Math.min(S, s2 >= 4 ? TILE_PX / 2 : TILE_PX);
      for (let y0 = 0; y0 < S; y0 += T) for (let x0 = 0; x0 < S; x0 += T) {
        this._renderWindow(inst, x0, y0, Math.min(T, S - x0), Math.min(T, S - y0), S, s2, post, MAPS.color, src, x0, y0, FX_BASE);
      }
    }
    src.mipmap();
    const tmp = this._layerTarget('tmp', L, false), dst = this._layerTarget('dst', L, true);
    const pairs = Math.max(1, Math.ceil(plan.sigma * 1.5));     // reaches three standard deviations
    const pass = (from, lod, to, step) => {
      to.bind();
      this._blurProg.use().set({ uTex: from.texture, uLod: lod, uStep: step, uSigma: plan.sigma, uPairs: pairs, uDither: 1 });
      drawFullscreen(gl);
    };
    this._resetState();
    pass(src, Math.max(0, Math.log2(S / L)), tmp, [1 / L, 0]);    // reduced to the layer's size on the way in
    pass(tmp, 0, dst, [0, 1 / L]);
    dst.mipmap();
    this._layerSerial++;
    return dst.texture;
  }

  /** Render the active generator into the preview texture. quality: 'draft' | 'final'. */
  renderPreview(quality = 'final') {
    const inst = this.active;
    if (!inst) return;
    const gl = this.gl;
    const N = quality === 'draft' ? Math.max(256, this.previewSize >> 1) : this.previewSize;
    const ss = quality === 'draft' ? 1 : 2;
    let out = this._outTargets.get(N);
    if (!out) {
      out = new Target(gl, { width: N, height: N, mips: true, min: gl.LINEAR_MIPMAP_LINEAR, mag: gl.LINEAR, wrap: gl.REPEAT });
      this._outTargets.set(N, out);
    }
    const t0 = performance.now();
    const T = Math.min(N, TILE_PX);
    const map = MAPS[this.view.map] ?? 0;
    const fx = this._fx(N, this.doc.post, map);
    for (let y0 = 0; y0 < N; y0 += T) for (let x0 = 0; x0 < N; x0 += T) {
      this._renderWindow(inst, x0, y0, Math.min(T, N - x0), Math.min(T, N - y0), N, ss, this.doc.post, map, out, x0, y0, fx);
    }
    out.mipmap();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._display = out;
    this.emit('render', { size: N, quality, ms: performance.now() - t0 });
    this.draw();
  }

  /** Match the canvas backing store to its CSS size. */
  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.draw();
  }

  /** On-screen size of one tile in device pixels. */
  get tilePx() { return Math.min(this.canvas.width, this.canvas.height) / this.view.tiles; }

  /** Paint the viewport. */
  draw() {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this._resetState();
    const v = this.view;
    this._displayProg.use().set({
      uTex: this._display ? this._display.texture : this._dummy,
      uCanvas: [this.canvas.width, this.canvas.height],
      uCenter: [v.cx, v.cy],
      uTilePx: this.tilePx,
      uMode: v.mode === 'single' ? 1 : 0,
      uOutline: v.outline ? 0.85 : 0,
      uBg: v.bg,
      uEmpty: this._display ? 0 : 1,
    });
    drawFullscreen(gl);
  }

  // ------------------------------------------------------------------ pixels, thumbnails, export
  _scratch(w, h, float = false) {
    const gl = this.gl;
    const key = float ? '_scratchF' : '_scratch8';
    if (!this[key]) this[key] = new Target(gl, { width: w, height: h, internalFormat: float ? gl.RGBA16F : gl.RGBA8 });
    return this[key].resize(w, h);
  }

  /**
   * Render the active generator to RGBA8 pixels (top row first).
   * opts: { size, ss=2, map='color', tile=TILE_PX, post? }. `tile` forces the tiled path, which is how big exports work.
   */
  renderPixels({ size, ss = 2, map = 'color', tile = TILE_PX, post = null, inst = null } = {}) {
    const gl = this.gl;
    inst = inst || this.active;
    if (!inst) throw new Error('No generator is active.');
    const N = Math.max(MIN_SIZE, size | 0);
    const T = Math.min(N, tile);
    const out = new Uint8ClampedArray(N * N * 4);
    const target = this._scratch(T, T);
    const buf = new Uint8Array(T * T * 4);
    const p = post || this.doc.post;
    const fx = this._fx(N, p, MAPS[map] ?? 0);
    for (let y0 = 0; y0 < N; y0 += T) for (let x0 = 0; x0 < N; x0 += T) {
      const w = Math.min(T, N - x0), h = Math.min(T, N - y0);
      this._renderWindow(inst, x0, y0, w, h, N, ss, p, MAPS[map] ?? 0, target, 0, 0, fx);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      for (let r = 0; r < h; r++) {
        const dstRow = N - 1 - (y0 + r);
        out.set(buf.subarray(r * w * 4, (r + 1) * w * 4), (dstRow * N + x0) * 4);
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }

  /**
   * Render one rectangle of output pixels of a size x size image (top row first). The rectangle may lie
   * just outside the tile (within MAX_PAD), which is how the test harness proves a texture is periodic.
   */
  renderRect({ x0, y0, w, h, size, ss = 2, map = 'color', post = null, inst = null }) {
    const gl = this.gl;
    inst = inst || this.active;
    if (!inst) throw new Error('No generator is active.');
    const target = this._scratch(w, h);
    const p = post || this.doc.post;
    this._renderWindow(inst, x0, y0, w, h, size, ss, p, MAPS[map] ?? 0, target, 0, 0, this._fx(size, p, MAPS[map] ?? 0));
    const buf = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const out = new Uint8ClampedArray(w * h * 4);
    for (let r = 0; r < h; r++) out.set(buf.subarray(r * w * 4, (r + 1) * w * 4), (h - 1 - r) * w * 4);
    return out;
  }

  /**
   * Start compiling the shader a thumbnail will need, without drawing anything. Thumbnails are drawn one at a
   * time, but shaders can compile side by side: warming the next few in line makes a screenful of library cards
   * cost about one compile's wait instead of one after another.
   */
  warmThumb(genId, params = {}) {
    const def = this.defs.get(genId);
    if (!def || !def.warm || this._thumbStuck.has(genId) || (def.kind === 'image' && !this.source.has)) return;
    try { Promise.resolve(def.warm(this, { ...defaultParams(def), ...deepClone(params) })).catch(() => {}); }
    catch (e) { /* the same error is reported when the thumbnail itself is drawn */ }
  }

  /**
   * Render a small picture of any generator + params without disturbing the live preview.
   * Resolves to an ImageData, or null when the generator needs an image and none is loaded.
   */
  renderThumb(genId, params = {}, post = {}, size = 128) {
    this.warmThumb(genId, params);
    const run = () => this._thumbNow(genId, params, post, size);
    const p = this._thumbChain.then(run, run);
    this._thumbChain = p.catch(() => {});
    return p;
  }

  async _thumbNow(genId, params, post, size) {
    const def = this.defs.get(genId);
    if (!def) throw new Error(`Unknown generator "${genId}"`);
    if (def.kind === 'image' && !this.source.has) return null;
    if (this._thumbStuck.has(genId)) throw new Error(`"${genId}" did not answer earlier; its thumbnails are skipped.`);
    let inst = this._thumbInst.get(genId);
    if (!inst) { inst = def.create(this); this._thumbInst.set(genId, inst); }
    let timer = 0;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`"${genId}" took too long to draw a thumbnail.`)), THUMB_TIMEOUT_MS); });
    try {
      await Promise.race([inst.update({ ...defaultParams(def), ...deepClone(params) }, this._ctx(inst, 'thumb')), late]);
    } catch (e) {
      if (/took too long/.test(String(e && e.message))) { this._thumbStuck.add(genId); this._thumbInst.delete(genId); }
      throw e;
    } finally { clearTimeout(timer); }
    const full = { ...POST_DEFAULTS, ...(def.post || {}), ...post };
    const px = this.renderPixels({ size, ss: 2, map: 'color', post: full, inst });
    return new ImageData(px, size, size);
  }

  /** Free the generator instances kept for thumbnails. */
  releaseThumbs() {
    this._thumbChain = this._thumbChain.then(() => {
      for (const inst of this._thumbInst.values()) { try { inst.dispose && inst.dispose(); } catch (e) { console.warn(e); } }
      this._thumbInst.clear();
    });
    return this._thumbChain;
  }

  /**
   * Export the active texture.
   * opts: { size, map='color', format='png'|'jpg'|'webp', quality=0.92, ss=2, bit16=false, onProgress, signal }
   * Resolves to a Blob. Rendering is tiled, so the size is limited by memory for the file, not by the GPU.
   */
  async exportBlob({ size, map = 'color', format = 'png', quality = 0.92, ss = 2, bit16 = false, onProgress = null, signal = null } = {}) {
    const gl = this.gl;
    const inst = this.active;
    if (!inst) throw new Error('Nothing to export yet.');
    await this.whenIdle();
    const N = Math.max(MIN_SIZE, size | 0);
    const T = Math.min(N, ss >= 4 ? TILE_PX / 2 : TILE_PX);
    const cols = Math.ceil(N / T), rows = Math.ceil(N / T), total = cols * rows;
    const mapIndex = MAPS[map] ?? 0;
    const post = this.doc.post;
    const fx = this._fx(N, post, mapIndex);
    let done = 0;
    const tick = async () => {
      done++;
      if (onProgress) onProgress(done / total);
      await yieldToBrowser();
      if (signal && signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
      if (gl.isContextLost()) throw new Error('The graphics context was lost during export. Try a smaller size.');
    };
    this.exporting = true;
    try {
      if (format === 'png' && supportsStreamingPng()) {
        const gray16 = map === 'height' && bit16 && this.caps.floatTargets;
        const png = new PNGStream(N, N, { channels: map === 'height' ? 1 : 3, depth: gray16 ? 16 : 8 });
        const comps = 4;
        const band = gray16 ? new Float32Array(N * T * comps) : new Uint8Array(N * T * comps);
        const buf = gray16 ? new Float32Array(T * T * comps) : new Uint8Array(T * T * comps);
        for (let row = 0; row < rows; row++) {
          const y0 = N - (row + 1) * T;
          for (let col = 0; col < cols; col++) {
            const target = this._scratch(T, T, gray16);
            this._renderWindow(inst, col * T, y0, T, T, N, ss, post, mapIndex, target, 0, 0, gray16 ? FX_HEIGHT16 : fx);
            gl.readPixels(0, 0, T, T, gl.RGBA, gray16 ? gl.FLOAT : gl.UNSIGNED_BYTE, buf);
            for (let r = 0; r < T; r++) band.set(buf.subarray(r * T * comps, (r + 1) * T * comps), (r * N + col * T) * comps);
            await tick();
          }
          for (let r = T - 1; r >= 0; r--) {
            const line = band.subarray(r * N * comps, (r + 1) * N * comps);
            if (gray16) await png.writeRowGray16(line, comps); else await png.writeRowRGBA(line);
          }
        }
        return await png.finish();
      }

      // Canvas route: JPEG / WebP, or PNG where streaming compression is unavailable.
      const cv = document.createElement('canvas');
      cv.width = cv.height = N;
      const cx = cv.getContext('2d');
      if (!cx) throw new Error('This browser cannot create a canvas that large. Try PNG or a smaller size.');
      const buf = new Uint8Array(T * T * 4);
      for (let row = 0; row < rows; row++) {
        const y0 = N - (row + 1) * T;
        for (let col = 0; col < cols; col++) {
          const target = this._scratch(T, T);
          this._renderWindow(inst, col * T, y0, T, T, N, ss, post, mapIndex, target, 0, 0, fx);
          gl.readPixels(0, 0, T, T, gl.RGBA, gl.UNSIGNED_BYTE, buf);
          const img = new ImageData(T, T);
          for (let r = 0; r < T; r++) img.data.set(buf.subarray(r * T * 4, (r + 1) * T * 4), (T - 1 - r) * T * 4);
          cx.putImageData(img, col * T, row * T);
          await tick();
        }
      }
      const mime = format === 'jpg' || format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
      const blob = await new Promise(res => cv.toBlob(res, mime, quality));
      if (!blob) throw new Error('The browser could not encode an image that large. Try PNG or a smaller size.');
      return blob;
    } finally {
      this.exporting = false;
      this._dropLayers();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.draw();
    }
  }
}

export { MAX_PAD };
