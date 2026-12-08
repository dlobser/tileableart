/* Tileable Art: reaction diffusion.
 *
 * Turing patterns grown by a Gray-Scott simulation. Two chemicals live on a grid that wraps around like a
 * torus, so whatever grows there is seamless by construction: spots, stripes, mazes, coral, cell walls.
 *
 *   update()  runs the simulation on the GPU (two float targets, ping-pong), in short batches so the page
 *             stays alive and the pattern can be watched while it grows. The result is cached: changing
 *             colours or shading never re-runs it, and an interrupted run carries on where it stopped.
 *   render()  only reads the finished grid. The grid is small (at most a few hundred cells) and exports go
 *             up to 8192 px, so it is sampled with a cubic B-spline (smooth to the second derivative: clean
 *             contours and clean normals at any size) and then shaped: edge, rim, gradient, grain, height.
 *
 * Everything the simulation starts from (seed blobs, the slow drift of the recipe across the tile, the
 * direction field for stretched patterns) is built on the CPU in tile units from the seed, so a thumbnail
 * on a coarse grid shows the same layout as the full-size run.
 */
import { Target, VS_FULLSCREEN, VS_TILE, drawFullscreen, makeTexture } from '../engine/gl.js';
import { resolveIncludes } from '../engine/glsl.js';
import { clamp, hash32, mulberry32, yieldToBrowser } from '../engine/util.js';

// ---------------------------------------------------------------------------------------------- recipes
/** One pattern period measures KAPPA * regime.period * sqrt(diffusion of the feed chemical) grid cells. */
const KAPPA = 22;
const BATCH_MS = 24;            // GPU time per batch before the browser gets a turn
const PAINT_MS = 160;           // how often the growing pattern is shown

/**
 * Named corners of the Gray-Scott map. f, k: feed and kill rate. df, dk: what a full turn of the fine-tune
 * sliders adds. vary: how far [f, k] drift across the tile at variation = 1. init: what the grid starts as
 * ('blobs' = drops of the pattern chemical on an empty grid, 'holes' = a full grid with empty drops).
 * seeds: drops per pattern period squared. time: simulated time for a finished pattern. period: size of
 * one feature in natural wavelengths (so that Scale counts features in every pattern). figure: which
 * chemical draws the shapes ('v' = the pattern chemical, 'u' = what is left of the feed, which fills the
 * hollows between walls). edge: the level of that chemical where a shape naturally ends, 0..1.
 */
const REGIMES = {
  spots:   { f: 0.0300, k: 0.0620, df: 0.006, dk: 0.0020, vary: [0.004, -0.0030], init: 'blobs', seeds: 0.5, time: 4000, period: 1.0, figure: 'v', edge: 0.5 },
  maze:    { f: 0.0290, k: 0.0570, df: 0.006, dk: 0.0020, vary: [0.004, 0.0040], init: 'blobs', seeds: 0.5, time: 4000, period: 1.0, figure: 'v', edge: 0.5 },
  coral:   { f: 0.0545, k: 0.0620, df: 0.006, dk: 0.0020, vary: [0.006, 0.0015], init: 'blobs', seeds: 0.3, time: 5000, period: 1.0, figure: 'v', edge: 0.5 },
  worms:   { f: 0.0780, k: 0.0610, df: 0.006, dk: 0.0020, vary: [0.008, 0.0010], init: 'blobs', seeds: 0.5, time: 5000, period: 1.0, figure: 'v', edge: 0.5 },
  holes:   { f: 0.0390, k: 0.0580, df: 0.006, dk: 0.0020, vary: [0.004, 0.0020], init: 'holes', seeds: 0.6, time: 5000, period: 1.0, figure: 'u', edge: 0.5 },
  cells:   { f: 0.0980, k: 0.0570, df: 0.006, dk: 0.0020, vary: [0.006, 0.0010], init: 'holes', seeds: 1.0, time: 5000, period: 2.5, figure: 'u', edge: 0.5 },
  mitosis: { f: 0.0367, k: 0.0649, df: 0.006, dk: 0.0020, vary: [0.003, 0.0010], init: 'blobs', seeds: 0.15, time: 4000, period: 1.0, figure: 'v', edge: 0.5 },
};

/**
 * Stretched patterns follow the contour lines of a landscape: a plain slope gives straight lines (grad is
 * its gradient, whole numbers so that it wraps), a slope with hills on it gives flowing lines, hills alone
 * give loops and whorls.
 */
