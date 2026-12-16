// Paint rules: "interpolate between paint settings by a surface property" (ARCHITECTURE Addendum 3).
//
//   thing.settings.paintRules = [{ id, name, enabled, driver, min, max, paint: {...}, tint, tintAmount }]
//
// Drivers (per vertex, then interpolated per texel / per stroke seed point):
//   curvature    -1 (concave / crevice) .. +1 (convex / edge). Blurred mean curvature (the same field the
//                cavity shading uses, plus 3 more welded Laplacian passes), divided by a robust scale =
//                max(area-weighted 95th percentile of |curvature|, 6 / bounds diagonal) and shaped with
//                tanh, so a few spiky vertices on janky tessellation cannot saturate the whole range and a
//                box with tiny rounded edges does not turn its flat faces into "edges". The percentile is
//                AREA-weighted (95th): densely tessellated bends would dominate a per-vertex percentile.
//   normalUp     smooth normal . +Y   (-1 facing down .. +1 facing up)
//   normalFront  smooth normal . +Z   (front of furniture faces +Z)
//   normalSide   smooth normal . +X
//   ao           mesh.ao (0 occluded .. 1 open), 1 where the mesh has no AO
//   height       0 at the Thing's lowest point .. 1 at its highest (all meshes together)
//   noise        low-frequency fbm of world position (feature size ~1/3 of the bounds diagonal),
//                stretched by its 2nd / 98th percentiles to fill 0..1
//
// weight = smoothstep(min, max, value); min > max inverts; min == max is a hard step at min.
// Rules apply in order: a value v blended by rule i becomes v + (rule value - v) * weight_i.
//
// Option classes (how each paint key is blended):
//   per stroke  (resolved once per stroke at its seed point; numeric keys lerp, strokeDirection switches
//                when weight > a per-stroke dithered threshold around 0.5):
//                STROKE_KEYS below. Density-type keys (strokeDensity, underpainting, dabs) and size keys
//                (strokeLength, strokeWidth) are honoured by accept / reject of candidate seeds, so the
//                number of paint layers per area follows the local settings.
//   per texel   TEXEL_KEYS below (lerped per texel from the interpolated driver value).
//   tint        pulls the base colour toward `tint` by weight * tintAmount in pigment-mixing space BEFORE
//               strokes pick up colour (per vertex for pickup, per point for stroke starts, per texel for
//               the local colour / underlayer), so strokes drag the tinted colour around naturally.

import { fbm3 } from '../core/rng.js';
import { smoothstep } from './paintStroke.js';

export const PAINT_RULE_DRIVERS = Object.freeze(['curvature', 'normalUp', 'normalFront', 'normalSide', 'ao', 'height', 'noise']);

export const DEFAULT_PAINT_RULE = Object.freeze({
  id: 'r1', name: 'rule', enabled: true, driver: 'curvature', min: 0.3, max: 0.9, paint: Object.freeze({}), tint: null, tintAmount: 0.5,
});

export const STROKE_KEYS = Object.freeze(['strokeLength', 'strokeWidth', 'strokeCurve', 'strokeDirection', 'strokeTaper', 'dryBrush',
  'strokeDensity', 'strokeContrast', 'underpainting', 'hueJitter', 'valueJitter', 'satJitter', 'bleed', 'pickup', 'flow', 'dabs']);
export const TEXEL_KEYS = Object.freeze(['cavity', 'grime', 'topLight', 'missed', 'speckle', 'impasto', 'saturation', 'undercoat', 'normalStrength']);
const DENSITY_KEYS = ['strokeDensity', 'underpainting', 'dabs', 'strokeLength', 'strokeWidth'];

/** Ready-made rule sets the editor can offer (each is an array of rules to put in settings.paintRules). */
export const PAINT_RULE_EXAMPLES = Object.freeze({
  'worn edges': [
    { id: 'worn', name: 'worn edges', enabled: true, driver: 'curvature', min: 0.55, max: 0.95,
      paint: { strokeLength: 0.06, dryBrush: 0.9, strokeContrast: 0.9, valueJitter: 0.08, missed: 0.45, normalStrength: 0.9 },
      tint: '#efe6d2', tintAmount: 0.45 },
  ],
  'grubby crevices': [
    { id: 'grubby', name: 'grubby crevices', enabled: true, driver: 'ao', min: 0.75, max: 0.35,
      paint: { grime: 0.9, cavity: 0.9, valueJitter: 0.09, dryBrush: 0.7 },
      tint: '#3b2a1c', tintAmount: 0.45 },
  ],
  'dusty tops': [
    { id: 'dusty', name: 'dusty tops', enabled: true, driver: 'normalUp', min: 0.55, max: 0.9,
      paint: { saturation: 0.55, strokeCurve: 0.7, strokeDirection: 'random', dabs: 0.5, speckle: 0.5 },
      tint: '#d9d2c0', tintAmount: 0.45 },
  ],
  'sun-bleached top-down': [
    { id: 'bleach', name: 'sun-bleached top-down', enabled: true, driver: 'height', min: 0.25, max: 1.0,
      paint: { saturation: 0.6, valueJitter: 0.035, strokeLength: 0.5 },
      tint: '#f3ecd8', tintAmount: 0.35 },
  ],
  'patchy repaint': [
    { id: 'patchy', name: 'patchy repaint', enabled: true, driver: 'noise', min: 0.55, max: 0.65,
      paint: { strokeDirection: 'horizontal', strokeCurve: 0.1, impasto: 0.9 },
      tint: null, tintAmount: 0 },
  ],
});

