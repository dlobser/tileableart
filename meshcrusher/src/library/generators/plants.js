// Plants: trees, vines, bushes, crops, flowers, ferns, cacti, reeds and a potted plant.
//
// How the organic forms come out of outline + inflate + iso:
//  - every woody stem is a tapered capsule (`rod`) bent along its length with the part deformer
//    (part.deform, see src/teddy/deform.js). `arcStem` builds one with its pivot at the start, so
//    the start stays put and the end point + heading are known analytically: children are grown
//    from there. Trunk + limbs + twigs sit in ONE fused group, so the SDF smooth-union turns them
//    into one continuous grown surface with filleted crotches;
//  - limbs are distributed all round the vertical axis (golden-angle azimuths, random fork planes)
//    so nothing is a flat cut-out;
//  - thin things (leaves, petals, blades, pinnae, silk, tassels) would be eaten by the isosurface,
//    so they live in separate RAW groups (merge: false): Teddy meshes kept as they are, overlapping
//    the fused stems. Their curl / droop / cup comes from the deformer as well;
//  - foliage masses are fused clouds of inflated discs (a Teddy-inflated circle is a ball).
import * as OL from '../outlines.js';
import { thing, shade, varyColor, mixColor, vadd, vsub, vscale, vnorm, vcross, vdot, vlen, rotY, perpendicular, placeParts, Y } from '../build.js';
import { defineGenerator, num, int, choice, yesno } from '../params.js';

const D2R = Math.PI / 180;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

const BARK = { grey: ['#7d766c', '#8a8378', '#6f685f'], brown: ['#6b5444', '#5e4a3b', '#735a46'], dark: ['#3f352e', '#4a3e35', '#383029'], silver: ['#a8a49a', '#b3afa5', '#9c978c'] };
const LEAF = { green: ['#5c7f3a', '#4f7434', '#668a40'], dark: ['#3c5a2c', '#36522a', '#43632f'], olive: ['#7a8040', '#6f7638', '#858a48'], autumn: ['#c07a2c', '#b85c26', '#c9962f', '#a8442a'], blue: ['#4f6d5e', '#56766a', '#48655a'] };
const pick3 = (rng, arr, amt = 0.05) => varyColor(rng.pick(arr), rng, amt);

// ============================================================================ geometry helpers

/** Unit vector perpendicular to d at roll angle a (deg) around it. */
function perpAt(d, a, hint = Y) {
  const p0 = perpendicular(d, Math.abs(vdot(vnorm(d), hint)) > 0.95 ? [1, 0, 0] : hint);
  const p1 = vcross(vnorm(d), p0);
  return vnorm(vadd(vscale(p0, Math.cos(a * D2R)), vscale(p1, Math.sin(a * D2R))));
}
/** Component of w perpendicular to unit d, normalised (fallback: any perpendicular). */
function perpPart(w, d) {
  const p = vsub(w, vscale(d, vdot(w, d)));
  return vlen(p) < 1e-6 ? perpendicular(d) : vnorm(p);
}

/**
 * A circular arc starting at `start` heading `dir`, curving toward `bendDir` (made perpendicular
 * to dir) by `curv` degrees over length `len`. at(f) -> { p, d } at fraction f of the length.
 */
function arc(start, dir, bendDir, len, curv) {
  const u = vnorm(dir), b = perpPart(bendDir, u);
  const th = curv * D2R;
  const at = (f) => {
    const s = f * len;
    if (Math.abs(th) < 1e-6) return { p: vadd(start, vscale(u, s)), d: u };
    const R = len / th, a = th * f;
    return { p: vadd(start, vadd(vscale(u, R * Math.sin(a)), vscale(b, R * (1 - Math.cos(a))))), d: vnorm(vadd(vscale(u, Math.cos(a)), vscale(b, Math.sin(a)))) };
  };
  const e = at(1);
  return { u, b, at, end: e.p, endDir: e.d, len, curv };
}

/**
 * Tapered round stem from `start` heading `dir`, `len` long, bent `curv` degrees toward bendDir
 * (part.deform bend, pivot at the start so the start never moves). t0 / t1 = diameters at start /
 * end. The capsule reaches `ext` behind the start and past the end so stems chained or forked at
 * their end points overlap instead of pinching. -> { part, ...arc }
 */
function arcStem(k, { start, dir, bendDir = Y, len, curv = 0, t0, t1, ext = null, twist = 0, name = 'stem', ...o }) {
  const a = arc(start, dir, bendDir, len, curv);
  const e0 = ext ?? t0 * 0.5, e1 = ext ?? t1 * 0.5;
  const L = len + e0 + e1;
  const from = vsub(start, vscale(a.u, e0)), to = vadd(start, vscale(a.u, len + e1));
  // local frame: x along u, front (+z) = bend direction  ->  v = b x u
  const v = vcross(a.b, a.u);
  const deform = Math.abs(curv) > 0.01 || twist ? { bend: (curv * L) / len, twist, angle: 0, pivot: [-L / 2 + e0, 0] } : undefined;
  // sparse along the length (long thin stems would otherwise get hundreds of boundary samples)
  const edgeLen = o.edgeLen ?? clamp(Math.max(Math.min(t0, t1) * 0.5, L / 40), 0.002, 0.05);
  const part = k.rod({ ...o, from, to, t: t0, t2: t1, up: v, name, deform, edgeLen });
  return { part, ...a };
}

/** A ball (Teddy-inflated circle) of radius r at c, facing a random way. */
function ball(k, rng, c, r, o = {}) {
  const n = vnorm([rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)]);
  return k.pillow({ outline: o.outline || OL.circle(r, 9), center: c, n: vlen(n) > 0.1 ? n : [0, 0, 1], thickness: o.thickness ?? null, ...o });
}

/**
 * Leaf outline from the base at (0,0) to the tip at (L,0), widest at `widest` (0..1), width W.
 * shape: 'lance' | 'oval' | 'heart' | 'strap' | 'ivy' (broad, round-shouldered heart).
 */
function leafOutline(L, W, { widest = 0.4, shape = 'lance', tipSharp = true } = {}) {
  const h = W / 2;
  let top;
  if (shape === 'strap') top = [[L * 0.05, h * 0.8], [L * 0.4, h], [L * 0.8, h * 0.75]];
  else if (shape === 'heart') top = [[L * 0.02, h * 0.55], [L * 0.14, h * 0.98], [L * 0.45, h * 0.9], [L * 0.78, h * 0.45]];
  else if (shape === 'ivy') top = [[L * 0.03, h * 0.72], [L * 0.2, h * 1.0], [L * 0.55, h * 0.92], [L * 0.84, h * 0.5]];
  else if (shape === 'oval') top = [[L * 0.08, h * 0.6], [L * widest, h], [L * 0.82, h * 0.6]];
  else top = [[L * 0.12, h * 0.55], [L * widest, h], [L * 0.75, h * 0.45]];
  const bottom = top.map(([x, y]) => [x, -y]);
  const pts = [[0, 0], ...bottom, [L, 0], ...top.slice().reverse()];
  const tip = bottom.length + 1;
  return OL.polygon(pts, true, tipSharp ? [0, tip] : [0]);
}

/**
 * Leaf pillow: base at `base`, pointing along dir, its face normal ~ `normal`. bend + curls the
 * tip toward the face normal (cupped), - droops it away. twist about the midrib.
 */
function leaf(k, { base, dir, normal, L, W, thick = null, bend = 0, twist = 0, shape, widest, name = 'leaf', ...o }) {
  const u = vnorm(dir), n = perpPart(normal, u);
  const v = vcross(n, u);
  const th = thick ?? clamp(W * 0.12, 0.002, 0.02);
  const deform = bend || twist ? { bend, twist, angle: 0, pivot: [0, 0] } : undefined;
  const edgeLen = o.edgeLen ?? clamp(Math.max(W * 0.3, L / 30), 0.0025, 0.04);
  return k.pillow({ ...o, outline: leafOutline(L, W, { shape, widest }), center: base, u, v, thickness: th, name, deform, edgeLen });
}

/** Golden-angle azimuths (deg) with jitter. */
function azimuths(rng, n, jitter = 20, start = rng.range(0, 360)) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(start + i * (n <= 6 ? 360 / n : 137.5) + rng.range(-jitter, jitter));
  return out;
}
const horiz = (az) => [Math.sin(az * D2R), 0, Math.cos(az * D2R)];
/** Direction at azimuth az (deg) and elevation el (deg above horizontal). */
const dirAE = (az, el) => [Math.cos(el * D2R) * Math.sin(az * D2R), Math.sin(el * D2R), Math.cos(el * D2R) * Math.cos(az * D2R)];

/** Keep a growth direction from diving: lift anything pointing below minY. */
function liftDir(d, minY = -0.15, up = 0) {
  let q = vnorm(vadd(d, [0, up, 0]));
  if (q[1] < minY) q = vnorm(vadd(q, [0, minY - q[1] + 0.05, 0]));
  return q;
}

// ============================================================================ trees

/** Trunk: a lathe silhouette with a bulging flared foot, narrowing then widening into the crotch. */
function trunkParts(k, rng, { H, R, flare = 1 }) {
  const f = flare;
  const prof = [
    [R * (1 + 0.45 * f), 0], [R * (1 + 0.62 * f), H * 0.07], [R * (1 + 0.3 * f), H * 0.2], [R * (0.92 + 0.04 * f), H * 0.36],
    [R * rng.range(0.86, 0.95), H * 0.55], [R * rng.range(0.95, 1.05), H * 0.82], [R * 1.12, H],
  ];
  const parts = k.lathe({ profile: prof, base: [0, 0, 0], mode: 'silhouette', copies: 3, name: 'trunk' });
  // root bulb: a squat inflated disc round the foot hides the lathe's flat rim and swells the base
  if (f > 0.05) {
    const rb = R * (1.15 + 0.5 * f);
    const th = R * (1.0 + 0.6 * f);
    parts.push(k.pillow({ outline: OL.blob(rb, 4, 0.18, rng, 10), center: [0, th * 0.42, 0], n: [0, 1, 0], thickness: th, blend: R * 0.75, name: 'root bulb' }));
  }
  return parts;
}

/**
 * Recursive forking limbs. Returns the tips [{ p, d, t }] of the last level.
 * spec: { levels, spread, curl, lenRatio, widthRatio, minT, fork3, upTend, twigWobble }
 */
function growLimb(k, rng, parts, tips, seg, level, spec) {
  // bend: mostly a sweep up/outward, rolled a little at random
  const upPerp = perpPart(Y, seg.d);
  const side = perpAt(seg.d, rng.range(0, 360));
  const bd = vnorm(vadd(vscale(upPerp, spec.upCurl ?? 0.6), vscale(side, 1)));
  const curv = rng.range(0.55, 1.1) * spec.curl * (rng.chance(0.8) ? 1 : -0.6);
  const t1 = Math.max(spec.minT, seg.t * spec.taper);
  const last = level >= spec.levels;
  const wob = (k.defaults.wobble ?? 0.012) * clamp(seg.t / 0.15, 0.15, 1);
  const s = arcStem(k, { start: seg.p, dir: seg.d, bendDir: bd, len: seg.len, curv, t0: seg.t, t1: last ? Math.max(spec.minT * 0.85, t1 * 0.8) : t1, wobble: wob, name: level === 1 ? 'limb' : last ? 'twig' : 'branch', ext: seg.t * 0.45 });
  parts.push(s.part);
  if (last) { tips.push({ p: s.end, d: s.endDir, t: t1, len: seg.len }); return; }
  const nk = rng.chance(spec.fork3) ? 3 : 2;
  const roll = rng.range(0, 360);
  for (let i = 0; i < nk; i++) {
    const axisDir = perpAt(s.endDir, roll + (i * 360) / nk);
    // rotate the heading away from the axis toward axisDir by the spread angle
    const ang = spec.spread * rng.range(0.6, 1.15) * (nk === 2 ? 0.55 : 0.7);
    let d = vnorm(vadd(vscale(s.endDir, Math.cos(ang * D2R)), vscale(axisDir, Math.sin(ang * D2R))));
    d = liftDir(d, -0.2, spec.upTend);
    const main = i === 0;
    const t = Math.max(spec.minT, t1 * (main ? rng.range(0.85, 0.95) : rng.range(0.68, 0.85)));
    const len = seg.len * spec.lenRatio * rng.range(0.82, 1.12) * (main ? 1.05 : 0.92);
    growLimb(k, rng, parts, tips, { p: s.end, d, t, len }, level + 1, spec);
  }
}

/** Trunk + primary limbs + recursive forks. -> { parts, tips } */
function treeSkeleton(k, rng, o) {
  const { H, split, R, limbs, levels, spread, curl, flare, minT, lean = 0 } = o;
  const parts = [];
  const tips = [];
  parts.push(...trunkParts(k, rng, { H: split, R, flare }));
  const az = azimuths(rng, limbs, 360 / limbs * 0.22);
  // remaining height to fill above the split, shared over the levels (geometric series)
  const lr = o.lenRatio;
  const total = (1 - Math.pow(lr, levels)) / (1 - lr);
  const L1 = ((H - split) / total) * 1.15;
  for (let i = 0; i < limbs; i++) {
    const el = i === 0 && o.leader ? rng.range(68, 80) : rng.range(o.elMin ?? 22, o.elMax ?? 52);
    const d = dirAE(az[i] + lean, el);
    const start = vadd([0, split - R * 0.55, 0], vscale(horiz(az[i]), R * 0.35));
    const t = 2 * R * rng.range(0.5, 0.66) * (i === 0 && o.leader ? 1.1 : 1);
    growLimb(k, rng, parts, tips, { p: start, d, t, len: L1 * rng.range(0.8, 1.15) }, 1, { levels, spread, curl, lenRatio: lr, taper: o.taper ?? 0.72, minT, fork3: o.fork3 ?? 0.25, upTend: o.upTend ?? 0.15, upCurl: o.upCurl });
  }
  return { parts, tips };
}

const barkParam = () => choice(Object.keys(BARK));

// ---------------------------------------------------------------------------- bare tree styles

/**
 * growLimb with more knobs (the styled bare trees use it; growLimb above stays as it was for the
 * classic / leafy trees). Extra spec fields:
 *   sag      bend the limbs over and down, more at each level (weeping)
 *   flip     chance a limb curls the "wrong" way (gnarled)
 *   twist    +- degrees of twist per stem
 *   wind     horizontal unit vector every fork is pushed toward (windAmt), with windShort
 *            shortening the windward forks
 *   stub     chance a side fork is a short broken stub instead of a branch
 *   minY     lowest allowed y of a growth direction (liftDir)
 */
