// Living-room generators.
import * as OL from '../outlines.js';
import { thing, pickColor, shade, varyColor, rotateAbout, translateParts, placeParts, settle, partsBounds, turnedProfile } from '../build.js';
import { defineGenerator, num, int, choice, yesno } from '../params.js';
import { carcass, drawer, door, fillRegion, fourLegs, PULL_STYLES } from './common.js';
import * as IT from './items.js';

const WOODS = ['pine', 'oak', 'walnut', 'mahogany'];

// ============================================================================ upholstery
const UPH_STYLES = ['club', 'rolled', 'wingback', 'tuxedo', 'mid_century', 'chesterfield'];

/** Shared armchair / sofa builder. seats: number of seat cushions. */
function upholstered(k0, rng, P, seats, kind) {
  const style = P.pick('style', kind === 'sofa' ? { club: 2, rolled: 2, wingback: 0.5, tuxedo: 1, mid_century: 1.5, chesterfield: 1.2 } : { club: 2, rolled: 2, wingback: 2, tuxedo: 1, mid_century: 1.5, chesterfield: 1 });
  const seatW = rng.range(0.5, 0.65);
  const mid = style === 'mid_century';
  const aw = mid ? rng.range(0.05, 0.07) : style === 'club' ? rng.range(0.18, 0.26) : rng.range(0.11, 0.18);
  const defaultW = seats * seatW + 2 * aw;
  const w = P.num('width', kind === 'sofa' ? Math.max(1.3, defaultW * 0.95) : 0.72, kind === 'sofa' ? Math.min(2.3, defaultW * 1.05) : 0.95);
  const d = P.num('depth', 0.75, 0.95);
  const sh = P.num('seatHeight', 0.4, 0.48);
  const backH = P.num('backHeight', ...(style === 'wingback' ? [1.0, 1.2] : style === 'tuxedo' || style === 'chesterfield' ? [0.7, 0.8] : [0.78, 0.98]));
  const legKind = P.pick('legs', mid ? { tapered: 3, bun: 0, turned: 0.5, square: 1, skirt: 0 } : { tapered: 1, bun: 2, turned: 1.5, square: 1, skirt: 1.2 });
  const contrast = P.pick('cushions', { matched: 2, contrast: 1 }) === 'contrast';
  const fabric = pickColor(rng, 'fabric');
  const fabric2 = rng.chance(0.5) ? pickColor(rng, 'fabric') : shade(fabric, rng.range(-0.08, 0.08));
  const wood = pickColor(rng, rng.pick(WOODS));
  const kf = k0.with({ group: 'frame', color: mid ? wood : fabric, color2: mid ? null : fabric2 });
  const parts = [];
  const legH = legKind === 'skirt' ? 0 : mid ? rng.range(0.15, 0.22) : rng.range(0.05, 0.14);
  const ct = rng.range(0.1, 0.16);
  const deckTop = sh - ct + 0.01;
  const bt = mid ? 0.05 : rng.range(0.14, 0.24);
  const armH = style === 'tuxedo' || style === 'chesterfield' ? backH : mid ? sh + rng.range(0.15, 0.22) : rng.range(0.56, 0.7);
  const tilt = rng.range(6, 14);
  // deck / base
  if (mid) {
    // wooden frame: side rails + front/back rails, webbing deck
    parts.push(kf.block({ min: [-w / 2 + aw, legH, -d / 2 + 0.04], max: [w / 2 - aw, deckTop, d / 2 - 0.02], facing: '+y', corner: 0.01, name: 'deck', color: fabric2 }));
    parts.push(kf.block({ min: [-w / 2 + aw, legH, d / 2 - 0.05], max: [w / 2 - aw, legH + 0.07, d / 2], facing: '+z', name: 'front rail' }));
  } else {
    parts.push(kf.block({ min: [-w / 2 + 0.02, legH, -d / 2 + 0.02], max: [w / 2 - 0.02, deckTop, d / 2], facing: '+z', corner: 0.04, front: 0.04, name: 'base', color: fabric }));
  }
  // back
  const backParts = [];
  if (mid) {
    for (const sx of [-1, 1]) backParts.push(kf.rod({ from: [sx * (w / 2 - aw * 0.5), legH + 0.05, -d / 2 + 0.03], to: [sx * (w / 2 - aw * 0.5), backH, -d / 2 + 0.03], t: 0.04, name: 'back post' }));
    backParts.push(kf.rod({ from: [-w / 2 + aw * 0.5, backH - 0.03, -d / 2 + 0.03], to: [w / 2 - aw * 0.5, backH - 0.03, -d / 2 + 0.03], t: 0.04, name: 'back rail' }));
    backParts.push(kf.rod({ from: [-w / 2 + aw * 0.5, deckTop + 0.02, -d / 2 + 0.03], to: [w / 2 - aw * 0.5, deckTop + 0.02, -d / 2 + 0.03], t: 0.04, name: 'back rail' }));
  } else {
    const backOutline = (ww, hh) => {
      if (kind === 'sofa' && style === 'rolled' && rng.chance(0.5)) {
        // camel back hump
        const pts = [];
        const n = 24;
        for (let i = 0; i <= n; i++) {
          const t = i / n, x = -ww / 2 + ww * t;
          pts.push([x, hh / 2 - 0.12 * (1 - Math.sin(Math.PI * t)) - 0.0]);
        }
        return OL.polygon([[-ww / 2, -hh / 2], [ww / 2, -hh / 2], ...pts.reverse()], true, [0, 1]);
      }
      const r = style === 'wingback' ? 0.06 : rng.range(0.04, 0.12);
      return OL.roundedRect(ww, hh, [0.02, 0.02, r, r]);
    };
    backParts.push(kf.block({ min: [-w / 2 + 0.02, legH + 0.02, -d / 2], max: [w / 2 - 0.02, backH, -d / 2 + bt], facing: '+z', outlineFn: backOutline, front: 0.05, name: 'back', color: fabric }));
    if (style === 'wingback') {
      for (const sx of [-1, 1]) {
        const wingD = d * rng.range(0.45, 0.6);
        const wing = OL.polygon([[-d / 2, armH - 0.05], [-d / 2 + wingD * 0.9, armH - 0.05], [-d / 2 + wingD, armH + 0.06], [-d / 2 + wingD * 0.75, backH - 0.04], [-d / 2 + 0.06, backH]], true, [0, 1]);
        const x0 = sx > 0 ? w / 2 - 0.09 : -w / 2 + 0.09, x1 = sx > 0 ? w / 2 : -w / 2;
        backParts.push(kf.extrude({ axis: 'x', outline: wing, from: x0, to: x1, front: 0.03, name: 'wing', color: fabric }));
      }
    }
  }
  parts.push(...rotateAbout(backParts, [0, legH, -d / 2], [-tilt * (mid ? 1.4 : 0.5), 0, 0]));
  // arms
  for (const sx of [-1, 1]) {
    if (mid) {
      const x = sx * (w / 2 - aw / 2);
      parts.push(kf.rod({ from: [x, legH + 0.02, d / 2 - 0.08], to: [x, armH - 0.02, d / 2 - 0.1], t: 0.035, name: 'arm post' }));
      parts.push(kf.block({ min: [x - aw / 2 - 0.01, armH - 0.03, -d / 2 + 0.02], max: [x + aw / 2 + 0.01, armH, d / 2 - 0.02], facing: '+y', corner: 0.02, name: 'arm rest' }));
      parts.push(kf.block({ min: [x - 0.015, legH, -d / 2 + 0.03], max: [x + 0.015, legH + 0.08, d / 2 - 0.03], facing: sx > 0 ? '+x' : '-x', name: 'side rail' }));
      continue;
    }
    const x0 = sx > 0 ? w / 2 - aw : -w / 2 + aw, x1 = sx > 0 ? w / 2 : -w / 2;
    const rr = style === 'rolled' || style === 'chesterfield' ? Math.min(aw * 0.6, 0.1) : 0.03;
    const armOl = (ww, hh) => OL.roundedRect(ww, hh, [0.02, 0.03, rr, 0.03]);
    parts.push(kf.extrude({ axis: 'x', outline: OL.translate(armOl(d - 0.01, armH - legH), 0.005, (armH + legH) / 2), from: sx > 0 ? x0 : x0, to: x1, front: Math.min(0.04, aw * 0.3), name: 'arm', color: fabric }));
    if (style === 'rolled' || style === 'chesterfield') {
      const xr = sx * (w / 2 - aw / 2 + 0.02 * sx * 0) + sx * 0.025;
      parts.push(kf.rod({ from: [xr, armH - aw * 0.4, -d / 2 + 0.06], to: [xr, armH - aw * 0.4, d / 2 + 0.01], t: aw * 1.05, name: 'arm roll', color: fabric }));
    }
  }
  // legs or skirt
  if (legKind === 'skirt') {
    const ks = k0.with({ group: 'frame', color: fabric2 });
    parts.push(ks.pillowAxis({ axis: 'z', outline: OL.translate(OL.wavyRect(w - 0.02, 0.16, Math.round(w * 6), 0.01, 'bottom'), 0, 0.085), at: d / 2 + 0.008, thickness: 0.02, name: 'skirt' }));
  } else {
    const kl = k0.with({ group: 'frame', color: wood });
    const lh = legH + 0.02;
    const splay = legKind === 'tapered' ? rng.range(0.01, 0.04) : 0;
    parts.push(...fourLegs(kl, rng, { w, d, h: lh, inset: 0.05, t: legKind === 'bun' ? 0.07 : 0.04, style: legKind, splay, name: 'leg' }));
    if (kind === 'sofa' && w > 1.6) {
      parts.push(...kl.leg({ x: 0, z: -d / 2 + 0.05, h: lh, t: 0.04, style: legKind === 'bun' ? 'bun' : 'square', name: 'centre leg' }));
    }
  }
  // cushions
  const innerW = w - 2 * aw - (mid ? 0.02 : 0.01);
  const cw = innerW / seats;
  const cd = d - bt - (mid ? 0.08 : 0.04);
  const cushCol = mid || !contrast ? fabric : fabric2;
  for (let i = 0; i < seats; i++) {
    const x = -innerW / 2 + cw * (i + 0.5);
    parts.push(k0.puff({ w: cw * 0.99, d: cd, thickness: ct + 0.02, center: [x, sh - ct / 2, d / 2 - cd / 2 - 0.01], squareness: rng.range(4, 7), group: `seat_cushion_${i + 1}`, color: varyColor(cushCol, rng, 0.02), color2: fabric2, name: 'seat cushion' }));
  }
  const nBack = style === 'tuxedo' || style === 'chesterfield' ? 0 : mid ? seats : rng.chance(0.75) ? seats : 0;
  const bch = Math.min(backH - sh - 0.02, rng.range(0.35, 0.5));
  const bth = rng.range(0.12, 0.18);
  for (let i = 0; i < nBack; i++) {
    const x = -innerW / 2 + cw * (i + 0.5);
    const tiltR = ((tilt + (mid ? 6 : 0)) * Math.PI) / 180;
    const cz = -d / 2 + bt * Math.cos(tiltR) + bth / 2 + (mid ? 0.02 : 0) + Math.sin(tiltR) * (bch / 2);
    parts.push(k0.puff({ w: cw * 0.98, d: bch, thickness: bth, center: [x, sh + bch / 2 - 0.02, cz], n: [0, Math.sin(tiltR), Math.cos(tiltR)], squareness: rng.range(3.5, 6), group: `back_cushion_${i + 1}`, color: varyColor(cushCol, rng, 0.02), color2: fabric2, name: 'back cushion' }));
  }
  if (rng.chance(0.3) && !mid) {
    // a loose scatter pillow
    const pw = rng.range(0.3, 0.45);
    const px = (rng.chance(0.5) ? -1 : 1) * (innerW / 2 - pw / 2 - 0.02);
    parts.push(k0.puff({ w: pw, d: pw, thickness: 0.13, center: [px, sh + pw / 2 - 0.02, -d / 2 + bt + 0.12], n: [rng.range(-0.3, 0.3), 0.35, 1], squareness: 3, group: 'pillow', color: pickColor(rng, 'fabric', 0.1), color2: pickColor(rng, 'linen'), name: 'scatter pillow' }));
  }
  return parts;
}

