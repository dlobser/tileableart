/* Tileable Art: classic repeating patterns (dots, stripes, checks, hexagons, Truchet tiles, Japanese and
 * Moroccan patterns, scattered shapes).
 *
 * Flat vector-style graphics. Every edge is drawn from a signed distance with a one pixel wide ramp (cov),
 * so it stays crisp at any resolution. Every lattice fits the tile exactly: square lattices use whole
 * numbers of cells, hexagonal ones use whole-number pairs (nx, ny) with ny / nx close to 1 / sqrt(3).
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';
import { mulberry32 } from '../../engine/util.js';

// ------------------------------------------------------------------------------------------------ helpers
const sel = (id, label, def, opts, extra = {}) => ({ id, label, type: 'select', default: def, options: opts.map(([value, l]) => ({ value, label: l })), ...extra });
const rng = (id, label, min, max, step, def, extra = {}) => ({ id, label, type: 'range', min, max, step, default: def, ...extra });
const clr = (id, label, def, extra = {}) => ({ id, label, type: 'color', default: def, ...extra });
const depth = (def = 0.5) => rng('depth', 'Depth', 0, 1, 0.01, def, { hint: 'How far the shapes stand out in the height and normal maps' });
const SEED = { id: 'seed', label: 'Seed', type: 'seed', default: 1 };
const idx = (list, v) => Math.max(0, list.indexOf(v));

/** Positions of a gradient's stops, so a shader can pick whole palette colours instead of blends. */
function stopTs(stops) {
  const t = (Array.isArray(stops) ? stops : []).map(s => (Array.isArray(s) ? +s[0] : +(s && s.t))).filter(Number.isFinite).sort((a, b) => a - b).slice(0, 8);
  return t.length ? t : [0, 1];
}
function stopUniforms(stops) {
  const t = stopTs(stops), arr = new Float32Array(8);
  arr.set(t);
  return { uStopT: arr, uStopN: t.length };
}

/** Hexagonal lattices: columns -> [columns, rows] of the 1 x sqrt(3) cell. All within 1 % of regular. */
const HEX_PAIR = { 7: [7, 4], 12: [12, 7], 14: [14, 8], 19: [19, 11], 26: [26, 15] };
const HEX_OPTIONS = [[7, '7 (largest)'], [12, '12'], [14, '14'], [19, '19'], [26, '26 (finest)']];
const hexPair = v => HEX_PAIR[v] || HEX_PAIR[12];

const LIB = /* glsl */`
#include <hash>
#include <sdf>
#define SQ3 1.7320508
// Coverage of the inside of a shape (d < 0); px = one render pixel in the units of d.
float cov(float d, float px) { return clamp(0.5 - d / px, 0.0, 1.0); }
// Coverage of a line of half-width w around d = 0. Lines thinner than a pixel fade instead of getting fat.
float line(float d, float w, float px) { return cov(d - w, px) - cov(d + w, px); }
// Shoulder for the height map: 0 at the edge of a shape, 1 at w inside it.
float bevel(float d, float w) { return smoothstep(0.0, w, -d); }
float heightOf(float rise, float depth) { return 0.5 + (rise - 0.5) * depth; }
`;

const PALETTE = /* glsl */`
uniform float uStopT[8];
uniform int uStopN;
// Colour of stop number k of a gradient (k is wrapped).
vec3 stopColor(sampler2D g, int k) { return ramp(g, uStopT[k - (k / uStopN) * uStopN]); }
`;

// Triangular lattice with spacing 1 (rows along x). Returns the offset from the nearest lattice point (xy)
// and that point's whole-number id (zw; x + y is even, the id repeats every 2 * uHex).
const HEXLIB = /* glsl */`
uniform vec2 uHex;
vec4 hexCell(vec2 p) {
  const vec2 s = vec2(1.0, SQ3);
  vec2 ia = floor(p / s + 0.5), ib = floor((p - 0.5 * s) / s + 0.5);
  vec2 a = p - ia * s, b = p - (ib + 0.5) * s;
  return dot(a, a) < dot(b, b) ? vec4(a, 2.0 * ia) : vec4(b, 2.0 * ib + 1.0);
}
`;

// ------------------------------------------------------------------------------------------------ dots
const DOT_SHAPES = ['circle', 'ring', 'bullseye', 'square', 'diamond'];

const dots = defineShaderGenerator({
  id: 'dots',
  name: 'Dots',
  kind: 'procedural',
  description: 'Polka dots, halftone screens, rings and confetti on a square, diagonal or triangular grid.',
  params: [
    sel('layout', 'Layout', 'diagonal', [['square', 'Square grid'], ['diagonal', 'Diagonal (classic polka)'], ['hex', 'Triangular (closest packing)']]),
    rng('count', 'Dots across', 2, 32, 1, 6, { show: p => p.layout !== 'hex' }),
    sel('hexCount', 'Dots across', 12, HEX_OPTIONS, { show: p => p.layout === 'hex' }),
    sel('shape', 'Shape', 'circle', [['circle', 'Circles'], ['ring', 'Rings'], ['bullseye', 'Bullseyes'], ['square', 'Squares'], ['diamond', 'Diamonds']]),
    rng('size', 'Dot size', 0.1, 1.4, 0.01, 0.5, { hint: 'At 1 the dots touch' }),
    rng('vary', 'Size variation', 0, 1, 0.01, 0, { hint: 'Sizes follow a soft cloud pattern, like a halftone print' }),
    rng('dropout', 'Missing dots', 0, 0.9, 0.01, 0),
    rng('overlay', 'Second colour shift', 0, 0.5, 0.01, 0, { hint: 'Adds a shifted copy of every dot in the last dot colour, like an off-register print' }),
    { id: 'colors', label: 'Dot colours', type: 'gradient', default: [[0, '#f3ecdc'], [1, '#f3ecdc']], hint: 'Each stop is one colour and every dot picks one at random' },
    clr('background', 'Background', '#1f3a5f'),
    depth(),
    SEED,
  ],
  presets: [
    { name: 'Polka', category: 'Patterns', params: {} },
    { name: 'Swiss dot', category: 'Patterns', params: { layout: 'hex', hexCount: 14, size: 0.24, background: '#7c9a92', colors: [[0, '#f8f4ea'], [1, '#f8f4ea']] } },
    { name: 'Halftone', category: 'Patterns', params: { layout: 'hex', hexCount: 26, size: 0.72, vary: 1, background: '#f2ead8', colors: [[0, '#1c2331'], [1, '#1c2331']] } },
    { name: 'Bullseye', category: 'Patterns', params: { layout: 'diagonal', count: 3, shape: 'bullseye', size: 0.86, background: '#f4e9d3', colors: [[0, '#e07a5f'], [0.5, '#3d6b7d'], [1, '#e2b04a']] } },
    { name: 'Confetti dots', category: 'Patterns', params: { layout: 'hex', hexCount: 12, size: 0.6, vary: 0.45, dropout: 0.3, background: '#fbf6ee', colors: [[0, '#ef6f6c'], [0.25, '#f2c14e'], [0.5, '#56b3a2'], [0.75, '#465c8b'], [1, '#f49cbb']], seed: 4 } },
    { name: 'Overprint', category: 'Patterns', params: { layout: 'diagonal', count: 4, size: 0.74, overlay: 0.2, background: '#f7f0e3', colors: [[0, '#f26a5b'], [1, '#41aebd']] } },
  ],
  defines: p => ({ SHAPE: idx(DOT_SHAPES, p.shape) }),
  uniforms(p) {
    let grid, met;
    if (p.layout === 'hex') { const [nx, ny] = hexPair(p.hexCount); grid = [2 * nx, 2 * ny]; met = [0.5, 0.8660254, 1]; }
    else if (p.layout === 'diagonal') { const n = Math.max(1, Math.round(p.count)); grid = [2 * n, 2 * n]; met = [0.70710678, 0.70710678, 1]; }
    else { const n = Math.max(1, Math.round(p.count)); grid = [n, n]; met = [1, 1, 0]; }
    return { uGrid: grid, uMet: met, ...stopUniforms(p.colors) };
  },
  glsl: LIB + PALETTE + /* glsl */`
    #include <noise>
    uniform vec2 uGrid;      // lattice period in grid units (whole numbers)
    uniform vec3 uMet;       // xy: grid units to dot spacings; z = 1: only grid points with even x + y carry a dot

    float dotShape(vec2 d, float R) {
    #if SHAPE == 0
      return length(d) - R;
    #elif SHAPE == 1
      return abs(length(d) - 0.8 * R) - 0.2 * R;
    #elif SHAPE == 2
      return min(abs(length(d) - 0.84 * R) - 0.16 * R, length(d) - 0.4 * R);
    #elif SHAPE == 3
      return sdBox(d, vec2(0.86 * R));
    #else
      return sdBox(vec2(d.x + d.y, d.x - d.y) * 0.70710678, vec2(0.82 * R));
    #endif
    }

    vec4 generate(vec2 uv) {
      vec2 G = uv * uGrid;
      ivec2 per = ivec2(uGrid + 0.5), base = ivec2(floor(G));
      bool stag = uMet.z > 0.5;
      float off = stag ? 0.0 : 0.5;
      float px = uPixel * uGrid.x * uMet.x;
      uint seed = uint(u_seed);
      int nMain = (u_overlay > 0.0 && uStopN > 1) ? uStopN - 1 : uStopN;
      vec3 over = stopColor(u_colors, uStopN - 1);
      vec2 shift = u_overlay * vec2(0.70710678, -0.70710678);
      vec3 col = u_background;
      float rise = 0.0;
      // Neighbours are visited in the same order everywhere, so overlapping dots stack the same way on both
      // sides of the tile edge.
      for (int j = -1; j <= 2; j++) for (int i = -2; i <= 3; i++) {
        ivec2 c = base + ivec2(i, j);
        if (stag && ((c.x + c.y) & 1) != 0) continue;
        uint h = cellHash(c, per, seed), h2 = ihash(h);
        if (hashf(h) < u_dropout) continue;
        vec2 ctr = vec2(c) + off;
        float nz = vnoise(ctr / uGrid * 3.0, vec2(3.0), u_seed + 7.0);
        float R = 0.5 * u_size * mix(1.0, 0.12 + 1.5 * smoothstep(0.15, 0.85, nz), u_vary);
        vec2 d = (G - ctr) * uMet.xy;
        vec3 cm = stopColor(u_colors, min(int(hashf(h2) * float(nMain)), nMain - 1));
        float sd = dotShape(d, R);
        if (u_overlay > 0.0) {
          float sd2 = dotShape(d - shift, R), a2 = cov(sd2, px);
          col = mix(col, over, a2);
          cm = mix(cm, cm * over, a2);
          rise = max(rise, bevel(sd2, 0.06));
        }
        col = mix(col, cm, cov(sd, px));
        rise = max(rise, bevel(sd, 0.06));
      }
      return vec4(col, heightOf(rise, u_depth));
    }`,
});

