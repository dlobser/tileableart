// 2D outline vocabulary for MeshCrusher parts.
//
// Every builder returns an Outline `{ points: [[x,y],...], smooth, sharp? }` in meters, centred
// on the origin unless documented otherwise. Points are a simple polygon (either winding).
// Teddy inflation bulges the outline toward +-local Z with half-thickness ~ local half-width.
//
// Pure JS, deterministic: the only randomness comes from an RNG passed in (wobble, blob).

import { fbm3, noise3 } from '../core/rng.js';

const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function mk(points, smooth = true, sharp = null) {
  const o = { points, smooth };
  if (sharp && sharp.length) o.sharp = sharp;
  return o;
}

/** Wrap raw points as an outline. */
export function polygon(points, smooth = false, sharp = null) {
  return mk(points.map((p) => [p[0], p[1]]), smooth, sharp);
}

// ---------------------------------------------------------------------------------------------
// Measurement / validation
// ---------------------------------------------------------------------------------------------

export function signedArea(pts) {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}
export const area = (pts) => Math.abs(signedArea(pts));

export function perimeter(pts) {
  let s = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    s += Math.hypot(q[0] - p[0], q[1] - p[1]);
  }
  return s;
}

export function bbox(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

export function centroid(pts) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    const c = p[0] * q[1] - q[0] * p[1];
    a += c; cx += (p[0] + q[0]) * c; cy += (p[1] + q[1]) * c;
  }
  if (Math.abs(a) < 1e-14) {
    const b = bbox(pts);
    return [b.cx, b.cy];
  }
  return [cx / (3 * a), cy / (3 * a)];
}

export function pointInPolygon([x, y], pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function distToSegment([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const _inradiusCache = new WeakMap();
/**
 * Approximate radius of the largest inscribed circle (grid search). Teddy's maximum elevation is
 * roughly this (times puff). Cached per points array.
 */
export function inradius(pts, grid = 10) {
  const hit = _inradiusCache.get(pts);
  if (hit !== undefined) return hit;
  const b = bbox(pts);
  let best = 0;
  for (let i = 0; i < grid; i++) {
    for (let j = 0; j < grid; j++) {
      const p = [b.minX + ((i + 0.5) / grid) * b.w, b.minY + ((j + 0.5) / grid) * b.h];
      if (!pointInPolygon(p, pts)) continue;
      let d = Infinity;
      for (let k = 0, n = pts.length; k < n; k++) d = Math.min(d, distToSegment(p, pts[k], pts[(k + 1) % n]));
      if (d > best) best = d;
    }
  }
  if (!(best > 0)) best = area(pts) / Math.max(1e-9, perimeter(pts));
  // grid misses the true centre by up to half a cell diagonal
  best = Math.min(Math.min(b.w, b.h) / 2, best * 1.08);
  _inradiusCache.set(pts, best);
  return best;
}

function orient(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
function onSegment(a, b, p) {
  return (
    Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1])
  );
}

/** True when closed segments ab and cd share at least one point (touching counts). */
export function segmentsIntersect(a, b, c, d, eps = 1e-15) {
  const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
  const s = (v) => (v > eps ? 1 : v < -eps ? -1 : 0);
  const s1 = s(o1), s2 = s(o2), s3 = s(o3), s4 = s(o4);
  if (s1 * s2 < 0 && s3 * s4 < 0) return true;
  if (s1 === 0 && onSegment(a, b, c)) return true;
  if (s2 === 0 && onSegment(a, b, d)) return true;
  if (s3 === 0 && onSegment(c, d, a)) return true;
  if (s4 === 0 && onSegment(c, d, b)) return true;
  return false;
}

/**
 * Simple-polygon check: >= 3 finite points, no zero-length edges, no fold-back spikes, no two
 * non-adjacent edges touching. Sweep over x keeps it ~O(n log n) for typical outlines.
 */
export function isSimple(pts) {
  const n = pts ? pts.length : 0;
  if (n < 3) return false;
  for (const p of pts) if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return false;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n], c = pts[(i + 2) % n];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-9) return false;
    // adjacent edges folding back onto each other
    const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
    const cr = ux * vy - uy * vx, dt = ux * vx + uy * vy;
    if (Math.abs(cr) <= 1e-12 * Math.hypot(ux, uy) * Math.hypot(vx, vy) && dt < 0) return false;
  }
  const edges = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    edges.push({ i, a, b, minX: Math.min(a[0], b[0]), maxX: Math.max(a[0], b[0]) });
  }
  edges.sort((e, f) => e.minX - f.minX);
  for (let s = 0; s < n; s++) {
    const e = edges[s];
    for (let t = s + 1; t < n; t++) {
      const f = edges[t];
      if (f.minX > e.maxX) break;
      const d = Math.abs(e.i - f.i);
      if (d === 1 || d === n - 1) continue; // adjacent (shared vertex)
      if (segmentsIntersect(e.a, e.b, f.a, f.b)) return false;
    }
  }
  return area(pts) > 1e-12;
}

