// Junk generators: lumpy blobs, piles, drawer contents, nonsense gizmos, containers, rubble.
// These deliberately roam widely through shape space; weights are exposed as params.
import * as OL from '../outlines.js';
import { thing, pickColor, shade, varyColor, PALETTES, rotateAbout, translateParts, placeParts, settle, partsBounds, pileUp, scatterInto, vnorm, vcross, vadd, vscale, perpendicular, dir } from '../build.js';
import { defineGenerator, num, int, choice, yesno } from '../params.js';
import * as IT from './items.js';
import { buildCrate, buildBarrel, buildBucket, buildSack, buildTool } from './farm.js';
import { fillRegion } from './common.js';

const isRaw = (k) => k.defaults.merge === false;
const ALL_COLORS = Object.keys(PALETTES).filter((n) => !['books', 'food'].includes(n));

function randomUnit(rng) {
  for (let i = 0; i < 20; i++) {
    const v = [rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)];
    const l = Math.hypot(...v);
    if (l > 0.1 && l <= 1) return vscale(v, 1 / l);
  }
  return [0, 1, 0];
}

/** A random 2D outline of roughly `s` size from a weighted family. */
export function randomOutline(rng, s, weights = null) {
  const fam = rng.weighted(Object.entries(weights || { blob: 4, superellipse: 2, ngon: 1.5, capsule: 2, horseshoe: 1, star: 0.7, stroke: 2, trapezoid: 1, arch: 1, cross: 0.6, lShape: 0.6, teardrop: 1, wavy: 0.6, profile: 1.5 }));
  const a = s * rng.range(0.6, 1.2), b = s * rng.range(0.3, 1.0);
  switch (fam) {
    case 'blob': return OL.blob(a / 2, rng.int(2, 5), rng.range(0.15, 0.6), rng, 32);
    case 'superellipse': return OL.superellipse(a / 2, b / 2, rng.range(1.5, 6), 36);
    case 'ngon': return OL.ngon(rng.int(3, 8), a / 2, rng.range(0, 1));
    case 'capsule': return OL.taperedCapsule(a, b * 0.5, b * rng.range(0.2, 0.7));
    case 'horseshoe': return OL.horseshoe(a / 2, Math.max(0.01, b * 0.25), rng.range(30, 160), rng.range(0, 360));
    case 'star': return OL.star(rng.int(4, 8), a / 2, a / 2 * rng.range(0.45, 0.75), rng.range(0, 1));
    case 'stroke': {
      const n = rng.int(3, 6);
      const path = [];
      let p = [0, 0], ang = rng.range(0, Math.PI * 2);
      for (let i = 0; i < n; i++) { path.push(p); ang += rng.range(-1.1, 1.1); p = [p[0] + Math.cos(ang) * a / n * 1.5, p[1] + Math.sin(ang) * a / n * 1.5]; }
      path.push(p);
      return OL.center(OL.strokePath(path, [b * 0.35, b * rng.range(0.15, 0.4)], { smooth: 1 }));
    }
    case 'trapezoid': return OL.trapezoid(a, a * rng.range(0.3, 1.2), b, rng.range(0, b * 0.2));
    case 'arch': return OL.arch(a, b * 1.3, a * rng.range(0.2, 0.5));
    case 'cross': return OL.cross(a, a * rng.range(0.6, 1.2), b * 0.35);
    case 'lShape': return OL.center(OL.lShape(a, b * 1.3, a * 0.3, b * 0.35));
    case 'teardrop': return OL.teardrop(b * 0.4, a);
    case 'wavy': return OL.wavyRect(a, b, rng.int(2, 5), b * 0.1, rng.pick(['top', 'both']));
    default: {
      const n = rng.int(3, 6);
      const prof = [[a * rng.range(0.1, 0.35), 0]];
      for (let i = 1; i <= n; i++) prof.push([a * rng.range(0.08, 0.45), (b * 1.5 * i) / n]);
      return OL.center(OL.fromProfile(prof));
    }
  }
}

function paletteFor(rng, mode) {
  if (mode === 'mono') { const base = pickColor(rng, rng.pick(ALL_COLORS)); return () => varyColor(base, rng, 0.06); }
  if (mode === 'duo') { const a = pickColor(rng, rng.pick(ALL_COLORS)), b = pickColor(rng, rng.pick(ALL_COLORS)); return () => varyColor(rng.chance(0.6) ? a : b, rng, 0.05); }
  if (mode === 'rusty') return () => pickColor(rng, rng.pick(['rust', 'rust', 'castIron', 'galvanized', 'weatheredWood']));
  if (mode === 'wood') return () => pickColor(rng, rng.pick(['pine', 'oak', 'walnut', 'weatheredWood']));
  return () => pickColor(rng, rng.pick(ALL_COLORS));
}

/** Lumpy blob assembly (parts around the origin). */
export function buildBlob(k, rng, { n = 5, size = 0.25, colors = 'mono', gouge = 0.15, flatness = 0.4 } = {}) {
  const col = paletteFor(rng, colors);
  const parts = [];
  const centers = [[0, 0, 0]];
  for (let i = 0; i < n; i++) {
    const s = size * rng.range(0.3, 0.75);
    const ol = randomOutline(rng, s);
    const u = randomUnit(rng);
    const v = perpendicular(u, randomUnit(rng));
    const base = rng.pick(centers);
    const c = vadd(base, vscale(randomUnit(rng), size * rng.range(0.1, 0.35)));
    const sub = i > 1 && !isRaw(k) && rng.chance(gouge);
    const flat = rng.chance(flatness);
    let p;
    if (flat) {
      const depth = s * rng.range(0.15, 0.6);
      p = k.solid({ outline: ol, u, v, n: vcross(u, v), back: vsub3(c, vscale(vcross(u, v), depth / 2)), depth, front: depth * rng.range(0.1, 0.4), color: col(), op: sub ? 'subtract' : 'add', name: sub ? 'gouge' : 'lump' });
    } else {
      p = k.pillow({ outline: ol, u, v, center: c, thickness: rng.chance(0.5) ? null : s * rng.range(0.2, 0.7), puff: rng.range(0.5, 1.3), color: col(), op: sub ? 'subtract' : 'add', name: sub ? 'gouge' : 'lump' });
    }
    parts.push(p);
    if (!sub) centers.push(c);
  }
  return parts;
}
const vsub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

