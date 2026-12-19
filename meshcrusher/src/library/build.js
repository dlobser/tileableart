// Part factories for MeshCrusher generators. They hide the transform maths: you say "a board of
// w x d x t whose top is at y", "a rod from A to B", "a box spanning this world AABB facing +z",
// and get Part objects (see ARCHITECTURE.md) back.
//
// Conventions: meters, Y up, right-handed, furniture front faces +Z, sits on y = 0.
// Every factory takes ONE options object. Common options on every factory:
//   color, color2, group, merge, op, blend, name,
//   rng + wobble (relative outline imperfection, see outlines.wobble; no rng -> no wobble),
//   puff, edgeLen, jitter (inflate overrides).
// Use makeKit(rng, defaults) to bind rng / wobble / group / colour defaults once.
//
// Orientation model: a part is a 2D outline in its local XY plane; local +Z is the "front"
// (bulge direction). We build each part from a frame (u, v, n = u x v) in world space and
// convert to the contract's Euler XYZ degrees with eulerFromBasis().

import { composeMatrix, multiplyMatrices } from '../core/transform.js';
import { hexToRgb, rgbToHex, rgbToHsl, hslToRgb } from '../core/color.js';
import * as OL from './outlines.js';

const D2R = Math.PI / 180, R2D = 180 / Math.PI;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------------------------------------------------------------------------------------------
// Vectors
// ---------------------------------------------------------------------------------------------
export const vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const vscale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vcross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const vlen = (a) => Math.hypot(a[0], a[1], a[2]);
export const vnorm = (a) => { const l = vlen(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
export const vlerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
/** Rotate about world Y by deg (right-handed: +90 maps +X to -Z). */
export function rotY(v, deg) {
  const c = Math.cos(deg * D2R), s = Math.sin(deg * D2R);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
}
/** Rodrigues rotation of v about unit axis k by deg. */
export function rotAxis(v, k, deg) {
  const a = deg * D2R, c = Math.cos(a), s = Math.sin(a);
  const kv = vcross(k, v), kd = vdot(k, v);
  return [v[0] * c + kv[0] * s + k[0] * kd * (1 - c), v[1] * c + kv[1] * s + k[1] * kd * (1 - c), v[2] * c + kv[2] * s + k[2] * kd * (1 - c)];
}

export const X = [1, 0, 0], Y = [0, 1, 0], Z = [0, 0, 1];
const DIRS = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1], up: [0, 1, 0], down: [0, -1, 0] };
/** '+x' | '-z' | 'up' | [x,y,z] -> unit vector */
export function dir(f) {
  if (Array.isArray(f)) return vnorm(f);
  return DIRS[f] || [0, 0, 1];
}

// ---------------------------------------------------------------------------------------------
// Frames <-> Euler XYZ (three.js convention, degrees)
// ---------------------------------------------------------------------------------------------

/** Euler XYZ (deg) of the rotation whose columns are u, v, n (local X, Y, Z in world). */
export function eulerFromBasis(u, v, n = vcross(u, v)) {
  const m13 = n[0], m23 = n[1], m33 = n[2], m12 = v[0], m11 = u[0], m32 = v[2], m22 = v[1];
  const y = Math.asin(clamp(m13, -1, 1));
  let x, z;
  if (Math.abs(m13) < 0.9999999) { x = Math.atan2(-m23, m33); z = Math.atan2(-m12, m11); }
  else { x = Math.atan2(m32, m22); z = 0; }
  return [x * R2D, y * R2D, z * R2D];
}

/** Orthonormal frame with u along `u`, v as close as possible to `v`. */
export function orthoFrame(u, v) {
  u = vnorm(u);
  let w = vsub(v, vscale(u, vdot(v, u)));
  if (vlen(w) < 1e-6) w = Math.abs(u[1]) < 0.9 ? vsub(Y, vscale(u, u[1])) : vsub(Z, vscale(u, u[2]));
  w = vnorm(w);
  return { u, v: w, n: vcross(u, w) };
}

/** Frame whose normal is n and whose v is as close as possible to `up` (default world Y). */
export function frameFromNormal(n, up = Y) {
  n = vnorm(n);
  let v = vsub(up, vscale(n, vdot(up, n)));
  if (vlen(v) < 1e-6) v = n[1] > 0 ? [0, 0, -1] : [0, 0, -1];
  v = vnorm(v);
  const u = vcross(v, n);
  return { u, v, n };
}

/** Any unit vector perpendicular to a. */
export function perpendicular(a, hint = Z) {
  a = vnorm(a);
  let p = vcross(a, hint);
  if (vlen(p) < 1e-4) p = vcross(a, Math.abs(a[0]) < 0.9 ? X : Y);
  return vnorm(p);
}

export function transformFromFrame(origin, u, v) {
  const f = orthoFrame(u, v);
  return { position: [origin[0], origin[1], origin[2]], rotation: eulerFromBasis(f.u, f.v, f.n), scale: [1, 1, 1] };
}

// ---------------------------------------------------------------------------------------------
// Base part
// ---------------------------------------------------------------------------------------------

/** Default boundary edge length so small outlines still get enough points. */
export function autoEdgeLen(outline) {
  const b = OL.bbox(outline.points);
  const per = OL.perimeter(outline.points);
  return clamp(Math.min(Math.min(b.w, b.h) / 4, per / 22), 0.003, 0.035);
}

function prepOutline(outline, o) {
  let ol = outline;
  if (o.rng && o.wobble > 0 && o.wobbleOff !== true) ol = OL.wobble(ol, o.wobble, o.rng, o.wobbleOpts || {});
  return OL.sanitize(ol);
}

/**
 * The one primitive every factory ends in.
 * o: { outline (local XY), origin [x,y,z], u, v (world dirs of local X / Y),
 *      inflate {...}, color, color2, group, merge, op, blend, name, rng, wobble }
 */
export function makePart(o) {
  const outline = o.prepped ? o.outline : prepOutline(o.outline, o);
  const inf = o.inflate || {};
  const part = {
    id: null,
    name: o.name || 'part',
    outline,
    transform: transformFromFrame(o.origin || [0, 0, 0], o.u || X, o.v || Y),
    inflate: {
      puff: o.puff ?? inf.puff ?? 1,
      maxThickness: inf.maxThickness ?? null,
      back: inf.back === 'flat' ? 'flat' : 'mirror',
      extrude: Math.max(0, inf.extrude || 0),
      edgeLen: o.edgeLen ?? inf.edgeLen ?? autoEdgeLen(outline),
      jitter: o.jitter ?? inf.jitter ?? 0.3,
    },
    color: o.color || '#a08060',
    color2: o.color2 || null,
    op: o.op === 'subtract' ? 'subtract' : 'add',
    group: o.group || 'main',
    merge: o.merge !== false,
    blend: o.blend ?? null,
  };
  // soft carve: a subtract part that keeps its own (large) blend instead of the crisp default,
  // so it puckers the surface toward it (button tufting) rather than drilling a hole
  if (part.op === 'subtract' && o.carveBlend != null) part.carveBlend = o.carveBlend;
  // bend / twist / flare in part-local space: { bend, twist, flare, angle, pivot: [x, y] }
  if (o.deform && typeof o.deform === 'object') part.deform = { ...o.deform };
  // fine detail (see README): fused at its own finer voxel when the group's grid is coarser
  if (o.detail === true) {
    part.detail = true;
    if (Number.isFinite(o.detailVoxel) && o.detailVoxel > 0) part.detailVoxel = o.detailVoxel;
  }
  return part;
}

// ---------------------------------------------------------------------------------------------
// Oriented solids
// ---------------------------------------------------------------------------------------------

function autoFront(outline, depth) {
  const b = OL.bbox(outline.points);
  return Math.min(0.35 * depth, 0.18 * Math.min(b.w, b.h), 0.025);
}

/**
 * Flat-backed solid: outline (local u/v coords) on the back plane through `back` (the point that
 * local (0,0) maps to), extruded `depth` along unit normal n (front side), with a soft puffy
 * front of height `front`. up: world hint for local +Y.
 */
export function solid(o) {
  const fr = o.u ? orthoFrame(o.u, o.v || vcross(o.n, o.u)) : frameFromNormal(dir(o.n || '+z'), o.up || Y);
  const outline = prepOutline(o.outline, o);
  const depth = Math.max(o.depth ?? 0.02, 0.001);
  const f = clamp(o.front ?? autoFront(outline, depth), 0.0005, depth * 0.95);
  const extrude = depth - f;
  const origin = vadd(o.back || [0, 0, 0], vscale(fr.n, extrude));
  return makePart({ ...o, outline, prepped: true, origin, u: fr.u, v: fr.v, inflate: { back: 'flat', extrude, maxThickness: f, puff: o.puff ?? 1 } });
}

/**
 * Mirror-inflated "pillow" whose mid-plane passes through `center` with normal n.
 * thickness: total thickness clamp (null -> natural Teddy roundness).
 */
export function pillow(o) {
  const fr = o.u ? orthoFrame(o.u, o.v || vcross(o.n, o.u)) : frameFromNormal(dir(o.n || '+z'), o.up || Y);
  return makePart({ ...o, origin: o.center || [0, 0, 0], u: fr.u, v: fr.v, inflate: { back: 'mirror', maxThickness: o.thickness != null ? o.thickness / 2 : null, puff: o.puff ?? 1 } });
}