const HEX = /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i;
const fin = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));

/**
 * Validated, enabled rules -> [{ driver, di (driver index), min, max, num: {key: value}, dir: string|null,
 *   undercoat: hex|null, tint: hex|null, tintAmount }]. Rules that cannot change anything are dropped.
 * `strokeDirections`: the valid strokeDirection values.
 */
export function normalizeRules(thing, strokeDirections) {
  const list = thing && thing.settings && Array.isArray(thing.settings.paintRules) ? thing.settings.paintRules : [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object' || r.enabled === false) continue;
    const di = PAINT_RULE_DRIVERS.indexOf(r.driver);
    if (di < 0) continue;
    const min = fin(r.min) ? Number(r.min) : DEFAULT_PAINT_RULE.min;
    const max = fin(r.max) ? Number(r.max) : DEFAULT_PAINT_RULE.max;
    const num = {};
    let dir = null, undercoat = null;
    const p = r.paint && typeof r.paint === 'object' ? r.paint : {};
    for (const k of [...STROKE_KEYS, ...TEXEL_KEYS]) {
      const v = p[k];
      if (v === undefined || v === null || v === '') continue;
      if (k === 'strokeDirection') { if (strokeDirections.includes(v)) dir = v; continue; }
      if (k === 'undercoat') { if (typeof v === 'string' && HEX.test(v)) undercoat = v; continue; }
      if (!Number.isFinite(Number(v))) continue;
      let x = Math.max(0, Number(v));
      if (k === 'strokeLength' || k === 'strokeWidth') { if (!(x > 0)) continue; }
      if (['strokeCurve', 'strokeTaper', 'dryBrush', 'underpainting', 'bleed'].includes(k)) x = Math.min(1, x);
      if (k === 'normalStrength') x = Math.min(2, x);
      num[k] = x;
    }
    const tint = typeof r.tint === 'string' && HEX.test(r.tint) ? r.tint : null;
    const tintAmount = fin(r.tintAmount) ? Math.min(1, Math.max(0, Number(r.tintAmount))) : DEFAULT_PAINT_RULE.tintAmount;
    const hasTint = !!tint && tintAmount > 0;
    if (!Object.keys(num).length && !dir && !undercoat && !hasTint) continue;
    out.push({ driver: r.driver, di, min, max, num, dir, undercoat, tint: hasTint ? tint : null, tintAmount: hasTint ? tintAmount : 0 });
  }
  return out;
}

/** smoothstep(min, max, x) with min > max inverting and min == max a hard step */
export function ruleWeight(min, max, x) {
  if (min === max) return x >= min ? 1 : 0;
  return smoothstep(min, max, x);
}

/** which option classes a rule list touches */
export function ruleClasses(rules) {
  const has = (keys) => rules.some((r) => keys.some((k) => k in r.num));
  return {
    stroke: rules.some((r) => r.dir) || has(STROKE_KEYS),
    density: has(DENSITY_KEYS),
    texel: rules.some((r) => r.undercoat) || has(TEXEL_KEYS),
    tint: rules.some((r) => r.tint),
    normal: has(['normalStrength']),
  };
}

// ---------------------------------------------------------------- driver fields

/** q-quantile of |values| weighted by `weights` */
function weightedPercentile(values, weights, q) {
  const n = values.length;
  if (!n) return 0;
  const ord = Array.from({ length: n }, (_, i) => i).sort((a, b) => Math.abs(values[a]) - Math.abs(values[b]));
  let tot = 0;
  for (let i = 0; i < n; i++) tot += weights[i];
  if (!(tot > 0)) return percentile(Array.from(values, Math.abs), q);
  let acc = 0;
  for (const i of ord) { acc += weights[i]; if (acc >= q * tot) return Math.abs(values[i]); }
  return Math.abs(values[ord[n - 1]]);
}

function percentile(arr, q) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
}

/**
 * Per-vertex driver fields for the gathered geometry G (see paint.js gather).
 *   curv: the blurred per-vertex mean curvature paint.js already computes (1/m), diag: bounds diagonal,
 *   bmin/bmax: bounds, seed: integer seed for the noise driver, need: optional Set of driver names.
 * -> { curvature, normalUp, normalFront, normalSide, ao, height, noise } Float32Array(V) (only `need`ed ones)
 */