// ---------------------------------------------------------------------------------------------
// Primitive shapes
// ---------------------------------------------------------------------------------------------

export function rect(w, h) {
  const x = w / 2, y = h / 2;
  return mk([[-x, -y], [x, -y], [x, y], [-x, y]], true, [0, 1, 2, 3]);
}

/**
 * Rounded rectangle. `r` is a number or [bottomLeft, bottomRight, topRight, topLeft]. A zero radius
 * corner stays a sharp point.
 */
export function roundedRect(w, h, r = 0.02, seg = null) {
  const rs = (Array.isArray(r) ? r : [r, r, r, r]).map((v) => clamp(v || 0, 0, Math.min(w, h) / 2 * 0.999));
  // Sparse control polygon: the outline is a closed Catmull-Rom, so a corner needs only its two
  // tangent points (plus the mid-arc point when the radius is a large part of the side).
  const x = w / 2, y = h / 2;
  const corners = [
    [-x, -y, rs[0], Math.PI],        // bottom-left, arc 180..270
    [x, -y, rs[1], 1.5 * Math.PI],   // bottom-right, arc 270..360
    [x, y, rs[2], 0],                // top-right, arc 0..90
    [-x, y, rs[3], 0.5 * Math.PI],   // top-left, arc 90..180
  ];
  const pts = [], sharp = [];
  for (const [cx, cy, rr, a0] of corners) {
    if (rr < 1e-5) {
      sharp.push(pts.length);
      pts.push([cx, cy]);
      continue;
    }
    const ox = cx - Math.sign(cx) * rr, oy = cy - Math.sign(cy) * rr;
    const sg = seg ?? (rr > 0.22 * Math.min(w, h) ? 2 : 1);
    for (let i = 0; i <= sg; i++) {
      const a = a0 + (i / sg) * (Math.PI / 2);
      pts.push([ox + Math.cos(a) * rr, oy + Math.sin(a) * rr]);
    }
  }
  return mk(dedupe(pts), true, sharp);
}

export function ellipse(rx, ry = rx, n = 0) {
  const asp = Math.max(rx, ry) / Math.max(1e-9, Math.min(rx, ry));
  n = n ? clamp(Math.round(n), 4, 16) : clamp(Math.round(8 + 2 * (asp - 1)), 8, 14);
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU;
    pts.push([Math.cos(a) * rx, Math.sin(a) * ry]);
  }
  return mk(pts, true);
}
export const circle = (r, n) => ellipse(r, r, n);

/** |x/rx|^p + |y/ry|^p = 1. p = 2 ellipse, p ~ 4 squircle, p large -> rectangle. */
export function superellipse(rx, ry = rx, p = 4, n = 0) {
  const asp = Math.max(rx, ry) / Math.max(1e-9, Math.min(rx, ry));
  n = n ? clamp(Math.round(n), 8, 16) : clamp(Math.round((p > 3 ? 12 : 10) + 2 * (asp - 1)), 8, 16);
  n = Math.round(n / 4) * 4; // keep the four extreme points
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU;
    const c = Math.cos(a), s = Math.sin(a);
    pts.push([Math.sign(c) * Math.pow(Math.abs(c), 2 / p) * rx, Math.sign(s) * Math.pow(Math.abs(s), 2 / p) * ry]);
  }
  return mk(dedupe(pts), true);
}

/** Regular polygon with hard corners. */
export function ngon(n, r, rot = 0) {
  n = Math.max(3, Math.round(n));
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = rot + Math.PI / 2 + (i / n) * TAU;
    pts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return mk(pts, true, pts.map((_, i) => i));
}

export function star(n, rOuter, rInner, rot = 0) {
  n = Math.max(3, Math.round(n));
  const pts = [];
  for (let i = 0; i < n * 2; i++) {
    const a = rot + Math.PI / 2 + (i / (n * 2)) * TAU;
    const r = i % 2 ? rInner : rOuter;
    pts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return mk(pts, true, pts.map((_, i) => i).filter((i) => i % 2 === 0));
}

/** Lumpy star-shaped blob: radius modulated by a few random sinusoids. Always simple. */
export function blob(radius, lobes = 3, irregularity = 0.3, rng = null, n = 0) {
  n = clamp(n ? Math.round(n) : Math.round(Math.max(1, lobes) * 3 + 5), 8, 16);
  const terms = [];
  const nt = 3;
  for (let k = 0; k < nt; k++) {
    const freq = k === 0 ? Math.max(1, Math.round(lobes)) : Math.max(1, Math.round(lobes)) + (rng ? rng.int(1, 4) : k + 1);
    terms.push([freq, rng ? rng.range(0, TAU) : k * 1.7, rng ? rng.range(0.3, 1) / (k + 1) : 1 / (k + 1)]);
  }
  const norm = terms.reduce((s, t) => s + t[2], 0);
  const sx = rng ? rng.range(0.8, 1.2) : 1;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU;
    let m = 0;
    for (const [f, ph, amp] of terms) m += Math.sin(f * a + ph) * amp;
    const r = radius * clamp(1 + (irregularity * m) / norm, 0.35, 1.8);
    pts.push([Math.cos(a) * r * sx, Math.sin(a) * r / sx]);
  }
  return mk(pts, true);
}

