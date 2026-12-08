/* Tileable Art: Noise Lab.
 *
 * One procedural generator for everything that starts as noise:
 *
 *   Noise A   the main layer: type, scale, stretch, direction, octaves, roughness, lacunarity, z offset, seed
 *   Noise B   a second, compact layer that can drive A (warp, swirl, mask, mix, roughness, ...) and tint the colours
 *   Self warp A pushed around by copies of itself: fbm(p + fbm(p + fbm(p)))
 *   Shaping   contrast, balance, fold, bands, steps, contour lines, threshold, invert
 *   Colour    a gradient mapped from the shaped value; the shaped value is also the height
 *
 * How it stays seamless
 *   Every layer works in "cell space": q = M * uv, where M is a matrix of whole numbers (scale, stretch and the
 *   direction, which is a rotation by a whole-number vector such as (2, 1)). Because M is whole, moving one tile
 *   to the side moves q by a whole number of cells, so the tile is a lattice of cells. That lattice is not a
 *   rectangle once the noise is rotated, so cells are hashed through nl_wrap(), which folds a cell index into the
 *   lattice's fundamental domain (Hermite normal form: period x, period y and a shear). Octaves multiply M by a
 *   whole number, warps add offsets that are themselves periodic, and the z axis never needs to repeat.
 *
 * Only the selected noise types are compiled (see defines()), so the shader stays small and fast.
 */
import { defineShaderGenerator } from '../engine/shadergen.js';

// ---------------------------------------------------------------------------------------------- option lists
const TYPES = [
  { value: 'perlin', label: 'Perlin (smooth)' },
  { value: 'simplex', label: 'Simplex (smooth, rounder)' },
  { value: 'value', label: 'Value (soft blobs)' },
  { value: 'billow', label: 'Billow (puffy)' },
  { value: 'ridged', label: 'Ridged (sharp ridges)' },
  { value: 'cells', label: 'Cells (bubbles)' },
  { value: 'edges', label: 'Cell edges (crackle)' },
  { value: 'voronoi', label: 'Voronoi (flat cells)' },
  { value: 'waves', label: 'Waves (interference)' },
  { value: 'sparkle', label: 'Sparkle (dots)' },
  { value: 'static', label: 'Static (blocks)' },
];

// Directions are whole-number vectors: the only rotations that keep a lattice seamless.
const DIRECTIONS = [
  { value: '0', label: '0° (horizontal)', v: [1, 0] },
  { value: '18', label: '18°', v: [3, 1] },
  { value: '27', label: '27°', v: [2, 1] },
  { value: '45', label: '45°', v: [1, 1] },
  { value: '63', label: '63°', v: [1, 2] },
  { value: '72', label: '72°', v: [1, 3] },
  { value: '90', label: '90° (vertical)', v: [0, 1] },
  { value: '108', label: '108°', v: [-1, 3] },
  { value: '117', label: '117°', v: [-1, 2] },
  { value: '135', label: '135°', v: [-1, 1] },
  { value: '153', label: '153°', v: [-2, 1] },
  { value: '162', label: '162°', v: [-3, 1] },
];

const DRIVES = [
  { value: 'off', label: 'Off' },
  { value: 'warp', label: 'Warp (B pushes A around)' },
  { value: 'flow', label: 'Directional warp (B is an angle)' },
  { value: 'swirl', label: 'Swirl (A flows around B)' },
  { value: 'zshift', label: 'Z shift (B morphs A)' },
  { value: 'rough', label: 'Roughness (B adds detail)' },
  { value: 'mask', label: 'Mask (B fades A out)' },
  { value: 'mix', label: 'Mix' },
  { value: 'add', label: 'Add' },
  { value: 'multiply', label: 'Multiply' },
  { value: 'difference', label: 'Difference' },
  { value: 'min', label: 'Darkest of both' },
  { value: 'max', label: 'Lightest of both' },
  { value: 'threshold', label: 'Threshold (B moves the cut)' },
];

const typeIndex = v => Math.max(0, TYPES.findIndex(t => t.value === v));
const usesB = p => p.drive !== 'off' || p.tint > 0;
const hasCells = t => t === 'cells' || t === 'edges' || t === 'voronoi' || t === 'sparkle';
const hasCut = p => p.threshold || p.drive === 'threshold';

// ---------------------------------------------------------------------------------------------- lattice maths
/** [g, x, y] with a*x + b*y = g = gcd(a, b) >= 0. */
function egcd(a, b) {
  let r0 = a, r1 = b, s0 = 1, s1 = 0, t0 = 0, t1 = 1;
  while (r1 !== 0) {
    const q = Math.trunc(r0 / r1);
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
    [t0, t1] = [t1, t0 - q * t1];
  }
  return r0 < 0 ? [-r0, -s0, -t0] : [r0, s0, t0];
}

/**
 * Everything the shader needs to know about one noise layer.
 * Returns { M, Mi, L, R }:
 *   M   tile -> cell coordinates, whole numbers (column-major mat2)
 *   Mi  a step measured in cells -> tile units (column-major mat2), for warps
 *   L   the tile as a lattice of cells: [period x, period y, shear]
 *   R   cells per tile unit along the two cell axes (for band-limiting and anti-aliasing)
 */
