/* Tileable Art: stochastic tiling whose result itself tiles.
 *
 * The technique of Heitz & Neyret 2018 ("High-Performance By-Example Noise using a Histogram-Preserving
 * Blending Operator") and Deliot & Heitz 2019 ("Procedural Stochastic Textures by Tiling and Blending"):
 * cover the plane with cells, show a randomly chosen piece of the image in each one and blend neighbouring
 * pieces so that contrast survives. Two things differ from the papers:
 *
 *   1. The cells repeat on the unit tile. The papers' skewed simplex grid does not fit a square, so the
 *      triangle lattice here is made of rows of height 1/M and columns of width 1/N with every other row
 *      shifted half a column (M even, as close to equilateral as whole numbers allow). Vertex ids are wrapped
 *      before they are hashed, so the random piece of a vertex is the same on both sides of the tile edge.
 *   2. Every piece is addressed relative to its own vertex (source uv = centre + M * (uv - vertex)), which makes
 *      rotation, scale variation and any "detail scale" possible without breaking the repeat.
 *
 * Histogram-preserving blending: each decorrelated colour channel (PCA of the image's colours) is pushed through
 * a table T that makes its histogram Gaussian, the pieces are blended there with the variance-preserving formula
 * sum(w z) / sqrt(sum(w^2)), and the result goes back through the inverse table. The tables are built on the CPU
 * in prepare() and are small float textures.
 */
import { defineShaderGenerator } from '../engine/shadergen.js';
import { makeTexture } from '../engine/gl.js';

const FWD_N = 1024;        // segments of the Gaussianising table (per channel, across the channel's value range)
const INV_N = 4096;        // segments of the inverse table (per channel, across the channel's range of z)
const INV_W = 1024;        // the inverse table is stored INV_W texels wide: INV_N / INV_W rows per channel
const INV_ROWS = INV_N / INV_W;
const REGULARISE = 0.1;    // share of a plain "subtract mean, divide by deviation" map mixed into T (see buildTables)
const SAMPLE_DIM = 1024;   // the image is read back at this size (longest side) to measure its colours

const LAYOUTS = ['triangles', 'voronoi', 'squares'];
const BLENDS = ['histogram', 'variance', 'linear'];

// ------------------------------------------------------------------------------------------------ tables (CPU)

/** Inverse of the standard normal CDF (Acklam's rational approximation, relative error about 1e-9). */
function inverseNormalCdf(p) {
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const tail = q => (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  if (p < 0.02425) return tail(Math.sqrt(-2 * Math.log(p)));
  if (p > 1 - 0.02425) return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Eigenvectors of a symmetric 3x3 matrix (row-major array of 9) by Jacobi rotations, largest eigenvalue first. */
function eigenSymmetric3(m) {
  const a = [[m[0], m[1], m[2]], [m[3], m[4], m[5]], [m[6], m[7], m[8]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 32; sweep++) {
    if (Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]) < 1e-15) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const x = a[k][p], y = a[k][q]; a[k][p] = c * x - s * y; a[k][q] = s * x + c * y; }
      for (let k = 0; k < 3; k++) { const x = a[p][k], y = a[q][k]; a[p][k] = c * x - s * y; a[q][k] = s * x + c * y; }
      for (let k = 0; k < 3; k++) { const x = v[k][p], y = v[k][q]; v[k][p] = c * x - s * y; v[k][q] = s * x + c * y; }
    }
  }
  return [0, 1, 2]
    .map(i => ({ value: Math.max(0, a[i][i]), vector: [v[0][i], v[1][i], v[2][i]] }))
    .sort((x, y) => y.value - x.value);
}

/**
 * Measure the image and build, for each of its three decorrelated colour channels:
 *   fwd: T at FWD_N + 1 evenly spaced values of the channel (stored as pairs so one texel fetch interpolates)
 *   inv: the inverse of T at INV_N + 1 evenly spaced values of z
 * plus the matrices between RGB and the decorrelated, 0..1 normalised channels.
 *
 * T is not the pure Gaussianising map inverseNormalCdf(CDF(x)): a small share of the plain linear map
 * (x - mean) / deviation is mixed in. That keeps T strictly increasing, so colours come back exactly where a
 * single piece is shown, and it bounds the slope of the inverse where the histogram has gaps (two-tone images),
 * which would otherwise turn every soft edge in a blend zone into a hard one.
 */