/** Stadium along X: total length L (caps included), width w. */
export function capsule(L, w, capSeg = 1) {
  return taperedCapsule(L, w, w, capSeg);
}

/** Capsule along X from width w0 (at -L/2) to w1 (at +L/2), round caps, total length L. */
export function taperedCapsule(L, w0, w1 = w0, capSeg = 1) {
  let r0 = w0 / 2, r1 = w1 / 2;
  if (L <= r0 + r1 + 1e-6) {
    const s = (L * 0.98) / (r0 + r1 + 1e-9);
    r0 *= Math.min(1, s); r1 *= Math.min(1, s);
    if (L < 1e-6) return ellipse(Math.max(r0, 1e-3), Math.max(r0, 1e-3), 10);
  }
  const x0 = -L / 2 + r0, x1 = L / 2 - r1;
  const pts = [];
  for (let i = 0; i <= capSeg * 2; i++) {        // right cap -90..90
    const a = -Math.PI / 2 + (i / (capSeg * 2)) * Math.PI;
    pts.push([x1 + Math.cos(a) * r1, Math.sin(a) * r1]);
  }
  for (let i = 0; i <= capSeg * 2; i++) {        // left cap 90..270
    const a = Math.PI / 2 + (i / (capSeg * 2)) * Math.PI;
    pts.push([x0 + Math.cos(a) * r0, Math.sin(a) * r0]);
  }
  return mk(dedupe(pts), true);
}

/** Bar along X with flat (square) ends, optionally tapered. */
export function bar(L, w0, w1 = w0) {
  return mk([[-L / 2, -w0 / 2], [L / 2, -w1 / 2], [L / 2, w1 / 2], [-L / 2, w0 / 2]], true, [0, 1, 2, 3]);
}

/** Trapezoid: bottom width wb at y=-h/2, top width wt at y=+h/2, optional rounded corners. */
export function trapezoid(wb, wt, h, r = 0) {
  const pts = [[-wb / 2, -h / 2], [wb / 2, -h / 2], [wt / 2, h / 2], [-wt / 2, h / 2]];
  if (r > 0) return roundCorners(pts, r);
  return mk(pts, true, [0, 1, 2, 3]);
}

/** Round every corner of a polygon by cutting back `r` along each edge (quadratic arc). */
export function roundCorners(points, r, seg = 1, keepSharp = []) {
  const n = points.length;
  const out = [], sharp = [];
  for (let i = 0; i < n; i++) {
    const p = points[i], a = points[(i - 1 + n) % n], b = points[(i + 1) % n];
    if (keepSharp.includes(i) || r <= 0) {
      sharp.push(out.length);
      out.push([p[0], p[1]]);
      continue;
    }
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]), lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const d = Math.min(r, la * 0.45, lb * 0.45);
    if (d < 1e-6) { out.push([p[0], p[1]]); continue; }
    const s = [p[0] + ((a[0] - p[0]) / la) * d, p[1] + ((a[1] - p[1]) / la) * d];
    const e = [p[0] + ((b[0] - p[0]) / lb) * d, p[1] + ((b[1] - p[1]) / lb) * d];
    for (let k = 0; k <= seg; k++) {
      const t = k / seg, u = 1 - t;
      out.push([u * u * s[0] + 2 * u * t * p[0] + t * t * e[0], u * u * s[1] + 2 * u * t * p[1] + t * t * e[1]]);
    }
  }
  return mk(dedupe(out), true, sharp);
}

/**
 * Arch: rectangle w x h (centred) whose top `archH` is a half-ellipse. archH = w/2 -> semicircle.
 * Bottom corners stay sharp. (cathedral radios, doors, tombstones, windows)
 */
