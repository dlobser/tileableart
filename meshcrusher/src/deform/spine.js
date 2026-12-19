// Spine deformers: a curve run down the middle of a finished model becomes a space warp for the
// parts it is assigned to. Pure JS (no DOM, no three.js): the pipeline (full build) and the editor
// (live preview while dragging spine points) use the same maths.
//
//   thing.spines = [{
//     id: 's1', name: 'spine 1', enabled: true,
//     rest:   [[x,y,z], ...]   the curve as drawn (world / thing space, >= 2 points)
//     points: [[x,y,z], ...]   the edited curve (same count as rest)
//     twist:  [deg, ...]       per point: turn of the cross-section about the curve
//     scale:  [f, ...]         per point: scale of the offset perpendicular to the curve
//     targets: { groups: [groupName], parts: [partId] }   who it bends (empty = nothing; never global)
//     radius: m | null         influence distance from the REST curve (null = unlimited): weight 1 inside,
//                              smoothly 0 by 1.5 x radius
//     fade:   m                inside one output mesh, vertices of NON-target parts within `fade` of a
//                              target part's vertex get a partial weight (no tear at the join); 0 = hard cut
//   }]
//
// The warp f(p). Both curves are centripetal Catmull-Rom splines through their control points, sampled
// at the SAME spline parameters (chosen so the rest samples are evenly spaced by arc length), so control
// point i of `rest` maps to control point i of `points`. Each sample k carries a rotation-minimising frame
// (double reflection, Wang et al. 2008) on both curves; the current curve's first frame is the minimal
// rotation of the rest curve's first frame onto the current first tangent. Sample k gives an affine map
//   G_k(p) = C_k + Fc_k · S_k · Fr_kᵀ · (p − R_k)
// (S_k: the per-point twist about the tangent and scale of the perpendicular offset, interpolated along
// the curve). A point binds to the rest curve by projecting onto every segment of the rest polyline:
// segment k gives a candidate arc-length parameter s*_k = arc_k + (p − R_k)·û_k (unclamped, so beyond
// the ends it extrapolates along the end tangent rigidly) and a distance d_k to the segment. The result
// is the weighted mean over all segments of G(p; s*_k) (G linearly interpolated between the samples
// around s*), with soft-min weights
//   w_k = exp(−β (d_k² − dmin²) / (dmin² + ε²)) − e^(−cut)   (clamped at 0)
// On a straight stretch every segment gives the same s* (the exact projection), so the blend costs no
// accuracy; where the nearest parameter would jump (the concave side of a bent REST curve, points far
// from it) several branches blend smoothly instead of tearing. Every term is continuous in p, so the map
// is continuous. With points == rest, no twist and unit scale the spine is skipped entirely (the identity,
// bit for bit). Normals are recomputed by the caller after warping.

import { computeNormals } from '../core/mesh.js';

// 0 = strict: a spine moves only its targets. Fade is opt-in (it drags fused neighbours near the join).
export const SPINE_FADE = 0;
export const SPINE_LIMITS = Object.freeze({ twist: 7200, scaleMin: 0.01, scaleMax: 100, fadeMax: 10, maxPoints: 64 });
/** Soft-min sharpness and cut-off of the binding blend (see the header). */
export const SPINE_BLEND = Object.freeze({ beta: 3, cut: 7 });

const DEFAULT_GROUP = 'main';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.isFinite(Number(v)) && v !== null && v !== '' && typeof v !== 'boolean' ? Number(v) : NaN);

function vec3List(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const p of list) {
    if (!p || (typeof p !== 'object')) continue;
    const x = num(p[0]), y = num(p[1]), z = num(p[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) out.push([x, y, z]);
  }
  return out;
}