// World-aligned helpers: outlines given directly in WORLD coordinates of the two in-plane axes.
//   axis 'x': outline points are (z, y);  axis 'y': (x, z);  axis 'z': (x, y)
function embed(axis, a, b) {
  if (axis === 'x') return [0, b, a];
  if (axis === 'y') return [a, 0, b];
  return [a, b, 0];
}
const AXV = { x: X, y: Y, z: Z };

function worldOutlineToLocal(outline, axis, fr) {
  return OL.mapOutline(outline, ([a, b]) => {
    const P = embed(axis, a, b);
    return [vdot(P, fr.u), vdot(P, fr.v)];
  });
}

/**
 * Flat-back extrusion along a world axis between coordinates `from` and `to`. The front (puffy
 * side) is at `to`. outline in world coords of the other two axes (see above).
 */
export function extrude(o) {
  const axis = o.axis || 'z';
  const sgn = (o.to ?? 0.02) >= (o.from ?? 0) ? 1 : -1;
  const n = vscale(AXV[axis], sgn);
  const fr = frameFromNormal(n, axis === 'y' ? [0, 0, -1] : Y);
  const local = worldOutlineToLocal(o.outline, axis, fr);
  const back = vscale(AXV[axis], o.from ?? 0);
  return solid({ ...o, outline: local, u: fr.u, v: fr.v, n, back, depth: Math.abs((o.to ?? 0.02) - (o.from ?? 0)) });
}

/** Mirror pillow in a world-axis plane at coordinate `at`; outline in world coords (see above). */
export function pillowAxis(o) {
  const axis = o.axis || 'z';
  const n = AXV[axis];
  const fr = frameFromNormal(n, axis === 'y' ? [0, 0, -1] : Y);
  const local = worldOutlineToLocal(o.outline, axis, fr);
  return pillow({ ...o, outline: local, u: fr.u, v: fr.v, n, center: vscale(n, o.at ?? 0) });
}

const facingAxis = (f) => ({ '+x': ['x', 1], '-x': ['x', -1], '+y': ['y', 1], '-y': ['y', -1], '+z': ['z', 1], '-z': ['z', -1] }[f] || ['z', 1]);

/**
 * Box spanning a world AABB, extruded along the facing axis (front = puffy side).
 * min/max: [x,y,z]. corner: rounding radius of the front outline. outlineFn(w,h) -> custom front
 * outline centred on the face (w along the first in-plane axis, h along the second).
 */
export function block(o) {
  const [mn, mx] = [o.min, o.max];
  const [axis, s] = facingAxis(o.facing || '+z');
  const ai = { x: 0, y: 1, z: 2 }[axis];
  const pa = axis === 'x' ? [2, 1] : axis === 'y' ? [0, 2] : [0, 1];
  const w = Math.max(1e-3, mx[pa[0]] - mn[pa[0]]), h = Math.max(1e-3, mx[pa[1]] - mn[pa[1]]);
  const cx = (mx[pa[0]] + mn[pa[0]]) / 2, cy = (mx[pa[1]] + mn[pa[1]]) / 2;
  const corner = o.corner ?? Math.min(0.01, 0.12 * Math.min(w, h));
  let outline = o.outlineFn ? o.outlineFn(w, h) : corner > 0 ? OL.roundedRect(w, h, corner) : OL.rect(w, h);
  outline = OL.translate(outline, cx, cy);
  const from = s > 0 ? mn[ai] : mx[ai], to = s > 0 ? mx[ai] : mn[ai];
  return extrude({ ...o, axis, outline, from, to });
}

/** Horizontal board w (x) x d (z) x t with its top at `top` (or centre at y). Mirror-inflated, rounded rim. */
export function slab(o) {
  const t = o.t ?? 0.03;
  const yc = o.top != null ? o.top - t / 2 : o.y ?? t / 2;
  const x = o.x ?? 0, z = o.z ?? 0;
  let outline = o.outline || OL.roundedRect(o.w ?? 1, o.d ?? 0.6, o.corner ?? Math.min(0.02, 0.1 * Math.min(o.w ?? 1, o.d ?? 0.6)));
  if (o.yaw) outline = OL.rotate(outline, -o.yaw * D2R);
  outline = OL.translate(outline, x, z);
  if (o.flat) return extrude({ ...o, axis: 'y', outline, from: yc - t / 2, to: yc + t / 2 });
  return pillowAxis({ ...o, axis: 'y', outline, at: yc, thickness: t });
}

/** Vertical board w x h x t centred at `center`, facing ('+z','-x',...). Mirror-inflated. */
export function panel(o) {
  const [axis] = facingAxis(o.facing || '+z');
  const c = o.center || [0, (o.h ?? 0.5) / 2, 0];
  const w = o.w ?? 0.5, h = o.h ?? 0.5;
  let outline = o.outline || OL.roundedRect(w, h, o.corner ?? Math.min(0.015, 0.1 * Math.min(w, h)));
  const a = axis === 'x' ? c[2] : axis === 'y' ? c[0] : c[0];
  const b = axis === 'y' ? c[2] : c[1];
  outline = OL.translate(outline, a, b);
  return pillowAxis({ ...o, axis, outline, at: c[{ x: 0, y: 1, z: 2 }[axis]], thickness: o.t ?? 0.02 });
}

/**
 * Box w (across) x h (up) x d (along facing), standing on `base` (bottom centre) or centred on
 * `center`. Flat-backed, puffy front (`front` m). facing: '+z' | '-z' | '+x' | '-x'.
 */
export function box(o) {
  const w = o.w ?? 0.5, h = o.h ?? 0.5, d = o.d ?? 0.5;
  const [axis] = facingAxis(o.facing || '+z');
  const c = o.center || vadd(o.base || [0, 0, 0], [0, h / 2, 0]);
  const half = axis === 'x' ? [d / 2, h / 2, w / 2] : axis === 'y' ? [w / 2, d / 2, h / 2] : [w / 2, h / 2, d / 2];
  return block({ ...o, min: vsub(c, half), max: vadd(c, half), outlineFn: o.outline ? () => o.outline : o.outlineFn });
}

/** Subtractive box (same arguments as block/box). Crisp, flat front. */
export function cavity(o) {
  const args = { ...o, op: 'subtract', front: o.front ?? 0.001, wobble: o.cavityWobble ?? (o.wobble ?? 0) * 0.3, puff: 1 };
  return o.min ? block(args) : box(args);
}

/** Round rod / capsule between two points. t = diameter at `from`, t2 at `to`. caps 'round' | 'flat'. */
export function rod(o) {
  const a = o.from || [0, 0, 0], b = o.to || [0, 1, 0];
  const d = vsub(b, a);
  const L = Math.max(vlen(d), 1e-3);
  const u = vlen(d) > 1e-6 ? vnorm(d) : Y;
  const t = o.t ?? 0.03, t2 = o.t2 ?? t;
  const outline = o.caps === 'flat' ? OL.bar(L, t, t2) : OL.taperedCapsule(L, t, t2);
  const v = o.up ? o.up : perpendicular(u, Math.abs(u[1]) > 0.9 ? Z : Y);
  return makePart({ ...o, outline, origin: vlerp(a, b, 0.5), u, v, inflate: { back: 'mirror', puff: o.puff ?? 1, maxThickness: o.maxThickness ?? null } });
}

/** Square-section beam between two points: w across, d deep (along `face` normal). */
export function beam(o) {
  const a = o.from || [0, 0, 0], b = o.to || [0, 1, 0];
  const L = Math.max(vlen(vsub(b, a)), 1e-3);
  const u = vnorm(vsub(b, a));
  const w = o.w ?? 0.04, d = o.d ?? w;
  let n = o.face ? dir(o.face) : perpendicular(u, Math.abs(u[1]) > 0.9 ? Z : Y);
  n = vnorm(vsub(n, vscale(u, vdot(n, u))));
  if (vlen(n) < 1e-6) n = perpendicular(u);
  const v = vcross(n, u);
  const outline = o.caps === 'round' ? OL.taperedCapsule(L, w, o.w2 ?? w) : OL.bar(L, w, o.w2 ?? w);
  const mid = vlerp(a, b, 0.5);
  return solid({ ...o, outline, u, v, n, back: vsub(mid, vscale(n, d / 2)), depth: d, front: o.front ?? Math.min(d * 0.3, 0.01) });
}

/** Turned-leg / spindle profile generator (half-profile [[r,y]] from y=0..L). */
export function turnedProfile(L, r, rng, { beads = null, foot = true } = {}) {
  const prof = [[r * 0.85, 0]];
  const nb = beads ?? (rng ? rng.int(1, 3) : 2);
  const ys = [];
  for (let i = 0; i < nb; i++) ys.push(rng ? rng.range(0.12, 0.88) : (i + 1) / (nb + 1));
  ys.sort((a, b) => a - b);
  if (foot) prof.push([r * 0.7, L * 0.05], [r * 0.9, L * 0.09]);
  for (const t of ys) {
    const y = t * L, bw = L * 0.03;
    prof.push([r * 0.75, y - bw * 1.5], [r * (rng ? rng.range(1.1, 1.35) : 1.2), y], [r * 0.7, y + bw * 1.5]);
  }
  prof.push([r * 0.95, L * 0.93], [r, L]);
  return prof.sort((a, b) => a[1] - b[1]).filter((p, i, arr) => i === 0 || p[1] - arr[i - 1][1] > L * 0.005);
}