const DIRECTIONS = {
  horizontal: { grad: [0, 1], wander: 0, lattice: 3 },
  up: { grad: [-1, 1], wander: 0, lattice: 3 },
  vertical: { grad: [1, 0], wander: 0, lattice: 3 },
  down: { grad: [1, 1], wander: 0, lattice: 3 },
  flowH: { grad: [0, 1], wander: 0.1, lattice: 3 },
  flowV: { grad: [1, 0], wander: 0.1, lattice: 3 },
  whorls: { grad: [0, 0], wander: 1, lattice: 2 },
};

/** Everything the simulation depends on, worked out from the parameters. */
function makePlan(p, purpose) {
  const regime = REGIMES[p.pattern] || REGIMES.spots;
  const thumb = purpose === 'thumb';
  const scale = clamp(Math.round(p.scale), 2, 64);                // features across the tile
  const stretch = clamp(p.stretch, 0, 1);
  const ratio = 1 + 2 * stretch;                                  // long axis : short axis of the diffusion
  const A = (ratio * ratio - 1) / (ratio * ratio + 1);
  const dir = DIRECTIONS[p.direction] || DIRECTIONS.horizontal;
  // Largest mean diffusion (times the time step) the explicit scheme survives, with a margin.
  const stable = 1.7 / (5.34 + 4 * A);
  // Grid: enough cells per natural wavelength, within a size the GPU gets through quickly. A pattern too
  // fine for one grid is grown on a smaller patch that repeats a whole number of times across the tile.
  const cap = thumb ? 176 : 288, least = thumb ? 4.5 : 6;
  const rep = Math.max(1, Math.ceil(scale * regime.period * least / cap));
  const S = Math.max(2, Math.round(scale / rep));                 // features across the patch
  const waves = S * regime.period;                                // natural wavelengths across the patch
  const ideal = KAPPA * Math.sqrt(stable * (1 - A));              // cells per wavelength at which dt = 1 still works
  const G = clamp(Math.round(waves * Math.max(ideal, 7.5)), 32, cap);
  const cells = G / waves;                                        // cells per wavelength, across the stretch
  const across = (cells / KAPPA) ** 2;                            // diffusion across the stretch direction
  const mean = across / (1 - A);
  const dt = Math.min(1, stable / mean);
  const time = regime.time * clamp(p.growth, 0.01, 4) * (thumb ? 0.8 : 1);
  const steps = Math.max(1, Math.ceil(time / dt));
  const f = regime.f + regime.df * p.feed, k = regime.k + regime.dk * p.kill;
  const plan = {
    regime, S, rep, G, A, dir, cells, dt, steps, f, k, ratio, stretch,
    diff: [mean, mean * 0.5],
    variation: clamp(p.variation, 0, 1),
    seed: Math.round(p.seed) | 0,
    map: p._map || null,
  };
  plan.key = [p.pattern, S, G, A.toFixed(4), A > 0 ? p.direction : '', dt.toFixed(5), steps, f.toFixed(6), k.toFixed(6),
    plan.variation, plan.seed, plan.map ? plan.map.join(',') : ''].join('|');
  return plan;
}

// ---------------------------------------------------------------------------------------------- CPU set-up
/** Smooth noise that repeats on the tile, sampled at the centres of an n x n grid. Exactly -1..1. */
function tileNoise(n, lattice, rnd, octaves = 2) {
  const out = new Float32Array(n * n);
  let amp = 1, L = lattice;
  for (let o = 0; o < octaves; o++) {
    const v = new Float32Array(L * L);
    for (let i = 0; i < v.length; i++) v[i] = rnd() * 2 - 1;
    for (let j = 0; j < n; j++) {
      const y = (j + 0.5) / n * L, y0 = Math.floor(y), fy = y - y0;
      const sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
      const r0 = (y0 % L) * L, r1 = ((y0 + 1) % L) * L;
      for (let i = 0; i < n; i++) {
        const x = (i + 0.5) / n * L, x0 = Math.floor(x), fx = x - x0;
        const sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
        const c0 = x0 % L, c1 = (x0 + 1) % L;
        const a = v[r0 + c0], b = v[r0 + c1], c = v[r1 + c0], d = v[r1 + c1];
        out[j * n + i] += amp * (a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy);
      }
    }
    amp *= 0.5;
    L *= 2;
  }
  let max = 1e-6;
  for (let i = 0; i < out.length; i++) max = Math.max(max, Math.abs(out[i]));
  for (let i = 0; i < out.length; i++) out[i] /= max;
  return out;
}

/**
 * The landscape whose contour lines a stretched pattern follows, on the grid: its height (psi) and gradient
 * (gx, gy, per patch width), the mean steepness, and how many contour lines make one stripe per feature.
 */
