/* Tileable Art: packed and tessellated cells.
 *
 *   stones   "Stones & Cells": irregular cells with gaps between them (cobbles, pebbles, crazy paving, cracked
 *            mud, terrazzo, scales, stained glass). The cell centres are laid out on the CPU on the unit torus
 *            (jittered rows, then Lloyd relaxation) and handed to the fragment shader as a float texture with
 *            a lookup grid, so every pixel finds its cell and the exact distance to the cell border.
 *   packing  "Shape Packing": shapes dropped at random without overlap, sizes following a decreasing power
 *            law (Paul Bourke's random space filling), or grown until they touch. Packed on the CPU on the
 *            torus, drawn as instanced quads with a distance function per shape.
 */
import { defineShaderGenerator } from '../engine/shadergen.js';
import { makeTexture } from '../engine/gl.js';
import { resolveIncludes } from '../engine/glsl.js';
import { clamp, hexToRgb, mulberry32, wrapOffsets, yieldToBrowser } from '../engine/util.js';

// =============================================================================================== Stones & Cells
const LIST_W = 1024;            // width of the candidate texture (a power of two: the shader uses bit tricks)

/**
 * Lay out the cell centres and build the lookup the shader needs.
 *
 * Cells are a power diagram (Voronoi with a weight per site, which makes some cells bigger and keeps every
 * border straight). The lookup is a grid over the tile; each grid square lists every site (with the tile
 * offset it is seen at) within `h` of any of its points. With h >= R + sqrt(R^2 + W), R the largest distance
 * from a point to the centre of its own cell and W the spread of the weights, that list always holds the
 * cell a pixel is in and every neighbour whose border can be the nearest one, so the result is exact.
 */
function buildCells(P) {
  const n = clamp(Math.round(P.count), 4, 60);
  const stretch = Math.pow(2.6, clamp(P.aspect, -1, 1));           // cell width / height
  const nx = Math.max(3, Math.round(n / Math.sqrt(stretch)));
  let ny = Math.max(4, Math.round(n * Math.sqrt(stretch)));
  ny += ny & 1;                                                    // rows are offset in pairs: keep them even
  const N = nx * ny, s = 1 / Math.sqrt(N), rho = Math.max(nx / ny, ny / nx);
  const reg = clamp(P.regularity, 0, 1);
  const rnd = mulberry32(Math.imul((Math.round(P.seed) | 0) + 11, 0x9E3779B1) ^ 0x51ed270b);
  const X = new Float64Array(N), Y = new Float64Array(N), Wt = new Float64Array(N), Rn = new Float32Array(N);
  const jit = 1 - 0.8 * reg;
  const wAmp = clamp(P.sizeVar, 0, 1) * 0.22 * s * s / rho;
  for (let j = 0, k = 0; j < ny; j++) for (let i = 0; i < nx; i++, k++) {
    const x = (i + 0.5 + (j & 1 ? 0.5 : 0) + jit * (rnd() - 0.5)) / nx;
    const y = (j + 0.5 + jit * (rnd() - 0.5)) / ny;
    X[k] = x - Math.floor(x);
    Y[k] = y - Math.floor(y);
    Wt[k] = wAmp * (2 * rnd() - 1);
    Rn[k] = rnd();
  }

  // Buckets big enough that the cell a point belongs to is always found in the 3 x 3 around it.
  const B = Math.max(1, Math.floor(1 / (1.6 * s * Math.sqrt(rho))));
  const per = N > 2000 ? 6 : 8;
  const SX = nx * per, SY = ny * per;                              // sample grid for the centroids
  const start = new Int32Array(B * B + 1), fill = new Int32Array(B * B), order = new Int32Array(N), bOf = new Int32Array(N);
  const ax = new Float64Array(N), ay = new Float64Array(N), an = new Int32Array(N);
  let cX = new Float64Array(64), cY = new Float64Array(64), cW = new Float64Array(64), cI = new Int32Array(64);

  /** One pass over the sample grid in the metric (mx, my). Moves every site a fraction f towards the
   *  centroid of its cell and returns the largest distance from a sample to the centre of its cell. */
  const sweep = (mx, my, f) => {
    start.fill(0);
    let most = 0;
    for (let k = 0; k < N; k++) {
      const b = Math.min(B - 1, Math.floor(Y[k] * B)) * B + Math.min(B - 1, Math.floor(X[k] * B));
      bOf[k] = b;
      start[b + 1]++;
    }
    for (let b = 0; b < B * B; b++) { most = Math.max(most, start[b + 1]); start[b + 1] += start[b]; }
    fill.fill(0);
    for (let k = 0; k < N; k++) order[start[bOf[k]] + fill[bOf[k]]++] = k;
    if (cX.length < most * 9) {
      cX = new Float64Array(most * 9); cY = new Float64Array(most * 9); cW = new Float64Array(most * 9); cI = new Int32Array(most * 9);
    }
    ax.fill(0); ay.fill(0); an.fill(0);
    let maxD2 = 0;
    for (let by = 0; by < B; by++) for (let bx = 0; bx < B; bx++) {
      let m = 0;
      for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
        const gx = bx + ox, gy = by + oy;
        const tx = Math.floor(gx / B), ty = Math.floor(gy / B);
        const b = (gy - ty * B) * B + (gx - tx * B);
        for (let q = start[b]; q < start[b + 1]; q++, m++) {
          const k = order[q];
          cX[m] = X[k] + tx; cY[m] = Y[k] + ty; cW[m] = Wt[k]; cI[m] = k;
        }
      }
      const u0 = Math.ceil(bx * SX / B - 0.5), u1 = Math.ceil((bx + 1) * SX / B - 0.5);
      const v0 = Math.ceil(by * SY / B - 0.5), v1 = Math.ceil((by + 1) * SY / B - 0.5);
      for (let v = v0; v < v1; v++) {
        const py = (v + 0.5) / SY;
        for (let u = u0; u < u1; u++) {
          const px = (u + 0.5) / SX;
          let best = Infinity, bi = 0;
          for (let q = 0; q < m; q++) {
            const dx = (px - cX[q]) * mx, dy = (py - cY[q]) * my, pd = dx * dx + dy * dy - cW[q];
            if (pd < best) { best = pd; bi = q; }
          }
          const k = cI[bi], dx = px - cX[bi], dy = py - cY[bi], d2 = dx * dx + dy * dy;
          ax[k] += dx; ay[k] += dy; an[k]++;
          if (d2 > maxD2) maxD2 = d2;
        }
      }
    }
    if (f > 0) {
      for (let k = 0; k < N; k++) {
        if (!an[k]) continue;
        const x = X[k] + f * ax[k] / an[k], y = Y[k] + f * ay[k] / an[k];
        X[k] = x - Math.floor(x);
        Y[k] = y - Math.floor(y);
      }
    }
    return Math.sqrt(maxD2);
  };

  // Lloyd relaxation in a metric where the stretched lattice is isotropic, so stretched cells stay stretched.
  const mx = nx * s, my = ny * s, steps = reg * 6;
  for (let i = 0; i < Math.floor(steps); i++) sweep(mx, my, 1);
  if (steps - Math.floor(steps) > 0.02) sweep(mx, my, steps - Math.floor(steps));
  const R = (sweep(1, 1, 0) + 0.75 * Math.hypot(1 / SX, 1 / SY)) * 1.02;

  let wmin = Infinity, wmax = -Infinity;
  for (let k = 0; k < N; k++) { wmin = Math.min(wmin, Wt[k]); wmax = Math.max(wmax, Wt[k]); }
  const W = wmax - wmin;
  const h = (R + Math.sqrt(R * R + W)) * 1.02;

  const GC = clamp(Math.ceil(1.5 / s), 2, 128), g = 1 / GC;
  const rad = h + g * 0.7072, rad2 = rad * rad;
  const grid = new Float32Array(GC * GC * 4);
  let list = new Float32Array(LIST_W * 64 * 4), len = 0;
  for (let cy = 0; cy < GC; cy++) for (let cx = 0; cx < GC; cx++) {
    const px = (cx + 0.5) * g, py = (cy + 0.5) * g, first = len;
    const i0 = Math.floor((px - rad) * B), i1 = Math.floor((px + rad) * B);
    const j0 = Math.floor((py - rad) * B), j1 = Math.floor((py + rad) * B);
    for (let j = j0; j <= j1; j++) {
      const ty = Math.floor(j / B), jb = (j - ty * B) * B;
      for (let i = i0; i <= i1; i++) {
        const tx = Math.floor(i / B), b = jb + (i - tx * B);
        for (let q = start[b]; q < start[b + 1]; q++) {
          const k = order[q], sx = X[k] + tx, sy = Y[k] + ty, dx = sx - px, dy = sy - py;
          if (dx * dx + dy * dy > rad2) continue;
          if ((len + 1) * 4 > list.length) { const bigger = new Float32Array(list.length * 2); bigger.set(list); list = bigger; }
          const o = len * 4;
          list[o] = sx; list[o + 1] = sy; list[o + 2] = Wt[k]; list[o + 3] = Rn[k];
          len++;
        }
      }
    }
    const o = (cy * GC + cx) * 4;
    grid[o] = first;
    grid[o + 1] = len - first;
  }
  const rows = Math.max(1, Math.ceil(len / LIST_W));
  if (list.length !== rows * LIST_W * 4) { const exact = new Float32Array(rows * LIST_W * 4); exact.set(list.subarray(0, len * 4)); list = exact; }
  return { grid, GC, list, rows, s, h, W, nx, ny };
}

