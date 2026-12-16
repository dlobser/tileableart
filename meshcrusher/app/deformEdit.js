// Editor-side helpers for a part's bend / twist / flare deformer (part.deform, see
// src/teddy/deform.js). Pure data (no DOM, no three.js), so node tests can use them.
//
// The deformer lives in the part's LOCAL outline plane: an axis through `pivot` at `angle`
// degrees from local +X. Everything that moves or reflects the outline in that plane has to move
// the deformer with it, or the built shape changes:
//   - centre pivot shifts the outline by −c        -> shiftDeform(d, c)
//   - mirror flips local X (x -> −x)               -> mirrorDeform(d)
//   - moving / rotating / scaling ALL the points   -> transformDeform(d, affine)
// A reflection (determinant < 0) turns the twist the other way round; bend and flare are
// symmetric about the axis and keep their sign.

import { normalizeDeform, hasDeform, deformExtent, makeDeformer, DEFORM_DEFAULTS, DEFORM_LIMITS } from '../src/teddy/deform.js';

export { normalizeDeform, hasDeform, deformExtent, makeDeformer, DEFORM_DEFAULTS, DEFORM_LIMITS };

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const r5 = (v) => Math.round(v * 1e5) / 1e5;
const r3 = (v) => Math.round(v * 1e3) / 1e3;
/** Angle in degrees wrapped to (−180, 180]. */
export function wrapAngle(a) {
  if (a > -180 && a <= 180) return a === 0 ? 0 : a; // in range: untouched (no float noise)
  const x = ((((a + 180) % 360) + 360) % 360) - 180;
  return x === -180 ? 180 : x === 0 ? 0 : x; // no −0
}

/** Bounding-box centre of 2D points (or null). */
function boxCentre(points) {
  if (!points || !points.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  return [(x0 + x1) / 2, (y0 + y1) / 2];
}

/**
 * Direction of the outline's longest extent: the major axis of the polygon's area (second
 * moments), in degrees within (−90, 90]. A circle / square has no preferred direction: 0.
 */
export function principalAngle(points) {
  const n = points ? points.length : 0;
  if (n < 2) return 0;
  let A = 0, Cx = 0, Cy = 0, Sxx = 0, Syy = 0, Sxy = 0;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = points[i], [x1, y1] = points[(i + 1) % n];
    const c = x0 * y1 - x1 * y0;
    A += c; Cx += (x0 + x1) * c; Cy += (y0 + y1) * c;
    Sxx += (x0 * x0 + x0 * x1 + x1 * x1) * c;
    Syy += (y0 * y0 + y0 * y1 + y1 * y1) * c;
    Sxy += (x0 * y1 + 2 * x0 * y0 + 2 * x1 * y1 + x1 * y0) * c;
  }
  let cxx, cyy, cxy;
  if (Math.abs(A) > 1e-12) {
    A /= 2; Cx /= 6 * A; Cy /= 6 * A;
    cxx = Sxx / 12 / A - Cx * Cx; cyy = Syy / 12 / A - Cy * Cy; cxy = Sxy / 24 / A - Cx * Cy;
  } else {
    // degenerate (a line): covariance of the points
    let mx = 0, my = 0;
    for (const p of points) { mx += p[0]; my += p[1]; }
    mx /= n; my /= n;
    cxx = 0; cyy = 0; cxy = 0;
    for (const p of points) { const dx = p[0] - mx, dy = p[1] - my; cxx += dx * dx; cyy += dy * dy; cxy += dx * dy; }
  }
  const scale = Math.abs(cxx) + Math.abs(cyy) || 1;
  if (Math.abs(cxx - cyy) / scale < 1e-6 && Math.abs(cxy) / scale < 1e-6) return 0;
  let a = 0.5 * Math.atan2(2 * cxy, cxx - cyy) * R2D;
  if (a <= -90) a += 180;
  if (a > 90) a -= 180;
  return r3(a) || 0;
}

/**
 * The deformer a never-deformed part starts from when the user first touches a deform control:
 * nothing bent, the axis along the outline's length, the pivot in the middle of the outline.
 */
export function autoDeform(part) {
  const pts = (part && part.outline && part.outline.points) || [];
  const c = boxCentre(pts) || [0, 0];
  return { bend: 0, twist: 0, flare: 0, angle: Math.round(principalAngle(pts) * 10) / 10, pivot: [r5(c[0]), r5(c[1])] };
}

/** The part's deform (normalised), or the one it would start from (autoDeform). */
export function effectiveDeform(part) {
  return (part && normalizeDeform(part.deform)) || autoDeform(part);
}

/** Deform for an outline shifted by −(cx, cy) (centre pivot): the pivot moves with it. */
export function shiftDeform(deform, cx, cy) {
  const d = normalizeDeform(deform);
  if (!d) return null;
  return { ...d, pivot: [d.pivot[0] - cx, d.pivot[1] - cy] };
}

/**
 * Deform for an outline mapped by the 2D affine x' = a·x + c·y + e, y' = b·x + d·y + f.
 * The pivot is mapped, the axis direction is mapped by the linear part, and a reflection
 * (det < 0) negates the twist. Pivot rounded to 0.01 mm, angle to 0.001°.
 */
