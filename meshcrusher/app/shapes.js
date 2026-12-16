// 2D helpers for the sketch pad: stroke simplification, outline editing primitives,
// symmetry, built-in shape presets (used when src/library/outlines.js is unavailable) and a
// Catmull-Rom fallback for drawing the smooth curve when src/teddy is unavailable.

import { mirrorDeform } from './deformEdit.js';

export function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }

export function distToSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const q = [a[0] + dx * t, a[1] + dy * t];
  return { d: dist(p, q), t, q };
}

/** Ramer–Douglas–Peucker on an open polyline (iterative, no recursion limits). */
export function rdp(points, eps) {
  const n = points.length;
  if (n < 3) return points.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  let guard = 0;
  while (stack.length && guard++ < 100000) {
    const [s, e] = stack.pop();
    let best = -1, bi = -1;
    for (let i = s + 1; i < e; i++) {
      const d = distToSegment(points[i], points[s], points[e]).d;
      if (d > best) { best = d; bi = i; }
    }
    if (best > eps && bi > 0) { keep[bi] = 1; stack.push([s, bi], [bi, e]); }
  }
  return points.filter((_, i) => keep[i]);
}

/** Freehand closed stroke -> control points. */
export function simplifyClosedStroke(raw, eps) {
  const pts = [];
  for (const p of raw) if (!pts.length || dist(pts[pts.length - 1], p) > eps * 0.25) pts.push(p);
  if (pts.length < 3) return pts;
  // split at the point farthest from the start so RDP keeps both "halves" of the loop
  let far = 0, fd = -1;
  for (let i = 0; i < pts.length; i++) { const d = dist(pts[0], pts[i]); if (d > fd) { fd = d; far = i; } }
  const a = rdp(pts.slice(0, far + 1), eps);
  const b = rdp(pts.slice(far).concat([pts[0]]), eps);
  let out = a.concat(b.slice(1, -1));
  // drop near-duplicates (including last vs first)
  out = out.filter((p, i) => dist(p, out[(i + 1) % out.length]) > eps * 0.5 || out.length <= 3);
  return out;
}

/**
 * Ramer–Douglas–Peucker on a CLOSED loop that always keeps the points in `keep` (indices, e.g.
 * sharp corners). -> { points, sharp } with sharp remapped. eps in the points' units.
 */
export function simplifyClosedKeep(points, eps, keep = []) {
  const n = points.length;
  if (n <= 3) return { points: points.map((p) => p.slice()), sharp: keep.filter((i) => i < n) };
  const forced = new Set(keep.filter((i) => i >= 0 && i < n));
  // anchors: forced points, else the first point + the point farthest from it
  let anchors = [...forced].sort((a, b) => a - b);
  if (anchors.length < 2) {
    const a0 = anchors.length ? anchors[0] : 0;
    let far = a0, fd = -1;
    for (let i = 0; i < n; i++) { const d = dist(points[a0], points[i]); if (d > fd) { fd = d; far = i; } }
    anchors = [...new Set([a0, far])].sort((a, b) => a - b);
  }
  const keepMask = new Uint8Array(n);
  for (const a of anchors) keepMask[a] = 1;
  for (let k = 0; k < anchors.length; k++) {
    const s = anchors[k], e = anchors[(k + 1) % anchors.length];
    const run = [];
    for (let i = s; ; i = (i + 1) % n) { run.push(i); if (i === e && run.length > 1) break; if (run.length > n + 1) break; }
    const sub = rdp(run.map((i) => points[i]), eps);
    // map kept run points back to indices (rdp keeps order and identity)
    let j = 0;
    for (const q of sub) { while (j < run.length && points[run[j]] !== q) j++; if (j < run.length) keepMask[run[j]] = 1; }
  }
  const idx = [];
  for (let i = 0; i < n; i++) if (keepMask[i]) idx.push(i);
  if (idx.length < 3) {
    // too aggressive: keep the 3 most spread points
    const extra = [0, Math.floor(n / 3), Math.floor((2 * n) / 3)];
    for (const e of extra) if (!idx.includes(e)) idx.push(e);
    idx.sort((a, b) => a - b);
  }
  const map = new Map(idx.map((i, k) => [i, k]));
  return { points: idx.map((i) => points[i].slice()), sharp: [...forced].filter((i) => map.has(i)).map((i) => map.get(i)).sort((a, b) => a - b) };
}

