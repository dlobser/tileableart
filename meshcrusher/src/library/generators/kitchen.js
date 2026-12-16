// Kitchen generators.
import * as OL from '../outlines.js';
import { thing, pickColor, shade, varyColor, woodColor, rotateAbout, translateParts, placeParts, assign, settle, vlerp, partsBounds } from '../build.js';
import { defineGenerator, num, int, choice, yesno } from '../params.js';
import { carcass, drawer, door, pull, fillRegion, fourLegs, PULL_STYLES } from './common.js';
import * as IT from './items.js';

const WOODS = ['pine', 'oak', 'walnut', 'mahogany', 'painted'];
const PAINTS = ['greenPaint', 'cream', 'mint', 'butter', 'duckEgg', 'bluePaint', 'greyPaint', 'enamelWhite', 'redEnamel'];

function woodOrPaint(rng, choiceVal) {
  if (choiceVal === 'painted') return pickColor(rng, rng.pick(PAINTS));
  return pickColor(rng, choiceVal);
}

// ============================================================================ dining_table
export const dining_table = defineGenerator({
  id: 'dining_table', name: 'Dining table', category: 'kitchen',
  params: {
    style: choice(['four_legs', 'trestle', 'pedestal']),
    topShape: choice(['rect', 'rounded', 'oval', 'round']),
    legStyle: choice(['round', 'tapered', 'square', 'turned']),
    width: num(0.8, 2.2),
    depth: num(0.6, 1.1),
    height: num(0.7, 0.8),
    thickness: num(0.022, 0.05, 0.001),
    apron: yesno(),
    stretchers: yesno(),
    wood: choice(WOODS),
  },
  build(P, rng, k0) {
    const style = P.pick('style', { four_legs: 3, trestle: 1, pedestal: 1.2 });
    const shape = P.pick('topShape', style === 'pedestal' ? { rect: 0, rounded: 1, oval: 1, round: 3 } : { rect: 2, rounded: 3, oval: 1, round: 0.4 });
    const legStyle = P.pick('legStyle', { round: 1, tapered: 2, square: 2, turned: 2 });
    let w = P.num('width', style === 'pedestal' ? 0.85 : 1.0, style === 'pedestal' ? 1.3 : 1.9);
    let d = P.num('depth', 0.72, 0.95);
    if (shape === 'round') d = w = Math.min(w, 1.4);
    d = Math.min(d, w);
    const h = P.num('height', 0.72, 0.78);
    const t = P.num('thickness', 0.028, 0.045);
    const apron = P.yes('apron', 0.7);
    const stretch = P.yes('stretchers', 0.4);
    const woodName = P.pick('wood');
    const topCol = woodOrPaint(rng, woodName === 'painted' ? 'pine' : woodName);
    const baseCol = woodName === 'painted' || rng.chance(0.25) ? pickColor(rng, rng.pick(PAINTS)) : varyColor(topCol, rng, 0.05);
    const k = k0.with({ group: 'table', color: baseCol });
    const parts = [];
    let outline;
    if (shape === 'rect') outline = OL.roundedRect(w, d, 0.008);
    else if (shape === 'rounded') outline = OL.roundedRect(w, d, rng.range(0.04, Math.min(0.18, d * 0.25)));
    else if (shape === 'oval') outline = OL.superellipse(w / 2, d / 2, rng.range(2, 3.2), 48);
    else outline = OL.ellipse(w / 2, w / 2, 44);
    parts.push(k.slab({ w, d, t, top: h, outline, name: 'table top', color: topCol }));
    const under = h - t;
    if (style === 'four_legs') {
      const lt = legStyle === 'turned' ? rng.range(0.05, 0.075) : rng.range(0.04, 0.065);
      let ix, iz;
      if (shape === 'oval' || shape === 'round') { ix = w / 2 * (1 - 0.68); iz = d / 2 * (1 - 0.68); }
      else { ix = rng.range(0.04, 0.09); iz = ix; }
      const lx = w / 2 - ix, lz = d / 2 - iz;
      const splay = legStyle === 'tapered' ? rng.range(0, 0.03) : 0;
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        parts.push(...k.leg({ x: sx * lx, z: sz * lz, h: under + 0.012, t: lt, t2: legStyle === 'tapered' ? lt * 0.55 : lt, style: legStyle, splay: [sx * splay, sz * splay], name: 'leg' }));
      }
      if (apron && shape !== 'round' && shape !== 'oval') {
        const ah = rng.range(0.06, 0.11), at = 0.022;
        const ay = under - ah / 2 + 0.004;
        parts.push(k.panel({ w: 2 * lx, h: ah, t: at, center: [0, ay, lz], facing: '+z', name: 'apron' }));
        parts.push(k.panel({ w: 2 * lx, h: ah, t: at, center: [0, ay, -lz], facing: '+z', name: 'apron' }));
        parts.push(k.panel({ w: 2 * lz, h: ah, t: at, center: [lx, ay, 0], facing: '+x', name: 'apron' }));
        parts.push(k.panel({ w: 2 * lz, h: ah, t: at, center: [-lx, ay, 0], facing: '+x', name: 'apron' }));
      } else if (shape === 'round' || shape === 'oval') {
        // cross braces under round tops
        parts.push(k.rod({ from: [-lx, under - 0.04, -lz], to: [lx, under - 0.04, lz], t: 0.04, name: 'brace' }));
        parts.push(k.rod({ from: [lx, under - 0.04, -lz], to: [-lx, under - 0.04, lz], t: 0.04, name: 'brace' }));
      }
      if (stretch) {
        const sy = rng.range(0.1, 0.22), st = Math.max(0.022, lt * 0.55);
        parts.push(k.rod({ from: [-lx, sy, -lz], to: [-lx, sy, lz], t: st, name: 'stretcher' }));
        parts.push(k.rod({ from: [lx, sy, -lz], to: [lx, sy, lz], t: st, name: 'stretcher' }));
        parts.push(k.rod({ from: [-lx, sy + 0.01, 0], to: [lx, sy + 0.01, 0], t: st, name: 'stretcher' }));
      }
    } else if (style === 'trestle') {
      const ex = w / 2 - rng.range(0.15, 0.25);
      const fd = d * rng.range(0.7, 0.85);
      const upT = rng.range(0.05, 0.08), upW = rng.range(0.1, 0.2);
      for (const sx of [-1, 1]) {
        const x = sx * ex;
        const foot = (fw, fh) => OL.polygon([[-fw / 2, -fh / 2], [fw / 2, -fh / 2], [fw / 2 - 0.03, fh / 2], [-fw / 2 + 0.03, fh / 2]], true, [0, 1]);
        parts.push(k.block({ min: [x - 0.035, 0, -fd / 2], max: [x + 0.035, 0.075, fd / 2], facing: '+x', outlineFn: foot, name: 'trestle foot' }));
        const upright = (ww, hh) => OL.polygon([[-ww / 2, -hh / 2], [ww / 2, -hh / 2], [ww * 0.32, 0], [ww / 2, hh / 2], [-ww / 2, hh / 2], [-ww * 0.32, 0]], true, [0, 1, 3, 4]);
        parts.push(k.block({ min: [x - upT / 2, 0.06, -upW / 2], max: [x + upT / 2, under - 0.04, upW / 2], facing: '+x', outlineFn: upright, name: 'trestle upright' }));
        parts.push(k.block({ min: [x - 0.035, under - 0.06, -fd / 2], max: [x + 0.035, under + 0.004, fd / 2], facing: '+y', name: 'cleat' }));
      }
      const sy = rng.range(0.25, 0.4);
      parts.push(k.block({ min: [-ex, sy - 0.045, -0.022], max: [ex, sy + 0.045, 0.022], facing: '+z', name: 'stretcher' }));
    } else {
      const r = rng.range(0.045, 0.08);
      const ch = under + 0.01;
      const prof = [[r * 1.3, 0], [r * 0.9, ch * 0.12], [r * 1.15, ch * 0.3], [r * 0.75, ch * 0.5], [r * 1.25, ch * 0.62], [r * 0.8, ch * 0.75], [r * 0.85, ch * 0.92], [r * 1.2, ch]];
      parts.push(...k.lathe({ profile: prof, base: [0, 0, 0], mode: 'silhouette', copies: 2, name: 'pedestal' }));
      if (rng.chance(0.6)) {
        const nf = rng.pick([3, 4, 4]);
        const R = Math.min(w, d) * rng.range(0.32, 0.42);
        for (let i = 0; i < nf; i++) {
          const a = (i / nf) * 360 + 45;
          const dirv = [Math.cos((a * Math.PI) / 180), 0, Math.sin((a * Math.PI) / 180)];
          const path = [[0, 0.22], [R * 0.35, 0.12], [R * 0.75, 0.04], [R, 0.025]];
          const ol = OL.strokePath(path, [0.07, 0.035], { smooth: 1 });
          parts.push(k.pillow({ outline: ol, center: [0, 0, 0], u: dirv, v: [0, 1, 0], thickness: 0.05, name: 'pedestal foot' }));
        }
      } else {
        parts.push(...k.lathe({ profile: [[Math.min(w, d) * 0.3, 0], [Math.min(w, d) * 0.28, 0.04], [r * 1.4, 0.07]], base: [0, 0, 0], name: 'pedestal base' }));
      }
    }
    return thing('dining_table', parts, { voxelSize: 0.012, blend: 0.012 });
  },
});

