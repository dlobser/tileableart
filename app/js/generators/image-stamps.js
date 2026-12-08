/* Tileable Art: "Stamps", the headline image technique.
 *
 * Pieces of the image are cut out with a soft mask and stamped all over the tile. Every stamp is one instanced
 * quad that is drawn again at each wrap-around offset, so a stamp that leaves through one edge of the tile
 * comes back in through the opposite one and the result repeats exactly.
 *
 *   - Stamps are placed with best-candidate (blue-noise) sampling on the torus, so they are evenly spread and
 *     the sequence is progressive: changing the amount adds or removes stamps without moving the others.
 *   - In patch mode a coarse underlay of larger patches is drawn first, so the tile is always fully covered
 *     whatever the settings (underlay stamps that end up completely hidden are culled on the CPU).
 *   - "Whole image" mode stamps the entire picture instead (masked by its transparency): for cut-outs.
 */
import { Target, VS_FULLSCREEN, drawFullscreen } from '../engine/gl.js';
import { resolveIncludes } from '../engine/glsl.js';
import { clamp, hash32, hexToRgb, mulberry32, wrapOffsets } from '../engine/util.js';

const FPI = 16;                 // floats per instance
const MAX_STAMPS = 6000;
const R2A = 0.7548776662466927, R2B = 0.5698402909980532;      // low-discrepancy steps (plastic number)

// ------------------------------------------------------------------------------------------------ shaders
const VS = `#version 300 es
layout(location = 0) in vec2 aCorner;     // quad corner, -1..1
layout(location = 1) in vec4 aPlace;      // x, y (tile units), radius, rotation of the quad
layout(location = 2) in vec4 aMap;        // 2x2 matrix: stamp-local position (in radii) -> image uv offset
layout(location = 3) in vec4 aSrc;        // image uv at the stamp centre, brightness, hue shift (radians)
layout(location = 4) in vec4 aExtra;      // saturation, stacking level 0..1, noise seed, unused
uniform vec4 uView;                       // window being rendered: x, y, width, height in tile units
uniform vec2 uQuad;                       // half-size of the quad, in stamp radii
out vec2 vLocal;
out vec2 vUv;
flat out vec4 vTint;
flat out vec4 vInv;                       // inverse of aMap: image uv offset -> stamp-local position
flat out float vSeed;
void main() {
  vec2 l = aCorner * uQuad;
  vLocal = l;
  float ca = cos(aPlace.w), sa = sin(aPlace.w);
  vec2 pos = aPlace.xy + mat2(ca, sa, -sa, ca) * l * aPlace.z;
  mat2 m = mat2(aMap.xy, aMap.zw);
  vUv = aSrc.xy + m * l;
  mat2 inv = inverse(m);
  vInv = vec4(inv[0], inv[1]);
  vTint = vec4(aSrc.z, aSrc.w, aExtra.x, aExtra.y);
  vSeed = aExtra.z;
  gl_Position = vec4((pos - uView.xy) / uView.zw * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = resolveIncludes(`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
#include <noise>
#include <color>
in vec2 vLocal;
in vec2 vUv;
flat in vec4 vTint;                       // brightness, hue shift, saturation, stacking level
flat in vec4 vInv;
flat in float vSeed;
layout(location = 0) out vec4 oColor;     // premultiplied by coverage
layout(location = 1) out vec4 oHeight;
uniform sampler2D uTex;                   // the image, premultiplied alpha (opaque images: alpha = 1)
uniform sampler2D uShift;                 // per pixel: offset to the middle of its similar-coloured surroundings
uniform vec2 uShiftScale;                 // decodes uShift to a uv offset
uniform vec2 uTexSize;
uniform vec2 uQuad;                       // half-size of the quad, in stamp radii
uniform vec2 uRect;                       // half-size of the mask shape, in stamp radii
uniform float uPower;                     // 2 = ellipse, larger = closer to a rectangle
uniform float uSoft;                      // width of the fade, as a fraction of the stamp radius
uniform float uIrregular;                 // 0 = clean outline
uniform float uSnap;                      // feature-aware edges: how far the mask follows whole features
uniform float uPriority;                  // feature-aware edges: how much brightness decides who wins the fade
uniform float uCrisp;                     // feature-aware edges: 0 = full cross-fade, 1 = nearly a cut
uniform float uKeepDark;                  // 1 = dark details win instead of bright ones
uniform vec2 uLuma;                       // dark end of the image's brightness range, 1 / range
uniform float uFeatLod;                   // mip level the feature mask reads
uniform float uLevelMix;                  // how much of the height is the stacking level