const STONES_GLSL = /* glsl */`
#include <fbm>
#include <worley>

uniform sampler2D uCellGrid;    // per lookup square: where its candidate list starts, how long it is
uniform sampler2D uCellList;    // candidates: x, y (tile units, wrap offset included), weight, random
uniform vec4 uCellGeo;          // lookup squares per side, mean cell spacing, search radius, spread of the weights
uniform vec2 uFreq;             // cells across and up: whole numbers, the base frequency of every noise here

// Weight for detail of 'f' cells per tile: fades out before it turns into aliasing.
float st_aaw(float f) { return clamp(uRes / f * 0.5 - 1.0, 0.0, 1.0); }
vec2 st_f(vec2 F, float k) { return max(vec2(1.0), floor(F * k + 0.5)); }

struct StCell {
  vec2 toSite;    // from the pixel to the centre of its cell, tile units
  float rnd;      // random 0..1 per cell
  float edge;     // distance to the nearest border
  float soft;     // the same with the corners rounded off (radius about k)
};

StCell st_cell(vec2 uv, float k) {
  vec2 p = fract(uv);
  float G = uCellGeo.x;
  ivec2 gc = min(ivec2(p * G), ivec2(int(G) - 1));
  vec2 sc = texelFetch(uCellGrid, gc, 0).xy;
  int s0 = int(sc.x + 0.5), n = int(sc.y + 0.5);
  float best = 1e9, br = 0.0;
  vec2 bd = vec2(0.0);
  for (int i = 0; i < n; i++) {
    int j = s0 + i;
    vec4 s = texelFetch(uCellList, ivec2(j & 1023, j >> 10), 0);
    vec2 d = s.xy - p;
    float pd = dot(d, d) - s.z;
    if (pd < best) { best = pd; bd = d; br = s.w; }
  }
  // Borders further than 'cut' cannot be the nearest one, and sites outside the list are all beyond it:
  // dropping them smoothly keeps the rounded distance exact and free of jumps.
  float h = uCellGeo.z;
  float cut = max(0.5 * (h - length(bd)) - 0.5 * uCellGeo.w / h, 1e-5);
  k = max(k, cut / 80.0);
  float c0 = exp(-cut / k), sum = 0.0, emin = cut;
  for (int i = 0; i < n; i++) {
    int j = s0 + i;
    vec4 s = texelFetch(uCellList, ivec2(j & 1023, j >> 10), 0);
    vec2 d = s.xy - p;
    vec2 ab = d - bd;
    float l2 = dot(ab, ab);
    if (l2 < 1e-12) continue;
    float e = (dot(d, d) - s.z - best) / (2.0 * sqrt(l2));
    emin = min(emin, e);
    sum += max(0.0, exp(-e / k) - c0);
  }
  float soft = min(cut, -k * log(max(sum, 1e-37)));
  return StCell(bd, br, emin, soft);
}

vec4 generate(vec2 uv) {
  float s = uCellGeo.y;
  vec2 F = uFreq;
  float fmax = max(F.x, F.y);
  bool earth = u_style == 1, chips = u_style == 2, glass = u_style == 3;

  // ---- which cell, how far from its border
  vec2 q = uv;
  if (u_rough > 0.001) {                                   // wavy outlines: bend the plane before the lookup
    vec2 Fw = st_f(F, 1.5);
    q += u_rough * 0.13 * s * fbm2(uv * Fw, Fw, u_seed + 3.0, 2, 2.0, 0.5);
  }
  StCell c = st_cell(q, 0.22 * s * u_round);
  float edge = mix(c.edge, c.soft, smoothstep(0.0, 0.06, u_round));
  vec3 r = hash13(c.rnd * 977.0 + 0.37);
  float r4 = hash11(c.rnd * 631.0 + 4.1);
  vec2 po = earth ? vec2(0.0) : 37.0 * r.yz;               // every stone gets its own piece of the noise
  if (u_rough > 0.001) {                                   // chipped outlines
    vec2 Fr = F * 6.0;
    float amp = u_rough * 0.05 * s;
    edge += amp * fbm(uv * Fr + po, Fr, u_seed + 5.0, 3, 2.0, 0.55) * clamp(edge / (1.5 * amp), 0.0, 1.0);
  }

  float gw = u_gap * 0.3 * s;                              // half of the gap between two cells
  if (chips) gw *= 0.3 + 2.4 * r.x * r.x;                  // every chip keeps its own distance; some vanish
  if (earth) gw *= 0.35 + 1.3 * vnoise(uv * F + 7.3, F, u_seed + 6.0);    // cracks open and close
  float d = edge - gw;                                     // > 0 on the stone
  float m = smoothstep(-uPixel, uPixel, d);

  // ---- the stone
  float bw = s * mix(0.04, 0.5, u_bevel);
  float t = clamp(d / bw, 0.0, 1.0);
  float prof = 1.0 - pow(1.0 - t, mix(1.0, 2.6, u_bevel));
  float A = clamp(5.0 * s, 0.1, 0.7) * u_height;           // small stones are less tall
  float hm = u_height >= 0.0 ? 0.1 : 0.9;                  // level of the gaps

  vec2 Fb = F * 2.0, Ff = F * 12.0;
  float fine = 0.5 * (pnoise(uv * Ff + po, Ff, u_seed + 12.0) * st_aaw(fmax * 12.0)
             + 0.6 * pnoise(uv * Ff * 2.0 + po, Ff * 2.0, u_seed + 13.0) * st_aaw(fmax * 24.0)
             + 0.4 * pnoise(uv * Ff * 4.0 + po, Ff * 4.0, u_seed + 14.0) * st_aaw(fmax * 48.0));
  float blot;
  vec3 col;
  if (glass) {                                             // rolled glass: streaks, a direction per pane
    float a0 = r.z * PI;
    vec2 dir = vec2(cos(a0), sin(a0));
    vec2 lp = vec2(dot(c.toSite, dir), dot(c.toSite, vec2(-dir.y, dir.x))) / s;
    blot = fbm(lp * vec2(1.2, 7.0) + 60.0 * r.xy + 200.0, vec2(4096.0), u_seed + 61.0, 3, 2.0, 0.5);
    col = ramp(u_colors, c.rnd) * (1.0 + u_texture * (0.32 * blot + 0.08 * fine));
  } else {
    blot = fbm(uv * Fb + po, Fb, u_seed + 11.0, 4, 2.0, 0.55);
    float sp = vnoise(uv * F * 20.0 + po, F * 20.0, u_seed + 15.0);
    float speck = (smoothstep(0.78, 0.92, sp) - smoothstep(0.22, 0.08, sp)) * st_aaw(fmax * 30.0);
    float x = earth ? 0.5 + 0.5 * (c.rnd - 0.5) : c.rnd;
    col = ramp(u_colors, x + u_texture * (0.14 * blot + 0.06 * fine));
    col *= 1.0 + u_texture * (0.12 * blot + 0.2 * fine + 0.18 * speck);
  }
  float es = 1.0 - smoothstep(0.0, 0.32 * s, d);
  col *= 1.0 - 0.6 * abs(u_shade) * (u_shade > 0.0 ? es : 1.0 - es);

  float ta = r.z * TAU;
  float slope = dot(vec2(cos(ta), sin(ta)), -c.toSite) / s;
  float hs = hm + A * (prof * (1.0 + u_tilt * 0.5 * (r.x - 0.5)) + u_tilt * 0.45 * slope * t
           + u_texture * (0.1 * blot + 0.05 * fine) * t);

  if (u_cracks > 0.001) {                                  // hairline cracks across the stones
    vec2 Fc = earth ? F * 2.0 : F;
    vec2 cq = uv * Fc + po + 0.22 * fbm2(uv * Fc * 2.0 + po, Fc * 2.0, u_seed + 41.0, 2, 2.0, 0.5);
    Voronoi vc = voronoi(cq, Fc, u_seed + 43.0, 1.0);
    float on = earth ? 1.0 : smoothstep(0.0, 0.08, 1.15 * u_cracks - r4);
    float open = vnoise(uv * Fc * 2.0 + po + 3.1, Fc * 2.0, u_seed + 44.0);
    float cw = (0.01 + 0.035 * u_cracks) * (0.4 + 1.2 * open);
    float lw = max(cw, uPixel * max(Fc.x, Fc.y) * 1.5);
    float line = (1.0 - smoothstep(0.4 * lw, lw, vc.edge)) * (cw / lw) * on;
    col *= 1.0 - 0.7 * line;
    hs -= abs(A) * 0.25 * line;
  }

  // ---- the gap
  float tg = clamp(-d / max(gw, 1e-5), 0.0, 1.0);          // 0 at the stone, 1 in the middle of the gap
  vec2 Fg = F * 5.0;
  float gn = fbm(uv * Fg + 9.7, Fg, u_seed + 21.0, 3, 2.0, 0.55);
  float gf = (vnoise(uv * F * 36.0, F * 36.0, u_seed + 22.0) - 0.5) * st_aaw(fmax * 50.0);
  vec3 gcol = u_gapColor * (glass ? 0.9 + 0.35 * tg : 1.0 + 0.2 * gn + 0.35 * gf);
  gcol *= 1.0 - 0.4 * clamp(u_height * 1.5, 0.0, 1.0) * (1.0 - tg);       // contact shadow under raised stones
  float hg = hm - A * (A > 0.0 ? 0.1 : 0.5) * tg * (2.0 - tg) + abs(A) * 0.04 * gn * tg;
  if (chips) {                                             // smaller chips in the binder, at two sizes
    for (int i = 0; i < 2; i++) {
      vec2 Fk = st_f(F, i == 0 ? 3.0 : 8.0);
      float fk = max(Fk.x, Fk.y);
      Voronoi v2 = voronoi(uv * Fk + 13.0 * float(i), Fk, u_seed + 51.0 + float(i), 1.0);
      float m2 = smoothstep(-uPixel * fk, uPixel * fk, v2.edge - mix(0.08, 0.6, v2.id)) * st_aaw(fk * 2.0);
      gcol = mix(gcol, ramp(u_colors, fract(v2.id * 7.31 + 0.19)), m2);
    }
  }

  vec3 outc = mix(gcol, col, m);
  float hgt = mix(hg, hs, m);

  if (u_growth > 0.001) {                                  // moss or dirt: fills the gaps, creeps up the edges
    vec2 Fm = F * 3.0, Fp = st_f(F, 0.35);
    float gn2 = fbm(uv * Fm + 5.1, Fm, u_seed + 31.0, 3, 2.0, 0.55);
    float growPatch = smoothstep(-0.3, 0.3, fbm(uv * Fp + 2.7, Fp, u_seed + 33.0, 2, 2.0, 0.5) + 1.7 * u_growth - 0.85);
    float lim = s * 0.3 * u_growth * (0.5 + 0.9 * gn2);
    float g = growPatch * (1.0 - smoothstep(min(lim, 0.0) - uPixel, max(lim, 0.0) + uPixel, d));
    float mf = (vnoise(uv * F * 28.0, F * 28.0, u_seed + 34.0) - 0.5) * st_aaw(fmax * 40.0);
    outc = mix(outc, u_growthColor * (1.0 + 0.5 * mf + 0.25 * gn2), 0.9 * g);
    hgt += abs(A) * g * (0.22 - 0.14 * m * prof + 0.05 * gn2);
  }
  return vec4(outc, clamp(hgt, 0.0, 1.0));
}`;