// ============================================================================ kitchen_chair
export const kitchen_chair = defineGenerator({
  id: 'kitchen_chair', name: 'Kitchen chair', category: 'kitchen',
  params: {
    style: choice(['spindle', 'ladder', 'splat', 'windsor', 'board']),
    legStyle: choice(['round', 'tapered', 'square', 'turned']),
    seatHeight: num(0.4, 0.48),
    seatWidth: num(0.36, 0.5),
    seatDepth: num(0.34, 0.46),
    backHeight: num(0.72, 1.05),
    stretchers: yesno(),
    cushion: yesno(),
    wood: choice(WOODS),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const legStyle = P.pick('legStyle', style === 'windsor' ? { round: 1, tapered: 2, turned: 3, square: 0 } : null);
    const sh = P.num('seatHeight', 0.42, 0.47);
    const sw = P.num('seatWidth', 0.38, 0.46);
    const sd = P.num('seatDepth', 0.37, 0.44);
    const H = Math.max(sh + 0.3, P.num('backHeight', 0.8, 0.98));
    const stretch = P.yes('stretchers', style === 'windsor' ? 0.8 : 0.6);
    const cushion = P.yes('cushion', 0.3);
    const woodName = P.pick('wood', { pine: 2, oak: 2, walnut: 1, mahogany: 0.5, painted: 2 });
    const col = woodOrPaint(rng, woodName);
    const k = k0.with({ group: 'chair', color: col });
    const parts = [];
    const st = rng.range(0.03, 0.045);
    const lt = rng.range(0.032, 0.042);
    const fw = sw, bw = sw * (style === 'windsor' ? 1 : rng.range(0.82, 0.95));
    // seat
    const seatOl = style === 'windsor' ? OL.superellipse(sw / 2, sd / 2, rng.range(2.2, 3), 40) : OL.roundCorners(OL.trapezoid(bw, fw, sd).points, rng.range(0.01, 0.04));
    parts.push(k.slab({ w: sw, d: sd, t: st, top: sh, outline: seatOl, name: 'seat', color: woodName === 'painted' && rng.chance(0.4) ? pickColor(rng, 'pine') : col }));
    const under = sh - st;
    // legs
    const fz = sd / 2 - 0.035, bz = -sd / 2 + 0.035;
    const fx = fw / 2 - 0.035, bx = bw / 2 - 0.035;
    const lean = rng.range(0.05, 0.1);
    const splay = style === 'windsor' ? rng.range(0.04, 0.07) : rng.range(0, 0.015);
    const legPts = [];
    for (const sx of [-1, 1]) {
      parts.push(...k.leg({ x: sx * (style === 'windsor' ? fx * 0.75 : fx), z: style === 'windsor' ? fz * 0.7 : fz, h: under + 0.01, t: lt, t2: legStyle === 'tapered' ? lt * 0.6 : lt, style: legStyle, splay: [sx * splay, splay], name: 'front leg' }));
      legPts.push([sx * fx + sx * splay * 0.5, (style === 'windsor' ? fz * 0.7 : fz) + splay * 0.5]);
    }
    const backPosts = style !== 'windsor';
    for (const sx of [-1, 1]) {
      const x = sx * (style === 'windsor' ? bx * 0.75 : bx), z = style === 'windsor' ? bz * 0.7 : bz;
      if (backPosts) {
        const foot = [x + sx * splay, 0, z - 0.02];
        const seatPt = [x, sh, z];
        const topPt = [x * rng.range(0.95, 1.05), H, z - lean];
        parts.push(k.rod({ from: foot, to: seatPt, t: lt * (legStyle === 'tapered' ? 0.7 : 1), t2: lt, name: 'back leg' }));
        parts.push(k.rod({ from: [x, sh - 0.02, z], to: topPt, t: lt, t2: lt * 0.85, name: 'back post' }));
        if (rng.chance(0.5)) parts.push(...k.knob({ at: topPt, n: 'up', r: lt * 0.55, depth: lt * 0.5, style: 'ball', name: 'finial' }));
      } else {
        parts.push(...k.leg({ x, z, h: under + 0.01, t: lt, t2: legStyle === 'tapered' ? lt * 0.6 : lt, style: legStyle, splay: [sx * splay, -splay], name: 'back leg' }));
      }
      legPts.push([x + sx * splay * 0.5, z - (backPosts ? 0.01 : splay * 0.5)]);
    }
    // back
    const bp = (sx, y) => [sx * (style === 'windsor' ? bx * 0.9 : bx), y, bz - (lean * (y - sh)) / Math.max(0.01, H - sh)];
    const vBack = [0, H - sh, -lean];
    if (style === 'spindle' || style === 'windsor') {
      const n = rng.int(3, style === 'windsor' ? 9 : 6);
      const topY = H - 0.03;
      if (style === 'windsor') {
        // bow back
        const R = bx * 1.05, bh = H - sh;
        const path = [];
        for (let i = 0; i <= 16; i++) {
          const a = Math.PI * (i / 16);
          path.push([-Math.cos(a) * R, Math.sin(a) * bh * rng.range(0.98, 1)]);
        }
        const ol = OL.strokePath(path, 0.032, { smooth: 0 });
        parts.push(k.pillow({ outline: ol, center: [0, sh - 0.01, bz * 0.8], u: [1, 0, 0], v: vBack, thickness: 0.03, name: 'bow' }));
        for (let i = 0; i < n; i++) {
          const x = -R * 0.85 + (1.7 * R * (i + 0.5)) / n;
          const ytop = sh + Math.sqrt(Math.max(0, 1 - (x / R) ** 2)) * (H - sh) - 0.02;
          parts.push(k.rod({ from: [x, sh - 0.01, bz * 0.8], to: [x, ytop, bz * 0.8 - (lean * (ytop - sh)) / (H - sh)], t: 0.016, name: 'spindle' }));
        }
      } else {
        const rail = OL.roundedRect(2 * bx + 0.02, rng.range(0.05, 0.09), 0.02);
        parts.push(k.pillow({ outline: rail, center: bp(0, topY - 0.02), u: [1, 0, 0], v: vBack, thickness: 0.03, name: 'top rail' }));
        for (let i = 0; i < n; i++) {
          const x = -bx + (2 * bx * (i + 1)) / (n + 1);
          parts.push(k.rod({ from: [x, sh - 0.01, bz], to: [x, topY - 0.02, bz - lean * (topY - 0.02 - sh) / (H - sh)], t: 0.016, t2: 0.014, name: 'spindle' }));
        }
      }
    } else if (style === 'ladder') {
      const n = rng.int(2, 4);
      for (let i = 0; i < n; i++) {
        const y = sh + 0.16 + ((H - sh - 0.2) * (i + 0.5)) / n + 0.02;
        const slat = OL.bend(OL.roundedRect(2 * bx, rng.range(0.045, 0.075), 0.015), 0);
        parts.push(k.pillow({ outline: slat, center: bp(0, y), u: [1, 0, 0], v: vBack, thickness: 0.018, name: 'slat' }));
      }
    } else if (style === 'splat') {
      const sh2 = H - sh - 0.08;
      const prof = [[0.03, 0], [0.05, sh2 * 0.15], [0.03, sh2 * 0.35], [0.07, sh2 * 0.6], [0.06, sh2 * 0.85], [0.04, sh2]].map(([r, y]) => [r * rng.range(0.9, 1.3), y]);
      const ol = OL.translate(OL.fromProfile(prof), 0, -sh2 / 2);
      parts.push(k.pillow({ outline: ol, center: bp(0, sh + 0.02 + sh2 / 2), u: [1, 0, 0], v: vBack, thickness: 0.018, name: 'splat' }));
      const crest = OL.arch(2 * bx + 0.04, rng.range(0.07, 0.11), rng.range(0.02, 0.05));
      parts.push(k.pillow({ outline: crest, center: bp(0, H - 0.04), u: [1, 0, 0], v: vBack, thickness: 0.028, name: 'crest rail' }));
    } else {
      // solid board back
      const bh = rng.range(0.15, Math.min(0.35, H - sh - 0.15));
      const ol = rng.chance(0.5) ? OL.arch(2 * bx + 0.02, bh, rng.range(0.02, bh * 0.4)) : OL.roundedRect(2 * bx + 0.02, bh, 0.03);
      parts.push(k.pillow({ outline: ol, center: bp(0, H - bh / 2 - 0.01), u: [1, 0, 0], v: vBack, thickness: 0.022, name: 'back board' }));
    }
    if (stretch) {
      const y = rng.range(0.12, 0.2);
      const [fl, fr, bl, br] = [legPts[0], legPts[1], legPts[2], legPts[3]];
      const sT = 0.02;
      parts.push(k.rod({ from: [fl[0], y, fl[1]], to: [bl[0], y, bl[1]], t: sT, name: 'stretcher' }));
      parts.push(k.rod({ from: [fr[0], y, fr[1]], to: [br[0], y, br[1]], t: sT, name: 'stretcher' }));
      if (rng.chance(0.6)) parts.push(k.rod({ from: [(fl[0] + bl[0]) / 2, y + 0.01, (fl[1] + bl[1]) / 2], to: [(fr[0] + br[0]) / 2, y + 0.01, (fr[1] + br[1]) / 2], t: sT, name: 'stretcher' }));
      else parts.push(k.rod({ from: [fl[0], y + 0.04, fl[1]], to: [fr[0], y + 0.04, fr[1]], t: sT, name: 'stretcher' }));
    }
    if (cushion) {
      const th = rng.range(0.035, 0.06);
      parts.push(k0.puff({ w: sw * 0.92, d: sd * 0.9, thickness: th, center: [0, sh + th / 2 - 0.006, 0.005], group: 'cushion', color: pickColor(rng, 'fabric'), color2: pickColor(rng, 'linen'), name: 'cushion' }));
    }
    return thing('kitchen_chair', parts, { voxelSize: 0.007, blend: 0.008 });
  },
});

// ============================================================================ stool
export const stool = defineGenerator({
  id: 'stool', name: 'Stool', category: 'kitchen',
  params: {
    style: choice(['bar', 'milking', 'kitchen', 'round']),
    height: num(0.2, 0.8),
    seatSize: num(0.24, 0.42),
    legs: int(3, 4),
    legStyle: choice(['round', 'tapered', 'square', 'turned']),
    footrest: yesno(),
    wood: choice(WOODS),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const h = P.num('height', ...({ bar: [0.6, 0.78], milking: [0.2, 0.32], kitchen: [0.45, 0.6], round: [0.42, 0.55] }[style]));
    const s = P.num('seatSize', ...(style === 'milking' ? [0.24, 0.32] : [0.28, 0.38]));
    const nLegs = P.int('legs', style === 'milking' ? 3 : 3, 4);
    const legStyle = P.pick('legStyle');
    const foot = P.yes('footrest', h > 0.5 ? 0.85 : 0.3);
    const woodName = P.pick('wood');
    const col = woodOrPaint(rng, woodName);
    const k = k0.with({ group: 'stool', color: col });
    const parts = [];
    const t = style === 'milking' ? rng.range(0.035, 0.06) : rng.range(0.03, 0.045);
    const square = style === 'kitchen' && rng.chance(0.7);
    const seatOl = square ? OL.roundedRect(s, s, rng.range(0.02, 0.06)) : style === 'milking' && rng.chance(0.3) ? OL.arch(s, s * 0.8, s * 0.4) : OL.ellipse(s / 2, s / 2, 32);
    parts.push(k.slab({ w: s, d: s, t, top: h, outline: seatOl, name: 'seat', color: woodName === 'painted' && rng.chance(0.5) ? pickColor(rng, 'pine') : col }));
    const under = h - t;
    const lt = Math.max(0.025, Math.min(0.045, h * 0.06 + 0.012));
    const rl = s * (square ? 0.36 : 0.3);
    const splay = (style === 'kitchen' ? rng.range(0, 0.03) : rng.range(0.03, 0.09)) * Math.min(1, h / 0.45);
    const legs = [];
    for (let i = 0; i < nLegs; i++) {
      const a = (i / nLegs) * Math.PI * 2 + (nLegs === 4 ? Math.PI / 4 : Math.PI / 2);
      const top = [Math.cos(a) * rl, Math.sin(a) * rl];
      const bot = [Math.cos(a) * (rl + splay), Math.sin(a) * (rl + splay)];
      parts.push(...k.leg({ x: top[0], z: top[1], h: under + 0.012, t: lt, t2: legStyle === 'tapered' ? lt * 0.6 : lt, style: legStyle, splay: [bot[0] - top[0], bot[1] - top[1]], name: 'leg' }));
      legs.push({ top: [top[0], under, top[1]], bot: [bot[0], 0, bot[1]] });
    }
    if (foot && h > 0.3) {
      const fy = h > 0.55 ? rng.range(0.22, 0.32) : rng.range(0.12, 0.2);
      const at = (L) => vlerp(L.bot, L.top, fy / under);
      for (let i = 0; i < nLegs; i++) {
        parts.push(k.rod({ from: at(legs[i]), to: at(legs[(i + 1) % nLegs]), t: 0.02, name: 'footrest' }));
      }
    }
    return thing('stool', parts, { voxelSize: 0.006, blend: 0.007 });
  },
});

// ============================================================================ cabinets
function cabinetPalette(rng, scheme) {
  const s = scheme === 'random' || !scheme ? rng.pick(['painted', 'painted', 'pine', 'oak', 'enamel']) : scheme;
  if (s === 'enamel') return { body: pickColor(rng, rng.pick(['enamelWhite', 'cream', 'mint', 'butter'])), front: null, pulls: pickColor(rng, rng.pick(['chrome', 'redEnamel', 'castIron'])) };
  if (s === 'painted') {
    const body = pickColor(rng, rng.pick(PAINTS));
    return { body, front: rng.chance(0.3) ? pickColor(rng, rng.pick(PAINTS)) : body, pulls: pickColor(rng, rng.pick(['brass', 'castIron', 'chrome', 'walnut', 'ivory'])) };
  }
  const body = pickColor(rng, s);
  return { body, front: body, pulls: pickColor(rng, rng.pick(['brass', 'castIron', 'walnut', 'ivory'])) };
}

const CAB_SCHEMES = ['painted', 'pine', 'oak', 'walnut', 'enamel'];

function counterColor(rng) {
  return pickColor(rng, rng.pick(['pine', 'oak', 'walnut', 'enamelWhite', 'redEnamel', 'stone', 'mint', 'castIron']));
}

/**
 * Generic cabinet body + fronts. Layout: columns; each column has `drawers` stacked on top of an
 * optional door. Returns parts.
 */