/** Radius of a half-profile [[r, h], ...] at height h (linear between entries, clamped). */
export function profileRadius(prof, h) {
  if (h <= prof[0][1]) return prof[0][0];
  for (let i = 1; i < prof.length; i++) {
    if (h <= prof[i][1]) {
      const [r0, y0] = prof[i - 1], [r1, y1] = prof[i];
      return y1 - y0 > 1e-9 ? r0 + ((r1 - r0) * (h - y0)) / (y1 - y0) : r1;
    }
  }
  return prof[prof.length - 1][0];
}
const maxRadiusOver = (prof, a, b) => {
  let m = Math.max(profileRadius(prof, a), profileRadius(prof, b));
  for (const [r, h] of prof) if (h > a && h < b) m = Math.max(m, r);
  return m;
};

/** Number of fins a solid lathe needs so the rotated silhouettes close into a round body. */
function finCount(maxR, ir) {
  // fin half-thickness m = maxR sin(pi/2N) * 1.7 must stay below ~0.8 of the silhouette inradius
  for (let N = Math.round(clamp(8 + maxR / 0.03, 10, 14)); N <= 18; N++) {
    if (maxR * Math.sin(Math.PI / (2 * N)) * 1.7 <= ir * 0.8) return N;
  }
  return 0;
}

/**
 * Lathe-like solid of revolution from a half-profile [[r, h], ...] (h measured from `base` along
 * `axis`, increasing). Returns Part[] (merged: they must share a merged group).
 *
 * mode 'solid' (default for most forms): `copies` (6..16) rotated copies of the mirrored
 *   silhouette, each clamped to a thin, blunt-edged fin; merged they close into a continuous round
 *   body that follows the profile exactly, plus flat end caps. hollow: { wall, floor = wall,
 *   open: 'top' | 'bottom' | 'both' } carves a matching inside (mugs, pots, shades, buckets).
 * mode 'silhouette': the silhouette Teddy-inflated as-is (`copies` default 2) - tall spindles,
 *   legs, bottles.
 * mode 'stack': a few flat discs, one per near-constant-radius run of the profile (lids, plates,
 *   spools, flanges, stepped bases). Domed tops come from the top disc's front.
 * mode 'auto' picks: tall & narrow -> silhouette, squat -> stack, else solid.
 * Wobble is applied ONCE and shared by every copy / slice so the form stays coherent.
 */
export function lathe(o) {
  const prof = (o.profile || [[0.05, 0], [0.05, 0.2]]).map(([r, h]) => [Math.max(0, r), h]).filter((p, i, a) => i === 0 || p[1] > a[i - 1][1] - 1e-9);
  const axis = vnorm(o.axis ? dir(o.axis) : Y);
  const base = o.base || [0, 0, 0];
  const h0 = prof[0][1], H = prof[prof.length - 1][1] - h0;
  const maxR = Math.max(...prof.map((p) => p[0]), 1e-4);
  const u0 = o.u0 ? vnorm(o.u0) : perpendicular(axis, Math.abs(axis[1]) > 0.9 ? X : Y);
  const nm = o.name || 'lathe';
  let mode = o.mode || 'auto';
  if (mode === 'slices') mode = 'stack';
  // hollow vessels (open top) are gore shells: exact even wall, clean rim, no subtraction
  if (o.hollow && mode !== 'stack' && mode !== 'silhouette') {
    const wall = Math.max(0.002, o.hollow.wall ?? maxR * 0.08);
    const open = o.hollow.open || 'top';
    const floor = open === 'bottom' || open === 'both' ? 0 : Math.max(wall, o.hollow.floor ?? wall);
    const mid = prof.map(([r, h], i) => [Math.max(wall * 0.5, r - wall * 0.5), i === 0 && floor ? h + wall * 0.5 : h]);
    return latheShell({ ...o, wall, floor }, mid, axis, base, o.u0 ? vnorm(o.u0) : perpendicular(axis, Math.abs(axis[1]) > 0.9 ? X : Y), nm, o.squash ?? 1);
  }
  const silhouette = OL.fromProfile(prof);
  const ir = OL.inradius(silhouette.points);
  if (mode === 'auto') {
    if (H > maxR * 2 * 0.95 && !o.hollow) mode = 'silhouette';
    else mode = H > maxR * 0.45 ? 'solid' : 'stack';
  }
  const squash = o.squash ?? 1;
  const finScale = (u) => {
    if (squash === 1) return [1, 1, 1];
    const v2 = vcross(axis, u0);
    const c = vdot(u, u0), s = vdot(u, v2);
    return [Math.hypot(c, s * squash), 1, 1];
  };

  if (mode === 'silhouette') {
    // half wobble and little asymmetry: a turned form should not bend like a noodle
    const outline = prepOutline(silhouette, { ...o, wobble: (o.wobble ?? 0) * 0.5, wobbleOpts: { asym: 0.3, ...(o.wobbleOpts || {}) } });
    const copies = Math.max(1, o.copies ?? 2);
    const parts = [];
    for (let i = 0; i < copies; i++) {
      const u = rotAxis(u0, axis, (i * 180) / copies);
      const p = makePart({ ...o, outline, prepped: true, origin: base, u, v: axis, name: nm + (copies > 1 ? `_${i}` : ''), merge: copies > 1 ? true : o.merge, inflate: { back: 'mirror', puff: o.puff ?? 1 } });
      p.transform.scale = finScale(u);
      parts.push(p);
    }
    // Teddy's chordal axis branches at wide flat ends (pinched corners): fill them with discs
    if (o.caps !== false && copies > 1) parts.push(...endCaps(o, prof, axis, base, nm, squash, Math.min(maxR * 0.25, H * 0.12), false));
    return parts;
  }

  if (mode === 'stack') return latheStack(o, prof, axis, base, u0, nm, squash);
  if (mode === 'shell') return latheShell(o, prof, axis, base, u0, nm, squash);
  if (mode === 'solid' && !o.copies) {
    // thick gore shell closed by end discs: follows the profile exactly, soft facets, no flutes
    const wall = clamp(maxR * 0.32, 0.005, 0.06);
    const mid = prof.map(([r, h]) => [Math.max(wall * 0.5, r - wall * 0.5), h]);
    const parts = latheShell({ ...o, wall }, mid, axis, base, u0, nm, squash);
    const ch = Math.min(wall * 1.1, H * 0.3);
    parts.push(...endCaps({ ...o, capMin: 0.15 }, prof, axis, base, nm, squash, ch, false));
    return parts;
  }

  // ---- solid: fins + caps (+ hollow)
  const N = clamp(Math.round(o.copies ?? (finCount(maxR, ir) || 16)), 4, 20);
  const m = maxR * Math.sin(Math.PI / (2 * N)) * 1.7;
  const parts = [];
  const finOutline = prepOutline(silhouette, o);
  const off = o.finOffset ?? 0;
  for (let i = 0; i < N; i++) {
    const u = rotAxis(u0, axis, (i * 180) / N + off);
    const p = makePart({ ...o, outline: finOutline, prepped: true, origin: base, u, v: axis, name: `${nm} fin ${i + 1}`, merge: true, inflate: { back: 'mirror', puff: 3, maxThickness: m }, blend: o.blend });
    p.transform.scale = finScale(u);
    parts.push(p);
  }
  // caps fill the blunt fin ends at flat bottoms / tops
  const hol = o.hollow || null;
  const ch = Math.min(m * 0.8, H * 0.3);
  parts.push(...endCaps(o, prof, axis, base, nm, squash, ch, hol && ['top', 'both'].includes(hol.open || 'top')));
  if (hol) parts.push(...latheHollow(o, prof, 'solid', N, off, ch));
  return parts;
}

/** Flat discs filling the ends of a lathe's silhouette (bottom always flat, top domed unless open). */
function endCaps(o, prof, axis, base, nm, squash, ch, openTop) {
  const h0 = prof[0][1], top = prof[prof.length - 1][1];
  const maxR = Math.max(...prof.map((p) => p[0]), 1e-4);
  const fr = frameFromNormal(axis, Math.abs(axis[1]) > 0.9 ? [0, 0, -1] : Y);
  const capWob = (o.wobble ?? 0) * 0.5;
  const parts = [];
  const capMin = o.capMin ?? 0.25;
  if (prof[0][0] > maxR * capMin) {
    const rb = maxRadiusOver(prof, h0, h0 + ch) * 0.99;
    parts.push(solid({ ...o, wobble: capWob, outline: OL.ellipse(rb, rb * squash), u: fr.u, v: fr.v, n: axis, back: vadd(base, vscale(axis, h0)), depth: ch, front: ch * 0.25, name: nm + ' base cap', merge: true }));
  }
  if (prof[prof.length - 1][0] > maxR * capMin) {
    const rt = maxRadiusOver(prof, top - ch, top) * 0.99;
    parts.push(solid({ ...o, wobble: capWob, outline: OL.ellipse(rt, rt * squash), u: fr.u, v: fr.v, n: axis, back: vadd(base, vscale(axis, top - ch)), depth: ch, front: openTop ? ch * 0.08 : Math.min(ch * 0.5, o.topFront ?? ch), name: nm + ' top cap', merge: true }));
  }
  return parts;
}