const uphParams = (kind) => ({
  style: choice(UPH_STYLES),
  width: kind === 'sofa' ? num(1.2, 2.4) : num(0.65, 1.0),
  depth: num(0.7, 1.0),
  seatHeight: num(0.38, 0.5),
  backHeight: num(0.68, 1.25),
  legs: choice(['tapered', 'bun', 'turned', 'square', 'skirt']),
  cushions: choice(['matched', 'contrast']),
  ...(kind === 'sofa' ? { seats: int(2, 3) } : {}),
});

export const armchair = defineGenerator({
  id: 'armchair', name: 'Armchair', category: 'living',
  params: uphParams('armchair'),
  build(P, rng, k0) {
    return thing('armchair', upholstered(k0, rng, P, 1, 'armchair'), { voxelSize: 0.012, blend: 0.02 });
  },
});

export const sofa = defineGenerator({
  id: 'sofa', name: 'Sofa', category: 'living',
  params: uphParams('sofa'),
  build(P, rng, k0) {
    const seats = P.int('seats', 2, 3);
    return thing('sofa', upholstered(k0, rng, P, seats, 'sofa'), { voxelSize: 0.014, blend: 0.02 });
  },
});

// ============================================================================ tables
function tableTopItems(k0, rng, top, w, d, n) {
  if (n <= 0) return [];
  const region = { min: [-w / 2 + 0.05, top, -d / 2 + 0.05], max: [w / 2 - 0.05, top + 0.5, d / 2 - 0.05] };
  const themes = ['tableware', 'mixed', 'pantry'];
  const parts = fillRegion(k0, rng, region, { theme: rng.pick(themes), count: n, prefix: 'on_table' });
  return parts;
}

export const coffee_table = defineGenerator({
  id: 'coffee_table', name: 'Coffee table', category: 'living',
  params: {
    style: choice(['legs', 'trunk', 'round', 'spool']),
    width: num(0.6, 1.4),
    depth: num(0.4, 0.8),
    height: num(0.35, 0.5),
    shelf: yesno(),
    clutter: int(0, 5),
    wood: choice(WOODS),
  },
  build(P, rng, k0) {
    const style = P.pick('style', { legs: 3, trunk: 1.5, round: 1.5, spool: 1 });
    let w = P.num('width', 0.8, 1.25), d = P.num('depth', 0.45, 0.7);
    const h = P.num('height', 0.38, 0.48);
    const shelf = P.yes('shelf', 0.4);
    const clutter = P.int('clutter', 0, 3);
    const woodC = pickColor(rng, P.pick('wood'));
    const k = k0.with({ group: 'table', color: woodC });
    const parts = [];
    if (style === 'legs') {
      const t = rng.range(0.025, 0.045);
      parts.push(k.slab({ w, d, t, top: h, corner: rng.range(0.01, 0.06), name: 'top' }));
      const ls = rng.pick(['tapered', 'square', 'turned', 'round']);
      parts.push(...fourLegs(k, rng, { w, d, h: h - t + 0.01, inset: rng.range(0.04, 0.08), t: rng.range(0.035, 0.055), style: ls, splay: ls === 'tapered' ? rng.range(0, 0.03) : 0, name: 'leg' }));
      if (shelf) parts.push(k.slab({ w: w - 0.12, d: d - 0.12, t: 0.02, top: rng.range(0.1, 0.18), name: 'shelf' }));
    } else if (style === 'round') {
      w = d = Math.min(w, 1.0);
      const t = rng.range(0.025, 0.04);
      parts.push(k.slab({ w, d, t, top: h, outline: OL.ellipse(w / 2, w / 2, 40), name: 'top' }));
      const n = rng.pick([3, 4]);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const r = w * 0.32;
        parts.push(...k.leg({ x: Math.cos(a) * r, z: Math.sin(a) * r, h: h - t + 0.01, t: 0.04, t2: 0.025, style: 'tapered', splay: [Math.cos(a) * 0.05, Math.sin(a) * 0.05], name: 'leg' }));
      }
      if (shelf) parts.push(k.slab({ w: w * 0.6, d: w * 0.6, t: 0.02, top: rng.range(0.1, 0.16), outline: OL.ellipse(w * 0.33, w * 0.33), name: 'shelf' }));
    } else if (style === 'trunk') {
      const lidH = rng.range(0.06, 0.1);
      const bodyCol = rng.chance(0.5) ? woodC : pickColor(rng, rng.pick(['greenPaint', 'oxblood', 'bluePaint', 'castIron']));
      const kb = k.with({ group: 'trunk', color: bodyCol });
      parts.push(kb.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h - lidH, d / 2], facing: '+z', corner: 0.02, name: 'trunk body' }));
      const kl = k.with({ group: 'trunk_lid', color: bodyCol });
      const lid = [kl.block({ min: [-w / 2 - 0.005, h - lidH, -d / 2 - 0.005], max: [w / 2 + 0.005, h, d / 2 + 0.005], facing: '+y', corner: 0.02, front: 0.015, name: 'lid' })];
      const strap = pickColor(rng, rng.pick(['walnut', 'brass', 'castIron']));
      for (const sx of [-0.3, 0.3]) {
        parts.push(kb.block({ min: [sx * w - 0.025, 0.02, d / 2 - 0.004], max: [sx * w + 0.025, h - lidH, d / 2 + 0.006], facing: '+z', name: 'strap', color: strap }));
        lid.push(kl.block({ min: [sx * w - 0.025, h - 0.004, -d / 2], max: [sx * w + 0.025, h + 0.006, d / 2], facing: '+y', name: 'strap', color: strap }));
      }
      parts.push(...kb.knob({ at: [0, h - lidH - 0.03, d / 2 + 0.006], n: '+z', r: 0.02, depth: 0.012, style: 'disc', color: pickColor(rng, 'brass'), name: 'lock plate' }));
      for (const sx of [-1, 1]) parts.push(...kb.handle({ a: [sx * w / 2, h * 0.55, -0.06], b: [sx * w / 2, h * 0.55, 0.06], n: sx > 0 ? '+x' : '-x', style: 'ring', t: 0.01, color: strap, name: 'side handle' }));
      parts.push(...lid);
    } else {
      // cable spool table
      const R = Math.min(w, d * 1.6) / 2, core = R * rng.range(0.35, 0.55);
      w = d = 2 * R;
      parts.push(k.disc({ r: R, h: 0.035, base: [0, 0, 0], name: 'spool flange' }));
      parts.push(k.disc({ r: core, h: h - 0.06, base: [0, 0.03, 0], name: 'spool core', color: shade(woodC, -0.05) }));
      parts.push(k.disc({ r: R, h: 0.04, base: [0, h - 0.04, 0], name: 'spool top' }));
    }
    parts.push(...tableTopItems(k0, rng, h, w * 0.9, d * 0.9, clutter));
    return thing('coffee_table', parts, { voxelSize: 0.009, blend: 0.01 });
  },
});