function cabinetBody(k0, rng, P, cfg) {
  const { w, h, d, y0, cols, drawerRows, drawerH, hasDoors, pal, doorStyle, pullStyle, open, contents, hingeMode } = cfg;
  const ft = 0.02;
  const cd = d - ft;                         // carcass depth (fronts add ft)
  const zf = -d / 2 + cd;                    // carcass front plane
  const side = 0.024, mid = 0.02;          // walls need ~2+ voxels to survive the merge
  const parts = [];
  const openings = [];
  const fronts = [];
  const colW = (w - 2 * side - (cols - 1) * mid) / cols;
  let drawerIdx = 0, doorIdx = 0;
  const top = y0 + h - side;
  for (let c = 0; c < cols; c++) {
    const x0 = -w / 2 + side + c * (colW + mid), x1 = x0 + colW;
    let y = top;
    for (let r = 0; r < drawerRows; r++) {
      const dh = Array.isArray(drawerH) ? drawerH[r] : drawerH;
      const ya = y - dh;
      openings.push({ x0, x1, y0: ya, y1: y });
      fronts.push({ kind: 'drawer', x0, x1, y0: ya, y1: y });
      y = ya - 0.016;
    }
    if (hasDoors && y - (y0 + side) > 0.12) {
      openings.push({ x0, x1, y0: y0 + side, y1: y });
      fronts.push({ kind: 'door', x0, x1, y0: y0 + side, y1: y, col: c });
    }
  }
  parts.push(...carcass(k0.with({ group: 'carcass', color: pal.body }), { w, h, d: cd, y0, openings, name: 'carcass' }).map((p) => ({ ...p, transform: { ...p.transform, position: [p.transform.position[0], p.transform.position[1], p.transform.position[2] - ft / 2] } })));
  // shelves inside door bays
  for (const f of fronts.filter((f) => f.kind === 'door')) {
    if (f.y1 - f.y0 > 0.3) {
      const sy = (f.y0 + f.y1) / 2;
      parts.push(k0.slab({ w: f.x1 - f.x0 - 0.004, d: cd - 0.04, t: 0.016, top: sy, z: -d / 2 + cd / 2 - 0.01, x: (f.x0 + f.x1) / 2, group: 'shelves', merge: false, color: shade(pal.body, -0.05), name: 'shelf' }));
      if (cfg.shelfItems) {
        const region = { min: [f.x0 + 0.02, sy, -d / 2 + 0.04], max: [f.x1 - 0.02, f.y1 - 0.02, zf - 0.02] };
        parts.push(...fillRegion(k0, rng, region, { theme: cfg.shelfItems, count: rng.int(1, 4), prefix: `shelf_item_${f.col}`, maxH: f.y1 - sy - 0.02 }));
      }
    }
  }
  const pairedDoors = fronts.filter((f) => f.kind === 'door').length;
  for (const f of fronts) {
    if (f.kind === 'drawer') {
      drawerIdx++;
      const kd = k0.with({ group: `drawer_${drawerIdx}` });
      const pullOut = open ? rng.chance(open) * rng.range(0.1, 0.65) * (cd - 0.05) : 0;
      const dr = drawer(kd, rng, { x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, zf, depth: cd - 0.04, pull: pullOut, color: pal.front || pal.body, pullStyle, pullColor: pal.pulls, frontStyle: doorStyle === 'panel' ? 'panel' : 'plain' });
      parts.push(...dr.parts);
      if (contents && contents !== 'none') {
        const area = (dr.region.max[0] - dr.region.min[0]) * (dr.region.max[2] - dr.region.min[2]);
        const n = Math.max(2, Math.min(14, Math.round(area / rng.range(0.008, 0.016))));
        parts.push(...fillRegion(k0, rng, dr.region, { theme: contents === 'mixed' ? rng.pick(['cutlery', 'utensils', 'junk', 'linen', 'mixed']) : contents, count: n, prefix: `drawer_${drawerIdx}_item`, maxH: dr.region.max[1] - dr.region.min[1] + 0.03 }));
      }
    } else {
      doorIdx++;
      let hinge;
      if (hingeMode === 'top') hinge = 'top';
      else if (pairedDoors === 2 && cols === 2) hinge = f.col === 0 ? 'left' : 'right';
      else hinge = rng.chance(0.5) ? 'left' : 'right';
      const ang = open && rng.chance(open) ? rng.range(20, 110) : 0;
      parts.push(...door(k0.with({ group: `door_${doorIdx}`, merge: false }), rng, { x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, zf, hinge, open: ang, color: pal.front || pal.body, style: doorStyle, pullStyle, pullColor: pal.pulls, pullAt: cfg.pullAt || 'top' }));
    }
  }
  return parts;
}

function cabinetBase(k, rng, kind, w, d, legH) {
  if (kind === 'legs') return fourLegs(k, rng, { w, d, h: legH + 0.01, inset: 0.04, t: 0.035, style: rng.pick(['tapered', 'turned', 'square', 'bun']), name: 'leg' });
  return [];
}

export const base_cabinet = defineGenerator({
  id: 'base_cabinet', name: 'Base cabinet', category: 'kitchen',
  params: {
    width: num(0.4, 1.2),
    height: num(0.84, 0.94),
    depth: num(0.5, 0.64),
    columns: int(1, 3),
    drawerRows: int(0, 2),
    doors: yesno(),
    doorStyle: choice(['plain', 'panel', 'board']),
    pullStyle: choice(PULL_STYLES),
    base: choice(['plinth', 'toe_kick', 'legs']),
    countertop: yesno(),
    open: num(0, 1, 0.05),
    scheme: choice(CAB_SCHEMES),
    contents: choice(['none', 'mixed', 'cutlery', 'utensils', 'junk', 'linen']),
  },
  build(P, rng, k0) {
    const w = P.num('width', 0.45, 1.1), h = P.num('height'), d = P.num('depth', 0.55, 0.62);
    let cols = P.int('columns', 1, w > 0.75 ? 3 : 2);
    cols = Math.max(1, Math.min(cols, Math.floor(w / 0.3)));
    const drawerRows = P.int('drawerRows', 0, 2);
    const doors = P.yes('doors', 0.9) || drawerRows === 0;
    const doorStyle = P.pick('doorStyle');
    const pullStyle = P.pick('pullStyle');
    const baseKind = P.pick('base', { plinth: 2, toe_kick: 1, legs: 1 });
    const hasTop = P.yes('countertop', 0.85);
    const open = P.num('open', 0, 1) * (rng.chance(0.6) ? 0 : 1);
    const pal = cabinetPalette(rng, P.pick('scheme'));
    const contents = P.pick('contents', { none: 1, mixed: 2, cutlery: 2, utensils: 2, junk: 1, linen: 1 });
    const topT = hasTop ? rng.range(0.028, 0.04) : 0;
    const legH = baseKind === 'legs' ? rng.range(0.1, 0.16) : rng.range(0.07, 0.11);   // legs, or the height of the base trim
    const y0 = legH;
    const bodyH = h - topT - legH;
    const parts = [];
    parts.push(...cabinetBody(k0, rng, P, { w, h: bodyH, d, y0, cols, drawerRows, drawerH: rng.range(0.12, 0.17), hasDoors: doors, pal, doorStyle, pullStyle, open, contents, shelfItems: rng.chance(0.4) ? 'pantry' : null }));
    const kc = k0.with({ group: 'carcass', color: pal.body });
    const zCarcass = d / 2 - 0.02;                    // carcass front plane (fronts sit on it)
    if (baseKind === 'plinth') {
      // base trim: a skirting board standing slightly proud of the carcass, front and sides
      const proud = rng.range(0.008, 0.014);
      const pc = shade(pal.body, -0.1);
      parts.push(kc.block({ min: [-w / 2 - proud, 0, -d / 2], max: [w / 2 + proud, legH + 0.006, zCarcass + proud], facing: '+z', corner: 0.004, front: 0.004, wobble: 0.004, color: pc, name: 'plinth' }));
    } else if (baseKind === 'toe_kick') {
      // recessed kickboard between the two side panels, which run down to the floor
      const recess = rng.range(0.045, 0.07), sideT = 0.024;
      parts.push(kc.block({ min: [-w / 2 + 0.004, 0, -d / 2], max: [w / 2 - 0.004, legH + 0.006, zCarcass - recess], facing: '+z', corner: 0.003, wobble: 0.003, color: shade(pal.body, -0.3), name: 'kickboard' }));
      for (const sx of [-1, 1]) parts.push(kc.block({ min: [sx < 0 ? -w / 2 : w / 2 - sideT, 0, -d / 2], max: [sx < 0 ? -w / 2 + sideT : w / 2, legH + 0.006, zCarcass], facing: '+z', corner: 0.003, wobble: 0.003, name: 'side panel foot' }));
    } else {
      parts.push(...cabinetBase(kc, rng, 'legs', w, d - 0.02, legH));
    }
    if (hasTop) parts.push(kc.slab({ w: w + rng.range(0.01, 0.05), d: d + rng.range(0.01, 0.04), t: topT, top: h, z: 0.012, corner: 0.006, name: 'countertop', color: counterColor(rng) }));
    return thing('base_cabinet', parts, { voxelSize: 0.0105, blend: 0.009 });
  },
});

export const wall_cabinet = defineGenerator({
  id: 'wall_cabinet', name: 'Wall cabinet', category: 'kitchen',
  params: {
    width: num(0.35, 1.1),
    height: num(0.45, 0.95),
    depth: num(0.25, 0.38),
    doors: int(1, 3),
    doorStyle: choice(['plain', 'panel', 'board', 'glazed']),
    pullStyle: choice(PULL_STYLES),
    openShelf: yesno(),
    cornice: yesno(),
    open: num(0, 1, 0.05),
    scheme: choice(CAB_SCHEMES),
  },
  build(P, rng, k0) {
    const w = P.num('width', 0.4, 1.0), h = P.num('height', 0.5, 0.9), d = P.num('depth', 0.28, 0.35);
    let nd = P.int('doors', 1, w > 0.6 ? 2 : 1);
    nd = Math.max(1, Math.min(nd, Math.floor(w / 0.25)));
    const doorStyle = P.pick('doorStyle', { plain: 2, panel: 2, board: 1, glazed: 2 });
    const pullStyle = P.pick('pullStyle');
    const openShelf = P.yes('openShelf', 0.3);
    const cornice = P.yes('cornice', 0.5);
    const open = P.num('open', 0, 1) * (rng.chance(0.6) ? 0 : 1);
    const pal = cabinetPalette(rng, P.pick('scheme'));
    const shelfH = openShelf ? rng.range(0.14, 0.22) : 0;
    const parts = [];
    const kc = k0.with({ group: 'carcass', color: pal.body });
    parts.push(...cabinetBody(k0, rng, P, { w, h: h - shelfH, d, y0: shelfH, cols: nd, drawerRows: 0, drawerH: 0, hasDoors: true, pal, doorStyle, pullStyle, open, contents: 'none', pullAt: 'bottom', shelfItems: doorStyle === 'glazed' || open ? 'tableware' : null }));
    if (openShelf) {
      parts.push(kc.slab({ w, d: d * 0.8, t: 0.018, top: 0.018, z: -d * 0.1, name: 'open shelf' }));
      parts.push(kc.panel({ w: d * 0.8, h: shelfH + 0.01, t: 0.018, center: [-w / 2 + 0.009, shelfH / 2, -d * 0.1], facing: '+x', name: 'shelf side' }));
      parts.push(kc.panel({ w: d * 0.8, h: shelfH + 0.01, t: 0.018, center: [w / 2 - 0.009, shelfH / 2, -d * 0.1], facing: '+x', name: 'shelf side' }));
      const region = { min: [-w / 2 + 0.03, 0.018, -d / 2 + 0.02], max: [w / 2 - 0.03, shelfH, d * 0.25] };
      parts.push(...fillRegion(k0, rng, region, { theme: rng.pick(['tableware', 'pantry']), count: rng.int(2, 5), prefix: 'open_shelf_item', maxH: shelfH - 0.01 }));
    }
    if (cornice) parts.push(kc.slab({ w: w + 0.05, d: d + 0.03, t: rng.range(0.025, 0.045), top: h + 0.02, z: 0.012, corner: 0.008, name: 'cornice' }));
    return thing('wall_cabinet', parts, { voxelSize: 0.008, blend: 0.008 });
  },
});