const isStone = p => p.style === 'stone' || p.style === 'earth';

const stones = defineShaderGenerator({
  id: 'stones',
  name: 'Stones & Cells',
  kind: 'procedural',
  description: 'Irregular cells with gaps between them: cobbles, pebbles, crazy paving, cracked mud, terrazzo, scales, stained glass.',
  post: { relief: 0.7 },
  params: [
    {
      id: 'style', label: 'Material', type: 'select', default: 'stone',
      options: [
        { value: 'stone', label: 'Stones and pebbles' }, { value: 'earth', label: 'Cracked earth' },
        { value: 'chips', label: 'Chips in a binder (terrazzo)' }, { value: 'glass', label: 'Glass and flat cells' },
      ],
    },
    { id: 'count', label: 'Cells across', type: 'range', min: 4, max: 60, step: 1, default: 9 },
    { id: 'regularity', label: 'Regularity', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, hint: '0 scatters the cells at random, 1 settles them into even rows' },
    { id: 'sizeVar', label: 'Size variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'aspect', label: 'Stretch', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Negative makes the cells tall, positive makes them wide' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },

    { type: 'group', label: 'Shape' },
    { id: 'gap', label: 'Gap width', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'round', label: 'Rounded corners', type: 'range', min: 0, max: 1, step: 0.01, default: 0.55 },
    { id: 'rough', label: 'Rough edges', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35, hint: 'Wavy, chipped outlines' },
    { id: 'bevel', label: 'Edge rounding', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, hint: '0 is a flat top with a crisp edge, 1 a full dome' },
    { id: 'height', label: 'Height', type: 'range', min: -1, max: 1, step: 0.01, default: 0.9, hint: 'How far the cells stand above the gaps. Negative values raise the lines instead' },
    { id: 'tilt', label: 'Uneven stones', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, hint: 'Stones tilt and sit at different heights', show: p => p.style !== 'glass' },

    { type: 'group', label: 'Surface' },
    { id: 'texture', label: 'Surface texture', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'cracks', label: 'Cracks', type: 'range', min: 0, max: 1, step: 0.01, default: 0, show: p => p.style !== 'glass' },
    { id: 'growth', label: 'Moss and dirt', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3, hint: 'Fills the gaps and creeps up the edges', show: isStone },

    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Cell colours', type: 'gradient', default: [[0, '#4f4a45'], [0.35, '#77706a'], [0.7, '#9a9086'], [1, '#b9ae9f']], hint: 'Every cell picks one colour from this gradient' },
    { id: 'shade', label: 'Edge shading', type: 'range', min: -1, max: 1, step: 0.01, default: 0.5, hint: 'Positive darkens the edges of each cell, negative darkens its middle' },
    { id: 'gapColor', label: 'Gaps', type: 'color', default: '#3a332b' },
    { id: 'growthColor', label: 'Moss or dirt', type: 'color', default: '#5c6b34', show: p => isStone(p) && p.growth > 0 },
  ],
  presets: [
    { name: 'Cobblestones', category: 'Stone', params: {}, post: { relief: 0.75 } },
    {
      name: 'Crazy paving', category: 'Stone', post: { relief: 0.5 },
      params: {
        count: 6, regularity: 0.15, sizeVar: 0.9, gap: 0.18, round: 0.08, rough: 0.25, bevel: 0.12, height: 0.5, tilt: 0.25,
        texture: 0.7, growth: 0, shade: 0.25, gapColor: '#d8d0c0',
        colors: [[0, '#8f6f4f'], [0.4, '#b6966c'], [0.75, '#cdb48c'], [1, '#a39484']],
      },
    },
    {
      name: 'Flagstone path', category: 'Stone', post: { relief: 0.6 },
      params: {
        count: 5, regularity: 0.35, sizeVar: 0.7, gap: 0.28, round: 0.3, rough: 0.6, bevel: 0.2, height: 0.6, tilt: 0.3,
        texture: 0.8, growth: 0.5, shade: 0.3, gapColor: '#4a4233', growthColor: '#4f6b2a',
        colors: [[0, '#4d5357'], [0.5, '#6f777a'], [1, '#8f9490']],
      },
    },
    {
      name: 'River pebbles', category: 'Stone', post: { relief: 0.8 },
      params: {
        count: 14, regularity: 0.5, sizeVar: 0.8, aspect: 0.25, gap: 0.22, round: 1, rough: 0.15, bevel: 1, height: 1, tilt: 0.5,
        texture: 0.35, growth: 0, shade: 0.5, gapColor: '#1e1b18',
        colors: [[0, '#3b3a3a'], [0.25, '#7c756c'], [0.5, '#b4a590'], [0.75, '#d9d2c4'], [1, '#8a5f44']],
      },
    },
    {
      name: 'Gravel', category: 'Ground', post: { relief: 0.8 },
      params: {
        count: 34, regularity: 0.2, sizeVar: 0.9, gap: 0.25, round: 0.35, rough: 0.6, bevel: 0.8, height: 1, tilt: 0.9,
        texture: 0.5, growth: 0, shade: 0.4, gapColor: '#2a2622',
        colors: [[0, '#5c5852'], [0.3, '#8d8478'], [0.6, '#b3a892'], [0.85, '#d2c9b6'], [1, '#7a6350']],
      },
    },
    {
      name: 'Cracked mud', category: 'Ground', post: { relief: 0.7 },
      params: {
        style: 'earth', count: 7, regularity: 0.45, sizeVar: 0.6, gap: 0.22, round: 0.15, rough: 0.7, bevel: 0.15, height: 0.9, tilt: 0.3,
        texture: 0.6, cracks: 0.5, growth: 0, shade: 0.3, gapColor: '#2a2018',
        colors: [[0, '#6b5540'], [0.5, '#9a8163'], [1, '#c2aa86']],
      },
    },
    {
      name: 'Dry lake bed', category: 'Ground', post: { relief: 0.6 },
      params: {
        style: 'earth', count: 12, regularity: 0.6, sizeVar: 0.4, gap: 0.12, round: 0.1, rough: 0.5, bevel: 0.3, height: 0.7, tilt: 0.2,
        texture: 0.5, cracks: 0.2, growth: 0, shade: 0.2, gapColor: '#5e5346',
        colors: [[0, '#b9ab95'], [0.5, '#d6cab4'], [1, '#ece3d0']],
      },
    },
    {
      name: 'Terrazzo', category: 'Bricks & Tiles', post: { relief: 0.1 },
      params: {
        style: 'chips', count: 16, regularity: 0.1, sizeVar: 1, gap: 0.5, round: 0.1, rough: 0.2, bevel: 0.1, height: 0.04, tilt: 0,
        texture: 0.3, shade: 0, gapColor: '#e9e4d8',
        colors: [[0, '#2f3437'], [0.2, '#b55d3f'], [0.4, '#e8e2d4'], [0.6, '#d9a441'], [0.8, '#7d8c8a'], [1, '#f3efe6']],
      },
    },
    {
      name: 'Stained glass', category: 'Patterns', post: { relief: 0.4 },
      params: {
        style: 'glass', count: 7, regularity: 0.3, sizeVar: 0.6, gap: 0.14, round: 0, rough: 0, bevel: 0.1, height: -0.5,
        texture: 0.7, shade: 0.5, gapColor: '#17181a',
        colors: [[0, '#b3121d'], [0.2, '#e8a317'], [0.4, '#1f7a3a'], [0.6, '#1456a8'], [0.8, '#6a2c91'], [1, '#12a3a0']],
      },
    },
    {
      name: 'Reptile scales', category: 'Nature', post: { relief: 0.7 },
      params: {
        count: 16, regularity: 1, sizeVar: 0.15, aspect: -0.2, gap: 0.1, round: 0.5, rough: 0.05, bevel: 0.85, height: 0.9, tilt: 0.2,
        texture: 0.3, growth: 0, shade: 0.7, gapColor: '#141a0c',
        colors: [[0, '#2d3b1e'], [0.5, '#586b2c'], [1, '#8a9440']],
      },
    },
    {
      name: 'Giraffe', category: 'Nature', post: { relief: 0.1 },
      params: {
        count: 6, regularity: 0.35, sizeVar: 0.7, gap: 0.35, round: 0.45, rough: 0.8, bevel: 0.5, height: 0.05, tilt: 0,
        texture: 0.4, growth: 0, shade: -0.4, gapColor: '#ecdcb4',
        colors: [[0, '#6b3a17'], [0.5, '#8f5424'], [1, '#a96a30']],
      },
    },
    {
      name: 'Foam', category: 'Nature', post: { relief: 0.45 },
      params: {
        style: 'glass', count: 14, regularity: 0.3, sizeVar: 1, gap: 0.08, round: 0.8, rough: 0, bevel: 1, height: 0.6,
        texture: 0.1, shade: -0.5, gapColor: '#ffffff',
        colors: [[0, '#9fc3d6'], [0.5, '#c9e0ea'], [1, '#eaf5f8']],
      },
    },
  ],
  glsl: STONES_GLSL,
  prepare(params, ctx, state) {
    const key = [params.count, params.regularity, params.sizeVar, params.aspect, params.seed].join('|');
    if (state.key === key) return;
    const c = buildCells(params);
    const gl = ctx.gl;
    if (state.grid) gl.deleteTexture(state.grid);
    if (state.list) gl.deleteTexture(state.list);
    const fmt = { internalFormat: gl.RGBA32F, format: gl.RGBA, type: gl.FLOAT, min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.CLAMP_TO_EDGE };
    state.grid = makeTexture(gl, { width: c.GC, height: c.GC, data: c.grid, ...fmt });
    state.list = makeTexture(gl, { width: LIST_W, height: c.rows, data: c.list, ...fmt });
    gl.bindTexture(gl.TEXTURE_2D, null);
    state.geo = [c.GC, c.s, c.h, c.W];
    state.freq = [c.nx, c.ny];
    state.key = key;
  },
  uniforms(params, ctx, state) {
    return { uCellGrid: state.grid, uCellList: state.list, uCellGeo: state.geo, uFreq: state.freq };
  },
  dispose(state, engine) {
    const gl = engine.gl;
    if (state.grid) gl.deleteTexture(state.grid);
    if (state.list) gl.deleteTexture(state.list);
  },
});