/** Subtractive inside of a hollow lathe (same mode / fin layout as the outside). */
function latheHollow(o, prof, mode, N, off, ext) {
  const hol = o.hollow;
  const open = hol.open || 'top';
  const h0 = prof[0][1], top = prof[prof.length - 1][1];
  const maxR = Math.max(...prof.map((p) => p[0]), 1e-4);
  const wall = Math.max(0.002, hol.wall ?? maxR * 0.08);
  const floor = hol.floor ?? wall;
  const lo = open === 'bottom' || open === 'both' ? h0 - ext * 2 - 0.01 : h0 + floor;
  const hi = open === 'top' || open === 'both' ? top + ext * 2 + 0.01 : top - floor;
  const inner = [];
  const samples = [lo, ...prof.map((p) => p[1]).filter((h) => h > lo + 1e-6 && h < hi - 1e-6), hi];
  for (const h of samples) inner.push([Math.max(wall * 0.5, profileRadius(prof, h) - wall), h]);
  return lathe({ ...o, hollow: null, profile: inner, mode, copies: N, finOffset: off, op: 'subtract', wobble: 0, name: (o.name || 'lathe') + ' inside', blend: undefined, topFront: undefined, stackTol: 0.06 });
}

/**
 * Thin open shell of revolution (lamp shades, buckets, tubs, bowls, basket walls) built from
 * gores: S flat trapezoid panels of thickness `wall` per profile segment, tangent to the surface
 * and overlapping their neighbours. Exact, even wall thickness; nothing is subtracted. The profile
 * is the MID-surface of the wall. `floor`: optional bottom disc thickness (closed bottom).
 */
function latheShell(o, prof, axis, base, u0, nm, squash) {
  const wall = Math.max(0.002, o.wall ?? 0.008);
  const maxR = Math.max(...prof.map((p) => p[0]), 1e-4);
  const S = clamp(Math.round(o.gores ?? 2 * Math.PI * maxR / 0.036), 12, 18);
  const v0 = vcross(axis, u0);
  // merge nearly-collinear profile segments (fewer panels) - keep at most 4 segments
  let pts = prof.slice();
  while (pts.length > (o.maxSegments ?? 3) + 1) {
    let bi = 1, bv = Infinity;
    for (let i = 1; i < pts.length - 1; i++) {
      const [a, b, c] = [pts[i - 1], pts[i], pts[i + 1]];
      const v = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
      if (v < bv) { bv = v; bi = i; }
    }
    pts.splice(bi, 1);
  }
  const parts = [];
  const tanHalf = Math.tan(Math.PI / S);
  const wob = (o.wobble ?? 0) * 0.6;
  for (let si = 0; si < pts.length - 1; si++) {
    const [r0, h0] = pts[si], [r1, h1] = pts[si + 1];
    const L = Math.hypot(r1 - r0, h1 - h0);
    if (L < 1e-5) continue;
    const ext = Math.min(wall * 0.6, L * 0.2);
    const sl = [(r1 - r0) / L, (h1 - h0) / L]; // slant in (radial, axial)
    for (let j = 0; j < S; j++) {
      const th = (2 * Math.PI * (j + (o.goreOffset ?? 0.5))) / S;
      const er0 = vadd(vscale(u0, Math.cos(th)), vscale(v0, Math.sin(th) * squash));
      const er = vnorm(er0);
      const et = vnorm(vcross(axis, er));
      const sv = vnorm(vadd(vscale(er, sl[0]), vscale(axis, sl[1])));
      let n = vcross(et, sv);
      let u = et;
      if (vdot(n, er) < 0) { n = vscale(n, -1); u = vscale(et, -1); }
      const rs = Math.hypot(Math.cos(th), Math.sin(th) * squash);
      const w0 = (r0 * rs + wall * 0.5) * tanHalf * 1.22 + wall * 0.3, w1 = (r1 * rs + wall * 0.5) * tanHalf * 1.22 + wall * 0.3;
      const ol = { points: [[-w0, -ext], [w0, -ext], [w1, L + ext], [-w1, L + ext]], smooth: true, sharp: [0, 1, 2, 3] };
      const mid = vadd(base, vadd(vscale(er, r0 * rs), vscale(axis, h0)));
      parts.push(solid({ ...o, wobble: wob, outline: ol, u, v: sv, n, back: vadd(mid, vscale(n, -wall / 2)), depth: wall, front: wall * 0.35, edgeLen: clamp(Math.min(Math.max(w0, w1) * 0.7, L / 3, wall * 1.5), 0.004, 0.02), name: `${nm} gore ${si + 1}.${j + 1}`, merge: true }));
    }
  }
  if (o.floor) {
    const [rb, hb] = prof[0];
    parts.push(solid({ ...o, wobble: wob, outline: OL.ellipse(rb + wall * 0.45, (rb + wall * 0.45) * squash, 12), u: u0, v: v0, n: axis, back: vadd(base, vscale(axis, hb - wall * 0.5)), depth: o.floor, front: Math.min(o.floor * 0.3, 0.004), name: nm + ' floor', merge: true }));
  }
  return parts;
}

/** Stack of flat discs, one per near-constant-radius run of the profile (see lathe). */
function latheStack(o, prof, axis, base, u0, nm, squash) {
  const h0 = prof[0][1], H = prof[prof.length - 1][1] - h0;
  const maxR = Math.max(...prof.map((p) => p[0]), 1e-4);
  const tol = maxR * (o.stackTol ?? 0.1);
  // split heights: every profile vertex, plus subdivisions of steep radius changes
  const cuts = [h0];
  for (let i = 1; i < prof.length; i++) {
    const [ra, ya] = prof[i - 1], [rb, yb] = prof[i];
    const k = Math.min(6, Math.ceil(Math.abs(rb - ra) / tol));
    for (let j = 1; j <= k; j++) cuts.push(ya + ((yb - ya) * j) / k);
  }
  // merge consecutive intervals whose radius stays within tol
  const runs = [];
  for (let i = 1; i < cuts.length; i++) {
    const a = cuts[i - 1], b = cuts[i];
    if (b - a < 1e-6) continue;
    const r = maxRadiusOver(prof, a, b);
    const last = runs[runs.length - 1];
    if (last && Math.abs(last.r - r) <= tol && Math.abs(last.rMin - Math.min(profileRadius(prof, a), profileRadius(prof, b))) <= tol * 1.5) { last.b = b; last.r = Math.max(last.r, r); continue; }
    runs.push({ a, b, r, rMin: Math.min(profileRadius(prof, a), profileRadius(prof, b)) });
  }
  const capped = runs.slice(0, o.maxSlices ?? 8);
  if (capped.length < runs.length) capped[capped.length - 1].b = runs[runs.length - 1].b;
  const fr = { u: u0, v: vcross(axis, u0), n: axis };
  // ONE shared wobble for every disc: wobble a unit circle once, then scale it per slice
  let unit = OL.ellipse(1, squash, 16);
  if (o.rng && (o.wobble ?? 0) > 0) unit = OL.wobble(unit, o.wobble, o.rng);
  const parts = [];
  capped.forEach((run, i) => {
    if (run.r < 0.0008) return;
    const topRun = i === capped.length - 1;
    const below = i > 0 ? capped[i - 1] : null;
    const ov = below ? Math.min((run.b - run.a) * 0.5, (below.b - below.a) * 0.5) : 0;
    const a = run.a - ov;
    const depth = run.b - a;
    // a run that narrows to its top (dome / taper) gets a puffy front following the profile
    const rTop = profileRadius(prof, run.b);
    let front;
    if (topRun) {
      let y = run.b;
      for (const [r, h] of prof) if (h >= run.a && r < run.r * 0.92) { y = Math.min(y, h); }
      const domeH = clamp(run.b - Math.max(run.a, y - (run.b - run.a) * 0.15), 0.0006, depth * 0.95);
      front = o.topFront != null ? clamp(o.topFront, 0.0006, depth * 0.95) : rTop < run.r * 0.7 ? domeH : Math.min(depth * 0.3, run.r * 0.15, 0.006);
    } else front = Math.min(depth * 0.25, 0.004);
    const puff = topRun && rTop < run.r * 0.7 ? clamp((front * 1.6) / run.r, 0.04, 1) : 1;
    parts.push(solid({
      ...o, puff,
      outline: OL.scale(unit, run.r), wobble: 0, prepped: false,
      u: fr.u, v: fr.v, n: fr.n,
      back: vadd(base, vscale(axis, a)), depth, front,
      blend: o.blend ?? Math.max(0.0015, Math.min(0.004, (run.b - run.a) * 0.5)),
      name: capped.length > 1 ? `${nm} ${i + 1}` : nm,
      merge: capped.length > 1 ? true : o.merge,
    }));
  });
  if (!parts.length) parts.push(disc({ ...o, r: maxR, h: Math.max(H, 0.002), base, axis, name: nm }));
  if (o.hollow) parts.push(...latheHollow(o, prof, 'stack', 0, 0, Math.max(0.004, H * 0.2)));
  return parts;
}