function buildFlow(plan) {
  const n = plan.G, d = plan.dir;
  const rnd = mulberry32(hash32(plan.seed * 3 + 13));
  const noise = d.wander > 0 ? tileNoise(n, d.lattice, rnd) : null;
  const psi = new Float32Array(n * n), gx = new Float32Array(n * n), gy = new Float32Array(n * n);
  let sum = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const q = j * n + i;
    let px = d.grad[0], py = d.grad[1], v = d.grad[0] * (i + 0.5) / n + d.grad[1] * (j + 0.5) / n;
    if (noise) {
      px += d.wander * (noise[j * n + (i + 1) % n] - noise[j * n + (i + n - 1) % n]) * n / 2;
      py += d.wander * (noise[((j + 1) % n) * n + i] - noise[((j + n - 1) % n) * n + i]) * n / 2;
      v += d.wander * noise[q];
    }
    psi[q] = v;
    gx[q] = px;
    gy[q] = py;
    sum += Math.hypot(px, py);
  }
  const steep = sum / (n * n) + 1e-9;
  const base = Math.hypot(d.grad[0], d.grad[1]);
  // a plain slope must hold a whole number of stripes to wrap; hills alone may hold any number
  const lines = base > 0 ? Math.max(1, Math.round(plan.S / base)) : plan.S / steep;
  return { psi, gx, gy, steep, lines };
}

/** Per-cell recipe: feed, kill and the stretch of the diffusion as strength * (cos 2a, sin 2a). */
function buildField(plan, flow) {
  const n = plan.G, R = plan.regime, A = plan.A, v = plan.variation;
  const rnd = mulberry32(hash32(plan.seed * 3 + 11));
  const nA = tileNoise(n, 3, rnd), nB = tileNoise(n, 4, rnd);
  const data = new Float32Array(n * n * 4);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const q = j * n + i, o = q * 4;
    let f = plan.f + v * R.vary[0] * nA[q];
    let k = plan.k + v * R.vary[1] * (nA[q] + 0.3 * nB[q]);
    if (plan.map) {
      f = plan.map[0] + (plan.map[1] - plan.map[0]) * (j + 0.5) / n;
      k = plan.map[2] + (plan.map[3] - plan.map[2]) * (i + 0.5) / n;
    }
    // along the contour line; where the landscape is flat (hilltops, saddles) there is no direction
    const ang = Math.atan2(flow.gx[q], -flow.gy[q]);
    const a = A * clamp(Math.hypot(flow.gx[q], flow.gy[q]) / (0.35 * flow.steep), 0, 1);
    data[o] = f;
    data[o + 1] = k;
    data[o + 2] = a * Math.cos(2 * ang);
    data[o + 3] = a * Math.sin(2 * ang);
  }
  return data;
}