// =============================================================================================== Shape Packing
const RING_W = 0.3;             // thickness of a ring as a fraction of its radius
const RECT_KY = 0.45;           // height / width of a rounded rectangle
const PK_PAD = 1 / 256;         // widest anti-aliasing fringe around a shape, tile units
const PK_SHADOW = 0.034;        // furthest a drop shadow reaches beyond its shape, tile units
const PK_LMAX = 9;              // finest level of the collision grid (512 x 512)

/* Per shape: index in the shader, bounding radius and inscribed radius per unit of size, how it collides
 * when every shape has the same orientation (0 = as a disc, 1 = as a box, 2 = as a hexagon), the area it
 * claims per unit of size squared, and the radius of the disc it collides as when shapes are turned. */
const PK_SHAPES = {
  circle: { i: 0, bound: 1, inr: 1, cls: 0, fp: Math.PI },
  ring: { i: 1, bound: 1, inr: 0.5 * RING_W, cls: 0, fp: Math.PI * (1 - (1 - RING_W) ** 2) },
  square: { i: 2, bound: Math.SQRT2, inr: 1, cls: 1, fp: 4, turned: Math.SQRT2 },
  roundrect: { i: 3, bound: 1.1, inr: RECT_KY, cls: 1, fp: 4 * RECT_KY, ky: RECT_KY, turned: 1.003 },
  hexagon: { i: 4, bound: 1.1548, inr: 1, cls: 2, fp: 3.4641, turned: 1.1548 },
  triangle: { i: 5, bound: 1, inr: 0.5, cls: 0, fp: Math.PI },
  star: { i: 6, bound: 1, inr: 0.38, cls: 0, fp: Math.PI },
};
const PK_FILLS = ['flat', 'shaded', 'bubble', 'rings', 'outline'];
const PK_COLOR_BY = ['random', 'size', 'position'];