// ------------------------------------------------------------------------------------------------ stripes
const STRIPE_PATTERNS = ['straight', 'chevron', 'wave', 'scallop', 'herringbone'];
const STRIPE_DIRS = { v: [1, 0], h: [0, 1], d: [1, 1], d2: [1, -1], steep: [2, 1], shallow: [1, 2] };

/** The repeating sequence of bands: start position, colour and height of each. */
function stripeUniforms(p) {
  const ts = stopTs(p.colors), n = ts.length;
  const b = Math.min(0.97, Math.max(0.03, p.balance));
  const grp = (parts) => { const sum = parts.reduce((s, q) => s + q[0], 0); return [[1 - b, 0], ...parts.map(q => [q[0] / sum * b, q[1]])]; };
  let seq;
  switch (p.style) {
    case 'awning': seq = grp([[0.3, 2], [0.5, 0], [4, 1], [0.5, 0], [0.3, 2]]); break;
    case 'candy': seq = grp([[1.3, 1], [0.5, 0], [0.4, 2], [0.5, 0], [1.3, 1]]); break;
    case 'ticking': seq = grp([[0.3, 1], [0.5, 0], [1.6, 1], [0.5, 0], [0.3, 1]]); break;
    case 'multi': seq = ts.map((_, i) => [1 / n, i]); break;
    case 'barcode': {
      const rnd = mulberry32((p.seed | 0) * 7919 + 17);
      seq = [];
      let sum = 0;
      for (let i = 0; i < 14; i++) { const w = [1, 1, 2, 3, 5][Math.floor(rnd() * 5)]; seq.push([w, i % 2]); sum += w; }
      seq = seq.map(q => [q[0] / sum, q[1]]);
      break;
    }
    default: seq = [[1 - b, 0], [b, 1]];
  }
  seq = seq.slice(0, 16);
  const E = new Float32Array(16), C = new Float32Array(16), H = new Float32Array(16);
  let x = 0, minW = 1;
  seq.forEach(([w, ci], i) => { E[i] = x; C[i] = ts[ci % n]; H[i] = p.style === 'multi' ? i % 2 : (ci === 0 ? 0 : 1); x += w; minW = Math.min(minW, w); });
  const rep = Math.max(1, Math.round(p.repeats));
  return {
    uBandE: E, uBandC: C, uBandH: H, uBandN: seq.length, uBandMin: minW,
    uDir: STRIPE_DIRS[p.direction] || [1, 0],
    uHerr: [3, 3 * rep], uHerrC: [ts[0], ts[1 % n], ts[n > 2 ? 2 : 1 % n]],
  };
}

const stripes = defineShaderGenerator({
  id: 'stripes',
  name: 'Stripes & zigzags',
  kind: 'procedural',
  description: 'Awning, ticking and candy stripes, diagonals, chevrons, waves, scallops and herringbone.',
  params: [
    sel('pattern', 'Pattern', 'straight', [['straight', 'Straight stripes'], ['chevron', 'Chevron'], ['wave', 'Waves'], ['scallop', 'Scallops'], ['herringbone', 'Herringbone']]),
    sel('direction', 'Direction', 'v', [['v', 'Vertical'], ['h', 'Horizontal'], ['d', 'Diagonal'], ['d2', 'Diagonal, other way'], ['steep', 'Steep diagonal'], ['shallow', 'Shallow diagonal']], { show: p => p.pattern === 'straight' }),
    sel('style', 'Stripe style', 'awning', [['even', 'Two colours'], ['awning', 'Awning'], ['ticking', 'Ticking'], ['candy', 'Candy'], ['multi', 'Colour bands'], ['barcode', 'Barcode']], { show: p => p.pattern !== 'herringbone' }),
    rng('repeats', 'Repeats', 1, 32, 1, 4),
    rng('balance', 'Stripe width', 0.03, 0.97, 0.01, 0.55, { show: p => p.pattern !== 'herringbone' && p.style !== 'multi' && p.style !== 'barcode', hint: 'Share of each repeat taken by the stripes; small values give pinstripes' }),
    rng('zigs', 'Zigzags across', 1, 24, 1, 6, { show: p => ['chevron', 'wave', 'scallop'].includes(p.pattern) }),
    rng('sharp', 'Zigzag height', 0.1, 3, 0.01, 1, { show: p => ['chevron', 'wave', 'scallop'].includes(p.pattern) }),
    { id: 'colors', label: 'Colours', type: 'gradient', default: [[0, '#f5efe0'], [0.5, '#2f6f73'], [1, '#d9a441']], hint: 'First stop is the ground, the next ones are the stripes' },
    depth(),
    { ...SEED, show: p => p.pattern === 'herringbone' || p.style === 'barcode' },
  ],
  presets: [
    { name: 'Awning', category: 'Patterns', params: {} },
    { name: 'Ticking', category: 'Patterns', params: { style: 'ticking', repeats: 8, balance: 0.34, colors: [[0, '#efe8d8'], [1, '#2c3e5c']] } },
    { name: 'Candy', category: 'Patterns', params: { direction: 'd', style: 'candy', repeats: 4, balance: 0.6, colors: [[0, '#fbf7f0'], [0.5, '#c8323c'], [1, '#3f8f5f']] } },
    { name: 'Chevron', category: 'Patterns', params: { pattern: 'chevron', style: 'multi', repeats: 3, zigs: 6, sharp: 1, colors: [[0, '#f2efe6'], [0.33, '#e0a526'], [0.66, '#3b4a5a'], [1, '#8fb8b0']] } },
    { name: 'Waves', category: 'Patterns', params: { pattern: 'wave', style: 'multi', repeats: 3, zigs: 3, sharp: 0.55, colors: [[0, '#12355b'], [0.33, '#2d6a8f'], [0.66, '#7fb7c9'], [1, '#e8f1f2']] } },
    { name: 'Herringbone', category: 'Patterns', params: { pattern: 'herringbone', repeats: 3, colors: [[0, '#3a2d24'], [0.5, '#c89b6a'], [1, '#a87848']] }, post: { relief: 0.3 } },
  ],
  defines: p => ({ PATTERN: idx(STRIPE_PATTERNS, p.pattern) }),
  uniforms: p => stripeUniforms(p),
  glsl: LIB + /* glsl */`
    uniform float uBandE[16];
    uniform float uBandC[16];
    uniform float uBandH[16];
    uniform int uBandN;
    uniform float uBandMin;
    uniform vec2 uDir;       // whole-number direction, so stripes meet themselves across the tile edge
    uniform vec2 uHerr;      // herringbone: brick length in cells, cells per tile along the diagonal
    uniform vec3 uHerrC;

    vec4 generate(vec2 uv) {
    #if PATTERN == 4
      // Bricks k cells long, laid on a grid turned 45 degrees: the zigzag runs straight up the tile.
      float k = uHerr.x, M = uHerr.y;
      vec2 q = vec2(uv.x + uv.y, uv.x - uv.y) * M;
      vec2 c = floor(q), fq = q - c;
      float m = mod(c.x - c.y, 2.0 * k);
      bool hz = m < k;
      float along = hz ? m + fq.x : m - k + 1.0 - fq.y;
      float across = hz ? fq.y : fq.x;
      vec2 id = hz ? vec2(c.x - m, c.y) : vec2(c.x, c.y + m - k);
      float tone = hashf(cellHash(ivec2(id), ivec2(M + 0.5), uint(u_seed))) - 0.5;
      float d = min(min(along, k - along), min(across, 1.0 - across));
      float px = uPixel * M * 1.41421356, g = 0.04;
      vec3 brick = ramp(u_colors, hz ? uHerrC.y : uHerrC.z) * (1.0 + 0.22 * tone);
      vec3 col = mix(brick, ramp(u_colors, uHerrC.x), cov(d - g, px));
      return vec4(col, heightOf(smoothstep(g, g + 0.1, d), u_depth));
    #else
      float R = floor(u_repeats + 0.5), Z = floor(u_zigs + 0.5), A = 0.5 * u_sharp / Z;
      float t, g;            // stripe coordinate (one unit per repeat) and how fast it changes per tile unit
    #if PATTERN == 0
      t = dot(uv, uDir) * R; g = length(uDir) * R;
    #elif PATTERN == 1
      t = (uv.y + A * (1.0 - abs(2.0 * fract(uv.x * Z) - 1.0))) * R;
      g = R * sqrt(1.0 + u_sharp * u_sharp);
    #elif PATTERN == 2
      float ph = TAU * uv.x * Z, sl = 0.5 * PI * u_sharp * sin(ph);
      t = (uv.y + A * (0.5 - 0.5 * cos(ph))) * R;
      g = R * sqrt(1.0 + sl * sl);
    #else
      float s = 2.0 * fract(uv.x * Z) - 1.0, y = sqrt(max(1.0 - s * s, 0.0)), sl = u_sharp * s / max(y, 0.08);
      t = (uv.y + A * y) * R;
      g = R * sqrt(1.0 + sl * sl);
    #endif
      float f = fract(t), w = g * uPixel, hb = min(0.3 * uBandMin, g * 0.006);
      vec3 col = ramp(u_colors, uBandC[uBandN - 1]);
      float rise = uBandH[uBandN - 1];
      for (int i = 0; i < 16; i++) {
        if (i >= uBandN) break;
        float e = f - uBandE[i];
        col = mix(col, ramp(u_colors, uBandC[i]), clamp(e / w + 0.5, 0.0, 1.0));
        rise = mix(rise, uBandH[i], smoothstep(-hb, hb, e));
      }
      col = mix(col, ramp(u_colors, uBandC[0]), clamp((f - 1.0) / w + 0.5, 0.0, 1.0));
      rise = mix(rise, uBandH[0], smoothstep(-hb, hb, f - 1.0));
      return vec4(col, heightOf(rise, u_depth));
    #endif
    }`,
});