export function arch(w, h, archH = w / 2, seg = 6) {
  archH = clamp(archH, 0, h * 0.999);
  const y0 = -h / 2, ys = h / 2 - archH;
  const pts = [[-w / 2, y0], [w / 2, y0]];
  if (ys - y0 > 1e-5) pts.push([w / 2, ys]);
  for (let i = 1; i < seg; i++) {
    const a = (i / seg) * Math.PI;
    pts.push([Math.cos(a) * w / 2, ys + Math.sin(a) * archH]);
  }
  if (ys - y0 > 1e-5) pts.push([-w / 2, ys]);
  return mk(pts, true, [0, 1]);
}

/** Gothic (pointed) arch. */
export function gothicArch(w, h, archH = w * 0.8, seg = 4) {
  archH = clamp(archH, 0, h * 0.999);
  const y0 = -h / 2, ys = h / 2 - archH;
  const pts = [[-w / 2, y0], [w / 2, y0], [w / 2, ys]];
  for (let i = 1; i < seg; i++) {
    const t = i / seg;
    pts.push([w / 2 * (1 - Math.sin(t * Math.PI / 2)), ys + archH * Math.sin(t * Math.PI / 2) ** 0.7 * t ** 0.3]);
  }
  const apex = pts.length;
  pts.push([0, h / 2]);
  for (let i = seg - 1; i >= 1; i--) {
    const t = i / seg;
    pts.push([-w / 2 * (1 - Math.sin(t * Math.PI / 2)), ys + archH * Math.sin(t * Math.PI / 2) ** 0.7 * t ** 0.3]);
  }
  pts.push([-w / 2, ys]);
  return mk(dedupe(pts), true, [0, 1, apex]);
}

/** Arc polyline (centre 0,0) from angle a0 to a1 (radians). */
export function arcPath(r, a0, a1, n = 0, ry = r) {
  n = n ? Math.round(n) : clamp(Math.round(Math.abs(a1 - a0) / (Math.PI / 4)), 2, 8);
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    pts.push([Math.cos(a) * r, Math.sin(a) * ry]);
  }
  return pts;
}

/**
 * C / horseshoe shape: ring of mean radius R and band thickness t with a gap (degrees) centred on
 * `gapDir` (degrees, 270 = opening downward). Not a full ring (outlines can't have holes).
 */
export function horseshoe(R, t, gapDeg = 50, gapDir = 270) {
  const g = (clamp(gapDeg, 8, 300) * Math.PI) / 180;
  const c = (gapDir * Math.PI) / 180;
  const path = arcPath(R, c + g / 2, c + TAU - g / 2);
  return strokePath(path, t);
}

/** Simple L shape (w x h overall, arm thicknesses tw (vertical arm) / th (horizontal arm)). */
export function lShape(w, h, tw, th) {
  const pts = [[0, 0], [w, 0], [w, th], [tw, th], [tw, h], [0, h]].map(([x, y]) => [x - w / 2, y - h / 2]);
  return mk(pts, true, [0, 1, 2, 3, 4, 5]);
}

/** Plus / cross. */
export function cross(w, h, t) {
  const a = t / 2, x = w / 2, y = h / 2;
  const pts = [[-a, -y], [a, -y], [a, -a], [x, -a], [x, a], [a, a], [a, y], [-a, y], [-a, a], [-x, a], [-x, -a], [-a, -a]];
  return mk(pts, true, pts.map((_, i) => i));
}