function growX(k, rng, parts, tips, seg, level, s) {
  const upPerp = perpPart(Y, seg.d);
  const side = perpAt(seg.d, rng.range(0, 360));
  let bd = vnorm(vadd(vscale(upPerp, s.upCurl ?? 0.6), side));
  if (s.sag) bd = vnorm(vadd(bd, vscale(perpPart([0, -1, 0], seg.d), s.sag * (level / s.levels) * 3)));
  const curv = rng.range(0.55, 1.1) * s.curl * (rng.chance(s.flip ?? 0.2) ? -0.6 : 1);
  const last = level >= s.levels;
  const t1 = Math.max(s.minT, seg.t * s.taper);
  const wob = (k.defaults.wobble ?? 0.012) * clamp(seg.t / 0.15, 0.15, 1);
  const st = arcStem(k, { start: seg.p, dir: seg.d, bendDir: bd, len: seg.len, curv, t0: seg.t, t1: last ? Math.max(s.minT * 0.85, t1 * 0.8) : t1, wobble: wob, twist: s.twist ? rng.range(-s.twist, s.twist) : 0, name: level === 1 ? 'limb' : last ? 'twig' : 'branch', ext: seg.t * 0.45 });
  parts.push(st.part);
  if (last) { tips.push({ p: st.end, d: st.endDir, t: t1, len: seg.len }); return st; }
  const nk = rng.chance(s.fork3 ?? 0.25) ? 3 : 2;
  const roll = rng.range(0, 360);
  for (let i = 0; i < nk; i++) {
    const axisDir = perpAt(st.endDir, roll + (i * 360) / nk);
    const ang = s.spread * rng.range(0.6, 1.15) * (nk === 2 ? 0.55 : 0.7);
    let d = vnorm(vadd(vscale(st.endDir, Math.cos(ang * D2R)), vscale(axisDir, Math.sin(ang * D2R))));
    if (s.wind) d = vnorm(vadd(d, vscale(s.wind, s.windAmt ?? 0.5)));
    d = liftDir(d, s.minY ?? -0.2, s.upTend ?? 0.15);
    const main = i === 0;
    const t = Math.max(s.minT, t1 * (main ? rng.range(0.85, 0.95) : rng.range(0.68, 0.85)));
    let len = seg.len * s.lenRatio * rng.range(0.82, 1.12) * (main ? 1.05 : 0.92);
    if (s.wind && s.windShort) len *= lerp(1 - s.windShort, 1, (vdot(perpPart(d, Y), s.wind) + 1) / 2);
    if (!main && s.stub && rng.chance(s.stub)) { parts.push(brokenStub(k, rng, st.end, d, t, len)); continue; }
    growX(k, rng, parts, tips, { p: st.end, d, t, len }, level + 1, s);
  }
  return st;
}

/** A short, blunt, barely tapering stub: a branch that snapped off. */
function brokenStub(k, rng, p, d, t, len) {
  return arcStem(k, { start: p, dir: d, bendDir: perpAt(d, rng.range(0, 360)), len, curv: rng.range(0, 20), t0: t, t1: t * rng.range(0.72, 0.9), ext: t * 0.45, name: 'broken stub' }).part;
}

/**
 * Trunk as a chain of bent tapered stems (so it can lean, sweep and kink, which the lathe trunk
 * cannot). r0 / r1 = radius at the foot / top. kink rolls each segment's bend a random way.
 * -> { parts, end, endDir, at(f) -> { p, d, r } }
 */
function bentTrunk(k, rng, { base, dir, len, r0, r1, segs = 2, curv = 0, bendDir = null, kink = 0, twist = 0, name = 'trunk' }) {
  const parts = [], spans = [];
  let p = base, d = vnorm(dir);
  const bd0 = bendDir || horiz(rng.range(0, 360));
  for (let i = 0; i < segs; i++) {
    const f0 = i / segs, f1 = (i + 1) / segs;
    const bd = kink ? vnorm(vadd(bd0, vscale(perpAt(d, rng.range(0, 360)), kink))) : bd0;
    const c = (curv / segs) * (kink ? rng.range(0.4, 1.6) : 1);
    const t0 = 2 * lerp(r0, r1, f0), t1 = 2 * lerp(r0, r1, f1);
    const s = arcStem(k, { start: p, dir: d, bendDir: bd, len: len / segs, curv: c, t0, t1, ext: t1 * 0.35, twist: twist ? twist * rng.range(0.6, 1) : 0, name });
    parts.push(s.part);
    spans.push({ s, f0, f1 });
    p = s.end; d = s.endDir;
  }
  const at = (f) => {
    const sp = spans.find((x) => f <= x.f1 + 1e-9) || spans[spans.length - 1];
    const q = sp.s.at(clamp((f - sp.f0) / (sp.f1 - sp.f0), 0, 1));
    return { p: q.p, d: q.d, r: lerp(r0, r1, clamp(f, 0, 1)) };
  };
  return { parts, end: p, endDir: d, at };
}

/** Swollen foot (squat inflated disc) + optional buttress roots sloping into the ground. */
function rootFlare(k, rng, R, f, roots = 0, base = [0, 0, 0]) {
  const parts = [];
  if (f > 0.05) {
    const rb = R * (1.05 + 0.3 * f), th = R * (0.55 + 0.35 * f);
    parts.push(k.pillow({ outline: OL.blob(rb, 5, 0.2, rng, 10), center: vadd(base, [0, th * 0.4, 0]), n: [0, 1, 0], thickness: th, blend: R * 0.6, name: 'root flare' }));
  }
  const az = azimuths(rng, roots, 25);
  for (let i = 0; i < roots; i++) {
    parts.push(arcStem(k, { start: vadd(base, [0, R * 0.8, 0]), dir: dirAE(az[i], -rng.range(28, 42)), bendDir: Y, len: R * rng.range(1.4, 2.0), curv: rng.range(15, 30), t0: R * rng.range(0.9, 1.1), t1: R * 0.55, name: 'root' }).part);
  }
  return parts;
}

const TREE_STYLES = ['classic', 'oak', 'poplar', 'weeping', 'windswept', 'snag', 'sapling', 'multitrunk'];

// Per style: the seed's ranges for the shared params (a pinned param always wins), bark weights,
// and voxel size per metre of height.
const TREE_STYLE = {
  classic: { height: [2.3, 3.2], limbs: [4, 5], levels: [3, 4], spread: [35, 55], curl: [18, 40], split: [0.38, 0.5], flare: [0.6, 1.2], bark: { grey: 3, brown: 2, dark: 1, silver: 1 }, vox: 0.0062 },
  oak: { height: [2.2, 2.9], limbs: [4, 6], levels: [3, 4], spread: [45, 65], curl: [25, 45], split: [0.34, 0.42], flare: [0.9, 1.4], bark: { grey: 2, brown: 3, dark: 2 }, vox: 0.0068 },
  poplar: { height: [2.9, 3.7], limbs: [4, 6], levels: [3, 3], spread: [25, 40], curl: [10, 25], split: [0.3, 0.42], flare: [0.3, 0.6], bark: { grey: 3, brown: 1, silver: 1 }, vox: 0.0045 },
  weeping: { height: [2.4, 3.2], limbs: [4, 6], levels: [2, 4], spread: [30, 50], curl: [40, 60], split: [0.4, 0.52], flare: [0.6, 1.0], bark: { brown: 2, grey: 2, dark: 1 }, vox: 0.006 },
  windswept: { height: [2.0, 2.8], limbs: [3, 5], levels: [3, 4], spread: [30, 50], curl: [12, 30], split: [0.5, 0.6], flare: [0.6, 1.1], bark: { grey: 3, brown: 2, silver: 1 }, vox: 0.0062 },
  snag: { height: [1.9, 2.8], limbs: [3, 4], levels: [2, 3], spread: [45, 70], curl: [30, 55], split: [0.3, 0.6], flare: [0.9, 1.5], bark: { silver: 3, grey: 3, dark: 1 }, vox: 0.0062 },
  sapling: { height: [1.6, 2.2], limbs: [3, 4], levels: [2, 3], spread: [25, 38], curl: [8, 22], split: [0.4, 0.58], flare: [0, 0.3], bark: { brown: 3, grey: 2, silver: 1 }, vox: 0.0042 },
  multitrunk: { height: [2.4, 3.3], limbs: [3, 5], levels: [2, 3], spread: [30, 50], curl: [12, 30], split: [0.42, 0.55], flare: [0.6, 1.1], bark: { silver: 3, grey: 2, brown: 1 }, vox: 0.0055 },
};

const smallTilt = (rng, a = 0.06) => [rng.range(-a, a), 1, rng.range(-a, a)];

// Each style: (k, rng, o) -> parts. o = { H, limbs, levels, spread, curl, splitF, flare, minT }
const TREE_BUILD = {
  classic(k, rng, o) {
    return treeSkeleton(k, rng, { H: o.H, split: o.H * o.splitF, R: o.H * rng.range(0.07, 0.085), limbs: o.limbs, levels: o.levels, spread: o.spread, curl: o.curl, flare: o.flare, minT: o.minT, lenRatio: 0.72, leader: rng.chance(0.5) }).parts;
  },

  // short fat trunk, thick limbs leaving low and nearly level, then sweeping up: wider than tall
  oak(k, rng, o) {
    const { H, limbs, minT } = o;
    const R = H * rng.range(0.09, 0.105);
    const split = H * o.splitF;
    const tr = bentTrunk(k, rng, { base: [0, -R * 0.3, 0], dir: smallTilt(rng, 0.08), len: split + R * 0.3, r0: R * 1.05, r1: R * 0.92, segs: 2, curv: rng.range(5, 15), kink: 0.6 });
    const parts = [...tr.parts, ...rootFlare(k, rng, R, o.flare, rng.int(3, 5))];
    const az = azimuths(rng, limbs, (360 / limbs) * 0.25);
    const L1 = H * rng.range(0.25, 0.3);
    const spec = { levels: o.levels, spread: o.spread, curl: o.curl, lenRatio: 0.7, taper: 0.68, minT, fork3: 0.2, upTend: 0.1, upCurl: 1.0, flip: 0.25, minY: -0.12 };
    for (let i = 0; i < limbs; i++) {
      const f = lerp(0.78, 1, limbs > 1 ? i / (limbs - 1) : 1) * rng.range(0.96, 1);
      const q = tr.at(f);
      const el = lerp(4, 34, f > 0.9 ? rng.range(0.3, 1) : rng.range(0, 0.4));
      const start = vadd(q.p, vscale(horiz(az[i]), R * 0.3));
      growX(k, rng, parts, [], { p: start, d: dirAE(az[i], el), t: 2 * R * rng.range(0.55, 0.68), len: L1 * rng.range(0.85, 1.15) * (f < 0.85 ? 1.1 : 1) }, 1, spec);
    }
    return parts;
  },

  // straight leader to the top, many short steep side branches in a narrow spindle
  poplar(k, rng, o) {
    const { H, minT } = o;
    const R = H * rng.range(0.035, 0.045);
    const tr = bentTrunk(k, rng, { base: [0, -R * 0.3, 0], dir: smallTilt(rng, 0.03), len: H * 0.97, r0: R, r1: Math.max(minT * 0.5, R * 0.22), segs: 3, curv: rng.range(0, 8), kink: 0.2, name: 'trunk' });
    const parts = [...tr.parts, ...rootFlare(k, rng, R, o.flare, 0)];
    const nb = o.limbs * 3 + rng.int(0, 2);
    const f0 = clamp(lerp(0.12, 0.3, (o.splitF - 0.3) / 0.3), 0.08, 0.4);
    const spec = { levels: Math.max(1, o.levels - 1), spread: o.spread * 0.6, curl: o.curl * 0.5, lenRatio: 0.62, taper: 0.7, minT, fork3: 0.15, upTend: 0.5, upCurl: 1.2, minY: 0.3 };
    const az0 = rng.range(0, 360);
    for (let i = 0; i < nb; i++) {
      const f = lerp(f0, 0.93, (i + rng.range(0.2, 0.8)) / nb);
      const q = tr.at(f);
      const env = Math.sin(Math.PI * clamp(((f - f0) / (1 - f0)) * 0.9 + 0.08, 0, 1));
      const len = H * 0.17 * (0.3 + env) * rng.range(0.8, 1.15);
      const t = Math.max(minT, Math.min(q.r * 2 * 0.55, len * 0.22));
      growX(k, rng, parts, [], { p: q.p, d: dirAE(az0 + i * 137.5 + rng.range(-15, 15), rng.range(52, 75)), t, len }, 1, spec);
    }
    return parts;
  },

  // limbs arch up and over, long thin whips hang from them almost to the ground
  weeping(k, rng, o) {
    const { H, limbs, minT } = o;
    const R = H * rng.range(0.06, 0.075);
    const split = H * o.splitF;
    const tr = bentTrunk(k, rng, { base: [0, -R * 0.3, 0], dir: smallTilt(rng, 0.08), len: split + R * 0.3, r0: R, r1: R * 0.85, segs: 2, curv: rng.range(8, 20), kink: 0.5 });
    const parts = [...tr.parts, ...rootFlare(k, rng, R, o.flare, rng.int(2, 4))];
    const az = azimuths(rng, limbs, (360 / limbs) * 0.2);
    const whips = o.levels + 1;
    for (let i = 0; i < limbs; i++) {
      const q = tr.at(rng.range(0.85, 1));
      const a1 = arcStem(k, { start: q.p, dir: dirAE(az[i], rng.range(45, 68)), bendDir: [0, -1, 0], len: H * rng.range(0.26, 0.34), curv: o.curl * rng.range(1.2, 1.7), t0: R * rng.range(1.0, 1.2), t1: R * 0.6, name: 'limb' });
      const a2 = arcStem(k, { start: a1.end, dir: a1.endDir, bendDir: [0, -1, 0], len: H * rng.range(0.14, 0.2), curv: rng.range(30, 55), t0: R * 0.6, t1: Math.max(minT, R * 0.35), name: 'branch' });
      parts.push(a1.part, a2.part);
      const srcs = [];
      for (let j = 0; j < whips; j++) srcs.push(j % 2 ? a2.at(rng.range(0.1, 0.95)) : a1.at(rng.range(0.5, 1)));
      srcs.push({ p: a2.end, d: a2.endDir });
      for (const sp of srcs) {
        const out = horiz(az[i] + rng.range(-45, 45));
        const d = vnorm(vadd(vscale(out, rng.range(0.35, 0.7)), [0, -1, 0]));
        const len = Math.max(H * 0.1, (sp.p[1] - H * rng.range(0.03, 0.15)) * rng.range(0.95, 1.12));
        parts.push(arcStem(k, { start: sp.p, dir: d, bendDir: out, len, curv: -rng.range(8, 25), t0: Math.max(minT * 1.4, R * 0.3), t1: minT * 1.05, name: 'whip' }).part);
      }
    }
    return parts;
  },

  // leaning, bent trunk; every branch pushed downwind, the windward side cut short
  windswept(k, rng, o) {
    const { H, limbs, minT } = o;
    const waz = rng.range(0, 360);
    const wind = horiz(waz);
    const R = H * rng.range(0.065, 0.08);
    const tr = bentTrunk(k, rng, { base: [0, -R * 0.3, 0], dir: dirAE(waz, rng.range(72, 82)), len: H * rng.range(0.55, 0.7), r0: R * 1.1, r1: R * 0.6, segs: 2, curv: rng.range(15, 28), bendDir: wind, kink: 0.1 });
    const parts = [...tr.parts, ...rootFlare(k, rng, R, o.flare, rng.int(2, 3))];
    const spec = { levels: o.levels, spread: o.spread * 0.8, curl: o.curl * 0.6, lenRatio: 0.7, taper: 0.7, minT, fork3: 0.2, upTend: 0, upCurl: 0.25, wind, windAmt: 0.3, windShort: 0.55, minY: -0.25 };
    // the leader carries on downwind, nearly level
    growX(k, rng, parts, [], { p: tr.end, d: liftDir(vnorm(vadd(tr.endDir, vscale(wind, 1.2))), -0.1), t: R * 1.1, len: H * rng.range(0.3, 0.38) }, 1, spec);
    for (let i = 0; i < limbs + 1; i++) {
      const q = tr.at(rng.range(0.45, 0.97));
      const az = rng.range(0, 360);
      const d = liftDir(vnorm(vadd(dirAE(az, rng.range(8, 35)), vscale(wind, 0.7))), -0.15);
      const lee = (vdot(horiz(az), wind) + 1) / 2;
      growX(k, rng, parts, [], { p: q.p, d, t: q.r * 2 * rng.range(0.45, 0.6), len: H * 0.24 * lerp(0.35, 1, lee) * rng.range(0.85, 1.1) }, Math.max(1, o.levels - 2), spec);
    }
    return parts;
  },

  // fat twisted dead trunk, snapped-off top, few crooked limbs with broken stubs
  snag(k, rng, o) {
    const { H, limbs, minT } = o;
    const R = H * rng.range(0.075, 0.09);
    const tr = bentTrunk(k, rng, { base: [0, -R * 0.3, 0], dir: smallTilt(rng, 0.12), len: H * rng.range(0.62, 0.8), r0: R, r1: R * 0.75, segs: 3, curv: rng.range(20, 40), kink: 1, twist: rng.range(60, 140) * (rng.chance(0.5) ? 1 : -1) });
    const parts = [...tr.parts, ...rootFlare(k, rng, R, o.flare, rng.int(3, 5))];
    // snapped-off top: a ring of jagged splinters standing round the rim of the break
    const ns = rng.int(3, 4);
    const roll = rng.range(0, 360);
    const rTop = R * 0.75;
    for (let i = 0; i < ns; i++) {
      const out = perpAt(tr.endDir, roll + (i * 360) / ns + rng.range(-25, 25));
      const d = vnorm(vadd(tr.endDir, vscale(out, rng.range(0.05, 0.3))));
      const p0 = vadd(vsub(tr.end, vscale(tr.endDir, R * 0.5)), vscale(out, rTop * rng.range(0.45, 0.6)));
      parts.push(arcStem(k, { start: p0, dir: d, bendDir: out, len: R * rng.range(0.7, 1.9), curv: rng.range(0, 15), t0: R * rng.range(0.45, 0.6), t1: Math.max(minT * 0.6, R * 0.1), name: 'splinter' }).part);
    }
    const spec = { levels: o.levels, spread: o.spread, curl: o.curl, lenRatio: 0.6, taper: 0.6, minT, fork3: 0.15, upTend: 0.1, upCurl: 0.3, flip: 0.45, stub: 0.45, twist: 40 };
    const az = azimuths(rng, limbs, 40);
    for (let i = 0; i < limbs; i++) {
      const q = tr.at(rng.range(0.35, 0.9));
      growX(k, rng, parts, [], { p: q.p, d: dirAE(az[i], rng.range(5, 45)), t: q.r * 2 * rng.range(0.42, 0.58), len: H * rng.range(0.24, 0.36) }, 1, spec);
    }
    for (let i = 0, n = rng.int(2, 4); i < n; i++) {
      const q = tr.at(rng.range(0.2, 0.85));
      parts.push(brokenStub(k, rng, q.p, dirAE(rng.range(0, 360), rng.range(-10, 30)), q.r * 2 * rng.range(0.28, 0.42), q.r + H * rng.range(0.04, 0.1)));
    }
    return parts;
  },

  // thin young tree: a whip of a trunk forking into two or three upright leaders
  sapling(k, rng, o) {
    const { H, minT } = o;
    const R = Math.max(minT * 0.75, H * rng.range(0.016, 0.02));
    const split = H * o.splitF;
    const tr = bentTrunk(k, rng, { base: [0, -R * 0.3, 0], dir: smallTilt(rng, 0.06), len: split + R * 0.3, r0: R, r1: R * 0.8, segs: 2, curv: rng.range(5, 15), kink: 0.3 });
    const parts = [...tr.parts, ...rootFlare(k, rng, R, o.flare, 0)];
    const n = Math.max(2, o.limbs - 1);
    const az = azimuths(rng, n, 25);
    const spec = { levels: o.levels, spread: o.spread, curl: o.curl, lenRatio: 0.72, taper: 0.8, minT, fork3: 0.1, upTend: 0.35, upCurl: 0.8 };
    for (let i = 0; i < n; i++) {
      growX(k, rng, parts, [], { p: tr.end, d: dirAE(az[i], rng.range(60, 78)), t: R * 2 * 0.8, len: (H - split) * rng.range(0.42, 0.55) }, 1, spec);
    }
    for (let i = 0, m = rng.int(1, 3); i < m; i++) {
      const q = tr.at(rng.range(0.35, 0.9));
      parts.push(arcStem(k, { start: q.p, dir: dirAE(rng.range(0, 360), rng.range(30, 50)), bendDir: Y, len: H * rng.range(0.08, 0.15), curv: rng.range(10, 30), t0: minT * 1.1, t1: minT * 0.85, name: 'side twig' }).part);
    }
    return parts;
  },

  // two to four leaning stems from one root, each with its own small crown
  multitrunk(k, rng, o) {
    const { H, minT } = o;
    const n = clamp(o.limbs - 1, 2, 4);
    const R = H * rng.range(0.035, 0.045);
    const parts = rootFlare(k, rng, R * 1.5, o.flare, 0);
    const az0 = rng.range(0, 360);
    const spec = { levels: o.levels, spread: o.spread, curl: o.curl, lenRatio: 0.72, taper: 0.72, minT, fork3: 0.25, upTend: 0.2 };
    for (let i = 0; i < n; i++) {
      const az = az0 + (i * 360) / n + rng.range(-25, 25);
      const start = vadd(vscale(horiz(az), R * 0.6), [0, -R * 0.3, 0]);
      const tr = bentTrunk(k, rng, { base: start, dir: dirAE(az, 90 - rng.range(6, 18)), len: H * o.splitF * rng.range(0.9, 1.25), r0: R * rng.range(0.85, 1.1), r1: R * 0.75, segs: 2, curv: rng.range(5, 20), bendDir: horiz(az), kink: 0.3 });
      parts.push(...tr.parts);
      for (let j = 0, m = rng.int(2, 3); j < m; j++) {
        const q = tr.at(rng.range(0.8, 1));
        growX(k, rng, parts, [], { p: q.p, d: dirAE(az + rng.range(-80, 80), rng.range(40, 68)), t: R * 2 * rng.range(0.5, 0.65), len: H * (1 - o.splitF) * rng.range(0.3, 0.42) }, 1, spec);
      }
    }
    return parts;
  },
};