function layerSetup(type, scale, stretchX, stretchY, direction) {
  const dir = DIRECTIONS.find(d => d.value === String(direction)) || DIRECTIONS[0];
  const [a, b] = dir.v;
  const len2 = a * a + b * b, len = Math.sqrt(len2);
  // A rotated lattice is finer by the length of its direction vector: take that out of the scale again.
  const s = Math.max(1, Math.round(Math.max(1, Math.round(scale)) / len));
  const fx = s * Math.max(1, Math.round(stretchY));      // cells along the direction
  const fy = s * Math.max(1, Math.round(stretchX));      // cells across it
  let m, kx = fx, ky = fy;                               // m is row-major: q = m * uv
  if (type === 'simplex') {
    // Triangular lattice: rows of triangles must come in pairs to close up, and sqrt(3)/2 as tall as wide.
    const rows = 2 * Math.max(1, Math.round(fy / Math.sqrt(3)));
    m = [fx * a - (rows / 2) * b, fx * b + (rows / 2) * a, -rows * b, rows * a];
    ky = rows * 0.8660254;
  } else {
    m = [fx * a, fx * b, -fy * b, fy * a];
  }
  const [g, n1, n2] = egcd(m[2], m[3]);
  const px = Math.abs(m[0] * m[3] - m[1] * m[2]) / g;
  const sh = (((n1 * m[0] + n2 * m[1]) % px) + px) % px;
  return {
    M: [m[0], m[2], m[1], m[3]],
    Mi: [a / (len2 * kx), b / (len2 * kx), -b / (len2 * ky), a / (len2 * ky)],
    L: [px, g, sh],
    R: [kx * len, ky * len],
  };
}

// ---------------------------------------------------------------------------------------------- GLSL
const defs = (list, prefix) => list.map((o, i) => `#define ${prefix}${o.value.toUpperCase()} ${i}`).join('\n');

/** A noise with a free z axis, made by cross-fading two unrelated slices without losing contrast. */
const zWrap = (name, base, sig = '', args = '') => `
float ${name}(vec2 p, float z, ivec3 L, uint s${sig}) {
  vec3 zm = nl_zmix(z);
  s += uint(int(zm.z)) * NL_G;
  float n = ${base}(p, L, s${args});
  if (zm.y > 0.0) n = n * zm.x + zm.y * ${base}(p, L, s + NL_G${args});
  return n;
}`;

/** One octave of layer X (A or B), as a signed value of about -1..1, and the loop that stacks the octaves. */
const layerGLSL = X => `
float oct${X}(vec2 p, vec2 x, float z, float f, ivec3 L, uint s) {
#if ${X}_TYPE == T_PERLIN
  return 2.1 * nl_perlinz(p, z, L, s);
#elif ${X}_TYPE == T_SIMPLEX
  return 19.0 * nl_simplexz(p, z, L, s);
#elif ${X}_TYPE == T_VALUE
  return 1.1 * nl_valuez(p, z, L, s);
#elif ${X}_TYPE == T_BILLOW
  return (abs(nl_perlinz(p, z, L, s)) - 0.165) * 3.6;      // centred on its mean; the layer adds the offset back
#elif ${X}_TYPE == T_RIDGED
  float r = 1.0 - min(abs(nl_perlinz(p, z, L, s)) * 2.0, 1.0);
  return r * r;
#elif ${X}_TYPE == T_CELLS
  return (nl_cells(p, z, L, s, ${X}_JITTER).x - 0.45) * 2.2;
#elif ${X}_TYPE == T_EDGES
  vec2 c = nl_cells(p, z, L, s, ${X}_JITTER);
  return (c.y - c.x - 0.271) * 2.4;                         // centred on its mean, as above
#elif ${X}_TYPE == T_VORONOI
  return nl_flat(p, z, L, s, ${X}_JITTER, 2.0 / max(min(u${X}_R.x, u${X}_R.y) * f * uPixel, 1e-6));
#elif ${X}_TYPE == T_WAVES
  return nl_waves(x, z, f, transpose(u${X}_M), s);
#elif ${X}_TYPE == T_SPARKLE
  return nl_sparkle(p, z, L, s, ${X}_JITTER);
#else
  return nl_blocksz(p, z, L, s, u${X}_R * (f * uPixel));
#endif
}

// x: position in tile units (already warped). Returns about -1..1.
float layer${X}(vec2 x, float z, float gain, float lac, int octaves, uint seed) {
  vec2 q = u${X}_M * x;
  float cpp = max(u${X}_R.x, u${X}_R.y) * uPixel;          // cells per render pixel at the base frequency
  float amp = 1.0, sum = 0.0, nrm = 0.0, m = 1.0, prev = 1.0;
  for (int i = 0; i < 10; i++) {
    if (i >= octaves) break;
    float f = floor(m + 0.5);                              // whole-number frequency: every octave tiles
    float fade = clamp(2.0 - 4.0 * cpp * f, 0.0, 1.0);     // octaves finer than the pixels fade out
    float n = 0.0;
#if ${X}_TYPE == T_STATIC
    vec2 p = q * f;                                        // blocks stay nested inside the bigger blocks
#else
    vec2 p = q * f + fract(vec2(0.7548777, 0.5698403) * float(i));   // slide each octave's lattice: no shared grid lines
#endif
    if (fade > 0.0) n = oct${X}(p, x, z * f, f, u${X}_L * int(f), ihash(seed + uint(i) * 0x632be5abU));
#if ${X}_TYPE == T_RIDGED
    sum += amp * mix(0.2, n * prev, fade);
    prev = clamp(n * 1.5, 0.0, 1.0);
    nrm += amp;
#elif ${X}_TYPE == T_SPARKLE
    sum += amp * fade * n;
#else
    sum += amp * fade * n;
    nrm += amp * amp;
#endif
    amp *= gain;
    m *= lac;
  }
#if ${X}_TYPE == T_RIDGED
  return (sum / nrm - 0.46) * 2.1;
#elif ${X}_TYPE == T_SPARKLE
  return min(sum, 1.0) * 2.0 - 1.0;
#elif ${X}_TYPE == T_BILLOW
  return sum * inversesqrt(max(nrm, 1e-8)) - 0.34 / max(nrm, 1.0);     // one octave: creases at the very bottom
#elif ${X}_TYPE == T_EDGES
  return sum * inversesqrt(max(nrm, 1e-8)) - 0.31 / max(nrm, 1.0);
#else
  return sum * inversesqrt(max(nrm, 1e-8));
#endif
}
`;