function uniqueStrings(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const v of list) {
    const s = typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' ? v.trim() : '';
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * One spine with every field filled and clamped, or null when it has fewer than 2 usable points.
 * rest / points of different lengths: the longer valid list wins for rest and points follows rest.
 */
export function normalizeSpine(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  let rest = vec3List(s.rest).slice(0, SPINE_LIMITS.maxPoints);
  let points = vec3List(s.points).slice(0, SPINE_LIMITS.maxPoints);
  if (rest.length < 2 && points.length >= 2) rest = points.map((p) => p.slice());
  if (rest.length < 2) return null;
  if (points.length !== rest.length) points = rest.map((p) => p.slice());
  const n = rest.length;
  const twist = [], scale = [];
  for (let i = 0; i < n; i++) {
    const t = Array.isArray(s.twist) ? num(s.twist[i]) : NaN;
    twist.push(Number.isFinite(t) ? Math.max(-SPINE_LIMITS.twist, Math.min(SPINE_LIMITS.twist, t)) : 0);
    const c = Array.isArray(s.scale) ? num(s.scale[i]) : NaN;
    scale.push(Number.isFinite(c) && c > 0 ? Math.max(SPINE_LIMITS.scaleMin, Math.min(SPINE_LIMITS.scaleMax, c)) : 1);
  }
  const tg = s.targets && typeof s.targets === 'object' ? s.targets : {};
  const r = s.radius === null || s.radius === undefined ? null : num(s.radius);
  const f = num(s.fade);
  return {
    ...s,
    id: typeof s.id === 'string' && s.id ? s.id : typeof s.id === 'number' && Number.isFinite(s.id) ? String(s.id) : '',
    name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : '',
    enabled: s.enabled !== false,
    rest, points, twist, scale,
    targets: { groups: uniqueStrings(tg.groups), parts: uniqueStrings(tg.parts) },
    radius: r === null || !(r > 0) ? null : Math.min(1000, r),
    fade: Number.isFinite(f) ? Math.max(0, Math.min(SPINE_LIMITS.fadeMax, f)) : SPINE_FADE,
  };
}

/**
 * thing.spines -> clean list with unique ids ('s1', 's2', ...) and names. With `parts` (the Thing's
 * normalised parts) dead targets are dropped: part ids that no longer exist, groups no part is in.
 */
export function normalizeSpines(list, parts = null) {
  const out = [];
  for (const s of Array.isArray(list) ? list : []) { const n = normalizeSpine(s); if (n) out.push(n); }
  const taken = new Set();
  const used = new Set(out.map((s) => s.id).filter(Boolean));
  let counter = 1;
  for (const s of out) {
    if (!s.id || taken.has(s.id)) {
      while (used.has('s' + counter) || taken.has('s' + counter)) counter++;
      s.id = 's' + counter++;
    }
    taken.add(s.id);
    if (!s.name) s.name = 'spine ' + s.id.replace(/^s/, '');
  }
  if (Array.isArray(parts)) {
    const ids = new Set(parts.map((p) => p && p.id));
    const groups = new Set(parts.map((p) => groupName(p)));
    for (const s of out) {
      s.targets = { groups: s.targets.groups.filter((g) => groups.has(g)), parts: s.targets.parts.filter((id) => ids.has(id)) };
    }
  }
  return out;
}

const groupName = (p) => (p && typeof p.group === 'string' && p.group.trim()) || DEFAULT_GROUP;

/** Is the part one of the spine's targets (by id, or by its group)? */
export function spineTargetsPart(spine, part) {
  if (!spine || !part || !spine.targets) return false;
  return (spine.targets.parts || []).includes(part.id) || (spine.targets.groups || []).includes(groupName(part));
}

/** points exactly equal to rest, no twist, unit scale: the warp is the identity. */
export function spineIsIdentity(s) {
  if (!s || !Array.isArray(s.rest) || !Array.isArray(s.points) || s.rest.length !== s.points.length) return true;
  for (let i = 0; i < s.rest.length; i++) {
    const a = s.rest[i], b = s.points[i];
    if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2]) return false;
  }
  for (const t of s.twist || []) if (t) return false;
  for (const c of s.scale || []) if (c !== 1) return false;
  return true;
}