export const junk_blob = defineGenerator({
  id: 'junk_blob', name: 'Junk blob', category: 'junk',
  params: {
    pieces: int(2, 12),
    size: num(0.05, 0.8),
    colors: choice(['mono', 'duo', 'multi', 'rusty', 'wood']),
    gouge: num(0, 0.6, 0.05),
    flatness: num(0, 1, 0.05),
    blend: num(0.003, 0.08, 0.001),
  },
  build(P, rng, k0) {
    const n = P.int('pieces', 3, 9);
    const size = P.num('size', 0.08, 0.45);
    const colors = P.pick('colors');
    const gouge = P.num('gouge', 0, 0.3);
    const flatness = P.num('flatness', 0.2, 0.6);
    const blend = P.num('blend', size * 0.05, size * 0.2);
    const parts = buildBlob(k0.with({ group: 'blob', wobble: (k0.defaults.wobble || 0) * 2 }), rng, { n, size, colors, gouge, flatness });
    const v = Math.max(0.003, Math.min(0.012, size / 40));
    return thing('junk_blob', settle(parts), { voxelSize: v, blend }, { center: true });
  },
});

// ============================================================================ random_gizmo
export function buildGizmo(k, rng, { size = 0.35, complexity = 6, palette = 'machine' } = {}) {
  const raw = isRaw(k);
  const body = palette === 'machine' ? pickColor(rng, rng.pick(['greenPaint', 'greyPaint', 'redEnamel', 'navyEnamel', 'castIron', 'butter', 'mint', 'rust', 'duckEgg'])) : pickColor(rng, rng.pick(ALL_COLORS));
  const metal = pickColor(rng, rng.pick(['brass', 'chrome', 'galvanized', 'castIron', 'copper', 'rust']));
  const accent = pickColor(rng, rng.pick(['redEnamel', 'butter', 'bakelite', 'ivory', 'castIron', 'brass']));
  const kb = k.with({ color: body, color2: pickColor(rng, 'rust') });
  const kd = raw ? kb : k.with({ group: (k.defaults.group || 'gizmo') + '_detail', merge: false, wobble: (k.defaults.wobble || 0) * 0.5 });
  const parts = [];
  // body
  const kind = rng.pick(['box', 'box', 'drum', 'tank', 'blob', 'stack']);
  const W = size * rng.range(0.6, 1.0), H = size * rng.range(0.4, 0.9), D = size * rng.range(0.4, 0.8);
  let bodyBox; // [min, max]
  let legH = rng.chance(0.4) ? size * rng.range(0.08, 0.2) : 0;
  if (kind === 'box' || kind === 'stack') {
    bodyBox = [[-W / 2, legH, -D / 2], [W / 2, legH + H, D / 2]];
    parts.push(kb.block({ min: bodyBox[0], max: bodyBox[1], facing: rng.pick(['+z', '+y', '+x']), corner: Math.min(W, H, D) * rng.range(0.02, 0.2), name: 'housing' }));
    if (kind === 'stack') {
      const W2 = W * rng.range(0.4, 0.8), H2 = H * rng.range(0.3, 0.6), D2 = D * rng.range(0.5, 0.9);
      parts.push(kb.block({ min: [-W2 / 2 + W * 0.1, legH + H - 0.005, -D2 / 2], max: [W2 / 2 + W * 0.1, legH + H + H2, D2 / 2], facing: '+z', corner: Math.min(W2, H2) * 0.15, color: shade(body, 0.06), name: 'upper housing' }));
      bodyBox[1][1] += H2;
    }
  } else if (kind === 'drum') {
    const r = Math.min(W, D) / 2;
    parts.push(kb.disc({ r, h: H, base: [0, legH, 0], front: r * 0.15, name: 'drum' }));
    bodyBox = [[-r, legH, -r], [r, legH + H, r]];
  } else if (kind === 'tank') {
    const r = Math.min(W, H) / 2;
    const L = W * rng.range(1.0, 1.6);
    parts.push(...kb.lathe({ profile: [[r * 0.3, 0], [r * 0.9, L * 0.1], [r, L * 0.3], [r, L * 0.7], [r * 0.9, L * 0.9], [r * 0.3, L]], base: [-L / 2, legH + r, 0], axis: '+x', mode: raw ? 'silhouette' : 'auto', copies: raw ? 1 : 2, name: 'tank' }));
    bodyBox = [[-L / 2, legH, -r], [L / 2, legH + 2 * r, r]];
    if (!legH) legH = 0;
  } else {
    parts.push(kb.puff({ outline: OL.blob(W / 2, 3, 0.25, rng), thickness: H, center: [0, legH + H / 2, 0], name: 'lump body' }));
    bodyBox = [[-W / 2, legH, -W / 2], [W / 2, legH + H, W / 2]];
  }
  const [bmin, bmax] = bodyBox;
  const faces = [
    { n: [0, 0, 1], pt: () => [rng.range(bmin[0], bmax[0]) * 0.8, rng.range(bmin[1] + (bmax[1] - bmin[1]) * 0.15, bmax[1] - (bmax[1] - bmin[1]) * 0.15), bmax[2]] },
    { n: [0, 1, 0], pt: () => [rng.range(bmin[0], bmax[0]) * 0.7, bmax[1], rng.range(bmin[2], bmax[2]) * 0.7] },
    { n: [1, 0, 0], pt: () => [bmax[0], rng.range(bmin[1] + (bmax[1] - bmin[1]) * 0.15, bmax[1] - (bmax[1] - bmin[1]) * 0.15), rng.range(bmin[2], bmax[2]) * 0.7] },
    { n: [-1, 0, 0], pt: () => [bmin[0], rng.range(bmin[1] + (bmax[1] - bmin[1]) * 0.15, bmax[1] - (bmax[1] - bmin[1]) * 0.15), rng.range(bmin[2], bmax[2]) * 0.7] },
  ];
  const sizeK = size / 0.35;
  for (let i = 0; i < complexity; i++) {
    const f = rng.weighted([[faces[0], 3], [faces[1], 2], [faces[2], 1.2], [faces[3], 1.2]]);
    const at = f.pt();
    const what = rng.weighted([['knob', 3], ['pipe', 2.5], ['plate', 2], ['gauge', 1.5], ['handle', 1.5], ['horn', 0.8], ['crank', 0.8], ['vents', 1], ['lever', 1], ['wheel', 0.6], ['spring', 0.5], ['lamp', 0.6]]);
    const nv = f.n;
    if (what === 'knob') {
      parts.push(...kd.knob({ at, n: nv, r: 0.015 * sizeK * rng.range(0.7, 1.4), depth: 0.02 * sizeK, style: rng.pick(['pointer', 'dome', 'mushroom', 'tbar', 'ball']), angle: rng.range(0, 180), color: rng.chance(0.5) ? accent : metal, name: 'knob' }));
    } else if (what === 'pipe') {
      const out = rng.range(0.04, 0.12) * sizeK;
      const p1 = vadd(at, vscale(nv, out));
      const drop = [rng.range(-0.1, 0.1) * sizeK, -rng.range(0.05, 0.2) * sizeK, rng.range(-0.05, 0.1) * sizeK];
      const p2 = vadd(p1, drop);
      const t = rng.range(0.012, 0.03) * sizeK;
      parts.push(kb.rod({ from: vsub3(at, vscale(nv, 0.01)), to: p1, t, color: metal, name: 'pipe' }));
      parts.push(kb.rod({ from: p1, to: [p2[0], Math.max(t / 2, p2[1]), p2[2]], t, color: metal, name: 'pipe' }));
      parts.push(...kd.knob({ at: p1, n: nv, r: t * 0.8, depth: t * 0.3, style: 'disc', color: metal, name: 'elbow' }));
    } else if (what === 'plate') {
      const pw = rng.range(0.05, 0.14) * sizeK, ph = rng.range(0.03, 0.1) * sizeK;
      const fr = Math.abs(nv[1]) > 0.5 ? { u: [1, 0, 0], v: [0, 0, -1] } : { u: vcross([0, 1, 0], nv), v: [0, 1, 0] };
      parts.push(kd.solid({ outline: OL.roundedRect(pw, ph, Math.min(pw, ph) * 0.15), u: fr.u, v: fr.v, n: nv, back: vsub3(at, vscale(nv, 0.002)), depth: 0.006, front: 0.002, color: rng.chance(0.5) ? metal : accent, name: 'plate' }));
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        const rp = vadd(vadd(at, vscale(fr.u, sx * (pw / 2 - 0.006))), vscale(fr.v, sy * (ph / 2 - 0.006)));
        parts.push(...kd.knob({ at: vadd(rp, vscale(nv, 0.004)), n: nv, r: 0.0035, depth: 0.003, style: 'dome', color: metal, name: 'rivet', wobble: 0 }));
      }
    } else if (what === 'gauge') {
      const r = rng.range(0.02, 0.045) * sizeK;
      parts.push(...kd.knob({ at, n: nv, r: r * 1.15, depth: 0.012 * sizeK, style: 'disc', color: metal, name: 'gauge bezel' }));
      parts.push(...kd.knob({ at: vadd(at, vscale(nv, 0.012 * sizeK)), n: nv, r, depth: 0.002, style: 'disc', color: pickColor(rng, 'ivory'), name: 'gauge face' }));
      const tip = vadd(vadd(at, vscale(nv, 0.016 * sizeK)), vscale(perpendicular(nv, randomUnit(rng)), r * 0.8));
      parts.push(kd.rod({ from: vadd(at, vscale(nv, 0.016 * sizeK)), to: tip, t: 0.003, color: '#7a2a1e', name: 'needle' }));
    } else if (what === 'handle') {
      const side = Math.abs(nv[1]) > 0.5 ? [1, 0, 0] : vcross([0, 1, 0], nv);
      const L = rng.range(0.05, 0.12) * sizeK;
      parts.push(...kd.handle({ a: vsub3(at, vscale(side, L)), b: vadd(at, vscale(side, L)), n: nv, standoff: 0.03 * sizeK, t: 0.012 * sizeK, style: rng.pick(['bar', 'bow']), color: rng.chance(0.5) ? metal : accent, name: 'handle' }));
    } else if (what === 'horn') {
      const L = rng.range(0.06, 0.15) * sizeK, r0 = rng.range(0.01, 0.02) * sizeK, r1 = rng.range(0.03, 0.06) * sizeK;
      parts.push(...kb.lathe({ profile: [[r0, 0], [r0 * 1.1, L * 0.6], [r1, L]], base: vsub3(at, vscale(nv, 0.005)), axis: nv, color: metal, name: 'horn' }));
    } else if (what === 'crank') {
      const p1 = vadd(at, vscale(nv, 0.03 * sizeK));
      const side = perpendicular(nv, randomUnit(rng));
      const p2 = vadd(p1, vscale(side, 0.07 * sizeK));
      parts.push(kd.rod({ from: at, to: p1, t: 0.012 * sizeK, color: metal, name: 'crank shaft' }));
      parts.push(kd.rod({ from: p1, to: p2, t: 0.012 * sizeK, color: metal, name: 'crank arm' }));
      parts.push(kd.rod({ from: p2, to: vadd(p2, vscale(nv, 0.035 * sizeK)), t: 0.016 * sizeK, color: accent, name: 'crank grip' }));
    } else if (what === 'vents') {
      const side = Math.abs(nv[1]) > 0.5 ? [1, 0, 0] : vcross([0, 1, 0], nv);
      const up = vcross(nv, side);
      const n = rng.int(3, 6);
      for (let j = 0; j < n; j++) {
        const c = vadd(at, vscale(up, (j - (n - 1) / 2) * 0.014 * sizeK));
        parts.push(kb.rod({ from: vsub3(c, vscale(side, 0.04 * sizeK)), to: vadd(c, vscale(side, 0.04 * sizeK)), t: 0.006 * sizeK, color: shade(body, -0.1), name: 'vent louvre' }));
      }
    } else if (what === 'lever') {
      const tip = vadd(vadd(at, vscale(nv, 0.03 * sizeK)), vscale(randomUnit(rng), 0.08 * sizeK));
      parts.push(kd.rod({ from: at, to: tip, t: 0.008 * sizeK, color: metal, name: 'lever' }));
      parts.push(...kd.knob({ at: tip, n: vnorm(vsub3(tip, at)), r: 0.012 * sizeK, depth: 0.012 * sizeK, style: 'ball', color: accent, name: 'lever ball' }));
    } else if (what === 'wheel') {
      const r = rng.range(0.03, 0.07) * sizeK;
      parts.push(...kd.knob({ at, n: nv, r, depth: 0.015 * sizeK, style: 'disc', color: metal, name: 'handwheel' }));
      parts.push(...kd.knob({ at: vadd(at, vscale(nv, 0.015 * sizeK)), n: nv, r: r * 0.3, depth: 0.012 * sizeK, style: 'dome', color: accent, name: 'hub' }));
    } else if (what === 'spring') {
      const R = 0.015 * sizeK, turns = rng.int(3, 6);
      for (let j = 0; j < turns; j++) {
        const c = vadd(at, vscale(nv, (j + 0.5) * 0.01 * sizeK));
        parts.push(kd.pillow({ outline: OL.horseshoe(R, 0.004 * sizeK, 30, j * 70), center: c, n: nv, thickness: 0.004 * sizeK, color: metal, name: 'spring coil', wobble: 0 }));
      }
    } else {
      parts.push(...kd.knob({ at, n: nv, r: 0.025 * sizeK, depth: 0.025 * sizeK, style: 'ball', color: pickColor(rng, rng.pick(['glass', 'redEnamel', 'butter'])), name: 'lamp' }));
    }
  }
  if (legH > 0) {
    const nL = rng.pick([3, 4, 4]);
    for (let i = 0; i < nL; i++) {
      const a = (i / nL) * Math.PI * 2 + Math.PI / 4;
      const x = Math.cos(a) * (bmax[0] - bmin[0]) * 0.4, z = Math.sin(a) * (bmax[2] - bmin[2]) * 0.4;
      parts.push(...kb.leg({ x, z, h: legH + 0.01, t: 0.025 * sizeK, style: rng.pick(['round', 'tapered', 'bun', 'square']), splay: [Math.cos(a) * 0.02 * sizeK, Math.sin(a) * 0.02 * sizeK], color: shade(body, -0.15), name: 'foot' }));
    }
  }
  return parts;
}