// ============================================================================ drawer_unit
export const drawer_unit = defineGenerator({
  id: 'drawer_unit', name: 'Drawer unit', category: 'kitchen',
  params: {
    width: num(0.4, 1.1),
    height: num(0.5, 1.3),
    depth: num(0.38, 0.6),
    drawers: int(2, 6),
    splitTop: yesno(),
    graduated: yesno(),
    pullStyle: choice(PULL_STYLES),
    base: choice(['plinth', 'legs', 'bun_feet']),
    open: num(0, 1, 0.05),
    contents: choice(['mixed', 'cutlery', 'utensils', 'junk', 'linen']),
    scheme: choice(CAB_SCHEMES),
  },
  build(P, rng, k0) {
    const w = P.num('width', 0.45, 1.0), h = P.num('height', 0.6, 1.2), d = P.num('depth', 0.4, 0.55);
    const base = P.pick('base');
    const footH = base === 'plinth' ? rng.range(0.05, 0.09) : base === 'legs' ? rng.range(0.1, 0.18) : rng.range(0.05, 0.08);
    const bodyH = h - footH;
    let n = P.int('drawers', 2, 6);
    n = Math.max(1, Math.min(n, Math.floor((bodyH - 0.04) / 0.1)));
    const split = P.yes('splitTop', w > 0.7 ? 0.5 : 0.1) && w > 0.5 && n > 1;
    const grad = P.yes('graduated', 0.5);
    const pullStyle = P.pick('pullStyle');
    const openAmt = P.num('open', 0.3, 1);
    const contents = P.pick('contents', { mixed: 3, cutlery: 1, utensils: 1, junk: 2, linen: 1 });
    const pal = cabinetPalette(rng, P.pick('scheme'));
    const ft = 0.02, cd = d - ft, zf = -d / 2 + cd;
    const side = 0.02, gapV = 0.014;
    const weights = Array.from({ length: n }, (_, i) => (grad ? 1 + 0.18 * (n - 1 - i) : 1));
    const total = weights.reduce((a, b) => a + b, 0);
    const avail = bodyH - 2 * side - (n - 1) * gapV;
    const openings = [], slots = [];
    let y = footH + bodyH - side;
    for (let i = 0; i < n; i++) {
      const dh = (avail * weights[i]) / total;
      const ya = y - dh;
      if (i === 0 && split) {
        openings.push({ x0: -w / 2 + side, x1: -0.009, y0: ya, y1: y }, { x0: 0.009, x1: w / 2 - side, y0: ya, y1: y });
        slots.push({ x0: -w / 2 + side, x1: -0.009, y0: ya, y1: y }, { x0: 0.009, x1: w / 2 - side, y0: ya, y1: y });
      } else {
        openings.push({ x0: -w / 2 + side, x1: w / 2 - side, y0: ya, y1: y });
        slots.push({ x0: -w / 2 + side, x1: w / 2 - side, y0: ya, y1: y });
      }
      y = ya - gapV;
    }
    const parts = [];
    const kc = k0.with({ group: 'carcass', color: pal.body });
    parts.push(...carcass(kc, { w, h: bodyH, d: cd, y0: footH, openings, name: 'carcass' }).map((p) => ({ ...p, transform: { ...p.transform, position: [p.transform.position[0], p.transform.position[1], p.transform.position[2] - ft / 2] } })));
    parts.push(kc.slab({ w: w + 0.02, d: d + 0.01, t: 0.022, top: h + 0.012, z: 0, corner: 0.01, name: 'top' }));
    if (base === 'plinth') parts.push(kc.block({ min: [-w / 2 + 0.01, 0, -d / 2 + 0.01], max: [w / 2 - 0.01, footH + 0.01, d / 2 - 0.04], facing: '+z', name: 'plinth' }));
    else if (base === 'legs') parts.push(...fourLegs(kc, rng, { w, d: d - 0.03, h: footH + 0.012, inset: 0.035, t: 0.035, style: rng.pick(['tapered', 'turned', 'square']), name: 'leg' }));
    else parts.push(...fourLegs(kc, rng, { w, d: d - 0.03, h: footH + 0.01, inset: 0.05, t: 0.07, style: 'bun', name: 'bun foot' }));
    slots.forEach((s, i) => {
      const kd = k0.with({ group: `drawer_${i + 1}` });
      const pullOut = rng.chance(0.75) ? rng.range(0.15, 0.7) * openAmt * (cd - 0.04) : 0;
      const dr = drawer(kd, rng, { ...s, zf, depth: cd - 0.035, pull: pullOut, color: pal.front || pal.body, pullStyle, pullColor: pal.pulls, frontStyle: rng.chance(0.3) ? 'panel' : 'plain' });
      parts.push(...dr.parts);
      const area = (dr.region.max[0] - dr.region.min[0]) * (dr.region.max[2] - dr.region.min[2]);
      const count = Math.max(3, Math.min(14, Math.round(area / rng.range(0.008, 0.016))));
      const theme = contents === 'mixed' ? rng.pick(['cutlery', 'utensils', 'junk', 'junk', 'linen', 'mixed']) : contents;
      parts.push(...fillRegion(k0, rng, dr.region, { theme, count, prefix: `drawer_${i + 1}_item`, maxH: dr.region.max[1] - dr.region.min[1] + 0.03 }));
    });
    return thing('drawer_unit', parts, { voxelSize: 0.0095, blend: 0.008 });
  },
});

// ============================================================================ oven
export const oven = defineGenerator({
  id: 'oven', name: 'Oven / range', category: 'kitchen',
  params: {
    style: choice(['enamel_range', 'wood_stove', 'compact']),
    width: num(0.45, 1.1),
    height: num(0.78, 0.95),
    depth: num(0.5, 0.7),
    burners: int(2, 6),
    open: num(0, 1, 0.05),
    legs: yesno(),
    backsplash: yesno(),
    color: choice(['enamelWhite', 'cream', 'mint', 'butter', 'duckEgg', 'redEnamel', 'castIron']),
  },
  build(P, rng, k0) {
    const style = P.pick('style', { enamel_range: 3, wood_stove: 2, compact: 1.5 });
    const w = P.num('width', ...({ enamel_range: [0.6, 1.0], wood_stove: [0.75, 1.1], compact: [0.45, 0.6] }[style]));
    const h = P.num('height', 0.82, 0.92);
    const d = P.num('depth', 0.55, 0.68);
    let nb = P.int('burners', 2, 6);
    nb = style === 'compact' ? Math.min(nb, 4) : Math.max(nb, 4);
    const openAmt = P.num('open', 0, 1) * (rng.chance(0.55) ? 0 : 1);
    const hasLegs = P.yes('legs', style === 'enamel_range' ? 0.5 : style === 'compact' ? 0.8 : 1);
    const splash = P.yes('backsplash', style === 'wood_stove' ? 0.7 : 0.75);
    // period appliance palettes: enamel bodies (cream / white / mint / pale blue) with black or
    // chrome trim; the cast-iron variant gets nickel trim, enamel door panels and a lighter hob
    const colorName = P.pick('color', { enamelWhite: 3, cream: 3, mint: 2, butter: 1.5, duckEgg: 2, redEnamel: 0.6, castIron: 1 });
    const bodyName = style === 'wood_stove' ? (rng.chance(0.6) ? 'castIron' : rng.pick(['cream', 'enamelWhite', 'greenPaint', 'duckEgg'])) : colorName;
    const body = pickColor(rng, bodyName);
    const castIronBody = bodyName === 'castIron';
    const trim = castIronBody || style === 'wood_stove' ? pickColor(rng, 'chrome') : pickColor(rng, rng.pick(['chrome', 'castIron', 'castIron']));
    const dark = castIronBody ? shade(pickColor(rng, 'castIron'), 0.1) : pickColor(rng, 'castIron');
    // doors / fronts: enamel panels on a black range read as a real 1930s stove
    const front = castIronBody ? (style === 'wood_stove' ? shade(body, 0.07) : pickColor(rng, rng.pick(['cream', 'enamelWhite', 'duckEgg']))) : body;
    const kb = k0.with({ group: 'body', color: body });
    const parts = [];
    const legH = hasLegs ? (style === 'wood_stove' ? rng.range(0.14, 0.22) : rng.range(0.08, 0.15)) : 0;
    const corner = style === 'enamel_range' ? rng.range(0.02, 0.06) : 0.008;
    parts.push(kb.block({ min: [-w / 2, legH, -d / 2], max: [w / 2, h, d / 2], facing: '+z', corner, front: style === 'enamel_range' ? 0.012 : 0.006, name: 'stove body', color2: shade(body, -0.06) }));
    if (hasLegs) {
      const ls = style === 'wood_stove' ? 'turned' : rng.pick(['tapered', 'square', 'bun']);
      parts.push(...fourLegs(kb, rng, { w, d, h: legH + 0.02, inset: 0.05, t: style === 'wood_stove' ? 0.06 : 0.04, style: ls, color: style === 'wood_stove' ? body : trim, name: 'leg' }));
    } else {
      parts.push(kb.cavity({ min: [-w / 2 + 0.03, -0.02, d / 2 - 0.05], max: [w / 2 - 0.03, 0.07, d / 2 + 0.03], facing: '+z', name: 'toe kick' }));
    }
    const zf = d / 2;
    // oven compartment
    const ovenW = style === 'wood_stove' ? w * 0.5 : w > 0.8 ? w * 0.58 : w - 0.12;
    const ox0 = style === 'wood_stove' || w > 0.8 ? w / 2 - 0.05 - ovenW : -ovenW / 2;
    const ox1 = ox0 + ovenW;
    const oy0 = legH + (hasLegs ? 0.05 : 0.11) + (style !== 'wood_stove' && rng.chance(0.4) && !hasLegs ? 0.12 : 0);
    const oy1 = Math.min(h - 0.14, oy0 + Math.max(0.28, Math.min(0.48, ovenW * 0.75)));
    parts.push(kb.cavity({ min: [ox0, oy0, -d / 2 + 0.05], max: [ox1, oy1, zf + 0.03], name: 'oven cavity' }));
    // racks
    const kr = k0.with({ group: 'racks', merge: false, color: trim, wobble: 0.004 });
    const nr = rng.int(1, 2);
    for (let r = 0; r < nr; r++) {
      const ry = oy0 + ((oy1 - oy0) * (r + 1)) / (nr + 1);
      const z0 = -d / 2 + 0.07, z1 = zf - 0.03;
      const nbars = Math.max(3, Math.round((ovenW - 0.04) / 0.05));
      for (let i = 0; i < nbars; i++) {
        const x = ox0 + 0.02 + ((ovenW - 0.04) * i) / (nbars - 1);
        parts.push(kr.rod({ from: [x, ry, z0], to: [x, ry, z1], t: 0.006, name: 'rack wire' }));
      }
      parts.push(kr.rod({ from: [ox0 + 0.01, ry + 0.004, z0], to: [ox1 - 0.01, ry + 0.004, z0], t: 0.007, name: 'rack wire' }));
      parts.push(kr.rod({ from: [ox0 + 0.01, ry + 0.004, z1], to: [ox1 - 0.01, ry + 0.004, z1], t: 0.007, name: 'rack wire' }));
    }
    // oven door (hinged at the bottom)
    const kdoor = k0.with({ group: 'oven_door', merge: false, color: front });
    const dparts = [];
    const dx0 = ox0 - 0.015, dx1 = ox1 + 0.015, dy0 = oy0 - 0.015, dy1 = oy1 + 0.015;
    dparts.push(kdoor.block({ min: [dx0, dy0, zf], max: [dx1, dy1, zf + 0.04], facing: '+z', corner: style === 'enamel_range' ? 0.02 : 0.008, front: 0.012, name: 'oven door', color2: shade(front, -0.06) }));
    if (style !== 'wood_stove' || rng.chance(0.3)) {
      const ww = (dx1 - dx0) * rng.range(0.45, 0.7), wh = (dy1 - dy0) * rng.range(0.3, 0.45);
      dparts.push(kdoor.pillowAxis({ axis: 'z', outline: OL.translate(OL.roundedRect(ww, wh, 0.02), (dx0 + dx1) / 2, dy0 + (dy1 - dy0) * 0.55), at: zf + 0.046, thickness: 0.008, name: 'oven window', color: '#2b2a28', color2: pickColor(rng, 'glass'), wobble: 0.004 }));
    } else {
      dparts.push(...kdoor.knob({ at: [(dx0 + dx1) / 2, dy0 + (dy1 - dy0) * 0.6, zf + 0.04], n: '+z', r: 0.035, depth: 0.012, style: 'disc', color: pickColor(rng, 'ivory'), name: 'thermometer' }));
    }
    dparts.push(...kdoor.handle({ a: [dx0 + 0.04, dy1 - 0.035, zf + 0.04], b: [dx1 - 0.04, dy1 - 0.035, zf + 0.04], n: '+z', standoff: 0.03, t: 0.014, style: 'bar', color: trim, name: 'oven handle' }));
    const doorAng = openAmt > 0 ? 20 + 70 * openAmt : 0;
    parts.push(...(doorAng ? rotateAbout(dparts, [0, dy0, zf + 0.02], [doorAng, 0, 0]) : dparts));
    // side compartment for wide ranges / wood stove firebox
    if (ox0 > -w / 2 + 0.2) {
      const sx0 = -w / 2 + 0.05, sx1 = ox0 - 0.04;
      if (style === 'wood_stove') {
        const fy0 = oy0 + (oy1 - oy0) * 0.35;
        parts.push(...door(k0.with({ group: 'firebox_door', merge: false }), rng, { x0: sx0, x1: sx1, y0: fy0, y1: oy1, zf, hinge: 'left', open: rng.chance(0.3) ? rng.range(20, 80) : 0, color: front, style: 'plain', pullStyle: 'tbar', pullColor: trim, thick: 0.03 }));
        parts.push(kb.cavity({ min: [sx0 + 0.02, fy0 + 0.02, -d / 2 + 0.08], max: [sx1 - 0.02, oy1 - 0.02, zf + 0.02], name: 'firebox' }));
        const dr = drawer(k0.with({ group: 'ash_drawer' }), rng, { x0: sx0, x1: sx1, y0: oy0, y1: fy0 - 0.02, zf, depth: d * 0.6, pull: rng.chance(0.3) ? 0.08 : 0, color: front, pullStyle: 'bar', pullColor: trim });
        parts.push(...dr.parts);
      } else {
        parts.push(...door(k0.with({ group: 'side_door', merge: false }), rng, { x0: sx0, x1: sx1, y0: oy0, y1: oy1, zf, hinge: 'left', open: openAmt > 0.5 ? rng.range(30, 90) : 0, color: front, style: 'plain', pullStyle: 'bar', pullColor: trim }));
      }
    }
    // storage drawer under the oven
    if (!hasLegs && oy0 - legH > 0.2) {
      const dr = drawer(k0.with({ group: 'drawer' }), rng, { x0: ox0, x1: ox1, y0: 0.08, y1: oy0 - 0.03, zf, depth: d * 0.7, pull: openAmt > 0.5 ? 0.1 : 0, color: front, pullStyle: 'bar', pullColor: trim });
      parts.push(...dr.parts);
    }
    // control knobs
    const kk = k0.with({ group: 'knobs', merge: false, color: style === 'wood_stove' || castIronBody ? trim : pickColor(rng, rng.pick(['castIron', 'bakelite', 'ivory', 'chrome'])) });
    // nickel / chrome strip along the top front edge
    if (castIronBody || rng.chance(0.4)) parts.push(k0.with({ group: 'trim strip', merge: false, color: trim, wobble: 0.004 }).block({ min: [-w / 2 - 0.004, h - 0.035, zf - 0.02], max: [w / 2 + 0.004, h - 0.008, zf + 0.012], facing: '+z', corner: 0.006, front: 0.006, name: 'trim strip' }));
    if (style !== 'wood_stove') {
      const ky = Math.min(h - 0.06, oy1 + 0.06);
      const nk = nb + 1;
      for (let i = 0; i < nk; i++) {
        const x = -w / 2 + 0.07 + ((w - 0.14) * (i + 0.5)) / nk;
        parts.push(...kk.knob({ at: [x, ky, zf], n: '+z', r: rng.range(0.016, 0.022), depth: 0.022, style: 'pointer', angle: rng.range(-60, 60), name: 'control knob' }));
      }
    }
    // hob
    const kh = k0.with({ group: 'hob', merge: false, color: dark, wobble: 0.006 });
    const cols = nb <= 2 ? nb : nb <= 4 ? 2 : 3, rows = Math.ceil(nb / cols);
    const hobW = w - 0.12, hobD = d - (splash ? 0.16 : 0.1);
    for (let i = 0; i < nb; i++) {
      const c = i % cols, r = Math.floor(i / cols);
      const x = -hobW / 2 + (hobW * (c + 0.5)) / cols;
      const z = d / 2 - 0.05 - (hobD * (r + 0.5)) / rows;
      const R = Math.min(hobW / cols, hobD / rows) * rng.range(0.32, 0.42);
      if (style === 'wood_stove') {
        parts.push(kh.disc({ r: R, h: 0.012, base: [x, h - 0.004, z], front: 0.004, name: 'stove lid' }));
        parts.push(kh.rod({ from: [x - R * 0.4, h + 0.011, z], to: [x + R * 0.4, h + 0.011, z], t: 0.008, name: 'lid lifter slot', color: shade(dark, -0.05) }));
      } else {
        parts.push(kh.disc({ r: R * 0.55, h: 0.012, base: [x, h - 0.004, z], front: 0.004, name: 'burner' }));
        parts.push(kh.rod({ from: [x - R, h + 0.014, z], to: [x + R, h + 0.014, z], t: 0.009, name: 'grate' }));
        parts.push(kh.rod({ from: [x, h + 0.014, z - R], to: [x, h + 0.014, z + R], t: 0.009, name: 'grate' }));
      }
    }
    if (splash) {
      const bh = style === 'wood_stove' ? rng.range(0.25, 0.4) : rng.range(0.08, 0.32);
      parts.push(kb.block({ min: [-w / 2, h - 0.01, -d / 2], max: [w / 2, h + bh, -d / 2 + 0.06], facing: '+z', corner: style === 'enamel_range' ? 0.03 : 0.008, name: 'backsplash' }));
      if (style === 'wood_stove') {
        // warming shelf on brackets
        parts.push(kb.block({ min: [-w / 2, h + bh, -d / 2], max: [w / 2, h + bh + 0.03, -d / 2 + 0.25], facing: '+y', name: 'warming shelf' }));
      } else if (bh > 0.18 && rng.chance(0.6)) {
        parts.push(...kk.knob({ at: [0, h + bh * 0.55, -d / 2 + 0.06], n: '+z', r: Math.min(0.06, bh * 0.3), depth: 0.015, style: 'disc', color: pickColor(rng, 'ivory'), name: 'clock' }));
      }
    }
    if (style === 'wood_stove') {
      const pr = rng.range(0.06, 0.08);
      const px = -w / 2 + rng.range(0.15, 0.3), pz = -d / 2 + 0.12;
      parts.push(k0.rod({ from: [px, h - 0.02, pz], to: [px, h + rng.range(0.55, 0.95), pz], t: pr * 2, caps: 'flat', group: 'stovepipe', merge: false, color: pickColor(rng, 'castIron'), name: 'stovepipe' }));
    }
    return thing('oven', parts, { voxelSize: 0.01, blend: 0.01 });
  },
});