/** Spines that change something: enabled, not the identity, with at least one existing target part. */
export function effectiveSpines(thing) {
  const parts = (thing && thing.parts) || [];
  return ((thing && thing.spines) || []).filter((s) => s && s.enabled !== false && !spineIsIdentity(s) && parts.some((p) => spineTargetsPart(s, p)));
}

/** Everything about the effective spines that changes geometry ('' when none: keys stay as before spines). */
export function spinesKey(thing) {
  const eff = effectiveSpines(thing);
  if (!eff.length) return '';
  return JSON.stringify(eff.map((s) => ({ rest: s.rest, points: s.points, twist: s.twist, scale: s.scale, targets: s.targets, radius: s.radius ?? null, fade: s.fade ?? SPINE_FADE })));
}

// ---- curve ---------------------------------------------------------------------------------------

// Phantom end points: quadratic extrapolation through the last three points (an arc keeps its true end
// tangent; a straight run stays straight), linear for a two-point spine.
function ctrl(P, i) {
  const n = P.length;
  if (i >= 0 && i < n) return P[i];
  const a = i < 0 ? P[0] : P[n - 1], b = i < 0 ? P[1] : P[n - 2];
  if (n < 3) return [2 * a[0] - b[0], 2 * a[1] - b[1], 2 * a[2] - b[2]];
  const c = i < 0 ? P[2] : P[n - 3];
  return [3 * a[0] - 3 * b[0] + c[0], 3 * a[1] - 3 * b[1] + c[1], 3 * a[2] - 3 * b[2] + c[2]];
}

/**
 * Point on the open centripetal Catmull-Rom curve through P (>= 2 points) at parameter s in [0, n-1]
 * (control point i at s = i). Phantom end points continue the end segments straight.
 */
export function evalSpineCurve(P, s, out = [0, 0, 0]) {
  const n = P.length;
  if (n < 2) { const p = P[0] || [0, 0, 0]; out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; return out; }
  const sc = Math.max(0, Math.min(n - 1, s));
  const i = Math.min(n - 2, Math.floor(sc));
  const t = sc - i;
  const p0 = ctrl(P, i - 1), p1 = P[i], p2 = P[i + 1], p3 = ctrl(P, i + 2);
  const kn = (a, b) => Math.max(1e-4, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])));
  const t0 = 0, t1 = kn(p0, p1), t2 = t1 + kn(p1, p2), t3 = t2 + kn(p2, p3);
  const u = t1 + t * (t2 - t1);
  for (let k = 0; k < 3; k++) {
    const a1 = ((t1 - u) * p0[k] + (u - t0) * p1[k]) / (t1 - t0);
    const a2 = ((t2 - u) * p1[k] + (u - t1) * p2[k]) / (t2 - t1);
    const a3 = ((t3 - u) * p2[k] + (u - t2) * p3[k]) / (t3 - t2);
    const b1 = ((t2 - u) * a1 + (u - t0) * a2) / (t2 - t0);
    const b2 = ((t3 - u) * a2 + (u - t1) * a3) / (t3 - t1);
    out[k] = ((t2 - u) * b1 + (u - t1) * b2) / (t2 - t1);
  }
  return out;
}

/** Uniform Catmull-Rom of per-point scalars at s (flat at the ends: no overshoot past the end values). */
function evalScalar(v, s) {
  const n = v.length;
  if (n === 1) return v[0];
  const sc = Math.max(0, Math.min(n - 1, s));
  const i = Math.min(n - 2, Math.floor(sc));
  const t = sc - i;
  const a = v[Math.max(0, i - 1)], b = v[i], c = v[i + 1], d = v[Math.min(n - 1, i + 2)];
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
}

/** Polyline through the curve for display: about `perSeg` points per control segment. */
export function sampleSpineCurve(P, perSeg = 16) {
  const n = P.length;
  if (n < 2) return P.map((p) => p.slice());
  const out = [];
  const N = (n - 1) * perSeg;
  for (let i = 0; i <= N; i++) out.push(evalSpineCurve(P, (i / N) * (n - 1)));
  return out;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a); return l > 1e-300 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]; };