export const bare_tree = defineGenerator({
  id: 'bare_tree', name: 'Bare tree', category: 'plants',
  description: 'Leafless tree in one of several growth habits: classic antler fork, spreading oak, narrow poplar, weeping, wind-swept, dead snag, sapling or multi-trunk clump.',
  params: {
    style: choice(TREE_STYLES),
    height: num(1.5, 5),
    limbs: int(3, 6),
    levels: int(2, 4),
    spread: num(25, 70, 1),
    curl: num(0, 60, 1),
    split: num(0.3, 0.6),
    flare: num(0, 1.5),
    bark: barkParam(),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const S = TREE_STYLE[style];
    const H = P.num('height', ...S.height);
    const limbs = P.int('limbs', ...S.limbs);
    const levels = P.int('levels', ...S.levels);
    const spread = P.num('spread', ...S.spread);
    const curl = P.num('curl', ...S.curl);
    const splitF = P.num('split', ...S.split);
    const flare = P.num('flare', ...S.flare);
    const bark = P.pick('bark', S.bark);
    const col = pick3(rng, BARK[bark]);
    const k = k0.with({ group: 'tree', color: col, color2: shade(col, -0.12) });
    const voxel = clamp(H * S.vox, 0.007, 0.03);
    const parts = TREE_BUILD[style](k, rng, { H, limbs, levels, spread, curl, splitF, flare, minT: voxel * 2.6 });
    const t = thing('bare_tree', parts, { voxelSize: voxel, blend: voxel * 2.4 }, { center: true });
    // a wide crown can raise the voxel (grid cap): keep the crotch fillets at >= 2 voxels
    t.settings.blend = Math.max(t.settings.blend, t.settings.voxelSize * 2);
    t.meta = { style };
    return t;
  },
});

const leafParam = () => choice(Object.keys(LEAF));

export const leafy_tree = defineGenerator({
  id: 'leafy_tree', name: 'Leafy tree', category: 'plants',
  description: 'Broadleaf tree: flared trunk, curved forking limbs and globby foliage clumps.',
  params: {
    height: num(2, 5),
    limbs: int(3, 6),
    levels: int(1, 3),
    spread: num(25, 70, 1),
    curl: num(0, 50, 1),
    clump: num(0.5, 1.6),
    density: num(0.5, 1.5),
    bark: barkParam(),
    leaves: leafParam(),
  },
  build(P, rng, k0) {
    const H = P.num('height', 2.4, 3.3);
    const limbs = P.int('limbs', 3, 5);
    const levels = P.int('levels', 2, 3);
    const spread = P.num('spread', 35, 55);
    const curl = P.num('curl', 12, 30);
    const clumpF = P.num('clump', 0.8, 1.2);
    const density = P.num('density', 1.0, 1.35);
    const bark = P.pick('bark', { grey: 2, brown: 3, dark: 1, silver: 0.5 });
    const leaves = P.pick('leaves', { green: 4, dark: 2, olive: 1.5, autumn: 1, blue: 0.5 });
    const col = pick3(rng, BARK[bark]);
    const voxel = clamp(H * 0.0062, 0.012, 0.03);
    const k = k0.with({ group: 'tree', color: col, color2: shade(col, -0.12) });
    const R = H * rng.range(0.055, 0.07);
    const { parts, tips } = treeSkeleton(k, rng, { H: H * 0.86, split: H * rng.range(0.36, 0.46), R, limbs, levels, spread, curl, flare: rng.range(0.3, 0.8), minT: voxel * 2.6, lenRatio: 0.75, leader: rng.chance(0.6), elMin: 35, elMax: 65 });
    // foliage: a cloud of inflated balls round every tip (+ a few along the way), one fused group
    const lc = pick3(rng, LEAF[leaves]);
    const kf = k0.with({ group: 'foliage', color: lc, color2: shade(lc, -0.12), wobble: (k0.defaults.wobble ?? 0.012) * 2 });
    const rc = H * 0.11 * clumpF * Math.pow(5 / Math.max(5, tips.length), 0.25);
    for (const tip of tips) {
      const n = Math.max(1, Math.round(rng.range(2, 4) * density));
      const c0 = vadd(tip.p, vscale(tip.d, rc * 0.35));
      for (let i = 0; i < n; i++) {
        const off = vscale(vnorm([rng.range(-1, 1), rng.range(-0.5, 0.8), rng.range(-1, 1)]), rc * rng.range(0.2, 0.75));
        parts.push(ball(kf, rng, vadd(c0, off), rc * rng.range(0.6, 1.05), { outline: OL.blob(rc * rng.range(0.6, 1.05), 5, 0.22, rng, 10), color: varyColor(lc, rng, 0.06), name: 'leaf clump' }));
      }
    }
    // fill the middle of the crown so it reads as one mass from every side
    const top = Math.max(...tips.map((t) => t.p[1]));
    const fill = Math.round(rng.range(3, 6) * density);
    for (let i = 0; i < fill; i++) {
      const a = rng.range(0, 360), rr = rng.range(0, H * 0.18);
      parts.push(ball(kf, rng, [Math.sin(a * D2R) * rr, top - rc * rng.range(0.6, 1.6), Math.cos(a * D2R) * rr], rc * rng.range(0.9, 1.3), { color: varyColor(shade(lc, -0.04), rng, 0.05), name: 'crown fill' }));
    }
    return thing('leafy_tree', parts, { voxelSize: voxel, blend: voxel * 2.4 }, { center: true });
  },
});

export const pine_tree = defineGenerator({
  id: 'pine_tree', name: 'Pine tree', category: 'plants',
  description: 'Conifer: straight trunk with tiers of drooping boughs narrowing to a spire.',
  params: {
    height: num(1.5, 5),
    tiers: int(3, 10),
    boughs: int(4, 9),
    width: num(0.25, 0.6),
    droop: num(0, 80, 1),
    bark: barkParam(),
    needles: choice(['green', 'dark', 'blue']),
  },
  build(P, rng, k0) {
    const H = P.num('height', 2.2, 3.6);
    const tiers = P.int('tiers', 6, 9);
    const nb = P.int('boughs', 8, 10);
    const wF = P.num('width', 0.32, 0.45);
    const droop = P.num('droop', 25, 55);
    const bark = P.pick('bark', { brown: 3, dark: 2, grey: 1 });
    const needles = P.pick('needles', { green: 2, dark: 3, blue: 1 });
    const voxel = clamp(H * 0.0055, 0.01, 0.025);
    const bc = pick3(rng, BARK[bark]);
    const kt = k0.with({ group: 'trunk', color: bc, color2: shade(bc, -0.12) });
    const R = H * rng.range(0.03, 0.04);
    const parts = [];
    const trunk = arcStem(kt, { start: [0, -R * 0.5, 0], dir: [rng.range(-0.04, 0.04), 1, rng.range(-0.04, 0.04)], bendDir: horiz(rng.range(0, 360)), len: H * 0.97, curv: rng.range(0, 8), t0: R * 2, t1: Math.max(voxel * 2.5, R * 0.45), name: 'trunk' });
    parts.push(trunk.part);
    parts.push(kt.pillow({ outline: OL.blob(R * 1.45, 5, 0.2, rng, 10), center: [0, R * 0.35, 0], n: [0, 1, 0], thickness: R * 0.9, blend: R * 0.6, name: 'root flare' }));
    const nc = pick3(rng, LEAF[needles]);
    const kb = k0.with({ group: 'boughs', color: nc, color2: shade(nc, -0.15) });
    const y0 = H * rng.range(0.16, 0.24), y1 = H * 0.9;
    const Rmax = H * wF;
    let az0 = rng.range(0, 360);
    for (let i = 0; i < tiers; i++) {
      const f = tiers > 1 ? i / (tiers - 1) : 0;
      const y = lerp(y0, y1, Math.pow(f, 0.9));
      const at = trunk.at(clamp((y + R * 0.5) / (H * 0.97), 0, 1));
      const r = Rmax * Math.pow(1 - f * 0.88, 1.05) * rng.range(0.9, 1.08);
      const n = Math.max(3, Math.round(nb * (1 - f * 0.45)));
      az0 += 360 / n / 2 + rng.range(-10, 10);
      for (let j = 0; j < n; j++) {
        const az = az0 + (j * 360) / n + rng.range(-12, 12);
        const el = -rng.range(0.25, 0.5) * droop * 0.5;
        const d = dirAE(az, el);
        const W = r * rng.range(0.36, 0.5);
        const L = r * rng.range(0.95, 1.12);
        const th = Math.max(voxel * 3.2, W * rng.range(0.32, 0.45));
        const col = varyColor(nc, rng, 0.05);
        parts.push(leaf(kb, { base: vsub(at.p, vscale(d, R * 0.5)), dir: d, normal: Y, L, W, thick: th, bend: -droop * rng.range(0.7, 1.2), shape: 'lance', widest: 0.35, color: col, color2: shade(col, -0.15), name: 'bough' }));
      }
    }
    // spire
    const tip = trunk.end;
    parts.push(leaf(kb, { base: vsub(tip, [0, H * 0.12, 0]), dir: [0, 1, 0], normal: [1, 0, 0], L: H * 0.17, W: H * 0.06, thick: H * 0.05, shape: 'lance', widest: 0.3, name: 'spire' }));
    return thing('pine_tree', parts, { voxelSize: voxel, blend: voxel * 2.2 }, { center: true });
  },
});

// ============================================================================ vine + berries

const BERRY = { red: ['#b3262a', '#c2352c', '#a11f2a'], purple: ['#4b2747', '#5a2d55', '#41203f'], blue: ['#3c4d84', '#34457a', '#46578f'], black: ['#211c24', '#2b2330', '#1d1a20'], orange: ['#d66b23', '#e07a2a', '#c85e1f'], white: ['#e8e2d2', '#ede8da', '#ddd6c4'], green: ['#9cb64e', '#a7c05a', '#8fac46'] };
const berryParam = () => choice(Object.keys(BERRY));

