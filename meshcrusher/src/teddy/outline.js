// Outline resolution: Catmull-Rom smoothing, jittered resampling, cleanup and repair.
import { RNG } from '../core/rng.js';
import { orient2, polygonArea, bounds2 } from './geom.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function sanitize(points) {
  const out = [];
  if (!Array.isArray(points)) return out;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    const x = Array.isArray(p) || ArrayBuffer.isView(p) ? p[0] : p.x;
    const y = Array.isArray(p) || ArrayBuffer.isView(p) ? p[1] : p.y;
    if (isNum(x) && isNum(y)) out.push({ x, y, i });
  }
  return out;
}

function scaleOf(pts) {
  const b = bounds2(pts);
  return Math.max(b.maxX - b.minX, b.maxY - b.minY, 1e-9);
}

/** A small regular polygon / thin diamond when the input has < 3 usable points. */
function fallbackShape(pts, edgeLen) {
  if (pts.length === 2) {
    const [a, b] = pts;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L = Math.hypot(dx, dy);
    if (L > 1e-9) {
      const hw = Math.max(L * 0.08, edgeLen * 0.25);
      const nx = (-dy / L) * hw, ny = (dx / L) * hw;
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      return [a.slice(), [mx + nx, my + ny], b.slice(), [mx - nx, my - ny]].reverse();
    }
  }
  let cx = 0, cy = 0;
  if (pts.length) { for (const p of pts) { cx += p[0]; cy += p[1]; } cx /= pts.length; cy /= pts.length; }
  const r = Math.max(edgeLen, 1e-3);
  const out = [];
  for (let k = 0; k < 6; k++) { const a = (k / 6) * Math.PI * 2; out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return out;
}

/** Remove (near-)duplicate neighbours, collinear points and zero-width spikes. */
export function cleanLoop(pts) {
  if (pts.length < 3) return pts;
  const s = scaleOf(pts);
  const eps = s * 1e-7, eps2 = eps * eps;
  let cur = pts.slice();
  for (let iter = 0; iter < 50; iter++) {
    let changed = false;
    // duplicates
    const out = [];
    for (const p of cur) {
      const q = out[out.length - 1];
      if (q && (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 <= eps2) { changed = true; continue; }
      out.push(p);
    }
    while (out.length > 1) {
      const p = out[out.length - 1], q = out[0];
      if ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 <= eps2) { out.pop(); changed = true; } else break;
    }
    cur = out;
    if (cur.length < 3) return cur;
    // collinear / spikes
    const keep = [];
    const n = cur.length;
    for (let i = 0; i < n; i++) {
      const a = keep.length ? keep[keep.length - 1] : cur[(i - 1 + n) % n];
      const b = cur[i], c = cur[(i + 1) % n];
      const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
      const cr = ux * vy - uy * vx;
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      // drop only zero-width spikes (the path doubles back on itself); straight runs are kept
      if (Math.abs(cr) <= 1e-9 * lu * lv && ux * vx + uy * vy < 0 && n - (i - keep.length) > 3) { changed = true; continue; }
      keep.push(b);
    }
    if (keep.length >= 3) cur = keep;
    if (!changed) break;
  }
  return cur;
}

function segIntersect(a, b, c, d) {
  const o1 = orient2(a[0], a[1], b[0], b[1], c[0], c[1]);
  const o2 = orient2(a[0], a[1], b[0], b[1], d[0], d[1]);
  const o3 = orient2(c[0], c[1], d[0], d[1], a[0], a[1]);
  const o4 = orient2(c[0], c[1], d[0], d[1], b[0], b[1]);
  if (((o1 > 0 && o2 > 0) || (o1 < 0 && o2 < 0)) || ((o3 > 0 && o4 > 0) || (o3 < 0 && o4 < 0))) return null;
  if (o1 === 0 && o2 === 0 && o3 === 0 && o4 === 0) {
    // collinear: overlap?
    const ax = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? 0 : 1;
    const lo1 = Math.min(a[ax], b[ax]), hi1 = Math.max(a[ax], b[ax]);
    for (const p of [c, d]) if (p[ax] >= lo1 && p[ax] <= hi1) return [p[0], p[1]];
    for (const p of [a, b]) if (p[ax] >= Math.min(c[ax], d[ax]) && p[ax] <= Math.max(c[ax], d[ax])) return [p[0], p[1]];
    return null;
  }
  const den = o1 - o2;
  if (den === 0) return [c[0], c[1]];
  const t = o1 / den;
  return [c[0] + (d[0] - c[0]) * t, c[1] + (d[1] - c[1]) * t];
}

/** first self-intersection (i<j, non-adjacent segments) using a coarse grid */
function findIntersection(pts) {
  const n = pts.length;
  if (n < 4) return null;
  const b = bounds2(pts);
  const res = Math.max(1, Math.min(256, Math.ceil(Math.sqrt(n))));
  const w = Math.max(b.maxX - b.minX, 1e-12) / res, h = Math.max(b.maxY - b.minY, 1e-12) / res;
  const cells = new Map();
  const cellRange = (i) => {
    const p = pts[i], q = pts[(i + 1) % n];
    const x0 = Math.min(res - 1, Math.floor((Math.min(p[0], q[0]) - b.minX) / w));
    const x1 = Math.min(res - 1, Math.floor((Math.max(p[0], q[0]) - b.minX) / w));
    const y0 = Math.min(res - 1, Math.floor((Math.min(p[1], q[1]) - b.minY) / h));
    const y1 = Math.min(res - 1, Math.floor((Math.max(p[1], q[1]) - b.minY) / h));
    return [x0, x1, y0, y1];
  };
  for (let i = 0; i < n; i++) {
    const [x0, x1, y0, y1] = cellRange(i);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const k = y * res + x;
      let arr = cells.get(k);
      if (!arr) cells.set(k, (arr = []));
      arr.push(i);
    }
  }
  const tested = new Set();
  for (let i = 0; i < n; i++) {
    const [x0, x1, y0, y1] = cellRange(i);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const arr = cells.get(y * res + x);
      for (const j of arr) {
        if (j <= i) continue;
        if (j === i + 1 || (i === 0 && j === n - 1)) continue;
        const key = i * n + j;
        if (tested.has(key)) continue;
        tested.add(key);
        const X = segIntersect(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n]);
        if (X) return { i, j, X };
      }
    }
  }
  return null;
}