// ============================================================================ fridge
export const fridge = defineGenerator({
  id: 'fridge', name: 'Fridge / icebox', category: 'kitchen',
  params: {
    style: choice(['rounded50s', 'squareish', 'icebox']),
    width: num(0.55, 0.9),
    height: num(1.0, 1.8),
    depth: num(0.5, 0.75),
    doors: int(1, 2),
    hinge: choice(['left', 'right']),
    open: num(0, 1, 0.05),
    color: choice(['enamelWhite', 'cream', 'mint', 'butter', 'duckEgg', 'redEnamel']),
    stocked: yesno(),
  },
  build(P, rng, k0) {
    const style = P.pick('style', { rounded50s: 3, squareish: 1.5, icebox: 1.5 });
    const w = P.num('width', style === 'icebox' ? 0.6 : 0.62, style === 'icebox' ? 0.85 : 0.8);
    const h = P.num('height', ...(style === 'icebox' ? [1.05, 1.4] : [1.35, 1.75]));
    const d = P.num('depth', ...(style === 'icebox' ? [0.45, 0.58] : [0.62, 0.74]));
    const nd = P.int('doors', 1, style === 'icebox' ? 2 : 2);
    const hingeSide = P.pick('hinge');
    const openAmt = P.num('open', 0, 1) * (rng.chance(0.5) ? 0 : 1);
    const colName = P.pick('color');
    const stocked = P.yes('stocked', 0.7);
    const body = style === 'icebox' ? pickColor(rng, rng.pick(['oak', 'oak', 'walnut', 'pine'])) : pickColor(rng, colName);
    const trim = style === 'icebox' ? pickColor(rng, 'brass') : pickColor(rng, 'chrome');
    const kb = k0.with({ group: 'body', color: body });
    const parts = [];
    const legH = style === 'icebox' ? rng.range(0.08, 0.14) : 0;
    const dt = style === 'icebox' ? 0.04 : 0.06;
    const cd = d - dt, zf = -d / 2 + cd;
    const rTop = style === 'rounded50s' ? rng.range(0.07, Math.min(0.16, w * 0.22)) : 0.015;
    const outlineFn = (ww, hh) => OL.roundedRect(ww, hh, [0.02, 0.02, rTop, rTop]);
    parts.push(kb.block({ min: [-w / 2, legH, -d / 2], max: [w / 2, h, zf], facing: '+z', outlineFn, front: style === 'rounded50s' ? 0.03 : 0.008, name: 'cabinet' }));
    if (style === 'icebox') parts.push(...fourLegs(kb, rng, { w, d: cd, h: legH + 0.015, inset: 0.04, t: 0.045, style: rng.pick(['turned', 'bun', 'tapered']), name: 'leg' }));
    else parts.push(kb.block({ min: [-w / 2 + 0.03, 0.005, zf - 0.03], max: [w / 2 - 0.03, 0.1, zf + 0.01], facing: '+z', corner: 0.01, name: 'kick grille', color: pickColor(rng, 'castIron'), color2: trim }));
    // door layout
    const y0 = style === 'icebox' ? legH + 0.03 : 0.11, y1 = h - (style === 'rounded50s' ? 0.03 : 0.03);
    const doorsSpec = [];
    if (style === 'icebox' && nd === 2) {
      const split = y0 + (y1 - y0) * rng.range(0.5, 0.6);
      doorsSpec.push({ x0: -w / 2 + 0.03, x1: w / 2 - 0.03, y0, y1: split - 0.01, name: 'lower' }, { x0: -w / 2 + 0.03, x1: w / 2 - 0.03, y0: split + 0.01, y1, name: 'ice' });
    } else if (nd === 2) {
      const split = y1 - (y1 - y0) * rng.range(0.22, 0.32);
      doorsSpec.push({ x0: -w / 2 + 0.008, x1: w / 2 - 0.008, y0, y1: split - 0.006, name: 'main' }, { x0: -w / 2 + 0.008, x1: w / 2 - 0.008, y0: split + 0.006, y1, name: 'freezer', top: true });
    } else {
      doorsSpec.push({ x0: -w / 2 + 0.008, x1: w / 2 - 0.008, y0, y1, name: 'main', top: true });
    }
    // interior
    const showInside = openAmt > 0 || rng.chance(0.4);
    const ix0 = -w / 2 + 0.05, ix1 = w / 2 - 0.05, iz0 = -d / 2 + 0.05;
    if (showInside) {
      for (const ds of doorsSpec) parts.push(kb.cavity({ min: [ix0, ds.y0 + 0.04, iz0], max: [ix1, ds.y1 - 0.04, zf + 0.03], name: 'interior' }));
      const ks = k0.with({ group: 'shelves', merge: false, color: style === 'icebox' ? pickColor(rng, 'galvanized') : pickColor(rng, rng.pick(['chrome', 'glass'])), wobble: 0.005 });
      for (const ds of doorsSpec) {
        if (ds.name === 'freezer') continue;
        const base = ds.y0 + 0.04, ih = ds.y1 - ds.y0 - 0.08;
        const ns = Math.max(1, Math.min(4, Math.floor(ih / 0.28)));
        const levels = [];
        for (let s = 0; s < ns; s++) levels.push(s === 0 ? base + 0.012 : base + (ih * s) / ns);
        levels.forEach((top, s) => {
          if (s > 0) parts.push(ks.slab({ w: ix1 - ix0 - 0.006, d: zf - iz0 - 0.02, t: 0.01, top, x: 0, z: (iz0 + zf) / 2 - 0.01, name: 'shelf' }));
          if (stocked) {
            const nextTop = s === ns - 1 ? base + ih : levels[s + 1] - 0.012;
            const region = { min: [ix0 + 0.015, top, iz0 + 0.015], max: [ix1 - 0.015, nextTop - 0.01, zf - 0.015] };
            parts.push(...fillRegion(k0, rng, region, { theme: 'pantry', count: rng.int(1, 4), prefix: `fridge_item_${ds.name}_${s}`, maxH: nextTop - top - 0.015 }));
          }
        });
      }
    }
    // doors
    doorsSpec.forEach((ds, i) => {
      const kd = k0.with({ group: `door_${ds.name}`, merge: false, color: body });
      const dp = [];
      const W = ds.x1 - ds.x0, H = ds.y1 - ds.y0;
      const dOutline = (ww, hh) => OL.roundedRect(ww, hh, [0.02, 0.02, ds.top ? Math.max(0.02, rTop - 0.01) : 0.02, ds.top ? Math.max(0.02, rTop - 0.01) : 0.02]);
      dp.push(kd.block({ min: [ds.x0, ds.y0, zf], max: [ds.x1, ds.y1, zf + dt], facing: '+z', outlineFn: dOutline, front: style === 'rounded50s' ? 0.035 : 0.01, name: 'fridge door' }));
      // inner liner that fills the opening when closed
      if (showInside) dp.push(kd.block({ min: [ix0 + 0.01, ds.y0 + 0.05, zf - 0.03], max: [ix1 - 0.01, ds.y1 - 0.05, zf + 0.002], facing: '-z', corner: 0.02, name: 'door liner', color: pickColor(rng, 'enamelWhite') }));
      const hx = hingeSide === 'left' ? ds.x1 - 0.045 : ds.x0 + 0.045;
      const zFront = zf + dt + (style === 'rounded50s' ? 0.005 : 0);
      if (style === 'icebox') {
        dp.push(...kd.knob({ at: [hx, ds.y0 + H * 0.5, zFront], n: '+z', r: 0.018, depth: 0.03, style: 'tbar', color: trim, name: 'latch' }));
        for (const hy of [ds.y0 + 0.08, ds.y1 - 0.08]) dp.push(kd.block({ min: [hingeSide === 'left' ? ds.x0 - 0.01 : ds.x1 - 0.05, hy - 0.025, zFront - 0.004], max: [hingeSide === 'left' ? ds.x0 + 0.05 : ds.x1 + 0.01, hy + 0.025, zFront + 0.006], facing: '+z', corner: 0.006, name: 'hinge strap', color: trim }));
      } else {
        const hy = ds.name === 'freezer' ? ds.y0 + H * 0.3 : ds.y1 - Math.min(0.35, H * 0.3);
        const len = Math.min(0.28, H * 0.4);
        dp.push(...kd.handle({ a: [hx, hy - len / 2, zFront], b: [hx, hy + len / 2, zFront], n: '+z', standoff: 0.035, t: 0.022, style: rng.pick(['bow', 'bar']), color: trim, name: 'fridge handle' }));
        if (i === 0 && rng.chance(0.6)) dp.push(kd.pillowAxis({ axis: 'z', outline: OL.translate(OL.roundedRect(W * 0.35, 0.035, 0.012), 0, ds.y1 - Math.min(0.14, H * 0.12)), at: zFront, thickness: 0.008, name: 'badge', color: trim }));
      }
      const ang = openAmt > 0 ? (i === 0 ? 30 + 90 * openAmt : rng.chance(0.4) ? 20 + 70 * openAmt : 0) : 0;
      const pivotX = hingeSide === 'left' ? ds.x0 : ds.x1;
      parts.push(...(ang ? rotateAbout(dp, [pivotX, 0, zf + dt], [0, hingeSide === 'left' ? -ang : ang, 0]) : dp));
    });
    return thing('fridge', parts, { voxelSize: 0.012, blend: 0.012 });
  },
});