const GLSL = /* glsl */`
#include <hash>

${defs(TYPES, 'T_')}
${defs(DRIVES, 'D_')}

uniform mat2 uA_M;      // tile -> cell coordinates (whole numbers)
uniform mat2 uA_Mi;     // a step measured in cells -> tile units
uniform ivec3 uA_L;     // the tile as a lattice of cells: period x, period y, shear
uniform vec2 uA_R;      // cells per tile unit along the two cell axes
uniform mat2 uB_M;
uniform ivec3 uB_L;
uniform vec2 uB_R;

#define A_JITTER (u_jitter * 0.9)
#define B_JITTER 0.9
const uint NL_G = 0x9e3779b9U;

// ---- hashing cells of a lattice that repeats with the tile
int nl_imod(int a, int b) { return a - b * int(floor((float(a) + 0.5) / float(b))); }
ivec2 nl_wrap(ivec2 c, ivec3 L) {
  int k = int(floor((float(c.y) + 0.5) / float(L.y)));
  return ivec2(nl_imod(c.x - k * L.z, L.x), c.y - k * L.y);
}
uint nl_hash(ivec2 c, ivec3 L, uint s) { c = nl_wrap(c, L); return ihash(uint(c.x) ^ ihash(uint(c.y) ^ s)); }
// The four corners of cell c: (0,0) (1,0) (0,1) (1,1).
uvec4 nl_corners(ivec2 c, ivec3 L, uint s) {
  ivec2 c0 = nl_wrap(c, L), c1 = nl_wrap(c + ivec2(0, 1), L);
  uint r0 = ihash(uint(c0.y) ^ s), r1 = ihash(uint(c1.y) ^ s);
  return uvec4(ihash(uint(c0.x) ^ r0), ihash(uint(c0.x + 1 == L.x ? 0 : c0.x + 1) ^ r0),
               ihash(uint(c1.x) ^ r1), ihash(uint(c1.x + 1 == L.x ? 0 : c1.x + 1) ^ r1));
}
vec2 nl_g2(uint h) { float a = float(h >> 8) * 3.7450703e-7; return vec2(cos(a), sin(a)); }
// The same with a random length of 0.45..1 (from the low bits), for lattices where equal lengths show.
vec2 nl_g2v(uint h) { return nl_g2(h) * (0.45 + 0.55 * float(h & 255u) * (1.0 / 255.0)); }
// Cross-fade weights for the free z axis: (weight of slice k, weight of slice k + 1, k). The weights lie on a
// circle, so the mix of two unrelated slices keeps the contrast of one.
vec3 nl_zmix(float z) {
  float k = floor(z), t = z - k;
  t = t * t * (3.0 - 2.0 * t) * 1.5707963;
  return vec3(cos(t), sin(t), k);
}

#if NEED_GRADIENT
float nl_perlin(vec2 p, ivec3 L, uint s) {
  vec2 fl = floor(p), f = p - fl;
  uvec4 h = nl_corners(ivec2(fl), L, s);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(nl_g2(h.x), f), b = dot(nl_g2(h.y), f - vec2(1.0, 0.0));
  float c = dot(nl_g2(h.z), f - vec2(0.0, 1.0)), d = dot(nl_g2(h.w), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
${zWrap('nl_perlinz', 'nl_perlin')}
#endif

#if NEED_SIMPLEX
// p is in the skewed space where the triangle corners are whole numbers; distances are measured unskewed.
vec2 nl_unskew(vec2 d) { return vec2(d.x - 0.5 * d.y, 0.8660254 * d.y); }
float nl_simplex(vec2 p, ivec3 L, uint s) {
  vec2 fl = floor(p), f = p - fl;
  ivec2 c = ivec2(fl);
  vec2 o = f.x > f.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec2 x0 = nl_unskew(f), x1 = nl_unskew(f - o), x2 = nl_unskew(f - 1.0);
  vec3 w = max(0.75 - vec3(dot(x0, x0), dot(x1, x1), dot(x2, x2)), 0.0);
  w *= w; w *= w;
  return dot(w, vec3(dot(nl_g2v(nl_hash(c, L, s)), x0), dot(nl_g2v(nl_hash(c + ivec2(o), L, s)), x1),
                     dot(nl_g2v(nl_hash(c + 1, L, s)), x2)));
}
${zWrap('nl_simplexz', 'nl_simplex')}
#endif

#if NEED_VALUE
float nl_value(vec2 p, ivec3 L, uint s) {
  vec2 fl = floor(p), f = p - fl;
  vec4 v = vec4(nl_corners(ivec2(fl), L, s) >> 8) * (1.0 / 16777216.0);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(v.x, v.y, u.x), mix(v.z, v.w, u.x), u.y) * 2.0 - 1.0;
}
${zWrap('nl_valuez', 'nl_value')}
#endif

#if NEED_BLOCKS
// Flat squares of random value. w = half width of the anti-aliased edge, in cells.
float nl_blocks(vec2 p, ivec3 L, uint s, vec2 w) {
  p -= 0.5;
  vec2 fl = floor(p), f = p - fl;
  vec4 v = vec4(nl_corners(ivec2(fl), L, s) >> 8) * (1.0 / 16777216.0);
  w = clamp(w, 1e-4, 0.5);
  vec2 u = smoothstep(0.5 - w, 0.5 + w, f);
  return mix(mix(v.x, v.y, u.x), mix(v.z, v.w, u.x), u.y) * 2.0 - 1.0;
}
${zWrap('nl_blocksz', 'nl_blocks', ', vec2 w', ', w')}
#endif

#if NEED_CELLS || NEED_FLAT || NEED_SPARKLE
// Where the feature point of a cell sits inside it (0..1). Sliding z glides it to a new random place.
vec2 nl_point(uint h, uint za, float t) {
  uint ha = ihash(h + za);
  vec2 q = vec2(ha & 0xffffU, ha >> 16) * (1.0 / 65536.0);
  if (t > 0.0) { uint hb = ihash(h + za + NL_G); q = mix(q, vec2(hb & 0xffffU, hb >> 16) * (1.0 / 65536.0), t); }
  return q;
}
#endif

#if NEED_CELLS
// Distances to the nearest and the second nearest feature point (one point per cell).
vec2 nl_cells(vec2 p, float z, ivec3 L, uint s, float jitter) {
  vec2 fl = floor(p), f = p - fl;
  ivec2 c = ivec2(fl);
  float zk = floor(z), t = z - zk;
  t = t * t * (3.0 - 2.0 * t);
  uint za = uint(int(zk)) * NL_G;
  vec2 best = vec2(1e9);
  for (int j = -1; j <= 1; j++) {
    ivec2 cw = nl_wrap(c + ivec2(0, j), L);
    uint row = ihash(uint(cw.y) ^ s);
    for (int i = -1; i <= 1; i++) {
      uint h = ihash(uint(nl_imod(cw.x + i, L.x)) ^ row);
      vec2 r = vec2(float(i), float(j)) + 0.5 + jitter * (nl_point(h, za, t) - 0.5) - f;
      float d = dot(r, r);
      if (d < best.x) best = vec2(d, best.x); else if (d < best.y) best.y = d;
    }
  }
  return sqrt(best);
}
#endif

#if NEED_FLAT
// A flat random shade per cell, -1..1. Across a border the two shades blend over about a pixel (k sets how
// sharply), using only the distances to the points, so the result is continuous everywhere.
float nl_flat(vec2 p, float z, ivec3 L, uint s, float jitter, float k) {
  vec2 fl = floor(p), f = p - fl;
  ivec2 c = ivec2(fl);
  float zk = floor(z), t = z - zk;
  t = t * t * (3.0 - 2.0 * t);
  uint za = uint(int(zk)) * NL_G;
  float m = 1e9, sw = 0.0, sv = 0.0;
  for (int j = -1; j <= 1; j++) {
    ivec2 cw = nl_wrap(c + ivec2(0, j), L);
    uint row = ihash(uint(cw.y) ^ s);
    for (int i = -1; i <= 1; i++) {
      uint h = ihash(uint(nl_imod(cw.x + i, L.x)) ^ row);
      float d = length(vec2(float(i), float(j)) + 0.5 + jitter * (nl_point(h, za, t) - 0.5) - f);
      if (d < m) { float e = exp(-k * (m - d)); sw *= e; sv *= e; m = d; }     // new nearest: rescale to it
      float w = exp(-k * (d - m));
      sw += w;
      sv += w * hashf(ihash(h ^ 0x68bc21ebU));
    }
  }
  return sv / sw * 2.0 - 1.0;
}
#endif

#if NEED_SPARKLE
// Scattered soft dots of random size and brightness, 0..1. Sliding z makes them twinkle.
float nl_sparkle(vec2 p, float z, ivec3 L, uint s, float jitter) {
  vec2 fl = floor(p), f = p - fl;
  ivec2 c = ivec2(fl);
  float zk = floor(z), t = z - zk;
  t = t * t * (3.0 - 2.0 * t);
  uint za = uint(int(zk)) * NL_G;
  float v = 0.0;
  for (int j = -1; j <= 1; j++) {
    ivec2 cw = nl_wrap(c + ivec2(0, j), L);
    uint row = ihash(uint(cw.y) ^ s);
    for (int i = -1; i <= 1; i++) {
      uint h = ihash(uint(nl_imod(cw.x + i, L.x)) ^ row);
      vec2 r = vec2(float(i), float(j)) + 0.5 + jitter * (nl_point(h, 0u, 0.0) - 0.5) - f;
      uint h2 = ihash(h ^ 0x85ebca6bU);
      float e = hashf(ihash(h2 + za));
      if (t > 0.0) e = mix(e, hashf(ihash(h2 + za + NL_G)), t);
      float size = 0.1 + 0.34 * hashf(h2);
      float k = max(0.0, 1.0 - dot(r, r) / (size * size));
      v = max(v, e * (0.3 + 0.7 * e) * k * k * k);
    }
  }
  return v;
}
#endif

#if NEED_WAVES
// A handful of plane waves with whole-number wave vectors (the only waves that repeat with the tile).
// mt = transpose of the tile -> cell matrix, so wave lengths follow the scale, stretch and direction.
float nl_waves(vec2 x, float z, float f, mat2 mt, uint s) {
  float sum = 0.0;
  for (int k = 0; k < 6; k++) {
    uint h = ihash(s + uint(k) * NL_G);
    float a = (float(k) + hashf(h)) * (PI / 6.0);
    vec2 n = floor(mt * (vec2(cos(a), sin(a)) * (0.7 * f)) + 0.5);
    if (dot(n, n) < 0.5) n = floor(mt * (vec2(cos(a), sin(a)) * (1.5 * f)) + 0.5);
    h = ihash(h);
    float ph = hashf(h);
    h = ihash(h);
    sum += cos(TAU * (dot(n, x) + ph + z * (0.3 + 0.7 * hashf(h))));
  }
  return sum * 0.27;
}
#endif

${layerGLSL('A')}
#if B_EVAL > 0
${layerGLSL('B')}
#endif

vec4 generate(vec2 uv) {
  uint seedA = ihash(uint(int(u_seed)) + 0x2545f491U);
  int octA = int(u_octaves + 0.5);
  float gainA = u_roughness, zA = u_z;
  vec2 x = uv;
  float b = 0.0, b01 = 0.5;

#if B_EVAL > 0
  uint seedB = ihash(uint(int(u_bSeed)) + 0x7f4a7c15U);
  int octB = int(u_bOctaves + 0.5);
  float cellB = 1.0 / u_bScale;                       // size of one B cell in tile units
  #if B_EVAL == 3
  {
    // Swirl: follow the flow around B's hills and hollows (the curl of B) for a few short steps, so that A
    // is drawn out along B's contour lines the way ink is carried by water.
    float e = 0.1 * cellB;
    float h = u_amount * cellB * (0.3 / 0.1) / 3.0;
    for (int i = 0; i < 3; i++) {
      vec3 sb;
      for (int k = 0; k < 3; k++) {
        sb[k] = layerB(x + e * vec2(k == 1 ? 1.0 : 0.0, k == 2 ? 1.0 : 0.0), u_bZ, 0.5, 2.0, octB, seedB);
      }
      if (i == 0) b = sb.x;
      x += h * vec2(sb.z - sb.x, sb.x - sb.y);
    }
  }
  #else
  b = layerB(uv, u_bZ, 0.5, 2.0, octB, seedB);
  #endif
  b01 = clamp(0.5 + 0.5 * b, 0.0, 1.0);
  #if B_EVAL == 2
  x += u_amount * cellB * vec2(b, layerB(uv, u_bZ, 0.5, 2.0, octB, seedB + 0x1b873593U));
  #endif
  if (u_drive == D_FLOW) {
    float ang = b * TAU;
    x += u_amount * 0.75 * cellB * vec2(cos(ang), sin(ang));
  } else if (u_drive == D_ZSHIFT) {
    zA += u_amount * 3.0 * b;
  } else if (u_drive == D_ROUGH) {
    gainA = clamp(gainA + u_amount * 0.75 * b, 0.0, 1.0);
  }
#endif

#if SELF
  {
    int iters = int(u_selfWarp + 0.5);
    int octW = min(octA, 3);
    float k = u_selfStrength * 1.5;
    vec2 w = vec2(0.0);
    for (int i = 0; i < 3; i++) {
      if (i >= iters) break;
      vec2 xs = x + uA_Mi * (w * k);
      uint sw = seedA + uint(i + 1) * 0x3c6ef372U;
      w = vec2(layerA(xs, zA, gainA, u_lacunarity, octW, sw), layerA(xs, zA, gainA, u_lacunarity, octW, sw + 0x5bd1e995U));
    }
    x += uA_Mi * (w * k);
  }
#endif

  float a = layerA(x, zA, gainA, u_lacunarity, octA, seedA);
  float v = clamp(0.5 + 0.5 * a, 0.0, 1.0);

#if B_EVAL > 0
  if (u_drive == D_MASK) v *= mix(1.0, smoothstep(0.3, 0.7, b01), u_amount);
  else if (u_drive == D_MIX) v = mix(v, b01, u_amount);
  else if (u_drive == D_ADD) v = clamp(0.5 + 0.5 * (a + u_amount * b), 0.0, 1.0);
  else if (u_drive == D_MULTIPLY) v = mix(v, v * b01, u_amount);
  else if (u_drive == D_DIFFERENCE) v = mix(v, clamp(abs(a - b), 0.0, 1.0), u_amount);
  else if (u_drive == D_MIN) v = mix(v, min(v, b01), u_amount);
  else if (u_drive == D_MAX) v = mix(v, max(v, b01), u_amount);
#endif

  // ---- shaping
  v = clamp(0.5 + (v - 0.5) * u_contrast, 0.0, 1.0);
  float bb = clamp(0.5 + 0.45 * u_balance, 0.02, 0.98);
  v = v / ((1.0 / bb - 2.0) * (1.0 - v) + 1.0);
  if (u_fold > 0.5) v = abs(2.0 * v - 1.0);
  if (u_bands > 0.5) v = 0.5 - 0.5 * cos(TAU * u_bands * v);

  float gv = length(vec2(dFdx(v), dFdy(v)));          // change of v per render pixel, for anti-aliasing

  float line = 0.0;
  if (u_contours > 0.5) {
    float nc = floor(u_contours + 0.5) + 1.0;
    float cv = v * nc, lv = clamp(floor(cv + 0.5), 1.0, nc - 1.0);     // nearest level that carries a line
    float dpx = abs(cv - lv) / max(gv * nc, 1e-6);    // distance to that iso-line, in render pixels
    float hw = 0.0005 * u_lineWidth / uPixel;         // half the line width, in render pixels
    float hwe = max(hw, 0.5);
    line = (1.0 - smoothstep(hwe - 0.5, hwe + 0.5, dpx)) * min(1.0, hw * 2.0);
  }

  if (u_steps > 0.5) {
    float ns = floor(u_steps + 0.5) + 1.0;
    float sv = v * ns, k = floor(sv + 0.5);
    float w = clamp(max(0.5 * u_softness, 0.75 * gv * ns), 1e-4, 0.5);
    v = clamp(k - 1.0 + smoothstep(-w, w, sv - k), 0.0, ns - 1.0) / (ns - 1.0);
  }

  if (u_threshold > 0.5 || u_drive == D_THRESHOLD) {
    float lvl = u_level + (u_drive == D_THRESHOLD ? u_amount * 0.5 * b : 0.0);
    float w = max(0.5 * u_softness, 0.75 * gv);
    v = smoothstep(lvl - w, lvl + w, v);
  }

  if (u_invert > 0.5) v = 1.0 - v;

  // ---- colour
  vec3 col = mix(ramp(u_colors, v), ramp(u_colors2, v), u_tint * smoothstep(0.2, 0.8, b01));
  col = mix(col, u_lineColor, line);
  return vec4(col, v);
}
`;