/** Cylinder (disc) of radius r (rz for oval) and height h standing on `base` along `axis`. */
export function disc(o) {
  const axis = o.axis ? dir(o.axis) : Y;
  const fr = frameFromNormal(axis, Math.abs(axis[1]) > 0.9 ? [0, 0, -1] : Y);
  const r = o.r ?? 0.05;
  return solid({ ...o, outline: o.outline || OL.ellipse(r, o.rz ?? r), u: fr.u, v: fr.v, n: axis, back: o.base || [0, 0, 0], depth: o.h ?? 0.02 });
}

/**
 * Leg from the floor (y0) up to height h at (x, z). style: 'round' | 'tapered' | 'square' | 'turned'
 * | 'bun'. splay: [dx, dz] offset of the foot relative to the top. Returns Part[].
 */
export function leg(o) {
  const x = o.x ?? 0, z = o.z ?? 0, h = o.h ?? 0.7, y0 = o.y0 ?? 0;
  const t = o.t ?? 0.04;
  const [dx, dz] = o.splay || [0, 0];
  const bot = [x + dx, y0, z + dz], top = [x, y0 + h, z];
  const style = o.style || 'round';
  if (style === 'square') return [beam({ ...o, from: bot, to: top, w: o.t2 ?? t, w2: t, d: t, face: o.face || '+z', name: o.name || 'leg' })];
  if (style === 'turned') {
    const L = vlen(vsub(top, bot));
    return lathe({ ...o, profile: turnedProfile(L, t / 2, o.rng), base: bot, axis: vnorm(vsub(top, bot)), mode: 'silhouette', copies: o.copies ?? 2, name: o.name || 'leg' });
  }
  if (style === 'bun') {
    return lathe({ ...o, profile: [[t * 0.35, 0], [t * 0.55, h * 0.25], [t * 0.6, h * 0.55], [t * 0.45, h * 0.85], [t * 0.4, h]], base: bot, mode: 'slices', slices: 3, name: o.name || 'foot' });
  }
  const t2 = style === 'tapered' ? (o.t2 ?? t * 0.6) : (o.t2 ?? t);
  return [rod({ ...o, from: bot, to: top, t: t2, t2: t, name: o.name || 'leg' })];
}

/**
 * Pillow / cushion: outline (local, default rounded rect w x d) facing n (default up), total
 * thickness, domed (puff) and clipped flat at the thickness.
 */
export function puff(o) {
  const w = o.w ?? 0.5, d = o.d ?? 0.5, th = o.thickness ?? 0.12;
  const outline0 = o.outline || OL.superellipse(w / 2, d / 2, o.squareness ?? 5, 40);
  const outline = prepOutline(outline0, o);
  const ir = OL.inradius(outline.points);
  const pf = o.puff ?? clamp((1.4 * th) / 2 / Math.max(ir, 1e-3), 0.05, 2);
  const n = dir(o.n || 'up');
  const fr = o.u ? orthoFrame(o.u, vcross(n, o.u)) : frameFromNormal(n, Math.abs(n[1]) > 0.9 ? rotY([0, 0, -1], o.yaw || 0) : Y);
  return makePart({ ...o, outline, prepped: true, origin: o.center || [0, th / 2, 0], u: fr.u, v: fr.v, inflate: { back: 'mirror', maxThickness: th / 2, puff: pf } });
}

/**
 * Knob on a surface. at: point on the surface, n: outward normal. style 'dome' | 'mushroom' |
 * 'disc' | 'pointer' | 'ball' | 'tbar'. Returns Part[].
 */
export function knob(o) {
  const n = dir(o.n || '+z');
  const r = o.r ?? 0.015, depth = o.depth ?? r * 1.2;
  const at = o.at || [0, 0, 0];
  const style = o.style || 'dome';
  const nm = o.name || 'knob';
  const base = { ...o, n, wobble: (o.wobble ?? 0) * 0.5, blend: o.blend ?? Math.min(0.004, r * 0.3) };
  if (style === 'mushroom') {
    return [
      solid({ ...base, name: nm + '_stem', outline: OL.ellipse(r * 0.45), back: vsub(at, vscale(n, 0.003)), depth: depth * 0.65 + 0.003, front: r * 0.1 }),
      solid({ ...base, name: nm, outline: OL.ellipse(r), back: vadd(at, vscale(n, depth * 0.5)), depth: depth * 0.5, front: depth * 0.3 }),
    ];
  }
  if (style === 'ball') {
    return [
      solid({ ...base, name: nm + '_stem', outline: OL.ellipse(r * 0.4), back: vsub(at, vscale(n, 0.003)), depth: depth * 0.5, front: r * 0.1 }),
      pillow({ ...base, name: nm, outline: OL.ellipse(r), center: vadd(at, vscale(n, depth - r)), thickness: null }),
    ];
  }
  if (style === 'pointer' || style === 'tbar') {
    const fr = frameFromNormal(n, o.up || Y);
    const ang = (o.angle ?? 0) * D2R;
    const ridge = OL.rotate(OL.roundedRect(r * (style === 'tbar' ? 2.6 : 1.8), r * 0.55, r * 0.2), ang + Math.PI / 2);
    return [
      solid({ ...base, name: nm, outline: OL.ellipse(r), u: fr.u, v: fr.v, back: vsub(at, vscale(n, 0.002)), depth: depth * 0.55, front: depth * 0.12 }),
      solid({ ...base, name: nm + '_ridge', outline: ridge, u: fr.u, v: fr.v, back: vadd(at, vscale(n, depth * 0.3)), depth: depth * 0.7, front: depth * 0.25 }),
    ];
  }
  if (style === 'disc') return [solid({ ...base, name: nm, outline: OL.ellipse(r), back: vsub(at, vscale(n, 0.002)), depth: depth + 0.002, front: depth * 0.2 })];
  return [solid({ ...base, name: nm, outline: OL.ellipse(r), back: vsub(at, vscale(n, 0.002)), depth: depth + 0.002, front: depth * 0.6 })];
}

/**
 * Handle between surface points a and b, standing off along n (outward normal).
 * style 'bar' (squared U), 'bow' (arched), 'cup' (half-moon cup pull), 'ring' (drop ring)
 * Returns Part[].
 */
export function handle(o) {
  const a = o.a || [-0.05, 0, 0], b = o.b || [0.05, 0, 0];
  const n = dir(o.n || '+z');
  const s = o.standoff ?? 0.03, t = o.t ?? 0.012;
  const L = vlen(vsub(b, a));
  const u = vnorm(vsub(b, a));
  const nn = vnorm(vsub(n, vscale(u, vdot(n, u))));
  const mid = vlerp(a, b, 0.5);
  const style = o.style || 'bar';
  const nm = o.name || 'handle';
  if (style === 'cup') {
    const outline = OL.fromProfile([[0, 0], [L * 0.3, s * 0.2], [L * 0.45, s * 0.6], [L / 2, s]], { sharpTop: true });
    // fromProfile axis is local y -> standoff along n; local x across u
    const fr = orthoFrame(u, nn);
    return [makePart({ ...o, name: nm, outline: OL.translate(OL.rotate(outline, Math.PI), 0, s), origin: vsub(mid, vscale(nn, 0.003)), u: fr.u, v: fr.v, inflate: { back: 'mirror', maxThickness: t / 2 } })];
  }
  if (style === 'ring') {
    const R = L / 2;
    const path = OL.arcPath(R, Math.PI * 1.05, Math.PI * 1.95, 12).map(([x, y]) => [x, y + 0.0]);
    const fr = orthoFrame(u, Y);
    return [
      ...knob({ ...o, at: mid, n, r: t * 1.1, depth: t * 0.9, style: 'dome', name: nm + '_boss' }),
      makePart({ ...o, name: nm, outline: OL.strokePath(path, t * 0.7), origin: vadd(mid, vscale(nn, t * 0.6)), u: fr.u, v: fr.v, inflate: { back: 'mirror' } }),
    ];
  }
  let path;
  if (style === 'bow') path = [[-L / 2, -t / 2], [-L * 0.42, s * 0.75], [-L * 0.2, s], [L * 0.2, s], [L * 0.42, s * 0.75], [L / 2, -t / 2]];
  else path = [[-L / 2, -t / 2], [-L / 2, s], [L / 2, s], [L / 2, -t / 2]];
  const outline = OL.strokePath(path, t, { smooth: style === 'bow' ? 1 : 1 });
  const fr = orthoFrame(u, nn);
  return [makePart({ ...o, name: nm, outline, origin: mid, u: fr.u, v: fr.v, inflate: { back: 'mirror' } })];
}

// ---------------------------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------------------------

function clonePart(p) {
  return JSON.parse(JSON.stringify(p));
}

function eulerFromMatrix(m) {
  const sx = Math.hypot(m[0], m[1], m[2]) || 1, sy = Math.hypot(m[4], m[5], m[6]) || 1, sz = Math.hypot(m[8], m[9], m[10]) || 1;
  const u = [m[0] / sx, m[1] / sx, m[2] / sx], v = [m[4] / sy, m[5] / sy, m[6] / sy], n = [m[8] / sz, m[9] / sz, m[10] / sz];
  return { rotation: eulerFromBasis(u, v, n), scale: [sx, sy, sz] };
}