/** A small bunch of berries hanging from stem point p: pedicel (raw) + balls (fused). */
function berryBunch(ks, kb, rng, p, { n, r, color, hang = 0.05, spreadDir = null }) {
  const parts = [];
  const down = vnorm(vadd([0, -1, 0], vscale(spreadDir || [rng.range(-1, 1), 0, rng.range(-1, 1)], 0.35)));
  const end = vadd(p, vscale(down, hang));
  parts.push(ks.rod({ from: p, to: end, t: Math.max(0.003, r * 0.28), t2: Math.max(0.0025, r * 0.2), name: 'pedicel' }));
  for (let i = 0; i < n; i++) {
    const off = i === 0 ? [0, -r * 0.6, 0] : vscale(vnorm([rng.range(-1, 1), rng.range(-1.2, 0.3), rng.range(-1, 1)]), r * rng.range(1.1, 1.7));
    const c = varyColor(color, rng, 0.06);
    parts.push(ball(kb, rng, vadd(end, off), r * rng.range(0.85, 1.1), { outline: OL.circle(r, 12), color: c, color2: shade(c, 0.2), name: 'berry' }));
  }
  return parts;
}

/** Chord of the vine's S-wave per unit arc length for a peak heading `curl` (deg). */
function waveChord(curl) {
  let p = [0, 0, 0], d = [1, 0, 0];
  const segs = [[0.25, curl], [0.5, -2 * curl], [0.25, curl]];
  for (const [l, c] of segs) { const a = arc(p, d, [0, c >= 0 ? 1 : -1, 0], l, Math.abs(c)); p = a.end; d = a.endDir; }
  return p[0];
}

/**
 * One vine segment in its own frame: starts at the origin heading +X, ends at (len, 0, 0) heading
 * +X (an S-wave whose curvature integrates to zero, rolled about X), so copies offset by len along
 * X join end to end, and any copy rotated about its start still meets the stem tangentially when
 * the rotation is about X.
 */
function vineSegment(k0, rng, o) {
  const { len, curl, t, berries, berryR, berryColor, leafiness, tendrils, leafColor, stemColor, bunch } = o;
  const S = len / Math.max(0.2, waveChord(curl));
  const roll = rng.range(0, 360);
  const w = [0, Math.cos(roll * D2R), Math.sin(roll * D2R)];
  const ks = k0.with({ group: 'vine', color: stemColor, color2: shade(stemColor, -0.15), wobble: Math.min(k0.defaults.wobble ?? 0.012, t * 0.3) });
  const kr = k0.with({ group: 'vine_stalks', merge: false, color: shade(stemColor, 0.05), wobble: 0 });
  const kb = k0.with({ group: 'berries', color: berryColor, wobble: 0.002 });
  const kl = k0.with({ group: 'vine_leaves', merge: false, color: leafColor, color2: shade(leafColor, -0.15), wobble: 0.004 });
  const parts = [];
  let p = [0, 0, 0], d = [1, 0, 0];
  const arcs = [];
  for (const [l, sgn] of [[0.25, 1], [0.5, -2], [0.25, 1]]) {
    const c = curl * Math.abs(sgn);
    const st = arcStem(ks, { start: p, dir: d, bendDir: vscale(w, sgn), len: S * l, curv: c, t0: t, t1: t, ext: t * 0.5, twist: rng.range(-30, 30), name: 'vine stem' });
    parts.push(st.part);
    arcs.push({ a: st, from: arcs.length ? arcs[arcs.length - 1].to : 0, to: (arcs.length ? arcs[arcs.length - 1].to : 0) + l });
    p = st.end; d = st.endDir;
  }
  const at = (f) => { for (const s of arcs) if (f <= s.to + 1e-9) return s.a.at((f - s.from) / (s.to - s.from)); return arcs[arcs.length - 1].a.at(1); };
  const dense = leafiness >= 0.35;
  // berry bunches hang from points along the stem (never right at the joints); on a leafy vine
  // they hang lower, below the leaf layer, so they still peek out
  const bunchF = [];
  for (let i = 0; i < berries; i++) {
    const f = lerp(0.1, 0.9, berries > 1 ? (i + rng.range(0.2, 0.8)) / berries : 0.5);
    const q = at(clamp(f, 0.08, 0.92));
    bunchF.push(clamp(f, 0.08, 0.92));
    parts.push(...berryBunch(kr, kb, rng, q.p, { n: bunch ?? rng.int(3, 5), r: berryR * rng.range(0.85, 1.1), color: berryColor, hang: dense ? rng.range(0.06, 0.09) : rng.range(0.02, 0.07) }));
  }
  // leaves. Sparse (leafiness < 0.35): about 34 per metre, each held out on its own stalk.
  // Leafy: broad ivy leaves in rings round the stem, shingled. The inner layer hugs it: centre
  // beside the stem, face tangent to it, pointing on along the vine, so every side is covered;
  // a looser outer layer (upper half) sticks out for the silhouette; a leaf caps each end.
  // Leaves under a berry bunch are left out so the berries show.
  const leafL = () => len * rng.range(0.15, 0.2);
  const ivy = (o2) => { const c = varyColor(leafColor, rng, 0.07); parts.push(leaf(kl, { W: o2.L * rng.range(0.9, 1.05), thick: Math.max(0.003, o2.L * 0.05), shape: 'ivy', color: c, color2: shade(c, -0.15), name: 'vine leaf', ...o2 })); };
  if (dense) {
    const spacing = len * 0.175 * 0.55 / Math.sqrt(leafiness);
    const rings = Math.max(2, Math.round(S / spacing));
    const m = 3;
    for (let r = 0; r < rings; r++) {
      const f = clamp((r + rng.range(0.35, 0.65)) / rings, 0.03, 0.97);
      const q = at(f);
      const up = perpPart(Y, q.d);
      const roll0 = (r % 2 ? 60 : 0) + rng.range(-20, 20);
      for (let j = 0; j < m; j++) {
        const side = perpAt(q.d, roll0 + (j * 360) / m + rng.range(-15, 15));
        if (vdot(side, Y) < -0.75 && bunchF.some((fb) => Math.abs(fb - f) < 0.045)) continue;
        const L = leafL();
        const out = rng.range(8, 22) * D2R;
        const dir = vnorm(vadd(vscale(q.d, Math.cos(out)), vscale(side, Math.sin(out))));
        ivy({ base: vadd(vsub(q.p, vscale(q.d, L * 0.42)), vscale(side, t * 0.55)), dir, normal: side, L, bend: rng.range(-12, 8), twist: rng.range(-15, 15) });
      }
      // outer layer: one leaf per ring, on the upper half, standing out from the stem
      if (rng.chance(clamp(leafiness, 0, 1))) {
        const side = perpPart(vadd(up, vscale(perpAt(q.d, rng.range(0, 360)), rng.range(0.6, 1.4))), q.d);
        const L = leafL() * 1.1;
        const a2 = rng.range(40, 70) * D2R;
        const dir = vnorm(vadd(vscale(q.d, Math.cos(a2) * (rng.chance(0.75) ? 1 : -1)), vscale(side, Math.sin(a2))));
        ivy({ base: vadd(q.p, vscale(side, t * 0.4)), dir, normal: vnorm(vadd(up, vscale(side, 0.4))), L, bend: rng.range(-30, 5), twist: rng.range(-25, 25) });
      }
    }
    // end caps: the stem's two ends disappear into a leaf
    for (const [f, sg] of [[0, -1], [1, 1]]) {
      const q = at(f);
      const up = perpPart(Y, q.d);
      for (const nrm of [up, perpAt(q.d, rng.range(60, 120))]) {
        const L = leafL();
        ivy({ base: vsub(q.p, vscale(q.d, sg * L * 0.3)), dir: vnorm(vadd(vscale(q.d, sg), vscale(nrm, 0.15))), normal: nrm, L, bend: rng.range(-15, 5), twist: rng.range(-20, 20) });
      }
    }
  } else {
    const nl = leafiness > 0.005 ? Math.max(1, Math.round(leafiness * 34 * len)) : 0;
    for (let i = 0; i < nl; i++) {
      const q = at(clamp((i + rng.range(0.15, 0.85)) / nl, 0.04, 0.96));
      const c = varyColor(leafColor, rng, 0.07);
      const side = perpAt(q.d, rng.range(0, 360));
      const pd = liftDir(vnorm(vadd(side, [0, 0.4, 0])), -0.3);
      const pe = vadd(q.p, vscale(pd, len * 0.06));
      parts.push(kr.rod({ from: q.p, to: pe, t: t * 0.35, t2: t * 0.25, color: shade(leafColor, -0.1), name: 'leaf stalk' }));
      const L = len * rng.range(0.16, 0.24);
      parts.push(leaf(kl, { base: pe, dir: liftDir(vnorm(vadd(pd, [rng.range(-0.3, 0.3), -0.2, rng.range(-0.3, 0.3)])), -0.6), normal: [0, 1, 0], L, W: L * rng.range(0.7, 0.95), thick: Math.max(0.003, L * 0.05), bend: rng.range(-35, 20), twist: rng.range(-25, 25), shape: 'heart', color: c, color2: shade(c, -0.15), name: 'vine leaf' }));
    }
  }
  if (tendrils) {
    const q = at(rng.range(0.3, 0.7));
    const td = vnorm(vadd(perpAt(q.d, rng.range(0, 360)), [0, 0.6, 0]));
    const tt = Math.max(0.0025, t * 0.18);
    const s1 = arcStem(kr, { start: q.p, dir: td, bendDir: perpAt(td, rng.range(0, 360)), len: len * 0.12, curv: rng.range(20, 50), t0: tt * 1.3, t1: tt, name: 'tendril' });
    parts.push(s1.part);
    parts.push(arcStem(kr, { start: s1.end, dir: s1.endDir, bendDir: perpAt(s1.endDir, rng.range(0, 360)), len: len * 0.1, curv: rng.range(280, 420), t0: tt, t1: tt * 0.7, name: 'tendril curl' }).part);
  }
  return parts;
}

export const vine_segment = defineGenerator({
  id: 'vine_segment', name: 'Vine segment (chainable)', category: 'plants',
  description: 'One piece of berry vine: starts at the origin heading +X and ends at (length, 0, 0) heading +X, so copies offset by `length` along X join end to end. `segments` chains several pieces in one go. thing.meta.chain lists the joints.',
  params: {
    length: num(0.2, 1.5, 0.01, 0.6),
    segments: int(1, 8, 1),
    turn: num(0, 45, 1),
    curl: num(0, 60, 1),
    thickness: num(0.008, 0.04, 0.001),
    berries: int(0, 8),
    berry_size: num(0.006, 0.03, 0.001),
    berry_color: berryParam(),
    bunch: int(1, 12),
    leafiness: num(0, 1),
    tendrils: yesno(),
    leaf_color: leafParam(),
  },
  build(P, rng, k0) {
    const len = P.num('length');
    const segs = P.int('segments');
    const turn = P.num('turn', 5, 25);
    const curl = P.num('curl', 15, 38);
    const t = P.num('thickness', 0.013, 0.022);
    const berries = P.int('berries', 2, 5);
    const berryR = P.num('berry_size', 0.012, 0.019);
    const bcName = P.pick('berry_color', { red: 3, purple: 2, blue: 2, black: 1.5, orange: 1, white: 0.5, green: 0.5 });
    const bunchSet = Number.isFinite(Number(P.raw('bunch'))) && P.raw('bunch') !== null && P.raw('bunch') !== '';
    const bunch = P.int('bunch', 3, 5);
    const leafiness = P.num('leafiness', 0.75, 0.95);
    const tendrils = P.yes('tendrils', 0.6);
    const lcName = P.pick('leaf_color', { green: 4, dark: 2, olive: 1, autumn: 1 });
    const berryColor = pick3(rng, BERRY[bcName], 0.03);
    const leafColor = pick3(rng, LEAF[lcName]);
    const stemColor = varyColor(mixColor(pick3(rng, BARK.brown), leafColor, 0.25), rng, 0.04);
    const parts = [];
    const joints = [];
    let pos = [0, 0, 0], yaw = 0;
    for (let i = 0; i < segs; i++) {
      const sr = rng.fork('segment' + i);
      const seg = vineSegment(k0, sr, { len, curl: curl * sr.range(0.8, 1.2), t, berries, berryR, berryColor, leafiness, tendrils, leafColor, stemColor, bunch: bunchSet ? bunch : null });
      const heading = rotY([1, 0, 0], yaw);
      parts.push(...placeParts(seg, { position: pos, rotation: [0, yaw, 0] }));
      const end = vadd(pos, vscale(heading, len));
      joints.push({ start: pos.map((v) => +v.toFixed(5)), end: end.map((v) => +v.toFixed(5)), yaw: +yaw.toFixed(3) });
      pos = end;
      yaw += rng.range(-turn, turn);
    }
    const last = joints[joints.length - 1];
    const t2 = thing('vine_segment', parts, { voxelSize: clamp(Math.min(t * 0.3, berryR * 0.3), 0.0028, 0.008), blend: clamp(t * 0.35, 0.004, 0.01) }, { ground: false, center: false });
    // chaining contract: segment i spans joints[i].start -> joints[i].end; the whole piece starts at
    // the origin heading +X; its far end is chain.end heading chain.heading (= +X rotated by chain.yaw about Y)
    t2.meta = { chain: { start: [0, 0, 0], startHeading: [1, 0, 0], end: last.end, heading: rotY([1, 0, 0], last.yaw).map((v) => +v.toFixed(5)), yaw: last.yaw, segmentLength: len, joints } };
    return t2;
  },
});