// ------------------------------------------------------------------------------------------------ checks
const CHECK_PATTERNS = ['checker', 'graph', 'buffalo', 'windowpane', 'harlequin', 'argyle', 'pixel'];

const checks = defineShaderGenerator({
  id: 'checks',
  name: 'Checks & grids',
  kind: 'procedural',
  description: 'Checkerboard, graph paper, buffalo check, windowpane, harlequin diamonds, argyle and pixel mosaic.',
  params: [
    sel('pattern', 'Pattern', 'checker', [['checker', 'Checkerboard'], ['graph', 'Graph paper'], ['buffalo', 'Buffalo check'], ['windowpane', 'Windowpane'], ['harlequin', 'Harlequin diamonds'], ['argyle', 'Argyle'], ['pixel', 'Pixel mosaic']]),
    rng('count', 'Repeats', 1, 24, 1, 4),
    rng('rows', 'Rows', 1, 24, 1, 3, { show: p => p.pattern === 'harlequin' || p.pattern === 'argyle', hint: 'Fewer rows than repeats gives tall diamonds' }),
    rng('sub', 'Small squares per big one', 2, 10, 1, 5, { show: p => p.pattern === 'graph' }),
    rng('line', 'Line width', 0.05, 1, 0.01, 0.4, { show: p => ['graph', 'windowpane', 'argyle', 'pixel'].includes(p.pattern) }),
    rng('band', 'Band width', 0.1, 0.9, 0.01, 0.5, { show: p => p.pattern === 'buffalo' }),
    clr('ground', 'Ground', '#f1ead9'),
    clr('color1', 'Main colour', '#3f4a3c'),
    clr('color2', 'Second colour', '#b7c4a8', { show: p => p.pattern !== 'checker' && p.pattern !== 'harlequin' }),
    depth(),
    { ...SEED, show: p => p.pattern === 'pixel' },
  ],
  presets: [
    { name: 'Checkerboard', category: 'Patterns', params: {} },
    { name: 'Graph paper', category: 'Patterns', params: { pattern: 'graph', count: 4, sub: 5, line: 0.35, ground: '#f6f2e4', color1: '#4f9199', color2: '#b4d2cf' } },
    { name: 'Buffalo check', category: 'Patterns', params: { pattern: 'buffalo', count: 4, ground: '#b4232a', color1: '#161214', color2: '#5c1216' } },
    { name: 'Harlequin', category: 'Patterns', params: { pattern: 'harlequin', count: 6, rows: 4, ground: '#f0e4c8', color1: '#1f5a5e' } },
    { name: 'Argyle', category: 'Patterns', params: { pattern: 'argyle', count: 4, rows: 3, line: 0.4, ground: '#2b3a55', color1: '#8c99a8', color2: '#e2574c' } },
    { name: 'Pixel mosaic', category: 'Patterns', params: { pattern: 'pixel', count: 16, line: 0.3, ground: '#10202b', color1: '#1b6f7a', color2: '#bfe3c9' } },
  ],
  defines: p => ({ PATTERN: idx(CHECK_PATTERNS, p.pattern) }),
  glsl: LIB + /* glsl */`
    float soft(float d, float w) { return smoothstep(-w, w, -d); }
    float xor2(float a, float b) { return a + b - 2.0 * a * b; }

    vec4 generate(vec2 uv) {
      float n = floor(u_count + 0.5), px = uPixel;
      vec2 p = uv * n;
      vec3 col; float rise;
    #if PATTERN == 0
      // two squares per repeat; q = signed distance to the nearest square edge along each axis
      vec2 q = (abs(fract(p + 0.25) - 0.5) - 0.25) / n;
      col = mix(u_ground, u_color1, xor2(cov(q.x, px), cov(q.y, px)));
      float bw = min(0.008, 0.08 / n);
      rise = xor2(soft(q.x, bw), soft(q.y, bw));
    #elif PATTERN == 1
      float S = floor(u_sub + 0.5), hw = 0.006 * u_line;
      vec2 dM = abs(fract(p + 0.5) - 0.5) / n, dm = abs(fract(p * S + 0.5) - 0.5) / (n * S);
      float aM = max(line(dM.x, hw, px), line(dM.y, hw, px)), am = max(line(dm.x, 0.4 * hw, px), line(dm.y, 0.4 * hw, px));
      col = mix(mix(u_ground, u_color2, am), u_color1, aM);
      rise = 1.0 - max(aM, 0.6 * am);
    #elif PATTERN == 2
      vec2 q = (abs(fract(p) - 0.5) - 0.5 * u_band) / n;
      float ax = cov(q.x, px), ay = cov(q.y, px);
      col = mix(mix(u_ground, u_color2, max(ax, ay)), u_color1, ax * ay);
      float bw = min(0.008, 0.08 / n);
      rise = 0.5 * (soft(q.x, bw) + soft(q.y, bw));
    #elif PATTERN == 3
      float hw = 0.008 * u_line;
      vec2 d1 = abs(fract(p + 0.5) - 0.5) / n, d2 = abs(fract(p) - 0.5) / n;
      float a1 = max(line(d1.x, hw, px), line(d1.y, hw, px)), a2 = max(line(d2.x, hw, px), line(d2.y, hw, px));
      col = mix(mix(u_ground, u_color2, a2), u_color1, a1);
      rise = 1.0 - max(a1, a2);
    #elif PATTERN == 4 || PATTERN == 5
      // diamonds are unit squares in the turned coordinates (a, b)
      vec2 P = uv * vec2(n, floor(u_rows + 0.5));
      vec2 ab = vec2(P.x + P.y, P.x - P.y);
      float L = length(vec2(n, floor(u_rows + 0.5)));
      vec2 q = (abs(fract(ab * 0.5 + 0.25) - 0.5) - 0.25) * 2.0 / L;
      col = mix(u_ground, u_color1, xor2(cov(q.x, px), cov(q.y, px)));
      float bw = min(0.008, 0.1 / L);
      rise = xor2(soft(q.x, bw), soft(q.y, bw));
    #if PATTERN == 5
      // stitched lines through the middle of the diamonds
      float hw = 0.007 * u_line, D = 7.0;
      vec2 dl = abs(fract(ab) - 0.5) / L;
      vec2 dash = (abs(fract(ab.yx * D) - 0.5) - 0.3) / (D * L);
      float al = max(cov(max(dl.x - hw, dash.x), px), cov(max(dl.y - hw, dash.y), px));
      col = mix(col, u_color2, al);
      rise = mix(rise, 1.0, al);
    #endif
    #else
      vec2 c = floor(p), f = p - c - 0.5;
      float r = cellRand(c, vec2(n), u_seed);
      float d = (max(abs(f.x), abs(f.y)) - 0.5 + 0.12 * u_line) / n;
      col = mix(u_ground, mix(u_color1, u_color2, floor(r * 5.0) / 4.0), cov(d, px));
      rise = bevel(d, min(0.01, 0.15 / n)) * (0.7 + 0.3 * r);
    #endif
      return vec4(col, heightOf(rise, u_depth));
    }`,
});

// ------------------------------------------------------------------------------------------------ hexagons
const HEX_PATTERNS = ['tiles', 'honeycomb', 'nested', 'cubes', 'triangles'];