/**
 * Apply a parent transform {position, rotation (deg XYZ), scale (number | [s,s,s])} to already
 * built parts (composes matrices, decomposes back). LIMITATION: the parent scale must be uniform
 * (a non-uniform parent scale is replaced by its geometric mean) so no shear ever appears.
 */
export function placeParts(parts, t = {}) {
  let s = t.scale ?? 1;
  if (Array.isArray(s)) s = Math.cbrt(Math.abs(s[0] * s[1] * s[2])) || 1;
  const M = composeMatrix({ position: t.position || [0, 0, 0], rotation: t.rotation || [0, 0, 0], scale: [s, s, s] });
  return parts.map((p) => {
    const q = clonePart(p);
    const Mc = composeMatrix(p.transform);
    const Mn = multiplyMatrices(M, Mc);
    const { rotation, scale } = eulerFromMatrix(Mn);
    q.transform = { position: [Mn[12], Mn[13], Mn[14]], rotation, scale };
    return q;
  });
}
export const translateParts = (parts, d) => placeParts(parts, { position: d });
/** Rotate parts about a pivot point (rotation deg XYZ). */
export function rotateAbout(parts, pivot, rotation) {
  return translateParts(placeParts(translateParts(parts, vscale(pivot, -1)), { rotation }), pivot);
}
/** Set group / merge / colour etc. on a list of parts (returns new parts). */
export function assign(parts, fields) {
  return parts.map((p) => ({ ...clonePart(p), ...fields }));
}

// ---------------------------------------------------------------------------------------------
// Bounds (estimates from outline extents x inflate thickness x transform)
// ---------------------------------------------------------------------------------------------

/** Local AABB of a part: outline bbox in XY and the estimated Teddy z range. */
export function partLocalBounds(part) {
  const pts = part.outline.points;
  const b = OL.bbox(pts);
  const inf = part.inflate || {};
  const ir = OL.inradius(pts);
  let H = (inf.puff ?? 1) * ir;
  if (inf.maxThickness != null) H = Math.min(H, inf.maxThickness);
  const zmin = inf.back === 'flat' ? -(inf.extrude || 0) : -H;
  return { min: [b.minX, b.minY, zmin], max: [b.maxX, b.maxY, H] };
}

export function partBounds(part) {
  const lb = partLocalBounds(part);
  const M = composeMatrix(part.transform);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const p = [i & 1 ? lb.max[0] : lb.min[0], i & 2 ? lb.max[1] : lb.min[1], i & 4 ? lb.max[2] : lb.min[2]];
    const w = [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]];
    for (let k = 0; k < 3; k++) { if (w[k] < min[k]) min[k] = w[k]; if (w[k] > max[k]) max[k] = w[k]; }
  }
  return { min, max };
}