export function computeDriverFields(G, curv, { diag, bmin, bmax, seed, need = null } = {}) {
  const V = G.V;
  const want = (k) => !need || need.has(k);
  const out = {};
  if (want('curvature')) {
    // weld by position (same tolerance as paint.js) and smooth a little more
    const q = Math.max(diag, 1e-6) * 1e-6;
    const weld = new Int32Array(V);
    const map = new Map();
    let W = 0;
    for (let i = 0; i < V; i++) {
      const key = Math.round(G.pos[i * 3] / q) + ',' + Math.round(G.pos[i * 3 + 1] / q) + ',' + Math.round(G.pos[i * 3 + 2] / q);
      let w = map.get(key);
      if (w === undefined) { w = W++; map.set(key, w); }
      weld[i] = w;
    }
    let cur = new Float64Array(W);
    for (let i = 0; i < V; i++) cur[weld[i]] = curv[i];
    for (let it = 0; it < 3; it++) {
      const acc = Float64Array.from(cur, (v) => v * 2), n = new Float64Array(W).fill(2);
      for (let t = 0; t < G.T; t++) {
        const a = weld[G.idx[t * 3]], b = weld[G.idx[t * 3 + 1]], c = weld[G.idx[t * 3 + 2]];
        acc[a] += cur[b] + cur[c]; n[a] += 2;
        acc[b] += cur[a] + cur[c]; n[b] += 2;
        acc[c] += cur[a] + cur[b]; n[c] += 2;
      }
      for (let w = 0; w < W; w++) cur[w] = acc[w] / n[w];
    }
    // robust scale: AREA-weighted 95th percentile of |curvature| (janky meshes put many small triangles on
    // tight bends, so a per-vertex percentile would call a quarter of a chair "edge")
    const area = new Float64Array(W);
    for (let t = 0; t < G.T; t++) {
      const i0 = G.idx[t * 3], i1 = G.idx[t * 3 + 1], i2 = G.idx[t * 3 + 2];
      const ux = G.pos[i1 * 3] - G.pos[i0 * 3], uy = G.pos[i1 * 3 + 1] - G.pos[i0 * 3 + 1], uz = G.pos[i1 * 3 + 2] - G.pos[i0 * 3 + 2];
      const vx = G.pos[i2 * 3] - G.pos[i0 * 3], vy = G.pos[i2 * 3 + 1] - G.pos[i0 * 3 + 1], vz = G.pos[i2 * 3 + 2] - G.pos[i0 * 3 + 2];
      const ar = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 6;
      if (Number.isFinite(ar)) { area[weld[i0]] += ar; area[weld[i1]] += ar; area[weld[i2]] += ar; }
    }
    const scale = Math.max(weightedPercentile(cur, area, 0.95), 6 / Math.max(diag, 1e-6), 1e-9);
    const k = 1.5, norm = Math.tanh(k);
    const c = new Float32Array(V);
    for (let i = 0; i < V; i++) c[i] = Math.max(-1, Math.min(1, Math.tanh((k * cur[weld[i]]) / scale) / norm));
    out.curvature = c;
  }
  if (want('normalUp')) { out.normalUp = new Float32Array(V); for (let i = 0; i < V; i++) out.normalUp[i] = G.nrm[i * 3 + 1]; }
  if (want('normalFront')) { out.normalFront = new Float32Array(V); for (let i = 0; i < V; i++) out.normalFront[i] = G.nrm[i * 3 + 2]; }
  if (want('normalSide')) { out.normalSide = new Float32Array(V); for (let i = 0; i < V; i++) out.normalSide[i] = G.nrm[i * 3]; }
  if (want('ao')) out.ao = Float32Array.from(G.ao);
  if (want('height')) {
    const y0 = bmin[1], hgt = Math.max(bmax[1] - bmin[1], 1e-9);
    out.height = new Float32Array(V);
    for (let i = 0; i < V; i++) out.height[i] = Math.min(1, Math.max(0, (G.pos[i * 3 + 1] - y0) / hgt));
  }
  if (want('noise')) {
    const f = 1 / Math.max(diag * 0.35, 1e-4);
    const raw = new Float32Array(V);
    for (let i = 0; i < V; i++) raw[i] = fbm3(G.pos[i * 3] * f, G.pos[i * 3 + 1] * f, G.pos[i * 3 + 2] * f, seed, 3);
    const lo = percentile(raw, 0.02), hi = percentile(raw, 0.98);
    const s = hi - lo > 1e-6 ? 1 / (hi - lo) : 0;
    out.noise = new Float32Array(V);
    for (let i = 0; i < V; i++) out.noise[i] = s ? Math.min(1, Math.max(0, (raw[i] - lo) * s)) : 0.5;
  }
  return out;
}