/** Starting concentrations: r = feed chemical, g = pattern chemical. */
function buildState(plan, flow) {
  const n = plan.G, R = plan.regime;
  const rnd = mulberry32(hash32(plan.seed * 3 + 12));
  const data = new Float32Array(n * n * 4);
  const holes = R.init === 'holes';
  // the uniform "full" state of the recipe, if it has one
  let u0 = 1, v0 = 0;
  if (holes) {
    const disc = 1 - 4 * (plan.f + plan.k) ** 2 / plan.f;
    u0 = disc > 0 ? (1 - Math.sqrt(disc)) / 2 : 0.42;
    v0 = plan.f * (1 - u0) / (plan.f + plan.k);
  }
  for (let q = 0; q < n * n; q++) {
    data[q * 4] = u0;
    data[q * 4 + 1] = v0;
    data[q * 4 + 3] = 1;
  }
  const count = Math.max(1, Math.round(R.seeds * plan.S * plan.S / plan.ratio));
  const side = Math.ceil(Math.sqrt(count));
  const order = [];
  for (let c = 0; c < side * side; c++) order.push(c);
  for (let c = order.length - 1; c > 0; c--) {
    const d = Math.floor(rnd() * (c + 1));
    const t = order[c]; order[c] = order[d]; order[d] = t;
  }
  for (let b = 0; b < count; b++) {
    const cell = order[b];
    const bx = ((cell % side) + rnd()) / side * n, by = (Math.floor(cell / side) + rnd()) / side * n;
    const rad = Math.max(2.5, 0.6 * plan.cells * Math.sqrt(plan.ratio)) * (0.7 + 0.6 * rnd());
    const reach = Math.ceil(rad) + 1;
    const cx = Math.floor(bx), cy = Math.floor(by);
    for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
      const x = cx + dx, y = cy + dy;
      const dist = Math.hypot(x + 0.5 - bx, y + 0.5 - by) / rad;
      if (dist >= 1) continue;
      const w = dist < 0.5 ? 1 : 1 - (dist - 0.5) * 2;
      const o = ((((y % n) + n) % n) * n + (((x % n) + n) % n)) * 4;
      if (holes) {
        data[o] = Math.max(data[o], u0 + (1 - u0) * w);
        data[o + 1] = Math.min(data[o + 1], v0 * (1 - w));
      } else {
        data[o] = Math.min(data[o], 1 - 0.55 * w);
        data[o + 1] = Math.max(data[o + 1], 0.32 * w);
      }
    }
  }
  // A stretched pattern starts as stripes along the contour lines, so it grows already combed. Where the
  // lines are too close or too far apart the chemistry merges and splits them: forks, loops, ridge endings.
  const comb = holes ? 0 : clamp(plan.stretch / 0.3, 0, 1);
  if (comb > 0) {
    for (let q = 0; q < n * n; q++) {
      const o = q * 4;
      const wave = Math.cos(2 * Math.PI * flow.lines * flow.psi[q]);
      const w = comb * clamp((wave - 0.1) / 0.3, 0, 1);
      data[o] = Math.min(data[o] * (1 - comb) + comb, 1 - 0.55 * w);
      data[o + 1] = Math.max(data[o + 1] * (1 - comb), 0.32 * w);
    }
  }
  // a little unevenness so nothing stays perfectly symmetric
  for (let q = 0; q < n * n; q++) {
    const o = q * 4;
    data[o] = clamp(data[o] * (1 - 0.04 * rnd()), 0, 1);
    data[o + 1] = clamp(data[o + 1] * (1 - 0.1 * rnd()), 0, 1);
  }
  return data;
}

// ---------------------------------------------------------------------------------------------- shaders
const STEP_FS = /* glsl */`#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vPos;
out vec4 o;
uniform sampler2D uState;     // r = feed chemical, g = pattern chemical
uniform sampler2D uField;     // r = feed rate, g = kill rate, ba = stretch * (cos 2a, sin 2a)
uniform vec2 uTexel;
uniform vec2 uDiff;           // mean diffusion of the two chemicals
uniform float uDt;
void main() {
  vec2 dx = vec2(uTexel.x, 0.0), dy = vec2(0.0, uTexel.y);
  vec2 c = texture(uState, vPos).xy;
  vec2 e = texture(uState, vPos + dx).xy, w = texture(uState, vPos - dx).xy;
  vec2 n = texture(uState, vPos + dy).xy, s = texture(uState, vPos - dy).xy;
  vec2 ne = texture(uState, vPos + dx + dy).xy, sw = texture(uState, vPos - dx - dy).xy;
  vec2 nw = texture(uState, vPos - dx + dy).xy, se = texture(uState, vPos + dx - dy).xy;
  vec4 f = texture(uField, vPos);
  // nine-point Laplacian (the isotropic one) plus the part that stretches the diffusion along a direction
  vec2 lap = (4.0 * (n + s + e + w) + (ne + nw + se + sw) - 20.0 * c) / 6.0;
  lap += f.z * ((e + w) - (n + s)) + f.w * 0.5 * ((ne + sw) - (nw + se));
  float r = c.x * c.y * c.y;
  vec2 d = uDiff * lap + vec2(f.x * (1.0 - c.x) - r, r - (f.x + f.y) * c.y);
  o = vec4(clamp(c + uDt * d, 0.0, 1.0), 0.0, 1.0);
}`;