function tangents(X) {
  const M = X.length;
  const T = [];
  for (let k = 0; k < M; k++) {
    const a = X[Math.max(0, k - 1)], b = X[Math.min(M - 1, k + 1)];
    let t = norm(sub(b, a));
    if (!(len(t) > 0.5)) t = k ? T[k - 1].slice() : [1, 0, 0];
    T.push(t);
  }
  return T;
}

/** Rotation-minimising normals along X (double reflection), starting from r0 (perpendicular to T[0]). */
function rmf(X, T, r0) {
  const R = [r0];
  for (let i = 0; i < X.length - 1; i++) {
    const ri = R[i], ti = T[i];
    const v1 = sub(X[i + 1], X[i]);
    const c1 = dot(v1, v1);
    let rL = ri, tL = ti;
    if (c1 > 1e-24) {
      const f = 2 / c1;
      const a = f * dot(v1, ri), b = f * dot(v1, ti);
      rL = [ri[0] - a * v1[0], ri[1] - a * v1[1], ri[2] - a * v1[2]];
      tL = [ti[0] - b * v1[0], ti[1] - b * v1[1], ti[2] - b * v1[2]];
    }
    const v2 = sub(T[i + 1], tL);
    const c2 = dot(v2, v2);
    let r = rL;
    if (c2 > 1e-24) { const g = (2 / c2) * dot(v2, rL); r = [rL[0] - g * v2[0], rL[1] - g * v2[1], rL[2] - g * v2[2]]; }
    // keep it exactly perpendicular to the tangent and unit (guards drift and cusps)
    const t1 = T[i + 1];
    r = norm(sub(r, [t1[0] * dot(r, t1), t1[1] * dot(r, t1), t1[2] * dot(r, t1)]));
    if (!(len(r) > 0.5)) r = R[i].slice();
    R.push(r);
  }
  return R;
}

/** Rotate v by the minimal rotation taking unit a onto unit b. */
function minRotate(a, b, v, fallbackAxis) {
  const c = dot(a, b);
  if (c > 1 - 1e-12) return v.slice();
  if (c < -1 + 1e-9) {
    // half turn about an axis perpendicular to a (the frame normal): v -> 2(v·k)k - v
    const k = norm(fallbackAxis);
    const d = dot(v, k);
    return [2 * d * k[0] - v[0], 2 * d * k[1] - v[1], 2 * d * k[2] - v[2]];
  }
  const ax = cross(a, b); // |ax| = sin
  const s = len(ax);
  const k = [ax[0] / s, ax[1] / s, ax[2] / s];
  const kv = cross(k, v), kd = dot(k, v);
  return [0, 1, 2].map((i) => v[i] * c + kv[i] * s + k[i] * kd * (1 - c));
}

/**
 * Precompute a spine's warp, or null when it does nothing (identity, disabled, degenerate rest curve).
 * The returned object is opaque; use warpPoint / warpPoints.
 */
