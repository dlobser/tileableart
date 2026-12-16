// "Centre pivot": move a part's pivot (transform.position) to the centre of its shape without
// moving the shape in the world. Pure data helpers (no DOM, no three.js).
//
// A part's outline lives in its local XY plane; the mesh is built from the outline in local space
// and then placed with transform (position, rotation XYZ°, scale). Shifting every outline point by
// −c and adding R·S·c to the position leaves R·S·p + position — the world mesh — unchanged.
// The inflation depth (local Z) can't be centred: the data model always builds the front face on
// the plane z = 0, so only the in-plane centre is used.

import { composeMatrix } from '../src/core/transform.js';
import { bounds, mirrorPartner } from './shapes.js';
import { shiftDeform, hasDeform } from './deformEdit.js';

const round5 = (v) => Math.round(v * 1e5) / 1e5;
/** A pivot within 0.1 mm of the shape centre counts as centred (nudged candidates stay under it). */
export const CENTRED_TOL = 1e-4;

/** True when every control point has a mirror partner across local x = 0 (or sits on it). */
export function isSymmetricX(points, tol) {
  if (!points || points.length < 3) return false;
  for (let i = 0; i < points.length; i++) {
    if (Math.abs(points[i][0]) <= tol) continue;
    if (mirrorPartner(points, i, tol) < 0) return false;
  }
  return true;
}

/**
 * Centre of the outline's shape in local 2D: the bounding box of the resolved (smoothed) curve
 * when `resolve` (teddy.resolveOutline) is given and its bounds differ noticeably from the control
 * points' bounds (Catmull-Rom overshoot), else the control points' bounding box. Symmetric
 * outlines keep x = 0 so the sketch pad's sym axis stays on the shape's axis. Rounded to 0.01 mm.
 */
export function outlineCentre(outline, resolve = null) {
  const pts = (outline && outline.points) || [];
  if (pts.length < 3) return null;
  const b = bounds(pts);
  const diag = Math.hypot(b.maxX - b.minX, b.maxY - b.minY) || 1e-3;
  let bb = b;
  if (typeof resolve === 'function' && outline.smooth !== false) {
    try {
      const curve = resolve(outline, { edgeLen: Math.max(1e-4, diag / 400), jitter: 0 });
      if (Array.isArray(curve) && curve.length >= 3) {
        const cb = bounds(curve);
        const d = Math.max(Math.abs(cb.minX - b.minX), Math.abs(cb.maxX - b.maxX), Math.abs(cb.minY - b.minY), Math.abs(cb.maxY - b.maxY));
        if (d > diag * 0.005) bb = cb;
      }
    } catch { /* control-point bounds */ }
  }
  let cx = (bb.minX + bb.maxX) / 2;
  const cy = (bb.minY + bb.maxY) / 2;
  if (isSymmetricX(pts, diag * 1e-4)) cx = 0;
  return [round5(cx), round5(cy)];
}

/**
 * Shift an outline by −c and move the pivot by R·S·c (exact affine bookkeeping, no rounding).
 * A bend / twist / flare deformer's own pivot (part.deform.pivot, in the same local plane) moves
 * by −c too: the deformer only sees positions relative to it, so the bent shape is unchanged.
 */
function shifted(part, cx, cy) {
  const t = part.transform || {};
  const M = composeMatrix(t);
  const p = t.position || [0, 0, 0];
  const out = {
    shift: [cx, cy],
    points: part.outline.points.map((q) => [q[0] - cx, q[1] - cy]),
    position: [p[0] + M[0] * cx + M[4] * cy, p[1] + M[1] * cx + M[5] * cy, p[2] + M[2] * cx + M[6] * cy],
  };
  if (part.deform && typeof part.deform === 'object') out.deform = shiftDeform(part.deform, cx, cy);
  return out;
}