/** World AABB of the additive parts (subtract parts ignored unless includeSubtract). */
export function partsBounds(parts, { includeSubtract = false } = {}) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let any = false;
  for (const p of parts) {
    if (p.op === 'subtract' && !includeSubtract) continue;
    const b = partBounds(p);
    any = true;
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], b.min[k]); max[k] = Math.max(max[k], b.max[k]); }
  }
  if (!any) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] };
  return { min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

/** Move an assembly so it rests on y = 0 and is centred on x/z = 0 (using estimated bounds). */
export function settle(parts, { centerXZ = true } = {}) {
  const b = partsBounds(parts);
  return translateParts(parts, [centerXZ ? -(b.min[0] + b.max[0]) / 2 : 0, -b.min[1], centerXZ ? -(b.min[2] + b.max[2]) / 2 : 0]);
}

/**
 * Scatter sub-assemblies (each a Part[] built around the origin, resting on y = 0) inside a world
 * AABB region {min, max} lying on its floor, random yaw, light overlap avoidance.
 * opts: { yaw: true | number range deg, tilt: deg, tries: 10, groupPrefix } -> Part[]
 */
export function scatterInto(assemblies, region, rng, opts = {}) {
  const out = [];
  const placed = [];
  const tries = opts.tries ?? 10;
  for (const asm of assemblies) {
    if (!asm || !asm.length) continue;
    const yaw = opts.yaw === false ? 0 : rng.range(-180, 180);
    const tilt = opts.tilt ? [rng.range(-opts.tilt, opts.tilt), 0, rng.range(-opts.tilt, opts.tilt)] : [0, 0, 0];
    let rot = settle(placeParts(asm, { rotation: [tilt[0], yaw, tilt[2]] }));
    let b = partsBounds(rot);
    const fx = region.max[0] - region.min[0], fz = region.max[2] - region.min[2];
    // too big? rotate 90 and/or let it hang over a bit
    if ((b.size[0] > fx || b.size[2] > fz) && b.size[2] <= fx && b.size[0] <= fz) {
      rot = settle(placeParts(rot, { rotation: [0, 90, 0] }));
      b = partsBounds(rot);
    }
    let best = null, bestOverlap = Infinity;
    for (let t = 0; t < tries; t++) {
      const lox = region.min[0] + b.size[0] / 2, hix = region.max[0] - b.size[0] / 2;
      const loz = region.min[2] + b.size[2] / 2, hiz = region.max[2] - b.size[2] / 2;
      const x = lox <= hix ? rng.range(lox, hix) : (region.min[0] + region.max[0]) / 2;
      const z = loz <= hiz ? rng.range(loz, hiz) : (region.min[2] + region.max[2]) / 2;
      const fp = [x - b.size[0] / 2, z - b.size[2] / 2, x + b.size[0] / 2, z + b.size[2] / 2];
      let ov = 0;
      for (const q of placed) {
        const ix = Math.max(0, Math.min(fp[2], q.fp[2]) - Math.max(fp[0], q.fp[0]));
        const iz = Math.max(0, Math.min(fp[3], q.fp[3]) - Math.max(fp[1], q.fp[1]));
        ov += ix * iz;
      }
      if (ov < bestOverlap) { bestOverlap = ov; best = { x, z, fp }; }
      if (ov === 0) break;
    }
    // overlapping items stack a little on top of what they overlap
    let y = region.min[1];
    if (bestOverlap > 0 && opts.stack !== false) {
      for (const q of placed) {
        const ix = Math.min(best.fp[2], q.fp[2]) - Math.max(best.fp[0], q.fp[0]);
        const iz = Math.min(best.fp[3], q.fp[3]) - Math.max(best.fp[1], q.fp[1]);
        if (ix > 0 && iz > 0) y = Math.max(y, q.top * 0.85 + region.min[1] * 0.15);
      }
      if (region.max[1] > region.min[1]) y = Math.min(y, Math.max(region.min[1], region.max[1] - b.size[1]));
    }
    placed.push({ fp: best.fp, top: y + b.size[1] });
    out.push(...translateParts(rot, [best.x, y, best.z]));
  }
  return out;
}

/**
 * Contact sample points of an assembly: points on a rounded box (superellipsoid-ish) inscribed
 * in each additive part's local bounds, in world space. Used to rest things on a heightfield.
 */
function contactPoints(parts, { skipSparse = false } = {}) {
  const pts = [];
  for (const part of parts) {
    if (part.op === 'subtract') continue;
    const lb = partLocalBounds(part);
    // sparse outlines (wire bails, arcs, handles) only fill a fraction of their bbox: nothing can
    // rest on the empty middle, so they do not go into the heap's heightfield
    if (skipSparse) {
      const fill = Math.abs(OL.signedArea(part.outline.points)) / Math.max(1e-9, (lb.max[0] - lb.min[0]) * (lb.max[1] - lb.min[1]));
      if (fill < 0.4) continue;
    }
    const M = composeMatrix(part.transform);
    const c = [0, 1, 2].map((k) => (lb.min[k] + lb.max[k]) / 2);
    const h = [0, 1, 2].map((k) => (lb.max[k] - lb.min[k]) / 2);
    const nT = 10, nP = 6;
    for (let i = 0; i <= nP; i++) {
      const ph = -Math.PI / 2 + (Math.PI * i) / nP;
      const cp = Math.cos(ph), sp = Math.sin(ph);
      for (let j = 0; j < (i === 0 || i === nP ? 1 : nT); j++) {
        const th = (2 * Math.PI * j) / nT;
        const ct = Math.cos(th), st = Math.sin(th);
        // between an ellipsoid and a box: Teddy shapes are round, so a box would leave things
        // hovering over corners that are not there
        const f = (v) => Math.sign(v) * Math.pow(Math.abs(v), 0.75);
        const lp = [c[0] + h[0] * f(cp) * f(ct), c[1] + h[1] * f(cp) * f(st), c[2] + h[2] * f(sp)];
        pts.push([M[0] * lp[0] + M[4] * lp[1] + M[8] * lp[2] + M[12], M[1] * lp[0] + M[5] * lp[1] + M[9] * lp[2] + M[13], M[2] * lp[0] + M[6] * lp[1] + M[10] * lp[2] + M[14]]);
      }
    }
  }
  return pts;
}

/**
 * Heap assemblies into a believable mound: big things first in the middle, everything else
 * dropped onto what is already there (a heightfield of contact points), so nothing floats;
 * items prefer spots that keep the heap cone-shaped (dense in the centre), lean to follow the
 * local slope, and small stuff ends up filling the gaps. Returns Part[].
 * opts: radius (max spread), tilt (random extra tilt, deg), sink (fraction of an item's smallest
 * size it may sink into what is below: hides contact gaps), slope (mound height / radius).
 */
export function pileUp(assemblies, rng, { radius = 0.5, tilt = 35, sink = 0.25, slope = 0.5, lean = 0.8 } = {}) {
  const items = assemblies.filter((a) => a && a.length).map((a) => {
    const b = partsBounds(a);
    return { a, vol: b.size[0] * b.size[1] * b.size[2], size: b.size };
  });
  // big first, with a little shuffle so similar sizes interleave
  items.forEach((it) => { it.key = it.vol * rng.range(0.7, 1.3); });
  items.sort((p, q) => q.key - p.key);
  if (!items.length) return [];
  const total = items.reduce((acc, it) => acc + it.vol, 0) * 0.55; // bboxes overestimate
  const biggest = Math.max(...items.map((it) => Math.max(it.size[0], it.size[2]))) / 2;
  // radius of a cone of this volume and slope, capped by the requested spread
  const Rv = Math.cbrt((3 * total) / (Math.PI * slope));
  // radius of the heap: what the stuff needs (never a tower), nudged toward the requested spread
  const R = Math.max(biggest * 1.3, Rv * 1.1, Math.min(radius, Rv * 1.6) * 0.8);
  const cell = clamp(R / 30, 0.008, 0.03);
  const W = Math.ceil((R * 3 + biggest * 2) / cell) + 4;
  const field = new Float32Array(W * W); // heap top height per cell (0 = ground)
  const ci = (v) => clamp(Math.floor(v / cell) + (W >> 1), 0, W - 1);
  const fieldAt = (x, z) => field[ci(x) + W * ci(z)];
  const landY = (pts, x, z) => {
    let y = -Infinity;
    for (const q of pts) { const t = fieldAt(q[0] + x, q[2] + z) - q[1]; if (t > y) y = t; }
    return y;
  };
  const out = [];
  items.forEach((it, idx) => {
    const frac = items.length > 1 ? idx / (items.length - 1) : 0;
    const h0 = it.size[1];
    const t = tilt * (0.4 + 0.6 * frac); // big stuff sits flatter
    const rx = rng.range(-t, t), ry = rng.range(-180, 180), rz = rng.range(-t, t);
    let rot = settle(placeParts(it.a, { rotation: [rx, ry, rz] }));
    let b = partsBounds(rot);
    // long things (boards, pipes, tools) must not end up standing on end
    if (b.size[1] > Math.max(h0 * 1.25, Math.min(0.3, Math.max(b.size[0], b.size[2]) * 0.8))) { rot = settle(placeParts(it.a, { rotation: [rx * 0.15, ry, rz * 0.15] })); b = partsBounds(rot); }
    let pts = contactPoints(rot);
    const minDim = Math.max(0.004, Math.min(b.size[0], b.size[1], b.size[2]));
    const half = Math.max(b.size[0], b.size[2]) / 2;
    let best = null;
    const tries = idx === 0 ? 4 : 24;
    for (let k = 0; k < tries; k++) {
      // candidates concentrate toward the middle; the score keeps the heap a cone
      const rr = idx === 0 ? R * 0.08 * rng.next() : R * Math.pow(rng.next(), 0.75) * Math.max(0.35, 1 - half / (R * 2));
      const ang = rng.range(0, Math.PI * 2);
      const x = Math.cos(ang) * rr, z = Math.sin(ang) * rr;
      const y = Math.max(0, landY(pts, x, z));
      const topC = y + b.size[1] * 0.35;
      const target = Math.max(0, slope * (R - rr));
      const score = Math.max(0, topC - target) * 2 + Math.max(0, target - topC) * 0.35 + rr * 0.15 + rng.next() * 0.01;
      if (!best || score < best.score) best = { x, z, y, score };
    }
    let { x, z } = best;
    // lean with the local slope of the heap under the item
    if (lean > 0 && idx > 0) {
      const hx = Math.max(cell, b.size[0] * 0.45), hz = Math.max(cell, b.size[2] * 0.45);
      const gx = (fieldAt(x + hx, z) - fieldAt(x - hx, z)) / (2 * hx);
      const gz = (fieldAt(x, z + hz) - fieldAt(x, z - hz)) / (2 * hz);
      const ax = clamp(Math.atan(gz) * 180 / Math.PI * lean, -28, 28), az = clamp(-Math.atan(gx) * 180 / Math.PI * lean, -28, 28);
      if (Math.abs(ax) + Math.abs(az) > 3) {
        const c0 = partsBounds(rot);
        const ctr = [(c0.min[0] + c0.max[0]) / 2, (c0.min[1] + c0.max[1]) / 2, (c0.min[2] + c0.max[2]) / 2];
        rot = settle(rotateAbout(rot, ctr, [ax, 0, az]));
        b = partsBounds(rot);
        pts = contactPoints(rot);
      }
    }
    let y = Math.max(0, landY(pts, x, z));
    if (y > 0) y = Math.max(0, y - Math.min(sink * minDim, 0.03));
    for (const q of contactPoints(rot, { skipSparse: true })) {
      const top = q[1] + y;
      const i = ci(q[0] + x), j = ci(q[2] + z);
      // splat each contact point over a small footprint so the field has no pin-holes
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
        const ii = clamp(i + di, 0, W - 1), jj = clamp(j + dj, 0, W - 1);
        const v = top - (di || dj ? cell * 0.35 : 0);
        if (field[ii + W * jj] < v) field[ii + W * jj] = v;
      }
    }
    out.push(...translateParts(rot, [x, y, z]));
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------------------------

/** Curated, slightly dusty old-farmhouse palettes. */
export const PALETTES = {
  enamelWhite: ['#e9e4d4', '#efe9d8', '#e3dccb', '#ebe5d0'],
  cream: ['#e8dcb5', '#eadfbf', '#dccfa6', '#e4d6ae'],
  mint: ['#a8cdb4', '#b4d6bf', '#9fc4ad', '#a3c9b8'],
  butter: ['#e9d68e', '#efdd9b', '#e2cc7d', '#e6d48f'],
  duckEgg: ['#9fbfbf', '#a9c7c3', '#94b6b5'],
  oxblood: ['#6e2a26', '#7a302a', '#5f2422', '#6a2c2c'],
  redEnamel: ['#b2453a', '#a63d34', '#b84d3d'],
  navyEnamel: ['#2f3f5c', '#34486a', '#2a3a52'],
  greenPaint: ['#56705a', '#4d6a55', '#5f7a5e', '#6b7f5a'],
  greyPaint: ['#8c8f88', '#9a9b92', '#7e827c'],
  bluePaint: ['#6c8aa0', '#7895a8', '#5f7d93'],
  pine: ['#c99a63', '#d1a46c', '#bf8f58', '#c79660'],
  oak: ['#a9804f', '#b08a5a', '#9c7646', '#a77d4c'],
  walnut: ['#5a3b26', '#4e3322', '#654430', '#563a28'],
  mahogany: ['#6b3324', '#77402c', '#622f22'],
  weatheredWood: ['#8f8574', '#9a8f7c', '#857a68', '#a09682'],
  castIron: ['#2e2d2b', '#383532', '#27262a', '#33302d'],
  brass: ['#b8964a', '#c4a257', '#a8873f'],
  copper: ['#b06a42', '#a5603a', '#bb774c'],
  chrome: ['#c9ccc9', '#b9bdbb', '#d4d6d2'],
  galvanized: ['#9da3a0', '#a7aba6', '#8e9590'],
  rust: ['#8a4a2a', '#9a5a32', '#7b3f24', '#93512e'],
  fabric: ['#8b6f5a', '#7d8a6a', '#a3705f', '#5f6f80', '#b49a6a', '#6d5d7a', '#8a8a7a', '#a88f78', '#7a4b46', '#6f7f78', '#9c7f6a'],
  linen: ['#d8ccb4', '#cfc2a8', '#e0d6c0'],
  burlap: ['#a68b5e', '#b09468', '#9c8155'],
  straw: ['#d6bd6f', '#cdb262', '#dcc57c', '#c8ab5a'],
  paper: ['#d9ceb2', '#cfc3a5', '#e2d9c2'],
  cardboard: ['#b48d5c', '#a98352', '#bd9866'],
  glass: ['#b9cfc8', '#a7c2b6', '#c3d3cf'],
  glassGreen: ['#5f8a6a', '#4f7a5a', '#6a9474'],
  glassBrown: ['#6a4a2a', '#7a5532', '#5e3f22'],
  ceramic: ['#ece8dc', '#e6e0d0', '#f0ebe0', '#dfe4e2'],
  terracotta: ['#b4673f', '#a85e3a', '#bf7148'],
  stone: ['#8d8a82', '#9b968c', '#7f7c75', '#a39e92'],
  brick: ['#9a4b36', '#8c4230', '#a5553d'],
  plaster: ['#d8d0bf', '#cfc6b2', '#e0d9c9'],
  books: ['#7a2e2a', '#2f4a3a', '#2e3e5c', '#8a6a3a', '#5a3a4a', '#a08a5a', '#3a3a3a', '#6a7a5a', '#8a4a2a', '#c0b090', '#4a5a6a', '#6a2a3a'],
  rubber: ['#2a2826', '#33302c'],
  bakelite: ['#4a2e20', '#5a3622', '#3e271c', '#6a3a1e'],
  ivory: ['#e8dcc0', '#efe4c8', '#ddd0b0'],
  food: ['#b5402f', '#c8a040', '#7a9a3a', '#d08a3a', '#9a6a3a', '#c25a4a'],
  // faded parlour upholstery + dark carved show-wood
  dustyRose: ['#b88a84', '#c0948c', '#ad7f7a', '#b98f86'],
  oldGold: ['#b8984e', '#c2a35a', '#ab8c45', '#b59a58'],
  sage: ['#8e9a7a', '#97a283', '#86926f', '#8f9c80'],
  burgundy: ['#6e2a33', '#7a3038', '#63262e', '#743440'],
  tobacco: ['#7d5a3a', '#87623f', '#735234', '#80603f'],
  rosewood: ['#4a2420', '#55291f', '#43211d'],
};

export function pickColor(rng, name, amount = 0.04) {
  const pal = PALETTES[name] || [name];
  const base = rng ? rng.pick(pal) : pal[0];
  return rng ? varyColor(base, rng, amount) : base;
}

/** Small random hue/saturation/lightness jitter. amount ~0.03..0.1 */
export function varyColor(hex, rng, amount = 0.05) {
  const [h, s, l] = rgbToHsl(hexToRgb(hex));
  const nh = h + rng.range(-1, 1) * amount * 0.12;
  const ns = clamp(s * (1 + rng.range(-1, 1) * amount * 1.5), 0, 1);
  const nl = clamp(l + rng.range(-1, 1) * amount * 0.6, 0, 1);
  return rgbToHex(hslToRgb(nh, ns, nl));
}
/** Lighten (f > 0) or darken (f < 0) in HSL lightness. */
export function shade(hex, f) {
  const [h, s, l] = rgbToHsl(hexToRgb(hex));
  return rgbToHex(hslToRgb(h, s, clamp(l + f, 0, 1)));
}
export function mixColor(a, b, t = 0.5) {
  const A = hexToRgb(a), B = hexToRgb(b);
  return rgbToHex([A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t]);
}

/** Random wood colour (pine / oak / walnut / mahogany / painted). */
export function woodColor(rng, kinds = ['pine', 'oak', 'walnut', 'mahogany']) {
  return pickColor(rng, rng.pick(kinds));
}

// ---------------------------------------------------------------------------------------------
// Thing wrapper
// ---------------------------------------------------------------------------------------------

const MAX_CELLS = 3.5e6;
export const MAX_CONTROL_POINTS = 30;
const r5 = (v) => Math.round(v * 1e5) / 1e5;
const r4 = (v) => Math.round(v * 1e4) / 1e4;

function normHex(c, fb = '#888888') {
  if (typeof c !== 'string') return fb;
  const s = c.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(s) ? s : fb;
}

/**
 * Finish a Thing: sanitise outlines, round numbers, assign ids p1..pn, snap to the ground
 * (estimated bounds, unless opts.ground === false), optionally centre x/z, and raise
 * settings.voxelSize until bbox volume / voxel^3 <= 3.5M.
 */
export function thing(name, parts, settings = {}, opts = {}) {
  let ps = parts.filter((p) => p && p.outline && p.outline.points && p.outline.points.length >= 3);
  if (!ps.length) ps = [slab({ w: 0.1, d: 0.1, t: 0.02, top: 0.02 })];
  // outlines are hand-edited later: keep the control polygons sparse (see outlines.simplify)
  ps = ps.map((p) => ({ ...p, outline: OL.simplify(OL.sanitize(p.outline), MAX_CONTROL_POINTS, 0.002) }));
  if (opts.ground !== false || opts.center) {
    const b = partsBounds(ps);
    const dx = opts.center ? -(b.min[0] + b.max[0]) / 2 : 0;
    const dz = opts.center ? -(b.min[2] + b.max[2]) / 2 : 0;
    const dy = opts.ground !== false ? -b.min[1] : 0;
    if (dx || dy || dz) ps = ps.map((p) => ({ ...p, transform: { ...p.transform, position: vadd(p.transform.position, [dx, dy, dz]) } }));
  }
  const b = partsBounds(ps);
  const vol = Math.max(1e-6, b.size[0] * b.size[1] * b.size[2]);
  const minVoxel = Math.cbrt(vol / MAX_CELLS);
  const voxelSize = Math.ceil(Math.max(settings.voxelSize ?? 0.02, minVoxel) * 1e4) / 1e4;
  const usedNames = new Map();
  const out = ps.map((p, i) => {
    let pts = p.outline.points.map(([x, y]) => [r5(x), r5(y)]);
    pts = OL.dedupePoints(pts, 5e-6);
    let outline = { points: pts, smooth: p.outline.smooth !== false };
    if (p.outline.sharp && p.outline.sharp.length) outline.sharp = p.outline.sharp.filter((k) => k < pts.length);
    if (!OL.isSimple(pts)) outline = OL.sanitize(outline);
    const base = String(p.name || 'part');
    const cnt = usedNames.get(base) || 0;
    usedNames.set(base, cnt + 1);
    const inf = p.inflate || {};
    return {
      id: 'p' + (i + 1),
      name: cnt ? `${base} ${cnt + 1}` : base,
      outline,
      transform: {
        position: p.transform.position.map(r5),
        rotation: p.transform.rotation.map(r4),
        scale: (p.transform.scale || [1, 1, 1]).map(r5),
      },
      inflate: {
        puff: r4(inf.puff ?? 1),
        maxThickness: inf.maxThickness == null ? null : Math.max(1e-4, r5(inf.maxThickness)),
        back: inf.back === 'flat' ? 'flat' : 'mirror',
        extrude: r5(Math.max(0, inf.extrude || 0)),
        edgeLen: r5(Math.max(0.001, inf.edgeLen ?? 0.03)),
        jitter: r4(clamp(inf.jitter ?? 0.3, 0, 1)),
      },
      color: normHex(p.color, '#a08060'),
      color2: p.color2 ? normHex(p.color2, null) : null,
      ...(p.deform ? { deform: { bend: r4(p.deform.bend || 0), twist: r4(p.deform.twist || 0), flare: r4(p.deform.flare || 0), angle: r4(p.deform.angle || 0), pivot: [r5((p.deform.pivot || [0, 0])[0] || 0), r5((p.deform.pivot || [0, 0])[1] || 0)], depth: r5(p.deform.depth || 0) } } : {}),
      op: p.op === 'subtract' ? 'subtract' : 'add',
      group: typeof p.group === 'string' && p.group ? p.group : 'main',
      merge: p.merge !== false,
      // Carves stay crisp: a smooth subtraction as wide as the union blend eats thin walls
      // (a mug's 4 mm wall vanishes under a 4 mm subtract blend).
      blend: p.op === 'subtract'
        ? r5(p.carveBlend != null ? Math.max(0.0003, p.carveBlend) : Math.max(0.0003, Math.min(p.blend ?? settings.blend ?? 0.02, voxelSize * 0.4)))
        : p.blend == null ? null : r5(p.blend),
      ...(p.detail === true ? { detail: true } : {}),
      ...(p.detail === true && Number.isFinite(p.detailVoxel) && p.detailVoxel > 0 ? { detailVoxel: r5(p.detailVoxel) } : {}),
    };
  });
  return {
    format: 'meshcrusher/1',
    name,
    seed: 1,
    settings: { blend: 0.02, jank: 0.5, decimate: 0.7, ...settings, voxelSize },
    parts: out,
  };
}

// ---------------------------------------------------------------------------------------------
// Kit: bind rng / wobble / group / colour defaults once
// ---------------------------------------------------------------------------------------------

/**
 * Hollow band (hoop, rim, rib, collar) around an axis: a short gore shell. r = OUTER radius at
 * the band, h = band height, t = radial thickness, base = bottom centre. Never fills the inside.
 */
export function ring(o) {
  const t = Math.max(0.002, o.t ?? 0.008);
  const r = Math.max(t, o.r ?? 0.1);
  const r2 = o.r2 ?? r;
  return lathe({ ...o, profile: [[r - t / 2, 0], [r2 - t / 2, Math.max(0.002, o.h ?? 0.02)]], mode: 'shell', wall: t, gores: o.gores ?? clamp(Math.round((2 * Math.PI * r) / 0.04), 10, 22), name: o.name || 'ring' });
}

const FACTORIES = { makePart, solid, pillow, extrude, pillowAxis, block, slab, panel, box, cavity, rod, beam, lathe, disc, leg, puff, knob, handle, ring };

/**
 * const k = makeKit(rng, { wobble: 0.012, group: 'body', color: '#...' });
 * k.slab({...}) etc. use the defaults; k.with({ group: 'door' }) derives a kit.
 */
export function makeKit(rng, defaults = {}) {
  const d = { rng, wobble: 0.012, ...defaults };
  const kit = { rng, defaults: d };
  for (const [name, fn] of Object.entries(FACTORIES)) kit[name] = (o = {}) => fn({ ...d, ...o });
  kit.with = (over = {}) => makeKit(rng, { ...d, ...over });
  return kit;
}
