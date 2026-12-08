/* Tileable Art: the user's source image.
 *
 * Keeps the dropped picture, turns the part of it that is in use (the crop, the whole picture by default) into a
 * GPU texture, optionally evens out its lighting ("flatten"), and exposes statistics and CPU pixel access for the
 * techniques that need them. The crop can be changed at any time: the texture is simply made again.
 */
import { Program, Target, makeTexture, VS_FULLSCREEN, drawFullscreen } from './gl.js';

const FS_COPY = `#version 300 es
precision highp float;
in vec2 vPos; out vec4 o;
uniform sampler2D uTex;
void main() { o = texture(uTex, vPos); }`;

const FS_BLUR = `#version 300 es
precision highp float;
in vec2 vPos; out vec4 o;
uniform sampler2D uTex;
uniform vec2 uStep;      // uv step per tap
uniform float uSigma;    // in taps
void main() {
  vec4 acc = vec4(0.0); float wsum = 0.0;
  for (int i = -20; i <= 20; i++) {
    float x = float(i);
    float w = exp(-0.5 * x * x / (uSigma * uSigma));
    acc += w * texture(uTex, vPos + uStep * x);
    wsum += w;
  }
  o = acc / wsum;
}`;

const FS_FLATTEN = `#version 300 es
precision highp float;
in vec2 vPos; out vec4 o;
uniform sampler2D uTex;
uniform sampler2D uLow;
uniform vec3 uMean;
uniform float uAmount;
void main() {
  vec4 c = texture(uTex, vPos);
  vec3 low = max(texture(uLow, vPos).rgb, vec3(2.0 / 255.0));
  vec3 g = clamp(uMean / low, 0.3, 3.5);
  o = vec4(clamp(c.rgb * mix(vec3(1.0), g, uAmount), 0.0, 1.0), c.a);
}`;

const LOW_SIZE = 64;
const STAT_SIZE = 128;
const TEXTURE_MAX = 4096;      // long side of the texture the techniques sample
const DRAFT_MAX = 1024;        // the same while a crop is being dragged: quick to make, replaced on release
const PREVIEW_MAX = 640;       // long side of the picture shown in the crop editor
// Long side of the picture kept for re-cropping. Bigger than the texture, so a crop of a large photo stays sharp.
const KEEP_MAX = (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 4) ? 4096 : 6144;

function canvas2d(w, h, quality = 'high') {
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const cx = cv.getContext('2d');
  cx.imageSmoothingQuality = quality;
  return { cv, cx };
}

/** A crop rectangle that fits inside the picture and is at least a few pixels big. */
function cleanCrop(r, W, H) {
  const num = (v, d) => (Number.isFinite(+v) ? +v : d);
  const minW = Math.min(1, 8 / W), minH = Math.min(1, 8 / H);
  const w = Math.min(1, Math.max(minW, num(r && r.w, 1))), h = Math.min(1, Math.max(minH, num(r && r.h, 1)));
  const x = Math.min(1 - w, Math.max(0, num(r && r.x, 0))), y = Math.min(1 - h, Math.max(0, num(r && r.y, 0)));
  return { x, y, w, h };
}

export class SourceImage {
  constructor(engine) {
    this.engine = engine;
    this.gl = engine.gl;
    this.image = null;          // the whole picture (ImageBitmap, canvas or <img>), kept so the crop can change
    this.imageWidth = 0;        // its size in its own pixels
    this.imageHeight = 0;
    this.fullWidth = 0;         // the size the picture arrived at (it may be kept a little smaller, see KEEP_MAX)
    this.fullHeight = 0;
    this.crop = { x: 0, y: 0, w: 1, h: 1 };   // the part in use, in fractions of the whole picture
    this.preview = null;        // 2D canvas of the whole picture, for the crop editor
    this.imageId = 0;           // goes up with every new picture
    this.draft = false;         // the texture is a quick low-resolution stand-in (a crop is being dragged)
    this.original = null;       // WebGLTexture of the part in use
    this.prepared = null;       // Target (when flattening) or null
    this.width = 0;             // size of that texture
    this.height = 0;
    this.name = '';
    this.version = 0;           // bumps whenever the usable texture changes
    this.settings = { flatten: 0.5, flattenRadius: 0.25 };
    this.stats = null;
    this.thumb = null;          // small 2D canvas for the UI
    this.hasAlpha = false;
  }

  get has() { return !!this.original; }
  get aspect() { return this.height ? this.width / this.height : 1; }
  get cropped() { const c = this.crop; return c.x > 0 || c.y > 0 || c.w < 1 || c.h < 1; }
  /** Size of the part in use, in pixels of the picture as it arrived. */
  get usedWidth() { return Math.max(1, Math.round(this.crop.w * this.fullWidth)); }
  get usedHeight() { return Math.max(1, Math.round(this.crop.h * this.fullHeight)); }

  /** The texture techniques should sample: mirrored repeat, trilinear, with mipmaps. */
  get texture() { return this.prepared ? this.prepared.texture : this.original; }