// ============================================================================ sink_unit
export const sink_unit = defineGenerator({
  id: 'sink_unit', name: 'Sink unit', category: 'kitchen',
  params: {
    style: choice(['belfast', 'counter_basin', 'drainboard']),
    width: num(0.6, 1.6),
    height: num(0.82, 0.95),
    depth: num(0.5, 0.65),
    below: choice(['cabinet', 'curtain', 'legs']),
    tap: choice(['gooseneck', 'pillar', 'wall']),
    metal: choice(['chrome', 'brass']),
    scheme: choice(CAB_SCHEMES),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const w = P.num('width', ...(style === 'drainboard' ? [1.0, 1.5] : [0.65, 1.2]));
    const h = P.num('height', 0.85, 0.92);
    const d = P.num('depth', 0.52, 0.62);
    const below = P.pick('below', style === 'drainboard' ? { cabinet: 1, curtain: 1, legs: 3 } : { cabinet: 3, curtain: 2, legs: 1 });
    const tapStyle = P.pick('tap');
    const metal = pickColor(rng, P.pick('metal'));
    const pal = cabinetPalette(rng, P.pick('scheme'));
    const ceramic = pickColor(rng, rng.pick(['ceramic', 'enamelWhite', 'cream']));
    const parts = [];
    const ks = k0.with({ group: 'sink', color: ceramic });
    let basin = null; // {x0,x1,z0,z1,top}
    const counterT = 0.04;
    if (style === 'belfast') {
      const sw = Math.min(w - 0.1, rng.range(0.55, 0.76)), sh = rng.range(0.22, 0.27), sd = d - rng.range(0.03, 0.08);
      const sx = (w - sw) / 2 > 0.15 ? rng.range(-(w - sw) / 2 + 0.05, (w - sw) / 2 - 0.05) * 0.5 : 0;
      const top = h;
      parts.push(ks.block({ min: [sx - sw / 2, top - sh, -d / 2 + 0.02], max: [sx + sw / 2, top, -d / 2 + 0.02 + sd], facing: '+z', corner: 0.025, front: 0.015, name: 'belfast sink' }));
      parts.push(ks.cavity({ min: [sx - sw / 2 + 0.045, top - sh + 0.05, -d / 2 + 0.065], max: [sx + sw / 2 - 0.045, top + 0.05, -d / 2 + sd - 0.025], facing: '+y', front: 0.02, name: 'basin' }));
      basin = { x: sx, z: -d / 2 + 0.02 + sd / 2, top, bottom: top - sh + 0.05, back: -d / 2 + 0.02 };
      // wooden drainer / worktop beside
      const kw = k0.with({ group: 'worktop', color: pickColor(rng, rng.pick(['pine', 'oak'])) });
      const left = sx - sw / 2 - (-w / 2), right = w / 2 - (sx + sw / 2);
      if (left > 0.08) parts.push(kw.slab({ w: left, d, t: counterT, top: top, x: -w / 2 + left / 2, name: 'drainer' }));
      if (right > 0.08) parts.push(kw.slab({ w: right, d, t: counterT, top: top, x: w / 2 - right / 2, name: 'drainer' }));
      if (left > 0.25 || right > 0.25) {
        const gx = left > right ? -w / 2 + left / 2 : w / 2 - right / 2;
        const gw = Math.max(left, right) * 0.7;
        for (let i = 0; i < 5; i++) parts.push(kw.rod({ from: [gx - gw / 2, top + 0.002, -d / 2 + 0.1 + i * 0.06], to: [gx + gw / 2, top + 0.002, -d / 2 + 0.1 + i * 0.06], t: 0.008, name: 'drainer ridge', merge: true }));
      }
      const sinkBottom = top - sh;
      if (below === 'legs' || below === 'curtain') {
        const kl = k0.with({ group: 'stand', color: pickColor(rng, rng.pick(['brick', 'castIron', 'pine'])) });
        if (left < 0.08 && right < 0.08 && rng.chance(0.6)) {
          for (const s2 of [-1, 1]) parts.push(kl.block({ min: [sx + s2 * (sw / 2 - 0.06) - 0.06, 0, -d / 2 + 0.03], max: [sx + s2 * (sw / 2 - 0.06) + 0.06, sinkBottom + 0.01, -d / 2 + 0.02 + sd - 0.04], facing: '+z', corner: 0.006, name: 'pier', color2: pickColor(rng, 'plaster') }));
        } else {
          parts.push(...fourLegs(kl, rng, { w, d: d - 0.04, h: top - counterT + 0.01, inset: 0.03, t: 0.045, style: rng.pick(['square', 'turned']), name: 'sink leg' }));
          parts.push(kl.slab({ w: w - 0.06, d: d - 0.1, t: 0.02, top: rng.range(0.12, 0.2), name: 'pot shelf' }));
        }
      } else {
        const pal2 = pal;
        parts.push(...cabinetBody(k0, rng, null, { w, h: sinkBottom - 0.005, d, y0: 0, cols: w > 0.8 ? 2 : 1, drawerRows: 0, drawerH: 0, hasDoors: true, pal: pal2, doorStyle: rng.pick(['plain', 'panel', 'board']), pullStyle: rng.pick(PULL_STYLES), open: 0.2, contents: 'none', shelfItems: null }));
        const kc = k0.with({ group: 'carcass', color: pal2.body });
        if (left > 0.08) parts.push(kc.block({ min: [-w / 2, sinkBottom - 0.02, -d / 2], max: [sx - sw / 2, top - counterT + 0.005, d / 2 - 0.02], facing: '+z', name: 'carcass filler' }));
        if (right > 0.08) parts.push(kc.block({ min: [sx + sw / 2, sinkBottom - 0.02, -d / 2], max: [w / 2, top - counterT + 0.005, d / 2 - 0.02], facing: '+z', name: 'carcass filler' }));
      }
    } else if (style === 'counter_basin') {
      const sw = Math.min(w - 0.2, rng.range(0.4, 0.6)), sdep = rng.range(0.16, 0.22), sd = d * 0.62;
      const sx = w > 0.9 ? rng.pick([-1, 1]) * (w / 2 - sw / 2 - 0.1) * rng.range(0, 1) : 0;
      const top = h;
      const kc = k0.with({ group: 'counter', color: counterColor(rng) });
      parts.push(kc.slab({ w: w + 0.03, d: d + 0.02, t: counterT, top, z: 0.01, name: 'counter' }));
      parts.push(ks.block({ min: [sx - sw / 2 - 0.02, top - sdep - 0.03, -sd / 2 - 0.02], max: [sx + sw / 2 + 0.02, top - 0.005, sd / 2 + 0.02], facing: '+y', corner: 0.05, name: 'basin bowl', group: 'counter' }));
      parts.push(ks.cavity({ min: [sx - sw / 2, top - sdep, -sd / 2], max: [sx + sw / 2, top + 0.05, sd / 2], facing: '+y', corner: 0.06, front: 0.02, name: 'basin', group: 'counter' }));
      basin = { x: sx, z: 0, top, bottom: top - sdep, back: -sd / 2 - 0.02 };
      if (below === 'cabinet') parts.push(...cabinetBody(k0, rng, null, { w, h: top - counterT, d, y0: 0, cols: w > 0.8 ? 2 : 1, drawerRows: 0, drawerH: 0, hasDoors: true, pal, doorStyle: rng.pick(['plain', 'panel', 'board']), pullStyle: rng.pick(PULL_STYLES), open: 0.25, contents: 'none', shelfItems: rng.chance(0.4) ? 'pantry' : null }));
      else {
        const kl = k0.with({ group: 'carcass', color: pal.body });
        parts.push(...fourLegs(kl, rng, { w, d, h: h - counterT + 0.01, inset: 0.03, t: 0.045, style: below === 'legs' ? rng.pick(['turned', 'tapered']) : 'square', name: 'post' }));
        parts.push(kl.slab({ w: w - 0.04, d: d - 0.06, t: 0.02, top: rng.range(0.12, 0.2), name: 'bottom shelf' }));
      }
      parts.push(k0.with({ group: 'carcass' }).cavity({ min: [sx - sw / 2 - 0.03, top - sdep - 0.05, -sd / 2 - 0.03], max: [sx + sw / 2 + 0.03, top + 0.01, sd / 2 + 0.03], facing: '+y', name: 'basin clearance' }));
    } else {
      // enamel sink with integral drainboard on legs
      const top = h, th = rng.range(0.16, 0.22);
      const sw = rng.range(0.42, 0.55), side = rng.chance(0.5) ? -1 : 1;
      const sx = side * (w / 2 - sw / 2 - 0.06);
      parts.push(ks.block({ min: [-w / 2, top - th, -d / 2], max: [w / 2, top, d / 2], facing: '+z', corner: 0.03, front: 0.015, name: 'sink top' }));
      parts.push(ks.block({ min: [-w / 2, top - 0.01, -d / 2], max: [w / 2, top + rng.range(0.12, 0.25), -d / 2 + 0.05], facing: '+z', corner: 0.03, name: 'splashback' }));
      parts.push(ks.cavity({ min: [sx - sw / 2, top - th + 0.04, -d / 2 + 0.08], max: [sx + sw / 2, top + 0.05, d / 2 - 0.05], facing: '+y', corner: 0.04, front: 0.02, name: 'basin' }));
      const dbx0 = side > 0 ? -w / 2 + 0.05 : sx + sw / 2 + 0.04, dbx1 = side > 0 ? sx - sw / 2 - 0.04 : w / 2 - 0.05;
      parts.push(ks.cavity({ min: [dbx0, top - 0.012, -d / 2 + 0.08], max: [dbx1, top + 0.05, d / 2 - 0.05], facing: '+y', name: 'drainboard dish' }));
      for (let i = 0; i < 6; i++) {
        const x = dbx0 + ((dbx1 - dbx0) * (i + 0.5)) / 6;
        parts.push(ks.rod({ from: [x, top - 0.011, -d / 2 + 0.1], to: [x, top - 0.011, d / 2 - 0.07], t: 0.008, name: 'drainboard rib' }));
      }
      basin = { x: sx, z: 0, top, bottom: top - th + 0.04, back: -d / 2 + 0.05 };
      if (below === 'cabinet') {
        parts.push(...cabinetBody(k0, rng, null, { w: w - 0.04, h: top - th, d: d - 0.04, y0: 0, cols: 2, drawerRows: rng.int(0, 1), drawerH: 0.14, hasDoors: true, pal, doorStyle: 'plain', pullStyle: rng.pick(PULL_STYLES), open: 0.2, contents: 'utensils', shelfItems: null }));
      } else {
        parts.push(...fourLegs(ks.with({ group: 'legs', color: metal }), rng, { w, d, h: top - th + 0.02, inset: 0.05, t: 0.05, style: rng.pick(['tapered', 'turned', 'square']), name: 'sink leg' }));
      }
    }
    if (below === 'curtain') {
      const cw = w * 1.02, ch = (basin ? basin.bottom : h - 0.3) - 0.02;
      const kc = k0.with({ group: 'curtain', merge: false, color: pickColor(rng, 'fabric'), color2: pickColor(rng, 'linen') });
      const nPanels = rng.pick([1, 2]);
      for (let i = 0; i < nPanels; i++) {
        const pw = cw / nPanels;
        const x = -cw / 2 + pw * (i + 0.5);
        const ol = OL.translate(OL.wavyRect(pw * 0.98, ch, rng.int(5, 9), 0.015, 'bottom'), x, ch / 2 + 0.02);
        parts.push(kc.pillowAxis({ axis: 'z', outline: OL.mapOutline(ol, ([px, py]) => [px, py]), at: d / 2 + 0.03, thickness: 0.02, name: 'curtain', wobble: 0.02 }));
      }
      parts.push(kc.rod({ from: [-cw / 2, ch + 0.02, d / 2 + 0.03], to: [cw / 2, ch + 0.02, d / 2 + 0.03], t: 0.012, color: metal, name: 'curtain wire' }));
    }
    // taps
    if (basin) {
      const kt = k0.with({ group: 'tap', merge: false, color: metal, wobble: 0.006 });
      const bx = basin.x, bz = basin.back + 0.04, top = basin.top;
      const st = tapStyle === 'wall' && style !== 'drainboard' ? 'pillar' : tapStyle;
      if (st === 'gooseneck') {
        const H = rng.range(0.2, 0.3), reach = rng.range(0.12, 0.2);
        const path = [[0, 0], [0, H * 0.7], [reach * 0.2, H], [reach * 0.7, H * 0.95], [reach, H * 0.75]];
        parts.push(kt.pillow({ outline: OL.strokePath(path, 0.022, { smooth: 2 }), center: [bx, top, bz], u: [0, 0, 1], v: [0, 1, 0], name: 'gooseneck' }));
        for (const s of [-1, 1]) {
          parts.push(kt.rod({ from: [bx + s * 0.08, top, bz], to: [bx + s * 0.08, top + 0.06, bz], t: 0.02, name: 'valve' }));
          parts.push(...kt.knob({ at: [bx + s * 0.08, top + 0.06, bz], n: 'up', r: 0.022, depth: 0.02, style: 'tbar', angle: rng.range(0, 90), name: 'tap handle' }));
        }
      } else {
        for (const s of [-1, 1]) {
          const x = bx + s * rng.range(0.07, 0.12);
          const z0 = style === 'drainboard' || tapStyle === 'wall' ? basin.back + 0.05 : bz;
          const y0 = style === 'drainboard' || tapStyle === 'wall' ? top + 0.1 : top;
          if (style === 'drainboard' || tapStyle === 'wall') {
            parts.push(kt.pillow({ outline: OL.strokePath([[0, 0], [0.07, 0], [0.1, -0.04]], 0.022, { smooth: 1 }), center: [x, y0, z0], u: [0, 0, 1], v: [0, 1, 0], name: 'bib tap' }));
            parts.push(...kt.knob({ at: [x, y0 + 0.01, z0 + 0.04], n: 'up', r: 0.02, depth: 0.03, style: 'tbar', name: 'tap handle' }));
          } else {
            parts.push(kt.pillow({ outline: OL.strokePath([[0, 0], [0, 0.12], [0.06, 0.12], [0.08, 0.09]], 0.022, { smooth: 1 }), center: [x, y0, z0], u: [0, 0, 1], v: [0, 1, 0], name: 'pillar tap' }));
            parts.push(...kt.knob({ at: [x, y0 + 0.13, z0], n: 'up', r: 0.022, depth: 0.025, style: rng.pick(['tbar', 'mushroom']), name: 'tap handle' }));
          }
        }
      }
      // plug + chain
      parts.push(kt.disc({ r: 0.022, h: 0.006, base: [bx, basin.bottom - 0.002, basin.z + 0.03], color: pickColor(rng, 'castIron'), name: 'plug hole' }));
    }
    return thing('sink_unit', parts, { voxelSize: 0.01, blend: 0.01 });
  },
});