export const side_table = defineGenerator({
  id: 'side_table', name: 'Side table', category: 'living',
  params: {
    style: choice(['tripod', 'square_drawer', 'nightstand']),
    height: num(0.48, 0.78),
    size: num(0.3, 0.6),
    clutter: int(0, 3),
    wood: choice(WOODS),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const h = P.num('height', 0.55, 0.72);
    const s = P.num('size', 0.35, 0.5);
    const clutter = P.int('clutter', 0, 2);
    const woodC = pickColor(rng, P.pick('wood'));
    const k = k0.with({ group: 'table', color: woodC });
    const parts = [];
    let w = s, d = s;
    if (style === 'tripod') {
      const t = 0.022;
      parts.push(k.slab({ w: s, d: s, t, top: h, outline: rng.chance(0.7) ? OL.ellipse(s / 2, s / 2, 36) : OL.ngon(rng.int(6, 8), s / 2), name: 'top' }));
      const r = rng.range(0.022, 0.035);
      const ch = h - t + 0.01;
      parts.push(...k.lathe({ profile: [[r * 1.2, 0], [r, ch * 0.2], [r * 1.5, ch * 0.32], [r * 0.8, ch * 0.45], [r * 0.9, ch * 0.9], [r * 1.3, ch]], mode: 'silhouette', copies: 2, name: 'column' }));
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * 360 + 90;
        const dv = [Math.cos((a * Math.PI) / 180), 0, Math.sin((a * Math.PI) / 180)];
        const R = s * rng.range(0.4, 0.5);
        const path = [[0, ch * 0.22], [R * 0.3, ch * 0.12], [R * 0.75, 0.04], [R, 0.02]];
        parts.push(k.pillow({ outline: OL.strokePath(path, [0.05, 0.025], { smooth: 1 }), center: [0, 0, 0], u: dv, v: [0, 1, 0], thickness: 0.03, name: 'foot' }));
      }
    } else if (style === 'square_drawer') {
      const t = 0.022, apron = rng.range(0.1, 0.14);
      parts.push(k.slab({ w: s, d: s, t, top: h, corner: 0.01, name: 'top' }));
      const ls = rng.pick(['tapered', 'turned', 'square']);
      parts.push(...fourLegs(k, rng, { w: s, d: s, h: h - t + 0.01, inset: 0.03, t: 0.035, style: ls, name: 'leg' }));
      const iw = s - 0.06;
      parts.push(k.block({ min: [-iw / 2, h - t - apron, -iw / 2], max: [iw / 2, h - t + 0.005, iw / 2 - 0.02], facing: '+z', name: 'apron box' }));
      parts.push(k.cavity({ min: [-iw / 2 + 0.03, h - t - apron + 0.012, -iw / 2 + 0.02], max: [iw / 2 - 0.03, h - t - 0.01, iw / 2 + 0.02], name: 'drawer bay' }));
      const dr = drawer(k0.with({ group: 'drawer_1' }), rng, { x0: -iw / 2 + 0.03, x1: iw / 2 - 0.03, y0: h - t - apron + 0.012, y1: h - t - 0.01, zf: iw / 2 - 0.02, depth: iw - 0.06, pull: rng.chance(0.4) ? rng.range(0.05, 0.15) : 0, color: woodC, pullStyle: rng.pick(['dome', 'mushroom', 'ball', 'cup']), pullColor: pickColor(rng, rng.pick(['brass', 'walnut'])) });
      parts.push(...dr.parts);
      parts.push(...fillRegion(k0, rng, dr.region, { theme: rng.pick(['junk', 'mixed']), count: rng.int(2, 6), prefix: 'drawer_1_item', maxH: 0.08 }));
      if (rng.chance(0.6)) parts.push(k.slab({ w: s - 0.04, d: s - 0.04, t: 0.018, top: rng.range(0.12, 0.2), name: 'shelf' }));
    } else {
      // nightstand: small cabinet with a drawer and a door / open shelf
      const ch = h - rng.range(0.06, 0.15);
      const legH = h - ch;
      d = s * rng.range(0.85, 1.05);
      const dh = rng.range(0.1, 0.14);
      const side = 0.018;
      const zf = d / 2 - 0.02;
      const kc = k0.with({ group: 'carcass', color: woodC });
      const openings = [{ x0: -s / 2 + side, x1: s / 2 - side, y0: h - side - dh, y1: h - side }, { x0: -s / 2 + side, x1: s / 2 - side, y0: legH + side, y1: h - side - dh - 0.016 }];
      parts.push(...translateParts(carcass(kc, { w: s, h: ch, d: d - 0.02, y0: legH, openings }), [0, 0, -0.01]));
      parts.push(...fourLegs(kc, rng, { w: s, d: d - 0.02, h: legH + 0.01, inset: 0.03, t: 0.035, style: rng.pick(['tapered', 'turned', 'square', 'bun']), name: 'leg' }));
      const dr = drawer(k0.with({ group: 'drawer_1' }), rng, { ...openings[0], zf, depth: d - 0.06, pull: rng.chance(0.4) ? 0.1 : 0, color: woodC, pullStyle: rng.pick(PULL_STYLES), pullColor: pickColor(rng, rng.pick(['brass', 'walnut', 'ivory'])) });
      parts.push(...dr.parts);
      parts.push(...fillRegion(k0, rng, dr.region, { theme: rng.pick(['junk', 'linen', 'mixed']), count: rng.int(2, 5), prefix: 'drawer_1_item', maxH: 0.09 }));
      if (rng.chance(0.6)) parts.push(...door(k0.with({ group: 'door_1', merge: false }), rng, { ...openings[1], zf, hinge: rng.chance(0.5) ? 'left' : 'right', open: rng.chance(0.3) ? rng.range(20, 100) : 0, color: woodC, style: rng.pick(['plain', 'panel']), pullStyle: 'dome', pullColor: pickColor(rng, 'brass') }));
      else parts.push(...fillRegion(k0, rng, { min: [openings[1].x0 + 0.01, openings[1].y0, -d / 2 + 0.03], max: [openings[1].x1 - 0.01, openings[1].y1 - 0.01, zf - 0.01] }, { theme: 'mixed', count: rng.int(1, 3), prefix: 'shelf_item', maxH: openings[1].y1 - openings[1].y0 - 0.02 }));
      parts.push(kc.slab({ w: s + 0.02, d: d + 0.01, t: 0.02, top: h + 0.01, name: 'top' }));
      w = s;
    }
    parts.push(...tableTopItems(k0, rng, h + 0.005, w * 0.8, d * 0.8, clutter));
    return thing('side_table', parts, { voxelSize: 0.007, blend: 0.008 });
  },
});