export const random_gizmo = defineGenerator({
  id: 'random_gizmo', name: 'Random gizmo', category: 'junk',
  params: { size: num(0.1, 0.9), complexity: int(2, 18), palette: choice(['machine', 'anything']) },
  build(P, rng, k0) {
    const size = P.num('size', 0.18, 0.6);
    const cx = P.int('complexity', 4, 12);
    const pal = P.pick('palette', { machine: 3, anything: 1 });
    const parts = buildGizmo(k0.with({ group: 'gizmo' }), rng, { size, complexity: cx, palette: pal });
    return thing('random_gizmo', settle(parts), { voxelSize: Math.max(0.003, size / 70), blend: size * 0.03 }, { center: true });
  },
});

// ============================================================================ random_container
export function buildContainer(k, rng, family, scale = 1) {
  const raw = isRaw(k);
  const s = scale;
  switch (family) {
    case 'cardboard_box': {
      const w = rng.range(0.2, 0.55) * s, d = w * rng.range(0.6, 1), h = rng.range(0.15, 0.4) * s;
      const col = pickColor(rng, 'cardboard');
      const kb = k.with({ color: col, color2: shade(col, -0.08) });
      const parts = [kb.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '+z', corner: 0.006, front: 0.004, name: 'box' })];
      const open = rng.chance(0.6);
      if (open && !raw) {
        parts.push(kb.cavity({ min: [-w / 2 + 0.005, 0.005, -d / 2 + 0.005], max: [w / 2 - 0.005, h + 0.05, d / 2 - 0.005], facing: '+y', name: 'box inside' }));
        // flaps hinged on the top edges, flopped open
        for (const sz of [-1, 1]) {
          const ang = rng.range(100, 200) * sz;
          const fl = [kb.panel({ w: w * 0.98, h: d / 2, t: 0.004, center: [0, h + d / 4, sz * d / 2], facing: '+z', name: 'flap', wobble: 0.02 })];
          parts.push(...rotateAbout(fl, [0, h, sz * d / 2], [-ang * 0.5, 0, 0]));
        }
        for (const sx of [-1, 1]) {
          const fl = [kb.panel({ w: d * 0.98, h: w * 0.4, t: 0.004, center: [sx * w / 2, h + w * 0.2, 0], facing: '+x', name: 'flap', wobble: 0.02 })];
          parts.push(...rotateAbout(fl, [sx * w / 2, h, 0], [0, 0, -sx * rng.range(30, 110)]));
        }
      } else {
        parts.push(kb.block({ min: [-0.025, h - 0.002, -d / 2 - 0.002], max: [0.025, h + 0.003, d / 2 + 0.002], facing: '+y', corner: 0.002, color: pickColor(rng, rng.pick(['paper', 'cardboard', 'butter'])), name: 'tape' }));
      }
      return parts;
    }
    case 'jerry_can': {
      const w = 0.17 * s, h = 0.45 * s, d = 0.34 * s;
      const col = pickColor(rng, rng.pick(['greenPaint', 'redEnamel', 'rust', 'castIron']));
      const kb = k.with({ color: col, color2: pickColor(rng, 'rust') });
      const parts = [kb.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '+x', corner: 0.025, front: 0.012, name: 'jerry can' })];
      parts.push(kb.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '-x', corner: 0.025, front: 0.012, name: 'jerry can' }));
      for (const sx of [-1, 1]) {
        parts.push(kb.rod({ from: [sx * (w / 2 + 0.002), h * 0.2, -d * 0.35], to: [sx * (w / 2 + 0.002), h * 0.8, d * 0.35], t: 0.012, name: 'X emboss' }));
        parts.push(kb.rod({ from: [sx * (w / 2 + 0.002), h * 0.8, -d * 0.35], to: [sx * (w / 2 + 0.002), h * 0.2, d * 0.35], t: 0.012, name: 'X emboss' }));
      }
      for (const z of [-0.07, 0, 0.07]) parts.push(kb.rod({ from: [0, h - 0.01, z * s - 0.02], to: [0, h + 0.05 * s, z * s], t: 0.016 * s, name: 'handle bar' }));
      parts.push(kb.rod({ from: [0, h + 0.05 * s, -0.1 * s], to: [0, h + 0.05 * s, 0.1 * s], t: 0.02 * s, name: 'handle' }));
      parts.push(kb.disc({ r: 0.025 * s, h: 0.05 * s, base: [0, h - 0.01, d * 0.38], axis: [0, 0.7, 0.7], name: 'spout' }));
      return parts;
    }
    case 'oil_can': {
      const r = rng.range(0.05, 0.08) * s, h = rng.range(0.08, 0.14) * s;
      const col = pickColor(rng, rng.pick(['redEnamel', 'butter', 'copper', 'galvanized', 'brass']));
      const kb = k.with({ color: col });
      const parts = raw ? [kb.disc({ r, h, base: [0, 0, 0], name: 'oil can' })] : kb.lathe({ profile: [[r, 0], [r, h * 0.6], [r * 0.4, h]], name: 'oil can' });
      // a thin brass spout rising from the cone, about as long as the can is tall
      const sl = h * rng.range(1.0, 1.4), sa = (rng.range(30, 50) * Math.PI) / 180;
      parts.push(kb.rod({ from: [0, h * 0.85, 0], to: [Math.cos(sa) * sl, h * 0.85 + Math.sin(sa) * sl, 0], t: 0.012 * s, t2: 0.006 * s, name: 'spout', color: pickColor(rng, 'brass') }));
      parts.push(kb.pillowAxis({ axis: 'z', outline: OL.strokePath([[-r * 0.6, h * 0.8], [-r * 1.5, h * 0.9], [-r * 1.6, h * 0.3], [-r * 0.9, h * 0.2]], 0.012 * s, { smooth: 1 }), at: 0, name: 'handle' }));
      return parts;
    }
    case 'suitcase': {
      const w = rng.range(0.45, 0.7) * s, h = rng.range(0.3, 0.45) * s, d = rng.range(0.13, 0.2) * s;
      const col = pickColor(rng, rng.pick(['cardboard', 'oxblood', 'walnut', 'greenPaint', 'navyEnamel', 'butter']));
      const kb = k.with({ color: col, color2: shade(col, -0.1) });
      const lying = rng.chance(0.5);
      const parts = [kb.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '+z', corner: 0.03, front: 0.01, name: 'suitcase' }), kb.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '-z', corner: 0.03, front: 0.01, name: 'suitcase' })];
      const metal = pickColor(rng, 'brass');
      parts.push(...kb.handle({ a: [-0.06 * s, h, 0], b: [0.06 * s, h, 0], n: 'up', standoff: 0.03 * s, t: 0.016 * s, style: 'bow', color: pickColor(rng, rng.pick(['walnut', 'castIron', 'bakelite'])), name: 'handle' }));
      for (const sx of [-1, 1]) parts.push(...kb.knob({ at: [sx * w * 0.3, h - 0.02, d / 2], n: '+z', r: 0.012 * s, depth: 0.008, style: 'disc', color: metal, name: 'latch' }));
      for (const sx of [-1, 1]) for (const sy of [0, 1]) parts.push(...kb.knob({ at: [sx * (w / 2 - 0.01), sy ? h - 0.01 : 0.01, d / 2], n: '+z', r: 0.016 * s, depth: 0.006, style: 'dome', color: metal, name: 'corner cap' }));
      return lying ? settle(placeParts(parts, { rotation: [90, 0, 0] })) : parts;
    }
    case 'basket': {
      const r = rng.range(0.12, 0.22) * s, h = r * rng.range(0.6, 1.1);
      const col = pickColor(rng, rng.pick(['straw', 'burlap', 'oak', 'cardboard']));
      const kb = k.with({ color: col, color2: shade(col, -0.12) });
      const sq = rng.range(0.7, 1);
      const parts = raw ? kb.lathe({ profile: [[r * 0.75, 0], [r * 0.95, h * 0.5], [r, h]], mode: 'silhouette', copies: 1, squash: sq, name: 'basket', wobble: 0.03 })
        : kb.lathe({ profile: [[r * 0.75, 0], [r * 0.95, h * 0.5], [r, h]], squash: sq, name: 'basket', wobble: 0.03, hollow: { wall: 0.012, floor: 0.012 } });
      const path = []; for (let i = 0; i <= 14; i++) { const a = Math.PI * (i / 14); path.push([-Math.cos(a) * r * 0.98, Math.sin(a) * r * rng.range(0.8, 0.85)]); }
      parts.push(kb.pillow({ outline: OL.strokePath(path, 0.02 * s), center: [0, h - 0.02, 0], u: [1, 0, 0], v: [0, 1, 0], thickness: 0.014, name: 'basket handle' }));
      return parts;
    }
    case 'paint_can': {
      const r = rng.range(0.06, 0.1) * s, h = r * rng.range(1.2, 1.6);
      const col = pickColor(rng, rng.pick(['galvanized', 'chrome', 'rust']));
      const paint = pickColor(rng, rng.pick(['redEnamel', 'mint', 'butter', 'enamelWhite', 'greenPaint', 'navyEnamel']));
      const kb = k.with({ color: col });
      const parts = [kb.disc({ r, h, base: [0, 0, 0], front: 0.004, name: 'paint can', color: paint, color2: col })];
      parts.push(kb.disc({ r: r + 0.002, h: 0.012, base: [0, h - 0.01, 0], name: 'rim' }));
      for (let i = 0; i < rng.int(1, 4); i++) {
        const a = rng.range(0, Math.PI * 2);
        parts.push(kb.rod({ from: [Math.cos(a) * (r + 0.002), h - 0.005, Math.sin(a) * (r + 0.002)], to: [Math.cos(a) * (r + 0.004), h - rng.range(0.02, 0.08) * s, Math.sin(a) * (r + 0.004)], t: rng.range(0.008, 0.015), t2: 0.006, name: 'drip', color: paint }));
      }
      const path = []; for (let i = 0; i <= 12; i++) { const a = Math.PI * (i / 12); path.push([-Math.cos(a) * (r + 0.004), Math.sin(a) * r * 0.9]); }
      const ang = rng.range(40, 85);
      parts.push(kb.pillow({ outline: OL.strokePath(path, 0.004), center: [0, h * 0.85, 0], u: [1, 0, 0], v: [0, Math.cos((ang * Math.PI) / 180), Math.sin((ang * Math.PI) / 180)], name: 'bail' }));
      return parts;
    }
    case 'watering_can': {
      const r = rng.range(0.08, 0.12) * s, h = rng.range(0.18, 0.26) * s;
      const col = pickColor(rng, rng.pick(['galvanized', 'greenPaint', 'redEnamel', 'copper']));
      const kb = k.with({ color: col, color2: pickColor(rng, 'rust') });
      const parts = [kb.disc({ r, rz: r * rng.range(0.7, 1), h, base: [0, 0, 0], front: 0.01, name: 'can body' })];
      parts.push(kb.rod({ from: [r * 0.8, h * 0.2, 0], to: [r * 3, h * 1.1, 0], t: 0.03 * s, t2: 0.018 * s, name: 'spout' }));
      parts.push(...kb.knob({ at: [r * 3, h * 1.1, 0], n: [0.8, 0.6, 0], r: 0.03 * s, depth: 0.03 * s, style: 'mushroom', name: 'rose' }));
      parts.push(kb.pillowAxis({ axis: 'z', outline: OL.strokePath([[-r * 0.9, h * 0.95], [-r * 0.3, h * 1.35], [r * 0.4, h * 1.0]], 0.02 * s, { smooth: 2 }), at: 0, name: 'handle' }));
      return parts;
    }
    case 'tin': return IT.tin(k, rng);
    case 'can': return IT.can(k, rng, { tall: rng.chance(0.3) });
    case 'bottle': return IT.bottle(k, rng, { scale: s });
    case 'jar': return IT.jar(k, rng);
    default: return IT.smallBox(k, rng);
  }
}