const hexagons = defineShaderGenerator({
  id: 'hexagons',
  name: 'Hexagons',
  kind: 'procedural',
  description: 'Hex tiles, honeycomb, nested hexagons, tumbling blocks and triangle facets.',
  params: [
    sel('pattern', 'Pattern', 'tiles', [['tiles', 'Hex tiles'], ['honeycomb', 'Honeycomb'], ['nested', 'Nested hexagons'], ['cubes', 'Tumbling blocks'], ['triangles', 'Triangles']]),
    sel('count', 'Hexagons across', 12, HEX_OPTIONS, { hint: 'The lattice is stretched by up to 1 % so a whole number of columns and an even number of rows fit the square tile exactly' }),
    rng('gap', 'Gap / line width', 0, 0.3, 0.005, 0.06, { hint: 'Width of the grout, the honeycomb walls or the seams between faces' }),
    rng('bevel', 'Bevel', 0, 1, 0.01, 0.4, { show: p => p.pattern === 'tiles', hint: 'Softness of the tile edge in the height map' }),
    rng('rings', 'Rings', 2, 8, 1, 4, { show: p => p.pattern === 'nested' }),
    rng('vary', 'Colour variety', 0, 1, 0.01, 0.6, { show: p => p.pattern === 'nested', hint: 'How much each hexagon shifts along the colour list' }),
    rng('tone', 'Tone variation', 0, 0.6, 0.01, 0.12, { show: p => p.pattern !== 'nested', hint: 'Random lighter and darker shades' }),
    { id: 'colors', label: 'Colours', type: 'gradient', default: [[0, '#e9e1cf'], [0.34, '#7d9a86'], [0.67, '#c8795a'], [1, '#35546a']], hint: 'Each stop is one colour. Tumbling blocks use the first three as top, left and right faces' },
    clr('lines', 'Grout / line colour', '#d8d2c4'),
    depth(),
    { ...SEED, show: p => p.pattern !== 'cubes' },
  ],
  presets: [
    { name: 'Hex floor tile', category: 'Patterns', params: {}, post: { relief: 0.25 } },
    { name: 'Honeycomb', category: 'Patterns', params: { pattern: 'honeycomb', count: 12, gap: 0.07, tone: 0.1, lines: '#b9801b', colors: [[0, '#f3d27a'], [0.5, '#f0c14f'], [1, '#f7dc97']] } },
    { name: 'Tumbling blocks', category: 'Patterns', params: { pattern: 'cubes', count: 12, gap: 0.03, tone: 0, lines: '#16222c', colors: [[0, '#f2e6c9'], [0.5, '#4b7f8c'], [1, '#243f57']] } },
    { name: 'Nested hex', category: 'Patterns', params: { pattern: 'nested', count: 7, rings: 4, gap: 0.03, vary: 0.8, lines: '#1a2a40', colors: [[0, '#1d2f4a'], [0.34, '#e8dcbc'], [0.67, '#b5543a'], [1, '#6f8f8a']] } },
    { name: 'Low-poly facets', category: 'Patterns', params: { pattern: 'triangles', count: 14, gap: 0.0, tone: 0.3, lines: '#0e3a40', colors: [[0, '#0f5a63'], [0.3, '#1c8a8f'], [0.6, '#6cc3b6'], [1, '#c9e8d6']] }, post: { relief: 0.2 } },
    { name: 'Retro bathroom tile', category: 'Patterns', params: { pattern: 'tiles', count: 26, gap: 0.1, bevel: 0.2, tone: 0.06, lines: '#7d807c', colors: [[0, '#f4ece0'], [0.5, '#e6b0a4'], [1, '#9cc4b8']] }, post: { relief: 0.3 } },
  ],
  defines: p => ({ PATTERN: idx(HEX_PATTERNS, p.pattern) }),
  uniforms(p) {
    const [nx, ny] = hexPair(p.count);
    return { uHex: [nx, ny], ...stopUniforms(p.colors) };
  },
  glsl: LIB + PALETTE + HEXLIB + /* glsl */`
    // Hexagon (flat sides left and right, apothem 0.5); negative inside.
    float hexSd(vec2 d) { vec2 a = abs(d); return max(a.x, dot(a, vec2(0.5, 0.8660254))) - 0.5; }

    vec4 generate(vec2 uv) {
      vec2 p = vec2(uv.x * uHex.x, uv.y * uHex.y * SQ3);
      float px = uPixel * 0.5 * (uHex.x + uHex.y * SQ3);
      vec4 hc = hexCell(p);
      vec2 d = hc.xy;
      ivec2 id = ivec2(floor(hc.zw + 0.5)), per = ivec2(2.0 * uHex + 0.5);
      uint h = cellHash(id, per, uint(u_seed));
      float r1 = hashf(h), r2 = hashf(ihash(h));
      float sd = hexSd(d), de = -sd, g = 0.5 * u_gap;
      float rad = length(d), ang = atan(d.y, d.x);
      vec3 col; float rise;
    #if PATTERN == 0
      vec3 tile = stopColor(u_colors, int(r1 * float(uStopN))) * (1.0 + u_tone * (r2 - 0.5));
      float sdt = g - de;
      col = mix(u_lines, tile, cov(sdt, px));
      rise = bevel(sdt, 0.02 + 0.3 * u_bevel);
    #elif PATTERN == 1
      vec3 fill = stopColor(u_colors, int(r1 * float(uStopN))) * (1.0 + u_tone * (r2 - 0.5));
      float wall = line(sd, g, px), inner = line(sd + g + 0.1, 0.012, px);
      col = mix(fill, u_lines, wall);
      col = mix(col, u_lines, 0.75 * inner);
      rise = max(wall, 0.45 * inner);
    #elif PATTERN == 2
      float n = floor(u_rings + 0.5), bw = 0.5 / n;
      float pos = clamp(de / bw, 0.0, n - 0.0001);
      float b = floor(pos), fr = pos - b;
      int bi = int(b), ni = int(n), off = int(floor(r1 * float(uStopN) * u_vary));
      vec3 cB = stopColor(u_colors, bi + off), cL = stopColor(u_colors, max(bi - 1, 0) + off), cH = stopColor(u_colors, min(bi + 1, ni - 1) + off);
      float wl = bi > 0 ? clamp(0.5 - fr * bw / px, 0.0, 1.0) : 0.0;
      float wh = bi < ni - 1 ? clamp(0.5 - (1.0 - fr) * bw / px, 0.0, 1.0) : 0.0;
      col = mix(mix(cB, cL, wl), cH, wh);
      float wall = line(sd, g, px);
      col = mix(col, u_lines, wall);
      rise = (b + smoothstep(0.0, 0.35, fr)) / n * (1.0 - 0.8 * wall);
    #elif PATTERN == 3
      float u = mod(ang - PI / 2.0 + PI / 3.0, TAU / 3.0) - PI / 3.0;
      float dr = rad * sin(PI / 3.0 - abs(u));
      int face = int(floor(mod(ang - PI / 6.0, TAU) / (TAU / 3.0)));
      vec3 fc = stopColor(u_colors, face) * (1.0 + u_tone * (r1 - 0.5));
      float sdt = g - min(de, dr);
      col = mix(u_lines, fc, cov(sdt, px));
      rise = bevel(sdt, 0.04) * (face == 0 ? 1.0 : (face == 1 ? 0.8 : 0.62));
    #else
      float u = mod(ang - PI / 6.0, PI / 3.0) - PI / 6.0;
      float dr = rad * sin(PI / 6.0 - abs(u));
      int j = int(floor(mod(ang - PI / 6.0, TAU) / (PI / 3.0)));
      float rt = hashf(ihash(h ^ (uint(j + 1) * 2654435761u)));
      float rs = rt * float(uStopN);
      vec3 tc = stopColor(u_colors, int(rs)) * (1.0 + u_tone * (fract(rs) - 0.5));
      float sdt = g - min(de, dr);
      col = mix(u_lines, tc, cov(sdt, px));
      rise = bevel(sdt, 0.04) * (0.45 + 0.55 * fract(rs));
    #endif
      return vec4(col, heightOf(rise, u_depth));
    }`,
});

// ------------------------------------------------------------------------------------------------ truchet
const TRUCHET_PATTERNS = ['arcs', 'triangles', 'multi', 'weave'];