// ============================================================================ bookshelf
export const bookshelf = defineGenerator({
  id: 'bookshelf', name: 'Bookshelf', category: 'living',
  params: {
    width: num(0.5, 1.4),
    height: num(0.7, 2.1),
    depth: num(0.22, 0.4),
    shelves: int(2, 7),
    fill: num(0, 1, 0.05),
    junk: num(0, 1, 0.05),
    lowerDoors: yesno(),
    scheme: choice(['pine', 'oak', 'walnut', 'mahogany', 'painted']),
  },
  build(P, rng, k0) {
    const w = P.num('width', 0.6, 1.2), h = P.num('height', 0.8, 2.0), d = P.num('depth', 0.24, 0.35);
    let ns = P.int('shelves', Math.max(2, Math.round(h / 0.38)), Math.max(2, Math.round(h / 0.3)));
    ns = Math.max(1, Math.min(ns, Math.floor((h - 0.1) / 0.2)));
    const fill = P.num('fill', 0.5, 1);
    const junk = P.num('junk', 0, 0.5);
    const doors = P.yes('lowerDoors', h > 1.4 ? 0.35 : 0.1) && ns >= 3;
    const sch = P.pick('scheme');
    const col = sch === 'painted' ? pickColor(rng, rng.pick(['greenPaint', 'cream', 'duckEgg', 'bluePaint', 'greyPaint', 'oxblood'])) : pickColor(rng, sch);
    const side = 0.028, plinth = rng.range(0.04, 0.09), topT = 0.03, shelfT = 0.03;
    const bays = [];
    const inner = h - plinth - topT;
    const bh = (inner - (ns - 1) * shelfT) / ns;
    for (let i = 0; i < ns; i++) {
      const y0 = plinth + i * (bh + shelfT);
      bays.push({ x0: -w / 2 + side, x1: w / 2 - side, y0, y1: y0 + bh });
    }
    const parts = [];
    const kc = k0.with({ group: 'carcass', color: col });
    parts.push(...carcass(kc, { w, h, d, openings: bays, back: 0.024, name: 'bookcase' }));
    if (rng.chance(0.5)) parts.push(kc.slab({ w: w + 0.04, d: d + 0.02, t: 0.03, top: h + 0.02, z: 0.01, name: 'cornice' }));
    bays.forEach((b, i) => {
      if (doors && i === 0) {
        const half = (b.x0 + b.x1) / 2;
        parts.push(...door(k0.with({ group: 'door_1', merge: false }), rng, { x0: b.x0, x1: half, y0: b.y0, y1: b.y1, zf: d / 2, hinge: 'left', open: rng.chance(0.3) ? rng.range(20, 90) : 0, color: col, style: 'panel', pullStyle: 'dome', pullColor: pickColor(rng, 'brass') }));
        parts.push(...door(k0.with({ group: 'door_2', merge: false }), rng, { x0: half, x1: b.x1, y0: b.y0, y1: b.y1, zf: d / 2, hinge: 'right', open: 0, color: col, style: 'panel', pullStyle: 'dome', pullColor: pickColor(rng, 'brass') }));
        return;
      }
      parts.push(...shelfRow(k0, rng, b, d, i, fill, junk));
    });
    return thing('bookshelf', parts, { voxelSize: 0.009, blend: 0.006 });
  },
});

function shelfRow(k0, rng, b, d, idx, fill, junk) {
  const parts = [];
  const kb = k0.with({ group: `books_${idx + 1}`, merge: false, wobble: (k0.defaults.wobble ?? 0.012) * 0.6 });
  const maxH = b.y1 - b.y0 - 0.015;
  const bd = Math.min(d - 0.04, 0.24);
  const zc = d / 2 - 0.01 - bd / 2;
  let x = b.x0 + 0.005;
  let itemN = 0;
  let guard = 0;
  while (x < b.x1 - 0.02 && guard++ < 120) {
    const room = b.x1 - x;
    const r = rng.next();
    if (r > fill) { x += rng.range(0.03, 0.15); continue; }
    if (r < junk * 0.25 && room > 0.1) {
      // a small ornament / item
      itemN++;
      const ki = k0.with({ group: `shelf_${idx + 1}_item_${itemN}`, merge: false });
      const id = rng.pick(['jar', 'bottle', 'tin', 'smallBox', 'candle', 'mug', 'yarnBall', 'bowl', 'lightBulb']);
      let it = IT.ITEMS[id].fn(ki, rng.fork('it' + itemN), {});
      const bb = partsBounds(it);
      if (bb.size[1] > maxH || bb.size[0] > room - 0.01 || bb.size[2] > d) { x += 0.02; continue; }
      parts.push(...translateParts(it, [x + bb.size[0] / 2 + 0.005, b.y0, zc]));
      x += bb.size[0] + 0.015;
      continue;
    }
    if (r < 0.12 && room > 0.2) {
      // stack of books lying flat
      const n = rng.int(2, 5);
      let y = b.y0;
      const sw = rng.range(0.15, 0.22);
      for (let j = 0; j < n && y < b.y1 - 0.06; j++) {
        const t = rng.range(0.02, 0.045);
        if (y + t > b.y0 + maxH) break;
        const bk = IT.book(kb, rng, { h: sw * rng.range(0.9, 1.1), d: Math.min(bd, sw * 0.75), t, noPages: true });
        const lying = placeParts(bk, { rotation: [0, rng.range(-8, 8), 90] });
        const lb = partsBounds(lying);
        parts.push(...translateParts(lying, [x + sw / 2 + 0.005 - (lb.min[0] + lb.max[0]) / 2, y - lb.min[1], zc - (lb.min[2] + lb.max[2]) / 2]));
        y += lb.size[1] - 0.002;
      }
      x += sw + 0.02;
      continue;
    }
    // standing book
    const bh = Math.min(maxH, rng.range(0.17, 0.3));
    if (bh < 0.1) { x += 0.05; continue; }
    const t = rng.range(0.015, 0.055);
    if (t > room) break;
    const bk = IT.book(kb, rng, { h: bh, d: Math.min(bd, bh * rng.range(0.62, 0.78)), t });
    let placed = translateParts(bk, [x + t / 2, b.y0, zc]);
    if (rng.chance(0.06) && room > 0.12) {
      // leaning
      const ang = rng.range(12, 25);
      placed = rotateAbout(translateParts(bk, [x + t / 2, b.y0, zc]), [x + t, b.y0, zc], [0, 0, -ang]);
      x += Math.sin((ang * Math.PI) / 180) * bh + t;
    } else x += t + 0.001;
    parts.push(...placed);
  }
  return parts;
}