export const berry_cluster = defineGenerator({
  id: 'berry_cluster', name: 'Berry cluster', category: 'plants',
  description: 'A hanging bunch of grapes, currants or cherries on its stem.',
  params: {
    kind: choice(['grapes', 'currants', 'cherries']),
    count: int(3, 60),
    berry_size: num(0.006, 0.03, 0.001),
    length: num(0.05, 0.35),
    color: berryParam(),
    leaf: yesno(),
  },
  build(P, rng, k0) {
    const kind = P.pick('kind', { grapes: 3, currants: 2, cherries: 1.5 });
    // a small bunch by default (3-5 berries); count goes up to a full grape bunch
    const count = P.int('count', 3, 5);
    const r = P.num('berry_size', kind === 'grapes' ? 0.009 : kind === 'currants' ? 0.006 : 0.011, kind === 'grapes' ? 0.013 : kind === 'currants' ? 0.008 : 0.015);
    let Lb = P.num('length', kind === 'grapes' ? 0.14 : 0.08, kind === 'grapes' ? 0.24 : 0.14);
    // unless pinned, the stem shrinks with the berry count so a few berries do not hang off a long bare rachis
    if (P.raw('length') == null || P.raw('length') === '') Lb *= kind === 'grapes' ? clamp(Math.sqrt(count / 25), 0.3, 1) : kind === 'currants' ? clamp(count / 10, 0.45, 1) : 1;
    const cName = P.pick('color', kind === 'grapes' ? { purple: 3, green: 2, black: 1, red: 1 } : kind === 'currants' ? { red: 3, black: 2, white: 1 } : { red: 4, black: 1 });
    const hasLeaf = P.yes('leaf', 0.6);
    const bc = pick3(rng, BERRY[cName], 0.03);
    const stemC = varyColor('#6d6a3a', rng, 0.05);
    // raw: the rachis tapers to ~3 mm, under one voxel, and would break into islands if fused
    const ks = k0.with({ group: 'stem', merge: false, color: stemC, color2: shade(stemC, -0.15), wobble: 0.001 });
    const kp = k0.with({ group: 'pedicels', merge: false, color: stemC, wobble: 0 });
    const kb = k0.with({ group: 'berries', color: bc, color2: shade(bc, 0.18), wobble: 0.001 });
    const parts = [];
    const top = [0, Lb + 0.08, 0];
    const tS = Math.max(0.005, r * 0.55);
    // woody stem up top, hooked
    const peduncle = arcStem(ks, { start: top, dir: [rng.range(-0.3, 0.3), 1, rng.range(-0.3, 0.3)], bendDir: horiz(rng.range(0, 360)), len: rng.range(0.04, 0.07) * clamp(Lb / 0.12, 0.5, 1), curv: rng.range(20, 60), t0: tS * 1.2, t1: tS, name: 'stem' });
    parts.push(peduncle.part);
    const ball3 = (c, rr) => { const col = varyColor(bc, rng, 0.05); parts.push(ball(kb, rng, c, rr, { outline: OL.circle(rr, 12), color: col, color2: shade(col, 0.2), name: 'berry' })); };
    if (kind === 'cherries') {
      // a few long stalks hanging from one point, a cherry on each
      for (let i = 0; i < count; i++) {
        const az = (i * 360) / count + rng.range(-25, 25);
        const st = arcStem(kp, { start: top, dir: dirAE(az, -rng.range(50, 75)), bendDir: [0, -1, 0], len: Lb * rng.range(0.8, 1.1), curv: rng.range(15, 35), t0: tS * 0.6, t1: tS * 0.45, name: 'cherry stalk' });
        parts.push(st.part);
        ball3(vadd(st.end, vscale(st.endDir, r * 0.7)), r * rng.range(0.9, 1.1));
      }
    } else {
      // rachis hanging down, slightly curved; grapes fill a cone, currants dangle along a string
      const rach = arcStem(ks, { start: vadd(top, [0, tS * 0.6, 0]), dir: [rng.range(-0.15, 0.15), -1, rng.range(-0.15, 0.15)], bendDir: horiz(rng.range(0, 360)), len: Lb, curv: kind === 'currants' ? rng.range(20, 45) : rng.range(5, 15), t0: tS, t1: tS * 0.55, name: 'rachis' });
      parts.push(rach.part);
      for (let i = 0; i < count; i++) {
        const f = kind === 'grapes' ? Math.pow((i + rng.range(0.1, 0.9)) / count, 1.35) : (i + 0.6) / count;
        const q = rach.at(clamp(f, 0.04, 1));
        const rad = kind === 'grapes' ? (r * 0.7 + Lb * 0.2 * Math.pow(1 - f, 0.9)) * rng.range(0.7, 1.05) : r * 1.5;
        const out = perpAt(q.d, i * 137.5 + rng.range(-20, 20));
        const c = vadd(vadd(q.p, vscale(out, rad)), [0, -r * (kind === 'currants' ? 1.2 : 0.3), 0]);
        parts.push(kp.rod({ from: q.p, to: c, t: Math.max(0.0025, r * 0.22), name: 'pedicel' }));
        ball3(c, r * rng.range(0.88, 1.08));
      }
    }
    if (hasLeaf) {
      const lc = pick3(rng, LEAF.green);
      const kl = k0.with({ group: 'leaf', merge: false, color: lc, color2: shade(lc, -0.15), wobble: 0.003 });
      const ld = vnorm([rng.range(-1, 1), rng.range(0, 0.3), rng.range(-1, 1)]);
      const L = Lb * rng.range(0.45, 0.6) + 0.03;
      parts.push(leaf(kl, { base: vadd(top, [0, 0.01, 0]), dir: ld, normal: [0, 1, 0], L, W: L * 0.85, thick: Math.max(0.0025, L * 0.04), bend: rng.range(-60, -30), twist: rng.range(-20, 20), shape: 'heart', name: 'leaf' }));
    }
    return thing('berry_cluster', parts, { voxelSize: clamp(r * 0.32, 0.0022, 0.005), blend: clamp(r * 0.25, 0.002, 0.004) }, { center: true });
  },
});

// ============================================================================ bush

export const bush = defineGenerator({
  id: 'bush', name: 'Bush', category: 'plants',
  description: 'Rounded shrub: a few woody stems under a cloud of foliage clumps, with optional berries or flowers.',
  params: {
    width: num(0.4, 2),
    height: num(0.3, 1.8),
    clumps: int(6, 40),
    extras: choice(['none', 'berries', 'flowers']),
    leaves: leafParam(),
    extra_color: choice(['red', 'white', 'pink', 'yellow', 'blue', 'purple']),
  },
  build(P, rng, k0) {
    const W = P.num('width', 0.7, 1.3);
    const H = P.num('height', W * 0.55, W * 0.85);
    const nc = P.int('clumps', 12, 22);
    const extras = P.pick('extras', { none: 2, berries: 1.5, flowers: 1.5 });
    const leaves = P.pick('leaves', { green: 3, dark: 3, olive: 1, autumn: 0.5, blue: 0.5 });
    const ec = P.pick('extra_color', extras === 'berries' ? { red: 3, blue: 1, purple: 1, white: 0.5 } : { white: 2, pink: 2, yellow: 1.5, red: 1, purple: 1, blue: 0.5 });
    const voxel = clamp(Math.max(W, H) * 0.008, 0.005, 0.014);
    const parts = [];
    const wc = pick3(rng, BARK.brown);
    const kw = k0.with({ group: 'wood', color: wc, color2: shade(wc, -0.12) });
    const ns = rng.int(3, 6);
    for (let i = 0; i < ns; i++) {
      const az = (i * 360) / ns + rng.range(-25, 25);
      const st = arcStem(kw, { start: [Math.sin(az * D2R) * W * 0.04, 0, Math.cos(az * D2R) * W * 0.04], dir: dirAE(az, rng.range(55, 78)), bendDir: [0, 1, 0], len: H * rng.range(0.45, 0.6), curv: rng.range(10, 30), t0: Math.max(voxel * 3, W * 0.035), t1: Math.max(voxel * 2.5, W * 0.018), name: 'stem' });
      parts.push(st.part);
    }
    const lc = pick3(rng, LEAF[leaves]);
    const kf = k0.with({ group: 'foliage', color: lc, color2: shade(lc, -0.14), wobble: (k0.defaults.wobble ?? 0.012) * 1.5 });
    const rx = W / 2, ry = H;
    const rc0 = Math.min(W, H) * 0.24;
    const surf = [];
    for (let i = 0; i < nc; i++) {
      // spread over a dome (more near the surface), balls bigger low down
      const a = (i * 137.5 + rng.range(-20, 20)) * D2R;
      const phi = Math.acos(clamp(1 - 1.15 * ((i + 0.5) / nc), -0.15, 1)); // 0 top -> ~95 deg
      const sh = rng.range(0.6, 0.85);
      const dirv = [Math.sin(phi) * Math.sin(a), Math.cos(phi), Math.sin(phi) * Math.cos(a)];
      const c = [dirv[0] * rx * sh, H * 0.42 + dirv[1] * (ry - H * 0.42) * sh, dirv[2] * rx * sh];
      const rr = rc0 * rng.range(0.75, 1.15) * (1 + 0.25 * Math.sin(phi));
      c[1] = Math.max(c[1], rr * 0.55);
      parts.push(ball(kf, rng, c, rr, { outline: OL.blob(rr, 5, 0.22, rng, 10), color: varyColor(lc, rng, 0.07), name: 'leaf clump' }));
      surf.push({ c, r: rr, n: vnorm(vsub(c, [0, H * 0.35, 0])) });
    }
    if (extras !== 'none') {
      const ecol = extras === 'berries' ? pick3(rng, BERRY[ec] || BERRY.red, 0.03) : varyColor({ red: '#c2353a', white: '#efece2', pink: '#e7a0b4', yellow: '#efcf4a', blue: '#7c95d8', purple: '#9a6fc0' }[ec], rng, 0.04);
      const kx = k0.with({ group: extras, color: ecol, color2: shade(ecol, extras === 'berries' ? 0.2 : -0.12), wobble: 0.001 });
      const kp = k0.with({ group: 'petals', merge: false, color: ecol, color2: shade(ecol, -0.1), wobble: 0.001 });
      const n = rng.int(12, 26);
      const er = clamp(W * 0.022, Math.max(0.01, voxel * 2.6), 0.03);
      for (let i = 0; i < n; i++) {
        const s = rng.pick(surf);
        const dn = vnorm(vadd(s.n, [rng.range(-0.5, 0.5), rng.range(-0.2, 0.5), rng.range(-0.5, 0.5)]));
        const p = vadd(s.c, vscale(dn, s.r * 0.95));
        if (extras === 'berries') {
          for (let j = 0; j < rng.int(1, 3); j++) parts.push(ball(kx, rng, vadd(p, vscale(perpAt(dn, rng.range(0, 360)), er * 1.3 * j)), er * rng.range(0.85, 1.1), { name: 'berry' }));
        } else {
          // little five-petal flower facing out, a dot in the middle
          parts.push(ball(kx, rng, vadd(p, vscale(dn, er * 0.4)), er * 0.55, { color: varyColor('#e0b43a', rng, 0.05), name: 'flower centre' }));
          const roll = rng.range(0, 360);
          for (let j = 0; j < 5; j++) {
            const rd = perpAt(dn, roll + j * 72);
            parts.push(leaf(kp, { base: vadd(p, vscale(rd, er * 0.2)), dir: vnorm(vadd(rd, vscale(dn, 0.25))), normal: dn, L: er * 1.9, W: er * 1.3, thick: Math.max(0.002, er * 0.18), bend: 25, shape: 'oval', name: 'petal' }));
          }
        }
      }
    }
    return thing('bush', parts, { voxelSize: voxel, blend: voxel * 3 }, { center: true });
  },
});

// ============================================================================ corn

export const corn_stalk = defineGenerator({
  id: 'corn_stalk', name: 'Corn stalk', category: 'plants',
  description: 'Jointed maize stalk with long arching blade leaves, husked ears with silk and a tassel on top.',
  params: {
    height: num(1.4, 2.8),
    nodes: int(6, 12),
    ears: int(0, 3),
    droop: num(20, 160, 1),
    tassel: yesno(),
    color: choice(['green', 'ripe', 'dry']),
  },
  build(P, rng, k0) {
    const H = P.num('height', 1.9, 2.4);
    const n = P.int('nodes', 8, 11);
    const nEars = P.int('ears', 1, 2);
    const droop = P.num('droop', 70, 120);
    const hasTassel = P.yes('tassel', 0.9);
    const ck = P.pick('color', { green: 4, ripe: 2, dry: 1 });
    const C = {
      green: { stalk: '#6f8f3a', leaf: '#5f8a35', husk: '#7fa045', silk: '#c9a25a', tassel: '#c8b878' },
      ripe: { stalk: '#8f963f', leaf: '#7f9440', husk: '#b8b060', silk: '#8a5a32', tassel: '#b89a5a' },
      dry: { stalk: '#b8a06a', leaf: '#c2aa72', husk: '#cdb57c', silk: '#7a5232', tassel: '#a88a58' },
    }[ck];
    const voxel = 0.011;
    const sc = varyColor(C.stalk, rng, 0.04);
    const ks = k0.with({ group: 'stalk', color: sc, color2: shade(sc, -0.12), wobble: 0.003 });
    const kl = k0.with({ group: 'leaves', merge: false, color: C.leaf, wobble: 0.004 });
    const kr = k0.with({ group: 'tassel', merge: false, color: varyColor(C.tassel, rng, 0.04), wobble: 0 });
    const parts = [];
    const d0 = rng.range(0.034, 0.042), d1 = Math.max(voxel * 2.6, 0.028);
    // stalk: one gently wandering piece per internode, collars at the nodes
    const ys = [];
    for (let i = 0; i <= n; i++) ys.push(H * 0.9 * Math.pow(i / n, 1.12));
    let p = [0, 0, 0], d = vnorm([rng.range(-0.03, 0.03), 1, rng.range(-0.03, 0.03)]);
    const nodes = [];
    const lean = horiz(rng.range(0, 360));
    for (let i = 0; i < n; i++) {
      const len = ys[i + 1] - ys[i];
      const t0 = lerp(d0, d1, i / n), t1 = lerp(d0, d1, (i + 1) / n);
      const st = arcStem(ks, { start: p, dir: d, bendDir: vadd(lean, perpAt(d, rng.range(0, 360))), len, curv: rng.range(1, 6), t0, t1, ext: t1 * 0.3, name: 'internode' });
      parts.push(st.part);
      p = st.end; d = st.endDir;
      nodes.push({ p, d, t: t1 });
      if (i < n - 1) parts.push(ks.pillow({ outline: OL.circle(t1 * 0.78, 10), center: p, n: d, thickness: t1 * 0.6, name: 'node' }));
    }
    // brace roots
    for (let i = 0, nr = rng.int(3, 5); i < nr; i++) {
      const az = (i * 360) / nr + rng.range(-20, 20);
      parts.push(ks.rod({ from: [0, H * 0.05, 0], to: vadd([0, 0.004, 0], vscale(horiz(az), d0 * 1.8)), t: d0 * 0.4, t2: d0 * 0.3, name: 'brace root' }));
    }
    // leaves: alternate sides up the stalk, arching out and drooping
    const az0 = rng.range(0, 360);
    const Lmax = H * rng.range(0.34, 0.42);
    for (let i = 1; i < n - 1; i++) {
      const nd = nodes[i - 1];
      const f = i / n;
      const az = az0 + i * 180 + rng.range(-40, 40);
      const dir = dirAE(az, rng.range(48, 66));
      const L = Lmax * (1 - 0.45 * Math.pow(f, 1.5)) * rng.range(0.85, 1.1);
      const col = varyColor(C.leaf, rng, 0.06);
      parts.push(leaf(kl, { base: vsub(nd.p, [0, nd.t * 1.2, 0]), dir, normal: Y, L, W: L * rng.range(0.085, 0.11), thick: 0.004, bend: -droop * rng.range(0.75, 1.2) * (1 - 0.3 * f), twist: rng.range(-50, 50), shape: 'strap', color: col, color2: shade(col, -0.15), name: 'blade' }));
    }
    // ears
    const ke = k0.with({ group: 'ears', color: varyColor(C.husk, rng, 0.04), wobble: 0.002 });
    const kh = k0.with({ group: 'husks', merge: false, color: C.husk, wobble: 0.003 });
    const ksilk = k0.with({ group: 'silk', merge: false, color: varyColor(C.silk, rng, 0.05), wobble: 0 });
    for (let e = 0; e < nEars; e++) {
      const ni = clamp(Math.round(n * rng.range(0.42, 0.6)) - e * 2, 2, n - 2);
      const nd = nodes[ni - 1];
      const az = az0 + ni * 180 + 90 + rng.range(-30, 30);
      const dir = dirAE(az, rng.range(55, 72));
      const base = vadd(nd.p, vscale(horiz(az), nd.t * 0.3));
      const shank = vadd(base, vscale(dir, 0.04));
      parts.push(ks.rod({ from: base, to: shank, t: nd.t * 0.55, name: 'shank' }));
      const EL = rng.range(0.17, 0.24), ER = rng.range(0.022, 0.03);
      parts.push(...ke.lathe({ profile: [[ER * 0.6, 0], [ER, EL * 0.18], [ER * 1.02, EL * 0.6], [ER * 0.7, EL * 0.9], [ER * 0.2, EL]], base: shank, axis: dir, mode: 'silhouette', copies: 2, name: 'ear' }));
      const roll = rng.range(0, 360);
      for (let j = 0, nh = rng.int(3, 4); j < nh; j++) {
        const rd = perpAt(dir, roll + (j * 360) / nh);
        const hb = vadd(shank, vscale(rd, ER * 0.6));
        parts.push(leaf(kh, { base: hb, dir: vnorm(vadd(dir, vscale(rd, 0.12))), normal: vscale(rd, -1), L: EL * rng.range(1.0, 1.2), W: ER * 2.4, thick: 0.004, bend: rng.range(8, 20), shape: 'lance', widest: 0.35, color: varyColor(C.husk, rng, 0.06), name: 'husk' }));
      }
      const tip = vadd(shank, vscale(dir, EL * 1.05));
      for (let j = 0, ns = rng.int(5, 9); j < ns; j++) {
        const sd = vnorm(vadd(dir, vscale(perpAt(dir, rng.range(0, 360)), rng.range(0.4, 0.9))));
        parts.push(arcStem(ksilk, { start: tip, dir: sd, bendDir: [0, -1, 0], len: rng.range(0.05, 0.1), curv: rng.range(30, 80), t0: 0.004, t1: 0.003, name: 'silk' }).part);
      }
    }
    // tassel: a central spike and drooping side branches
    const top = nodes[n - 1];
    if (hasTassel) {
      const spike = arcStem(kr, { start: top.p, dir: top.d, bendDir: perpAt(top.d, rng.range(0, 360)), len: H * rng.range(0.1, 0.14), curv: rng.range(5, 20), t0: d1 * 0.5, t1: 0.004, name: 'tassel spike' });
      parts.push(spike.part);
      for (let j = 0, nb = rng.int(6, 10); j < nb; j++) {
        const q = spike.at(rng.range(0.05, 0.35));
        const bd = dirAE(j * 137.5 + rng.range(-15, 15), rng.range(25, 55));
        parts.push(arcStem(kr, { start: q.p, dir: bd, bendDir: [0, -1, 0], len: H * rng.range(0.06, 0.1), curv: rng.range(30, 80), t0: 0.006, t1: 0.003, name: 'tassel branch' }).part);
      }
    }
    return thing('corn_stalk', parts, { voxelSize: voxel, blend: 0.018 }, { center: true });
  },
});