export function buildSpineWarp(spine) {
  if (!spine || spine.enabled === false || spineIsIdentity(spine)) return null;
  const rest = spine.rest, cur = spine.points;
  const n = rest.length;
  if (n < 2 || cur.length !== n) return null;
  // fine table of the rest curve: parameter -> arc length
  const F = 32, NF = (n - 1) * F;
  const fs = new Float64Array(NF + 1), fl = new Float64Array(NF + 1);
  let prev = evalSpineCurve(rest, 0), q = [0, 0, 0];
  for (let i = 1; i <= NF; i++) {
    fs[i] = (i / NF) * (n - 1);
    evalSpineCurve(rest, fs[i], q);
    fl[i] = fl[i - 1] + Math.hypot(q[0] - prev[0], q[1] - prev[1], q[2] - prev[2]);
    prev = q.slice();
  }
  const Lfine = fl[NF];
  if (!(Lfine > 1e-6)) return null;
  const M = Math.max(25, Math.min(193, 12 * (n - 1) + 1));
  const sPar = new Float64Array(M);
  let j = 0;
  for (let k = 0; k < M; k++) {
    const target = (k / (M - 1)) * Lfine;
    while (j < NF - 1 && fl[j + 1] < target) j++;
    const seg = fl[j + 1] - fl[j];
    const f = seg > 0 ? Math.max(0, Math.min(1, (target - fl[j]) / seg)) : 0;
    sPar[k] = fs[j] + f * (fs[j + 1] - fs[j]);
  }
  sPar[0] = 0; sPar[M - 1] = n - 1;
  const RX = [], CX = [];
  for (let k = 0; k < M; k++) { RX.push(evalSpineCurve(rest, sPar[k])); CX.push(evalSpineCurve(cur, sPar[k])); }
  // frames
  const Tr = tangents(RX), Tc = tangents(CX);
  const up = Math.abs(Tr[0][1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const n0 = norm(sub(up, Tr[0].map((v) => v * dot(up, Tr[0]))));
  const Nr = rmf(RX, Tr, n0);
  let nc0 = minRotate(Tr[0], Tc[0], n0, n0);
  nc0 = norm(sub(nc0, Tc[0].map((v) => v * dot(nc0, Tc[0]))));
  if (!(len(nc0) > 0.5)) nc0 = n0;
  const Nc = rmf(CX, Tc, nc0);
  // per-sample affine maps A (3x3 row-major) and b
  const A = new Float64Array(12 * M);
  const Rf = new Float64Array(3 * M);
  for (let k = 0; k < M; k++) {
    const tr = Tr[k], nr = Nr[k], br = cross(tr, nr);
    const tc = Tc[k], nc = Nc[k], bc = cross(tc, nc);
    const th = (evalScalar(spine.twist, sPar[k]) * Math.PI) / 180;
    const sg = Math.max(SPINE_LIMITS.scaleMin, evalScalar(spine.scale, sPar[k]));
    const ct = Math.cos(th), st = Math.sin(th);
    const u = [0, 1, 2].map((i) => sg * (ct * nc[i] + st * bc[i]));
    const v = [0, 1, 2].map((i) => sg * (-st * nc[i] + ct * bc[i]));
    const o = 12 * k;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) A[o + r * 3 + c] = tc[r] * tr[c] + u[r] * nr[c] + v[r] * br[c];
    const R = RX[k], C = CX[k];
    for (let r = 0; r < 3; r++) A[o + 9 + r] = C[r] - (A[o + r * 3] * R[0] + A[o + r * 3 + 1] * R[1] + A[o + r * 3 + 2] * R[2]);
    Rf[3 * k] = R[0]; Rf[3 * k + 1] = R[1]; Rf[3 * k + 2] = R[2];
  }
  // rest polyline segments: unit direction, length, cumulative arc length at each sample
  const S = M - 1;
  const U = new Float64Array(3 * S), SL = new Float64Array(S), arc = new Float64Array(M);
  let minSeg = Infinity;
  for (let k = 0; k < S; k++) {
    const dx = Rf[3 * k + 3] - Rf[3 * k], dy = Rf[3 * k + 4] - Rf[3 * k + 1], dz = Rf[3 * k + 5] - Rf[3 * k + 2];
    const l = Math.hypot(dx, dy, dz);
    SL[k] = l;
    arc[k + 1] = arc[k] + l;
    if (l > 0) { U[3 * k] = dx / l; U[3 * k + 1] = dy / l; U[3 * k + 2] = dz / l; minSeg = Math.min(minSeg, l); }
  }
  const L = arc[M - 1];
  const eps = L / S;
  // bounding box of the rest samples (cheap radius rejection)
  let bx0 = Infinity, by0 = Infinity, bz0 = Infinity, bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
  for (let k = 0; k < M; k++) {
    const x = Rf[3 * k], y = Rf[3 * k + 1], z = Rf[3 * k + 2];
    if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; if (z < bz0) bz0 = z; if (z > bz1) bz1 = z;
  }
  return {
    id: spine.id, M, A, R: Rf, U, SL, arc, L, eps2: eps * eps,
    radius: spine.radius > 0 ? spine.radius : null,
    box: [bx0, by0, bz0, bx1, by1, bz1],
    d2: new Float64Array(S), ap: new Float64Array(S), bin: new Float64Array(M), touched: new Int32Array(M), // scratch
    expCut: Math.exp(-SPINE_BLEND.cut),
  };
}

/**
 * Warp one point. Writes the result to out and returns the influence weight used (radius falloff;
 * 0 = unchanged, out = p). out = p + weight * (f(p) − p).
 */
export function warpPoint(W, x, y, z, out) {
  out[0] = x; out[1] = y; out[2] = z;
  const { M, R, U, SL, arc, d2, ap } = W;
  const S = M - 1;
  const rad = W.radius;
  if (rad !== null) {
    const b = W.box, r1 = rad * 1.5;
    if (x < b[0] - r1 || x > b[3] + r1 || y < b[1] - r1 || y > b[4] + r1 || z < b[2] - r1 || z > b[5] + r1) return 0;
  }
  let dmin2 = Infinity;
  for (let k = 0; k < S; k++) {
    const o = 3 * k;
    const px = x - R[o], py = y - R[o + 1], pz = z - R[o + 2];
    const a = px * U[o] + py * U[o + 1] + pz * U[o + 2];
    const l = SL[k];
    const c = a < 0 ? 0 : a > l ? l : a;
    const qx = px - c * U[o], qy = py - c * U[o + 1], qz = pz - c * U[o + 2];
    const dd = qx * qx + qy * qy + qz * qz;
    d2[k] = dd; ap[k] = a;
    if (dd < dmin2) dmin2 = dd;
  }
  let wr = 1;
  if (rad !== null) {
    const r = Math.sqrt(dmin2), r1 = rad * 1.5;
    if (r >= r1) return 0;
    if (r > rad) { const t = (r - rad) / (r1 - rad); wr = 1 - t * t * (3 - 2 * t); }
  }
  const A = W.A, bin = W.bin, touched = W.touched;
  const beta = SPINE_BLEND.beta / (dmin2 + W.eps2), cut = SPINE_BLEND.cut, ec = W.expCut, L = W.L;
  let nt = 0, ws = 0;
  // weights binned per sample (candidates on one branch share their samples), then one weighted sum
  for (let k = 0; k < S; k++) {
    const e = (d2[k] - dmin2) * beta;
    if (e >= cut) continue;
    const w = Math.exp(-e) - ec;
    if (!(w > 0)) continue;
    // candidate parameter: projection on this segment, continued along it past its ends
    let s = arc[k] + ap[k];
    let j, lam;
    if (s <= 0) { j = 0; lam = 0; }
    else if (s >= L) { j = S - 1; lam = 1; }
    else {
      j = Math.min(S - 1, Math.floor((s / L) * S)); // samples are (nearly) evenly spaced by arc length
      while (j > 0 && arc[j] > s) j--;
      while (j < S - 1 && arc[j + 1] < s) j++;
      const sl = SL[j];
      lam = sl > 0 ? (s - arc[j]) / sl : 0;
      if (lam < 0) lam = 0; else if (lam > 1) lam = 1;
    }
    const w0 = w * (1 - lam), w1 = w * lam;
    if (w0 > 0) { if (bin[j] === 0) touched[nt++] = j; bin[j] += w0; }
    if (w1 > 0) { if (bin[j + 1] === 0) touched[nt++] = j + 1; bin[j + 1] += w1; }
    ws += w;
  }
  let a00 = 0, a01 = 0, a02 = 0, a10 = 0, a11 = 0, a12 = 0, a20 = 0, a21 = 0, a22 = 0, b0 = 0, b1 = 0, b2 = 0;
  for (let q = 0; q < nt; q++) {
    const j = touched[q], wj = bin[j];
    bin[j] = 0;
    const o = 12 * j;
    a00 += wj * A[o]; a01 += wj * A[o + 1]; a02 += wj * A[o + 2];
    a10 += wj * A[o + 3]; a11 += wj * A[o + 4]; a12 += wj * A[o + 5];
    a20 += wj * A[o + 6]; a21 += wj * A[o + 7]; a22 += wj * A[o + 8];
    b0 += wj * A[o + 9]; b1 += wj * A[o + 10]; b2 += wj * A[o + 11];
  }
  if (!(ws > 0)) return 0;
  const fx = (a00 * x + a01 * y + a02 * z + b0) / ws;
  const fy = (a10 * x + a11 * y + a12 * z + b1) / ws;
  const fz = (a20 * x + a21 * y + a22 * z + b2) / ws;
  out[0] = x + wr * (fx - x); out[1] = y + wr * (fy - y); out[2] = z + wr * (fz - z);
  return wr;
}

// ---- fade: distance to the nearest target vertex (hash grid) -------------------------------------

function fadeWeights(pos, isTarget, fade, out) {
  const V = isTarget.length;
  const cell = fade;
  const grid = new Map();
  const key = (ix, iy, iz) => (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791);
  let nT = 0;
  for (let v = 0; v < V; v++) {
    if (!isTarget[v]) continue;
    nT++;
    const k = key(Math.floor(pos[3 * v] / cell), Math.floor(pos[3 * v + 1] / cell), Math.floor(pos[3 * v + 2] / cell));
    let b = grid.get(k);
    if (!b) grid.set(k, (b = []));
    b.push(v);
  }
  if (!nT) return out;
  const f2 = fade * fade;
  for (let v = 0; v < V; v++) {
    if (isTarget[v]) continue;
    const x = pos[3 * v], y = pos[3 * v + 1], z = pos[3 * v + 2];
    const ix = Math.floor(x / cell), iy = Math.floor(y / cell), iz = Math.floor(z / cell);
    let best = f2;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const b = grid.get(key(ix + dx, iy + dy, iz + dz));
      if (!b) continue;
      for (const u of b) {
        const ex = pos[3 * u] - x, ey = pos[3 * u + 1] - y, ez = pos[3 * u + 2] - z;
        const dd = ex * ex + ey * ey + ez * ez;
        if (dd < best) best = dd;
      }
    }
    if (best < f2) { const t = Math.sqrt(best) / fade; out[v] = 1 - t * t * (3 - 2 * t); }
  }
  return out;
}