/** Teardrop pointing +Y: round bottom of radius r, total length L. */
export function teardrop(r, L, n = 7) {
  const pts = [];
  const cy = -L / 2 + r;
  const g = Math.PI * 0.3;
  for (let i = 0; i <= n; i++) {
    const a = Math.PI / 2 + g + (i / n) * (2 * Math.PI - 2 * g); // upper-left, around the bottom, upper-right
    pts.push([Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  pts.push([0, L / 2]);
  return mk(dedupe(pts), true, [pts.length - 1]);
}

/** Rectangle whose top edge is scalloped / wavy (curtains, valances, cloth). */
export function wavyRect(w, h, waves = 4, depth = 0.02, edges = 'top') {
  waves = clamp(Math.round(waves), 1, 12);
  const bot = edges === 'bottom' || edges === 'both';
  const top = edges === 'top' || edges === 'both';
  // a wavy edge: corners + one control point per wave crest / trough; a plain edge: just corners
  const edge = (wavy, y0, sgn) => {
    const out = [];
    if (!wavy) return out;
    for (let i = 0; i < waves * 2; i++) out.push([-w / 2 + (w * (i + 0.5)) / (waves * 2), y0 + sgn * (i % 2 ? -depth : depth)]);
    return out;
  };
  const b = edge(bot, -h / 2, -1), t = edge(top, h / 2, 1).reverse();
  const pts = [[-w / 2, -h / 2], ...b, [w / 2, -h / 2], [w / 2, h / 2], ...t, [-w / 2, h / 2]];
  const i1 = 1 + b.length, i3 = i1 + 2 + t.length;
  return mk(pts, true, [0, i1, i1 + 1, i3]);
}

/** Rectangle with a rectangular notch cut into the top edge. */
export function notchedRect(w, h, nw, nh) {
  nw = Math.min(nw, w * 0.9); nh = Math.min(nh, h * 0.9);
  const pts = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [nw / 2, h / 2], [nw / 2, h / 2 - nh], [-nw / 2, h / 2 - nh], [-nw / 2, h / 2], [-w / 2, h / 2]];
  return mk(pts, true, pts.map((_, i) => i));
}

/**
 * Mirror a half-profile [[r, y], ...] (r >= 0, listed bottom -> top) into a symmetric closed
 * silhouette around the Y axis. Teddy turns this into a lathe-like form. r = 0 at the first/last
 * entry makes a pointed end on the axis; r > 0 makes flat bottom/top edges (sharp corners).
 */
export function fromProfile(profile, { sharpBase = true, sharpTop = false, minR = 0.0015 } = {}) {
  const pr = profile.filter((p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1])).map(([r, y]) => [Math.max(0, r), y]);
  if (pr.length < 2) return ellipse(0.05, 0.05);
  const n = pr.length;
  const right = [], left = [];
  const sharp = [];
  for (let i = 0; i < n; i++) {
    let [r, y] = pr[i];
    const end = i === 0 || i === n - 1;
    if (r < minR && end) { right.push([0, y]); continue; }
    r = Math.max(r, minR);
    right.push([r, y]);
    left.push([-r, y]);
  }
  left.reverse();
  // indices of flat base / top corners
  const pts = right.concat(left);
  const firstIsAxis = pr[0][0] < minR;
  const lastIsAxis = pr[n - 1][0] < minR;
  if (sharpBase && !firstIsAxis) { sharp.push(0, pts.length - 1); }
  if (sharpTop && !lastIsAxis) { sharp.push(right.length - 1, right.length); }
  return mk(dedupe(pts), true, sharp);
}

// ---------------------------------------------------------------------------------------------
// Thick strokes
// ---------------------------------------------------------------------------------------------

/** Chaikin corner cutting of an open polyline (keeps end points). */
export function chaikin(path, iterations = 1) {
  let p = path;
  for (let it = 0; it < iterations; it++) {
    if (p.length < 3) return p;
    const out = [p[0]];
    for (let i = 0; i < p.length - 1; i++) {
      const a = p[i], b = p[i + 1];
      if (i > 0) out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
      if (i < p.length - 2) out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    out.push(p[p.length - 1]);
    p = out;
  }
  return p;
}

/** Resample an open polyline to n points evenly by arc length (keeps both ends). */
export function resamplePath(path, n) {
  const p = path;
  if (p.length <= n || n < 2) return p.map((q) => [q[0], q[1]]);
  const cum = [0];
  for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
  const L = cum[cum.length - 1];
  const out = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const s = (L * k) / (n - 1);
    while (j < p.length - 2 && cum[j + 1] < s) j++;
    const seg = cum[j + 1] - cum[j];
    const t = seg > 0 ? clamp((s - cum[j]) / seg, 0, 1) : 0;
    out.push([p[j][0] + (p[j + 1][0] - p[j][0]) * t, p[j][1] + (p[j + 1][1] - p[j][1]) * t]);
  }
  return out;
}

function dedupeOpen(path, eps = 1e-6) {
  const out = [];
  for (const p of path) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > eps) out.push([p[0], p[1]]);
  }
  return out;
}

/**
 * Outline of a thick stroke along an open polyline (handles, wires, chair arms, hooks, tines).
 * width may be a number or [startWidth, endWidth]. caps: 'round' | 'flat'.
 * If the offset curve folds over itself the width is reduced until it doesn't.
 */