// ============================================================================ flower

const PETAL = { white: '#f0ede4', yellow: '#efc63a', red: '#c4282e', pink: '#e78aa8', purple: '#8d5fb5', orange: '#e8792c', blue: '#6f8fd8' };

export const flower = defineGenerator({
  id: 'flower', name: 'Flower', category: 'plants',
  description: 'A single flower on its stem: daisy, tulip, sunflower or rose.',
  params: {
    kind: choice(['daisy', 'tulip', 'sunflower', 'rose']),
    height: num(0.15, 2.4),
    petals: int(5, 30),
    petal_color: choice(['default', ...Object.keys(PETAL)], 'default'),
    leaves: int(0, 6),
    nod: num(0, 60, 1),
  },
  build(P, rng, k0) {
    const kind = P.pick('kind');
    const H = P.num('height', ...({ daisy: [0.3, 0.5], tulip: [0.32, 0.5], sunflower: [1.4, 2.0], rose: [0.4, 0.65] }[kind]));
    const np = P.int('petals', ...({ daisy: [14, 22], tulip: [6, 6], sunflower: [18, 26], rose: [11, 15] }[kind]));
    const pcName = P.pick('petal_color', { default: 1 });
    const nl = P.int('leaves', ...({ daisy: [2, 4], tulip: [2, 2], sunflower: [4, 6], rose: [2, 4] }[kind]));
    const nod = P.num('nod', ...({ daisy: [10, 30], tulip: [0, 8], sunflower: [30, 55], rose: [5, 20] }[kind]));
    const def = { daisy: 'white', tulip: rng.pick(['red', 'yellow', 'pink', 'purple', 'orange']), sunflower: 'yellow', rose: rng.pick(['red', 'pink', 'white', 'yellow']) }[kind];
    const pc = varyColor(PETAL[pcName === 'default' ? def : pcName], rng, 0.04);
    const big = kind === 'sunflower';
    const voxel = big ? 0.007 : 0.0032;
    const stemT = big ? rng.range(0.028, 0.036) : Math.max(voxel * 2.6, H * 0.02);
    const gc = pick3(rng, LEAF.green);
    // small flowers keep a raw stem (a 7 mm stem is only ~2 voxels: the merge makes it lumpy)
    const ks = k0.with({ group: 'stem', merge: big, color: gc, color2: shade(gc, -0.12), wobble: big ? 0.003 : 0.0006 });
    const kl = k0.with({ group: 'leaves', merge: false, color: gc, color2: shade(gc, -0.15), wobble: big ? 0.006 : 0.002 });
    const kp = k0.with({ group: 'petals', merge: false, color: pc, color2: shade(pc, -0.12), wobble: big ? 0.004 : 0.0015 });
    const parts = [];
    const az = rng.range(0, 360);
    const stemLen = H * (kind === 'tulip' || kind === 'rose' ? 0.86 : 0.93);
    const stem = arcStem(ks, { start: [0, 0, 0], dir: dirAE(az, rng.range(84, 90)), bendDir: horiz(az), len: stemLen, curv: nod * 0.6, t0: stemT, t1: stemT * (big ? 0.7 : 0.8), name: 'stem' });
    parts.push(stem.part);
    // head axis: the stem tip heading nodded further
    let A = stem.endDir;
    if (kind === 'sunflower' || kind === 'daisy') A = vnorm(vadd(A, vscale(horiz(az), Math.tan(nod * 0.5 * D2R) * 1.2)));
    const hc = stem.end;
    if (kind === 'daisy' || kind === 'sunflower') {
      const Rc = big ? H * rng.range(0.07, 0.09) : H * rng.range(0.035, 0.045);
      const cc = big ? varyColor('#4a2e1a', rng, 0.05) : varyColor('#e0a92a', rng, 0.05);
      const kc = k0.with({ group: 'stem', merge: big, color: cc, color2: shade(cc, -0.15), wobble: 0.002 });
      parts.push(kc.pillow({ outline: OL.circle(Rc, 12), center: vadd(hc, vscale(A, Rc * 0.15)), n: A, thickness: Rc * (big ? 0.5 : 0.7), name: 'disc' }));
      if (big) parts.push(ks.pillow({ outline: OL.circle(Rc * 1.05, 12), center: vsub(hc, vscale(A, Rc * 0.15)), n: A, thickness: Rc * 0.5, name: 'receptacle' }));
      const rings = big ? 2 : 1;
      const roll = rng.range(0, 360);
      for (let r = 0; r < rings; r++) {
        for (let j = 0; j < np; j++) {
          const rd = perpAt(A, roll + (j + r * 0.5) * (360 / np) + rng.range(-4, 4));
          const L = Rc * (big ? rng.range(0.85, 1.1) : rng.range(1.6, 2.1));
          const pdir = vnorm(vadd(rd, vscale(A, big ? -0.08 - r * 0.12 : rng.range(0.05, 0.25))));
          const col = varyColor(pc, rng, 0.05);
          parts.push(leaf(kp, { base: vadd(vadd(hc, vscale(rd, Rc * 0.82)), vscale(A, -r * Rc * 0.08)), dir: pdir, normal: A, L, W: L * (big ? 0.34 : 0.3), thick: big ? 0.004 : 0.0016, bend: big ? rng.range(-25, 5) : rng.range(5, 25), twist: rng.range(-15, 15), shape: 'lance', widest: 0.5, color: col, color2: shade(col, -0.12), name: 'petal' }));
        }
      }
      if (big) {
        for (let j = 0; j < 10; j++) {
          const rd = perpAt(A, j * 36 + rng.range(-8, 8));
          parts.push(leaf(kl, { base: vadd(hc, vscale(rd, Rc * 0.7)), dir: vnorm(vadd(rd, vscale(A, -0.6))), normal: vscale(A, -1), L: Rc * 0.55, W: Rc * 0.3, thick: 0.004, bend: -20, shape: 'lance', name: 'bract' }));
        }
      }
    } else {
      // cup flowers: petals stand round the axis, faces inward, curled toward it
      const Rc = H * (kind === 'tulip' ? rng.range(0.035, 0.045) : rng.range(0.04, 0.05));
      parts.push(ks.pillow({ outline: OL.circle(Rc * 0.55, 10), center: hc, n: A, thickness: Rc * 0.6, name: 'receptacle' }));
      const mid = Math.max(4, Math.round(np * 0.35));
      const layers = kind === 'tulip' ? [{ n: Math.ceil(np / 2), L: Rc * 3.2, open: 0.2, bend: 28, inset: 0.45 }, { n: Math.floor(np / 2), L: Rc * 3.1, open: 0.28, bend: 26, inset: 0.55 }]
        : [{ n: 3, L: Rc * 1.4, open: 0.0, bend: 95, inset: 0.15 }, { n: mid, L: Rc * 1.9, open: 0.3, bend: 70, inset: 0.35 }, { n: Math.max(5, np - 3 - mid), L: Rc * 2.4, open: 1.1, bend: 40, inset: 0.6 }];
      let roll = rng.range(0, 360);
      layers.forEach((ly, li) => {
        roll += 360 / ly.n / 2;
        for (let j = 0; j < ly.n; j++) {
          const rd = perpAt(A, roll + (j * 360) / ly.n + rng.range(-6, 6));
          const pdir = vnorm(vadd(A, vscale(rd, ly.open + rng.range(-0.05, 0.08))));
          const col = varyColor(li === 0 && kind === 'rose' ? shade(pc, -0.06) : pc, rng, 0.04);
          parts.push(leaf(kp, { base: vadd(hc, vscale(rd, Rc * ly.inset)), dir: pdir, normal: vscale(rd, -1), L: ly.L, W: ly.L * (kind === 'tulip' ? 0.62 : 0.95), thick: 0.0022, bend: ly.bend * rng.range(0.85, 1.15), shape: kind === 'tulip' ? 'oval' : 'heart', widest: 0.6, color: col, color2: shade(col, -0.12), name: 'petal' }));
        }
      });
      if (kind === 'rose') for (let j = 0; j < 5; j++) {
        const rd = perpAt(A, j * 72 + rng.range(-8, 8));
        parts.push(leaf(kl, { base: vadd(hc, vscale(rd, Rc * 0.3)), dir: vnorm(vadd(rd, vscale(A, -0.3))), normal: vscale(A, -1), L: Rc * 1.4, W: Rc * 0.45, thick: 0.002, bend: -40, shape: 'lance', name: 'sepal' }));
      }
    }
    // leaves
    const kls = k0.with({ group: 'leaf_stalks', merge: false, color: gc, wobble: 0 });
    for (let i = 0; i < nl; i++) {
      const laz = az + i * 160 + rng.range(-30, 30);
      if (kind === 'tulip') {
        const L = H * rng.range(0.5, 0.7);
        parts.push(leaf(kl, { base: [0, 0.005, 0], dir: dirAE(laz, rng.range(68, 80)), normal: vscale(horiz(laz), -1), L, W: L * rng.range(0.2, 0.26), thick: 0.003, bend: -rng.range(20, 50), twist: rng.range(-30, 30), shape: 'lance', widest: 0.3, name: 'leaf' }));
        continue;
      }
      const q = stem.at(lerp(0.15, 0.7, nl > 1 ? i / (nl - 1) : 0.4));
      const L = big ? H * rng.range(0.14, 0.18) : H * rng.range(0.16, 0.26);
      const ld = dirAE(laz, rng.range(15, 40));
      const base = vadd(q.p, vscale(horiz(laz), stemT * 0.3));
      let lb = base;
      if (big || kind === 'rose') {
        const pe = vadd(base, vscale(ld, L * 0.25));
        parts.push(kls.rod({ from: base, to: pe, t: stemT * 0.35, t2: stemT * 0.25, name: 'leaf stalk' }));
        lb = pe;
      }
      parts.push(leaf(kl, { base: lb, dir: ld, normal: Y, L, W: L * (big ? 0.85 : kind === 'rose' ? 0.55 : 0.28), thick: big ? 0.004 : 0.0018, bend: -rng.range(15, 45), twist: rng.range(-20, 20), shape: big ? 'heart' : kind === 'rose' ? 'oval' : 'lance', name: 'leaf' }));
    }
    return thing('flower', parts, { voxelSize: voxel, blend: voxel * 1.8 }, { center: true });
  },
});

// ============================================================================ fern

export const fern = defineGenerator({
  id: 'fern', name: 'Fern', category: 'plants',
  description: 'Clump of arching fronds lined with pinnae, with a few curled fiddleheads.',
  params: {
    fronds: int(4, 16),
    length: num(0.25, 1.1),
    arch: num(20, 140, 1),
    pinnae: int(6, 18),
    fiddleheads: int(0, 4),
    leaves: leafParam(),
  },
  build(P, rng, k0) {
    const nf = P.int('fronds', 8, 12);
    const Lf = P.num('length', 0.45, 0.75);
    const arch = P.num('arch', 55, 100);
    const np = P.int('pinnae', 10, 14);
    const nfh = P.int('fiddleheads', 0, 3);
    const lk = P.pick('leaves', { green: 4, dark: 2, olive: 1, autumn: 0.3, blue: 0.5 });
    const lc = pick3(rng, LEAF[lk]);
    const kr = k0.with({ group: 'rachis', merge: false, color: shade(lc, -0.12), wobble: 0 });
    const kp = k0.with({ group: 'pinnae', merge: false, color: lc, color2: shade(lc, -0.15), wobble: 0.002 });
    const parts = [];
    const cc = varyColor('#5a4632', rng, 0.05);
    const kc = k0.with({ group: 'crown', color: cc, color2: shade(cc, -0.1) });
    for (let i = 0; i < 4; i++) parts.push(ball(kc, rng, [rng.range(-0.03, 0.03), 0.025, rng.range(-0.03, 0.03)], rng.range(0.03, 0.045), { name: 'crown' }));
    const az0 = rng.range(0, 360);
    for (let i = 0; i < nf; i++) {
      const az = az0 + i * 137.5 + rng.range(-10, 10);
      const el = rng.range(52, 80);
      const L = Lf * rng.range(0.75, 1.1);
      const start = [Math.sin(az * D2R) * 0.02, 0.03, Math.cos(az * D2R) * 0.02];
      const r = arcStem(kr, { start, dir: dirAE(az, el), bendDir: vadd(horiz(az), [0, -1.5, 0]), len: L, curv: arch * rng.range(0.8, 1.2), t0: 0.008, t1: 0.003, name: 'rachis' });
      parts.push(r.part);
      const B = vnorm(vcross(r.u, r.b));
      const col = varyColor(lc, rng, 0.05);
      const n = np + rng.int(-1, 1);
      for (let j = 0; j < n; j++) {
        const f = 0.14 + (0.84 * j) / Math.max(1, n - 1);
        const q = r.at(f);
        const pl = L * 0.22 * Math.pow(Math.sin(Math.PI * clamp(f * 0.92 + 0.06, 0, 1)), 0.7);
        if (pl < 0.012) continue;
        const N = vnorm(vcross(q.d, B));
        for (const sd of [1, -1]) {
          const pd = vnorm(vadd(vscale(B, sd), vscale(q.d, 0.5)));
          parts.push(leaf(kp, { base: q.p, dir: pd, normal: N, L: pl, W: pl * 0.32, thick: 0.0025, bend: -rng.range(5, 25), twist: rng.range(-10, 10) * sd, shape: 'lance', widest: 0.3, color: varyColor(col, rng, 0.03), name: 'pinna' }));
        }
      }
    }
    for (let i = 0; i < nfh; i++) {
      const az = rng.range(0, 360);
      const s1 = arcStem(kr, { start: [Math.sin(az * D2R) * 0.015, 0.03, Math.cos(az * D2R) * 0.015], dir: dirAE(az, rng.range(70, 85)), bendDir: horiz(az), len: Lf * rng.range(0.15, 0.25), curv: rng.range(10, 25), t0: 0.009, t1: 0.008, name: 'fiddlehead stalk' });
      parts.push(s1.part);
      parts.push(arcStem(kr, { start: s1.end, dir: s1.endDir, bendDir: horiz(az), len: 0.06, curv: rng.range(300, 360), t0: 0.008, t1: 0.006, color: lc, name: 'fiddlehead' }).part);
    }
    return thing('fern', parts, { voxelSize: 0.008, blend: 0.012 }, { center: true });
  },
});