/**
 * Pack shapes on the unit torus. The i-th shape claims an area proportional to 1 / (i + N)^c and is dropped
 * at random until it fits (Bourke's random space filling); when a size will not fit any more, all the sizes
 * still to come shrink a little. With `touch`, a shape instead grows from a free point until it meets a
 * neighbour. Placed shapes live in a pyramid of grids, one level per size class, so a test only looks at
 * the few shapes that can be in reach. Resolves to null when newer parameters are waiting.
 */
async function packShapes(P, ctx) {
  const info = PK_SHAPES[P.shape] || PK_SHAPES.circle;
  const thumb = ctx.purpose === 'thumb', touch = !!P.touch, ring = P.shape === 'ring';
  let cls = info.cls, coll = 1, fp = info.fp;
  if (P.rotate && info.turned) { cls = 0; coll = info.turned; fp = Math.PI * coll * coll; }
  const ky = info.ky || 1;
  const hashBound = cls === 1 ? Math.hypot(1, ky) : cls === 2 ? 1.1548 : coll;     // bounding radius per unit of size
  const M = clamp(Math.round(P.count), 1, 8000);
  const c = clamp(P.variety, 0, 1) * 1.5, N0 = 2;
  let sum = 0;
  for (let i = 0; i < M; i++) sum += Math.pow(N0 / (i + N0), c);
  const size0 = Math.sqrt(clamp(P.coverage, 0.02, 0.95) / sum / fp);
  let scale = Math.min(1, 0.36 / hashBound / size0);
  const minBound = thumb ? 0.004 : 0.0012;
  const budget = thumb ? 60000 : 320000;
  const seed = Math.round(P.seed) | 0;
  const rnd = mulberry32(Math.imul(seed + 3, 0x85EBCA6B) ^ 0x2c1b3c6d);

  const X = new Float64Array(M), Y = new Float64Array(M), S = new Float64Array(M), HO = new Float64Array(M);
  const next = new Int32Array(M), heads = new Array(PK_LMAX + 1).fill(null), cnt = new Int32Array(PK_LMAX + 1);
  let n = 0;

  // Smallest clearance around (x, y), measured so that a shape of size r fits when it is >= r. Stops early
  // below `need`; shapes further than `cap` are not looked at.
  const clearance = (x, y, need, cap) => {
    let best = cap;
    const reach0 = cap * hashBound;
    for (let L = 0; L <= PK_LMAX; L++) {
      if (!cnt[L]) continue;
      const G = 1 << L, mask = G - 1, head = heads[L], reach = reach0 + 0.5 / G;
      let i0 = Math.floor((x - reach) * G), i1 = Math.floor((x + reach) * G);
      let j0 = Math.floor((y - reach) * G), j1 = Math.floor((y + reach) * G);
      if (i1 - i0 >= G) { i0 = 0; i1 = G - 1; }
      if (j1 - j0 >= G) { j0 = 0; j1 = G - 1; }
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        for (let k = head[((j & mask) << L) | (i & mask)]; k >= 0; k = next[k]) {
          let dx = x - X[k], dy = y - Y[k];
          dx -= Math.round(dx);
          dy -= Math.round(dy);
          let g;
          if (cls === 0) {
            const dd = Math.sqrt(dx * dx + dy * dy);
            g = (ring && dd < HO[k] ? HO[k] - dd : dd - S[k] * coll) / coll;      // a ring may sit inside a bigger ring
          } else if (cls === 1) {
            g = Math.max(Math.abs(dx) - S[k], Math.abs(dy) / ky - S[k]);
          } else {
            const ax = Math.abs(dx), ay = Math.abs(dy);
            g = Math.max(ay, 0.8660254 * ax + 0.5 * ay) - S[k];
          }
          if (g < best) { best = g; if (g < need) return g; }
        }
      }
    }
    return best;
  };

  let attempts = 0, fails = 0, t0 = performance.now();
  outer:
  for (let i = 0; i < M; i++) {
    const base = size0 * Math.pow(N0 / (i + N0), c / 2);
    for (;;) {
      const target = base * scale;
      if (target * hashBound < minBound) break outer;
      let size = 0, x = 0, y = 0;
      for (let a = 0; a < 200 && !size; a++) {
        attempts++;
        x = rnd();
        y = rnd();
        if (touch) {
          const g = clearance(x, y, 0.4 * target, 1.3 * target);
          if (g >= 0.4 * target) size = g;
        } else if (clearance(x, y, target, target) >= target) size = target;
      }
      if (size) {
        X[n] = x; Y[n] = y; S[n] = size; HO[n] = size * (1 - RING_W);
        const L = clamp(Math.floor(Math.log2(1 / (2 * size * hashBound))), 0, PK_LMAX), G = 1 << L;
        if (!heads[L]) heads[L] = new Int32Array(G * G).fill(-1);
        const cell = ((Math.floor(y * G) & (G - 1)) << L) | (Math.floor(x * G) & (G - 1));
        next[n] = heads[L][cell];
        heads[L][cell] = n;
        cnt[L]++;
        n++;
        break;
      }
      scale *= 0.93;
      if (++fails > 90 || attempts > budget) break outer;
    }
    if ((i & 63) === 0 && performance.now() - t0 > 25) {
      ctx.progress(i / M, 'Packing shapes');
      await yieldToBrowser();
      if (ctx.cancelled()) return null;
      t0 = performance.now();
    }
  }

  // One instance per wrap copy, the copies of a shape next to each other.
  const rnd2 = mulberry32(Math.imul(seed + 17, 0x9E3779B1) ^ 0x7f4a7c15);
  const ph = [rnd2(), rnd2(), rnd2()];
  let smin = Infinity, smax = 0;
  for (let k = 0; k < n; k++) { smin = Math.min(smin, S[k]); smax = Math.max(smax, S[k]); }
  const span = Math.log(Math.max(smax / Math.max(smin, 1e-9), 1.0001));
  const out = [];
  for (let k = 0; k < n; k++) {
    const x = X[k], y = Y[k], size = S[k];
    const rot = P.rotate ? rnd2() * Math.PI * 2 : 0;
    const tr = rnd2(), w = rnd2();
    const field = 0.5 + 0.2 * (Math.sin(2 * Math.PI * (x + ph[0])) + Math.sin(2 * Math.PI * (y + ph[1])) + Math.sin(2 * Math.PI * (x - y + ph[2])));
    const tp = clamp(field + 0.14 * (w - 0.5), 0, 1);
    const ts = Math.log(size / smin) / span;
    for (const [dx, dy] of wrapOffsets(x, y, size * info.bound + PK_PAD + PK_SHADOW)) out.push(x + dx, y + dy, size, rot, tr, ts, tp, w);
  }
  return { data: new Float32Array(out), count: out.length / 8, shapes: n };
}

