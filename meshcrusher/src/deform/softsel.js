// Soft selection (falloff) for spine control points: pure maths, no three.js.
//
//   falloffCurve(t, shape)        t = 1 - d / radius in [0, 1] -> weight in [0, 1]
//   falloffWeight(d, radius, shape)
//   softWeights(points, selected, { radius, shape })   weight of every point: selected 1, others by the
//                                  3D distance to the NEAREST selected point (0 at or beyond the radius)
//   softTransformPoint(p, g, w)   the gizmo gesture g interpolated by w, applied to p
//   softGestureMoves(items, g)    [{ spineId, index, p, w }] -> [{ spineId, index, pos }]
//
// A gesture is the pivot's change since the drag began: g = { pivot: [x,y,z] (where it started),
// t: [x,y,z] (how far it moved), q: [x,y,z,w] (its rotation, unit quaternion), s: [x,y,z] (its scale) }.
// Full weight reproduces the rigid gizmo exactly: p' = pivot + t + R S (p - pivot). With weight w:
// p' = pivot + w t + R(w) S(w) (p - pivot), R(w) = rotation by w * angle about the same axis,
// S(w) = lerp(1, s, w) per axis.

export const FALLOFF_SHAPES = Object.freeze(['smooth', 'linear', 'sharp', 'dome']);
export const FALLOFF_LIMITS = Object.freeze({ min: 0.005, max: 10 });

/** t in [0, 1] (1 = at a selected point, 0 = at the radius) -> weight. Unknown shapes are smooth. */
export function falloffCurve(t, shape = 'smooth') {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  switch (shape) {
    case 'linear': return x;
    case 'sharp': return x * x;                  // drops quickly away from the selection
    case 'dome': return 1 - (1 - x) * (1 - x);   // stays high, drops at the edge
    default: return x * x * (3 - 2 * x);         // smoothstep
  }
}

/** Weight at distance d from the nearest selected point. 0 at or beyond the radius (or radius <= 0). */
export function falloffWeight(d, radius, shape = 'smooth') {
  if (!(radius > 0) || !(d < radius)) return 0;
  return falloffCurve(1 - Math.max(0, d) / radius, shape);
}

/**
 * points: [{ key, p: [x,y,z], soft?: boolean }] (soft: false = never follows, e.g. a disabled spine);
 * selected: Set or array of keys. Returns a Map key -> weight holding every selected point (1) and every
 * other point with a weight > 0. Distances are 3D, to the nearest selected point.
 */
export function softWeights(points, selected, { radius = 0, shape = 'smooth' } = {}) {
  const sel = selected instanceof Set ? selected : new Set(selected || []);
  const out = new Map();
  const seeds = [];
  for (const q of points) if (sel.has(q.key)) { out.set(q.key, 1); seeds.push(q.p); }
  if (!seeds.length || !(radius > 0)) return out;
  for (const q of points) {
    if (sel.has(q.key) || q.soft === false) continue;
    let d2 = Infinity;
    for (const s of seeds) {
      const dx = q.p[0] - s[0], dy = q.p[1] - s[1], dz = q.p[2] - s[2];
      const v = dx * dx + dy * dy + dz * dz;
      if (v < d2) d2 = v;
    }
    const w = falloffWeight(Math.sqrt(d2), radius, shape);
    if (w > 0) out.set(q.key, w);
  }
  return out;
}

/** Rotate v by unit quaternion q (x, y, z, w) in place. */
function rotate(q, v) {
  const [qx, qy, qz, qw] = q;
  const [x, y, z] = v;
  // t = 2 q.xyz × v ; v' = v + qw t + q.xyz × t
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  v[0] = x + qw * tx + (qy * tz - qz * ty);
  v[1] = y + qw * ty + (qz * tx - qx * tz);
  v[2] = z + qw * tz + (qx * ty - qy * tx);
  return v;
}

/** The rotation q scaled to w of its angle (shortest arc, same axis). */
export function scaleRotation(q, w) {
  let [x, y, z, qw] = q;
  const n = Math.hypot(x, y, z, qw) || 1;
  x /= n; y /= n; z /= n; qw /= n;
  if (qw < 0) { x = -x; y = -y; z = -z; qw = -qw; }
  const s = Math.hypot(x, y, z);
  if (s < 1e-12) return [0, 0, 0, 1];
  const half = Math.atan2(s, qw) * w;
  const k = Math.sin(half) / s;
  return [x * k, y * k, z * k, Math.cos(half)];
}

/** The gesture g interpolated by weight w, applied to p. w = 1: the full gesture; w = 0: p unchanged. */
export function softTransformPoint(p, g, w, out = [0, 0, 0]) {
  const c = g.pivot || [0, 0, 0], t = g.t || [0, 0, 0], q = g.q || [0, 0, 0, 1], s = g.s || [1, 1, 1];
  if (!(w > 0)) { out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; return out; }
  const ww = w >= 1 ? 1 : w;
  const v = [0, 1, 2].map((k) => (p[k] - c[k]) * (1 + (s[k] - 1) * ww));
  rotate(ww === 1 ? q : scaleRotation(q, ww), v);
  for (let k = 0; k < 3; k++) out[k] = c[k] + ww * t[k] + v[k];
  return out;
}

/** items: [{ spineId, index, p, w }] (positions at gesture start) -> moves for moveSpinePoints. */
export function softGestureMoves(items, g) {
  return items.map((it) => ({ spineId: it.spineId, index: it.index, pos: softTransformPoint(it.p, g, it.w) }));
}