// ============================================================================ cactus

/**
 * Ribbed column of revolution along `axis` from `base`: a round core at (1 - depth) of the
 * profile plus thin fins of the full silhouette through the axis (each fin = two ribs). Thin
 * fins leave real grooves between the ribs (lathe's own fins are fat enough to close them).
 */
function ribbedColumn(k, { profile, base, axis, ribs, depth = 0.2, name = 'column', roll = 0 }) {
  const ax = vnorm(axis);
  const maxR = Math.max(...profile.map((q) => q[0]));
  const nf = Math.max(3, Math.round(ribs / 2));
  const core = profile.map(([r, h]) => [r * (1 - depth), h]);
  const parts = k.lathe({ profile: core, base, axis: ax, mode: 'silhouette', copies: 3, name: name + ' core' });
  const sil = OL.fromProfile(profile);
  const m = clamp((maxR * Math.PI) / (2 * nf) * 0.55, 0.004, maxR * 0.3);
  for (let i = 0; i < nf; i++) {
    const u = perpAt(ax, roll + (i * 180) / nf);
    parts.push(k.pillow({ outline: sil, center: base, u, v: ax, thickness: m * 2, puff: 2, name: name + ' rib' }));
  }
  return parts;
}

export const cactus = defineGenerator({
  id: 'cactus', name: 'Cactus', category: 'plants',
  description: 'Ribbed columnar cactus with arms, squat barrel cactus, or prickly-pear paddles.',
  params: {
    kind: choice(['column', 'barrel', 'paddle']),
    height: num(0.15, 3),
    arms: int(0, 4),
    ribs: int(6, 20),
    flowers: yesno(),
    color: choice(['green', 'blue', 'yellow']),
  },
  build(P, rng, k0) {
    const kind = P.pick('kind', { column: 3, barrel: 1.5, paddle: 2 });
    const H = P.num('height', ...({ column: [1.2, 2.2], barrel: [0.3, 0.6], paddle: [0.6, 1.1] }[kind]));
    const nArms = P.int('arms', 1, 3);
    const ribs = P.int('ribs', kind === 'barrel' ? 14 : 10, kind === 'barrel' ? 20 : 14);
    const flowers = P.yes('flowers', 0.4);
    const ck = P.pick('color', { green: 4, blue: 1.5, yellow: 1 });
    const col = varyColor({ green: '#5b7a3c', blue: '#5c7d6e', yellow: '#7d8a3e' }[ck], rng, 0.05);
    const k = k0.with({ group: 'cactus', color: col, color2: shade(col, -0.14) });
    const fcol = varyColor(rng.pick(['#e9d7f0', '#f2e2a0', '#e8607a', '#f0a640', '#f5f0e6']), rng, 0.04);
    const kf = k0.with({ group: 'flowers', color: fcol, color2: shade(fcol, -0.12), wobble: 0.002 });
    const parts = [];
    const tops = [];
    let voxel;
    if (kind === 'paddle') {
      voxel = clamp(H * 0.008, 0.005, 0.01);
      const s0 = H * rng.range(0.28, 0.34);
      let count = 0;
      const pad = (base, dir, u, s, depth) => {
        if (count >= 14) return;
        count++;
        const rx = s * rng.range(0.55, 0.7);
        const c = vadd(base, vscale(dir, s * 0.92));
        const th = Math.max(voxel * 4, s * rng.range(0.2, 0.26));
        parts.push(k.pillow({ outline: OL.ellipse(rx, s, 12), center: c, u, v: dir, thickness: th, color: varyColor(col, rng, 0.04), name: 'pad' }));
        const nk = depth <= 0 ? 0 : rng.int(depth >= 2 ? 2 : 1, 3);
        const thetas = [];
        for (let i = 0; i < nk; i++) thetas.push(lerp(-65, 65, nk > 1 ? i / (nk - 1) : 0.5) + rng.range(-12, 12));
        for (const th2 of thetas) {
          const a = th2 * D2R;
          const rim = vadd(c, vadd(vscale(dir, Math.cos(a) * s * 0.92), vscale(u, Math.sin(a) * rx * 0.92)));
          let cd = vnorm(vadd(vscale(dir, Math.cos(a)), vscale(u, Math.sin(a))));
          cd = liftDir(cd, 0.15, 0.25);
          const yaw = rng.range(-70, 70);
          const cu = perpPart(rotY(u, yaw), cd);
          pad(vsub(rim, vscale(cd, s * 0.22)), cd, cu, s * rng.range(0.72, 0.88), depth - 1);
        }
        if (nk === 0 || rng.chance(0.3)) tops.push({ p: vadd(c, vscale(dir, s * 0.95)), d: dir, r: rx });
      };
      pad([0, -s0 * 0.15, 0], [0, 1, 0], horiz(rng.range(0, 360)), s0, rng.int(2, 3));
      // fruit (tunas) along the top rims
      if (flowers || rng.chance(0.5)) {
        const tc = varyColor(flowers ? fcol : '#a8324a', rng, 0.04);
        for (const t of tops.slice(0, 6)) for (let i = 0, nn = rng.int(1, 3); i < nn; i++) {
          const off = vscale(perpAt(t.d, rng.range(0, 360)), t.r * rng.range(0, 0.4));
          parts.push(kf.pillow({ outline: OL.ellipse(H * 0.03, H * 0.045, 10), center: vadd(vadd(t.p, off), vscale(t.d, H * 0.02)), u: perpAt(t.d, 0), v: t.d, thickness: H * 0.05, color: tc, name: 'fruit' }));
        }
      }
    } else {
      const R = kind === 'barrel' ? H * rng.range(0.42, 0.55) : H * rng.range(0.075, 0.095);
      voxel = clamp(((R * Math.PI) / ribs) * 0.55 / 2.2, 0.004, 0.014);
      const prof = kind === 'barrel'
        ? [[R * 0.7, 0], [R * 0.95, H * 0.25], [R, H * 0.55], [R * 0.82, H * 0.85], [R * 0.45, H * 0.98], [R * 0.15, H]]
        : [[R * 0.88, 0], [R, H * 0.08], [R * rng.range(0.95, 1.05), H * 0.6], [R * 0.92, H * 0.88], [R * 0.62, H * 0.97], [R * 0.2, H]];
      parts.push(...ribbedColumn(k, { profile: prof, base: [0, 0, 0], axis: [0, 1, 0], ribs, roll: rng.range(0, 180), name: 'body' }));
      tops.push({ p: [0, H, 0], d: [0, 1, 0], r: R * 0.6 });
      if (kind === 'column') {
        const az0 = rng.range(0, 360);
        for (let i = 0; i < nArms; i++) {
          const az = az0 + (i * 360) / Math.max(1, nArms) + rng.range(-35, 35);
          const y = H * rng.range(0.3, 0.6);
          const Ra = R * rng.range(0.6, 0.75);
          const elbow = arcStem(k, { start: vadd([0, y, 0], vscale(horiz(az), R * 0.4)), dir: dirAE(az, rng.range(-5, 15)), bendDir: [0, 1, 0], len: R * rng.range(1.6, 2.2) + Ra, curv: rng.range(75, 95), t0: Ra * 2, t1: Ra * 2, name: 'arm elbow' });
          parts.push(elbow.part);
          const ha = Math.min(H - y, H * rng.range(0.18, 0.35));
          const ap = [[Ra, 0], [Ra * 1.02, ha * 0.5], [Ra * 0.9, ha * 0.85], [Ra * 0.55, ha * 0.97], [Ra * 0.15, ha]];
          const ab = vsub(elbow.end, vscale(elbow.endDir, Ra * 0.3));
          parts.push(...ribbedColumn(k, { profile: ap, base: ab, axis: elbow.endDir, ribs: Math.max(6, ribs - 2), roll: rng.range(0, 180), name: 'arm' }));
          tops.push({ p: vadd(ab, vscale(elbow.endDir, ha)), d: elbow.endDir, r: Ra * 0.6 });
        }
      }
      if (flowers) {
        const kp = k0.with({ group: 'petals', merge: false, color: fcol, color2: shade(fcol, -0.1), wobble: 0.001 });
        for (const t of tops) {
          const nfl = kind === 'barrel' ? rng.int(4, 7) : rng.int(1, 2);
          for (let i = 0; i < nfl; i++) {
            const rd = perpAt(t.d, (i * 360) / nfl + rng.range(-20, 20));
            const fp = vadd(t.p, vscale(rd, kind === 'barrel' ? t.r * 0.5 : t.r * 0.25 * i));
            const fr = clamp(H * (kind === 'barrel' ? 0.05 : 0.025), 0.015, 0.04);
            parts.push(kf.pillow({ outline: OL.circle(fr * 0.45, 8), center: vadd(fp, vscale(t.d, fr * 0.2)), n: t.d, thickness: fr * 0.6, color: varyColor('#e7c04a', rng, 0.05), name: 'flower centre' }));
            for (let j = 0; j < 7; j++) {
              const pd = perpAt(t.d, j * (360 / 7) + rng.range(-8, 8));
              parts.push(leaf(kp, { base: vadd(fp, vscale(pd, fr * 0.2)), dir: vnorm(vadd(pd, vscale(t.d, 0.7))), normal: vscale(pd, -1), L: fr * 1.3, W: fr * 0.6, thick: 0.002, bend: -20, shape: 'oval', name: 'petal' }));
            }
          }
        }
      }
    }
    return thing('cactus', parts, { voxelSize: voxel, blend: voxel * (kind === 'paddle' ? 2 : 1.1) }, { center: true });
  },
});

// ============================================================================ fractal cactus (nopal)

/**
 * Prickly-pear pad outline, base at (0,0), tip at (0,L): an obovate oval W wide, pinched to
 * `narrow` x the width toward the base where it joins its parent.
 */
function padOutline(W, L, narrow = 0.5, n = 14) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const y = (L / 2) * (1 + Math.cos(a));
    const s = 1 - (1 - narrow) * Math.pow(clamp(1 - y / (L * 0.58), 0, 1), 1.5);
    pts.push([(W / 2) * Math.sin(a) * s, y]);
  }
  return OL.polygon(pts, true);
}

const NOPAL = { green: '#5d8a38', blue: '#5f8670', yellow: '#86973c', purple: '#6f6a52' };
const MAX_LOBES = 150;