export function transformDeform(deform, m) {
  const d = normalizeDeform(deform);
  if (!d) return null;
  const { a = 1, b = 0, c = 0, d: dd = 1, e = 0, f = 0 } = m || {};
  const [px, py] = d.pivot;
  const ax = Math.cos(d.angle * D2R), ay = Math.sin(d.angle * D2R);
  const nx = a * ax + c * ay, ny = b * ax + dd * ay;
  const det = a * dd - b * c;
  const angle = Math.hypot(nx, ny) > 1e-12 ? wrapAngle(r3(Math.atan2(ny, nx) * R2D)) : d.angle;
  return {
    ...d,
    angle,
    twist: det < 0 ? (d.twist ? -d.twist : 0) : d.twist,
    pivot: [r5(a * px + c * py + e), r5(b * px + dd * py + f)],
  };
}

/** Deform of a part mirrored in local X (x -> −x), as mirrorPartData does. */
export function mirrorDeform(deform) {
  const d = normalizeDeform(deform);
  if (!d) return null;
  // exact (no rounding beyond what the angle needs): pivot.x negated, axis (cos, sin) -> (−cos, sin)
  return { ...d, angle: wrapAngle(180 - d.angle), twist: d.twist ? -d.twist : 0, pivot: [d.pivot[0] ? -d.pivot[0] : 0, d.pivot[1]] };
}

/**
 * Axis of a deform over a set of 2D points (the resolved outline): unit direction, extent along
 * it from the pivot (sMin ≤ 0 ≤ sMax usually) and the two end points on the axis line.
 */
export function axisInfo(deform, points) {
  const d = normalizeDeform(deform) || { ...DEFORM_DEFAULTS, pivot: [0, 0] };
  const ax = Math.cos(d.angle * D2R), ay = Math.sin(d.angle * D2R);
  const ext = deformExtent(d, points && points.length ? points : [d.pivot]);
  const [px, py] = d.pivot;
  return {
    dir: [ax, ay],
    sMin: ext.sMin, sMax: ext.sMax, length: ext.length,
    start: [px + ax * ext.sMin, py + ay * ext.sMin],
    end: [px + ax * ext.sMax, py + ay * ext.sMax],
  };
}

/** Pivot moved along the axis to the part's start (−axis end) or end (+axis end). */
export function pivotToEnd(deform, points, which) {
  const d = normalizeDeform(deform);
  if (!d) return null;
  const info = axisInfo(d, points);
  const q = which === 'start' ? info.start : info.end;
  return { ...d, pivot: [r5(q[0]), r5(q[1])] };
}

/**
 * Honest warnings for a part's deform. flat: { zMin, zMax } of the UNDEFORMED inflation (front
 * +Z, back −Z) when known; points: the resolved outline (2D). Returns [{ kind, text }].
 */
export function deformWarnings(part, { flat = null, points = null } = {}) {
  const d = part && normalizeDeform(part.deform);
  const out = [];
  if (!d || !hasDeform(d)) return out;
  const pts = points && points.length >= 3 ? points : (part.outline && part.outline.points) || [];
  const ext = deformExtent(d, pts);
  const L = ext.length;
  const fmt = (m) => (Math.abs(m) < 0.01 ? `${(m * 1000).toFixed(1)} mm` : Math.abs(m) < 1 ? `${(m * 100).toFixed(1)} cm` : `${m.toFixed(2)} m`);
  const bendRad = Math.abs(d.bend) * D2R;
  if (bendRad > 1e-6 && flat && Number.isFinite(flat.zMax) && Number.isFinite(flat.zMin)) {
    const R = L / bendRad;
    // the inside of the bend is the +Z side for a positive bend; flare can thicken the section
    const thick = (d.bend > 0 ? Math.max(0, flat.zMax) : Math.max(0, -flat.zMin)) * (1 + Math.max(0, Math.abs(d.flare)));
    if (thick > R) out.push({ kind: 'fold', text: `The inside of the bend folds through itself: bend radius ${fmt(R)} is less than the part's thickness on that side (${fmt(thick)}). Bend less, make the part longer along the axis, or thinner (Inflate: puff / max thick).` });
  }
  const e = part.inflate && Number.isFinite(part.inflate.edgeLen) ? part.inflate.edgeLen : null;
  if (e && L > 1e-6) {
    const perEdge = Math.max(bendRad, Math.abs(d.twist) * D2R) * e / L * R2D;
    if (perEdge > 12) {
      const want = Math.max(0.002, (10 / perEdge) * e);
      out.push({ kind: 'facets', text: `Coarse for this much bend / twist: about ${Math.round(perEdge)}° per mesh edge, so it bends in visible facets. Lower "resample spacing" (Outline section) to about ${fmt(want)} or less.` });
    }
  }
  return out;
}

export const DEFORM_RANGES = Object.freeze({ bend: [-360, 360], twist: [-720, 720], flare: [-1, 2], angle: [-180, 180] });