void main() {
  vec2 gx = dFdx(vUv), gy = dFdy(vUv);
  vec2 p = vLocal;
  if (uSnap > 0.0) {
    // Measure the mask at the middle of the feature this pixel belongs to, so features stay whole.
    vec2 flipped = 1.0 - 2.0 * mod(floor(vUv), 2.0);                    // mirrored-repeat periods
    vec2 off = (texture(uShift, vUv).rg - 0.5) * uShiftScale * flipped;
    vec2 sl = mat2(vInv.xy, vInv.zw) * off;
    p += sl * (uSnap * min(1.0, 0.35 / max(length(sl), 1e-5)));
  }
  vec2 q = p / uRect;
  float d = uPower == 2.0 ? length(q) : pow(pow(abs(q.x), uPower) + pow(abs(q.y), uPower), 1.0 / uPower);
  if (uIrregular > 0.0) {
    float n = 0.72 * pnoise(q * 1.25, vec2(64.0), vSeed) + 0.28 * pnoise(q * 3.7, vec2(64.0), vSeed + 31.0);
    d += uIrregular * 0.42 * n;
  }
  float band = max(uSoft, fwidth(d) * 1.5);
  float t = clamp((1.0 - d) / band, 0.0, 1.0);
  if (uQuad.x > uRect.x * 1.05) {
    vec2 e = abs(vLocal) / uQuad;         // never let a ragged outline be cut off by the quad itself
    t *= 1.0 - smoothstep(0.9, 0.99, max(e.x, e.y));
  }
  if (t <= 0.0) discard;

  vec4 s = textureGrad(uTex, vUv, gx, gy);
  float a;
  if (uPriority > 0.0 || uCrisp > 0.0) {
    vec2 tx = gx * uTexSize, ty = gy * uTexSize;
    float lod = max(uFeatLod, 0.5 * log2(max(dot(tx, tx), dot(ty, ty))));
    vec4 f = textureLod(uTex, vUv, lod);
    float h = clamp((luma(f.rgb) / max(f.a, 1e-3) - uLuma.x) * uLuma.y, 0.0, 1.0);
    h = mix(h, 1.0 - h, uKeepDark);
    float m = t * (1.0 + uPriority) - uPriority * (1.0 - h);
    float e = mix(0.5, 0.1, uCrisp);
    a = smoothstep(0.5 - e, 0.5 + e, m);
  } else {
    a = t * t * (3.0 - 2.0 * t);
  }
  if (a <= 0.0) discard;

  vec3 c = s.rgb;
  if (vTint.y != 0.0) c = hueRotate(c, vTint.y);
  c = max(mix(vec3(luma(c)), c, vTint.z) * vTint.x, 0.0);
  c = min(c, vec3(s.a));
  float cover = s.a * a;
  float height = mix(luma(c) / max(s.a, 1e-3), vTint.w, uLevelMix);
  oColor = vec4(c * a, cover);
  oHeight = vec4(vec3(height) * cover, cover);
}`);

// One step of mean shift on pixel positions: for every pixel, the average offset to the nearby pixels of a
// similar colour. Inside a small feature every pixel points at its middle; across a strong edge the offsets jump.
const SHIFT_TAPS = 9, SHIFT_STRIDE = 1.5, SHIFT_SIZE = 256;
const FS_SHIFT = `#version 300 es
precision highp float;
in vec2 vPos;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uTexel;        // one texel of this map, in uv
uniform float uLod;         // image mip level that matches this map
uniform float uRange;       // 1 / (2 sigma^2) of the colour similarity
const int R = ${SHIFT_TAPS};
const float STRIDE = ${SHIFT_STRIDE.toFixed(2)};
void main() {
  vec4 c0 = textureLod(uTex, vPos, uLod);
  vec2 acc = vec2(0.0);
  float wsum = 0.0;
  for (int j = -R; j <= R; j++) for (int i = -R; i <= R; i++) {
    vec2 dp = vec2(float(i), float(j));
    vec4 dc = textureLod(uTex, vPos + dp * STRIDE * uTexel, uLod) - c0;
    float w = exp(-dot(dp, dp) * (4.5 / float(R * R)) - dot(dc, dc) * uRange);
    acc += w * dp;
    wsum += w;
  }
  o = vec4(0.5 + 0.5 * acc / (wsum * float(R)), 0.0, 1.0);
}`;

const FS_PREMULTIPLY = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uTex;
void main() {
  vec4 c = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0);
  o = vec4(c.rgb * c.a, c.a);
}`;

/// ------------------------------------------------------------------------------------------------ helpers
/** A repeatable 0..1 value for stamp `i`, attribute `ch`: every attribute has its own stream. */
function rnd01(seed, i, ch) {
  return hash32((seed ^ Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(ch + 1, 0x85ebca6b)) >>> 0) / 4294967296;
}

/**
 * Best-candidate sampling on the unit torus: every new point is the candidate farthest from all points so
 * far. Evenly spread at every prefix length, and the first n points do not depend on how many follow.
 */
function scatter(n, rnd, tries = 10) {
  const xs = new Float32Array(n), ys = new Float32Array(n);
  const G = Math.max(1, Math.floor(Math.sqrt(n / 1.5)));
  const cs = 1 / G;
  const head = new Int32Array(G * G).fill(-1), next = new Int32Array(n).fill(-1);
  const torus2 = (ax, ay, bx, by) => {
    let dx = Math.abs(ax - bx), dy = Math.abs(ay - by);
    if (dx > 0.5) dx = 1 - dx;
    if (dy > 0.5) dy = 1 - dy;
    return dx * dx + dy * dy;
  };
  const visit = (cx, cy, x, y, best) => {
    cx = ((cx % G) + G) % G;
    cy = ((cy % G) + G) % G;
    for (let j = head[cy * G + cx]; j >= 0; j = next[j]) {
      const d = torus2(x, y, xs[j], ys[j]);
      if (d < best) best = d;
    }
    return best;
  };
  // Squared distance to the nearest existing point; gives up early once it drops to `floor` or below.
  const nearest = (x, y, count, floor) => {
    let best = Infinity;
    if (count < 48) {
      for (let j = 0; j < count; j++) {
        const d = torus2(x, y, xs[j], ys[j]);
        if (d < best) { best = d; if (best <= floor) return best; }
      }
      return best;
    }
    const cx = Math.min(G - 1, (x * G) | 0), cy = Math.min(G - 1, (y * G) | 0);
    const maxRing = Math.ceil(G / 2);
    for (let ring = 0; ring <= maxRing; ring++) {
      if (ring === 0) best = visit(cx, cy, x, y, best);
      else {
        for (let k = -ring; k <= ring; k++) {
          best = visit(cx + k, cy - ring, x, y, best);
          best = visit(cx + k, cy + ring, x, y, best);
        }
        for (let k = -ring + 1; k < ring; k++) {
          best = visit(cx - ring, cy + k, x, y, best);
          best = visit(cx + ring, cy + k, x, y, best);
        }
      }
      if (best <= floor) return best;
      const reach = ring * cs;
      if (best <= reach * reach) break;
    }
    return best;
  };
  for (let i = 0; i < n; i++) {
    let bx = rnd(), by = rnd(), bd = -1;
    if (i > 0) {
      bd = nearest(bx, by, i, -1);
      for (let t = 1; t < tries; t++) {
        const x = rnd(), y = rnd();
        const d = nearest(x, y, i, bd);
        if (d > bd) { bd = d; bx = x; by = y; }
      }
    }
    xs[i] = bx;
    ys[i] = by;
    const c = Math.min(G - 1, (by * G) | 0) * G + Math.min(G - 1, (bx * G) | 0);
    next[i] = head[c];
    head[c] = i;
  }
  return { xs, ys };
}