const truchet = defineShaderGenerator({
  id: 'truchet',
  name: 'Truchet tiles',
  kind: 'procedural',
  description: 'Randomly turned quarter-circle arcs, two-colour Smith tiles, diagonal triangles, parallel-line arcs and over-under weaves.',
  params: [
    sel('pattern', 'Pattern', 'arcs', [['arcs', 'Quarter-circle arcs'], ['triangles', 'Diagonal triangles'], ['multi', 'Parallel lines'], ['weave', 'Woven ribbons']]),
    rng('count', 'Cells across', 2, 32, 1, 8, { hint: 'Fill and weave styles need an even number and round up to one' }),
    rng('levels', 'Lines per path', 2, 5, 1, 3, { show: p => p.pattern === 'multi', hint: 'Number of parallel lines that run side by side along each path' }),
    rng('width', 'Line width', 0.03, 0.45, 0.005, 0.14, { show: p => p.pattern !== 'triangles' }),
    { id: 'fill', label: 'Fill the shapes', type: 'toggle', default: false, show: p => p.pattern === 'arcs', hint: 'Two-colour Smith tiles: the arcs become the borders of filled shapes' },
    clr('ground', 'Ground', '#efe6d2'),
    clr('color1', 'Line colour', '#22405a', { hint: 'The arcs and ribbons; the first triangle colour' }),
    clr('color2', 'Second colour', '#d28a4a', { show: p => p.pattern === 'triangles' || p.pattern === 'weave' || (p.pattern === 'arcs' && p.fill) }),
    depth(),
    SEED,
  ],
  presets: [
    { name: 'Truchet arcs', category: 'Patterns', params: {} },
    { name: 'Smith tiles', category: 'Patterns', params: { fill: true, width: 0.06, ground: '#1c2a3a', color2: '#e8d9b5', color1: '#c4623f' } },
    { name: 'Terracotta maze', category: 'Patterns', params: { count: 12, width: 0.3, ground: '#d9c3a0', color1: '#8a3b2a' } },
    { name: 'Diagonal facets', category: 'Patterns', params: { pattern: 'triangles', count: 10, ground: '#f2e8d5', color1: '#2e5e6e', color2: '#d28a4a' } },
    { name: 'Gilded lines', category: 'Patterns', params: { pattern: 'multi', count: 5, levels: 3, width: 0.35, ground: '#1d1a2b', color1: '#e3b469' } },
    { name: 'Celtic weave', category: 'Patterns', params: { pattern: 'weave', count: 8, width: 0.3, ground: '#26382f', color1: '#d6c28a', color2: '#0f1a14' }, post: { relief: 0.3 } },
  ],
  defines: p => ({ PATTERN: idx(TRUCHET_PATTERNS, p.pattern) }),
  uniforms(p) {
    let n = Math.max(2, Math.round(p.count));
    if (p.pattern === 'weave' || (p.pattern === 'arcs' && p.fill)) n += n & 1;
    return { uN: n, uLevels: Math.round(p.levels) };
  },
  glsl: LIB + /* glsl */`
    uniform float uN;
    uniform int uLevels;

    vec4 generate(vec2 uv) {
      float S = uN;
      vec2 q = uv * S, fl = floor(q), f = q - fl;
      ivec2 c = ivec2(fl), per = ivec2(S + 0.5);
      uint h = cellHash(c, per, uint(u_seed) + 4242u);
      float r = hashf(h), px = uPixel * S;
      bool par = ((c.x + c.y) & 1) != 0;
      bool flip = r < 0.5;
      vec2 A = flip ? vec2(1.0, 0.0) : vec2(0.0), B = flip ? vec2(0.0, 1.0) : vec2(1.0);
      float dA = length(f - A), dB = length(f - B);
      vec3 col = u_ground; float rise = 0.0;
    #if PATTERN == 0
      float hw = 0.5 * u_width;
      float d = min(abs(dA - 0.5), abs(dB - 0.5));
      if (u_fill > 0.5) {
        // Colour by the parity of the lattice corner the arcs curl around, so regions join up across cells.
        bool vp = ((c.x + c.y + (flip ? 1 : 0)) & 1) != 0;
        float cin = cov(min(dA, dB) - 0.5, px);
        col = mix(vp ? u_color2 : u_ground, vp ? u_ground : u_color2, cin);
        rise = 0.3 * mix(vp ? 1.0 : 0.0, vp ? 0.0 : 1.0, cin);
      }
      float a = line(d, hw, px);
      col = mix(col, u_color1, a);
      rise = max(rise, bevel(d - hw, max(hw, 0.0001)));
    #elif PATTERN == 1
      float s = (flip ? f.x + f.y - 1.0 : f.x - f.y) * 0.70710678;
      float r0 = hashf(ihash(h)), r1 = hashf(ihash(h + 1u));
      vec3 c0 = r0 < 0.4 ? u_ground : (r0 < 0.7 ? u_color1 : u_color2);
      vec3 c1 = r1 < 0.4 ? u_ground : (r1 < 0.7 ? u_color1 : u_color2);
      float k = clamp(s / px + 0.5, 0.0, 1.0);
      col = mix(c0, c1, k);
      rise = mix(0.3 + 0.7 * r0, 0.3 + 0.7 * r1, k);
    #elif PATTERN == 2
      // Parallel arcs between radius 0.3 and 0.7: the two corner families never cross (0.7 + 0.7 < sqrt 2).
      float L = float(uLevels), sp = 0.4 / (L - 1.0), hw = 0.5 * u_width * sp;
      float d = 1e5;
      for (int k = 0; k < 5; k++) {
        if (k >= uLevels) break;
        float rk = 0.3 + sp * float(k);
        d = min(d, min(abs(dA - rk), abs(dB - rk)));
      }
      col = mix(col, u_color1, line(d, hw, px));
      rise = bevel(d - hw, max(hw, 0.0001));
    #else
      float hw = 0.4 * u_width, ol = 0.035;
      if (r < 0.6667) {
        float d = min(abs(dA - 0.5), abs(dB - 0.5));
        col = mix(col, u_color2, cov(d - hw - ol, px));
        col = mix(col, u_color1, cov(d - hw, px));
        rise = 0.8 * bevel(d - hw, hw);
      } else {
        bool hOver = !par;
        float dh = abs(f.y - 0.5), dv = abs(f.x - 0.5);
        float d1 = hOver ? dv : dh, d2 = hOver ? dh : dv;
        vec3 rib = u_color1 * (1.0 - 0.3 * smoothstep(hw + ol + 0.12, hw + ol, d2));
        col = mix(col, u_color2, cov(d1 - hw - ol, px));
        col = mix(col, rib, cov(d1 - hw, px));
        col = mix(col, u_color2, cov(d2 - hw - ol, px));
        col = mix(col, u_color1, cov(d2 - hw, px));
        rise = max(0.6 * bevel(d1 - hw, hw), bevel(d2 - hw, hw));
      }
    #endif
      return vec4(col, heightOf(rise, u_depth));
    }`,
});

// ------------------------------------------------------------------------------------------------ japanese
const JP_PATTERNS = ['seigaiha', 'asanoha', 'shippo', 'kikko', 'sayagata', 'yagasuri', 'uroko'];
const JP_HEX = ['asanoha', 'kikko'];
const GRAINS = ['none', 'paper', 'fabric'];

/** Surface grain shared by the print-like generators: washi paper fibres or a plain cotton weave. */
const GRAIN_GLSL = /* glsl */`
    #include <fbm>
    float grainAt(vec2 uv) {
    #if GRAIN == 1
      float g = 0.55 * fbm(uv * 48.0, vec2(48.0), u_seed + 11.0, 4);
      g += 0.45 * pnoise(uv * vec2(24.0, 160.0), vec2(24.0, 160.0), u_seed + 5.0) * pnoise(uv * vec2(160.0, 20.0), vec2(160.0, 20.0), u_seed + 9.0);
      return g;
    #elif GRAIN == 2
      vec2 q = uv * 112.0;
      ivec2 c = ivec2(floor(q));
      vec2 f = q - vec2(c);
      bool o = ((c.x + c.y) & 1) == 0;
      float crown = o ? sin(PI * f.y) : sin(PI * f.x);
      float slub = vnoise(o ? vec2(q.y * 0.5, float(c.x)) : vec2(q.x * 0.5, float(c.y)), vec2(56.0, 112.0), u_seed + 3.0);
      return (crown - 0.6) * 0.9 + 0.35 * (slub - 0.5);
    #else
      return 0.0;
    #endif
    }
`;