const RENDER_FS = resolveIncludes(/* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vUv;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oHeight;
uniform sampler2D uSim;       // the grown grid: g = pattern chemical
uniform sampler2D uColors;
uniform vec2 uGrid;           // grid size in cells
uniform float uRep;           // how many times the grid repeats across the tile
uniform vec2 uNorm;           // lowest level, 1 / (highest - lowest)
uniform vec2 uChan;           // which chemical draws the shapes
uniform float uGamma;         // bends the level so that a shape's natural edge sits at 0.5
uniform float uRim;           // how far the dark rim reaches into a shape, in level units
uniform float uRes;           // render pixels per tile
uniform float uSharp, uDark, uBreak, uBreakFreq, uDetail, uDepth, uSeed;
#include <fbm>

// Weight for detail of f cells per tile: 1 while a cell covers 4+ render pixels, 0 below 2 (never aliases).
float aaw(float f) { return clamp(uRes / f * 0.5 - 1.0, 0.0, 1.0); }

float fbmA(vec2 p, vec2 per, float seed, int octaves, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, f = 1.0;
  for (int i = 0; i < 6; i++) {
    if (i >= octaves) break;
    sum += amp * aaw(per.x * f) * pnoise(p * f, per * f, seed + float(i) * 19.1);
    norm += amp; amp *= gain; f *= 2.0;
  }
  return sum / norm;
}

// Cubic B-spline weights and their derivatives.
void bspline(float f, out vec4 w, out vec4 d) {
  float f2 = f * f, f3 = f2 * f;
  w = vec4(1.0 - 3.0 * f + 3.0 * f2 - f3, 4.0 - 6.0 * f2 + 3.0 * f3, 1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3, f3) / 6.0;
  d = vec4(-1.0 + 2.0 * f - f2, -4.0 * f + 3.0 * f2, 1.0 + 2.0 * f - 3.0 * f2, f2) * 0.5;
}
int wrapi(int a, int n) { return a - n * int(floor(float(a) / float(n))); }

// The pattern at a tile coordinate: x = level (0 empty .. 1 full), yz = its slope per grid cell.
vec3 pattern(vec2 uv) {
  vec2 p = uv * uGrid - 0.5;
  vec2 fl = floor(p), f = p - fl;
  ivec2 g = ivec2(uGrid + 0.5), b = ivec2(fl) - 1;
  vec4 wx, dx, wy, dy;
  bspline(f.x, wx, dx);
  bspline(f.y, wy, dy);
  ivec4 xs = ivec4(wrapi(b.x, g.x), wrapi(b.x + 1, g.x), wrapi(b.x + 2, g.x), wrapi(b.x + 3, g.x));
  vec3 acc = vec3(0.0);
  for (int j = 0; j < 4; j++) {
    int y = wrapi(b.y + j, g.y);
    vec4 row = vec4(dot(texelFetch(uSim, ivec2(xs.x, y), 0).rg, uChan), dot(texelFetch(uSim, ivec2(xs.y, y), 0).rg, uChan),
                    dot(texelFetch(uSim, ivec2(xs.z, y), 0).rg, uChan), dot(texelFetch(uSim, ivec2(xs.w, y), 0).rg, uChan));
    float v = dot(wx, row);
    acc += vec3(wy[j] * v, wy[j] * dot(dx, row), dy[j] * v);
  }
  float lv = max((acc.x - uNorm.x) * uNorm.y, 1e-3);
  float bent = pow(lv, uGamma);
  return vec3(bent, acc.yz * (uNorm.y * uGamma * bent / lv));
}

void main() {
  vec2 uv = vUv;
  vec3 pg = pattern(uv * uRep);
  float slope = length(pg.yz);

  // detail that no grid cell can hold: slow tone drift, mottling, grain
  float cloud = fbm(uv * 3.0, vec2(3.0), uSeed + 3.0, 3, 2.0, 0.5);
  float mott = fbmA(uv * 24.0, vec2(24.0), uSeed + 5.0, 4, 0.6);
  float grain = pnoise(uv * 256.0, vec2(256.0), uSeed + 7.0) * aaw(256.0)
              + 0.8 * pnoise(uv * 640.0, vec2(640.0), uSeed + 9.0) * aaw(640.0);

  float s = pg.x + uDetail * (0.05 * mott + 0.035 * grain);     // frayed edges
  float aa = 0.75 * slope * uGrid.x * uRep / uRes;              // one render pixel, in level units
  float soft = 0.5 * (1.0 - uSharp) * (1.0 - uSharp);
  float w = max(aa, soft);
  float t = smoothstep(0.5 - w, 0.5 + w, s);

  // rim: a dark band just inside the edge, optionally broken into arcs
  float rim = 0.0;
  if (uDark > 0.0) {
    float nb = pnoise(uv * uBreakFreq, vec2(uBreakFreq), uSeed + 11.0);
    float inner = 0.5 + uRim * (1.0 + 0.35 * nb);
    float w2 = max(aa, 0.6 * soft + 0.03);
    rim = smoothstep(0.5 - w2, 0.5 + w2, s) * (1.0 - smoothstep(inner - w2, inner + w2, s));
    rim *= 1.0 - uBreak * smoothstep(0.0, 0.3, nb);
  }

  // the gradient is read across the edge; blur the lookup by the pixel footprint so hard stops stay clean
  float tone = clamp(t + uDetail * (0.06 * cloud + 0.05 * mott) * (1.0 - 0.5 * t), 0.0, 1.0);
  float ta = min(0.2, 0.4 * aa / w);
  vec3 col = 0.5 * ramp(uColors, tone) + 0.25 * (ramp(uColors, tone - ta) + ramp(uColors, tone + ta));
  col *= 1.0 + uDetail * (0.12 * cloud + 0.10 * mott + 0.07 * grain);
  col = mix(col, col * 0.07, uDark * rim);

  float wh = max(w, 0.22);
  float body = smoothstep(0.5 - wh, 0.5 + wh, pg.x);
  float shape = 0.75 * body + 0.25 * clamp(pg.x, 0.0, 1.0);
  float h = 0.5 + 0.45 * uDepth * (2.0 * shape - 1.0) + uDetail * 0.012 * (mott + grain);

  oColor = vec4(col, 1.0);
  oHeight = vec4(vec3(clamp(h, 0.0, 1.0)), 1.0);
}`);

// ---------------------------------------------------------------------------------------------- instance
class ReactionInstance {
  constructor(engine) {
    this.engine = engine;
    this.gl = engine.gl;
    this.float32 = !!engine.gl.getExtension('EXT_color_buffer_float');
    this.front = null;          // the target holding the current state
    this.back = null;
    this.field = null;          // per-cell recipe
    this.grid = 0;
    this.simKey = '';
    this.simDone = 0;
    this.simSteps = 0;
    this.batch = 32;
    this.norm = [0, 3];
    this.channel = 1;
    this.program = null;
    this.uniforms = {};
    this.ready = false;
  }

  async update(params, ctx) {
    const p = { ...DEFAULTS, ...params };
    const [step, program] = await Promise.all([
      ctx.programAsync(VS_FULLSCREEN, STEP_FS, 'reaction-step'),
      ctx.programAsync(VS_TILE, RENDER_FS, 'reaction'),
    ]);
    const plan = makePlan(p, ctx.purpose);
    const outline = clamp(p.outline, 0, 1);
    this.program = program;
    this.uniforms = {
      uColors: ctx.ramp(p.colors),
      uSharp: clamp(p.sharp, 0, 1),
      uDark: Math.min(1, outline * 2),
      uBreak: Math.max(0, outline * 2 - 1),
      uBreakFreq: Math.max(2, Math.round(plan.S * plan.rep * 1.5)),
      uRep: plan.rep,
      uDetail: clamp(p.detail, 0, 1),
      uDepth: clamp(p.depth, -1, 1),
      uSeed: plan.seed % 1000,
      uChan: plan.regime.figure === 'u' ? [1, 0] : [0, 1],
      uGamma: Math.log(0.5) / Math.log(plan.regime.edge),
      uRim: plan.regime.rim || 0.3,
    };
    this.channel = plan.regime.figure === 'u' ? 0 : 1;
    if (this.simKey !== plan.key || this.simDone < this.simSteps) await this._simulate(plan, step, ctx);
  }

  /** Grow the pattern. Returns false when newer parameters arrived; the run is resumed if they match. */
  async _simulate(plan, step, ctx) {
    const gl = this.gl, G = plan.G;
    if (this.simKey !== plan.key) {
      if (this.grid !== G) {
        this._free();
        const fmt = this.float32 ? gl.RGBA32F : gl.RGBA16F;
        const opts = { width: G, height: G, internalFormat: fmt, min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.REPEAT };
        this.front = new Target(gl, opts);
        this.back = new Target(gl, opts);
        this.field = makeTexture(gl, { width: G, height: G, internalFormat: gl.RGBA32F, format: gl.RGBA, type: gl.FLOAT, min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.REPEAT });
        this.grid = G;
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.bindTexture(gl.TEXTURE_2D, this.field);
      const flow = buildFlow(plan);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, G, G, gl.RGBA, gl.FLOAT, buildField(plan, flow));
      gl.bindTexture(gl.TEXTURE_2D, this.front.texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, G, G, gl.RGBA, gl.FLOAT, buildState(plan, flow));
      gl.bindTexture(gl.TEXTURE_2D, null);
      this.simKey = plan.key;
      this.simDone = 0;
      this.simSteps = plan.steps;
      this.norm = this.channel === 0 ? [0.3, 1.6] : [0, 3];
      this.ready = true;
    }
    const probe = new Float32Array(4);
    let painted = performance.now();
    while (this.simDone < plan.steps) {
      const n = Math.min(this.batch, plan.steps - this.simDone);
      const t0 = performance.now();
      this._run(step, plan, n);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, probe);        // waits for the GPU, so the pacing is real
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.simDone += n;
      this.batch = clamp(Math.round(n * BATCH_MS / Math.max(1, performance.now() - t0)), 8, 2048);
      if (this.simDone >= plan.steps) break;
      ctx.progress(this.simDone / plan.steps, 'Growing pattern');
      if (performance.now() - painted > PAINT_MS) {
        ctx.invalidate();
        painted = performance.now();
      }
      await yieldToBrowser();
      if (ctx.cancelled()) return false;
    }
    this._measure();
    ctx.progress(1, 'Growing pattern');
    return true;
  }

  /** n steps of the simulation. Binds everything it needs: other rendering may have happened in between. */
  _run(step, plan, n) {
    const gl = this.gl, G = plan.G;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    gl.bindVertexArray(null);
    gl.viewport(0, 0, G, G);
    step.use().set({ uField: this.field, uTexel: [1 / G, 1 / G], uDiff: plan.diff, uDt: plan.dt });
    step.set1('uState', this.front.texture);                      // leaves its texture unit active
    for (let i = 0; i < n; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.back.fbo);
      gl.bindTexture(gl.TEXTURE_2D, this.front.texture);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const t = this.front; this.front = this.back; this.back = t;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.front.fbo);
  }

  /** Read the finished grid back and find the levels that count as empty and full. */
  _measure() {
    const gl = this.gl, G = this.grid;
    const px = new Float32Array(G * G * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.front.fbo);
    gl.readPixels(0, 0, G, G, gl.RGBA, gl.FLOAT, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const bins = new Uint32Array(512);
    const ch = this.channel;
    for (let q = 0; q < G * G; q++) bins[Math.min(511, Math.max(0, Math.floor(px[q * 4 + ch] * 512)))]++;
    const at = (frac) => {
      let sum = 0;
      const want = frac * G * G;
      for (let i = 0; i < 512; i++) { sum += bins[i]; if (sum >= want) return (i + 0.5) / 512; }
      return 1;
    };
    const lo = at(0.01), hi = at(0.995);
    this.norm = hi - lo > 0.02 ? [lo, 1 / (hi - lo)] : (ch === 0 ? [0.3, 1.6] : [0, 3]);
  }

  render(rc) {
    if (!this.ready || !this.program) return;
    this.program.use().set({
      uView: rc.view, uRes: rc.res, uSim: this.front.texture, uGrid: [this.grid, this.grid], uNorm: this.norm, ...this.uniforms,
    });
    drawFullscreen(rc.gl);
  }

  _free() {
    const gl = this.gl;
    if (this.front) this.front.dispose();
    if (this.back) this.back.dispose();
    if (this.field) gl.deleteTexture(this.field);
    this.front = this.back = this.field = null;
    this.grid = 0;
    this.simKey = '';
    this.ready = false;
  }

  dispose() { this._free(); }
}