// ============================================================================ old_radio
export const old_radio = defineGenerator({
  id: 'old_radio', name: 'Old radio', category: 'living',
  params: {
    style: choice(['cathedral', 'tombstone', 'tabletop', 'console']),
    width: num(0.25, 0.9),
    knobs: int(2, 5),
    material: choice(['walnut', 'mahogany', 'oak', 'bakelite', 'butter', 'redEnamel', 'ivory', 'mint']),
  },
  build(P, rng, k0) {
    const style = P.pick('style', { cathedral: 2, tombstone: 2, tabletop: 2, console: 1 });
    const W = P.num('width', ...({ cathedral: [0.3, 0.42], tombstone: [0.28, 0.4], tabletop: [0.3, 0.48], console: [0.6, 0.85] }[style]));
    const nk = P.int('knobs', 2, 4);
    let mat = P.pick('material', style === 'tabletop' ? null : { walnut: 3, mahogany: 2, oak: 1, bakelite: 1 });
    if (style !== 'tabletop' && !['walnut', 'mahogany', 'oak', 'bakelite'].includes(mat)) mat = 'walnut';
    const body = pickColor(rng, mat);
    const accent = shade(body, rng.range(-0.12, -0.05));
    const cloth = pickColor(rng, rng.pick(['linen', 'burlap', 'straw', 'cardboard']));
    const kc = k0.with({ group: 'cabinet', color: body, color2: accent });
    const kg = k0.with({ group: 'grille', merge: false, color: cloth, wobble: 0.006 });
    const kk = k0.with({ group: 'knobs', merge: false, color: pickColor(rng, rng.pick(['bakelite', 'walnut', 'ivory', 'castIron'])), wobble: 0.004 });
    const kd = k0.with({ group: 'dial', merge: false, color: pickColor(rng, 'ivory'), wobble: 0.003 });
    const parts = [];
    let H, D, footH = 0, legsH = 0;
    let bodyOl, grilleOl, grilleCenter, dialAt, knobY;
    if (style === 'cathedral') {
      H = W * rng.range(1.1, 1.35); D = rng.range(0.18, 0.26); footH = rng.range(0.015, 0.03);
      // round-shouldered arch (Philco-style); a few get a gentle gothic point
      const gothic = rng.chance(0.3);
      bodyOl = gothic ? OL.gothicArch(W, H, W * rng.range(0.5, 0.6)) : OL.arch(W, H, W * rng.range(0.38, 0.5));
      grilleOl = gothic ? OL.gothicArch(W * 0.6, H * 0.5, W * 0.33) : OL.arch(W * 0.62, H * 0.5, W * 0.3);
      grilleCenter = [0, footH + H * 0.62];
      dialAt = [0, footH + H * 0.24];
      knobY = footH + H * 0.12;
    } else if (style === 'tombstone') {
      H = W * rng.range(1.25, 1.55); D = rng.range(0.2, 0.28); footH = rng.range(0.012, 0.025);
      bodyOl = OL.roundedRect(W, H, [0.01, 0.01, W * rng.range(0.15, 0.35), W * rng.range(0.15, 0.35)]);
      grilleOl = rng.chance(0.5) ? OL.roundedRect(W * 0.6, H * 0.4, 0.03) : OL.ellipse(W * 0.28, H * 0.22);
      grilleCenter = [0, footH + H * 0.66];
      dialAt = [0, footH + H * 0.3];
      knobY = footH + H * 0.13;
    } else if (style === 'tabletop') {
      H = W * rng.range(0.55, 0.72); D = rng.range(0.14, 0.2); footH = rng.range(0.005, 0.015);
      bodyOl = OL.roundedRect(W, H, rng.range(0.02, Math.min(0.08, H * 0.3)));
      grilleOl = OL.roundedRect(W * 0.45, H * 0.6, 0.02);
      grilleCenter = [-W * 0.2, footH + H * 0.52];
      dialAt = [W * 0.24, footH + H * 0.6];
      knobY = footH + H * 0.2;
    } else {
      H = rng.range(0.85, 1.05); D = rng.range(0.32, 0.42); legsH = rng.range(0.08, 0.18);
      bodyOl = OL.roundedRect(W, H - legsH, [0.01, 0.01, 0.04, 0.04]);
      grilleOl = rng.chance(0.5) ? OL.arch(W * 0.6, (H - legsH) * 0.45, W * 0.2) : OL.roundedRect(W * 0.62, (H - legsH) * 0.45, 0.03);
      grilleCenter = [0, legsH + (H - legsH) * 0.32];
      dialAt = [0, legsH + (H - legsH) * 0.78];
      knobY = legsH + (H - legsH) * 0.66;
    }
    const by = style === 'console' ? legsH : footH;
    const bh = style === 'console' ? H - legsH : H;
    parts.push(kc.extrude({ axis: 'z', outline: OL.translate(bodyOl, 0, by + bh / 2), from: -D / 2, to: D / 2, front: rng.range(0.008, 0.02), name: 'radio cabinet' }));
    // grille recess + cloth + fretwork
    const recess = 0.012;
    const gOl = OL.translate(grilleOl, grilleCenter[0], grilleCenter[1]);
    parts.push(kc.extrude({ axis: 'z', outline: gOl, from: D / 2 - recess, to: D / 2 + 0.05, op: 'subtract', front: 0.001, wobble: 0, name: 'grille recess' }));
    parts.push(kg.pillowAxis({ axis: 'z', outline: OL.mapOutline(gOl, (p) => p), at: D / 2 - recess + 0.004, thickness: 0.005, name: 'grille cloth' }));
    const gb = OL.bbox(gOl.points);
    const fret = rng.pick(['vertical', 'horizontal', 'fan', 'none']);
    const kf = kg.with({ color: accent });
    if (fret === 'vertical') {
      const n = rng.int(3, 7);
      for (let i = 1; i <= n; i++) {
        const x = gb.minX + (gb.w * i) / (n + 1);
        parts.push(kf.rod({ from: [x, gb.minY + 0.01, D / 2 - 0.004], to: [x, gb.maxY - gb.h * 0.15, D / 2 - 0.004], t: 0.008, name: 'fret bar' }));
      }
    } else if (fret === 'horizontal') {
      const n = rng.int(3, 7);
      for (let i = 1; i <= n; i++) {
        const y = gb.minY + (gb.h * i) / (n + 1);
        parts.push(kf.rod({ from: [gb.minX + 0.01, y, D / 2 - 0.004], to: [gb.maxX - 0.01, y, D / 2 - 0.004], t: 0.008, name: 'louvre' }));
      }
    } else if (fret === 'fan') {
      const n = rng.int(3, 6);
      const c = [grilleCenter[0], gb.minY + 0.01];
      for (let i = 0; i < n; i++) {
        const a = Math.PI * (0.2 + (0.6 * i) / (n - 1));
        parts.push(kf.rod({ from: [c[0], c[1], D / 2 - 0.004], to: [c[0] + Math.cos(a) * gb.h * 0.8, c[1] + Math.sin(a) * gb.h * 0.8, D / 2 - 0.004], t: 0.007, name: 'fret ray' }));
      }
    }
    // dial
    const dialRound = style === 'cathedral' || rng.chance(0.4);
    if (dialRound) {
      const r = Math.min(W * 0.1, 0.045);
      parts.push(...kd.knob({ at: [dialAt[0], dialAt[1], D / 2], n: '+z', r, depth: 0.008, style: 'disc', name: 'dial' }));
      parts.push(kd.rod({ from: [dialAt[0], dialAt[1], D / 2 + 0.01], to: [dialAt[0] + r * 0.7, dialAt[1] + r * 0.4, D / 2 + 0.01], t: 0.003, color: '#7a2a1e', name: 'dial needle' }));
    } else {
      const dw = style === 'tabletop' ? W * 0.36 : W * 0.6, dh = style === 'tabletop' ? H * 0.35 : 0.05;
      parts.push(kd.pillowAxis({ axis: 'z', outline: OL.translate(OL.roundedRect(dw, dh, 0.008), dialAt[0], dialAt[1]), at: D / 2 + 0.002, thickness: 0.008, name: 'dial window', color2: pickColor(rng, 'brass') }));
      parts.push(kd.rod({ from: [dialAt[0] - dw * 0.1, dialAt[1] - dh * 0.4, D / 2 + 0.006], to: [dialAt[0] - dw * 0.1, dialAt[1] + dh * 0.4, D / 2 + 0.006], t: 0.003, color: '#7a2a1e', name: 'dial needle' }));
    }
    // knobs
    const kw = style === 'tabletop' ? W * 0.4 : W * 0.7;
    const kx0 = style === 'tabletop' ? W * 0.04 : -kw / 2;
    const ks = rng.pick(['pointer', 'mushroom', 'dome', 'tbar']);
    for (let i = 0; i < nk; i++) {
      const x = kx0 + (kw * (i + 0.5)) / nk;
      parts.push(...kk.knob({ at: [x, knobY, D / 2], n: '+z', r: rng.range(0.012, 0.018), depth: 0.02, style: ks, angle: rng.range(-90, 90), name: 'radio knob' }));
    }
    if (style !== 'console') {
      for (const sx of [-1, 1]) parts.push(...kc.knob({ at: [sx * W * 0.38, footH + 0.002, 0], n: 'down', r: rng.range(0.012, 0.02), depth: footH + 0.003, style: 'dome', name: 'foot', color: accent }));
    } else {
      parts.push(...fourLegs(kc, rng, { w: W, d: D, h: legsH + 0.02, inset: 0.04, t: 0.04, style: rng.pick(['tapered', 'turned', 'bun']), name: 'leg', color: body }));
    }
    if (style === 'tabletop' && rng.chance(0.4)) {
      // carry handle
      parts.push(...k0.with({ group: 'handle', merge: false, color: pickColor(rng, rng.pick(['castIron', 'walnut', 'chrome'])) }).handle({ a: [-W * 0.3, by + bh, 0], b: [W * 0.3, by + bh, 0], n: 'up', standoff: 0.05, t: 0.016, style: 'bow', name: 'carry handle' }));
    }
    return thing('old_radio', parts, { voxelSize: style === 'console' ? 0.008 : 0.005, blend: 0.006 });
  },
});