/** a (local mesh of the original outline) == b (local mesh of the outline shifted by −c) + c ? (rel: tolerance relative to the mesh size) */
function sameShifted(a, b, cx, cy, rel = 1e-7) {
  const A = a && a.positions, B = b && b.positions;
  if (!A || !B || A.length !== B.length) return false;
  let s = 1e-9;
  for (let i = 0; i < A.length; i++) { const v = Math.abs(A[i]); if (v > s) s = v; }
  const tol = s * rel;
  for (let i = 0; i < A.length; i += 3) {
    if (Math.abs(A[i] - (B[i] + cx)) > tol || Math.abs(A[i + 1] - (B[i + 1] + cy)) > tol || Math.abs(A[i + 2] - B[i + 2]) > tol) return false;
  }
  return true;
}

/**
 * -> { points, position, shift: [cx, cy], exact } for a part whose pivot is not at its shape
 * centre yet, or null when it already is (within CENTRED_TOL, so a second press is a no-op even
 * after a nudged centre was used). Points / position are not rounded.
 *
 * Shifting is exact maths, but Teddy's triangulation is sensitive to floating-point ties
 * (cocircular points of symmetric outlines, samples right on a threshold), so a shifted outline
 * can occasionally tessellate differently. With `inflate` (teddy.inflateOutline) and `rng`
 * (() => the part's RNG) the result is verified: the original and the shifted outline are both
 * inflated and compared; if they differ, nearby centres (±0.01…0.08 mm) are tried. exact: true = the built mesh is unchanged (1e-7 relative), false = no candidate gave
 * an identical tessellation (the plain centre is used: same outline, re-rolled interior),
 * null = not verified (no inflater, or past `deadline` = performance.now() limit).
 *
 * A bent / twisted / flared part (part.deform) also gets `deform` (its pivot shifted by −c). The
 * tessellation check is always on the flat inflations (1e-7, as above). With `deform`
 * (teddy.applyDeform) the DEFORMED meshes, i.e. what actually gets built, are compared as well, at
 * 1e-5 relative: the deformer is shift-invariant in exact maths, but its sin / cos of float32
 * positions amplify the last-bit differences of the shifted coordinates.
 */
export function centrePivotData(part, { resolve = null, inflate = null, rng = null, deadline = Infinity, deform = null } = {}) {
  if (!part || !part.outline) return null;
  const c = outlineCentre(part.outline, resolve);
  if (!c || (Math.abs(c[0]) < CENTRED_TOL && Math.abs(c[1]) < CENTRED_TOL)) return null;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  if (typeof inflate !== 'function' || typeof rng !== 'function' || now() > deadline) return { ...shifted(part, c[0], c[1]), exact: null };
  const bent = typeof deform === 'function' && hasDeform(part.deform);
  const bend = (m, d) => (bent && m ? deform({ positions: m.positions.slice(), indices: m.indices }, d) : null);
  let a, aBent = null;
  try { a = inflate(part.outline, part.inflate || {}, rng()); aBent = bend(a, part.deform); } catch { return { ...shifted(part, c[0], c[1]), exact: null }; }
  const cands = [c];
  for (const d of [1, -1, 2, -2, 3, -3, 5, -5, 8, -8]) cands.push([round5(c[0] + d * 1e-5), round5(c[1] + d * 1e-5)], [round5(c[0] - d * 1e-5), round5(c[1] + d * 1e-5)]);
  for (const [cx, cy] of cands) {
    if (now() > deadline) return { ...shifted(part, c[0], c[1]), exact: null };
    const s = shifted(part, cx, cy);
    let b = null;
    try { b = inflate({ ...part.outline, points: s.points }, part.inflate || {}, rng()); } catch { b = null; }
    if (!sameShifted(a, b, cx, cy)) continue;
    if (bent) {
      let bBent = null;
      try { bBent = bend(b, s.deform); } catch { bBent = null; }
      if (!sameShifted(aBent, bBent, cx, cy, 1e-5)) return { ...s, exact: false }; // same tessellation, different bend: should not happen
    }
    return { ...s, exact: true };
  }
  return { ...shifted(part, c[0], c[1]), exact: false };
}