// ============================================================================ small kitchen things
/** Open-topped vessel (gore shell + floor): the profile is the OUTSIDE. */
function hollowLathe(k, prof, wall, floor, name, color, extra = {}) {
  return k.lathe({ profile: prof, name, color, ...extra, hollow: { wall, floor } });
}

export const kettle = defineGenerator({
  id: 'kettle', name: 'Kettle', category: 'kitchen',
  params: {
    style: choice(['stovetop', 'whistling', 'copper', 'cast_iron']),
    size: num(0.7, 1.3),
    color: choice(['enamelWhite', 'redEnamel', 'mint', 'butter', 'navyEnamel', 'copper', 'castIron', 'chrome']),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const s = P.num('size', 0.85, 1.15);
    const colName = P.pick('color');
    const col = style === 'copper' ? pickColor(rng, 'copper') : style === 'cast_iron' ? pickColor(rng, 'castIron') : pickColor(rng, colName);
    const k = k0.with({ group: 'kettle', color: col });
    const R = 0.1 * s, H = (style === 'whistling' ? 0.2 : 0.16) * s;
    const prof = style === 'whistling'
      ? [[R * 0.95, 0], [R, 0.01], [R * 0.9, H * 0.5], [R * 0.62, H * 0.88], [R * 0.4, H]]
      : style === 'cast_iron' ? [[R * 0.85, 0], [R, H * 0.2], [R * 1.02, H * 0.55], [R * 0.8, H * 0.85], [R * 0.45, H]]
        : [[R * 0.85, 0], [R * 0.98, H * 0.12], [R, H * 0.4], [R * 0.82, H * 0.78], [R * 0.48, H * 0.95], [R * 0.4, H]];
    const parts = k.lathe({ profile: prof, name: 'kettle body', color2: style === 'copper' ? pickColor(rng, 'brass') : null });
    // spout
    const sp0 = [R * 0.8, H * 0.3, 0], sp1 = [R * 1.65, H * (style === 'whistling' ? 0.95 : 0.85), 0];
    parts.push(k.rod({ from: sp0, to: sp1, t: 0.035 * s, t2: 0.016 * s, name: 'spout' }));
    if (style === 'whistling') parts.push(...k0.with({ group: 'whistle', color: pickColor(rng, 'castIron') }).knob({ at: sp1, n: [0.6, 0.8, 0], r: 0.012 * s, depth: 0.025 * s, style: 'mushroom', name: 'whistle' }));
    // handle
    const kh = k.with({ color: style === 'copper' || style === 'cast_iron' ? col : pickColor(rng, rng.pick(['castIron', 'bakelite', 'pine'])) });
    if (rng.chance(0.7) || style === 'copper') {
      const hh = H + rng.range(0.07, 0.12) * s, hr = R * rng.range(0.6, 0.8);
      const path = [];
      for (let i = 0; i <= 12; i++) { const a = Math.PI * (i / 12); path.push([-Math.cos(a) * hr, H * 0.8 + Math.sin(a) * (hh - H * 0.8)]); }
      const plane = rng.chance(0.5) ? [1, 0, 0] : [0, 0, 1];
      parts.push(kh.pillow({ outline: OL.strokePath(path, 0.022 * s, { smooth: 1 }), center: [0, 0, 0], u: plane, v: [0, 1, 0], thickness: 0.02 * s, name: 'kettle handle', blend: 0.004 }));
    } else {
      const path = [[-R * 0.7, H * 0.85], [-R * 1.35, H * 0.8], [-R * 1.4, H * 0.4], [-R * 0.9, H * 0.25]];
      parts.push(kh.pillowAxis({ axis: 'z', outline: OL.strokePath(path, 0.022 * s, { smooth: 2 }), at: 0, thickness: 0.022 * s, name: 'kettle handle', blend: 0.004 }));
    }
    // lid
    const kl = k0.with({ group: 'lid', color: col });
    const lr = prof[prof.length - 1][0];
    const lid = [kl.disc({ r: lr * 1.05, h: 0.014 * s, base: [0, H - 0.004, 0], front: 0.008 * s, name: 'lid' })];
    lid.push(...kl.knob({ at: [0, H + 0.008 * s, 0], n: 'up', r: 0.016 * s, depth: 0.02 * s, style: rng.pick(['ball', 'mushroom', 'dome']), color: pickColor(rng, rng.pick(['castIron', 'bakelite', 'pine', 'brass'])), name: 'lid knob' }));
    parts.push(...lid);
    return thing('kettle', parts, { voxelSize: 0.004, blend: 0.006 });
  },
});