/** Growable Float32Array of instances. */
class InstanceList {
  constructor(capacity = 256) { this.data = new Float32Array(capacity * FPI); this.count = 0; }

  /** Adds one stamp: one instance per wrap-around copy, kept next to each other in draw order. */
  add(x, y, ex, ey, v) {
    const offs = wrapOffsets(x, y, ex, ey);
    if ((this.count + offs.length) * FPI > this.data.length) {
      const bigger = new Float32Array(Math.max(this.data.length * 2, (this.count + offs.length) * FPI));
      bigger.set(this.data.subarray(0, this.count * FPI));
      this.data = bigger;
    }
    for (const [dx, dy] of offs) {
      const o = this.count++ * FPI;
      this.data.set(v, o);
      this.data[o] = x + dx;
      this.data[o + 1] = y + dy;
    }
  }

  view() { return this.data.subarray(0, this.count * FPI); }
}

/**
 * The stamp's opacity at normalised distance d from its centre for a pixel of relative brightness h:
 * the CPU twin of the fragment shader (without the ragged outline).
 */
function maskAlpha(d, soft, priority, crisp, h) {
  const t = clamp((1 - d) / Math.max(soft, 1e-3), 0, 1);
  if (priority <= 0 && crisp <= 0) return t * t * (3 - 2 * t);
  const m = t * (1 + priority) - priority * (1 - h);
  const e = 0.5 + (0.1 - 0.5) * crisp;
  const s = clamp((m - (0.5 - e)) / (2 * e), 0, 1);
  return s * s * (3 - 2 * s);
}

/** Brightness range of the image (4th and 96th percentile of luminance), 0..1. */
function lumaRange(stats) {
  const hist = stats && stats.lumaHist;
  if (!hist) return [0.2, 0.8];
  let total = 0;
  for (let i = 0; i < 256; i++) total += hist[i];
  let lo = 0, hi = 255, acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= total * 0.04) { lo = i; break; } }
  acc = 0;
  for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= total * 0.04) { hi = i; break; } }
  if (hi - lo < 16) { const m = (hi + lo) / 2; lo = m - 8; hi = m + 8; }
  return [lo / 255, hi / 255];
}

const mirrorIndex = (i, n) => { const p = 2 * n; i = ((i % p) + p) % p; return i < n ? i : p - 1 - i; };

// ------------------------------------------------------------------------------------------------ per-image data
/**
 * Things derived from the image that every instance (the preview and the thumbnails) can share:
 * a premultiplied copy for images with transparency, the feature map, and small CPU copies.
 */
const CACHES = new WeakMap();
class ImageCache {
  static of(engine) {
    let c = CACHES.get(engine);
    if (!c) { c = new ImageCache(engine); CACHES.set(engine, c); }
    return c;
  }

  constructor(engine) {
    this.gl = engine.gl;
    this.users = 0;
    this.alphaCopy = null;
    this.alphaVersion = -1;
    this.shift = null;
    this.shiftVersion = -1;
    this.shiftTexture = null;
    this.infoCache = null;
    this.lumaCache = null;
  }

  retain() { this.users++; }

  release() {
    if (--this.users > 0) return;
    if (this.alphaCopy) this.alphaCopy.dispose();
    if (this.shift) this.shift.dispose();
    this.alphaCopy = this.shift = this.shiftTexture = this.infoCache = this.lumaCache = null;
    this.alphaVersion = this.shiftVersion = -1;
    this.users = 0;
  }

  _plainState() {
    const gl = this.gl;
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.colorMask(true, true, true, true);
  }

  /** The texture to stamp from. Images with transparency get a premultiplied copy, so their edges filter cleanly. */
  texture(source, ctx) {
    const gl = this.gl;
    if (!source.hasAlpha) {
      if (this.alphaCopy) { this.alphaCopy.dispose(); this.alphaCopy = null; this.alphaVersion = -1; }
      return source.texture;
    }
    if (!this.alphaCopy || this.alphaVersion !== source.version) {
      const w = source.width, h = source.height;
      if (!this.alphaCopy) this.alphaCopy = new Target(gl, { width: w, height: h, mips: true, min: gl.LINEAR_MIPMAP_LINEAR, wrap: gl.MIRRORED_REPEAT });
      else this.alphaCopy.resize(w, h);
      this._plainState();
      this.alphaCopy.bind();
      // Taken from the untouched upload: "flatten lighting" is thrown off by transparent areas.
      ctx.program(VS_FULLSCREEN, FS_PREMULTIPLY, 'stamps-premultiply').use().set({ uTex: source.original || source.texture });
      drawFullscreen(gl);
      this.alphaCopy.mipmap();
      const ext = gl.getExtension('EXT_texture_filter_anisotropic');
      if (ext) gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.alphaVersion = source.version;
    }
    return this.alphaCopy.texture;
  }