const japanese = defineShaderGenerator({
  id: 'japanese',
  name: 'Japanese patterns',
  kind: 'procedural',
  description: 'Traditional wagara: wave scales, hemp leaf, linked circles, tortoise shell, key fret, arrow feathers and triangle scales.',
  post: { relief: 0.15 },
  params: [
    sel('pattern', 'Pattern', 'seigaiha', [['seigaiha', 'Seigaiha (wave scales)'], ['asanoha', 'Asanoha (hemp leaf)'], ['shippo', 'Shippo (linked circles)'], ['kikko', 'Kikko (tortoise shell)'], ['sayagata', 'Sayagata (key fret)'], ['yagasuri', 'Yagasuri (arrow feathers)'], ['uroko', 'Uroko (triangle scales)']]),
    rng('count', 'Repeats across', 2, 24, 1, 6, { show: p => !JP_HEX.includes(p.pattern) }),
    sel('hexCount', 'Repeats across', 7, HEX_OPTIONS, { show: p => JP_HEX.includes(p.pattern) }),
    rng('weight', 'Line weight', 0, 1, 0.01, 0.4),
    rng('rings', 'Rings per scale', 2, 7, 1, 4, { show: p => p.pattern === 'seigaiha' }),
    clr('ground', 'Ground', '#1f3b63'),
    clr('ink', 'Line colour', '#efe7d4'),
    clr('accent', 'Accent', '#a8503e', { hint: 'Fills one set of shapes: scale centres, leaves, lenses, shell centres, feathers or triangles' }),
    { type: 'group', label: 'Surface' },
    sel('surface', 'Grain', 'paper', [['none', 'None (flat print)'], ['paper', 'Washi paper'], ['fabric', 'Woven cotton']]),
    rng('grain', 'Grain strength', 0, 1, 0.01, 0.35, { show: p => p.surface !== 'none' }),
    depth(0.35),
    { ...SEED, show: p => p.surface !== 'none' },
  ],
  presets: [
    { name: 'Seigaiha waves', category: 'Patterns', params: { count: 4 } },
    { name: 'Asanoha hemp leaf', category: 'Patterns', params: { pattern: 'asanoha', hexCount: 7, weight: 0.3, ground: '#f1e9d8', ink: '#b3343a', accent: '#ead9c2', surface: 'paper', grain: 0.4 } },
    { name: 'Shippo linked circles', category: 'Fabric', params: { pattern: 'shippo', count: 6, weight: 0.35, ground: '#2d3e2f', ink: '#d8b56a', accent: '#41583f', surface: 'fabric', grain: 0.45 }, post: { relief: 0.2 } },
    { name: 'Kikko tortoise shell', category: 'Patterns', params: { pattern: 'kikko', hexCount: 7, weight: 0.45, ground: '#5a1f26', ink: '#e7c98a', accent: '#7c2f35', surface: 'paper', grain: 0.3 } },
    { name: 'Sayagata damask', category: 'Fabric', params: { pattern: 'sayagata', count: 4, weight: 0.45, ground: '#6c2f4f', ink: '#a5577c', accent: '#6c2f4f', surface: 'fabric', grain: 0.4 }, post: { relief: 0.25 } },
    { name: 'Yagasuri arrow feathers', category: 'Fabric', params: { pattern: 'yagasuri', count: 8, weight: 0.25, ground: '#f3ecdf', ink: '#3b2347', accent: '#6b3f86', surface: 'fabric', grain: 0.3 } },
    { name: 'Uroko scales', category: 'Patterns', params: { pattern: 'uroko', count: 8, weight: 0, ground: '#f2ead6', ink: '#1c1c1c', accent: '#2a2a33', surface: 'paper', grain: 0.45 } },
  ],
  defines: p => ({ PAT: idx(JP_PATTERNS, p.pattern), GRAIN: idx(GRAINS, p.surface) }),
  uniforms(p) {
    const n = Math.max(2, Math.round(p.count));
    let grid = [n, n];
    if (p.pattern === 'sayagata') grid = [5 * Math.max(1, Math.round(n / 2)), 0];
    else if (p.pattern === 'yagasuri') { const c = 2 * Math.max(1, Math.round(n / 2)); grid = [c, 2 * Math.round(c * 0.7)]; }
    else if (p.pattern === 'uroko') grid = [n, 2 * Math.max(1, Math.round(n / Math.sqrt(3)))];
    return { uGrid: grid, uHex: hexPair(p.hexCount) };
  },
  glsl: LIB + HEXLIB + GRAIN_GLSL + /* glsl */`
    uniform vec2 uGrid;

    float hexSd(vec2 d) { vec2 a = abs(d); return max(a.x, dot(a, vec2(0.5, 0.8660254))) - 0.5; }

    vec4 generate(vec2 uv) {
      vec3 col = u_ground;
      float a = 0.0, fillA = 0.0, rise = 0.0, wt = u_weight;
    #if PAT == 0
      // Circles of radius 1, two apart, rows half a radius apart and shifted every other row (4n rows).
      float n = uGrid.x, K = floor(u_rings + 0.5);
      vec2 p = uv * 2.0 * n;
      float px = uPixel * 2.0 * n, w = (0.04 + 0.46 * wt) * 0.5 / K;
      int jlo = int(ceil((p.y - 1.0 - w) * 2.0));
      float d = 2.0;
      for (int k = 0; k < 5; k++) {
        int j = jlo + k;
        float xo = float(j & 1), cy = 0.5 * float(j);
        float cx = 2.0 * floor((p.x - xo) * 0.5 + 0.5) + xo;
        float r = length(p - vec2(cx, cy));
        if (r < 1.0 + w + px) { d = r; break; }
      }
      float ring = d * K, ri = floor(ring + 0.5);
      float dl = abs(ring - ri) / K;
      a = ri >= 1.0 ? line(dl, w, px) : 0.0;
      fillA = cov(d - 1.0 / K + w, px);
      rise = max(a, 0.35 * (1.0 - d * d));
    #elif PAT == 1 || PAT == 3
      vec2 p = vec2(uv.x * uHex.x, uv.y * uHex.y * SQ3);
      float px = uPixel * 0.5 * (uHex.x + uHex.y * SQ3);
      vec2 d = hexCell(p).xy;
    #if PAT == 1
      // Each lattice point sends six triangle edges and six medians to the corners of its cell.
      float r = length(d), ang = atan(d.y, d.x), sec = PI / 6.0;
      float k = floor(ang / sec), fa = ang - k * sec;
      float dl = r * sin(min(fa, sec - fa));
      float w = 0.006 + 0.045 * wt;
      a = line(dl, w, px);
      fillA = mod(k, 2.0) < 0.5 ? 1.0 : 0.0;
      rise = max(a, 0.35 * fillA * smoothstep(0.0, 0.08, dl));
    #else
      float sd = hexSd(d), w = 0.008 + 0.05 * wt, inset = 0.1 + 2.0 * w;
      a = max(line(sd, w, px), line(sd + inset, 0.6 * w, px));
      fillA = cov(sd + inset, px);
      rise = max(a, bevel(sd + inset, 0.15) * 0.6);
    #endif
    #elif PAT == 2
      // Circles through the corners of their square cell: each overlaps four neighbours by a quarter.
      float n = uGrid.x;
      vec2 p = uv * n, b = floor(p);
      float px = uPixel * n, w = 0.008 + 0.05 * wt, dl = 1.0, inside = 0.0;
      for (int i = 0; i < 4; i++) {
        vec2 c = b + vec2(i & 1, i >> 1);
        float r = length(p - c) - 0.70710678;
        dl = min(dl, abs(r));
        inside += cov(r, px);
      }
      a = line(dl, w, px);
      fillA = clamp(inside - 1.0, 0.0, 1.0);
      rise = max(a, 0.25 + 0.35 * fillA);
    #elif PAT == 4
      // Interlocking manji on a lattice of index 10 (vertex class 3x + y mod 10), turned 45 degrees.
      float S = uGrid.x;
      vec2 p = vec2(uv.x + uv.y, uv.y - uv.x) * S;
      float px = uPixel * S * 1.41421356, w = 0.12 + 0.2 * wt;
      ivec2 v = ivec2(floor(p + 0.5));
      vec2 d = p - vec2(v);
      const int HM = 933, VM = 633;
      #define CLS(q) ((((3 * (q).x + (q).y) % 10) + 10) % 10)
      float sd = 1e5;
      if (((HM >> CLS(v)) & 1) != 0) sd = min(sd, max(abs(d.y) - w, -d.x - w));
      if (((HM >> CLS(v - ivec2(1, 0))) & 1) != 0) sd = min(sd, max(abs(d.y) - w, d.x - w));
      if (((VM >> CLS(v)) & 1) != 0) sd = min(sd, max(abs(d.x) - w, -d.y - w));
      if (((VM >> CLS(v - ivec2(0, 1))) & 1) != 0) sd = min(sd, max(abs(d.x) - w, d.y - w));
      a = cov(sd, px);
      rise = bevel(sd, 0.12);
    #elif PAT == 5
      // Columns of chevron feathers; every other column is shifted half a feather, so the arrows stagger.
      float C = uGrid.x, R = uGrid.y, A = 0.45;
      vec2 q = uv * vec2(C, R);
      float ci = floor(q.x), f = q.x - ci - 0.5;
      bool odd = mod(ci, 2.0) > 0.5;
      float t = q.y + (odd ? 0.5 : 0.0) + 2.0 * A * abs(f);
      float b = floor(t), ft = t - b;
      float g = length(vec2(2.0 * A * C, R)), tp = uPixel * g;
      float kA = mod(b + ci, 2.0);
      float flip = max(clamp(0.5 - ft / tp, 0.0, 1.0), clamp(0.5 - (1.0 - ft) / tp, 0.0, 1.0));
      fillA = mix(kA, 1.0 - kA, flip);
      float w = 0.004 + 0.04 * wt;
      a = wt > 0.0 ? line(min(ft, 1.0 - ft), w, tp) : 0.0;
      float barbs = 0.5 + 0.5 * cos(TAU * t * 9.0);
      col = mix(u_ground, u_accent, fillA) * (1.0 - 0.06 * barbs * fillA);
      rise = 0.3 + 0.5 * smoothstep(0.0, 0.25, min(ft, 1.0 - ft)) - 0.06 * barbs;
    #else
      // Rows of triangles, every other row shifted half a triangle; up triangles take the accent.
      float nx = uGrid.x, ny = uGrid.y;
      vec2 q = uv * vec2(nx, ny);
      float row = floor(q.y), fy = q.y - row;
      float u = q.x - 0.5 * mod(row, 2.0);
      float s1 = u - 0.5 * fy, s2 = u + 0.5 * fy;
      float g1 = length(vec2(nx, 0.5 * ny));
      bool up = floor(s1) == floor(s2);
      float sd = up
        ? -min(min((s1 - floor(s1)) / g1, (ceil(s2) - s2) / g1), fy / ny)
        :  min(min((s2 - floor(s2)) / g1, (ceil(s1) - s1) / g1), (1.0 - fy) / ny);
      fillA = cov(sd, uPixel);
      float w = 0.0006 + 0.006 * wt;
      a = wt > 0.0 ? line(sd, w, uPixel) : 0.0;
      rise = 0.5 + 0.5 * (up ? bevel(sd, 0.01) : -bevel(-sd, 0.01) * 0.6);
    #endif
    #if PAT != 5
      col = mix(u_ground, u_accent, fillA);
    #endif
      col = mix(col, u_ink, a);
    #if GRAIN != 0
      float gr = grainAt(uv) * u_grain;
      col *= 1.0 + 0.28 * gr;
      rise += 0.35 * gr;
    #endif
      return vec4(col, heightOf(clamp(rise, 0.0, 1.0), u_depth));
    }`,
});

// ------------------------------------------------------------------------------------------------ moroccan
const MO_PATTERNS = ['star', 'quatrefoil', 'rosette', 'hexstar'];