export const CONTAINER_FAMILIES = ['cardboard_box', 'tin', 'can', 'bottle', 'jar', 'jerry_can', 'oil_can', 'suitcase', 'basket', 'paint_can', 'watering_can'];

export const random_container = defineGenerator({
  id: 'random_container', name: 'Random container', category: 'junk',
  params: { family: choice(CONTAINER_FAMILIES), scale: num(0.6, 1.5) },
  build(P, rng, k0) {
    const fam = P.pick('family');
    const s = P.num('scale', 0.85, 1.15);
    const parts = settle(buildContainer(k0.with({ group: 'container' }), rng, fam, s));
    const b = partsBounds(parts);
    const vox = Math.max(0.0025, Math.min(0.008, Math.max(...b.size) / 90));
    return thing('random_container', parts, { voxelSize: vox, blend: vox * 1.5 }, { center: true });
  },
});

// ============================================================================ junk_pile
const PILE_MIXES = {
  household: { item: 5, container: 3, book: 2, board: 1, gizmo: 0.5, blob: 0.5, sack: 0.3, bucket: 0.5, crate: 0.5, tool: 0.3 },
  workshop: { item: 2, container: 2, board: 3, gizmo: 2, blob: 1, tool: 1.5, bucket: 1, crate: 1, barrel: 0.3, pipe: 1.5 },
  kitchen: { item: 6, container: 3, book: 0.3, board: 0.5, bucket: 0.5, crate: 0.5 },
  yard: { board: 3, crate: 1.5, bucket: 1.2, sack: 1.2, barrel: 0.6, tool: 1.5, blob: 1, pipe: 1, container: 1, gizmo: 0.5 },
};