const PK_VS = /* glsl */`#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;     // quad corner, -1..1
layout(location = 1) in vec4 aShape;      // x, y (tile units), size, rotation
layout(location = 2) in vec4 aTint;       // colour coordinate: random, by size, by position; one more random
uniform vec4 uView;                       // window being rendered: x, y, width, height in tile units
uniform float uExtent;                    // half-size of the quad as a multiple of the shape size
uniform float uPad;                       // room for anti-aliasing or the shadow blur, tile units
uniform vec2 uShift;                      // shadow offset, tile units
out vec2 vP;                              // position in the shape's own (turned) frame, tile units
out vec2 vL;                              // the same, not turned
flat out float vSize;
flat out vec4 vTint;
void main() {
  vec2 l = aCorner * (aShape.z * uExtent + uPad);
  float c = cos(aShape.w), s = sin(aShape.w);
  vP = vec2(c * l.x + s * l.y, c * l.y - s * l.x);
  vL = l;
  vSize = aShape.z;
  vTint = aTint;
  vec2 pos = aShape.xy + uShift + l;
  gl_Position = vec4((pos - uView.xy) / uView.zw * 2.0 - 1.0, 0.0, 1.0);
}`;

const PK_FS = resolveIncludes(/* glsl */`#version 300 es
precision highp float;
precision highp int;
in vec2 vP;
in vec2 vL;
flat in float vSize;
flat in vec4 vTint;
layout(location = 0) out vec4 oColor;     // colour, premultiplied by coverage
layout(location = 1) out vec4 oHeight;    // height, premultiplied by coverage
uniform sampler2D uColors;
uniform int uShape, uFill, uColorBy, uPass;
uniform float uPixel, uShrink, uInr, uOutline, uDome, uBlur, uShadow;
uniform vec3 uOutlineColor, uShadowColor, uBg;
#include <sdf>

float pk_tri(vec2 p, float r) {           // equilateral triangle, r = half a side
  const float k = 1.7320508;
  p.x = abs(p.x) - r;
  p.y = p.y + r / k;
  if (p.x + k * p.y > 0.0) p = vec2(p.x - k * p.y, -k * p.x - p.y) / 2.0;
  p.x -= clamp(p.x, -2.0 * r, 0.0);
  return -length(p) * sign(p.y);
}
float pk_star(vec2 p, float r, float rf) {  // five-pointed star, r = outer radius, rf = inner / outer
  const vec2 k1 = vec2(0.809016994375, -0.587785252292);
  const vec2 k2 = vec2(-0.809016994375, -0.587785252292);
  p.x = abs(p.x);
  p -= 2.0 * max(dot(k1, p), 0.0) * k1;
  p -= 2.0 * max(dot(k2, p), 0.0) * k2;
  p.x = abs(p.x);
  p.y -= r;
  vec2 ba = rf * vec2(-k1.y, k1.x) - vec2(0.0, 1.0);
  float h = clamp(dot(p, ba) / dot(ba, ba), 0.0, r);
  return length(p - ba * h) * sign(p.y * ba.x - p.x * ba.y);
}
float pk_sd(vec2 p, float r) {
  if (uShape == 0) return length(p) - r;
  if (uShape == 1) return abs(length(p) - r * ${(1 - 0.5 * RING_W).toFixed(3)}) - r * ${(0.5 * RING_W).toFixed(3)};
  if (uShape == 2) return sdRoundBox(p, vec2(r), 0.12 * r);
  if (uShape == 3) return sdRoundBox(p, vec2(r, r * ${RECT_KY.toFixed(3)}), 0.4 * r);
  if (uShape == 4) return sdHexagon(p, r);
  if (uShape == 5) return pk_tri(p, r * 0.8660254);
  return pk_star(p, r, 0.45);
}

void main() {
  float r = vSize * uShrink;
  float sd = pk_sd(vP, r);
  if (uPass == 0) {                                        // drop shadow: colour only
    float sa = uShadow * (1.0 - smoothstep(-uBlur, uBlur, sd));
    if (sa <= 0.002) discard;
    oColor = vec4(uShadowColor * sa, sa);
    oHeight = vec4(0.0);
    return;
  }
  float a = clamp(0.5 - sd / uPixel, 0.0, 1.0);
  if (a <= 0.0) discard;
  float inr = r * uInr;
  float t = clamp(-sd / inr, 0.0, 1.0);                    // 0 on the outline, 1 in the middle
  float tint = uColorBy == 1 ? vTint.y : uColorBy == 2 ? vTint.z : vTint.x;
  vec3 c = ramp(uColors, tint);
  vec2 nrm = vL / max(r, 1e-6);
  float dome = sqrt(max(0.0, 1.0 - (1.0 - t) * (1.0 - t)));
  float plate = smoothstep(0.0, max(2.0 * uPixel, 0.12 * inr), -sd);
  float hgt = 0.1 + mix(0.5 * plate, clamp(inr * 14.0, 0.12, 0.75) * dome, uDome);
  float ow = (uFill == 4 ? 0.14 + 0.6 * uOutline : uOutline * 0.5) * inr;
  float rim = 1.0 - clamp((-sd - ow) / uPixel + 0.5, 0.0, 1.0);       // 1 inside the outline band

  if (uFill == 1) {                                        // a soft ball
    c *= mix(0.6, 1.1, smoothstep(0.0, 1.0, t));
    vec2 hp = nrm - vec2(-0.3, 0.32);
    c += 0.2 * exp(-dot(hp, hp) * 9.0) * t;
  } else if (uFill == 2) {                                 // a bubble: a clear film with a bright rim
    float film = pow(1.0 - t, 2.5);
    c = mix(mix(uBg, c, 0.3), c, film);
    vec2 h1 = nrm - vec2(-0.36, 0.4), h2 = nrm - vec2(0.4, -0.44);
    c += (0.6 * exp(-dot(h1, h1) * 16.0) + 0.14 * exp(-dot(h2, h2) * 10.0)) * smoothstep(0.0, 0.25, t);
  } else if (uFill == 3) {                                 // concentric bands in colours of the gradient
    float nb = 2.0 + floor(vTint.w * 3.0);
    float f = t * nb, j = min(floor(f), nb - 1.0);
    vec3 c1 = ramp(uColors, fract(tint + 0.23 * j));
    vec3 c0 = ramp(uColors, fract(tint + 0.23 * (j - 1.0)));
    c = j < 0.5 ? c1 : mix(c0, c1, clamp((f - j) * inr / nb / uPixel, 0.0, 1.0));
  } else if (uFill == 4) {                                 // outline only
    a *= rim;
    hgt = 0.1 + 0.5 * rim;
    if (a <= 0.0) discard;
  }
  if (uFill != 4 && uOutline > 0.0) c = mix(c, uOutlineColor, rim);
  oColor = vec4(c * a, a);
  oHeight = vec4(vec3(hgt) * a, a);
}`);