// ============================================================================ lamps
/**
 * Fabric lamp shade: one continuous hollow lathe (open top and bottom) plus a wire rim top and
 * bottom. base = bottom centre. Returns parts (merged, group of the kit).
 */
function shadeParts(k, rng, { rb, rt, h, style, base, wall = 0.009 }) {
  let prof;
  if (style === 'drum') prof = [[rb, 0], [rb * 0.99, h]];
  else if (style === 'bell') prof = [[rb, 0], [rb * 0.9, h * 0.12], [rt * 1.3, h * 0.55], [rt * 1.05, h * 0.88], [rt, h]];
  else if (style === 'coolie') prof = [[rb, 0], [rt, h]];
  else prof = [[rb, 0], [(rb + rt) / 2 * 1.02, h * 0.5], [rt, h]]; // empire (slightly convex)
  const parts = k.lathe({ profile: prof, base, mode: 'shell', wall, name: 'lamp shade' });
  // a bead of binding around both rims
  const kr = k.with({ color: shade(k.defaults.color || '#d8ccb4', -0.06) });
  for (const [r, y] of [[prof[0][0], 0], [prof[prof.length - 1][0], h]]) {
    parts.push(...kr.lathe({ profile: [[r + wall * 0.2, y - wall * 0.2], [r + wall * 0.2, y + wall * 0.9]], base, mode: 'shell', wall: wall * 1.7, gores: 12, name: 'shade binding' }));
  }
  return parts;
}

/** Harp + spider (wire frame holding a shade over a bulb), finial on top. */
function harp(k, rng, { y0, top, rt, metal }) {
  const kh = k.with({ color: metal, wobble: 0.004 });
  const parts = [];
  const hr = Math.min(rt * 0.75, 0.07);
  // the two harp arms rise from the socket saddle to the spider ring
  for (const sx of [-1, 1]) parts.push(kh.rod({ from: [sx * 0.02, y0, 0], to: [sx * hr, top - 0.01, 0], t: 0.007, name: 'harp arm' }));
  parts.push(kh.rod({ from: [-hr, top - 0.008, 0], to: [hr, top - 0.008, 0], t: 0.007, name: 'harp bridge' }));
  parts.push(...kh.knob({ at: [0, top - 0.004, 0], n: 'up', r: 0.012, depth: 0.022, style: rng.pick(['ball', 'mushroom', 'dome']), name: 'finial' }));
  return parts;
}

const LAMP_BASES = ['ginger_jar', 'column', 'candlestick', 'bottle', 'urn'];

export const table_lamp = defineGenerator({
  id: 'table_lamp', name: 'Table lamp', category: 'living',
  params: {
    base: choice(LAMP_BASES),
    shade: choice(['empire', 'drum', 'bell', 'coolie']),
    height: num(0.35, 0.8),
    baseColor: choice(['ceramic', 'brass', 'mint', 'butter', 'terracotta', 'walnut', 'glassGreen', 'oxblood', 'duckEgg']),
  },
  build(P, rng, k0) {
    const baseStyle = P.pick('base');
    const shadeStyle = P.pick('shade', { empire: 3, drum: 1.5, bell: 1.5, coolie: 0.7 });
    const H = P.num('height', 0.45, 0.72);
    const bcName = P.pick('baseColor', baseStyle === 'column' || baseStyle === 'candlestick' ? { brass: 3, walnut: 2, ceramic: 1, oxblood: 1 } : null);
    const bc = pickColor(rng, bcName);
    const metal = pickColor(rng, rng.pick(['brass', 'brass', 'chrome', 'castIron']));
    const k = k0.with({ group: 'lamp', color: bc });
    const parts = [];
    // proportions of a real lamp: the shade is ~40% of the height and hides the socket + bulb
    const shadeH = H * rng.range(0.36, 0.44);
    const sockY = H - shadeH * rng.range(0.55, 0.75);    // top of the base / socket
    const bodyH = sockY - 0.045;                           // ceramic / turned body (neck + socket above)
    let R;
    if (baseStyle === 'ginger_jar' || baseStyle === 'urn') {
      R = bodyH * rng.range(0.3, 0.4);
      const prof = baseStyle === 'ginger_jar'
        ? [[R * 0.62, 0], [R * 0.66, bodyH * 0.04], [R * 0.95, bodyH * 0.22], [R, bodyH * 0.45], [R * 0.82, bodyH * 0.75], [R * 0.45, bodyH * 0.9], [R * 0.36, bodyH]]
        : [[R * 0.55, 0], [R * 0.58, bodyH * 0.08], [R * 0.3, bodyH * 0.16], [R * 0.8, bodyH * 0.38], [R, bodyH * 0.6], [R * 0.7, bodyH * 0.85], [R * 0.4, bodyH * 0.92], [R * 0.45, bodyH]];
      parts.push(...k.lathe({ profile: prof, name: 'lamp body' }));
      if (rng.chance(0.5)) parts.push(...k.with({ color: pickColor(rng, rng.pick(['walnut', 'brass', 'castIron'])) }).lathe({ profile: [[R * 0.78, 0], [R * 0.75, 0.022], [R * 0.66, 0.03]], mode: 'stack', base: [0, -0.012, 0], name: 'lamp plinth' }));
    } else if (baseStyle === 'bottle') {
      R = bodyH * rng.range(0.2, 0.26);
      parts.push(...k.lathe({ profile: [[R * 0.95, 0], [R, bodyH * 0.05], [R, bodyH * 0.62], [R * 0.6, bodyH * 0.8], [R * 0.32, bodyH * 0.9], [R * 0.3, bodyH]], name: 'lamp body' }));
    } else {
      // turned column / candlestick on a broad weighted foot
      R = bodyH * rng.range(0.2, 0.28);
      const footH = bodyH * rng.range(0.08, 0.13);
      const foot = rng.chance(0.35) ? 'square' : 'round';
      if (foot === 'square') parts.push(k.block({ min: [-R, 0, -R], max: [R, footH, R], facing: '+y', corner: R * 0.15, front: footH * 0.3, name: 'lamp foot' }));
      else parts.push(...k.lathe({ profile: [[R, 0], [R * 0.98, footH * 0.35], [R * 0.6, footH * 0.85], [R * 0.3, footH]], mode: 'stack', name: 'lamp foot' }));
      const cr = baseStyle === 'candlestick' ? R * rng.range(0.16, 0.22) : R * rng.range(0.3, 0.42);
      const ch = bodyH - footH;
      const beads = baseStyle === 'candlestick' ? 3 : rng.int(1, 3);
      const prof = turnedProfile(ch, cr, rng, { beads, foot: false });
      parts.push(...k.lathe({ profile: prof, base: [0, footH - 0.004, 0], mode: 'silhouette', copies: 3, name: 'lamp column' }));
      if (baseStyle === 'candlestick') parts.push(...k.lathe({ profile: [[cr * 1.1, 0], [cr * 2.6, cr * 0.6], [cr * 2.8, cr * 1.1]], base: [0, bodyH - cr * 1.6, 0], mode: 'stack', name: 'drip pan' }));
    }
    // neck, socket, bulb
    const km = k0.with({ group: 'lamp', color: metal });
    parts.push(km.rod({ from: [0, bodyH - 0.01, 0], to: [0, sockY - 0.03, 0], t: 0.014, caps: 'flat', name: 'lamp neck' }));
    parts.push(km.disc({ r: 0.02, h: 0.04, base: [0, sockY - 0.035, 0], front: 0.004, name: 'socket' }));
    parts.push(...translateParts(settle(placeParts(IT.lightBulb(k0.with({ group: 'bulb', merge: false }), rng, {}), { rotation: [0, 0, -90] })), [0, sockY + 0.002, 0]));
    // shade: bottom wider than the base so it reads as a lamp, top over the bulb
    const rb = Math.max(R * 1.35, H * rng.range(0.25, 0.32), shadeH * 0.62);
    const rt = shadeStyle === 'drum' ? rb : rb * (shadeStyle === 'coolie' ? rng.range(0.22, 0.32) : rng.range(0.5, 0.64));
    const sy = H - shadeH;
    const sc = pickColor(rng, rng.pick(['linen', 'paper', 'cream', 'butter', 'oxblood', 'mint', 'duckEgg', 'linen']));
    const ks = k0.with({ group: 'shade', color: sc, color2: shade(sc, -0.05) });
    parts.push(...shadeParts(ks, rng, { rb, rt, h: shadeH, style: shadeStyle, base: [0, sy, 0] }));
    parts.push(...harp(k0.with({ group: 'harp', merge: false }), rng, { y0: sockY - 0.01, top: H, rt, metal }));
    return thing('table_lamp', parts, { voxelSize: 0.0045, blend: 0.0045 });
  },
});