  _programs() {
    if (!this._p) {
      const gl = this.gl;
      this._p = {
        copy: new Program(gl, VS_FULLSCREEN, FS_COPY, 'source-copy'),
        blur: new Program(gl, VS_FULLSCREEN, FS_BLUR, 'source-blur'),
        flatten: new Program(gl, VS_FULLSCREEN, FS_FLATTEN, 'source-flatten'),
      };
    }
    return this._p;
  }

  /** Load from a File / Blob / ImageBitmap / HTMLImageElement / canvas. The crop starts as the whole picture. */
  async load(input, name = '') {
    let img = input;
    if (input instanceof Blob) {
      img = await createImageBitmap(input);
      name = name || input.name || '';
    }
    const iw = img.width || img.naturalWidth, ih = img.height || img.naturalHeight;
    if (!iw || !ih) throw new Error('That file does not look like an image.');

    let keep = img, kw = iw, kh = ih;
    const k = Math.min(1, KEEP_MAX / Math.max(iw, ih));
    if (k < 1) {
      kw = Math.max(1, Math.round(iw * k));
      kh = Math.max(1, Math.round(ih * k));
      const { cv, cx } = canvas2d(kw, kh);
      cx.drawImage(img, 0, 0, kw, kh);
      if (img.close) img.close();
      keep = cv;
    }
    this._dropImage();
    this.image = keep;
    this.imageWidth = kw;
    this.imageHeight = kh;
    this.fullWidth = iw;
    this.fullHeight = ih;
    this.name = name;
    this.crop = { x: 0, y: 0, w: 1, h: 1 };
    this.imageId++;

    const ps = Math.min(1, PREVIEW_MAX / Math.max(kw, kh));
    const pv = canvas2d(Math.max(1, Math.round(kw * ps)), Math.max(1, Math.round(kh * ps)));
    pv.cx.drawImage(keep, 0, 0, pv.cv.width, pv.cv.height);
    this.preview = pv.cv;

    this._build(false);
  }

  /**
   * Use only part of the picture: { x, y, w, h } in fractions of it. `draft` makes a quick low-resolution texture
   * (for dragging); call again without it when the drag ends. Returns true when the texture changed.
   */
  setCrop(rect, draft = false) {
    if (!this.image) return false;
    const c = cleanCrop(rect, this.imageWidth, this.imageHeight), o = this.crop;
    const same = c.x === o.x && c.y === o.y && c.w === o.w && c.h === o.h;
    if (same && (draft || !this.draft)) return false;
    this.crop = c;
    this._build(draft);
    return true;
  }

  _dropImage() {
    if (this.image && this.image.close) this.image.close();
    this.image = null;
  }