function buildTables(source) {
  const { data, width, height } = source.getPixels(SAMPLE_DIM);
  const stride = width * height > 300000 ? 2 : 1;          // a quarter of a megapixel is plenty for histograms

  let n = 0, sr = 0, sg = 0, sb = 0, rr = 0, rg = 0, rb = 0, gg = 0, gb = 0, bb = 0;
  for (let y = 0; y < height; y += stride) {
    for (let x = 0, i = y * width * 4; x < width; x += stride, i += 4 * stride) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      sr += r; sg += g; sb += b;
      rr += r * r; rg += r * g; rb += r * b; gg += g * g; gb += g * b; bb += b * b;
      n++;
    }
  }
  const mr = sr / n, mg = sg / n, mb = sb / n, k = 1 / (255 * 255);
  const cov = [
    (rr / n - mr * mr) * k, (rg / n - mr * mg) * k, (rb / n - mr * mb) * k,
    (rg / n - mr * mg) * k, (gg / n - mg * mg) * k, (gb / n - mg * mb) * k,
    (rb / n - mr * mb) * k, (gb / n - mg * mb) * k, (bb / n - mb * mb) * k,
  ];
  const axes = eigenSymmetric3(cov);
  const mean = [mr / 255, mg / 255, mb / 255];

  const fwd = new Float32Array(FWD_N * 3 * 2);
  const inv = new Float32Array(INV_N * 3 * 2);
  const lo = [0, 0, 0], range = [1, 1, 1], zMin = [0, 0, 0], zScale = [1, 1, 1];
  const proj = new Float32Array(n);
  const hist = new Uint32Array(FWD_N);
  const T = new Float64Array(FWD_N + 1), Q = new Float64Array(INV_N + 1);

  for (let c = 0; c < 3; c++) {
    const e = axes[c].vector, ex = e[0] / 255, ey = e[1] / 255, ez = e[2] / 255;
    let min = Infinity, max = -Infinity, j = 0;
    for (let y = 0; y < height; y += stride) {
      for (let x = 0, i = y * width * 4; x < width; x += stride, i += 4 * stride) {
        const p = ex * data[i] + ey * data[i + 1] + ez * data[i + 2];
        proj[j++] = p;
        if (p < min) min = p;
        if (p > max) max = p;
      }
    }
    const mu = e[0] * mean[0] + e[1] * mean[1] + e[2] * mean[2];
    const sigma = Math.sqrt(axes[c].value);
    if (!(max - min > 1e-5) || !(sigma > 1e-6)) {
      // A channel that never varies (grey images have two of them): T is 0 and its inverse returns the value.
      lo[c] = mu - 0.5e-3; range[c] = 1e-3; zMin[c] = -1; zScale[c] = INV_N / 2;
      for (let i = 0; i < FWD_N * 2; i++) fwd[c * FWD_N * 2 + i] = 0;
      for (let i = 0; i < INV_N * 2; i++) inv[c * INV_N * 2 + i] = 0.5;
      continue;
    }
    lo[c] = min; range[c] = max - min;
    hist.fill(0);
    const toBin = FWD_N / range[c];
    for (let i = 0; i < n; i++) hist[Math.min(FWD_N - 1, Math.floor((proj[i] - min) * toBin))]++;

    // T at the FWD_N + 1 bin edges.
    const pMin = 0.5 / n;
    let cum = 0;
    for (let i = 0; i <= FWD_N; i++) {
      const cdf = Math.min(1 - pMin, Math.max(pMin, cum / n));
      const x = min + range[c] * i / FWD_N;
      T[i] = (1 - REGULARISE) * inverseNormalCdf(cdf) + REGULARISE * (x - mu) / sigma;
      if (i < FWD_N) cum += hist[i];
    }
    for (let i = 0; i < FWD_N; i++) { fwd[(c * FWD_N + i) * 2] = T[i]; fwd[(c * FWD_N + i) * 2 + 1] = T[i + 1]; }

    // Its inverse, sampled evenly in z. T is strictly increasing, so one sweep finds every bracket.
    const z0 = T[0], z1 = T[FWD_N];
    zMin[c] = z0; zScale[c] = INV_N / (z1 - z0);
    for (let i = 0, s = 0; i <= INV_N; i++) {
      const z = z0 + (z1 - z0) * i / INV_N;
      while (s < FWD_N - 1 && T[s + 1] < z) s++;
      Q[i] = Math.min(1, Math.max(0, (s + (z - T[s]) / (T[s + 1] - T[s])) / FWD_N));
    }
    for (let i = 0; i < INV_N; i++) { inv[(c * INV_N + i) * 2] = Q[i]; inv[(c * INV_N + i) * 2 + 1] = Q[i + 1]; }
  }

  const E = axes.map(a => a.vector);
  return {
    fwd, inv, zMin, zScale,
    // q = toQ * rgb + toQOff (each channel 0..1 across its own range); mat3 uniforms are column-major.
    toQ: [0, 1, 2].flatMap(col => [0, 1, 2].map(c => E[c][col] / range[c])),
    toQOff: [0, 1, 2].map(c => -lo[c] / range[c]),
    // rgb = toRgb * q + toRgbOff
    toRgb: [0, 1, 2].flatMap(c => [0, 1, 2].map(row => E[c][row] * range[c])),
    toRgbOff: [0, 1, 2].map(row => E[0][row] * lo[0] + E[1][row] * lo[1] + E[2][row] * lo[2]),
  };
}