export function strokePath(path, width, { caps = 'round', capSeg = 1, smooth = 0 } = {}) {
  let p = dedupeOpen(path);
  // the outline is Catmull-Rom smoothed anyway; only corner-cut very short paths
  for (let it = 0; it < smooth && p.length * 2 - 2 <= 8; it++) p = chaikin(p, 1);
  if (p.length > 14) p = resamplePath(p, 14);
  const [w0, w1] = Array.isArray(width) ? width : [width, width];
  if (p.length < 2) return ellipse(Math.max(w0, 1e-3) / 2, Math.max(w0, 1e-3) / 2, 12);
  const n = p.length;
  const segLen = [];
  let total = 0;
  for (let i = 0; i < n - 1; i++) { const l = Math.hypot(p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1]); segLen.push(l); total += l; }
  let scale = 1;
  for (let attempt = 0; attempt < 7; attempt++) {
    const left = [], right = [];
    let acc = 0;
    const dirs = [];
    for (let i = 0; i < n - 1; i++) {
      const dx = p[i + 1][0] - p[i][0], dy = p[i + 1][1] - p[i][1], l = Math.hypot(dx, dy) || 1;
      dirs.push([dx / l, dy / l]);
    }
    for (let i = 0; i < n; i++) {
      if (i > 0) acc += segLen[i - 1];
      const t = total > 0 ? acc / total : 0;
      const hw = ((w0 + (w1 - w0) * t) / 2) * scale;
      const din = dirs[Math.max(0, i - 1)], dout = dirs[Math.min(n - 2, i)];
      let tx = din[0] + dout[0], ty = din[1] + dout[1];
      const tl = Math.hypot(tx, ty);
      if (tl < 1e-9) { tx = dout[0]; ty = dout[1]; } else { tx /= tl; ty /= tl; }
      const nx = -ty, ny = tx;
      const cosHalf = Math.max(0.35, nx * -din[1] + ny * din[0]);
      const m = Math.min(2.5, 1 / cosHalf);
      left.push([p[i][0] + nx * hw * m, p[i][1] + ny * hw * m]);
      right.push([p[i][0] - nx * hw * m, p[i][1] - ny * hw * m]);
    }
    const pts = [...left];
    const sharp = [];
    const hwEnd = (w1 / 2) * scale, hwStart = (w0 / 2) * scale;
    const de = dirs[n - 2], ds = dirs[0];
    if (caps === 'round') {
      const c = p[n - 1], nx = -de[1], ny = de[0];
      for (let k = 1; k < capSeg * 2; k++) {
        const f = (k / (capSeg * 2)) * Math.PI;
        pts.push([c[0] + (nx * Math.cos(f) + de[0] * Math.sin(f)) * hwEnd, c[1] + (ny * Math.cos(f) + de[1] * Math.sin(f)) * hwEnd]);
      }
    } else {
      sharp.push(pts.length - 1, pts.length);
    }
    for (let i = n - 1; i >= 0; i--) pts.push(right[i]);
    if (caps === 'round') {
      const c = p[0], nx = -ds[1], ny = ds[0];
      for (let k = 1; k < capSeg * 2; k++) {
        const f = (k / (capSeg * 2)) * Math.PI;
        pts.push([c[0] + (-nx * Math.cos(f) - ds[0] * Math.sin(f)) * hwStart, c[1] + (-ny * Math.cos(f) - ds[1] * Math.sin(f)) * hwStart]);
      }
    } else {
      sharp.push(pts.length - 1, 0);
    }
    const out = dedupe(pts);
    if (isSimple(out)) return mk(out, true, caps === 'round' ? null : sharp.filter((i) => i < out.length));
    scale *= 0.8;
  }
  // fallback: straight capsule between the end points
  const a = p[0], b = p[n - 1];
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]) + w0;
  return rotate(translate(capsule(Math.max(L, w0 * 1.2), w0 * 0.7), (a[0] + b[0]) / 2, (a[1] + b[1]) / 2), Math.atan2(b[1] - a[1], b[0] - a[0]));
}

// ---------------------------------------------------------------------------------------------
// Transforms
// ---------------------------------------------------------------------------------------------

function dedupe(pts, eps = 1e-6) {
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > eps) out.push(p);
  }
  while (out.length > 3) {
    const a = out[0], b = out[out.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) > eps) break;
    out.pop();
  }
  return out;
}

/** Map every point through fn([x,y]) -> [x,y]; keeps smooth/sharp. */
export function mapOutline(outline, fn) {
  const o = mk(outline.points.map((p) => fn([p[0], p[1]])), outline.smooth !== false, outline.sharp ? outline.sharp.slice() : null);
  return o;
}
export const translate = (o, dx, dy) => mapOutline(o, ([x, y]) => [x + dx, y + dy]);
export const scale = (o, sx, sy = sx) => mapOutline(o, ([x, y]) => [x * sx, y * sy]);
export function rotate(o, rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return mapOutline(o, ([x, y]) => [x * c - y * s, x * s + y * c]);
}
/** Mirror left/right (x -> -x). Winding flips, which is fine. */
export const mirrorX = (o) => mapOutline(o, ([x, y]) => [-x, y]);
/** Lean: shear x by k * (y - minY): the top slides sideways. */
export function lean(o, k) {
  const b = bbox(o.points);
  return mapOutline(o, ([x, y]) => [x + k * (y - b.minY), y]);
}
/** Skew: shear y by k * (x - cx). */
export function skew(o, k) {
  const b = bbox(o.points);
  return mapOutline(o, ([x, y]) => [x, y + k * (x - b.cx)]);
}
/** Taper: width scaled from bottomScale (at minY) to topScale (at maxY), about the centre x. */
export function taper(o, topScale, bottomScale = 1) {
  const b = bbox(o.points);
  return mapOutline(o, ([x, y]) => {
    const t = b.h > 0 ? (y - b.minY) / b.h : 0;
    return [b.cx + (x - b.cx) * (bottomScale + (topScale - bottomScale) * t), y];
  });
}
/** Bend: displace x by k * ((y - minY)/h)^2 * h (a gentle curve). */
export function bend(o, k) {
  const b = bbox(o.points);
  return mapOutline(o, ([x, y]) => {
    const t = b.h > 0 ? (y - b.minY) / b.h : 0;
    return [x + k * t * t * b.h, y];
  });
}
/** Fit into a w x h box centred at the origin. */
export function fit(o, w, h) {
  const b = bbox(o.points);
  return mapOutline(o, ([x, y]) => [((x - b.cx) / (b.w || 1)) * w, ((y - b.cy) / (b.h || 1)) * h]);
}
/** Recentre on the bbox centre. */
export function center(o) {
  const b = bbox(o.points);
  return translate(o, -b.cx, -b.cy);
}