function pileItem(k, rng, kind) {
  switch (kind) {
    case 'item': { const ids = Object.keys(IT.ITEMS); return IT.ITEMS[rng.pick(ids)].fn(k, rng, {}); }
    case 'container': return buildContainer(k, rng, rng.pick(CONTAINER_FAMILIES), rng.range(0.7, 1.2));
    case 'book': return IT.book(k, rng, { lying: true });
    case 'board': {
      const L = rng.range(0.3, 1.2), w = rng.range(0.06, 0.2), t = rng.range(0.015, 0.03);
      const ol = OL.polygon([[-L / 2, -w / 2], [L / 2 - rng.range(0, 0.05), -w / 2], [L / 2, w * rng.range(-0.3, 0.3)], [L / 2 - rng.range(0, 0.04), w / 2], [-L / 2, w / 2]], true, [0, 4]);
      return [k.extrude({ axis: 'y', outline: ol, from: 0, to: t, front: 0.004, color: pickColor(rng, rng.pick(['weatheredWood', 'pine', 'oak', 'greenPaint', 'enamelWhite'])), name: 'board' })];
    }
    case 'pipe': {
      const L = rng.range(0.3, 1.0), t = rng.range(0.02, 0.06);
      return [k.rod({ from: [-L / 2, t / 2, 0], to: [L / 2, t / 2, 0], t, caps: 'flat', color: pickColor(rng, rng.pick(['rust', 'galvanized', 'copper', 'castIron'])), name: 'pipe' })];
    }
    case 'gizmo': return buildGizmo(k, rng, { size: rng.range(0.12, 0.3), complexity: rng.int(2, 6) });
    case 'blob': return buildBlob(k, rng, { n: rng.int(2, 5), size: rng.range(0.08, 0.25), colors: rng.pick(['mono', 'rusty', 'wood', 'multi']) });
    case 'sack': return buildSack(k, rng, { style: rng.pick(['lying', 'slumped']), h: rng.range(0.4, 0.7) });
    case 'bucket': return buildBucket(k, rng, {});
    case 'crate': return buildCrate(k, rng, {});
    case 'barrel': return buildBarrel(k, rng, { style: rng.pick(['keg', 'oil_drum']) });
    case 'tool': return buildTool(k, rng);
    default: return IT.smallBox(k, rng);
  }
}