/** Tables are shared by every instance (live preview, thumbnails) and rebuilt only when the image changes. */
const tableCache = new WeakMap();
function tablesFor(source) {
  let entry = tableCache.get(source);
  if (!entry || entry.version !== source.version) {
    entry = { version: source.version, tables: buildTables(source) };
    tableCache.set(source, entry);
  }
  return entry.tables;
}

function freeTextures(gl, state) {
  if (state.fwdTex) gl.deleteTexture(state.fwdTex);
  if (state.invTex) gl.deleteTexture(state.invTex);
  state.fwdTex = state.invTex = null;
}

// ------------------------------------------------------------------------------------------------ layout (CPU)

/** Everything about the cell layout that the shader needs as plain numbers. */
function layoutUniforms(p, source) {
  const n = Math.max(2, Math.round(p.cells));
  const sharp = Math.min(1, Math.max(0, +p.sharp || 0));
  const gamma = Math.pow(2, 4 * sharp);                     // 1 .. 16
  const irregular = Math.min(1, Math.max(0, +p.irregular || 0));
  const warp = irregular * 0.3 / n;                          // tile units
  let grid, radius, feather = 1, jitter = 0;
  if (p.layout === 'voronoi') {
    grid = [n, n];
    feather = 0.5 * Math.pow(2, -3.3 * sharp);               // 0.5 .. 0.05 cells
    jitter = 0.5 + 0.4 * irregular;
    radius = (0.5 + 0.3 * jitter + 0.5 * feather) / n;
  } else if (p.layout === 'squares') {
    grid = [n, n];
    feather = Math.pow(2, -4 * sharp);                       // 1 .. 0.06 cells
    radius = (0.55 + 0.4 * feather) / n;
  } else {
    // Even number of rows nearest to n * 2 / sqrt(3): the triangles come out close to equilateral.
    const m = Math.max(2, 2 * Math.round(n / Math.sqrt(3)));
    grid = [n, m];
    const reach = Math.max(1 / n, Math.hypot(0.5 / n, 1 / m));
    radius = reach * (0.5 + 0.5 / gamma);
  }
  radius += warp;
  // Mip level at which one texel of the image is as large as a piece's reach when the detail scale is 1.
  const shortSide = source ? Math.min(source.width, source.height) : 1024;
  return {
    uGrid: grid, uGamma: gamma, uFeather: feather, uJitter: jitter, uWarp: warp, uRadius: radius,
    uLod: Math.log2(Math.max(1, radius * shortSide)) + (+p.lodBias || 0),   // DEV lodBias
  };
}