/** Insert a midpoint on every edge of a closed outline (sharp indices remapped). */
export function subdivideOutline(outline) {
  const P = outline.points || [];
  const n = P.length;
  if (n < 2) return { ...outline, points: P.map((p) => p.slice()) };
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = P[i], b = P[(i + 1) % n];
    out.push([a[0], a[1]], [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  }
  return { ...outline, points: out, sharp: (outline.sharp || []).map((s) => s * 2) };
}

/**
 * Laplacian relax of the control points (Taubin λ/μ so the shape does not shrink), sharp points
 * stay put. amount 0..1 = λ.
 */
export function relaxOutline(outline, amount = 0.5, iterations = 1) {
  let P = (outline.points || []).map((p) => p.slice());
  const n = P.length;
  if (n < 4) return { ...outline, points: P };
  const sharp = new Set(outline.sharp || []);
  const step = (pts, f) => pts.map((p, i) => {
    if (sharp.has(i)) return p;
    const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
    return [p[0] + f * ((a[0] + b[0]) / 2 - p[0]), p[1] + f * ((a[1] + b[1]) / 2 - p[1])];
  });
  for (let k = 0; k < Math.max(1, Math.min(20, iterations)); k++) {
    P = step(P, amount);
    P = step(P, -amount * 1.06);
  }
  return { ...outline, points: P };
}

export function polygonArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export function bounds(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
  }
  if (!Number.isFinite(minX)) return { minX: -0.5, minY: -0.5, maxX: 0.5, maxY: 0.5 };
  return { minX, minY, maxX, maxY };
}

// ---- outline editing (operate on {points, sharp:[idx]} copies) -------------------------------

export function insertPoint(outline, index, p) {
  const points = outline.points.slice();
  points.splice(index, 0, [p[0], p[1]]);
  const sharp = (outline.sharp || []).map((s) => (s >= index ? s + 1 : s));
  return { ...outline, points, sharp };
}

export function removePoint(outline, index) {
  if (outline.points.length <= 3) return outline;
  const points = outline.points.slice();
  points.splice(index, 1);
  const sharp = (outline.sharp || []).filter((s) => s !== index).map((s) => (s > index ? s - 1 : s));
  return { ...outline, points, sharp };
}

export function toggleSharp(outline, index) {
  const set = new Set(outline.sharp || []);
  if (set.has(index)) set.delete(index); else set.add(index);
  return { ...outline, sharp: [...set].sort((a, b) => a - b) };
}

/** Nearest edge (i -> i+1) of a closed polygon to p. */
export function nearestEdge(points, p) {
  let best = { i: -1, d: Infinity, q: null };
  for (let i = 0; i < points.length; i++) {
    const r = distToSegment(p, points[i], points[(i + 1) % points.length]);
    if (r.d < best.d) best = { i, d: r.d, q: r.q, t: r.t };
  }
  return best;
}

/** Index of the point mirrored across local Y (x -> -x), or -1. */
export function mirrorPartner(points, i, tol) {
  const m = [-points[i][0], points[i][1]];
  let best = -1, bd = tol;
  for (let j = 0; j < points.length; j++) {
    if (j === i) continue;
    const d = dist(points[j], m);
    if (d < bd) { bd = d; best = j; }
  }
  return best;
}

/** Make a closed outline symmetric about local Y by keeping its +X side. */
export function symmetrize(points, tol = 1e-4) {
  const n = points.length;
  if (n < 3) return points.slice();
  const pos = points.map((p) => p[0] >= -tol);
  if (pos.every(Boolean) || !pos.some(Boolean)) {
    // entirely on one side: mirror the whole thing next to itself
    const sign = pos.every(Boolean) ? 1 : -1;
    const half = points.map((p) => [Math.abs(p[0]) * sign > 0 ? Math.abs(p[0]) : 0, p[1]]);
    return symmetrizeRun(half.sort((a, b) => b[1] - a[1]), tol);
  }
  // longest cyclic run of x >= 0 points
  let bestStart = 0, bestLen = 0;
  for (let s = 0; s < n; s++) {
    if (!pos[s] || pos[(s - 1 + n) % n]) continue;
    let len = 0;
    while (len < n && pos[(s + len) % n]) len++;
    if (len > bestLen) { bestLen = len; bestStart = s; }
  }
  const run = [];
  for (let k = 0; k < bestLen; k++) run.push(points[(bestStart + k) % n].slice());
  return symmetrizeRun(run, tol);
}

function symmetrizeRun(run, tol) {
  if (!run.length) return run;
  // make sure the run starts and ends on the axis
  if (Math.abs(run[0][0]) > tol) run.unshift([0, run[0][1]]);
  else run[0][0] = 0;
  if (Math.abs(run[run.length - 1][0]) > tol) run.push([0, run[run.length - 1][1]]);
  else run[run.length - 1][0] = 0;
  const mirrored = [];
  for (let k = run.length - 2; k >= 1; k--) mirrored.push([-run[k][0], run[k][1]]);
  const out = run.concat(mirrored);
  return out.length >= 3 ? out : [[0, 0.1], [0.1, -0.1], [-0.1, -0.1]];
}

// ---- presets -------------------------------------------------------------------------------