export const fractal_cactus = defineGenerator({
  id: 'fractal_cactus', name: 'Fractal cactus (nopal)', category: 'plants',
  description: 'Prickly-pear / nopal: a low wide base pad whose rim sprouts fat paddles, each sprouting smaller paddles, down to tiny nubs, all fused into one skin.',
  params: {
    levels: int(1, 6, 4),
    lobes: int(1, 6),
    ratio: num(0.4, 0.8),
    regularity: num(0, 1),
    flatness: num(0.2, 0.8),
    base_width: num(0.2, 1.2),
    fruit: yesno('no'),
    color: choice(Object.keys(NOPAL), 'green'),
  },
  build(P, rng, k0) {
    const levels = P.int('levels');
    const lobesSet = P.raw('lobes') != null && Number.isFinite(Number(P.raw('lobes')));
    const lobes = P.int('lobes', 2, 3);
    const ratio = P.num('ratio', 0.55, 0.64);
    const reg = P.num('regularity', 0.35, 0.65);
    const flat = P.num('flatness', 0.44, 0.54);
    const Wb = P.num('base_width', 0.42, 0.6);
    const fruit = P.yes('fruit', 0);
    const ck = P.pick('color');
    const col = varyColor(NOPAL[ck], rng, 0.04);
    const young = mixColor(col, '#b4c45a', 0.35); // new pads come out lighter
    const k = k0.with({ group: 'nopal', color: col, color2: shade(col, -0.14), wobble: Math.min(k0.defaults.wobble ?? 0.012, 0.006) });
    const irr = 1 - reg;
    const parts = [];
    const lobesOut = []; // { level, L, W, th, base, d, w }
    const padParts = new Set();
    // base: a low canoe of a pad on its edge, leaning back a little, long axis horizontal
    const yaw = rng.range(0, 360);
    const bl = vnorm(horiz(yaw)); // long axis
    const bn0 = horiz(yaw + 90);
    const lean = rng.range(10, 25) * D2R;
    const bn = vnorm(vadd(vscale(bn0, Math.cos(lean)), [0, Math.sin(lean), 0])); // pad normal, tipped up
    const bup = vcross(bn, bl); // in-plane "up"
    const sgnUp = bup[1] < 0 ? -1 : 1;
    const bu = vscale(bup, sgnUp);
    const Hb = Wb * rng.range(0.38, 0.48);
    const thB = Hb * flat * 1.9;
    // outline in (bl, bu): flat-ish bottom, ends swept up like a canoe, gently dished top
    const bpts = [];
    const nb = 16;
    for (let i = 0; i < nb; i++) {
      const a = (i / nb) * Math.PI * 2;
      const x = Math.cos(a), yv = Math.sin(a);
      const y = yv >= 0 ? yv * (1 - 0.18 * (1 - x * x)) : yv * 0.85;
      bpts.push([(Wb / 2) * x, (Hb / 2) * y + (Hb * 0.22) * x * x]);
    }
    const bc = [0, Hb * 0.45, 0];
    parts.push(k.pillow({ outline: OL.polygon(bpts, true), center: bc, u: bl, v: bu, thickness: thB, color: varyColor(col, rng, 0.03), name: 'base pad' }));
    lobesOut.push({ level: 0, L: Wb, W: Hb, th: thB });
    // rim emitters for the base: along its top edge
    const baseRim = (x) => {
      const xx = x / (Wb / 2);
      const top = (Hb / 2) * (1 - 0.18 * (1 - xx * xx)) * Math.sqrt(Math.max(0, 1 - xx * xx)) + Hb * 0.22 * xx * xx;
      return vadd(bc, vadd(vscale(bl, x), vscale(bu, top)));
    };
    const queue = [];
    const nBase = levels <= 1 ? 0 : lobesSet ? lobes : rng.int(3, 5);
    for (let i = 0; i < nBase; i++) {
      const fx = nBase > 1 ? lerp(-0.62, 0.62, i / (nBase - 1)) + rng.range(-0.08, 0.08) * irr : 0;
      const rim = baseRim(fx * (Wb / 2));
      // lean outward along the canoe, and front / back off its plane
      let d = vnorm(vadd(vadd(Y, vscale(bl, fx * rng.range(0.9, 1.4))), vscale(bn, (i % 2 ? 1 : -1) * rng.range(0.15, 0.45))));
      const s = (1 - 0.35 * Math.abs(fx)) * rng.range(1 - 0.3 * irr, 1 + 0.15 * irr);
      queue.push({ rim, d, wRef: bl, L: Wb * ratio * 1.25 * s, level: 1, main: i === Math.floor(nBase / 2) });
    }
    // breadth first, so the part cap trims the deepest level evenly
    while (queue.length && lobesOut.length < MAX_LOBES) {
      const c = queue.shift();
      const { level } = c;
      const last = level >= levels - 1;
      const aspect = lerp(0.56, 0.78, clamp(level / 4, 0, 1)) * rng.range(1 - 0.12 * irr, 1 + 0.12 * irr);
      const L = c.L, W = L * aspect;
      const th = W * flat * lerp(1, 1.25, clamp(level / 4, 0, 1)); // the small ones are plumper
      // roll the pad about its own axis so neighbours are not coplanar
      const w0 = perpPart(c.wRef, c.d);
      const roll = rng.range(25, 80) * (rng.chance(0.5) ? 1 : -1) * lerp(0.6, 1, irr);
      const w = vnorm(vadd(vscale(w0, Math.cos(roll * D2R)), vscale(vcross(c.d, w0), Math.sin(roll * D2R))));
      const ov = lerp(0.26, 0.34, clamp(level / 4, 0, 1));
      const base = vsub(c.rim, vscale(c.d, L * ov));
      const tint = mixColor(col, young, clamp(level / Math.max(1, levels - 1), 0, 1));
      // small lobes get a smaller fillet so the blend does not melt them into their parent
      parts.push(k.pillow({ outline: padOutline(W, L, 0.5), center: base, u: w, v: c.d, thickness: th, blend: th < Wb * 0.1 ? th * 0.45 : null, color: varyColor(tint, rng, 0.03), color2: shade(tint, -0.14), name: level >= 3 ? 'nub' : 'pad' }));
      padParts.add(parts[parts.length - 1]);
      lobesOut.push({ level, L, W, th, base, d: c.d, w });
      if (last) continue;
      // children along the upper rim (psi measured from the tip, degrees)
      // the last generation is a crown of 3-5 little nubs
      const n = lobesSet ? lobes : level >= levels - 2 ? rng.int(3, 5) : Math.max(1, lobes + (rng.chance(0.4 * irr) ? -1 : 0));
      const span = n > 1 ? lerp(50, 70, rng.next()) : 0;
      const mainI = Math.floor(n / 2);
      for (let i = 0; i < n; i++) {
        const psi = (n > 1 ? lerp(-span, span, i / (n - 1)) : 0) + rng.range(-12, 12) * irr;
        const a = psi * D2R;
        const yy = (L / 2) * (1 + Math.cos(a));
        const sN = 1 - 0.5 * Math.pow(clamp(1 - yy / (L * 0.58), 0, 1), 1.5);
        const rim = vadd(base, vadd(vscale(w, (W / 2) * Math.sin(a) * sN), vscale(c.d, yy)));
        let d = vnorm(vadd(vscale(w, Math.sin(a) * 1.1), vscale(c.d, Math.cos(a))));
        // tip forward / back out of the parent's plane, and keep growing upward-ish
        d = vnorm(vadd(d, vscale(vcross(c.d, w), rng.range(-0.45, 0.45))));
        d = liftDir(d, 0.05, 0.25);
        const main = i === mainI;
        const sz = (1 - 0.22 * Math.abs(Math.sin(a))) * rng.range(1 - 0.3 * irr, 1 + 0.15 * irr) * (main ? 1.08 : 1);
        // only the main child is sure to carry on; side ones branch on with a chance (regularity)
        const goOn = main || rng.chance(lerp(0.15, 0.85, reg));
        const nl = goOn ? level + 1 : levels - 1; // a side lobe that stops is drawn as the last level
        queue.push({ rim, d, wRef: w, L: L * ratio * sz * (goOn ? 1 : Math.pow(ratio, Math.max(0, levels - 2 - level))), level: nl, main });
      }
    }
    // fruit (tunas): small plump ovoids on the rims of the outer pads
    if (fruit) {
      const fc = varyColor(rng.pick(['#a8304a', '#b83a5a', '#c8574a', '#d08a3a']), rng, 0.04);
      const kf = k0.with({ group: 'fruit', color: fc, color2: shade(fc, -0.15), wobble: 0.002 });
      const outer = lobesOut.filter((l) => l.level >= 1 && l.level <= Math.max(1, levels - 2));
      const fr = clamp(Wb * 0.05, 0.012, 0.04);
      for (const l of outer.slice(0, 10)) {
        for (let i = 0, m = rng.int(1, 3); i < m; i++) {
          const a = rng.range(-60, 60) * D2R;
          const p = vadd(l.base, vadd(vscale(l.w, (l.W / 2) * Math.sin(a) * 0.95), vscale(l.d, (l.L / 2) * (1 + Math.cos(a) * 0.97))));
          const fd = vnorm(vadd(vscale(l.w, Math.sin(a)), vscale(l.d, Math.cos(a))));
          parts.push(kf.pillow({ outline: padOutline(fr * 1.5, fr * 2.2, 0.6, 10), center: vsub(p, vscale(fd, fr * 0.5)), u: perpPart(l.w, fd), v: fd, thickness: fr * 1.4, name: 'fruit' }));
        }
      }
    }
    // voxel: the whole plant at about 1 % of the base width; lobes thinner than ~4 voxels keep a
    // finer fine-detail voxel so the tiny nubs survive fusing (see README "fine detail")
    const voxel = clamp(Wb * 0.0105, 0.003, 0.012);
    for (const p of parts) {
      if (!padParts.has(p)) continue;
      const th = 2 * (p.inflate.maxThickness ?? 0);
      if (th > 0 && th < voxel * 4) { p.detail = true; p.detailVoxel = Math.max(voxel / 4, th / 4.5); }
    }
    const t = thing('fractal_cactus', parts, { voxelSize: voxel, blend: voxel * 2.6 }, { center: true });
    t.meta = { lobes: lobesOut.length, levels };
    return t;
  },
});

// ============================================================================ reeds

export const reeds = defineGenerator({
  id: 'reeds', name: 'Reeds / tall grass', category: 'plants',
  description: 'Clump of tall twisting blades: cattails with brown heads, or seeding grass.',
  params: {
    kind: choice(['cattail', 'grass']),
    height: num(0.4, 2.2),
    blades: int(5, 40),
    heads: int(0, 8),
    spread: num(0.03, 0.4),
    droop: num(0, 90, 1),
    color: choice(['green', 'dry', 'blue']),
  },
  build(P, rng, k0) {
    const kind = P.pick('kind');
    const H = P.num('height', kind === 'cattail' ? 1.1 : 0.6, kind === 'cattail' ? 1.6 : 1.1);
    const nb = P.int('blades', kind === 'cattail' ? 9 : 18, kind === 'cattail' ? 15 : 30);
    const nh = P.int('heads', kind === 'cattail' ? 2 : 3, kind === 'cattail' ? 4 : 7);
    const spread = P.num('spread', 0.06, 0.15);
    const droop = P.num('droop', 15, 50);
    const ck = P.pick('color', { green: 4, dry: 1.5, blue: 1 });
    const lc = varyColor({ green: '#6a8a3c', dry: '#b9a46a', blue: '#6a8a7a' }[ck], rng, 0.05);
    const kl = k0.with({ group: 'blades', merge: false, color: lc, color2: shade(lc, -0.15), wobble: 0.002 });
    const ks = k0.with({ group: 'stems', merge: false, color: shade(lc, -0.05), wobble: 0 });
    const kh = k0.with({ group: 'heads', merge: false, color: varyColor(kind === 'cattail' ? '#5a3a22' : '#c8b47a', rng, 0.05), wobble: 0.001 });
    const parts = [];
    for (let i = 0; i < nb; i++) {
      const az = i * 137.5 + rng.range(-20, 20);
      const rr = spread * Math.sqrt(rng.next());
      const base = [Math.sin(az * D2R) * rr, 0.002, Math.cos(az * D2R) * rr];
      const L = H * rng.range(0.55, 0.95) * (kind === 'grass' ? 0.9 : 1);
      const W = kind === 'cattail' ? rng.range(0.016, 0.026) : rng.range(0.008, 0.014);
      const d = dirAE(az + rng.range(-25, 25), rng.range(72, 88));
      const col = varyColor(lc, rng, 0.06);
      parts.push(leaf(kl, { base, dir: d, normal: perpPart(horiz(az), d), L, W, thick: 0.003, bend: -droop * rng.range(0.4, 1.5), twist: rng.range(40, 140) * (rng.chance(0.5) ? 1 : -1), shape: 'strap', color: col, color2: shade(col, -0.15), name: 'blade' }));
    }
    for (let i = 0; i < nh; i++) {
      const az = rng.range(0, 360);
      const rr = spread * 0.6 * Math.sqrt(rng.next());
      const base = [Math.sin(az * D2R) * rr, 0, Math.cos(az * D2R) * rr];
      const L = H * rng.range(0.85, 1.05);
      const st = arcStem(ks, { start: base, dir: dirAE(az, rng.range(80, 89)), bendDir: horiz(az), len: L, curv: rng.range(2, kind === 'grass' ? 35 : 10), t0: kind === 'cattail' ? 0.009 : 0.005, t1: kind === 'cattail' ? 0.007 : 0.003, name: 'stem' });
      parts.push(st.part);
      if (kind === 'cattail') {
        const hl = rng.range(0.12, 0.18), ht = rng.range(0.028, 0.036);
        const q = st.at(1 - (hl + 0.08) / L);
        parts.push(kh.rod({ from: q.p, to: vadd(q.p, vscale(q.d, hl)), t: ht, t2: ht * 0.92, name: 'cattail head' }));
        parts.push(ks.rod({ from: vadd(q.p, vscale(q.d, hl)), to: st.end, t: 0.005, t2: 0.003, name: 'spike' }));
      } else {
        // seed head: drooping spikelets near the tip
        for (let j = 0; j < 6; j++) {
          const q = st.at(rng.range(0.82, 1));
          const sd = vnorm(vadd(q.d, vscale(perpAt(q.d, rng.range(0, 360)), 0.7)));
          parts.push(leaf(kh, { base: q.p, dir: sd, normal: perpPart(Y, sd), L: H * 0.06, W: H * 0.012, thick: 0.003, bend: -30, shape: 'lance', widest: 0.5, name: 'spikelet' }));
        }
      }
    }
    // a tuft of mud / roots the clump grows out of
    const mc = varyColor('#4a3c2c', rng, 0.05);
    const km = k0.with({ group: 'base', color: mc, color2: shade(mc, -0.1) });
    parts.push(km.pillow({ outline: OL.blob(spread + 0.04, 5, 0.25, rng, 10), center: [0, 0.012, 0], n: [0, 1, 0], thickness: 0.035, name: 'root clump' }));
    return thing('reeds', parts, { voxelSize: 0.008, blend: 0.012 }, { center: true });
  },
});

// ============================================================================ potted plant

export const potted_plant = defineGenerator({
  id: 'potted_plant', name: 'Potted plant', category: 'plants',
  description: 'A terracotta or glazed pot with soil and a houseplant: broad leaves, snake plant or spider plant.',
  params: {
    plant: choice(['broadleaf', 'snake', 'spider']),
    pot: choice(['terracotta', 'glazed', 'enamel']),
    pot_size: num(0.07, 0.25),
    leaves: int(4, 30),
    leaf_size: num(0.5, 1.6),
  },
  build(P, rng, k0) {
    const plant = P.pick('plant');
    const potKind = P.pick('pot', { terracotta: 3, glazed: 2, enamel: 1 });
    const R = P.num('pot_size', 0.1, 0.16);
    const nl = P.int('leaves', ...({ broadleaf: [6, 9], snake: [6, 9], spider: [18, 26] }[plant]));
    const ls = P.num('leaf_size', 0.85, 1.2);
    const pc = potKind === 'terracotta' ? varyColor('#b4673f', rng, 0.05) : potKind === 'glazed' ? varyColor(rng.pick(['#3f6b8a', '#6a8a5a', '#a8443a', '#d8cfb4', '#2f3f5c']), rng, 0.04) : varyColor(rng.pick(['#e9e4d4', '#b2453a', '#2f3f5c']), rng, 0.03);
    const kp = k0.with({ group: 'pot', color: pc, color2: shade(pc, -0.15), wobble: 0.0015 });
    const parts = [];
    const h = R * rng.range(1.0, 1.35);
    const rb = R * rng.range(0.68, 0.8);
    const prof = potKind === 'terracotta'
      ? [[rb, 0], [R * 0.95, h - h * 0.18], [R * 1.08, h - h * 0.17], [R * 1.08, h]]
      : [[rb, 0], [R * 0.98, h * 0.6], [R, h * 0.85], [R * 0.96, h]];
    parts.push(...kp.lathe({ profile: prof, base: [0, 0, 0], hollow: { wall: Math.max(0.008, R * 0.07), floor: 0.012 }, name: 'pot' }));
    const sc = varyColor('#3f2e22', rng, 0.05);
    const soilY = h * 0.86;
    parts.push(k0.with({ group: 'soil', color: sc, color2: shade(sc, 0.1) }).disc({ r: R * 0.93, h: 0.02, base: [0, soilY - 0.018, 0], front: 0.008, name: 'soil' }));
    const lc = pick3(rng, plant === 'snake' ? LEAF.dark : LEAF.green);
    const kl = k0.with({ group: 'leaves', merge: false, color: lc, color2: shade(lc, -0.15), wobble: 0.003 });
    const kst = k0.with({ group: 'stems', merge: false, color: shade(lc, 0.05), wobble: 0 });
    const s = R * 2 * ls;
    const az0 = rng.range(0, 360);
    for (let i = 0; i < nl; i++) {
      const az = az0 + i * 137.5 + rng.range(-15, 15);
      const rr = R * 0.25 * Math.sqrt(rng.next());
      const base = [Math.sin(az * D2R) * rr, soilY, Math.cos(az * D2R) * rr];
      const col = varyColor(lc, rng, 0.05);
      if (plant === 'broadleaf') {
        const st = arcStem(kst, { start: base, dir: dirAE(az, rng.range(55, 82)), bendDir: horiz(az), len: s * rng.range(0.6, 1.1), curv: rng.range(15, 45), t0: 0.008, t1: 0.006, name: 'leaf stalk' });
        parts.push(st.part);
        const ld = liftDir(vnorm(vadd(st.endDir, vscale(horiz(az), 0.6))), -0.3);
        const L = s * rng.range(0.7, 1.0);
        parts.push(leaf(kl, { base: vsub(st.end, vscale(ld, 0.005)), dir: ld, normal: Y, L, W: L * rng.range(0.5, 0.62), thick: 0.004, bend: -rng.range(15, 45), twist: rng.range(-20, 20), shape: 'oval', widest: 0.45, color: col, color2: shade(col, -0.15), name: 'leaf' }));
      } else if (plant === 'snake') {
        const L = s * rng.range(1.6, 2.6);
        const ec = mixColor(col, '#c9c25a', 0.6);
        parts.push(leaf(kl, { base: vsub(base, [0, 0.01, 0]), dir: dirAE(az, rng.range(74, 88)), normal: perpPart(horiz(az + 90), [0, 1, 0]), L, W: L * rng.range(0.11, 0.15), thick: 0.01, bend: rng.range(-15, 15), twist: rng.range(30, 90) * (rng.chance(0.5) ? 1 : -1), shape: 'lance', widest: 0.5, color: col, color2: ec, name: 'sword leaf' }));
      } else {
        const L = s * rng.range(1.1, 1.7);
        parts.push(leaf(kl, { base, dir: dirAE(az, rng.range(45, 75)), normal: Y, L, W: L * rng.range(0.06, 0.08), thick: 0.003, bend: -rng.range(70, 140), twist: rng.range(-25, 25), shape: 'strap', color: col, color2: mixColor(col, '#e8e2c0', 0.6), name: 'blade' }));
      }
    }
    return thing('potted_plant', parts, { voxelSize: clamp(R * 0.035, 0.0035, 0.007), blend: clamp(R * 0.05, 0.004, 0.01) }, { center: true });
  },
});