export const junk_pile = defineGenerator({
  id: 'junk_pile', name: 'Junk pile', category: 'junk',
  params: { mix: choice(Object.keys(PILE_MIXES)), count: int(4, 45), radius: num(0.2, 1.2), tilt: num(0, 60, 1) },
  build(P, rng, k0) {
    const mix = P.pick('mix');
    const n = P.int('count', 12, 32);
    const R = P.num('radius', 0.3, 0.8);
    const tilt = P.num('tilt', 15, 45);
    const asms = [];
    // at most two bulky things (they would otherwise dominate the heap)
    const BIG = new Set(['barrel', 'crate', 'sack', 'bucket']);
    let big = 0;
    for (let i = 0; i < n; i++) {
      const mixW = Object.entries(PILE_MIXES[mix]).filter(([kd]) => !(BIG.has(kd) && big >= 2));
      const kind = rng.weighted(mixW);
      if (BIG.has(kind)) big++;
      const k = k0.with({ group: `junk_${i + 1}`, merge: false });
      const parts = settle(pileItem(k, rng.fork('pile' + i), kind));
      if (parts.length) asms.push(parts);
    }
    const parts = pileUp(asms, rng, { radius: R, tilt, sink: 0.3 });
    return thing('junk_pile', parts, { voxelSize: 0.012, blend: 0.01 }, { center: true });
  },
});