export function presetRect(w = 0.5, h = 0.3) {
  const x = w / 2, y = h / 2;
  return { points: [[-x, -y], [x, -y], [x, y], [-x, y]], smooth: false, sharp: [] };
}

export function presetRoundedRect(w = 0.5, h = 0.3, r = 0.25) {
  const x = w / 2, y = h / 2, rr = Math.min(x, y) * r * 2;
  const k = rr * 0.45;
  return {
    points: [
      [-x + rr, -y], [x - rr, -y], [x - k, -y + k], [x, -y + rr], [x, y - rr], [x - k, y - k],
      [x - rr, y], [-x + rr, y], [-x + k, y - k], [-x, y - rr], [-x, -y + rr], [-x + k, -y + k],
    ],
    smooth: true,
    sharp: [0, 1, 3, 4, 6, 7, 9, 10],
  };
}

export function presetEllipse(w = 0.4, h = 0.3, n = 12) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push([Math.cos(a) * w / 2, Math.sin(a) * h / 2]);
  }
  return { points: pts, smooth: true, sharp: [] };
}

export function presetBlob(size = 0.4, seed = 1, n = 9) {
  let s = (seed >>> 0) || 1;
  const rnd = () => { s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0; return (s >>> 8) / 16777216; };
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.3;
    const r = (size / 2) * (0.7 + rnd() * 0.5);
    pts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return { points: pts, smooth: true, sharp: [] };
}

// ---- Catmull-Rom (display fallback only) ----------------------------------------------------

export function catmullRomClosed(outline, segs = 8) {
  const P = outline.points || [];
  const n = P.length;
  if (n < 3 || outline.smooth === false) return P.slice();
  const sharp = new Set(outline.sharp || []);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p0 = P[(i - 1 + n) % n], p1 = P[i], p2 = P[(i + 1) % n], p3 = P[(i + 2) % n];
    // a sharp endpoint makes its tangent point along the segment (hard corner)
    const t1 = sharp.has(i) ? [(p2[0] - p1[0]) * 0.5, (p2[1] - p1[1]) * 0.5] : [(p2[0] - p0[0]) * 0.5, (p2[1] - p0[1]) * 0.5];
    const t2 = sharp.has((i + 1) % n) ? [(p2[0] - p1[0]) * 0.5, (p2[1] - p1[1]) * 0.5] : [(p3[0] - p1[0]) * 0.5, (p3[1] - p1[1]) * 0.5];
    for (let s = 0; s < segs; s++) {
      const t = s / segs, t2_ = t * t, t3 = t2_ * t;
      const h1 = 2 * t3 - 3 * t2_ + 1, h2 = -2 * t3 + 3 * t2_, h3 = t3 - 2 * t2_ + t, h4 = t3 - t2_;
      out.push([h1 * p1[0] + h2 * p2[0] + h3 * t1[0] + h4 * t2[0], h1 * p1[1] + h2 * p2[1] + h3 * t1[1] + h4 * t2[1]]);
    }
  }
  return out;
}

// ---- part mirroring --------------------------------------------------------------------------

/**
 * Mirrored copy across the world YZ plane (x -> -x) without negative scale:
 * mirror the outline in local X, negate position.x and the Y/Z Euler angles.
 * (Sx · Rx(a)Ry(b)Rz(c) · Sx = Rx(a)Ry(-b)Rz(-c) for Euler XYZ.)
 * A bend / twist / flare deformer is mirrored with the outline (mirrorDeform: pivot.x and the
 * axis reflected, twist reversed), so the copy is the true mirror image of the bent shape.
 */
export function mirrorPartData(src) {
  const copy = JSON.parse(JSON.stringify(src));
  copy.outline.points = src.outline.points.map(([x, y]) => [-x, y]);
  if (src.deform && typeof src.deform === 'object') copy.deform = mirrorDeform(src.deform);
  const [px, py, pz] = src.transform.position;
  const [rx, ry, rz] = src.transform.rotation;
  copy.transform.position = [-px, py, pz];
  copy.transform.rotation = [rx, ry === 0 ? 0 : -ry, rz === 0 ? 0 : -rz];
  return copy;
}

// ---- 4x4 helpers (column-major, matching src/core/transform.js) ----------------------------

export function invertAffine(m) {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  let det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) det = 1e-12;
  const inv = [
    A / det, -(b * i - c * h) / det, (b * f - c * e) / det, 0,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det, 0,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det, 0,
    0, 0, 0, 1,
  ];
  const tx = m[12], ty = m[13], tz = m[14];
  inv[12] = -(inv[0] * tx + inv[4] * ty + inv[8] * tz);
  inv[13] = -(inv[1] * tx + inv[5] * ty + inv[9] * tz);
  inv[14] = -(inv[2] * tx + inv[6] * ty + inv[10] * tz);
  return inv;
}