const packingParams = [
  {
    id: 'shape', label: 'Shape', type: 'select', default: 'circle',
    options: [
      { value: 'circle', label: 'Circles' }, { value: 'ring', label: 'Rings' }, { value: 'square', label: 'Squares' },
      { value: 'roundrect', label: 'Rounded rectangles' }, { value: 'hexagon', label: 'Hexagons' },
      { value: 'triangle', label: 'Triangles' }, { value: 'star', label: 'Stars' },
    ],
  },
  { id: 'count', label: 'Shapes', type: 'range', min: 20, max: 6000, step: 10, default: 1200 },
  { id: 'coverage', label: 'Coverage', type: 'range', min: 0.1, max: 0.92, step: 0.01, default: 0.8, hint: 'How much of the tile the shapes try to fill' },
  { id: 'variety', label: 'Size variety', type: 'range', min: 0, max: 1, step: 0.01, default: 0.8, hint: '0 makes every shape the same size, 1 goes from huge to tiny' },
  { id: 'spacing', label: 'Spacing', type: 'range', min: 0, max: 1, step: 0.01, default: 0.1, hint: 'Shrinks every shape a little, which opens gaps' },
  { id: 'rotate', label: 'Random rotation', type: 'toggle', default: false },
  { id: 'touch', label: 'Grow until touching', type: 'toggle', default: false, hint: 'Each shape grows from a free spot until it meets a neighbour' },
  { id: 'seed', label: 'Seed', type: 'seed', default: 1 },

  { type: 'group', label: 'Look' },
  {
    id: 'fill', label: 'Fill', type: 'select', default: 'flat',
    options: [
      { value: 'flat', label: 'Flat colour' }, { value: 'shaded', label: 'Shaded' }, { value: 'bubble', label: 'Bubble' },
      { value: 'rings', label: 'Concentric bands' }, { value: 'outline', label: 'Outline only' },
    ],
  },
  { id: 'outline', label: 'Outline', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
  { id: 'shadow', label: 'Drop shadow', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
  { id: 'dome', label: 'Domed height', type: 'range', min: 0, max: 1, step: 0.01, default: 0, hint: 'What the height and normal maps make of a shape: 0 a flat plate, 1 a dome' },

  { type: 'group', label: 'Colour' },
  { id: 'colors', label: 'Shape colours', type: 'gradient', default: [[0, '#ef476f'], [0.25, '#ffd166'], [0.5, '#06d6a0'], [0.75, '#118ab2'], [1, '#8338ec']] },
  {
    id: 'colorBy', label: 'Colour by', type: 'select', default: 'random',
    options: [{ value: 'random', label: 'Random' }, { value: 'size', label: 'Size' }, { value: 'position', label: 'Position' }],
  },
  { id: 'outlineColor', label: 'Outline colour', type: 'color', default: '#101418', show: p => p.outline > 0 && p.fill !== 'outline' },
  { id: 'background', label: 'Background', type: 'color', default: '#14161c' },
];
const PK_DEFAULTS = {};
for (const q of packingParams) if (q.id) PK_DEFAULTS[q.id] = q.default;

class PackingInstance {
  constructor(engine) {
    const gl = engine.gl;
    this.gl = gl;
    this.count = 0;
    this.key = '';
    this.program = null;
    this.vao = gl.createVertexArray();
    this.quad = gl.createBuffer();
    this.inst = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  async update(params, ctx) {
    const gl = this.gl;
    const p = { ...PK_DEFAULTS, ...params };
    const key = [p.shape, p.count, p.coverage, p.variety, !!p.rotate, !!p.touch, p.seed, ctx.purpose === 'thumb'].join('|');
    let packed = null;
    if (key !== this.key) {
      packed = await packShapes(p, ctx);
      if (!packed) return;                                 // newer parameters are waiting
    }
    const program = await ctx.programAsync(PK_VS, PK_FS, 'packing');
    if (packed) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
      gl.bufferData(gl.ARRAY_BUFFER, packed.data, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      this.count = packed.count;
      this.key = key;
    }
    const info = PK_SHAPES[p.shape] || PK_SHAPES.circle;
    const bg = hexToRgb(p.background), sh = clamp(p.shadow, 0, 1);
    this.program = program;
    this.bg = bg;
    this.shadow = sh;
    this.shift = [(0.003 + 0.011 * sh) * 0.6, -(0.003 + 0.011 * sh) * 0.8];
    this.blur = 0.002 + 0.008 * sh;
    this.uniforms = {
      uColors: ctx.ramp(p.colors),
      uShape: info.i,
      uFill: Math.max(0, PK_FILLS.indexOf(p.fill)),
      uColorBy: Math.max(0, PK_COLOR_BY.indexOf(p.colorBy)),
      uExtent: info.bound,
      uShrink: 1 - 0.6 * clamp(p.spacing, 0, 1),
      uInr: info.inr,
      uOutline: clamp(p.outline, 0, 1),
      uDome: clamp(p.dome, 0, 1),
      uOutlineColor: hexToRgb(p.outlineColor),
      uBg: bg,
      uShadowColor: [bg[0] * 0.3, bg[1] * 0.3, bg[2] * 0.3],
      uShadow: 0.6 * Math.min(1, sh * 3),
      uBlur: this.blur,
    };
  }

  render(rc) {
    const gl = rc.gl;
    const bg = this.bg || [0, 0, 0];
    gl.clearBufferfv(gl.COLOR, 0, [bg[0], bg[1], bg[2], 1]);
    gl.clearBufferfv(gl.COLOR, 1, [0.1, 0.1, 0.1, 1]);
    if (!this.program || !this.count) return;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);          // premultiplied "over"
    this.program.use().set({ uView: rc.view, uPixel: rc.pixel, ...this.uniforms });
    gl.bindVertexArray(this.vao);
    if (this.shadow > 0) {                                 // every shadow first, so none falls on a shape
      this.program.set({ uPass: 0, uPad: this.blur, uShift: this.shift });
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    }
    this.program.set({ uPass: 1, uPad: Math.min(1.5 * rc.pixel, PK_PAD), uShift: [0, 0] });
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    gl.bindVertexArray(null);
  }

  dispose() {
    const gl = this.gl;
    gl.deleteBuffer(this.quad);
    gl.deleteBuffer(this.inst);
    gl.deleteVertexArray(this.vao);
    this.count = 0;
    this.program = null;
  }
}

const packing = {
  id: 'packing',
  name: 'Shape Packing',
  kind: 'procedural',
  description: 'Shapes dropped at random without ever overlapping, from huge to tiny, until the tile is full.',
  post: { relief: 0 },
  params: packingParams,
  presets: [
    { name: 'Circle packing', category: 'Patterns', params: {} },
    {
      name: 'Bubbles', category: 'Abstract', post: { relief: 0.2 },
      params: {
        count: 900, coverage: 0.7, variety: 0.75, spacing: 0.03, touch: true, fill: 'bubble', outline: 0.12, dome: 1,
        outlineColor: '#e6f6ff', background: '#0b2a4a',
        colors: [[0, '#7fd4ff'], [0.5, '#bfe9ff'], [1, '#e9fbff']],
      },
    },
    {
      name: 'Polka chaos', category: 'Patterns',
      params: {
        count: 260, coverage: 0.5, variety: 0.45, spacing: 0.2, background: '#f4e9d8',
        colors: [[0, '#d7263d'], [0.34, '#1b2a49'], [0.67, '#f2a900'], [1, '#2a9d8f']],
      },
    },
    {
      name: 'Confetti', category: 'Patterns',
      params: {
        shape: 'roundrect', count: 700, coverage: 0.55, variety: 0.3, spacing: 0.15, rotate: true, shadow: 0.5, background: '#fbfaf5',
        colors: [[0, '#ff595e'], [0.25, '#ffca3a'], [0.5, '#8ac926'], [0.75, '#1982c4'], [1, '#6a4c93']],
      },
    },
    {
      name: 'Packed squares', category: 'Patterns',
      params: {
        shape: 'square', count: 1500, coverage: 0.85, variety: 0.85, spacing: 0.12, colorBy: 'size', background: '#1b1a22',
        colors: [[0, '#2d3a8c'], [0.35, '#3fa7d6'], [0.65, '#f9c74f'], [1, '#f3722c']],
      },
    },
    {
      name: 'Hex scatter', category: 'Patterns', post: { relief: 0.3 },
      params: {
        shape: 'hexagon', count: 800, coverage: 0.8, variety: 0.7, spacing: 0.15, fill: 'shaded', colorBy: 'position', background: '#10231f',
        colors: [[0, '#0f6466'], [0.4, '#2ca58d'], [0.75, '#e9c46a'], [1, '#f4a261']],
      },
    },
    {
      name: 'Stars', category: 'Patterns',
      params: {
        shape: 'star', count: 500, coverage: 0.5, variety: 0.9, spacing: 0, rotate: true, background: '#0e1430',
        colors: [[0, '#f6c445'], [0.6, '#ffe9a8'], [1, '#ffffff']],
      },
    },
    {
      name: 'Rings', category: 'Abstract',
      params: {
        shape: 'ring', count: 600, coverage: 0.6, variety: 0.8, spacing: 0.05, touch: true, background: '#f3ead7',
        colors: [[0, '#264653'], [0.3, '#2a9d8f'], [0.55, '#e9c46a'], [0.8, '#f4a261'], [1, '#e76f51']],
      },
    },
    {
      name: 'Pebble mosaic', category: 'Stone', post: { relief: 0.8 },
      params: {
        count: 1600, coverage: 0.86, variety: 0.6, spacing: 0.1, fill: 'shaded', dome: 1, background: '#3a352e',
        colors: [[0, '#4a4640'], [0.3, '#8a8176'], [0.6, '#b9ad98'], [0.85, '#ddd5c5'], [1, '#8f6a4f']],
      },
    },
  ],
  create: engine => new PackingInstance(engine),
};

export default [stones, packing];