/**
 * Warp a set of points that belong to ONE output mesh (fuse set) by every effective spine of the
 * Thing, in list order. pos: Float32Array xyz, modified in place. partIdx(v): index into thing.parts
 * of the part vertex v belongs to (array-like). fadeSource (optional Uint8Array): which points may act
 * as fade targets (default all). Returns true when any point moved.
 */
export function warpPoints(thing, pos, partIdx, { fadeSource = null, spines = null } = {}) {
  const parts = (thing && thing.parts) || [];
  const list = spines || effectiveSpines(thing);
  if (!list.length) return false;
  const V = pos.length / 3;
  let moved = false;
  const out = [0, 0, 0];
  for (const s of list) {
    const W = buildSpineWarp(s);
    if (!W) continue;
    const tgt = new Uint8Array(parts.length);
    let any = false;
    parts.forEach((p, i) => { if (spineTargetsPart(s, p)) { tgt[i] = 1; any = true; } });
    if (!any) continue;
    const isT = new Uint8Array(V);
    let nT = 0;
    for (let v = 0; v < V; v++) { const pi = partIdx[v]; if (pi >= 0 && pi < tgt.length && tgt[pi]) { isT[v] = 1; nT++; } }
    if (!nT) continue;
    const w = new Float32Array(V);
    for (let v = 0; v < V; v++) if (isT[v]) w[v] = 1;
    const fade = s.fade ?? SPINE_FADE;
    if (fade > 0 && nT < V) {
      const src = fadeSource ? isT.map((t, v) => (t && fadeSource[v] ? 1 : 0)) : isT;
      const fw = fadeWeights(pos, src, fade, new Float32Array(V));
      for (let v = 0; v < V; v++) if (!isT[v] && fw[v] > 0) w[v] = fw[v];
    }
    for (let v = 0; v < V; v++) {
      const wv = w[v];
      if (!(wv > 0)) continue;
      const x = pos[3 * v], y = pos[3 * v + 1], z = pos[3 * v + 2];
      if (!warpPoint(W, x, y, z, out)) continue;
      pos[3 * v] = x + wv * (out[0] - x);
      pos[3 * v + 1] = y + wv * (out[1] - y);
      pos[3 * v + 2] = z + wv * (out[2] - z);
      moved = true;
    }
  }
  return moved;
}