export const pot = defineGenerator({
  id: 'pot', name: 'Cooking pot', category: 'kitchen',
  params: {
    style: choice(['stockpot', 'saucepan', 'cauldron', 'dutch_oven']),
    diameter: num(0.14, 0.4),
    lid: choice(['on', 'ajar', 'off', 'none']),
    color: choice(['castIron', 'enamelWhite', 'redEnamel', 'navyEnamel', 'mint', 'galvanized', 'copper']),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const D = P.num('diameter', ...({ stockpot: [0.22, 0.34], saucepan: [0.14, 0.22], cauldron: [0.25, 0.4], dutch_oven: [0.22, 0.3] }[style]));
    const lidMode = P.pick('lid', { on: 3, ajar: 2, off: 1, none: 1 });
    const colName = P.pick('color');
    const col = style === 'cauldron' ? pickColor(rng, 'castIron') : pickColor(rng, colName);
    const k = k0.with({ group: 'pot', color: col });
    const R = D / 2;
    const H = { stockpot: R * rng.range(1.4, 1.9), saucepan: R * rng.range(0.9, 1.3), cauldron: R * rng.range(1.1, 1.4), dutch_oven: R * rng.range(0.75, 0.95) }[style];
    const legH = style === 'cauldron' ? R * 0.35 : 0;
    const prof = style === 'cauldron'
      ? [[R * 0.4, 0], [R * 0.85, H * 0.2], [R, H * 0.55], [R * 0.88, H * 0.92], [R * 0.92, H]]
      : [[R * 0.94, 0], [R, H * 0.08], [R, H]];
    const parts = hollowLathe(k.with({}), prof.map(([r, y]) => [r, y]), Math.max(0.009, R * 0.07), Math.max(0.01, H * 0.06), 'pot body', col, { base: [0, legH, 0] });
    // rolled rim
    { const rr = prof[prof.length - 1][0]; parts.push(...k.lathe({ profile: [[rr - 0.002, H - 0.012], [rr - 0.002, H + 0.002]], base: [0, legH, 0], mode: 'shell', wall: 0.014, gores: 14, name: 'rim' })); }
    if (style === 'cauldron') {
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2;
        parts.push(k.rod({ from: [Math.cos(a) * R * 0.55, 0, Math.sin(a) * R * 0.55], to: [Math.cos(a) * R * 0.45, legH + H * 0.2, Math.sin(a) * R * 0.45], t: 0.03, t2: 0.04, name: 'cauldron leg' }));
      }
      const path = []; for (let i = 0; i <= 14; i++) { const a = Math.PI * (i / 14); path.push([-Math.cos(a) * R * 1.02, Math.sin(a) * R * 0.9]); }
      parts.push(k0.with({ group: 'bail', merge: false, color: pickColor(rng, 'castIron') }).pillow({ outline: OL.strokePath(path, 0.008), center: [0, legH + H, 0], u: [1, 0, 0], v: tiltX(rng.range(-70, 70)), name: 'bail handle' }));
    } else if (style === 'saucepan') {
      parts.push(k.rod({ from: [R * 0.85, legH + H * 0.75, 0], to: [R + D * 1.1, legH + H * 0.95, 0], t: 0.026, t2: 0.02, name: 'pan handle', color: rng.chance(0.5) ? col : pickColor(rng, rng.pick(['bakelite', 'pine', 'castIron'])) }));
    } else {
      for (const sx of [-1, 1]) {
        const ear = OL.horseshoe(R * 0.14, 0.012, 120, sx > 0 ? 180 : 0);
        parts.push(k.pillow({ outline: OL.translate(ear, sx * (R + R * 0.06), legH + H * 0.82), center: [0, 0, 0], n: '+z', name: 'side handle', blend: 0.004 }));
      }
    }
    if (lidMode !== 'none') {
      const kl = k0.with({ group: 'lid', color: col });
      const lr = prof[prof.length - 1][0] + 0.006;
      let lid = [...kl.lathe({ profile: [[lr, 0], [lr * 0.9, 0.012], [lr * 0.5, R * 0.18], [0.0, R * 0.2]].map(([r, y]) => [r, y]), name: 'lid' })];
      lid.push(...kl.knob({ at: [0, R * 0.19, 0], n: 'up', r: Math.max(0.014, R * 0.12), depth: 0.025, style: rng.pick(['ball', 'mushroom', 'tbar']), color: pickColor(rng, rng.pick(['castIron', 'bakelite', 'brass', 'pine'])), name: 'lid knob' }));
      const top = legH + H;
      if (lidMode === 'on') lid = translateParts(lid, [0, top, 0]);
      else if (lidMode === 'ajar') lid = translateParts(rotateAbout(lid, [-lr, 0, 0], [0, 0, rng.range(8, 18)]), [rng.range(0.01, 0.04), top, 0]);
      else lid = translateParts(settle(lid), [R + lr + 0.04, 0, rng.range(-0.05, 0.05)]);
      parts.push(...lid);
    }
    return thing('pot', parts, { voxelSize: 0.004, blend: 0.006 });
  },
});

/** Unit vector: world up tilted about X by deg. */
function tiltX(deg) { const a = (deg * Math.PI) / 180; return [0, Math.cos(a), Math.sin(a)]; }

export const pan = defineGenerator({
  id: 'pan', name: 'Frying pan', category: 'kitchen',
  params: {
    style: choice(['skillet', 'frying', 'griddle']),
    diameter: num(0.16, 0.36),
    color: choice(['castIron', 'chrome', 'copper', 'redEnamel', 'galvanized']),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const D = P.num('diameter', 0.2, 0.3);
    const colName = P.pick('color');
    const col = style === 'skillet' ? pickColor(rng, 'castIron') : pickColor(rng, colName);
    const k = k0.with({ group: 'pan', color: col });
    const R = D / 2;
    const H = style === 'griddle' ? 0.018 : R * rng.range(0.25, 0.38);
    const prof = style === 'griddle' ? [[R, 0], [R, H]] : [[R * 0.82, 0], [R * 0.85, H * 0.2], [R, H]];
    const parts = hollowLathe(k, prof, 0.008, Math.max(0.008, Math.min(0.01, H * 0.4)), 'pan body', col);
    const hl = D * rng.range(0.7, 1.05);
    const tilt = style === 'griddle' ? 0.01 : rng.range(0.02, 0.06);
    const hcol = style === 'frying' && rng.chance(0.6) ? pickColor(rng, rng.pick(['bakelite', 'pine', 'walnut'])) : col;
    parts.push(k.rod({ from: [R * 0.9, H * 0.8, 0], to: [R + hl, H * 0.8 + tilt + hl * 0.08, 0], t: 0.03, t2: 0.024, name: 'pan handle', color: hcol }));
    if (style === 'skillet' && rng.chance(0.6)) parts.push(k.pillow({ outline: OL.horseshoe(0.025, 0.012, 160, 0), center: [-R - 0.012, H * 0.8, 0], n: '+y', thickness: 0.012, name: 'helper handle' }));
    return thing('pan', parts, { voxelSize: 0.0035, blend: 0.005 });
  },
});

export const mug = defineGenerator({
  id: 'mug', name: 'Mug', category: 'kitchen',
  params: { style: choice(['straight', 'tapered', 'belly', 'enamel']), height: num(0.07, 0.12, 0.001) },
  build(P, rng, k0) {
    const style = P.pick('style');
    const h = P.num('height', 0.08, 0.105);
    const parts = IT.mug(k0.with({ group: 'mug' }), rng, { style, h });
    return thing('mug', parts, { voxelSize: 0.0025, blend: 0.004 });
  },
});

export const plate_stack = defineGenerator({
  id: 'plate_stack', name: 'Plate stack', category: 'kitchen',
  params: { count: int(2, 14), diameter: num(0.16, 0.28), mess: num(0, 1, 0.05), bowls: yesno() },
  build(P, rng, k0) {
    const n = P.int('count', 3, 10);
    const D = P.num('diameter', 0.2, 0.27);
    const mess = P.num('mess', 0, 0.8);
    const bowls = P.yes('bowls', 0.3);
    const col = pickColor(rng, rng.pick(['ceramic', 'enamelWhite', 'duckEgg', 'butter', 'cream']));
    const parts = [];
    let y = 0;
    for (let i = 0; i < n; i++) {
      const c = rng.chance(0.15) ? pickColor(rng, rng.pick(['ceramic', 'duckEgg', 'butter'])) : varyColor(col, rng, 0.02);
      const pl = IT.plate(k0.with({ group: `plate_${i + 1}` }), rng, { r: D / 2 * rng.range(0.97, 1.03), h: 0.016, color: c });
      parts.push(...placeParts(pl, { position: [rng.range(-1, 1) * mess * 0.02, y, rng.range(-1, 1) * mess * 0.02], rotation: [rng.range(-1, 1) * mess * 3, rng.range(0, 360), rng.range(-1, 1) * mess * 3] }));
      y += 0.0125;
    }
    if (bowls) {
      const nbw = rng.int(1, 3);
      for (let i = 0; i < nbw; i++) {
        const b = IT.bowl(k0.with({ group: `bowl_${i + 1}` }), rng, { r: D * 0.3, h: D * 0.15, color: col });
        parts.push(...translateParts(b, [rng.range(-1, 1) * mess * 0.02, y, 0]));
        y += D * 0.06;
      }
    }
    return thing('plate_stack', parts, { voxelSize: 0.003, blend: 0.003 });
  },
});

export const bottle = defineGenerator({
  id: 'bottle', name: 'Bottle', category: 'kitchen',
  params: { kind: choice(['wine', 'milk', 'medicine', 'soda', 'jug', 'flask', 'oil']), scale: num(0.7, 1.4) },
  build(P, rng, k0) {
    const kind = P.pick('kind');
    const s = P.num('scale', 0.9, 1.1);
    const parts = IT.bottle(k0.with({ group: 'bottle' }), rng, { kind, scale: s });
    return thing('bottle', parts, { voxelSize: 0.003, blend: 0.004 });
  },
});

export const jar = defineGenerator({
  id: 'jar', name: 'Jar', category: 'kitchen',
  params: { style: choice(['mason', 'apothecary', 'crock', 'cookie']), height: num(0.08, 0.35) },
  build(P, rng, k0) {
    const style = P.pick('style');
    const h = P.num('height', ...({ mason: [0.1, 0.18], apothecary: [0.15, 0.3], crock: [0.15, 0.32], cookie: [0.18, 0.28] }[style]));
    const glass = pickColor(rng, 'glass');
    const contents = pickColor(rng, rng.pick(['food', 'food', 'straw', 'glassGreen']));
    const k = k0.with({ group: 'jar' });
    const kl = k0.with({ group: 'lid' });
    let parts = [];
    let r;
    if (style === 'mason') {
      r = h * rng.range(0.3, 0.42);
      parts.push(...k.lathe({ profile: [[r * 0.95, 0], [r, 0.01], [r, h * 0.8], [r * 0.75, h * 0.9], [r * 0.75, h]], color: contents, color2: glass, name: 'mason jar' }));
      parts.push(kl.disc({ r: r * 0.8, h: 0.016, base: [0, h - 0.008, 0], front: 0.004, name: 'screw band', color: pickColor(rng, rng.pick(['galvanized', 'brass', 'chrome'])) }));
    } else if (style === 'apothecary') {
      r = h * rng.range(0.22, 0.32);
      parts.push(...k.lathe({ profile: [[r * 0.9, 0], [r, 0.01], [r, h * 0.78], [r * 0.6, h * 0.86], [r * 0.6, h * 0.9]], mode: 'auto', copies: 3, color: contents, color2: glass, name: 'apothecary jar' }));
      parts.push(...kl.lathe({ profile: [[r * 0.66, 0], [r * 0.66, 0.012], [r * 0.2, h * 0.07], [r * 0.25, h * 0.11], [0, h * 0.13]], base: [0, h * 0.89, 0], color: glass, name: 'glass stopper' }));
    } else if (style === 'crock') {
      r = h * rng.range(0.32, 0.45);
      const col = pickColor(rng, rng.pick(['ceramic', 'cream', 'terracotta']));
      parts.push(...hollowLathe(k, [[r * 0.9, 0], [r, h * 0.2], [r * 1.02, h * 0.6], [r * 0.85, h]], 0.012, 0.015, 'crock', col, { color2: pickColor(rng, rng.pick(['navyEnamel', 'oak'])) }));
      if (rng.chance(0.5)) parts.push(kl.disc({ r: r * 0.88, h: 0.015, base: [0, h - 0.004, 0], front: 0.006, name: 'crock lid', color: col }));
      for (const sx of [-1, 1]) parts.push(k.pillow({ outline: OL.translate(OL.horseshoe(0.018, 0.009, 130, sx > 0 ? 180 : 0), sx * r * 1.02, h * 0.78), center: [0, 0, 0], n: '+z', color: col, name: 'ear' }));
    } else {
      r = h * rng.range(0.35, 0.45);
      const col = pickColor(rng, rng.pick(['ceramic', 'butter', 'mint', 'duckEgg', 'terracotta']));
      parts.push(...k.lathe({ profile: [[r * 0.75, 0], [r, h * 0.3], [r * 0.95, h * 0.75], [r * 0.7, h * 0.85]], color: col, name: 'cookie jar' }));
      parts.push(...kl.lathe({ profile: [[r * 0.75, 0], [r * 0.6, h * 0.08], [r * 0.25, h * 0.12]], base: [0, h * 0.84, 0], color: col, name: 'jar lid' }));
      parts.push(...kl.knob({ at: [0, h * 0.95, 0], n: 'up', r: r * 0.22, depth: r * 0.3, style: 'ball', color: col, name: 'lid knob' }));
    }
    if (rng.chance(0.4) && style !== 'crock') parts.push(k.pillowAxis({ axis: 'z', outline: OL.translate(OL.roundedRect(r * 1.1, h * 0.25, 0.006), 0, h * 0.42), at: r * 0.9, thickness: 0.003, color: pickColor(rng, 'paper'), name: 'label' }));
    return thing('jar', parts, { voxelSize: 0.003, blend: 0.004 });
  },
});