  /** The "which feature does this pixel belong to" map behind feature-aware edges. */
  shiftMap(source, texture, ctx) {
    const gl = this.gl;
    const k = Math.min(1, SHIFT_SIZE / Math.min(source.width, source.height));
    const w = Math.max(8, Math.round(source.width * k)), h = Math.max(8, Math.round(source.height * k));
    if (!this.shift || this.shiftVersion !== source.version || this.shiftTexture !== texture) {
      if (!this.shift) this.shift = new Target(gl, { width: w, height: h, mips: true, min: gl.LINEAR_MIPMAP_LINEAR, wrap: gl.MIRRORED_REPEAT });
      else this.shift.resize(w, h);
      const std = (source.stats && source.stats.std) || [0.15, 0.15, 0.15];
      const sigma = clamp(0.55 * (std[0] + std[1] + std[2]) / 3, 0.03, 0.2);
      this._plainState();
      this.shift.bind();
      ctx.program(VS_FULLSCREEN, FS_SHIFT, 'stamps-shift').use().set({
        uTex: texture, uTexel: [1 / w, 1 / h], uLod: Math.max(0, Math.log2(1 / k)), uRange: 1 / (2 * sigma * sigma),
      });
      drawFullscreen(gl);
      this.shift.mipmap();
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.shiftVersion = source.version;
      this.shiftTexture = texture;
    }
    return { texture: this.shift.texture, scale: [2 * SHIFT_TAPS * SHIFT_STRIDE / w, 2 * SHIFT_TAPS * SHIFT_STRIDE / h] };
  }

  /** Average colour of the opaque part, brightness range. */
  info(source) {
    if (this.infoCache && this.infoCache.version === source.version) return this.infoCache;
    const { data, width, height } = source.getPixels(48);
    let r = 0, g = 0, b = 0, a = 0;
    for (let i = 0; i < data.length; i += 4) {
      const w = data[i + 3] / 255;
      r += data[i] * w; g += data[i + 1] * w; b += data[i + 2] * w; a += w;
    }
    const k = a > 0 ? 1 / (a * 255) : 0;
    this.infoCache = {
      version: source.version,
      opaqueMean: a > 0 ? [r * k, g * k, b * k] : [0.5, 0.5, 0.5],
      coverage: a / (width * height),
      luma: lumaRange(source.stats),
    };
    return this.infoCache;
  }

  /** Small brightness copies of the image (bottom row first), halved in size from level to level. */
  luma(source) {
    if (this.lumaCache && this.lumaCache.version === source.version) return this.lumaCache;
    const short = Math.min(source.width, source.height), long = Math.max(source.width, source.height);
    const { data, width, height } = source.getPixels(Math.min(1024, Math.round(256 * long / short)));
    let w = width, h = height;
    let L = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const src = (h - 1 - y) * w * 4, dst = y * w;
      for (let x = 0; x < w; x++) {
        const i = src + x * 4;
        L[dst + x] = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      }
    }
    const levels = [{ data: L, w, h }];
    while (Math.min(w, h) >= 48) {
      const w2 = w >> 1, h2 = h >> 1, M = new Float32Array(w2 * h2);
      for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
        const i = 2 * y * w + 2 * x;
        M[y * w2 + x] = 0.25 * (L[i] + L[i + 1] + L[i + w] + L[i + w + 1]);
      }
      L = M; w = w2; h = h2;
      levels.push({ data: L, w, h });
    }
    this.lumaCache = { version: source.version, levels };
    return this.lumaCache;
  }
}

// ------------------------------------------------------------------------------------------------ instance
const GRID = 256;               // cells across the tile of the CPU-side sketch of the composite
const MATCH_CELLS = 320;        // most cells compared per candidate

class StampsInstance {
  constructor(engine) {
    const gl = engine.gl;
    this.gl = gl;
    this.engine = engine;
    this.images = ImageCache.of(engine);
    this.images.retain();
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.layers = [this._makeLayer(), this._makeLayer()];      // underlay, stamps
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.program = null;
    this.shared = null;
    this.bg = [0.5, 0.5, 0.5];
    this.bgHeight = 0.5;
    this.points = null;           // cached stamp positions: { seed, n, xs, ys }
  }