const moroccan = defineShaderGenerator({
  id: 'moroccan',
  name: 'Moroccan tiles',
  kind: 'procedural',
  description: 'Zellige mosaics: eight-point star and cross, quatrefoil trellis, star rosettes with interlaced straps, hexagon and star.',
  post: { relief: 0.35 },
  params: [
    sel('pattern', 'Pattern', 'star', [['star', 'Eight-point star and cross'], ['quatrefoil', 'Quatrefoil trellis'], ['rosette', 'Star rosettes with interlaced straps'], ['hexstar', 'Hexagon and six-point star']]),
    rng('count', 'Repeats across', 2, 12, 1, 4, { show: p => p.pattern !== 'hexstar', hint: 'Interlaced rosettes round up to an even number' }),
    sel('hexCount', 'Repeats across', 7, HEX_OPTIONS, { show: p => p.pattern === 'hexstar' }),
    rng('grout', 'Grout width', 0, 0.15, 0.005, 0.04),
    rng('strap', 'Strap width', 0.02, 0.12, 0.005, 0.055, { show: p => p.pattern === 'rosette' }),
    { id: 'colors', label: 'Tile colours', type: 'gradient', default: [[0, '#1f6b5c'], [0.33, '#efe8d6'], [0.66, '#1d3f8f'], [1, '#c8902e']], hint: 'Each stop is one glaze. Stars take the first, the pieces between them the second, inner rosettes the third' },
    rng('vary', 'Random colours', 0, 1, 0.01, 0, { hint: 'Share of tiles that pick a glaze from the palette at random' }),
    rng('tone', 'Shade variation', 0, 0.4, 0.01, 0.12, { hint: 'Each hand-cut piece comes out of the kiln a little lighter or darker' }),
    rng('glaze', 'Uneven glaze', 0, 1, 0.01, 0.5, { hint: 'Pooling and thin spots in the glaze, darker towards the edges' }),
    clr('groutColor', 'Grout colour', '#d9d2c3'),
    clr('strapColor', 'Strap colour', '#f2ead8', { show: p => p.pattern === 'rosette' }),
    rng('bevel', 'Bevel', 0, 1, 0.01, 0.4, { hint: 'How rounded the tile edges are in the height map' }),
    depth(0.6),
    SEED,
  ],
  presets: [
    { name: 'Fez star and cross', category: 'Bricks & Tiles', params: {} },
    { name: 'Turquoise zellige', category: 'Bricks & Tiles', params: { count: 5, vary: 1, tone: 0.2, glaze: 0.7, groutColor: '#e4ddcf', colors: [[0, '#0f6f73'], [0.33, '#1b8c8a'], [0.66, '#2a5f7a'], [1, '#e9e2d0']] } },
    { name: 'Quatrefoil trellis', category: 'Bricks & Tiles', params: { pattern: 'quatrefoil', count: 4, grout: 0.03, groutColor: '#f4efe4', colors: [[0, '#25458f'], [1, '#f1ece0']], tone: 0.08 } },
    { name: 'Rosette strapwork', category: 'Bricks & Tiles', params: { pattern: 'rosette', count: 2, grout: 0.02, strap: 0.05, groutColor: '#2a1d14', strapColor: '#efe3c4', colors: [[0, '#1a4f8a'], [0.5, '#2d6b3f'], [1, '#c4632f']], glaze: 0.4 }, post: { relief: 0.45 } },
    { name: 'Hexagon and star', category: 'Bricks & Tiles', params: { pattern: 'hexstar', hexCount: 7, grout: 0.03, groutColor: '#efe6d4', colors: [[0, '#b5452f'], [1, '#2a8a8c']], tone: 0.15 } },
    { name: 'Marrakesh pink', category: 'Bricks & Tiles', params: { pattern: 'quatrefoil', count: 6, grout: 0.05, groutColor: '#f3e7da', vary: 0.25, colors: [[0, '#d97f86'], [0.5, '#f6efe4'], [1, '#c8902e']], glaze: 0.6 } },
  ],
  defines: p => ({ PAT: idx(MO_PATTERNS, p.pattern) }),
  uniforms(p) {
    let n = Math.max(2, Math.round(p.count));
    if (p.pattern === 'rosette') n += n & 1;   // the over-under rule alternates, so it needs an even count
    const hx = hexPair(p.hexCount);
    return { uN: n, uHex: hx, uGF: 4 * (p.pattern === 'hexstar' ? hx[0] : n), ...stopUniforms(p.colors) };
  },
  glsl: LIB + PALETTE + HEXLIB + /* glsl */`
    #include <fbm>
    uniform float uN;
    uniform float uGF;     // glaze noise cells per tile (whole number)

    // Eight-point star with its tips along the axes and diagonals at radius s (two squares, one turned).
    float star8(vec2 d, float s) {
      float h = s * 0.70710678;
      vec2 r = vec2(d.x + d.y, d.y - d.x) * 0.70710678;
      return min(sdBox(d, vec2(h)), sdBox(r, vec2(h)));
    }
    // Four discs around the centre whose outer edges reach 0.5 along the axes.
    float quatrefoil(vec2 d) {
      vec2 a = abs(d);
      vec2 q = a.x > a.y ? a : a.yx;
      return length(q - vec2(0.2, 0.0)) - 0.3;
    }
    float tri(vec2 d) { return max(max(-d.x, dot(d, vec2(0.5, 0.8660254))), dot(d, vec2(0.5, -0.8660254))) - 0.25; }

    vec4 generate(vec2 uv) {
      float e, px;           // distance in from the edge of the tile piece, one pixel (pattern units)
      int role;              // which palette colour the piece takes by default
      uint th;               // per-piece random hash
      vec3 col; float rise;
      float g = 0.5 * u_grout;
    #if PAT == 3
      vec2 p = vec2(uv.x * uHex.x, uv.y * uHex.y * SQ3);
      px = uPixel * 0.5 * (uHex.x + uHex.y * SQ3);
      vec4 hc = hexCell(p);
      vec2 d = hc.xy;
      float st = min(tri(d), tri(-d));
      if (st < 0.0) {
        e = -st; role = 0;
        th = cellHash(ivec2(floor(hc.zw + 0.5)), ivec2(2.0 * uHex + 0.5), uint(u_seed));
      } else {
        // the regular hexagon around the nearest triangle centre
        float k = floor((atan(d.y, d.x) - PI / 6.0) / (PI / 3.0) + 0.5), ca = PI / 6.0 + k * PI / 3.0;
        vec2 c = 0.57735027 * vec2(cos(ca), sin(ca)), dd = abs(d - c);
        e = max(0.0, 0.25 - max(dd.x, dot(dd, vec2(0.5, 0.8660254))));
        vec2 cg = p - d + c;
        role = 1;
        th = cellHash(ivec2(floor(cg.x * 2.0 + 0.5), floor(cg.y * 6.0 / SQ3 + 0.5)), ivec2(2.0 * uHex.x + 0.5, 6.0 * uHex.y + 0.5), uint(u_seed) + 77u);
      }
    #else
      vec2 p = uv * uN, b = floor(p);
      px = uPixel * uN;
      ivec2 per = ivec2(2.0 * uN + 0.5);
      float sd[4];
      int bi = 0;
      for (int i = 0; i < 4; i++) {
        vec2 dc = p - b - vec2(i & 1, i >> 1);
    #if PAT == 1
        sd[i] = quatrefoil(dc);
    #else
        sd[i] = star8(dc, 0.5);
    #endif
        if (sd[i] < sd[bi]) bi = i;
      }
      ivec2 sc = ivec2(b) + ivec2(bi & 1, bi >> 1);
      if (sd[bi] < 0.0) { e = -sd[bi]; role = 0; th = cellHash(2 * sc, per, uint(u_seed)); }
      else { e = sd[bi]; role = 1; th = cellHash(2 * ivec2(b) + 1, per, uint(u_seed)); }
    #if PAT == 2
      float inner = 1.0;
      if (role == 0) {
        inner = star8(p - vec2(sc), 0.27);
        if (inner < 0.0) { role = 2; e = -inner; th = ihash(th + 5u); }
        else e = min(e, inner);
      }
    #endif
    #endif
      // the glaze
      float r1 = hashf(th), r2 = hashf(ihash(th)), r3 = hashf(ihash(th + 7u));
      int si = r1 < u_vary ? int(r2 * float(uStopN)) : role;
      vec3 tc = stopColor(u_colors, si) * (1.0 + u_tone * (r3 - 0.5) * 2.0);
      float gz = fbm(uv * uGF, vec2(uGF), u_seed + float(th & 15u) * 3.0, 4);
      float inward = e - g;
      tc *= 1.0 + u_glaze * 0.22 * gz;
      tc *= mix(1.0 - 0.28 * u_glaze, 1.0, smoothstep(0.0, 0.1, inward));
      tc = mix(tc, vec3(1.0), 0.12 * u_glaze * smoothstep(0.2, 0.7, gz));
      float bw = 0.01 + 0.12 * u_bevel;
      float tileRise = 0.3 + 0.6 * smoothstep(0.0, bw, inward) + 0.06 * u_glaze * gz;
      float k = cov(-inward, px);
      float gn = vnoise(uv * uGF * 4.0, vec2(uGF * 4.0), u_seed + 2.0);
      col = mix(u_groutColor * (0.9 + 0.2 * gn), tc, k);
      rise = mix(0.08 + 0.06 * gn, tileRise, k);
    #if PAT == 2
      // Interlaced straps along every star outline. Where two stars touch, the strap of the even star is on
      // top for left-right neighbours and the odd one for up-down neighbours, so each strap alternates.
      int i1 = 0, i2 = 1;
      if (abs(sd[1]) < abs(sd[0])) { i1 = 1; i2 = 0; }
      for (int i = 2; i < 4; i++) {
        if (abs(sd[i]) < abs(sd[i1])) { i2 = i1; i1 = i; }
        else if (abs(sd[i]) < abs(sd[i2])) i2 = i;
      }
      ivec2 cA = ivec2(b) + ivec2(i1 & 1, i1 >> 1), cB = ivec2(b) + ivec2(i2 & 1, i2 >> 1);
      bool evenA = ((cA.x + cA.y) & 1) == 0;
      bool aOver = cA.y == cB.y ? evenA : !evenA;
      float sw = u_strap, ow = 0.012 + 0.3 * g;
      float sg = vnoise(uv * uGF, vec2(uGF), u_seed + 50.0) - 0.5;   // one noise for all straps: they cross tile pieces
      // the under strap dips where it passes below the other one; a lone strap is the same height either way
      float adOver = abs(sd[aOver ? i1 : i2]);
      float dip = 0.18 * smoothstep(sw + ow + 0.08, sw, adOver);
      for (int s = 0; s < 2; s++) {
        float ad = abs(sd[(s == 0) == aOver ? i2 : i1]);
        float lvl = s == 0 ? 0.9 - dip : 0.9;
        col = mix(col, u_groutColor, cov(ad - sw - ow, px));
        float body = cov(ad - sw, px);
        col = mix(col, u_strapColor * (1.0 + 0.16 * u_glaze * sg), body);
        rise = mix(rise, 0.55, cov(ad - sw - ow, px));
        rise = mix(rise, lvl - 0.2 * (ad / sw) * (ad / sw), body);
      }
    #endif
      return vec4(col, heightOf(clamp(rise, 0.0, 1.0), u_depth));
    }`,
});