// ---------------------------------------------------------------------------------------------- definition
export default defineShaderGenerator({
  id: 'noise',
  name: 'Noise Lab',
  kind: 'procedural',
  description: 'Layered noise with octaves, stretch, warps and a second noise that drives the first.',
  params: [
    { type: 'group', label: 'Noise A' },
    { id: 'type', label: 'Type', type: 'select', default: 'perlin', options: TYPES.map(({ value, label }) => ({ value, label })) },
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 32, step: 1, default: 4, hint: 'How many times the pattern fits across the tile' },
    { id: 'stretchX', label: 'Stretch X', type: 'range', min: 1, max: 16, step: 1, default: 1, hint: 'Makes the features this many times longer along the direction' },
    { id: 'stretchY', label: 'Stretch Y', type: 'range', min: 1, max: 16, step: 1, default: 1, hint: 'Makes the features this many times longer across the direction' },
    {
      id: 'direction', label: 'Direction', type: 'select', default: '0', options: DIRECTIONS.map(({ value, label }) => ({ value, label })),
      hint: 'Turns the whole pattern. Only these angles stay seamless; steep ones need a finer scale',
    },
    { id: 'octaves', label: 'Octaves', type: 'range', min: 1, max: 10, step: 1, default: 5, hint: 'Layers of finer and finer detail' },
    { id: 'roughness', label: 'Roughness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, hint: 'How strong the fine detail is' },
    { id: 'lacunarity', label: 'Lacunarity', type: 'range', min: 1.5, max: 4, step: 0.05, default: 2, hint: 'How much finer each octave is than the one before' },
    { id: 'jitter', label: 'Cell randomness', type: 'range', min: 0, max: 1, step: 0.01, default: 1, show: p => hasCells(p.type), hint: '0 = a regular grid' },
    { id: 'z', label: 'Z offset', type: 'range', min: 0, max: 10, step: 0.01, default: 0, hint: 'Slides through a third dimension: endless variations with the same character' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },

    { type: 'group', label: 'Noise B' },
    { id: 'drive', label: 'B drives A', type: 'select', default: 'off', options: DRIVES },
    { id: 'amount', label: 'Amount', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.drive !== 'off' },
    { id: 'bType', label: 'Type', type: 'select', default: 'perlin', options: TYPES.map(({ value, label }) => ({ value, label })), show: usesB },
    { id: 'bScale', label: 'Scale', type: 'range', min: 1, max: 32, step: 1, default: 3, show: usesB },
    { id: 'bOctaves', label: 'Octaves', type: 'range', min: 1, max: 8, step: 1, default: 3, show: usesB },
    { id: 'bZ', label: 'Z offset', type: 'range', min: 0, max: 10, step: 0.01, default: 0, show: usesB },
    { id: 'bSeed', label: 'Seed', type: 'seed', default: 7, show: usesB },

    { type: 'group', label: 'Self warp' },
    { id: 'selfWarp', label: 'Iterations', type: 'range', min: 0, max: 3, step: 1, default: 0, hint: 'A warped by itself, again and again' },
    { id: 'selfStrength', label: 'Strength', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.selfWarp > 0 },

    { type: 'group', label: 'Shaping' },
    { id: 'contrast', label: 'Contrast', type: 'range', min: 0.25, max: 4, step: 0.05, default: 1 },
    { id: 'balance', label: 'Balance', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'More dark or more light' },
    { id: 'fold', label: 'Fold', type: 'toggle', default: false, hint: 'Folds the middle level into a crease. Add Invert for ridges' },
    { id: 'bands', label: 'Bands', type: 'range', min: 0, max: 16, step: 1, default: 0, hint: 'Rings that follow the levels of the noise' },
    { id: 'steps', label: 'Steps', type: 'range', min: 0, max: 16, step: 1, default: 0, hint: 'Flat terraces' },
    { id: 'contours', label: 'Contour lines', type: 'range', min: 0, max: 32, step: 1, default: 0 },
    { id: 'lineWidth', label: 'Line width', type: 'range', min: 0.5, max: 12, step: 0.1, default: 3, show: p => p.contours > 0, hint: 'In thousandths of the tile' },
    { id: 'lineColor', label: 'Line colour', type: 'color', default: '#20262b', show: p => p.contours > 0 },
    { id: 'threshold', label: 'Threshold', type: 'toggle', default: false, hint: 'Cuts the noise into two levels' },
    { id: 'level', label: 'Cut level', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: hasCut },
    { id: 'softness', label: 'Edge softness', type: 'range', min: 0, max: 1, step: 0.01, default: 0, show: p => hasCut(p) || p.steps > 0 },
    { id: 'invert', label: 'Invert', type: 'toggle', default: false },

    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Colours', type: 'gradient', default: [[0, '#0b1026'], [0.45, '#3b6ea5'], [0.75, '#c9dff2'], [1, '#ffffff']] },
    { id: 'tint', label: 'Second colours by B', type: 'range', min: 0, max: 1, step: 0.01, default: 0, hint: 'Blends towards a second gradient where noise B is high' },
    { id: 'colors2', label: 'Second colours', type: 'gradient', default: [[0, '#2a0a2e'], [0.5, '#c2417a'], [1, '#ffe9c7']], show: p => p.tint > 0 },
  ],
  presets: [
    {
      name: 'Clouds', category: 'Nature',
      params: {
        scale: 2, stretchX: 2, octaves: 7,
        colors: [[0, '#2f6fc4'], [0.45, '#4f8ad6'], [0.6, '#b9d2ee'], [0.74, '#ffffff'], [1, '#ffffff']],
      },
    },
    {
      name: 'Smoke', category: 'Nature',
      params: {
        scale: 2, stretchX: 2, direction: '90', octaves: 6,
        drive: 'swirl', amount: 0.2, bScale: 2, bOctaves: 1,
        selfWarp: 1, selfStrength: 0.5, contrast: 1.3, balance: -0.25,
        colors: [[0, '#08090b'], [0.35, '#1d2025'], [0.6, '#5b6068'], [0.82, '#b3b7bd'], [1, '#eceded']],
      },
    },
    {
      name: 'Water caustics', category: 'Nature',
      params: {
        type: 'edges', scale: 4, octaves: 2, roughness: 0.4,
        drive: 'warp', amount: 0.3, bScale: 3, bOctaves: 2,
        balance: 0.3, invert: true,
        colors: [[0, '#05405c'], [0.55, '#0e779c'], [0.8, '#38b6d0'], [0.92, '#bdf2f5'], [1, '#ffffff']],
      },
    },
    {
      name: 'Cracked earth', category: 'Ground',
      params: {
        type: 'edges', scale: 5, octaves: 3, roughness: 0.3,
        drive: 'warp', amount: 0.15, bScale: 6, bOctaves: 3,
        colors: [[0, '#22160d'], [0.1, '#3b2a1c'], [0.2, '#a8875f'], [0.55, '#c2a273'], [1, '#d9bd92']],
      },
      post: { relief: 0.6 },
    },
    {
      name: 'Terraced terrain', category: 'Ground',
      params: {
        scale: 2, octaves: 7, contrast: 1.5, steps: 9, softness: 0.1,
        colors: [[0, '#1d4e89'], [0.28, '#2f7fb8'], [0.33, '#e3d6a0'], [0.42, '#7fb069'], [0.6, '#3f7d3a'], [0.75, '#8a6f47'], [0.88, '#b9aa97'], [1, '#ffffff']],
      },
      post: { relief: 0.8 },
    },
    {
      name: 'Weathered rock', category: 'Stone',
      params: {
        type: 'ridged', scale: 3, octaves: 8,
        colors: [[0, '#2e2925'], [0.45, '#6f6358'], [0.75, '#a39483'], [1, '#d2c4b0']],
      },
      post: { relief: 1 },
    },
    {
      name: 'Marble', category: 'Stone',
      params: {
        scale: 2, octaves: 6, roughness: 0.4,
        drive: 'swirl', amount: 0.25, bScale: 2, bOctaves: 1,
        selfWarp: 1, selfStrength: 0.6, fold: true,
        colors: [[0, '#5c626b'], [0.06, '#9aa0a8'], [0.2, '#d5d8db'], [0.5, '#eeeeec'], [1, '#f8f7f3']],
      },
    },
    {
      name: 'Wood grain', category: 'Wood',
      params: {
        scale: 1, stretchX: 8, octaves: 6, bands: 4,
        drive: 'warp', amount: 0.12, bScale: 2, bOctaves: 2,
        colors: [[0, '#5a3418'], [0.35, '#8a5a2b'], [0.7, '#b98347'], [1, '#d9aa6a']],
      },
    },
    {
      name: 'Brushed metal', category: 'Metal',
      params: {
        type: 'value', scale: 1, stretchX: 16, octaves: 8, roughness: 0.7, contrast: 0.8,
        colors: [[0, '#6e7277'], [0.5, '#a9adb2'], [1, '#e2e4e6']],
      },
    },
    {
      name: 'Camouflage', category: 'Fabric',
      params: {
        scale: 3, octaves: 3, roughness: 0.4, selfWarp: 1, selfStrength: 0.45, contrast: 1.8, steps: 3,
        colors: [[0, '#1f2a1c'], [0.33, '#4b5a33'], [0.67, '#8a8455'], [1, '#c2b48a']],
      },
    },
    {
      name: 'Marbled paper', category: 'Paper & Leather',
      params: {
        scale: 2, octaves: 2, roughness: 0.35, bands: 5,
        drive: 'swirl', amount: 0.45, bScale: 2, bOctaves: 1,
        colors: [[0, '#14213d'], [0.3, '#1f7a8c'], [0.55, '#f1e9d2'], [0.8, '#e76f51'], [1, '#e9c46a']],
      },
    },
    {
      name: 'Topographic map', category: 'Patterns',
      params: {
        scale: 2, octaves: 3, roughness: 0.4, contours: 12, lineWidth: 3, lineColor: '#7a4a25',
        colors: [[0, '#cfe3c8'], [0.35, '#e6ecd0'], [0.6, '#f3e9c9'], [1, '#e8c9a0']],
      },
    },
    {
      name: 'Plasma', category: 'Abstract',
      params: {
        scale: 2, octaves: 2, roughness: 0.4, z: 2.5, selfWarp: 1, selfStrength: 0.4, bands: 3,
        colors: [[0, '#12005e'], [0.25, '#7b1fa2'], [0.5, '#ff3d81'], [0.75, '#ff9e2c'], [1, '#fff59d']],
      },
    },
    {
      name: 'Ink in water', category: 'Abstract',
      params: {
        scale: 2, octaves: 4, selfWarp: 3, selfStrength: 0.6, contrast: 1.5,
        colors: [[0, '#f6f3ea'], [0.45, '#f0ede4'], [0.6, '#7d8fb3'], [0.8, '#23305e'], [1, '#0a0f2a']],
      },
    },
  ],
  defines(p) {
    const b = usesB(p);
    const types = [p.type, b ? p.bType : null];
    const need = (...list) => (types.some(t => list.includes(t)) ? 1 : 0);
    return {
      A_TYPE: typeIndex(p.type),
      B_TYPE: b ? typeIndex(p.bType) : -1,
      B_EVAL: !b ? 0 : p.drive === 'warp' ? 2 : p.drive === 'swirl' ? 3 : 1,
      SELF: p.selfWarp > 0 ? 1 : 0,
      NEED_GRADIENT: need('perlin', 'billow', 'ridged'),
      NEED_SIMPLEX: need('simplex'),
      NEED_VALUE: need('value'),
      NEED_BLOCKS: need('static'),
      NEED_CELLS: need('cells', 'edges'),
      NEED_FLAT: need('voronoi'),
      NEED_SPARKLE: need('sparkle'),
      NEED_WAVES: need('waves'),
    };
  },
  uniforms(p) {
    const A = layerSetup(p.type, p.scale, p.stretchX, p.stretchY, p.direction);
    const B = layerSetup(p.bType, p.bScale, 1, 1, '0');
    return { uA_M: A.M, uA_Mi: A.Mi, uA_L: A.L, uA_R: A.R, uB_M: B.M, uB_L: B.L, uB_R: B.R };
  },
  glsl: GLSL,
});