/** Insert points so no edge is longer than maxLen (keeps originals + remaps sharp). */
export function densify(outline, maxLen, maxPoints = 320) {
  const pts = outline.points, n = pts.length;
  const per = perimeter(pts);
  maxLen = Math.max(maxLen, per / maxPoints);
  const out = [], map = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    map.push(out.length);
    out.push([a[0], a[1]]);
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const k = Math.min(64, Math.floor(l / maxLen));
    for (let j = 1; j <= k; j++) {
      const t = j / (k + 1);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  const sharp = outline.sharp ? outline.sharp.filter((i) => i >= 0 && i < n).map((i) => map[i]) : null;
  return mk(out, outline.smooth !== false, sharp);
}

/**
 * Hand-drawn imperfection (the house style). `amount` is relative to the outline size
 * (0.01 = displacements around 1% of the bbox diagonal). The control polygon stays SPARSE (the
 * outlines are meant to be hand-edited): sparse shapes (< 8 points) get a smooth mid-point on
 * their long edges so straight sides can bow, then every control point is moved by
 *  - a smooth low-frequency 2D warp (bends thin shapes instead of pinching them),
 *  - a smaller normal-direction ripple,
 *  - a slight random shear / anisotropic scale (asymmetry).
 * Result is guaranteed simple: amplitude halves until it is, else the input is returned.
 */
export function wobble(outline, amount = 0.012, rng = null, { freq = 1, asym = 1, ripple = 1, maxAmp = 0.03, midpoints = true } = {}) {
  if (!rng || !(amount > 0) || !outline || !outline.points || outline.points.length < 3) return outline;
  const b = bbox(outline.points);
  const size = Math.hypot(b.w, b.h);
  if (!(size > 0)) return outline;
  const seed = rng.int(1, 1 << 30);
  const ox = rng.range(0, 50), oy = rng.range(0, 50);
  const shear = rng.range(-1, 1) * amount * 0.8 * asym;
  const sx = 1 + rng.range(-1, 1) * amount * 0.6 * asym;
  const sy = 1 + rng.range(-1, 1) * amount * 0.6 * asym;
  const base = midpoints ? addMidpoints(outline, 8) : outline;
  const lambda = (size * 0.45) / freq;
  const lambdaR = lambda * 0.3;
  const pts = base.points;
  const n = pts.length;
  const normals = pts.map((p, i) => {
    const a = pts[(i - 1 + n) % n], c = pts[(i + 1) % n];
    const tx = c[0] - a[0], ty = c[1] - a[1], l = Math.hypot(tx, ty) || 1;
    return [-ty / l, tx / l];
  });
  // never move a point further than ~1/3 of the distance to its neighbours (keeps thin bits intact)
  const lim = pts.map((p, i) => {
    const a = pts[(i - 1 + n) % n], c = pts[(i + 1) % n];
    return Math.min(Math.hypot(p[0] - a[0], p[1] - a[1]), Math.hypot(p[0] - c[0], p[1] - c[1])) * 0.35;
  });
  let amp = Math.min(amount * size, maxAmp);
  for (let attempt = 0; attempt < 5; attempt++) {
    const out = pts.map(([x, y], i) => {
      const u = (x - b.minX) / lambda + ox, v = (y - b.minY) / lambda + oy;
      const dx = (fbm3(u, v, 0.5, seed, 2) - 0.5) * 2.4;
      const dy = (fbm3(u, v, 7.5, seed + 77, 2) - 0.5) * 2.4;
      const r = (noise3((x - b.minX) / lambdaR + ox, (y - b.minY) / lambdaR + oy, 3.3, seed + 151) - 0.5) * 0.9 * ripple;
      let mx = dx * amp + normals[i][0] * r * amp, my = dy * amp + normals[i][1] * r * amp;
      const ml = Math.hypot(mx, my);
      if (ml > lim[i] && ml > 0) { mx *= lim[i] / ml; my *= lim[i] / ml; }
      const px = x + mx, py = y + my;
      const qx = (px - b.cx) * sx + shear * (py - b.cy), qy = (py - b.cy) * sy;
      return [b.cx + qx, b.cy + qy];
    });
    if (isSimple(out)) return mk(out, base.smooth, base.sharp);
    amp *= 0.5;
  }
  return base;
}

/**
 * Give sparse outlines (fewer than `target` points) smooth mid-points on their longest edges so
 * a wobble can bow straight sides. Never more than doubles the point count.
 */
export function addMidpoints(outline, target = 8) {
  const pts = outline.points, n = pts.length;
  if (n >= target) return outline;
  const per = perimeter(pts);
  const lens = pts.map((p, i) => { const q = pts[(i + 1) % n]; return Math.hypot(q[0] - p[0], q[1] - p[1]); });
  const order = lens.map((l, i) => [l, i]).sort((a, c) => c[0] - a[0]);
  const pick = new Set();
  for (const [l, i] of order) { if (n + pick.size >= target) break; if (l > per / (target + 2)) pick.add(i); }
  if (!pick.size) return outline;
  const out = [], map = [];
  for (let i = 0; i < n; i++) {
    map.push(out.length);
    out.push([pts[i][0], pts[i][1]]);
    if (pick.has(i)) { const q = pts[(i + 1) % n]; out.push([(pts[i][0] + q[0]) / 2, (pts[i][1] + q[1]) / 2]); }
  }
  const sharp = outline.sharp ? outline.sharp.filter((i) => i >= 0 && i < n).map((i) => map[i]) : null;
  return mk(out, outline.smooth !== false, sharp);
}

/**
 * Reduce a control polygon to at most maxPts points (Visvalingam: repeatedly drop the point whose
 * triangle with its neighbours is smallest), never dropping `sharp` points. Points that are
 * (nearly) collinear with their neighbours - deviation below `tol` x bbox diagonal - are dropped
 * as well. Keeps the polygon simple (skips a removal that would make it self-intersect).
 */
export function simplify(outline, maxPts = 32, tol = 0.002) {
  let pts = outline.points.map((p) => [p[0], p[1]]);
  let sharp = new Set(outline.sharp || []);
  let keep = pts.map((_, i) => sharp.has(i));
  if (pts.length <= 4) return outline;
  const b = bbox(pts);
  const diag = Math.hypot(b.w, b.h) || 1;
  const dev = (a, p, c) => distToSegment(p, a, c);
  for (let guard = 0; guard < 400 && pts.length > 4; guard++) {
    const n = pts.length;
    let best = -1, bestV = Infinity;
    for (let i = 0; i < n; i++) {
      if (keep[i]) continue;
      const a = pts[(i - 1 + n) % n], c = pts[(i + 1) % n];
      const v = Math.abs(orient(a, pts[i], c));
      if (v < bestV) { bestV = v; best = i; }
    }
    if (best < 0) break;
    const a = pts[(best - 1 + n) % n], c = pts[(best + 1) % n];
    const small = dev(a, pts[best], c) < tol * diag;
    if (n <= maxPts && !small) break;
    const trial = pts.filter((_, i) => i !== best);
    if (!isSimple(trial)) { keep[best] = true; continue; }
    pts = trial;
    keep = keep.filter((_, i) => i !== best);
  }
  // rebuild the sharp list from the surviving flagged points
  const outSharp = [];
  let idx = 0;
  const origSharpPts = (outline.sharp || []).map((i) => outline.points[i]).filter(Boolean);
  for (const p of pts) { if (origSharpPts.some((q) => q[0] === p[0] && q[1] === p[1])) outSharp.push(idx); idx++; }
  return mk(pts, outline.smooth !== false, outSharp.length ? outSharp : null);
}

/** Sanity-fix an outline: finite, deduped, >= 3 points, simple (falls back to its bbox ellipse). */
export function sanitize(outline) {
  const pts = dedupe((outline?.points || []).filter((p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]));
  if (pts.length >= 3 && isSimple(pts)) {
    const sharp = outline.sharp ? outline.sharp.filter((i) => i < pts.length) : null;
    return mk(pts, outline.smooth !== false, sharp);
  }
  const b = pts.length ? bbox(pts) : { w: 0.02, h: 0.02, cx: 0, cy: 0 };
  return translate(ellipse(Math.max(b.w / 2, 0.003), Math.max(b.h / 2, 0.003), 16), b.cx, b.cy);
}

export { dedupe as dedupePoints };