export function convexHull(pts) {
  const p = pts.map((q) => [q[0], q[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

/** Best-effort repair: split at self-intersections, keep the larger loop each time. */
export function makeSimple(pts) {
  let cur = cleanLoop(pts);
  for (let iter = 0; iter < 200 && cur.length >= 4; iter++) {
    const hit = findIntersection(cur);
    if (!hit) return cur;
    const { i, j, X } = hit;
    const A = [X.slice()];
    for (let k = i + 1; k <= j; k++) A.push(cur[k]);
    const B = [X.slice()];
    for (let k = j + 1; k < cur.length; k++) B.push(cur[k]);
    for (let k = 0; k <= i; k++) B.push(cur[k]);
    const ca = cleanLoop(A), cb = cleanLoop(B);
    const aa = ca.length >= 3 ? Math.abs(polygonArea(ca)) : -1;
    const ab = cb.length >= 3 ? Math.abs(polygonArea(cb)) : -1;
    cur = aa >= ab ? ca : cb;
  }
  if (cur.length >= 4 && findIntersection(cur)) return convexHull(cur);
  return cur;
}

// Smooth curve point between p1 and p2 at u in [0,1]: a cubic Hermite whose end tangents point
// along the neighbouring chords (p2-p0 and p3-p1) but are scaled to THIS segment's length.
// Unlike plain or centripetal Catmull-Rom this cannot overshoot when a long edge sits next to a
// short one: a rounded rectangle drawn with a few points keeps its long sides straight instead
// of bowing outward (which used to swallow thin walls and shelves).
function crPoint(p0, p1, p2, p3, u, tension = 1) {
  const seg = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  const len = seg * tension; // tension 0 = straight segments, 1 = fully rounded
  const dir = (a, b) => {
    const x = b[0] - a[0], y = b[1] - a[1], l = Math.hypot(x, y);
    return l > 1e-12 ? [x / l, y / l] : [(p2[0] - p1[0]) / (seg || 1), (p2[1] - p1[1]) / (seg || 1)];
  };
  const t1 = dir(p0, p2), t2 = dir(p1, p3);
  const u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
  return [
    h00 * p1[0] + h10 * len * t1[0] + h01 * p2[0] + h11 * len * t2[0],
    h00 * p1[1] + h10 * len * t1[1] + h01 * p2[1] + h11 * len * t2[1],
  ];
}

/**
 * outline -> dense CCW simple polygon (Array<[x,y]>), >= 3 points.
 */
export function resolveOutline(outline, { edgeLen = 0.03, jitter = 0, rng } = {}) {
  const r = rng || new RNG(1);
  if (!isNum(edgeLen) || edgeLen <= 0) edgeLen = 0.03;
  jitter = isNum(jitter) ? Math.min(1, Math.max(0, jitter)) : 0;
  const ol = outline || {};
  const raw = sanitize(Array.isArray(ol) ? ol : ol.points);
  const smooth = ol.smooth !== false;
  // outline.tension: how rounded the curve through the control points is (0 = polygon, 1 = default, up to 1.5 = loopier)
  const tension = isNum(ol.tension) ? Math.min(1.5, Math.max(0, ol.tension)) : 1;
  const sharpSet = new Set(Array.isArray(ol.sharp) ? ol.sharp.filter(Number.isInteger) : []);

  // dedupe control points (keep sharp flags)
  const scale0 = raw.length ? scaleOf(raw.map((p) => [p.x, p.y])) : 1;
  const ctrl = [];
  for (const p of raw) {
    const sharp = sharpSet.has(p.i);
    const q = ctrl[ctrl.length - 1];
    if (q && Math.hypot(p.x - q.x, p.y - q.y) <= scale0 * 1e-7) { q.sharp = q.sharp || sharp; continue; }
    ctrl.push({ x: p.x, y: p.y, sharp });
  }
  while (ctrl.length > 1) {
    const a = ctrl[ctrl.length - 1], b = ctrl[0];
    if (Math.hypot(a.x - b.x, a.y - b.y) <= scale0 * 1e-7) { b.sharp = b.sharp || a.sharp; ctrl.pop(); } else break;
  }
  if (ctrl.length < 3) return ensureCCW(fallbackShape(ctrl.map((p) => [p.x, p.y]), edgeLen));

  // Perimeter cap: never more than ~4000 boundary samples.
  let per = 0;
  for (let i = 0; i < ctrl.length; i++) { const a = ctrl[i], b = ctrl[(i + 1) % ctrl.length]; per += Math.hypot(b.x - a.x, b.y - a.y); }
  const eL = Math.max(edgeLen, per / 4000);

  // densify into a polyline with corner flags
  const n = ctrl.length;
  const dense = []; // {x,y,corner}
  for (let k = 0; k < n; k++) {
    const P1 = ctrl[k], P2 = ctrl[(k + 1) % n];
    const corner = !smooth || P1.sharp;
    dense.push({ x: P1.x, y: P1.y, corner });
    const len = Math.hypot(P2.x - P1.x, P2.y - P1.y);
    if (!smooth) continue;
    const P0 = ctrl[(k - 1 + n) % n], P3 = ctrl[(k + 2) % n];
    const a1 = [P1.x, P1.y], a2 = [P2.x, P2.y];
    const a0 = P1.sharp ? [2 * P1.x - P2.x, 2 * P1.y - P2.y] : [P0.x, P0.y];
    const a3 = P2.sharp ? [2 * P2.x - P1.x, 2 * P2.y - P1.y] : [P3.x, P3.y];
    const sub = Math.max(4, Math.min(200, Math.ceil((len / eL) * 4)));
    for (let s = 1; s < sub; s++) {
      const q = crPoint(a0, a1, a2, a3, s / sub, tension);
      if (isNum(q[0]) && isNum(q[1])) dense.push({ x: q[0], y: q[1], corner: false });
    }
  }
  // arc length
  const m = dense.length;
  const cum = new Float64Array(m + 1);
  for (let i = 0; i < m; i++) { const a = dense[i], b = dense[(i + 1) % m]; cum[i + 1] = cum[i] + Math.hypot(b.x - a.x, b.y - a.y); }
  const total = cum[m];
  if (!(total > 0)) return ensureCCW(fallbackShape([[ctrl[0].x, ctrl[0].y]], edgeLen));
  const cornerIdx = [];
  for (let i = 0; i < m; i++) if (dense[i].corner) cornerIdx.push(i);

  const at = (s) => { // point at arc length s (mod total)
    s = ((s % total) + total) % total;
    let lo = 0, hi = m; // cum[lo] <= s < cum[lo+1]
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
    const a = dense[lo], b = dense[(lo + 1) % m];
    const segL = cum[lo + 1] - cum[lo];
    const f = segL > 0 ? (s - cum[lo]) / segL : 0;
    return [a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f];
  };
  const runs = []; // [startS, length]
  if (cornerIdx.length === 0) runs.push([0, total]);
  else for (let c = 0; c < cornerIdx.length; c++) {
    const s0 = cum[cornerIdx[c]];
    const s1 = c + 1 < cornerIdx.length ? cum[cornerIdx[c + 1]] : cum[cornerIdx[0]] + total;
    runs.push([s0, s1 - s0]);
  }
  const counts = runs.map(([, L]) => Math.max(1, Math.round(L / eL)));
  if (runs.length === 1) counts[0] = Math.max(counts[0], 6);
  let sum = counts.reduce((a, b) => a + b, 0);
  while (sum < 3) { let bi = 0; for (let i = 1; i < runs.length; i++) if (runs[i][1] / counts[i] > runs[bi][1] / counts[bi]) bi = i; counts[bi]++; sum++; }

  let out = [];
  for (let ri = 0; ri < runs.length; ri++) {
    const [s0, L] = runs[ri];
    const c = counts[ri];
    const w = [];
    let wsum = 0;
    for (let k = 0; k < c; k++) { const v = 1 + jitter * 0.6 * (r.next() * 2 - 1); w.push(v); wsum += v; }
    let acc = 0;
    for (let k = 0; k < c; k++) {
      out.push(at(s0 + (acc / wsum) * L));
      acc += w[k];
    }
  }
  out = makeSimple(out);
  if (out.length < 3 || Math.abs(polygonArea(out)) <= 1e-14 * scaleOf(out) ** 2) {
    const hull = convexHull(out.length >= 3 ? out : ctrl.map((p) => [p.x, p.y]));
    out = hull.length >= 3 && Math.abs(polygonArea(hull)) > 0 ? hull : fallbackShape(hull.length >= 2 ? [hull[0], hull[hull.length - 1]] : hull, edgeLen);
  }
  return ensureCCW(out);
}

function ensureCCW(pts) {
  if (polygonArea(pts) < 0) pts.reverse();
  return pts.map((p) => [p[0], p[1]]);
}