// ---------------------------------------------------------------------------------------------- definition
const params = [
  {
    id: 'pattern', label: 'Pattern', type: 'select', default: 'spots',
    options: [
      { value: 'spots', label: 'Spots' }, { value: 'maze', label: 'Maze' }, { value: 'coral', label: 'Coral' },
      { value: 'worms', label: 'Worms' }, { value: 'holes', label: 'Holes' }, { value: 'cells', label: 'Cell walls' },
      { value: 'mitosis', label: 'Dividing cells' },
    ],
  },
  { id: 'scale', label: 'Scale', type: 'range', min: 3, max: 40, step: 1, default: 14, hint: 'How many spots or stripes fit across the tile' },
  { id: 'feed', label: 'Feed', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Fine-tunes the recipe: how fast fresh material arrives' },
  { id: 'kill', label: 'Kill', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Fine-tunes the recipe: how fast the pattern is removed' },
  { id: 'growth', label: 'Growth time', type: 'range', min: 0.05, max: 2, step: 0.05, default: 1, hint: 'Stop early to catch the pattern while it is still spreading' },
  { id: 'variation', label: 'Variation across the tile', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3, hint: 'Lets the recipe drift from place to place, the way real coats mix spots and stripes' },
  { id: 'stretch', label: 'Stretch', type: 'range', min: 0, max: 1, step: 0.01, default: 0, hint: 'Pulls the pattern out along one direction' },
  {
    id: 'direction', label: 'Stretch direction', type: 'select', default: 'horizontal', show: p => p.stretch > 0,
    options: [
      { value: 'horizontal', label: 'Horizontal' }, { value: 'up', label: 'Diagonal up' }, { value: 'vertical', label: 'Vertical' },
      { value: 'down', label: 'Diagonal down' }, { value: 'flowH', label: 'Flowing, mostly horizontal' },
      { value: 'flowV', label: 'Flowing, mostly vertical' }, { value: 'whorls', label: 'Whorls and loops' },
    ],
  },
  { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  { type: 'group', label: 'Look' },
  { id: 'sharp', label: 'Edge sharpness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7 },
  { id: 'outline', label: 'Edge darkening', type: 'range', min: 0, max: 1, step: 0.01, default: 0, hint: 'Darkens the rim of the pattern. Past the middle the rim breaks into arcs, like rosettes' },
  { id: 'detail', label: 'Fine detail', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, hint: 'Frayed edges, mottling and grain' },
  { id: 'depth', label: 'Depth', type: 'range', min: -1, max: 1, step: 0.01, default: 0.5, hint: 'Raises the pattern in the height and normal maps. Negative values engrave it' },
  { id: 'colors', label: 'Colours (background to pattern)', type: 'gradient', default: [[0, '#d8b06a'], [1, '#2a1a10']] },
];

const DEFAULTS = {};
for (const q of params) if (q.id) DEFAULTS[q.id] = q.default;

export default {
  id: 'reaction',
  name: 'Reaction Diffusion',
  kind: 'procedural',
  description: 'Patterns grown by two reacting chemicals: spots, stripes, mazes, coral and cell walls.',
  post: { relief: 0.25 },
  params,
  presets: [
    { name: 'Leopard', category: 'Nature', params: { pattern: 'cells', scale: 8, variation: 0.5, sharp: 0.55, outline: 0.9, detail: 0.7, depth: 0.15, colors: [[0, '#d9a84e'], [1, '#b5762c']] } },
    { name: 'Zebra', category: 'Nature', params: { pattern: 'maze', scale: 12, variation: 0.25, stretch: 0.3, direction: 'flowV', sharp: 0.75, detail: 0.5, depth: 0.1, colors: [[0, '#efe9dc'], [1, '#191614']] } },
    { name: 'Giraffe spots', category: 'Nature', params: { pattern: 'cells', scale: 6, variation: 0.4, sharp: 0.45, detail: 0.6, depth: 0.1, colors: [[0, '#ead9b0'], [0.45, '#b9792f'], [1, '#6a3d18']] } },
    { name: 'Coral', category: 'Nature', params: { pattern: 'coral', scale: 12, sharp: 0.3, detail: 0.6, depth: 0.9, colors: [[0, '#3a1420'], [0.5, '#c8553d'], [1, '#f6a57a']] }, post: { relief: 0.5 } },
    { name: 'Brain coral', category: 'Nature', params: { pattern: 'maze', scale: 12, variation: 0.2, sharp: 0.15, detail: 0.7, depth: 1, colors: [[0, '#2f3d24'], [0.5, '#7d8048'], [1, '#d0c088']] }, post: { relief: 0.6 } },
    { name: 'Maze', category: 'Patterns', params: { pattern: 'maze', scale: 16, variation: 0, sharp: 1, detail: 0, depth: 0.4, colors: [[0, '#f2ead8'], [1, '#1d2a3a']] }, post: { relief: 0 } },
    { name: 'Fingerprint', category: 'Patterns', params: { pattern: 'maze', scale: 26, variation: 0.1, stretch: 0.6, direction: 'whorls', sharp: 0.7, detail: 0.9, depth: 0, colors: [[0, '#efe9dc'], [1, '#2a2d3a']] }, post: { relief: 0 } },
    { name: 'Worms', category: 'Abstract', params: { pattern: 'worms', scale: 14, variation: 0.3, sharp: 0.6, detail: 0.4, depth: 0.8, colors: [[0, '#17323a'], [0.5, '#d9772f'], [1, '#f4c95d']] }, post: { relief: 0.5 } },
    { name: 'Cells dividing', category: 'Nature', params: { pattern: 'mitosis', scale: 9, growth: 0.35, variation: 0.3, sharp: 0.4, outline: 0.35, detail: 0.4, depth: 0.5, colors: [[0, '#0d1b2a'], [0.5, '#1f7a8c'], [1, '#bfe3d0']] } },
    { name: 'Tiger', category: 'Nature', params: { pattern: 'worms', scale: 8, variation: 0.6, stretch: 0.6, direction: 'flowV', sharp: 0.6, detail: 0.7, depth: 0.1, colors: [[0, '#e08a2c'], [1, '#17110c']] } },
  ],
  create: engine => new ReactionInstance(engine),
};