export const floor_lamp = defineGenerator({
  id: 'floor_lamp', name: 'Floor lamp', category: 'living',
  params: {
    style: choice(['standard', 'bridge', 'torchiere', 'tripod']),
    height: num(1.3, 1.85),
    shade: choice(['empire', 'drum', 'bell', 'coolie']),
    metal: choice(['brass', 'castIron', 'chrome', 'walnut']),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const H = P.num('height', 1.4, 1.75);
    const shadeStyle = P.pick('shade', { empire: 3, drum: 1.5, bell: 1.5, coolie: 1 });
    const metal = pickColor(rng, P.pick('metal'));
    const k = k0.with({ group: 'lamp', color: metal });
    const parts = [];
    const pt = rng.range(0.024, 0.032);
    let poleTop;
    if (style === 'tripod') {
      const hub = H * rng.range(0.45, 0.6);
      const wood = pickColor(rng, rng.pick(['walnut', 'oak']));
      const spread = rng.range(0.24, 0.32);
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2 + 0.3;
        parts.push(k.rod({ from: [Math.cos(a) * spread, 0, Math.sin(a) * spread], to: [Math.cos(a) * 0.02, hub, Math.sin(a) * 0.02], t: 0.032, t2: 0.026, name: 'tripod leg', color: wood }));
      }
      parts.push(...k.knob({ at: [0, hub - 0.02, 0], n: 'up', r: 0.035, depth: 0.04, style: 'disc', name: 'hub' }));
      poleTop = H - 0.22;
      parts.push(k.rod({ from: [0, hub - 0.05, 0], to: [0, poleTop, 0], t: pt, caps: 'flat', name: 'pole' }));
    } else {
      // heavy round weighted base
      const br = rng.range(0.14, 0.2);
      parts.push(...k.lathe({ profile: [[br, 0], [br * 0.97, 0.02], [br * 0.6, 0.045], [br * 0.25, 0.06]], mode: 'stack', name: 'base' }));
      poleTop = style === 'bridge' ? H - 0.12 : style === 'torchiere' ? H - 0.18 : H - 0.2;
      parts.push(k.rod({ from: [0, 0.04, 0], to: [0, poleTop, 0], t: pt, caps: 'flat', name: 'pole' }));
      for (let i = 0; i < rng.int(1, 3); i++) parts.push(...k.knob({ at: [0, 0.3 + rng.range(0, H * 0.55), 0], n: 'up', r: pt * 0.9, depth: 0.02, style: 'disc', name: 'collar' }));
    }
    const sc = pickColor(rng, rng.pick(['linen', 'paper', 'cream', 'butter', 'oxblood', 'mint', 'linen']));
    const ks = k0.with({ group: 'shade', color: sc, color2: shade(sc, -0.05) });
    const bulb = (at, rot = -90) => translateParts(settle(placeParts(IT.lightBulb(k0.with({ group: 'bulb', merge: false }), rng, {}), { rotation: [0, 0, rot] })), at);
    if (style === 'torchiere') {
      const r = rng.range(0.17, 0.24);
      const bowlCol = rng.chance(0.5) ? metal : pickColor(rng, rng.pick(['glass', 'ivory']));
      parts.push(...ks.with({ color: bowlCol }).lathe({ profile: [[0.035, 0], [r * 0.45, 0.04], [r * 0.85, 0.09], [r, 0.12]], base: [0, poleTop, 0], mode: 'stack', hollow: { wall: 0.008, floor: 0.012 }, name: 'torchiere bowl' }));
      parts.push(k.rod({ from: [0, poleTop - 0.06, 0], to: [0, poleTop + 0.01, 0], t: pt * 1.5, t2: pt, name: 'stem' }));
    } else if (style === 'bridge') {
      const reach = rng.range(0.25, 0.38);
      const path = [[0, 0], [0.01, 0.07], [reach * 0.5, 0.13], [reach, 0.1], [reach, 0.04]];
      parts.push(k.pillow({ outline: OL.strokePath(path, pt * 0.8), center: [0, poleTop, 0], u: [1, 0, 0], v: [0, 1, 0], thickness: pt * 0.8, name: 'bridge arm' }));
      const rb = rng.range(0.16, 0.21), sh = rng.range(0.15, 0.2);
      const top = poleTop + 0.05;
      parts.push(...shadeParts(ks, rng, { rb, rt: rb * (shadeStyle === 'drum' ? 1 : 0.55), h: sh, style: shadeStyle, base: [reach, top - sh, 0] }));
      parts.push(k.disc({ r: 0.018, h: 0.04, base: [reach, top - 0.06, 0], name: 'socket' }));
      parts.push(...bulb([reach, top - 0.06 - 0.11, 0], 90));
    } else {
      const rb = rng.range(0.2, 0.27), sh = rng.range(0.24, 0.32);
      const rt = shadeStyle === 'drum' ? rb : rb * (shadeStyle === 'coolie' ? 0.3 : rng.range(0.5, 0.65));
      parts.push(...shadeParts(ks, rng, { rb, rt, h: sh, style: shadeStyle, base: [0, H - sh, 0] }));
      parts.push(k.disc({ r: 0.02, h: 0.045, base: [0, poleTop - 0.01, 0], name: 'socket' }));
      parts.push(...bulb([0, poleTop + 0.03, 0]));
      parts.push(...harp(k0.with({ group: 'harp', merge: false }), rng, { y0: poleTop, top: H, rt, metal }));
    }
    return thing('floor_lamp', parts, { voxelSize: 0.0055, blend: 0.006 });
  },
});