  _makeLayer() {
    const gl = this.gl;
    const vao = gl.createVertexArray(), buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(1 + i);
      gl.vertexAttribPointer(1 + i, 4, gl.FLOAT, false, FPI * 4, i * 16);
      gl.vertexAttribDivisor(1 + i, 1);
    }
    return { vao, buffer, count: 0, uniforms: {} };
  }

  _upload(layer, list, uniforms) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, layer.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, list.view(), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    layer.count = list.count;
    layer.uniforms = uniforms;
  }

  /** Stamp positions: the first `count` points of a progressive blue-noise sequence. */
  _positions(seed, count) {
    if (!this.points || this.points.seed !== seed || this.points.n < count) {
      const n = Math.min(MAX_STAMPS, Math.max(count, 64));
      this.points = { seed, n, ...scatter(n, mulberry32(seed ^ 0x51ed270b)) };
    }
    return this.points;
  }

  async update(params, ctx) {
    const source = ctx.source;
    this.program = null;
    if (!source) return;
    // Compiled off the main thread where the browser allows it, so the page never freezes on first use.
    const program = await ctx.programAsync(VS, FS, 'image-stamps');
    const t0 = performance.now();
    const info = this.images.info(source);
    const texture = this.images.texture(source, ctx);
    const whole = params.mode === 'whole';
    const seed = hash32(((params.seed | 0) + 0x5bd1e995) >>> 0);
    const aspect = source.aspect || 1;
    const Aw = aspect >= 1 ? aspect : 1, Ah = aspect >= 1 ? 1 : 1 / aspect;      // image size in short sides

    const detail = clamp(+params.detail || 1, 0.05, 16);
    const sizeVar = clamp(+params.sizeVar || 0, 0, 1);
    const spread = 1 + 1.2 * sizeVar;                                   // sizes run from 1/spread to spread
    const norm = sizeVar > 0 ? Math.sqrt((spread * spread - 1 / (spread * spread)) / (4 * Math.log(spread))) : 1;
    const maxRadius = whole ? 2 : 0.4 * detail;                         // a patch never spans more than the image
    const radius = Math.min(clamp(+params.size || 0.25, 0.005, 2) / 2, maxRadius);
    const spacing = clamp(+params.spacing || 0.5, 0.05, 8);
    const count = clamp(Math.round(1 / (spacing * 2 * radius) ** 2), 1, MAX_STAMPS);
    const colorVar = clamp(+params.colorVar || 0, 0, 1);
    const rotate = !!params.rotate, quarter = params.rotateSnap === 'quarter', flip = !!params.flip;

    const { xs, ys } = this._positions(seed, count);
    const tintOf = (i) => [
      1 + colorVar * 0.5 * (rnd01(seed, i, 5) - 0.5),
      colorVar * 0.5 * (rnd01(seed, i, 6) - 0.5),
      1 + colorVar * 0.4 * (rnd01(seed, i, 7) - 0.5),
    ];
    const angleOf = (i) => {
      if (!rotate) return 0;
      const u = rnd01(seed, i, 2);
      return quarter ? Math.floor(u * 4) * Math.PI / 2 : u * Math.PI * 2;
    };
    const flipOf = (i) => (flip && rnd01(seed, i, 3) < 0.5 ? -1 : 1);
    const sizeOf = (i) => Math.min(maxRadius, radius * (sizeVar > 0 ? Math.pow(spread, 2 * rnd01(seed, i, 1) - 1) / norm : 1));

    const stamps = new InstanceList(count * 2);
    const underlay = new InstanceList(64);
    const v = new Float32Array(FPI);
    const off = { uSnap: 0, uPriority: 0, uCrisp: 0, uKeepDark: 0, uIrregular: 0 };
    let stampUniforms, underlayUniforms = {}, shift = null, note = '';

    if (whole) {
      // ---------------------------------------------------------------- the whole image on every stamp
      const fade = clamp(+params.fade || 0, 0, 1);
      const hx = aspect >= 1 ? 1 : aspect, hy = aspect >= 1 ? 1 / aspect : 1;    // image half-size in radii
      const margin = 1.02;
      for (let i = 0; i < count; i++) {
        const r = sizeOf(i), ang = angleOf(i), f = flipOf(i), tint = tintOf(i);
        const ca = Math.abs(Math.cos(ang)), sa = Math.abs(Math.sin(ang));
        v[2] = r; v[3] = ang;
        v[4] = f * 0.5 / hx; v[5] = 0; v[6] = 0; v[7] = 0.5 / hy;
        v[8] = 0.5; v[9] = 0.5; v[10] = tint[0]; v[11] = tint[1];
        v[12] = tint[2]; v[13] = (i + 1) / count; v[14] = i + 1; v[15] = 0;
        stamps.add(xs[i], ys[i], (ca * hx + sa * hy) * r * margin, (sa * hx + ca * hy) * r * margin, v);
      }
      stampUniforms = {
        ...off, uQuad: [hx * margin, hy * margin], uRect: [hx, hy],
        uPower: clamp(2 / Math.max(fade, 0.01), 2, 24), uSoft: fade, uLevelMix: 0.5,
      };
      this.bg = params.bgMode === 'custom' ? hexToRgb(params.background) : info.opaqueMean.map(c => c * 0.42);
      this.bgHeight = 0;
    } else {
      // ---------------------------------------------------------------- patches of the image
      const soft = clamp(+params.soft, 0, 1);
      const irregular = clamp(+params.irregular || 0, 0, 1);
      const feature = clamp(+params.feature || 0, 0, 1);
      const match = clamp(+params.match || 0, 0, 1);
      const snap = params.dbgSnap !== undefined ? +params.dbgSnap : feature;
      const priority = params.dbgPrio !== undefined ? +params.dbgPrio : feature * 1.2;
      const crisp = params.dbgCrisp !== undefined ? +params.dbgCrisp : feature;
      const keepDark = params.featureKeep === 'dark' ? 1 : 0;
      if (snap > 0) shift = this.images.shiftMap(source, texture, ctx);

      // The two layers: the stamps themselves, and an underlay of larger patches beneath them.
      const edge = (softness, irr, sn, pr, cr) => {
        const ext = 1 + 0.42 * irr * 0.85 + 0.35 * sn + 0.02;            // quad half-size, in radii
        const N = 128, alpha = new Float32Array(N + 2), worst = new Float32Array(N + 2), weight = new Float32Array(N + 2);
        const inward = 0.42 * irr * 0.6;                                 // pessimistic: outline pushed inwards
        const half = 1 - softness * 0.5, width = Math.max(softness * 0.5, 0.18);
        for (let j = 0; j <= N; j++) {
          const d = j / N;
          alpha[j] = maskAlpha(d, softness, pr, cr, 0.5);
          worst[j] = maskAlpha(d + inward, softness, pr, cr, 0.15);
          weight[j] = Math.max(d < half ? 0.12 : 0, Math.exp(-(((d - half) / width) ** 2)));
        }
        return { ext, alpha, worst, weight, N, uniforms: { uQuad: [ext, ext], uSoft: softness, uIrregular: irr, uSnap: sn, uPriority: pr, uCrisp: cr, uKeepDark: keepDark } };
      };
      const top = edge(soft, irregular, snap, priority, crisp);
      const base = edge(0.4, Math.min(irregular, 0.35), snap * 0.5, priority * 0.5, crisp * 0.5);

      const G = GRID;
      const wrapG = (c) => ((c % G) + G) % G;

      // 1. How much of the tile do the stamps leave uncovered? (pessimistic estimate)
      const T = new Float32Array(G * G).fill(1);
      const radii = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        const r = radii[i] = sizeOf(i);
        const R = r * G, x0 = xs[i] * G - 0.5, y0 = ys[i] * G - 0.5, inv = top.N / R;
        for (let cy = Math.ceil(y0 - R); cy <= y0 + R; cy++) {
          const dy = cy - y0, row = wrapG(cy) * G, half = Math.sqrt(Math.max(0, R * R - dy * dy));
          for (let cx = Math.ceil(x0 - half); cx <= x0 + half; cx++) {
            const dx = cx - x0;
            T[row + wrapG(cx)] *= 1 - top.worst[(Math.sqrt(dx * dx + dy * dy) * inv) | 0];
          }
        }
      }

      // 2. Underlay: a staggered, jittered grid of large patches. Keep the ones that would show somewhere.
      const uRadius = clamp(Math.max(radius * 1.6, 0.16), 0.02, 0.3 * detail);
      const pitch = uRadius * 0.85;
      const cols = Math.max(2, Math.ceil(1 / pitch)), rows = Math.max(2, 2 * Math.ceil(0.5 / (pitch * 0.866)));
      const order = [];
      for (let k = 0; k < cols * rows; k++) order.push(k);
      const shuffle = mulberry32(seed ^ 0x2545f491);
      for (let k = order.length - 1; k > 0; k--) {
        const j = (shuffle() * (k + 1)) | 0;
        const tmp = order[k]; order[k] = order[j]; order[j] = tmp;
      }
      const list = [];                                                    // every stamp in draw order
      for (const k of order) {
        const id = 100000 + k;
        const cx = k % cols, cy = (k / cols) | 0;
        const x = ((cx + (cy & 1) * 0.5 + 0.25 + 0.24 * (rnd01(seed, id, 0) - 0.5)) / cols) % 1;
        const y = ((cy + 0.5 + 0.24 * (rnd01(seed, id, 4) - 0.5)) / rows) % 1;
        const R = uRadius * base.ext * G, x0 = x * G - 0.5, y0 = y * G - 0.5;
        let visible = false;
        for (let gy = Math.ceil(y0 - R); gy <= y0 + R && !visible; gy++) {
          const dy = gy - y0, row = wrapG(gy) * G, half = Math.sqrt(Math.max(0, R * R - dy * dy));
          for (let gx = Math.ceil(x0 - half); gx <= x0 + half; gx++) {
            if (T[row + wrapG(gx)] > 0.015) { visible = true; break; }
          }
        }
        if (visible) list.push({ id, x, y, r: uRadius, layer: base, out: underlay, u: rnd01(seed, id, 8), v: rnd01(seed, id, 9) });
      }
      const kept = list.length;
      const ou = rnd01(seed, 0, 20), ov = rnd01(seed, 0, 21);
      for (let i = 0; i < count; i++) list.push({ id: i, x: xs[i], y: ys[i], r: radii[i], layer: top, out: stamps, u: -1, v: -1 });

      // 3. Choose what every stamp shows. With "match neighbours" each stamp tries several places in the image
      //    and keeps the one that agrees best with what is already underneath, in a small sketch of the tile.
      const tries = match > 0 ? Math.round(2 + match * 30) : 1;
      const lum = match > 0 ? this.images.luma(source) : null;
      let lv = null, kpx = 1;
      if (lum) {
        let best = Infinity;
        for (const l of lum.levels) {
          const e = Math.abs(Math.log(Math.min(l.w, l.h) / (detail * G)));
          if (e < best) { best = e; lv = l; }
        }
        kpx = Math.min(lv.w, lv.h) / (detail * G);                       // image pixels (of that level) per cell
      }
      const C = lum ? new Float32Array(G * G) : null, Wc = lum ? new Float32Array(G * G) : null;
      let cap = 4096;
      let cIdx = new Int32Array(cap), cOx = new Int16Array(cap), cOy = new Int16Array(cap), cA = new Float32Array(cap);
      const mOff = new Int32Array(MATCH_CELLS), mOx = new Int16Array(MATCH_CELLS), mOy = new Int16Array(MATCH_CELLS);
      const mW = new Float32Array(MATCH_CELLS), mC = new Float32Array(MATCH_CELLS);
      let evals = 0;

      for (let n = 0; n < list.length; n++) {
        const st = list[n], r = st.r, id = st.id, layer = st.layer;
        const ang = angleOf(id), f = flipOf(id), tint = tintOf(id);
        const cs = Math.cos(ang), sn = Math.sin(ang);
        // Where the centre may go so that the stamp stays inside the image (as far as it can).
        const rho = r * layer.ext / detail;
        const lx = Math.min(rho, 0.35 * Aw), ly = Math.min(rho, 0.35 * Ah);
        let u, w, gain = 1;

        if (!lum) {
          const u01 = st.u >= 0 ? st.u : (ou + (id + 1) * R2A) % 1, v01 = st.v >= 0 ? st.v : (ov + (id + 1) * R2B) % 1;
          u = (lx + u01 * (Aw - 2 * lx)) / Aw;
          w = (ly + v01 * (Ah - 2 * ly)) / Ah;
        } else {
          const S = lv.data, Wl = lv.w, Hl = lv.h;
          const m00 = cs * f * kpx, m01 = -sn * kpx, m10 = sn * f * kpx, m11 = cs * kpx;
          // Cells under the stamp: where they are in the sketch, and which image pixel lands on them.
          const R = r * G, x0 = st.x * G - 0.5, y0 = st.y * G - 0.5, inv = layer.N / R;
          const need = Math.ceil((2 * R + 3) * (2 * R + 3));
          if (need > cap) {
            cap = need;
            cIdx = new Int32Array(cap); cOx = new Int16Array(cap); cOy = new Int16Array(cap); cA = new Float32Array(cap);
          }
          let nc = 0, nm = 0, seen = 0, wsum = 0;
          for (let cy = Math.ceil(y0 - R); cy <= y0 + R; cy++) {
            const dy = cy - y0, row = wrapG(cy) * G, half = Math.sqrt(Math.max(0, R * R - dy * dy));
            for (let cx = Math.ceil(x0 - half); cx <= x0 + half; cx++) {
              const dx = cx - x0, j = (Math.sqrt(dx * dx + dy * dy) * inv) | 0;
              const a = layer.alpha[j];
              if (a <= 0) continue;
              const idx = row + wrapG(cx);
              const ox = Math.round(m00 * dx + m01 * dy), oy = Math.round(m10 * dx + m11 * dy);
              cIdx[nc] = idx; cOx[nc] = ox; cOy[nc] = oy; cA[nc] = a; nc++;
              const wm = layer.weight[j] * Wc[idx];
              if (wm > 0.02) {
                // Reservoir sampling keeps an even random subset when the stamp covers many cells.
                let slot = nm;
                if (nm < MATCH_CELLS) nm++;
                else { slot = (rnd01(seed, id, 1000 + seen) * (seen + 1)) | 0; if (slot >= MATCH_CELLS) slot = -1; }
                seen++;
                if (slot >= 0) { mOx[slot] = ox; mOy[slot] = oy; mOff[slot] = oy * Wl + ox; mW[slot] = wm; mC[slot] = C[idx]; }
              }
            }
          }
          for (let j = 0; j < nm; j++) wsum += mW[j];

          // Candidate centres, in pixels of the small image.
          const reach = Math.ceil(R * kpx) + 2;
          const loX = Math.round(lx / Aw * Wl), hiX = Math.max(loX, Wl - 1 - loX);
          const loY = Math.round(ly / Ah * Hl), hiY = Math.max(loY, Hl - 1 - loY);
          const score = (px, py, limit) => {
            let e = 0;
            evals++;
            if (px >= reach && py >= reach && px < Wl - reach && py < Hl - reach) {
              const b = py * Wl + px;
              for (let j = 0; j < nm; j++) { const d = S[b + mOff[j]] - mC[j]; e += mW[j] * d * d; if (e > limit) break; }
            } else {
              for (let j = 0; j < nm; j++) {
                const d = S[mirrorIndex(py + mOy[j], Hl) * Wl + mirrorIndex(px + mOx[j], Wl)] - mC[j];
                e += mW[j] * d * d;
                if (e > limit) break;
              }
            }
            return e;
          };
          let bx = 0, by = 0, be = Infinity;
          const K = wsum > 1 ? tries : 1;
          for (let k = 0; k < K; k++) {
            const q = st.u >= 0 ? 7919 + id * 37 + k : id * tries + k;
            const px = loX + Math.min(hiX - loX, (((ou + (q + 1) * R2A) % 1) * (hiX - loX + 1)) | 0);
            const py = loY + Math.min(hiY - loY, (((ov + (q + 1) * R2B) % 1) * (hiY - loY + 1)) | 0);
            const e = K > 1 ? score(px, py, be) : 0;
            if (e < be) { be = e; bx = px; by = py; }
          }
          if (K > 1) {
            for (const step of [3, 1]) {
              let moved = true;
              for (let pass = 0; pass < 2 && moved; pass++) {
                moved = false;
                const sx = bx, sy = by;
                for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                  if (!dx && !dy) continue;
                  const px = clamp(sx + dx * step, loX, hiX), py = clamp(sy + dy * step, loY, hiY);
                  const e = score(px, py, be);
                  if (e < be) { be = e; bx = px; by = py; moved = true; }
                }
              }
            }
          }
          u = (bx + 0.5) / Wl;
          w = (by + 0.5) / Hl;

          // Nudge the brightness towards what is already there, then add the stamp to the sketch.
          const inside = bx >= reach && by >= reach && bx < Wl - reach && by < Hl - reach;
          const b = by * Wl + bx;
          if (wsum > 1) {
            let sc = 0, ss = 0;
            for (let j = 0; j < nm; j++) {
              const s = inside ? S[b + mOff[j]] : S[mirrorIndex(by + mOy[j], Hl) * Wl + mirrorIndex(bx + mOx[j], Wl)];
              sc += mW[j] * mC[j]; ss += mW[j] * s;
            }
            if (ss > 1e-4) gain = 1 + (clamp(sc / ss, 0.8, 1.25) - 1) * 0.7 * match;
          }
          for (let j = 0; j < nc; j++) {
            const s = inside ? S[b + cOy[j] * Wl + cOx[j]] : S[mirrorIndex(by + cOy[j], Hl) * Wl + mirrorIndex(bx + cOx[j], Wl)];
            const a = cA[j], idx = cIdx[j];
            C[idx] += (s * gain - C[idx]) * a;
            Wc[idx] += (1 - Wc[idx]) * a;
          }
        }

        const k = r / detail;
        v[2] = r; v[3] = 0;
        v[4] = k * cs * f / Aw; v[5] = k * sn * f / Ah; v[6] = -k * sn / Aw; v[7] = k * cs / Ah;
        v[8] = u; v[9] = w; v[10] = tint[0] * gain; v[11] = tint[1];
        v[12] = tint[2]; v[13] = 0; v[14] = id + 1; v[15] = 0;
        st.out.add(st.x, st.y, r * layer.ext, r * layer.ext, v);
      }
      note = `underlay ${kept}/${cols * rows} (${underlay.count} instances), ${tries} tries, ${evals} comparisons`;

      const common = { uRect: [1, 1], uPower: 2, uLevelMix: 0 };
      stampUniforms = { ...common, ...top.uniforms };
      underlayUniforms = { ...common, ...base.uniforms };
      const mean = source.hasAlpha ? info.opaqueMean : ((source.stats && source.stats.mean) || [0.5, 0.5, 0.5]);
      this.bg = [mean[0], mean[1], mean[2]];
      this.bgHeight = 0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2];
    }

    const short = Math.min(source.width, source.height);
    this.shared = {
      uTex: texture,
      uShift: shift ? shift.texture : texture,
      uShiftScale: shift ? shift.scale : [0, 0],
      uTexSize: [source.width, source.height],
      uLuma: [info.luma[0], 1 / Math.max(0.05, info.luma[1] - info.luma[0])],
      uFeatLod: Math.max(0, Math.log2(short / 256)),
    };
    this._upload(this.layers[0], underlay, underlayUniforms);
    this._upload(this.layers[1], stamps, stampUniforms);
    this.program = program;
    if (params.debug) {
      const gl = this.gl, dbg = gl.getExtension('WEBGL_debug_renderer_info');
      console.warn(`stamps: ${count} stamps (${stamps.count} instances), ${note}, update ${(performance.now() - t0).toFixed(1)} ms, ${dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ''}`);
    }
  }

  render(rc) {
    const gl = rc.gl;
    gl.clearBufferfv(gl.COLOR, 0, [this.bg[0], this.bg[1], this.bg[2], 1]);
    gl.clearBufferfv(gl.COLOR, 1, [this.bgHeight, this.bgHeight, this.bgHeight, 1]);
    if (!this.program) return;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);                        // premultiplied "over"
    this.program.use().set({ uView: rc.view, ...this.shared });
    for (const layer of this.layers) {
      if (!layer.count) continue;
      this.program.set(layer.uniforms);
      gl.bindVertexArray(layer.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, layer.count);
    }
    gl.bindVertexArray(null);
  }

  dispose() {
    const gl = this.gl;
    for (const layer of this.layers) { gl.deleteBuffer(layer.buffer); gl.deleteVertexArray(layer.vao); }
    gl.deleteBuffer(this.quad);
    this.images.release();
    this.program = null;
    this.points = null;
  }
}