/**
 * Pipeline step: warp built meshes (one per fuse set, mesh.partIds = index into thing.parts) by the
 * Thing's spines and recompute normals of the meshes that moved. Returns how many meshes changed.
 */
export function applySpinesToMeshes(meshes, thing) {
  const list = effectiveSpines(thing);
  if (!list.length) return 0;
  let n = 0;
  for (const m of meshes) {
    if (!m || !m.positions || !m.partIds) continue;
    if (warpPoints(thing, m.positions, m.partIds, { spines: list })) { computeNormals(m); n++; }
  }
  return n;
}

// ---- editing helpers (pure; used by the editor) --------------------------------------------------

/**
 * A drawn polyline (world points) -> `count` control points evenly spaced along it by arc length
 * (ends kept). Returns [] for a stroke without length.
 */
export function resampleStroke(pts, count = 6) {
  const P = vec3List(pts);
  if (P.length < 2) return [];
  const cum = [0];
  for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + len(sub(P[i], P[i - 1])));
  const L = cum[cum.length - 1];
  if (!(L > 1e-9)) return [];
  const n = Math.max(2, Math.min(SPINE_LIMITS.maxPoints, Math.round(count)));
  const out = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const t = (k / (n - 1)) * L;
    while (j < P.length - 2 && cum[j + 1] < t) j++;
    const seg = cum[j + 1] - cum[j];
    const f = seg > 0 ? Math.max(0, Math.min(1, (t - cum[j]) / seg)) : 0;
    out.push([0, 1, 2].map((c) => P[j][c] + f * (P[j + 1][c] - P[j][c])));
  }
  return out;
}