  /** (Re)make the texture from the cropped part of the kept picture. */
  _build(draft) {
    const gl = this.gl, W = this.imageWidth, H = this.imageHeight, c = this.crop;
    const sx = Math.min(W - 1, Math.max(0, Math.round(c.x * W))), sy = Math.min(H - 1, Math.max(0, Math.round(c.y * H)));
    const sw = Math.max(1, Math.min(W - sx, Math.round(c.w * W))), sh = Math.max(1, Math.min(H - sy, Math.round(c.h * H)));
    const cap = Math.min(this.engine.caps.maxTextureSize, draft ? DRAFT_MAX : TEXTURE_MAX);
    const k = Math.min(1, cap / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
    const { cv, cx } = canvas2d(w, h, draft ? 'low' : 'high');
    cx.drawImage(this.image, sx, sy, sw, sh, 0, 0, w, h);

    if (this.original) gl.deleteTexture(this.original);
    this.original = makeTexture(gl, {
      width: w, height: h, source: cv, flipY: true, mips: true,
      min: gl.LINEAR_MIPMAP_LINEAR, wrap: gl.MIRRORED_REPEAT, aniso: 8,
    });
    this.width = w;
    this.height = h;
    this.draft = draft;

    if (!draft || !this.thumb) {
      const ts = 160 / Math.max(w, h);
      const th = canvas2d(Math.max(1, Math.round(w * ts)), Math.max(1, Math.round(h * ts)));
      th.cx.drawImage(cv, 0, 0, th.cv.width, th.cv.height);
      this.thumb = th.cv;
    }
    this._prepare();
  }

  clear() {
    const gl = this.gl;
    if (this.original) gl.deleteTexture(this.original);
    if (this.prepared) this.prepared.dispose();
    this._dropImage();
    this.original = null;
    this.prepared = null;
    this.width = this.height = 0;
    this.imageWidth = this.imageHeight = this.fullWidth = this.fullHeight = 0;
    this.crop = { x: 0, y: 0, w: 1, h: 1 };
    this.preview = null;
    this.draft = false;
    this.stats = null;
    this.thumb = null;
    this.version++;
  }

  /** Change flatten settings; returns true when the texture changed. */
  setSettings(partial) {
    const next = { ...this.settings, ...partial };
    const changed = next.flatten !== this.settings.flatten || next.flattenRadius !== this.settings.flattenRadius;
    this.settings = next;
    if (changed && this.has) this._prepare();
    return changed;
  }

  _prepare() {
    const gl = this.gl, p = this._programs();
    const { flatten, flattenRadius } = this.settings;
    gl.disable(gl.BLEND);
    if (flatten > 0.001) {
      // 1. tiny copy of the image, 2. blur it hard, 3. divide the lighting out.
      const lw = this.width >= this.height ? LOW_SIZE : Math.max(8, Math.round(LOW_SIZE * this.aspect));
      const lh = this.width >= this.height ? Math.max(8, Math.round(LOW_SIZE / this.aspect)) : LOW_SIZE;
      const a = this._lowA = (this._lowA || new Target(gl, { width: lw, height: lh })).resize(lw, lh);
      const b = this._lowB = (this._lowB || new Target(gl, { width: lw, height: lh })).resize(lw, lh);
      a.bind();
      p.copy.use().set({ uTex: this.original });
      drawFullscreen(gl);
      const sigmaTexels = Math.max(1, flattenRadius * LOW_SIZE);
      const step = Math.max(1, sigmaTexels / 6);         // 41 taps cover +-20 steps
      const sigmaTaps = sigmaTexels / step;
      b.bind();
      p.blur.use().set({ uTex: a.texture, uStep: [step / lw, 0], uSigma: sigmaTaps });
      drawFullscreen(gl);
      a.bind();
      p.blur.use().set({ uTex: b.texture, uStep: [0, step / lh], uSigma: sigmaTaps });
      drawFullscreen(gl);
      const px = new Uint8Array(lw * lh * 4);
      gl.readPixels(0, 0, lw, lh, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const mean = [0, 0, 0];
      for (let i = 0; i < px.length; i += 4) { mean[0] += px[i]; mean[1] += px[i + 1]; mean[2] += px[i + 2]; }
      const n = lw * lh * 255;
      mean[0] /= n; mean[1] /= n; mean[2] /= n;

      if (!this.prepared) {
        this.prepared = new Target(gl, {
          width: this.width, height: this.height, mips: true,
          min: gl.LINEAR_MIPMAP_LINEAR, wrap: gl.MIRRORED_REPEAT,
        });
      } else {
        this.prepared.resize(this.width, this.height);
      }
      this.prepared.bind();
      p.flatten.use().set({ uTex: this.original, uLow: a.texture, uMean: mean, uAmount: flatten });
      drawFullscreen(gl);
      this.prepared.mipmap();
      const ext = gl.getExtension('EXT_texture_filter_anisotropic');
      if (ext) {
        gl.bindTexture(gl.TEXTURE_2D, this.prepared.texture);
        gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      }
    } else if (this.prepared) {
      this.prepared.dispose();
      this.prepared = null;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._computeStats();
    this.version++;
  }

  /** RGBA8 pixels of the prepared image scaled to fit maxDim, top row first. */
  getPixels(maxDim = 512) {
    const gl = this.gl, p = this._programs();
    const k = Math.min(1, maxDim / Math.max(this.width, this.height));
    const w = Math.max(1, Math.round(this.width * k)), h = Math.max(1, Math.round(this.height * k));
    const t = new Target(gl, { width: w, height: h });
    t.bind();
    gl.disable(gl.BLEND);
    p.copy.use().set({ uTex: this.texture });
    drawFullscreen(gl);
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    t.dispose();
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) data.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    return { data, width: w, height: h };
  }

  _computeStats() {
    const { data, width, height } = this.getPixels(STAT_SIZE);
    const n = width * height;
    const mean = [0, 0, 0], hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    const lumaHist = new Uint32Array(256);
    let minA = 255;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      mean[0] += r; mean[1] += g; mean[2] += b;
      hist[0][r]++; hist[1][g]++; hist[2][b]++;
      lumaHist[Math.min(255, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b))]++;
      if (data[i + 3] < minA) minA = data[i + 3];
    }
    for (let j = 0; j < 3; j++) mean[j] /= n * 255;
    const cov = new Float64Array(9);
    for (let i = 0; i < data.length; i += 4) {
      const d = [data[i] / 255 - mean[0], data[i + 1] / 255 - mean[1], data[i + 2] / 255 - mean[2]];
      for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) cov[a * 3 + b] += d[a] * d[b];
    }
    for (let j = 0; j < 9; j++) cov[j] /= n;
    this.hasAlpha = minA < 250;
    this.stats = {
      mean,
      std: [Math.sqrt(cov[0]), Math.sqrt(cov[4]), Math.sqrt(cov[8])],
      cov: Array.from(cov),      // row-major 3x3 colour covariance
      hist,                      // per-channel 256-bin histograms (counts over `samples` pixels)
      lumaHist,
      samples: n,
    };
  }

  /** Uniform values for shaders that include <source>. */
  uniforms() {
    const s = this.stats || { mean: [0.5, 0.5, 0.5], std: [0.2, 0.2, 0.2] };
    return {
      uSource: this.texture,
      uSourceSize: [this.width, this.height],
      uSourceAspect: this.aspect,
      uSourceMean: s.mean,
      uSourceStd: s.std,
    };
  }
}