// ------------------------------------------------------------------------------------------------ shader

const GLSL = /* glsl */`
#include <hash>
#include <noise>

uniform vec2 uGrid;        // lattice columns and rows across the tile (whole numbers)
uniform float uGamma;      // triangles: exponent on the barycentric weights
uniform float uFeather;    // Voronoi and squares: width of the blend band, in cells
uniform float uJitter;     // Voronoi: how far the seeds stray from their cell centres
uniform float uWarp;       // how far the cell borders wander, in tile units
uniform float uRadius;     // how far a piece reaches from its centre, in tile units
uniform float uLod;        // mip level of the image at which one texel is about as large as a piece's reach

#if BLEND == 0
uniform sampler2D uFwd;    // T: texel (i, channel).rg = T at points i and i + 1
uniform sampler2D uInv;    // inverse of T, same packing, ${INV_ROWS} rows per channel
uniform mat3 uToQ;         // rgb -> decorrelated channels, each 0..1 across its own range
uniform vec3 uToQOff;
uniform mat3 uToRgb;
uniform vec3 uToRgbOff;
uniform vec3 uZMin;        // the inverse table starts at this z ...
uniform vec3 uZScale;      // ... and has this many segments per unit of z

vec3 gaussianise(vec3 c) {
  vec3 t = clamp(uToQ * c + uToQOff, 0.0, 1.0) * ${FWD_N}.0;
  vec3 i = min(floor(t), ${FWD_N - 1}.0);
  vec3 f = t - i;
  vec2 a = texelFetch(uFwd, ivec2(int(i.x), 0), 0).rg;
  vec2 b = texelFetch(uFwd, ivec2(int(i.y), 1), 0).rg;
  vec2 d = texelFetch(uFwd, ivec2(int(i.z), 2), 0).rg;
  return vec3(mix(a.x, a.y, f.x), mix(b.x, b.y, f.y), mix(d.x, d.y, f.z));
}

vec3 degaussianise(vec3 z) {
  vec3 t = clamp((z - uZMin) * uZScale, 0.0, ${INV_N}.0);
  vec3 i = min(floor(t), ${INV_N - 1}.0);
  vec3 f = t - i;
  ivec3 k = ivec3(i);
  vec2 a = texelFetch(uInv, ivec2(k.x % ${INV_W}, k.x / ${INV_W}), 0).rg;
  vec2 b = texelFetch(uInv, ivec2(k.y % ${INV_W}, ${INV_ROWS} + k.y / ${INV_W}), 0).rg;
  vec2 d = texelFetch(uInv, ivec2(k.z % ${INV_W}, ${2 * INV_ROWS} + k.z / ${INV_W}), 0).rg;
  return uToRgb * vec3(mix(a.x, a.y, f.x), mix(b.x, b.y, f.y), mix(d.x, d.y, f.z)) + uToRgbOff;
}
#endif

struct Mix { vec3 sum; float w; float w2; };

// Add the piece of the image that belongs to lattice vertex 'id' (its centre sits at 'centre', tile units).
void addPiece(inout Mix mx, ivec2 id, vec2 centre, float w, vec2 uv) {
  if (w < 1e-4) return;
  uint h = cellHash(id, ivec2(uGrid + 0.5), floatBitsToUint(u_seed));
  uint h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);

  // Size of the image's features in this piece, then the piece's reach in source uv.
  float zoom = u_scale * pow(1.0 + u_scalevar, hashf(h4) * 2.0 - 1.0);
  vec2 aspect = sourceScale();
  vec2 reach = uRadius / zoom * aspect;
  // Where in the image the piece is taken from. Small pieces stay clear of the image edges (no mirrored
  // content); pieces too large for that roam further, up to anywhere on the mirrored plane.
  vec2 roam = mix(0.5 - reach, mix(vec2(0.25), vec2(1.0), clamp((reach - 0.25) * 4.0, 0.0, 1.0)), step(0.25, reach));
  vec2 from = 0.5 + (vec2(hashf(h), hashf(h2)) * 2.0 - 1.0) * roam;

  mat2 m = mat2(1.0 / zoom);
#if !DEV_NOROT
  if (u_rotate > 0.5) {
    float r = hashf(h3);
    m = rot2(u_snap == 1 ? floor(r * 4.0) * (0.5 * PI) : r * TAU) * (1.0 / zoom);
  }
#endif
  // Derivatives of the un-randomised coordinate: mip selection stays continuous across cell borders.
  vec2 suv = from + (m * (uv - centre)) * aspect;
  vec3 c = textureGrad(uSource, suv, (m * vec2(uPixel, 0.0)) * aspect, (m * vec2(0.0, uPixel)) * aspect).rgb;
#if !DEV_NOBAL
  if (u_balance > 0.0) {
    // The image blurred to about the size of a piece tells how bright this corner of it is; divide that out
    // so that every piece ends up with the average brightness and colour of the whole image.
    vec3 low = max(textureLod(uSource, suv, uLod - log2(zoom)).rgb, vec3(4.0 / 255.0));
    c *= mix(vec3(1.0), clamp(uSourceMean / low, 0.33, 3.0), u_balance);
  }
#endif
#if DEV_CELLS
  mx.sum += w * vec3(hashf(h), hashf(h2), hashf(h3));
#elif BLEND == 0
  mx.sum += w * gaussianise(c);
#elif BLEND == 1
  mx.sum += w * (c - uSourceMean);
#else
  mx.sum += w * c;
#endif
  mx.w += w;
  mx.w2 += w * w;
}

vec3 resolve(Mix mx) {
#if DEV_CELLS
  return mx.sum / mx.w;
#elif BLEND == 0
  return degaussianise(mx.sum * inversesqrt(mx.w2));
#elif BLEND == 1
  return uSourceMean + mx.sum * inversesqrt(mx.w2);
#else
  return mx.sum / mx.w;
#endif
}

#if LAYOUT == 0
vec2 triPos(ivec2 v) { return vec2((float(v.x) + 0.5 * float(v.y & 1)) / uGrid.x, float(v.y) / uGrid.y); }
#endif

vec4 generate(vec2 uv) {
  // Cell borders are found at a wobbled position; the pieces themselves are never distorted.
  vec2 p = uv;
#if !DEV_NOWARP
  if (uWarp > 0.0) {
    vec2 f = vec2(uGrid.x);
    p += uWarp * (pnoise2(uv * f, f, u_seed + 31.0) + 0.5 * pnoise2(uv * f * 2.0, f * 2.0, u_seed + 67.0));
  }
#endif
  Mix mx = Mix(vec3(0.0), 0.0, 0.0);

#if LAYOUT == 0
  // Triangle lattice: rows of height 1 / uGrid.y, every other row shifted half a column.
  vec2 g = p * uGrid;
  float row = floor(g.y), fy = g.y - row;
  bool odd = mod(row, 2.0) > 0.5;
  float a = g.x - 0.5 * (odd ? 1.0 - fy : fy);
  float col = floor(a), fx = a - col;
  ivec2 base = ivec2(int(col), int(row)), i0, i1, i2;
  vec3 b;
  if (!odd) {
    if (fx + fy < 1.0) { i0 = ivec2(0, 0); i1 = ivec2(1, 0); i2 = ivec2(0, 1); b = vec3(1.0 - fx - fy, fx, fy); }
    else               { i0 = ivec2(1, 1); i1 = ivec2(0, 1); i2 = ivec2(1, 0); b = vec3(fx + fy - 1.0, 1.0 - fx, 1.0 - fy); }
  } else {
    if (fx > fy)       { i0 = ivec2(0, 0); i1 = ivec2(1, 0); i2 = ivec2(1, 1); b = vec3(1.0 - fx, fx - fy, fy); }
    else               { i0 = ivec2(0, 0); i1 = ivec2(0, 1); i2 = ivec2(1, 1); b = vec3(1.0 - fy, fy - fx, fx); }
  }
  b = pow(max(b, 0.0), vec3(uGamma));
  b /= b.x + b.y + b.z;
  addPiece(mx, base + i0, triPos(base + i0), b.x, uv);
  addPiece(mx, base + i1, triPos(base + i1), b.y, uv);
  addPiece(mx, base + i2, triPos(base + i2), b.z, uv);

#elif LAYOUT == 1
  // Voronoi cells of a jittered grid; a neighbour fades in over uFeather of distance difference.
  vec2 g = p * uGrid;
  vec2 cf = floor(g), f = g - cf;
  ivec2 base = ivec2(cf) - 1 - ivec2(lessThan(f, vec2(0.5)));       // the 4 x 4 cells around the point
  uint vs = floatBitsToUint(u_seed) ^ 0x68bc21ebU;
  // The five nearest seeds, in order. Four of them are blended; the fifth only tells where the fourth has to
  // have faded out, so that nothing pops when a seed enters or leaves the four.
  float d0 = 1e9, d1 = 1e9, d2 = 1e9, d3 = 1e9, d4 = 1e9;
  ivec2 n0 = base, n1 = base, n2 = base, n3 = base;
  vec2 s0 = vec2(0.0), s1 = vec2(0.0), s2 = vec2(0.0), s3 = vec2(0.0);
  for (int k = 0; k < 16; k++) {
    ivec2 id = base + ivec2(k & 3, k >> 2);
    uint h = cellHash(id, ivec2(uGrid + 0.5), vs);
    vec2 s = vec2(id) + 0.5 + uJitter * (vec2(hashf(h), hashf(ihash(h))) - 0.5);
    float d = distance(g, s);
    if (d < d3) {
      d4 = d3;
      if (d < d2) {
        d3 = d2; n3 = n2; s3 = s2;
        if (d < d1) {
          d2 = d1; n2 = n1; s2 = s1;
          if (d < d0) { d1 = d0; n1 = n0; s1 = s0; d0 = d; n0 = id; s0 = s; }
          else { d1 = d; n1 = id; s1 = s; }
        } else { d2 = d; n2 = id; s2 = s; }
      } else { d3 = d; n3 = id; s3 = s; }
    } else if (d < d4) {
      d4 = d;
    }
  }
  vec4 t = clamp(1.0 - (vec4(d1, d2, d3, d4) - d0) / uFeather, 0.0, 1.0);
  t *= t;
  vec4 w = vec4(max(1.0 - t.w, 1e-4), max(t.xyz - t.w, 0.0));
  w /= w.x + w.y + w.z + w.w;
  addPiece(mx, n0, s0 / uGrid, w.x, uv);
  addPiece(mx, n1, s1 / uGrid, w.y, uv);
  addPiece(mx, n2, s2 / uGrid, w.z, uv);
  addPiece(mx, n3, s3 / uGrid, w.w, uv);

#else
  // Squares; the wobble above is what keeps the grid from showing.
  vec2 g = p * uGrid - 0.5;
  vec2 cf = floor(g);
  vec2 t = smoothstep(0.5 - 0.5 * uFeather, 0.5 + 0.5 * uFeather, g - cf);
  ivec2 base = ivec2(cf);
  for (int k = 0; k < 4; k++) {
    ivec2 o = ivec2(k & 1, k >> 1);
    float w = (o.x == 0 ? 1.0 - t.x : t.x) * (o.y == 0 ? 1.0 - t.y : t.y);
    addPiece(mx, base + o, (vec2(base + o) + 0.5) / uGrid, w, uv);
  }
#endif

  vec3 c = clamp(resolve(mx), 0.0, 1.0);
  return vec4(c, luma(c));
}`;