// ------------------------------------------------------------------------------------------------ memphis
// Shape ids used by the shader: 0 disc, 1 ring, 2 triangle, 3 open triangle, 4 squiggle, 5 zigzag, 6 dot grid,
// 7 bar, 8 confetti, 9 half disc, 10 plus.
const MEMPHIS_MIX = {
  classic: [4, 5, 2, 0, 6, 8, 9, 1, 7],
  bold: [0, 2, 9, 7, 1, 2, 9],
  lines: [4, 5, 3, 1, 7, 10],
  confetti: [8, 8, 8, 0, 10, 7],
};
const MEMPHIS_STYLES = ['flat', 'outline', 'shadow', 'both'];

const memphis = defineShaderGenerator({
  id: 'memphis',
  name: 'Memphis scatter',
  kind: 'procedural',
  description: '1980s Memphis-style squiggles, triangles, zigzags, dots and confetti scattered in bright colours.',
  params: [
    rng('count', 'Shapes across', 3, 16, 1, 6, { hint: 'Size of the scatter grid; more means more, smaller shapes' }),
    rng('fill', 'Density', 0.1, 1, 0.01, 0.75, { hint: 'Chance that each spot gets a shape; there are two spots per grid cell' }),
    sel('mix', 'Shape mix', 'classic', [['classic', 'Classic Memphis'], ['bold', 'Bold shapes'], ['lines', 'Squiggles and lines'], ['confetti', 'Confetti']]),
    rng('size', 'Size', 0.3, 1, 0.01, 0.7),
    rng('vary', 'Size variation', 0, 1, 0.01, 0.5),
    rng('stroke', 'Line thickness', 0.4, 2, 0.01, 1, { hint: 'Thickness of squiggles, zigzags, rings and outlines' }),
    { id: 'colors', label: 'Palette', type: 'gradient', default: [[0, '#ff5a8a'], [0.25, '#ffd23f'], [0.5, '#2ec4b6'], [0.75, '#3a86ff'], [1, '#111111']], hint: 'Each stop is one colour; every shape picks one at random' },
    clr('ground', 'Background', '#fdf6e9'),
    sel('style', 'Style', 'shadow', [['flat', 'Flat'], ['outline', 'Black outline'], ['shadow', 'Drop shadow'], ['both', 'Outline and shadow']]),
    clr('ink', 'Outline / shadow colour', '#151515', { show: p => p.style !== 'flat' }),
    depth(0.4),
    SEED,
  ],
  presets: [
    { name: 'Memphis party', category: 'Patterns', params: {} },
    { name: 'Saved by the bell', category: 'Patterns', params: { count: 5, fill: 0.85, style: 'both', ground: '#2b2d42', colors: [[0, '#ff4f79'], [0.25, '#ffd166'], [0.5, '#06d6a0'], [0.75, '#7b5cff'], [1, '#f8f9fa']] } },
    { name: 'Pastel squiggles', category: 'Patterns', params: { count: 7, mix: 'lines', style: 'flat', stroke: 1.3, ground: '#fff4ea', colors: [[0, '#f08bb0'], [0.33, '#6fbfe6'], [0.66, '#f5c94e'], [1, '#8fcf7a']] } },
    { name: 'Confetti', category: 'Patterns', params: { count: 12, fill: 0.9, mix: 'confetti', size: 0.6, vary: 0.4, style: 'flat', ground: '#ffffff', colors: [[0, '#ff595e'], [0.25, '#ffca3a'], [0.5, '#8ac926'], [0.75, '#1982c4'], [1, '#6a4c93']] } },
    { name: 'Bold shapes', category: 'Patterns', params: { count: 4, fill: 0.55, mix: 'bold', size: 0.85, vary: 0.35, style: 'outline', stroke: 1.2, ground: '#ffe45e', colors: [[0, '#ff3c38'], [0.33, '#2d7dd2'], [0.66, '#111111'], [1, '#f7f7f7']] } },
    { name: 'Terrazzo pop', category: 'Patterns', params: { count: 14, fill: 1, mix: 'confetti', size: 0.5, vary: 0.7, style: 'flat', ground: '#efe9e1', colors: [[0, '#e76f51'], [0.33, '#2a9d8f'], [0.66, '#264653'], [1, '#e9c46a']] }, post: { relief: 0.15 } },
  ],
  defines: p => ({ STYLE: idx(MEMPHIS_STYLES, p.style) }),
  uniforms(p) {
    const list = MEMPHIS_MIX[p.mix] || MEMPHIS_MIX.classic, arr = new Int32Array(12);
    arr.set(list);
    return { uShapes: arr, uShapeN: list.length, ...stopUniforms(p.colors) };
  },
  glsl: LIB + PALETTE + /* glsl */`
    uniform int uShapes[12];
    uniform int uShapeN;

    float triSd(vec2 q, float r) { return max(max(-q.y, dot(q, vec2(0.8660254, 0.5))), dot(q, vec2(-0.8660254, 0.5))) - r; }

    // Signed distance of shape 'kind' of size R at local position q (cell units); sw = stroke half-width.
    float shapeSd(int kind, vec2 q, float R, float sw) {
      if (kind == 0) return length(q) - 0.55 * R;
      if (kind == 1) return abs(length(q) - 0.5 * R) - sw;
      if (kind == 2) return triSd(q, 0.3 * R);
      if (kind == 3) return abs(triSd(q, 0.32 * R)) - sw;
      if (kind == 4) {
        float L = 0.9 * R, A = 0.18 * R, k = 2.5 * TAU / (2.0 * L);
        float x = clamp(q.x, -L, L), y = A * sin(k * x), s = A * k * cos(k * x);
        return length(vec2(q.x - x, (q.y - y) / sqrt(1.0 + s * s))) - sw;
      }
      if (kind == 5) {
        // one period of the zigzag (a V), folded; the ends are cut square
        float h = 0.3 * R, A = 0.17 * R;
        vec2 f = vec2(mod(q.x + h, 2.0 * h) - h, q.y);
        float d = min(sdSegment(f, vec2(-h, A), vec2(0.0, -A)), sdSegment(f, vec2(0.0, -A), vec2(h, A)));
        return max(d - sw, abs(q.x) - 3.0 * h);
      }
      if (kind == 6) {
        float s = 0.36 * R;
        vec2 c = clamp(floor(q / s + 0.5), -1.0, 1.0);
        return length(q - c * s) - 0.1 * R;
      }
      if (kind == 7) return sdRoundBox(q, vec2(0.6 * R, 0.13 * R), 0.06 * R);
      if (kind == 8) return sdBox(q, vec2(0.24 * R, 0.08 * R));
      if (kind == 9) return max(length(q) - 0.55 * R, -q.y);
      float b = sdBox(q, vec2(0.42 * R, 0.12 * R));
      return min(b, sdBox(q.yx, vec2(0.42 * R, 0.12 * R)));
    }

    vec4 generate(vec2 uv) {
      float N = floor(u_count + 0.5);
      vec2 p = uv * N;
      ivec2 base = ivec2(floor(p)), per = ivec2(N + 0.5);
      float px = uPixel * N;
      vec3 col = u_ground;
      float rise = 0.0;
      float ow = 0.022 * u_stroke;
      vec2 shOff = vec2(0.045, -0.06);
      // Cells are visited in the same order everywhere, so overlaps stack the same way across tile edges.
      for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) for (int s = 0; s < 2; s++) {
        ivec2 c = base + ivec2(i, j);
        uint h = ihash(cellHash(c, per, uint(u_seed)) + uint(s) * 0x9e3779b9u);
        if (hashf(h) >= u_fill) continue;
        uint h1 = ihash(h), h2 = ihash(h1), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4);
        vec2 ctr = vec2(c) + 0.5 + (vec2(hashf(h1), hashf(h2)) - 0.5) * 0.75;
        float R = 0.62 * u_size * (1.0 - u_vary * 0.65 * hashf(h3)) * (s == 0 ? 1.0 : 0.7);
        int kind = uShapes[min(int(hashf(h4) * float(uShapeN)), uShapeN - 1)];
        float sw = 0.035 * u_stroke * (0.6 + 0.4 * R / 0.62);
        mat2 m = rot2(hashf(h5) * TAU);
        vec2 q = m * (p - ctr);
        vec3 sc = stopColor(u_colors, int(hashf(ihash(h5)) * float(uStopN)));
        float sd = shapeSd(kind, q, R, sw);
    #if STYLE >= 2
        float sdS = shapeSd(kind, m * (p - ctr - shOff), R, sw);
        float aS = cov(sdS, px);
        col = mix(col, u_ink, aS);
        rise = mix(rise, 0.0, aS * 0.6);
    #endif
    #if STYLE == 1 || STYLE == 3
        float aO = cov(sd - ow, px);
        col = mix(col, u_ink, aO);
        rise = mix(rise, 0.75, aO);
    #endif
        float a = cov(sd, px);
        col = mix(col, sc, a);
        rise = mix(rise, 0.75 + 0.25 * bevel(sd, 0.03), a);
      }
      return vec4(col, heightOf(rise, u_depth));
    }`,
});

// ---- generators are added above this line
export default [dots, stripes, checks, hexagons, truchet, japanese, moroccan, memphis];