// ============================================================================ junk_drawer_contents
export const junk_drawer_contents = defineGenerator({
  id: 'junk_drawer_contents', name: 'Junk drawer contents', category: 'junk',
  params: { width: num(0.25, 0.7), depth: num(0.2, 0.5), count: int(4, 30), tray: yesno(), theme: choice(['junk', 'cutlery', 'utensils', 'linen', 'mixed']) },
  build(P, rng, k0) {
    const w = P.num('width', 0.35, 0.6), d = P.num('depth', 0.3, 0.45);
    const n = P.int('count', 8, 22);
    const tray = P.yes('tray', 0.35);
    const theme = P.pick('theme', { junk: 4, cutlery: 1, utensils: 1, linen: 0.5, mixed: 2 });
    const parts = [];
    let floorY = 0;
    if (tray) {
      const kt = k0.with({ group: 'tray', color: pickColor(rng, rng.pick(['pine', 'oak', 'galvanized', 'greenPaint'])) });
      const th = 0.045;
      parts.push(kt.block({ min: [-w * 0.3, 0, -d / 2], max: [w * 0.3, th, d / 2], facing: '+y', corner: 0.006, front: 0.004, name: 'cutlery tray' }));
      const cells = rng.int(2, 4);
      for (let i = 0; i < cells; i++) {
        const x0 = -w * 0.3 + 0.008 + ((w * 0.6 - 0.016) * i) / cells, x1 = -w * 0.3 + 0.008 + ((w * 0.6 - 0.016) * (i + 1)) / cells - 0.008;
        parts.push(kt.cavity({ min: [x0, 0.008, -d / 2 + 0.008], max: [x1, th + 0.03, d / 2 - 0.008], facing: '+y', name: 'tray cell' }));
      }
      floorY = 0;
    }
    const region = { min: [-w / 2, floorY, -d / 2], max: [w / 2, floorY + 0.12, d / 2] };
    parts.push(...fillRegion(k0, rng, region, { theme, count: n, prefix: 'item' }));
    return thing('junk_drawer_contents', parts, { voxelSize: 0.004, blend: 0.004 }, { center: true });
  },
});