// ------------------------------------------------------------------------------------------------ definition
const patch = p => p.mode !== 'whole';
const whole = p => p.mode === 'whole';

export default {
  id: 'image-stamps',
  name: 'Stamps',
  kind: 'image',
  description: 'Soft-edged pieces of your image, stamped all over the tile and wrapped around its edges.',
  params: [
    {
      id: 'mode', label: 'Each stamp shows', type: 'select', default: 'patch',
      options: [{ value: 'patch', label: 'A patch of the image' }, { value: 'whole', label: 'The whole image (cut-outs)' }],
      hint: 'Use "the whole image" to scatter a cut-out such as a leaf or a pebble with a transparent background.',
    },
    { id: 'size', label: 'Stamp size', type: 'range', min: 0.03, max: 0.8, step: 0.01, default: 0.25, hint: 'Width of one stamp as a fraction of the tile.' },
    { id: 'spacing', label: 'Spacing', type: 'range', min: 0.25, max: 2, step: 0.05, default: 0.5, hint: 'Distance between stamps relative to their size. Lower packs in more stamps with more overlap.' },
    { id: 'sizeVar', label: 'Size variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'detail', label: 'Detail scale', type: 'range', min: 0.25, max: 4, step: 0.05, default: 1, show: patch, hint: 'How large the details of the image appear. At 1 the short side of the image is as wide as the tile.' },
    { id: 'match', label: 'Match neighbours', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: patch, hint: 'Tries several places in the image for every stamp and keeps the one that blends in best. 0 picks at random.' },

    { type: 'group', label: 'Edges', show: patch },
    { id: 'soft', label: 'Edge softness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: patch, hint: 'How much of each stamp fades out towards its edge.' },
    { id: 'irregular', label: 'Irregular outline', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, show: patch, hint: '0 gives round stamps. Higher values give every stamp its own ragged outline.' },
    { id: 'feature', label: 'Feature-aware edges', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: patch, hint: 'Keeps details whole and lets them poke through the fade instead of ghosting. 0 is a plain fade.' },
    {
      id: 'featureKeep', label: 'Details to keep', type: 'select', default: 'bright', show: p => patch(p) && p.feature > 0,
      options: [{ value: 'bright', label: 'Bright ones' }, { value: 'dark', label: 'Dark ones' }],
    },

    { type: 'group', label: 'Variation' },
    { id: 'rotate', label: 'Random rotation', type: 'toggle', default: false },
    {
      id: 'rotateSnap', label: 'Rotation steps', type: 'select', default: 'free', show: p => p.rotate,
      options: [{ value: 'free', label: 'Any angle' }, { value: 'quarter', label: '90 degree steps' }],
    },
    { id: 'flip', label: 'Random flip', type: 'toggle', default: false },
    { id: 'colorVar', label: 'Colour variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0, hint: 'Gives every stamp a slightly different brightness and hue.' },

    { type: 'group', label: 'Cut-outs', show: whole },
    { id: 'fade', label: 'Edge fade', type: 'range', min: 0, max: 1, step: 0.01, default: 0, show: whole, hint: 'Fades each stamp towards the border of the image. Leave at 0 for cut-outs with a transparent background.' },
    {
      id: 'bgMode', label: 'Background', type: 'select', default: 'auto', show: whole,
      options: [{ value: 'auto', label: 'Dark tone of the image' }, { value: 'custom', label: 'Pick a colour' }],
    },
    { id: 'background', label: 'Background colour', type: 'color', default: '#2b2f2a', show: p => whole(p) && p.bgMode === 'custom' },

    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Stamps', params: {} },
    { name: 'Stamps, rotated', params: { rotate: true, flip: true } },
    { name: 'Large soft patches', params: { size: 0.6, soft: 0.9, irregular: 0.4, sizeVar: 0.15 } },
    { name: 'Fine mix', params: { size: 0.07, rotate: true, flip: true } },
    { name: 'Scatter cut-outs', params: { mode: 'whole', size: 0.22, spacing: 0.45, sizeVar: 0.4, rotate: true, flip: true, colorVar: 0.3 } },
  ],
  create: engine => new StampsInstance(engine),
};
