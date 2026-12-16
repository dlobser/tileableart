// Per-part deformers: bend, twist and flare of the inflated mesh, in PART-LOCAL space (outline in
// the XY plane, front bulging to +Z), applied after inflation and before the part's transform.
//
//   part.deform = {
//     bend:  degrees the part curls over its whole length (+ = the ends come towards +Z, the front)
//     twist: degrees of rotation about the axis over the whole length
//     flare: cross-section scale change along the axis: the section is scaled by 1 + flare at the
//            far (+axis) end of the part and by 1 - flare at the same distance on the other side
//     angle: orientation of the deformer axis in the outline plane, degrees from local +X
//     pivot: [x, y] local point the deformation is anchored at: it does not move, and the surface
//            through it keeps its orientation
//     depth: the pivot's z ("pivot z"): how far in front of (+) or behind (−) the outline plane the
//            axis runs. Bend keeps its length at that depth (in front of it stretches or squeezes),
//            twist turns about it, flare scales about it. Stored beside pivot so pivot stays [x, y].
//   }
//
// The axis runs through `pivot` in direction (cos angle, sin angle). With s = distance along the
// axis from the pivot, t = distance across it (in the plane) and z = depth:
//   flare:  (t, z) *= max(0.02, 1 + flare * s / reach)        reach = farthest the part gets from the pivot along the axis
//   twist:  (t, z) rotated about the axis by twist * s / length
//   bend:   the axis is rolled onto a circle of radius length / bend (radians) curving towards +Z
// in that order, so a bent part carries its flare and twist round the curve. `length` is the
// part's whole extent along the axis, so "bend 90" always means a quarter turn end to end wherever
// the pivot is; moving the pivot only changes which bit stays put.

import { computeNormals } from '../core/mesh.js';

export const DEFORM_DEFAULTS = Object.freeze({ bend: 0, twist: 0, flare: 0, angle: 0, pivot: Object.freeze([0, 0]), depth: 0 });
export const DEFORM_LIMITS = Object.freeze({ bend: 720, twist: 1440, flare: 4 });

const D2R = Math.PI / 180;
const fin = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clampAbs = (v, m) => Math.max(-m, Math.min(m, v));

/** -> a complete deform object, or null when there is nothing to do (absent, junk, or all zero). */
export function normalizeDeform(deform) {
  if (!deform || typeof deform !== 'object') return null;
  const bend = clampAbs(fin(deform.bend), DEFORM_LIMITS.bend);
  const twist = clampAbs(fin(deform.twist), DEFORM_LIMITS.twist);
  const flare = clampAbs(fin(deform.flare), DEFORM_LIMITS.flare);
  const p = Array.isArray(deform.pivot) ? deform.pivot : [0, 0];
  const out = { bend, twist, flare, angle: fin(deform.angle), pivot: [fin(p[0]), fin(p[1])], depth: clampAbs(fin(deform.depth ?? p[2]), 100) };
  return out;
}

/** true when the deform would change the mesh */
export function hasDeform(deform) {
  return !!deform && typeof deform === 'object' && (Math.abs(fin(deform.bend)) > 1e-9 || Math.abs(fin(deform.twist)) > 1e-9 || Math.abs(fin(deform.flare)) > 1e-9);
}

/**
 * The part's extent along the deformer axis, from local positions (flat xyz array) or 2D points:
 * { sMin, sMax, length, reach }  (s measured from the pivot).
 */
export function deformExtent(deform, positions, stride = 3) {
  const d = normalizeDeform(deform) || { ...DEFORM_DEFAULTS, pivot: [0, 0] };
  const ax = Math.cos(d.angle * D2R), ay = Math.sin(d.angle * D2R);
  let sMin = Infinity, sMax = -Infinity;
  if (positions && positions.length && Array.isArray(positions[0])) {
    for (const q of positions) { const s = (q[0] - d.pivot[0]) * ax + (q[1] - d.pivot[1]) * ay; if (s < sMin) sMin = s; if (s > sMax) sMax = s; }
  } else if (positions) {
    for (let i = 0; i + 1 < positions.length; i += stride) { const s = (positions[i] - d.pivot[0]) * ax + (positions[i + 1] - d.pivot[1]) * ay; if (s < sMin) sMin = s; if (s > sMax) sMax = s; }
  }
  if (!(sMax >= sMin)) { sMin = 0; sMax = 0; }
  return { sMin, sMax, length: Math.max(sMax - sMin, 1e-9), reach: Math.max(Math.abs(sMin), Math.abs(sMax), 1e-9) };
}

/**
 * -> fn(x, y, z, out = []) -> out [x', y', z'] mapping a local point through the deform, given the
 * part's extent (from deformExtent on the UNDEFORMED part). Identity when there is nothing to do.
 */
export function makeDeformer(deform, extent) {
  const d = normalizeDeform(deform);
  if (!d || !hasDeform(d)) return (x, y, z, out = []) => { out[0] = x; out[1] = y; out[2] = z; return out; };
  const ax = Math.cos(d.angle * D2R), ay = Math.sin(d.angle * D2R);   // along the axis
  const bx = -ay, by = ax;                                             // across it, in the plane
  const px = d.pivot[0], py = d.pivot[1], pz = d.depth;
  const L = Math.max(extent.length, 1e-9), reach = Math.max(extent.reach, 1e-9);
  const k = (d.bend * D2R) / L;          // curvature (rad / m)
  const tw = (d.twist * D2R) / L;        // twist rate (rad / m)
  const fl = d.flare / reach;
  const bendOn = Math.abs(d.bend) > 1e-9, twistOn = Math.abs(d.twist) > 1e-9, flareOn = Math.abs(d.flare) > 1e-9;
  const R = bendOn ? 1 / k : 0;
  return (x, y, z, out = []) => {
    const dx = x - px, dy = y - py;
    let s = dx * ax + dy * ay, t = dx * bx + dy * by, w = z - pz;
    if (flareOn) { const f = Math.max(0.02, 1 + fl * s); t *= f; w *= f; }
    if (twistOn) { const a = tw * s, c = Math.cos(a), sn = Math.sin(a); const t2 = t * c - w * sn; w = t * sn + w * c; t = t2; }
    if (bendOn) { const a = k * s, r = R - w; s = r * Math.sin(a); w = R - r * Math.cos(a); }
    out[0] = px + ax * s + bx * t; out[1] = py + ay * s + by * t; out[2] = w + pz;
    return out;
  };
}

/** Deform a part-local mesh in place (positions; normals recomputed). Returns the mesh. */
export function applyDeform(mesh, deform) {
  if (!mesh || !mesh.positions || !hasDeform(deform)) return mesh;
  const P = mesh.positions;
  const f = makeDeformer(deform, deformExtent(deform, P));
  const o = [0, 0, 0];
  for (let i = 0; i < P.length; i += 3) { f(P[i], P[i + 1], P[i + 2], o); P[i] = o[0]; P[i + 1] = o[1]; P[i + 2] = o[2]; }
  computeNormals(mesh);
  return mesh;
}