// ============================================================================ tv_set
export const tv_set = defineGenerator({
  id: 'tv_set', name: 'Old TV set', category: 'living',
  params: {
    style: choice(['console', 'tabletop', 'portable']),
    screen: num(0.2, 0.55),
    antenna: yesno(),
    cabinet: choice(['walnut', 'mahogany', 'oak', 'bakelite', 'butter', 'mint', 'redEnamel', 'greyPaint']),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const S = P.num('screen', ...({ console: [0.38, 0.52], tabletop: [0.3, 0.45], portable: [0.2, 0.3] }[style]));
    const ant = P.yes('antenna', style === 'console' ? 0.4 : 0.75);
    let cab = P.pick('cabinet', style === 'portable' ? { butter: 2, mint: 2, redEnamel: 2, greyPaint: 2, bakelite: 1 } : { walnut: 3, mahogany: 2, oak: 1, bakelite: 1 });
    const body = pickColor(rng, cab);
    const kc = k0.with({ group: 'cabinet', color: body, color2: shade(body, -0.1) });
    const kscr = k0.with({ group: 'screen', merge: false, color: pickColor(rng, rng.pick(['greyPaint', 'castIron', 'glassGreen'])), wobble: 0.004 });
    const kk = k0.with({ group: 'knobs', merge: false, color: pickColor(rng, rng.pick(['bakelite', 'chrome', 'ivory', 'castIron'])), wobble: 0.004 });
    const parts = [];
    const sw = S, shh = S * rng.range(0.72, 0.82);
    let W, H, D, y0, screenC, knobsAt;
    if (style === 'console') {
      W = rng.range(0.75, 1.0); H = rng.range(0.75, 0.95); D = rng.range(0.4, 0.5); y0 = rng.range(0.1, 0.18);
      parts.push(kc.block({ min: [-W / 2, y0, -D / 2], max: [W / 2, H, D / 2], facing: '+z', corner: 0.015, front: 0.012, name: 'tv cabinet' }));
      parts.push(...fourLegs(kc, rng, { w: W, d: D, h: y0 + 0.02, inset: 0.05, t: 0.04, style: rng.pick(['tapered', 'turned', 'square']), splay: 0.02, name: 'leg' }));
      const side = rng.chance(0.5);
      screenC = side ? [-W * 0.15, H - shh / 2 - 0.08] : [0, H - shh / 2 - 0.07];
      knobsAt = side ? { x: W * 0.32, y: H - 0.12, vertical: true } : { x: 0, y: y0 + 0.22, vertical: false };
      // speaker grille
      const gOl = side ? OL.roundedRect(W * 0.25, H * 0.35, 0.02) : OL.roundedRect(W * 0.7, (H - y0) * 0.22, 0.02);
      const gc = side ? [W * 0.32, y0 + (H - y0) * 0.35] : [0, y0 + 0.1];
      parts.push(kc.extrude({ axis: 'z', outline: OL.translate(gOl, gc[0], gc[1]), from: D / 2 - 0.01, to: D / 2 + 0.05, op: 'subtract', front: 0.001, wobble: 0, name: 'grille recess' }));
      parts.push(k0.with({ group: 'grille', merge: false, color: pickColor(rng, rng.pick(['linen', 'burlap', 'straw'])) }).pillowAxis({ axis: 'z', outline: OL.translate(gOl, gc[0], gc[1]), at: D / 2 - 0.006, thickness: 0.005, name: 'speaker cloth' }));
    } else {
      W = sw + (style === 'portable' ? rng.range(0.06, 0.1) : rng.range(0.12, 0.25)); H = shh + rng.range(0.08, 0.15); D = rng.range(0.12, 0.18); y0 = 0.02;
      parts.push(kc.block({ min: [-W / 2, y0, D * 0.1], max: [W / 2, y0 + H, D * 0.1 + D], facing: '+z', corner: style === 'portable' ? 0.04 : 0.02, front: 0.012, name: 'tv front box' }));
      const bd = S * rng.range(0.7, 1.0);
      parts.push(kc.block({ min: [-W * 0.38, y0 + H * 0.1, D * 0.1 - bd], max: [W * 0.38, y0 + H * 0.85, D * 0.1 + 0.02], facing: '-z', corner: 0.05, front: 0.06, name: 'tube housing' }));
      const side = style === 'tabletop' && rng.chance(0.6);
      screenC = side ? [-W / 2 + sw / 2 + 0.04, y0 + H / 2] : [0, y0 + H / 2 + 0.01];
      knobsAt = side ? { x: W / 2 - (W - sw - 0.04) / 2, y: y0 + H * 0.7, vertical: true } : { x: 0, y: y0 + 0.035, vertical: false };
      if (!side && H - shh < 0.1) screenC[1] += 0.02;
      for (const sx of [-1, 1]) parts.push(...kc.knob({ at: [sx * W * 0.35, y0 + 0.002, D * 0.4], n: 'down', r: 0.015, depth: y0 + 0.004, style: 'dome', name: 'foot' }));
      if (style === 'portable') parts.push(...k0.with({ group: 'handle', merge: false, color: pickColor(rng, rng.pick(['chrome', 'castIron'])) }).handle({ a: [-W * 0.3, y0 + H, D * 0.5], b: [W * 0.3, y0 + H, D * 0.5], n: 'up', standoff: 0.05, t: 0.015, style: 'bow', name: 'carry handle' }));
    }
    const zFront = style === 'console' ? D / 2 : D * 1.1;
    const scrOl = OL.translate(OL.superellipse(sw / 2, shh / 2, rng.range(3, 4.5), 40), screenC[0], screenC[1]);
    parts.push(kc.extrude({ axis: 'z', outline: scrOl, from: zFront - 0.02, to: zFront + 0.05, op: 'subtract', front: 0.001, wobble: 0, name: 'screen recess' }));
    parts.push(kscr.pillowAxis({ axis: 'z', outline: OL.mapOutline(scrOl, ([x, y]) => [screenC[0] + (x - screenC[0]) * 0.97, screenC[1] + (y - screenC[1]) * 0.97]), at: zFront - 0.02, thickness: 0.035, name: 'screen', color2: pickColor(rng, 'glass') }));
    const nk = rng.int(2, 4);
    for (let i = 0; i < nk; i++) {
      const at = knobsAt.vertical ? [knobsAt.x, knobsAt.y - i * 0.06, zFront] : [knobsAt.x - 0.06 * (nk - 1) / 2 + i * 0.06, knobsAt.y, zFront];
      parts.push(...kk.knob({ at, n: '+z', r: rng.range(0.013, 0.02), depth: 0.022, style: rng.pick(['pointer', 'mushroom', 'dome']), angle: rng.range(-90, 90), name: 'tv knob' }));
    }
    if (ant) {
      const ka = k0.with({ group: 'antenna', merge: false, color: pickColor(rng, 'chrome'), wobble: 0.004 });
      const topY = style === 'console' ? H : y0 + H;
      const az = style === 'console' ? -D * 0.1 : D * 0.3;
      parts.push(...ka.lathe({ profile: [[0.05, 0], [0.045, 0.02], [0.015, 0.045]], base: [0, topY, az], merge: false, color: pickColor(rng, rng.pick(['castIron', 'bakelite', 'walnut'])), name: 'antenna base' }));
      for (const sx of [-1, 1]) {
        const L = rng.range(0.3, 0.5), a = rng.range(20, 45);
        const end = [sx * Math.sin((a * Math.PI) / 180) * L, topY + 0.04 + Math.cos((a * Math.PI) / 180) * L, az + rng.range(-0.08, 0.08)];
        parts.push(ka.rod({ from: [0, topY + 0.04, az], to: end, t: 0.012, t2: 0.008, name: 'rabbit ear' }));
        parts.push(...ka.knob({ at: end, n: 'up', r: 0.009, depth: 0.012, style: 'ball', name: 'ear tip' }));
      }
    }
    return thing('tv_set', parts, { voxelSize: 0.008, blend: 0.008 });
  },
});

// ============================================================================ rug
export const rug = defineGenerator({
  id: 'rug', name: 'Rug', category: 'living',
  params: {
    style: choice(['rect', 'oval', 'round', 'runner', 'braided']),
    length: num(0.6, 3.0),
    width: num(0.4, 2.0),
    fringe: yesno(),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    let L = P.num('length', 1.0, 2.4), W = P.num('width', 0.6, 1.6);
    if (style === 'runner') { W = Math.min(W, 0.8); L = Math.max(L, W * 2.5); }
    if (style === 'round') W = L = Math.min(L, 2.0);
    W = Math.min(W, L);
    const fringe = P.yes('fringe', style === 'rect' || style === 'runner' ? 0.5 : 0);
    const c1 = pickColor(rng, 'fabric', 0.08), c2 = pickColor(rng, rng.pick(['fabric', 'linen']), 0.08);
    const k = k0.with({ group: 'rug', merge: false, color: c1, color2: c2 });
    const parts = [];
    const t = rng.range(0.008, 0.015);
    if (style === 'braided') {
      const rings = rng.int(4, 8);
      for (let i = 0; i < rings; i++) {
        const f = 1 - i / rings;
        const ol = OL.superellipse((L / 2) * f, (W / 2) * f, 2, 48);
        parts.push(k.pillowAxis({ axis: 'y', outline: ol, at: t / 2 + i * 0.0012, thickness: t, color: i % 2 ? c1 : rng.pick([c2, pickColor(rng, 'fabric', 0.1)]), name: 'braid ring', wobble: 0.006 }));
      }
    } else {
      const ol = style === 'oval' ? OL.ellipse(L / 2, W / 2, 48) : style === 'round' ? OL.ellipse(L / 2, L / 2, 48) : OL.roundedRect(L, W, 0.02);
      parts.push(k.pillowAxis({ axis: 'y', outline: ol, at: t / 2, thickness: t, name: 'rug', wobble: 0.01 }));
      if (style !== 'round' && rng.chance(0.6)) {
        const border = style === 'oval' ? OL.ellipse(L / 2 * 0.85, W / 2 * 0.8, 40) : OL.roundedRect(L * 0.86, W * 0.8, 0.02);
        parts.push(k.pillowAxis({ axis: 'y', outline: border, at: t / 2 + 0.0015, thickness: t, color: c2, name: 'rug field' }));
      }
      if (fringe && style !== 'oval') {
        const n = Math.round(W / 0.05);
        const kf = k.with({ color: pickColor(rng, 'linen'), wobble: 0.01 });
        for (const sx of [-1, 1]) {
          for (let i = 0; i < n; i++) {
            const z = -W / 2 + (W * (i + 0.5)) / n;
            parts.push(kf.rod({ from: [sx * (L / 2 - 0.01), 0.003, z], to: [sx * (L / 2 + rng.range(0.035, 0.06)), 0.004, z + rng.range(-0.01, 0.01)], t: 0.011, t2: 0.008, name: 'fringe' }));
          }
        }
      }
    }
    return thing('rug', parts, { voxelSize: 0.02, blend: 0.01 });
  },
});