// ------------------------------------------------------------------------------------------------ definition

export default defineShaderGenerator({
  id: 'image-stochastic',
  name: 'Stochastic',
  kind: 'image',
  description: 'Covers the tile with randomly chosen pieces of the image and blends them without losing contrast.',
  params: [
    { id: 'cells', label: 'Cells across', type: 'range', min: 2, max: 24, step: 1, default: 6,
      hint: 'How many pieces of the image fit across the tile.' },
    { id: 'scale', label: 'Detail scale', type: 'range', min: 0.25, max: 4, step: 0.01, default: 1,
      hint: 'How large the image\'s features appear. At 1 the short side of the image is as wide as the tile.' },
    { id: 'sharp', label: 'Blend sharpness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.65,
      hint: 'Low: pieces melt into each other over a wide band. High: narrow borders, more of each piece left untouched.' },
    {
      id: 'blend', label: 'Blend', type: 'select', default: 'histogram',
      hint: 'How overlapping pieces are mixed. Plain linear mixing loses contrast and shows ghosting.',
      options: [
        { value: 'histogram', label: 'Histogram-preserving' },
        { value: 'variance', label: 'Variance-preserving' },
        { value: 'linear', label: 'Plain linear' },
      ],
    },
    { id: 'balance', label: 'Even out pieces', type: 'range', min: 0, max: 1, step: 0.01, default: 1,
      hint: 'Pulls every piece toward the average brightness and colour of the image, so pieces from a darker corner do not show up as blotches.' },
    { type: 'group', label: 'Cells' },
    {
      id: 'layout', label: 'Cell layout', type: 'select', default: 'triangles',
      options: [
        { value: 'triangles', label: 'Triangle grid' },
        { value: 'voronoi', label: 'Voronoi cells' },
        { value: 'squares', label: 'Wavy squares' },
      ],
    },
    { id: 'irregular', label: 'Cell irregularity', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5,
      hint: 'How much the cell borders wander, which hides the grid.' },
    { type: 'group', label: 'Variation' },
    { id: 'rotate', label: 'Random rotation', type: 'toggle', default: false,
      hint: 'Turn every piece by a random angle. Leave off for images with a direction, such as bark or bricks.' },
    {
      id: 'snap', label: 'Rotation steps', type: 'select', default: 'free', show: p => p.rotate,
      options: [{ value: 'free', label: 'Any angle' }, { value: 'quarter', label: '90 degree steps' }],
    },
    { id: 'scalevar', label: 'Scale variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0,
      hint: 'Show some pieces larger and some smaller.' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Stochastic', category: 'Image', params: {} },
    { name: 'Stochastic, rotated', category: 'Image', params: { rotate: true } },
    { name: 'Stochastic, fine', category: 'Image', params: { cells: 12, scale: 0.5 } },
    { name: 'Voronoi patches', category: 'Image', params: { layout: 'voronoi', cells: 5, sharp: 0.7 } },
  ],

  defines(p) {
    return { LAYOUT: Math.max(0, LAYOUTS.indexOf(p.layout)), BLEND: Math.max(0, BLENDS.indexOf(p.blend)), DEV_CELLS: p.devCells ? 1 : 0, DEV_NOWARP: p.devNoWarp ? 1 : 0, DEV_NOBAL: p.devNoBal ? 1 : 0, DEV_NOROT: p.devNoRot ? 1 : 0 };
  },

  prepare(params, ctx, state) {
    const source = ctx.source;
    if (!source || params.blend !== 'histogram') return;
    if (state.fwdTex && state.source === source && state.version === source.version) return;
    const gl = ctx.gl;
    const tables = tablesFor(source);
    freeTextures(gl, state);
    const opts = { internalFormat: gl.RG32F, format: gl.RG, type: gl.FLOAT, min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.CLAMP_TO_EDGE };
    state.fwdTex = makeTexture(gl, { ...opts, width: FWD_N, height: 3, data: tables.fwd });
    state.invTex = makeTexture(gl, { ...opts, width: INV_W, height: 3 * INV_ROWS, data: tables.inv });
    state.tables = tables;
    state.source = source;
    state.version = source.version;
  },

  uniforms(params, ctx, state) {
    const u = layoutUniforms(params, ctx.source);
    if (params.blend === 'histogram' && state.tables) {
      const t = state.tables;
      Object.assign(u, {
        uFwd: state.fwdTex, uInv: state.invTex,
        uToQ: t.toQ, uToQOff: t.toQOff, uToRgb: t.toRgb, uToRgbOff: t.toRgbOff,
        uZMin: t.zMin, uZScale: t.zScale,
      });
    }
    return u;
  },

  dispose(state, engine) {
    freeTextures(engine.gl, state);
    state.tables = state.source = null;
  },

  glsl: GLSL,
});