/**
 * New control point after index i (between i and i + 1, at the middle of that curve segment): inserted on
 * the rest curve and on the current curve at the same parameter, twist / scale interpolated. Returns a new
 * spine object (input untouched). i = -1 or out of range: the longest segment of the rest curve.
 */
export function insertSpinePoint(spine, i = -1) {
  const n = spine.rest.length;
  if (n >= SPINE_LIMITS.maxPoints) return spine;
  let k = Math.floor(i);
  if (!(k >= 0 && k < n - 1)) {
    let best = -1;
    for (let q = 0; q < n - 1; q++) { const l = len(sub(spine.rest[q + 1], spine.rest[q])); if (l > best) { best = l; k = q; } }
  }
  const s = k + 0.5;
  const ins = (arr, v) => [...arr.slice(0, k + 1), v, ...arr.slice(k + 1)];
  return {
    ...spine,
    rest: ins(spine.rest.map((p) => p.slice()), evalSpineCurve(spine.rest, s)),
    points: ins(spine.points.map((p) => p.slice()), evalSpineCurve(spine.points, s)),
    twist: ins(spine.twist.slice(), (spine.twist[k] + spine.twist[k + 1]) / 2),
    scale: ins(spine.scale.slice(), (spine.scale[k] + spine.scale[k + 1]) / 2),
  };
}

/** Remove control points (indices); never below 2 points. Returns a new spine. */
export function removeSpinePoints(spine, indices) {
  const drop = new Set(indices.filter((i) => i >= 0 && i < spine.rest.length));
  if (spine.rest.length - drop.size < 2) return spine;
  const keep = (_, i) => !drop.has(i);
  return { ...spine, rest: spine.rest.filter(keep), points: spine.points.filter(keep), twist: spine.twist.filter(keep), scale: spine.scale.filter(keep) };
}