// ============================================================================ rubble
export function buildChunk(k, rng, kind) {
  if (kind === 'brick') {
    const broken = rng.chance(0.4);
    const L = broken ? rng.range(0.08, 0.16) : 0.215, w = 0.1, h = 0.065;
    const col = pickColor(rng, 'brick');
    const ol = broken ? OL.polygon([[-L / 2, -w / 2], [L / 2, -w / 2 + rng.range(0, 0.02)], [L / 2 - rng.range(0, 0.03), w / 2], [-L / 2, w / 2]], true, [0, 1, 2, 3]) : OL.roundedRect(L, w, 0.006);
    return [k.extrude({ axis: 'y', outline: ol, from: 0, to: h, front: 0.008, color: col, color2: pickColor(rng, 'plaster'), name: 'brick' })];
  }
  if (kind === 'plank') {
    const L = rng.range(0.2, 0.7), w = rng.range(0.06, 0.15);
    const jag = [];
    for (let i = 0; i <= 4; i++) jag.push([L / 2 + rng.range(-0.04, 0.02), -w / 2 + (w * i) / 4]);
    const ol = OL.polygon([[-L / 2, -w / 2], ...jag, [-L / 2, w / 2]], false);
    return [k.extrude({ axis: 'y', outline: ol, from: 0, to: rng.range(0.015, 0.03), front: 0.004, color: pickColor(rng, rng.pick(['weatheredWood', 'pine', 'enamelWhite', 'greenPaint'])), name: 'plank fragment' })];
  }
  if (kind === 'plaster') {
    const s = rng.range(0.06, 0.25);
    return [k.extrude({ axis: 'y', outline: OL.ngon(rng.int(4, 7), s / 2, rng.range(0, 1)), from: 0, to: rng.range(0.012, 0.03), front: 0.004, color: pickColor(rng, 'plaster'), color2: pickColor(rng, rng.pick(['duckEgg', 'butter', 'cream'])), name: 'plaster chunk' })];
  }
  if (kind === 'tile') {
    const s = rng.range(0.05, 0.12);
    return [k.extrude({ axis: 'y', outline: OL.ngon(rng.int(3, 5), s / 2, rng.range(0, 1)), from: 0, to: 0.01, front: 0.002, color: pickColor(rng, rng.pick(['terracotta', 'ceramic', 'castIron'])), name: 'tile shard' })];
  }
  const s = rng.range(0.06, 0.3);
  const ol = OL.ngon(rng.int(5, 9), s / 2, rng.range(0, 1));
  return [k.puff({ outline: ol, thickness: s * rng.range(0.4, 0.8), center: [0, s * 0.3, 0], yaw: rng.range(0, 360), puff: rng.range(0.6, 1.2), color: pickColor(rng, rng.pick(['stone', 'stone', 'brick', 'plaster'])), name: 'stone', wobble: 0.05 })];
}

export const rubble = defineGenerator({
  id: 'rubble', name: 'Rubble', category: 'junk',
  params: { count: int(4, 50), radius: num(0.2, 1.4), bricks: num(0, 1, 0.05), stones: num(0, 1, 0.05), wood: num(0, 1, 0.05), plaster: num(0, 1, 0.05) },
  build(P, rng, k0) {
    const n = P.int('count', 10, 35);
    const R = P.num('radius', 0.3, 0.9);
    const wts = { brick: P.num('bricks', 0, 1), stone: P.num('stones', 0, 1), plank: P.num('wood', 0, 0.6), plaster: P.num('plaster', 0, 0.8), tile: 0.2 };
    if (Object.values(wts).every((v) => v <= 0.01)) wts.stone = 1;
    const asms = [];
    for (let i = 0; i < n; i++) {
      const kind = rng.weighted(Object.entries(wts));
      asms.push(settle(buildChunk(k0.with({ group: `chunk_${i + 1}`, merge: false }), rng, kind)));
    }
    const parts = pileUp(asms, rng, { radius: R, tilt: 25, sink: 0.45, slope: 0.4 });
    return thing('rubble', parts, { voxelSize: 0.012, blend: 0.01 }, { center: true });
  },
});
