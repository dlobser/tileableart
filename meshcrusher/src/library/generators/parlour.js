// Parlour set: deep-buttoned armchair, camelback sofa and carved cabriole-leg coffee table in the
// old-fashioned show-wood upholstery style (original proportions, no specific product).
//
// How the period forms come out of an outline + inflate + iso pipeline:
//  - cabriole legs: one hand-built S outline (fat knee, slim ankle, pad / scroll foot) inflated as
//    a pillow in a vertical plane on the 45 deg diagonal pointing out of its corner, so the knee
//    bulges outward at the corner and the foot turns out;
//  - camelback: the back's OUTLINE top edge is the serpentine hump (flat back + extrude), with a
//    wood rail stroked along the same curve;
//  - rolled arms: a fat rod along the arm on top of an arm slab, capped at the front by a scroll
//    (comma) face plus a spiral volute stroke;
//  - tufting: soft subtract dimples (large own blend, see build.js carveBlend) in a diamond grid
//    plus buttons in a separate raw group;
//  - carving = outline shapes (serpentine aprons, volutes, bosses, finials), not fine relief.
import * as OL from '../outlines.js';
import { thing, pickColor, shade, mixColor, varyColor, rotateAbout, vnorm } from '../build.js';
import { defineGenerator, num, int, choice, yesno } from '../params.js';

const FABRICS = { dusty_rose: 'dustyRose', old_gold: 'oldGold', sage: 'sage', burgundy: 'burgundy', tobacco: 'tobacco' };
const PWOODS = ['walnut', 'mahogany', 'rosewood'];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

/** Shared palette params (fabric + wood) so a set can be pinned to one look. */
const paletteParams = () => ({ fabric: choice(Object.keys(FABRICS)), wood: choice(PWOODS) });

function parlourColours(P, rng) {
  const fab = P.pick('fabric');
  const wd = P.pick('wood', { walnut: 2, mahogany: 2, rosewood: 1 });
  const fabric = pickColor(rng, FABRICS[fab], 0.025);
  const fabric2 = varyColor(shade(fabric, rng.range(-0.08, -0.04)), rng, 0.03);
  const wood = pickColor(rng, wd, 0.03);
  const wood2 = shade(wood, -0.05);
  return { fabric, fabric2, wood, wood2, button: shade(fabric, -0.14), fab, wd };
}

/**
 * Worn edges: convex edges get a drier, lighter brush. Paint rules apply to the whole Thing, so
 * the tint is a soft neutral on upholstered pieces (worn fabric) and the wood's own highlight on
 * all-wood pieces.
 */
function parlourPaint(tint, amount) {
  return [{ id: 'worn', name: 'worn edges', enabled: true, driver: 'curvature', min: 0.6, max: 0.98,
    paint: { dryBrush: 0.8, strokeContrast: 0.8, valueJitter: 0.07 }, tint, tintAmount: amount }];
}

// ============================================================================ shapes

/**
 * Cabriole leg outline in a local (s, y) plane: s > 0 points OUT of the corner, y from 0 (floor)
 * to h. Fat knee bulging outward high up, slim ankle set back, foot turned out.
 * o: { h, top, knee, ankle, foot, kneeOut, footStyle: 'pad' | 'scroll', sym }
 * sym: the leg seen side-on to its knee (no S): a symmetric baluster with the same widths.
 */
export function cabrioleOutline(o) {
  const { h, foot } = o;
  const st = cabrioleStations(o);
  const outer = [], inner = [];
  for (const [f, c, hw] of st) { outer.push([c + hw, f * h]); inner.push([c - hw, f * h]); }
  const ca = st[st.length - 1][1];
  let footOut, footIn;
  if (o.sym) {
    footOut = [[ca + foot * 0.5, h * 0.06], [ca + foot * 0.47, 0]];
    footIn = [[ca - foot * 0.47, 0], [ca - foot * 0.5, h * 0.06]];
  } else if (o.footStyle === 'scroll') {
    // toe curls up and out, sits on a small flat pad
    footOut = [[ca + foot * 0.72, h * 0.1], [ca + foot * 0.9, h * 0.055], [ca + foot * 0.55, 0]];
    footIn = [[ca - foot * 0.36, 0], [ca - foot * 0.34, h * 0.05]];
  } else {
    footOut = [[ca + foot * 0.58, h * 0.065], [ca + foot * 0.52, 0]];
    footIn = [[ca - foot * 0.42, 0], [ca - foot * 0.4, h * 0.055]];
  }
  const pts = [...outer, ...footOut, ...footIn, ...inner.reverse()];
  const n = pts.length;
  const iFootB0 = outer.length + footOut.length - 1;
  return OL.polygon(pts, true, [0, iFootB0, iFootB0 + 1, n - 1]);
}

/** [fraction of h, centre offset s, half width] stations from top to ankle. */
function cabrioleStations({ top, knee, ankle, kneeOut, sym }) {
  const kb = sym ? 0 : kneeOut;
  return [
    [1.0, 0, top / 2],
    [0.8, kb * 0.65, knee / 2],
    [0.56, kb * 0.18, (knee * 0.42 + ankle * 0.58) / 2],
    [0.3, -kb * 0.3, ankle * 0.56],
    [0.16, -kb * 0.34, ankle / 2],
  ];
}

/** Centre offset s of the leg's centre line at height fraction f (for stretchers). */
export function cabrioleCentre(o, f) {
  const st = cabrioleStations(o);
  if (f >= 1) return 0;
  for (let i = 1; i < st.length; i++) {
    if (f >= st[i][0]) { const t = (f - st[i][0]) / (st[i - 1][0] - st[i][0]); return lerp(st[i][1], st[i - 1][1], t); }
  }
  return st[st.length - 1][1];
}

/**
 * One cabriole leg standing at (x, z); dir [dx, dz] = where the knee points (signs only).
 * Built as two crossed S silhouettes (front and side plane, the same wobbled outline) so the
 * leg reads as S-curved from the front AND the side and its knee juts out at the corner; a
 * knee pointing straight ahead gets a symmetric baluster as its front silhouette. A small pad
 * disc gives the foot a flat bottom. Returns Part[] (put them in a merged group).
 */
function cabrioleLeg(k, { x, z, dir, name = 'cabriole leg', ...o }) {
  const ankle = Math.max(o.ankle, o.minAnkle ?? 0);
  const wob = (k.defaults.wobble ?? 0.012) * 0.5;
  const S = OL.wobble(cabrioleOutline({ ...o, ankle }), wob, k.rng, { asym: 0.3 });
  const sx = Math.sign(dir[0]), sz = Math.sign(dir[1]);
  const parts = [];
  const plane = (u, ol, nm) => k.pillow({ outline: ol, center: [x, 0, z], u, v: [0, 1, 0], thickness: null, name: nm, wobble: 0 });
  if (sx && sz) {
    parts.push(plane([sx, 0, 0], S, name), plane([0, 0, sz], S, name + ' side'));
  } else {
    const B = OL.wobble(cabrioleOutline({ ...o, ankle, sym: true }), wob, k.rng, { asym: 0.3 });
    if (sz) parts.push(plane([0, 0, sz], S, name), plane([1, 0, 0], B, name + ' front'));
    else parts.push(plane([sx || 1, 0, 0], S, name), plane([0, 0, 1], B, name + ' side'));
  }
  // flat pad under the foot (Teddy edges are knife-thin at the outline)
  const sf = cabrioleCentre({ ...o, ankle }, 0) + o.foot * 0.06;
  parts.push(k.disc({ r: o.foot * 0.4, h: Math.min(0.014, o.h * 0.07), base: [x + sx * sf, 0, z + sz * sf], front: 0.004, name: name + ' pad', wobble: 0 }));
  return parts;
}

/** Plain splayed back leg (tapering to the floor). */
function plainLeg(k, { top, foot, t = 0.04, t2 = 0.03, name = 'back leg' }) {
  return k.rod({ from: top, to: foot, t, t2, name });
}

/**
 * Scroll (comma) face of a rolled arm, in world (x, y): a disc of radius R at (cx, cy) capping the
 * roll, over a strip x0..x1 (x0 inner, x1 outer side of the arm panel) running down to yb.
 * sx: +1 right arm (outward = +x), -1 left.
 */
function commaOutline({ cx, cy, R, x0, x1, yb, sx }) {
  const sIn = sx * (x0 - cx), sOut = sx * (x1 - cx), yl = yb - cy;
  const p = [[sIn, yl], [sOut, yl]];
  const sharp = [0, 1];
  if (sOut < R * 0.85) p.push([sOut, -R * 1.25], [R * 0.72, -R * 0.72]);
  else p.push([sOut, -R * 0.4]);
  p.push([R, 0], [R * 0.5, R * 0.87], [-R * 0.5, R * 0.87], [-R, 0]);
  if (sIn < -R * 0.92) p.push([-R * 0.95, -R * 0.5], [sIn, -R * 1.25]);
  else p.push([Math.min(sIn, -R * 0.8), -R * 0.8]);
  return OL.polygon(p.map(([s, y]) => [cx + sx * s, cy + y]), true, sharp);
}

/**
 * Spiral volute path (world x, y): runs up the arm strip from yb, then curls over the top of the
 * roll toward the outside and spirals in. Open polyline for strokePath.
 */
function volutePath({ cx, cy, R, xs, yb, sx, turns = 1.1 }) {
  const path = [[xs, yb], [xs, cy - R * 0.95]];
  const n = 11;
  const a0 = (200 * Math.PI) / 180;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const a = a0 - t * turns * Math.PI * 2;
    const r = R * lerp(0.8, 0.26, t);
    path.push([cx + sx * Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return path;
}

/**
 * Wood apron (seat rail / table apron) outline in the plane's (a, y): straight top at yTop, a
 * shaped lower edge: shallow cusps toward the ends, a central carved drop of depth `drop`.
 */
function apronOutline(a0, a1, yTop, yBot, drop, { cusps = true } = {}) {
  const L = a1 - a0, c = (a0 + a1) / 2;
  const pts = [[a0, yTop], [a0, yBot]];
  if (cusps) pts.push([a0 + L * 0.12, yBot + (yTop - yBot) * 0.35], [a0 + L * 0.24, yBot + (yTop - yBot) * 0.1]);
  pts.push([c - L * 0.1, yBot - drop * 0.15], [c, yBot - drop], [c + L * 0.1, yBot - drop * 0.15]);
  if (cusps) pts.push([a1 - L * 0.24, yBot + (yTop - yBot) * 0.1], [a1 - L * 0.12, yBot + (yTop - yBot) * 0.35]);
  pts.push([a1, yBot], [a1, yTop]);
  return OL.polygon(pts, true, [0, 1, pts.length - 2, pts.length - 1]);
}

/** Catmull-Rom through knots [[x, y], ...] (x increasing), evaluated at x. */
function splineY(knots, x) {
  if (x <= knots[0][0]) return knots[0][1];
  for (let i = 0; i < knots.length - 1; i++) {
    const [x1, y1] = knots[i], [x2, y2] = knots[i + 1];
    if (x <= x2) {
      const y0 = i > 0 ? knots[i - 1][1] : y1 - (y2 - y1), y3 = i + 2 < knots.length ? knots[i + 2][1] : y2 + (y2 - y1);
      const t = (x - x1) / (x2 - x1 || 1);
      return 0.5 * (2 * y1 + (-y0 + y2) * t + (2 * y0 - 5 * y1 + 4 * y2 - y3) * t * t + (-y0 + 3 * y1 - 3 * y2 + y3) * t * t * t);
    }
  }
  return knots[knots.length - 1][1];
}

/** Seat cushion outline for puff() (local x = world x, local y = -world z) with a bulging front. */
function cushionOutline(cw, cd, bulge, sq) {
  const base = OL.superellipse(cw / 2, cd / 2, sq, 16);
  return OL.mapOutline(base, ([x, y]) => [x, y < 0 ? y - bulge * Math.max(0, 1 - (x / (cw / 2)) ** 2) * (-y / (cd / 2)) : y]);
}

/** Box seat cushion (vertical walls, domed top, bulging front) + piped front edges. Returns parts. */
function seatCushion(k, rng, { x, cw, cd, zc, yTop, th, bulge, color, color2, group, piping, pipeColor }) {
  const parts = [];
  const sq = rng.range(5, 8);
  // outline in world (x, z): superellipse with the front (+z) edge bowed out
  const ol = OL.mapOutline(OL.superellipse(cw / 2, cd / 2, sq, 16), ([px, pz]) => [x + px, zc + (pz > 0 ? pz + bulge * Math.max(0, 1 - (px / (cw / 2)) ** 2) * (pz / (cd / 2)) : pz)]);
  const dome = th * 0.42;
  parts.push(k.extrude({ axis: 'y', outline: ol, from: yTop - th, to: yTop, front: dome, group, color, color2, name: 'seat cushion' }));
  if (piping) {
    const kp = k.with({ group: 'piping', merge: false, color: pipeColor, wobble: 0.004 });
    const hw = cw / 2 - 0.035;
    for (const [yy, inset] of [[yTop - dome * 0.85, 0.006], [yTop - th + 0.012, 0.0]]) {
      const path = [];
      for (let i = 0; i <= 6; i++) {
        const xx = -hw + (2 * hw * i) / 6;
        // follow the superellipse front edge and the bulge
        const ez = (cd / 2) * Math.pow(Math.max(0, 1 - Math.abs(xx / (cw / 2)) ** sq), 1 / sq);
        path.push([x + xx, zc + ez + bulge * Math.max(0, 1 - (xx / (cw / 2)) ** 2) - inset]);
      }
      parts.push(kp.pillowAxis({ axis: 'y', outline: OL.strokePath(path, 0.016), at: yy, thickness: 0.016, name: 'piping' }));
    }
  }
  return parts;
}

/** Rolled arm: slab + fat roll on top + front scroll face. Returns { parts, cx, cy, R }. */
function rolledArm(kb, { sx, xIn, xOut, xRoll, R, armH, yBot, zBack, zFront, name = 'arm' }) {
  const parts = [];
  const cy = armH - R;
  const ol = OL.roundedRect(zFront - zBack, cy + R * 0.3 - yBot, [0.02, 0.03, 0.04, 0.03]);
  parts.push(kb.extrude({ axis: 'x', outline: OL.translate(ol, (zFront + zBack) / 2, (cy + R * 0.3 + yBot) / 2), from: sx * xIn, to: sx * xOut, front: 0.03, name: name + ' panel' }));
  // the roll swells and swings outward toward the front, where the scroll face caps it
  parts.push(kb.rod({ from: [sx * (xRoll - R * 0.22), cy - R * 0.1, zBack + R * 0.4], to: [sx * xRoll, cy, zFront + 0.01], t: 2 * R * 0.84, t2: 2 * R, name: name + ' roll' }));
  return { parts, cx: sx * xRoll, cy, R };
}

// ============================================================================ tufted armchair
export const tufted_armchair = defineGenerator({
  id: 'tufted_armchair', name: 'Tufted parlour armchair', category: 'living',
  params: {
    width: num(0.75, 1.05),
    depth: num(0.75, 0.98),
    backHeight: num(0.9, 1.2),
    tuftRows: int(2, 5),
    tuftCols: int(3, 7),
    armRoll: num(0, 1, 0.05),
    woodTrim: yesno(),
    nailheads: yesno(),
    feet: choice(['pad', 'scroll']),
    ...paletteParams(),
  },
  build(P, rng, k0) {
    const w = P.num('width', 0.82, 0.95);
    const d = P.num('depth', 0.8, 0.9);
    const backH = P.num('backHeight', 0.96, 1.1);
    const rows = P.int('tuftRows', 4, 5);
    const cols = P.int('tuftCols', 5, 6);
    const roll = P.num('armRoll', 0.35, 0.85);
    const woodTrim = P.yes('woodTrim', 0.65);
    const nails = P.yes('nailheads', 0.5);
    const footStyle = P.pick('feet', { pad: 1, scroll: 1.3 });
    const C = parlourColours(P, rng);
    const sh = rng.range(0.42, 0.46);
    const legH = rng.range(0.12, 0.16);
    const R = 0.055 + roll * 0.032;
    const armW = rng.range(0.11, 0.14);
    const armH = rng.range(0.6, 0.67);
    const bt = rng.range(0.15, 0.19);
    const tilt = rng.range(7, 11);
    const ct = rng.range(0.12, 0.15);
    const deckTop = sh - ct + 0.015;
    const xRoll = w / 2 - R;
    const xOut = xRoll + R * (0.6 - 0.8 * roll);
    const xIn = Math.min(xOut - armW, xRoll - R * 0.7);
    const kb = k0.with({ group: 'body', color: C.fabric, color2: C.fabric2, blend: 0.024 });
    const kw = k0.with({ group: 'wood', merge: false, color: C.wood, color2: C.wood2 });
    const kl = k0.with({ group: 'legs', color: C.wood, color2: C.wood2, blend: 0.016 });
    const parts = [];

    // seat box
    parts.push(kb.block({ min: [-xOut + 0.01, legH, -d / 2 + 0.05], max: [xOut - 0.01, deckTop, d / 2 - 0.02], facing: '+z', corner: 0.03, front: 0.035, name: 'seat box' }));
    // back (built upright, tilted as one assembly with its tufting / trim)
    const back = [];
    const wb = 2 * xRoll;
    const arch = rng.range(0.07, 0.13);
    const flare = rng.range(0, 0.025);
    const y0 = legH + 0.01, yS = backH - arch;
    const zb0 = -d / 2, zb1 = -d / 2 + bt, fr = 0.06;
    const topKnots = [[-wb / 2 - flare, yS], [-wb * 0.3, backH - arch * 0.12], [0, backH], [wb * 0.3, backH - arch * 0.12], [wb / 2 + flare, yS]];
    const backOl = OL.polygon([[-wb / 2, y0], [wb / 2, y0], ...topKnots.slice().reverse()], true, [0, 1]);
    back.push(kb.extrude({ axis: 'z', outline: backOl, from: zb0, to: zb1, front: fr, name: 'tufted back' }));
    const topAt = (x) => splineY(topKnots, x);
    // diamond tufting: soft dimples (subtract, own wide blend) + buttons in their own raw group
    const xr = wb / 2 - 0.09;
    const yLo = sh + 0.1, yHi = backH - 0.09;
    const dx = (2 * xr) / Math.max(1, cols - 1), dy = (yHi - yLo) / Math.max(1, rows - 1);
    const kd = kb.with({ color: shade(C.fabric, -0.07) });
    const kbt = k0.with({ group: 'buttons', merge: false, color: C.button, wobble: 0.004 });
    const rd = rng.range(0.028, 0.034), dd = 0.03;
    let nb = 0;
    for (let r = 0; r < rows; r++) {
      const odd = r % 2 === 1;
      const n = odd ? cols - 1 : cols;
      const y = yLo + r * dy;
      for (let j = 0; j < n; j++) {
        const x = -xr + (j + (odd ? 0.5 : 0)) * dx;
        if (y > topAt(x) - 0.08) continue;
        if (y < armH + 0.03 && Math.abs(x) > xIn - 0.05) continue;
        if (nb >= 40) continue;
        nb++;
        back.push(kd.pillow({ outline: OL.ellipse(rd, rd * 1.12, 8), center: [x, y, zb1 + 0.004], n: '+z', thickness: dd * 2, op: 'subtract', carveBlend: 0.024, name: 'tuft dimple', wobble: 0 }));
        back.push(...kbt.knob({ at: [x, y, zb1 - dd * 0.6], n: '+z', r: 0.011, depth: 0.012, style: 'dome', name: 'button' }));
      }
    }
    // optional show-wood rail outlining the top and upper sides of the back
    const railW = rng.range(0.03, 0.04);
    const railPath = [[-wb / 2 - flare * 0.6 + railW * 0.3, armH + 0.03], [-wb / 2 - flare + railW * 0.35, yS - 0.04]];
    for (let i = 0; i <= 6; i++) { const x = lerp(-wb / 2 + railW * 0.5, wb / 2 - railW * 0.5, i / 6); railPath.push([x, topAt(x) - railW * 0.3]); }
    railPath.push([wb / 2 + flare - railW * 0.35, yS - 0.04], [wb / 2 + flare * 0.6 - railW * 0.3, armH + 0.03]);
    if (woodTrim) back.push(kw.pillowAxis({ axis: 'z', outline: OL.strokePath(railPath, railW), at: zb1 - fr * 0.45, thickness: fr + 0.022, name: 'back rail' }));
    if (nails) {
      const kn = k0.with({ group: 'nailheads', merge: false, color: pickColor(rng, 'brass'), wobble: 0 });
      const nN = Math.round(wb / 0.04);
      for (let i = 0; i <= nN; i++) {
        const x = lerp(-wb / 2 + 0.07, wb / 2 - 0.07, i / nN);
        back.push(...kn.knob({ at: [x, topAt(x) - (woodTrim ? railW * 0.5 + 0.05 : 0.06), zb1 - 0.003], n: '+z', r: 0.0085, depth: 0.008, style: 'dome', name: 'nailhead' }));
      }
      const nF = Math.round((2 * xIn) / 0.04);
      for (let i = 0; i <= nF; i++) parts.push(...kn.knob({ at: [lerp(-xIn + 0.03, xIn - 0.03, i / nF), legH + (woodTrim ? 0.055 : 0.03), d / 2 - 0.022], n: '+z', r: 0.0085, depth: 0.008, style: 'dome', name: 'nailhead' }));
    }
    parts.push(...rotateAbout(back, [0, legH, -d / 2], [-tilt, 0, 0]));

    // rolled arms with carved scroll fronts running down into cabriole legs
    const zFront = d / 2 - 0.035;
    const legO = { h: legH + 0.035, top: 0.065, knee: rng.range(0.085, 0.095), ankle: 0.04, foot: rng.range(0.07, 0.08), kneeOut: rng.range(0.03, 0.038), footStyle };
    for (const sx of [-1, 1]) {
      const arm = rolledArm(kb, { sx, xIn, xOut, xRoll, R, armH, yBot: legH, zBack: -d / 2 + bt * 0.6, zFront });
      parts.push(...arm.parts);
      const comma = commaOutline({ cx: arm.cx, cy: arm.cy, R: R * 1.06, x0: sx * xIn, x1: sx * xOut, yb: legH - 0.015, sx });
      parts.push(kw.extrude({ axis: 'z', outline: comma, from: zFront - 0.01, to: zFront + 0.028, front: 0.01, name: 'scroll panel' }));
      const vp = volutePath({ cx: arm.cx, cy: arm.cy, R: R * 1.06, xs: sx * lerp(xIn, xOut, 0.3), yb: legH + 0.02, sx });
      parts.push(kw.pillowAxis({ axis: 'z', outline: OL.strokePath(vp, R * 0.2), at: zFront + 0.028, thickness: 0.018, color: C.wood2, name: 'scroll volute' }));
      parts.push(...kw.knob({ at: [arm.cx + sx * R * 0.05, arm.cy + R * 0.02, zFront + 0.03], n: '+z', r: R * 0.2, depth: 0.012, style: 'dome', name: 'volute boss' }));
      // front cabriole leg under the scroll, knee to the front-outside corner
      parts.push(...cabrioleLeg(kl, { x: sx * lerp(xIn, xOut, 0.5), z: d / 2 - 0.05, dir: [sx, 1], ...legO }));
      // plain splayed back leg
      parts.push(plainLeg(kl, { top: [sx * (xOut - 0.05), legH + 0.03, -d / 2 + 0.07], foot: [sx * (xOut - 0.03), 0, -d / 2 - 0.02] }));
    }
    if (woodTrim) {
      // narrow show-wood seat rail with a small carved drop
      parts.push(kw.extrude({ axis: 'z', outline: apronOutline(-xIn, xIn, legH + 0.03, legH - 0.005, rng.range(0.015, 0.03), { cusps: false }), from: d / 2 - 0.04, to: d / 2 - 0.008, front: 0.008, name: 'seat rail' }));
    }
    // thick loose seat cushion with a piped front
    const cd = d - bt - 0.05;
    parts.push(...seatCushion(k0, rng, { x: 0, cw: 2 * xIn - 0.012, cd, zc: d / 2 - cd / 2 + 0.005, yTop: sh + 0.02, th: ct + 0.03, bulge: 0.02, color: varyColor(C.fabric, rng, 0.02), color2: C.fabric2, group: 'seat_cushion', piping: rng.chance(0.6), pipeColor: C.fabric2 }));
    return thing('tufted_armchair', parts, { voxelSize: 0.01, blend: 0.024, paint: { pickup: 0.04 }, paintRules: parlourPaint('#d8ccb2', 0.16) });
  },
});

// ============================================================================ camelback sofa
export const camelback_sofa = defineGenerator({
  id: 'camelback_sofa', name: 'Camelback sofa', category: 'living',
  params: {
    width: num(1.6, 2.3),
    depth: num(0.75, 1.0),
    seats: int(2, 3),
    humpHeight: num(0.05, 0.3),
    armScroll: num(0, 1, 0.05),
    cushions: choice(['single', 'box']),
    feet: choice(['pad', 'scroll']),
    ...paletteParams(),
  },
  build(P, rng, k0) {
    const w = P.num('width', 1.7, 2.2);
    const d = P.num('depth', 0.8, 0.92);
    const seatsDef = w > 1.95 ? 3 : 2;
    const seats = P.int('seats', seatsDef, seatsDef);
    const hump = P.num('humpHeight', 0.12, 0.22);
    const scroll = P.num('armScroll', 0.35, 0.9);
    const cush = P.pick('cushions', { single: 1, box: 1.5 });
    const footStyle = P.pick('feet', { pad: 1, scroll: 1.3 });
    const C = parlourColours(P, rng);
    const sh = rng.range(0.42, 0.46);
    const yB = rng.range(0.2, 0.23);           // underside of the upholstered body
    const R = 0.055 + scroll * 0.035;
    const armW = rng.range(0.1, 0.13);
    const armH = rng.range(0.6, 0.66);
    const bt = rng.range(0.14, 0.17);
    const tilt = rng.range(5, 9);
    const ct = rng.range(0.11, 0.14);
    const deckTop = sh - ct + 0.015;
    const xRoll = w / 2 - R;
    const xOut = xRoll + R * (0.6 - 0.8 * scroll);
    const xIn = Math.min(xOut - armW, xRoll - R * 0.7);
    const kb = k0.with({ group: 'body', color: C.fabric, color2: C.fabric2, blend: 0.026 });
    const kw = k0.with({ group: 'wood', merge: false, color: C.wood, color2: C.wood2 });
    const kl = k0.with({ group: 'legs', color: C.wood, color2: C.wood2, blend: 0.016 });
    const parts = [];

    parts.push(kb.block({ min: [-xOut + 0.01, yB, -d / 2 + 0.05], max: [xOut - 0.01, deckTop, d / 2 - 0.015], facing: '+z', corner: 0.03, front: 0.035, name: 'seat deck' }));

    // camel back: the serpentine top edge IS the outline
    const back = [];
    const xb = xRoll - R * 0.2;
    const hDip = armH + rng.range(0.08, 0.12);
    const hEnd = hDip + rng.range(0.02, 0.045);
    const hTop = hDip + hump;
    const half = [[0, hTop], [xb * 0.36, hDip + hump * 0.62], [xb * 0.72, hDip], [xb * 0.95, hEnd]];
    const knots = [...half.slice(1).reverse().map(([x, y]) => [-x, y]), ...half];
    const y0 = yB + 0.01;
    const zb0 = -d / 2, zb1 = -d / 2 + bt, fr = 0.045;
    const backOl = OL.polygon([[-xb, y0], [xb, y0], [xb, hEnd - 0.03], ...knots.slice().reverse(), [-xb, hEnd - 0.03]], true, [0, 1]);
    back.push(kb.extrude({ axis: 'z', outline: backOl, from: zb0, to: zb1, front: fr, name: 'camel back' }));
    // carved show-wood rail along the same serpentine curve (wraps over the rounded top edge)
    const rw = rng.range(0.028, 0.036);
    const topAt = (x) => splineY([[-xb, hEnd - 0.03], ...knots, [xb, hEnd - 0.03]], x);
    const railPath = [];
    for (let i = 0; i <= 12; i++) { const x = lerp(-xb * 0.985, xb * 0.985, i / 12); railPath.push([x, topAt(x) - rw * 0.3]); }
    back.push(kw.pillowAxis({ axis: 'z', outline: OL.strokePath(railPath, rw), at: zb1 - fr * 0.5, thickness: fr + 0.02, name: 'top rail' }));
    if (rng.chance(0.7)) {
      // small carved crest at the hump
      const cw = rng.range(0.08, 0.12), chh = cw * rng.range(0.5, 0.7);
      const crest = OL.polygon([[-cw / 2, 0], [-cw * 0.32, chh * 0.6], [0, chh], [cw * 0.32, chh * 0.6], [cw / 2, 0], [0, -chh * 0.25]], true, [0, 4]);
      back.push(kw.pillowAxis({ axis: 'z', outline: OL.translate(crest, 0, hTop - rw * 0.4), at: zb1 - fr * 0.25, thickness: 0.03, name: 'crest', color: C.wood2 }));
    }
    parts.push(...rotateAbout(back, [0, yB, -d / 2], [-tilt, 0, 0]));

    // rolled arms: fabric scroll faces outlined by a carved wood volute
    const zFront = d / 2 - 0.03;
    for (const sx of [-1, 1]) {
      const arm = rolledArm(kb, { sx, xIn, xOut, xRoll, R, armH, yBot: yB, zBack: -d / 2 + bt * 0.6, zFront });
      parts.push(...arm.parts);
      const comma = commaOutline({ cx: arm.cx, cy: arm.cy, R: R * 1.05, x0: sx * xIn, x1: sx * xOut, yb: yB + 0.01, sx });
      parts.push(kb.extrude({ axis: 'z', outline: comma, from: zFront - 0.02, to: zFront + 0.02, front: 0.012, name: 'scroll face', color: C.fabric2 }));
      const vp = volutePath({ cx: arm.cx, cy: arm.cy, R: R * 1.05, xs: sx * lerp(xIn, xOut, 0.5), yb: yB + 0.02, sx, turns: 1.05 });
      parts.push(kw.pillowAxis({ axis: 'z', outline: OL.strokePath(vp, Math.max(0.02, R * 0.24)), at: zFront + 0.02, thickness: 0.02, name: 'arm volute' }));
      parts.push(...kw.knob({ at: [arm.cx, arm.cy, zFront + 0.024], n: '+z', r: R * 0.2, depth: 0.012, style: 'dome', name: 'volute boss' }));
    }

    // exposed wood seat rail (serpentine apron) + side rails
    const aTop = yB + 0.04, aBot = yB - 0.025;
    parts.push(kw.extrude({ axis: 'z', outline: apronOutline(-xOut + 0.005, xOut - 0.005, aTop, aBot, rng.range(0.03, 0.05)), from: d / 2 - 0.035, to: d / 2 + 0.006, front: 0.01, name: 'front apron' }));
    for (const sx of [-1, 1]) {
      const side = apronOutline(-d / 2 + 0.05, d / 2 - 0.03, aTop, aBot + 0.01, 0.015, { cusps: false });
      parts.push(kw.extrude({ axis: 'x', outline: side, from: sx * (xOut - 0.035), to: sx * (xOut + 0.004), front: 0.008, name: 'side apron' }));
    }
    // cabriole legs: 4 across the front on a long sofa, plain splayed back legs
    const legO = { h: yB + 0.02, top: 0.065, knee: rng.range(0.085, 0.095), ankle: 0.038, foot: rng.range(0.068, 0.078), kneeOut: rng.range(0.03, 0.04), footStyle, minAnkle: 0.036 };
    const lx = xOut - 0.05, lz = d / 2 - 0.045;
    for (const sx of [-1, 1]) parts.push(...cabrioleLeg(kl, { x: sx * lx, z: lz, dir: [sx, 1], ...legO }));
    const fourFront = w > 1.85 || seats >= 3;
    if (fourFront) for (const sx of [-1, 1]) parts.push(...cabrioleLeg(kl, { x: sx * w * 0.17, z: lz, dir: [0, 1], ...legO, knee: legO.knee * 0.92 }));
    for (const sx of [-1, 1]) parts.push(plainLeg(kl, { top: [sx * (xOut - 0.06), yB + 0.03, -d / 2 + 0.08], foot: [sx * (xOut - 0.04), 0, -d / 2 - 0.01], t: 0.045, t2: 0.032 }));
    if (w > 2.0) parts.push(plainLeg(kl, { top: [0, yB + 0.03, -d / 2 + 0.08], foot: [0, 0, -d / 2 + 0.0], t: 0.045, t2: 0.032, name: 'centre back leg' }));

    // seat cushions: one long bench cushion or box cushions, piped, bulging front
    const innerW = 2 * xIn - 0.012;
    const cd = d - bt - 0.04;
    const zc = d / 2 - cd / 2 + 0.005;
    const n = cush === 'single' ? 1 : seats;
    const cw = innerW / n;
    for (let i = 0; i < n; i++) {
      parts.push(...seatCushion(k0, rng, { x: -innerW / 2 + cw * (i + 0.5), cw: cw - 0.006, cd, zc, yTop: sh + 0.02, th: ct + 0.03, bulge: n === 1 ? 0.03 : 0.022, color: varyColor(C.fabric, rng, 0.02), color2: C.fabric2, group: `seat_cushion_${i + 1}`, piping: true, pipeColor: C.fabric2 }));
    }
    return thing('camelback_sofa', parts, { voxelSize: 0.012, blend: 0.026, paint: { pickup: 0.04 }, paintRules: parlourPaint('#d8ccb2', 0.16) });
  },
});

// ============================================================================ carved coffee table
/** Serpentine (ogee) table-top outline in world (x, z), rounded corners. */
function serpentineTop(L, W, b, rc) {
  const a = L / 2, c = W / 2;
  return OL.polygon([
    [-a + rc, -c], [-a * 0.5, -c + b * 0.6], [0, -c - b], [a * 0.5, -c + b * 0.6], [a - rc, -c],
    [a, -c + rc], [a + b * 0.5, 0], [a, c - rc],
    [a - rc, c], [a * 0.5, c - b * 0.6], [0, c + b], [-a * 0.5, c - b * 0.6], [-a + rc, c],
    [-a, c - rc], [-a - b * 0.5, 0], [-a, -c + rc],
  ], true);
}

export const carved_coffee_table = defineGenerator({
  id: 'carved_coffee_table', name: 'Carved coffee table', category: 'living',
  params: {
    length: num(0.8, 1.4),
    width: num(0.45, 0.75),
    height: num(0.38, 0.5),
    legCurve: num(0, 1, 0.05),
    stretcher: choice(['x', 'h', 'none']),
    edge: choice(['ogee', 'bullnose', 'tray']),
    feet: choice(['pad', 'scroll']),
    wood: choice(PWOODS),
  },
  build(P, rng, k0) {
    const L = P.num('length', 0.95, 1.25);
    const W = P.num('width', 0.52, 0.66);
    const H = P.num('height', 0.4, 0.48);
    const curve = P.num('legCurve', 0.45, 0.9);
    const str = P.pick('stretcher', { x: 2, h: 1.2, none: 0.6 });
    const edge = P.pick('edge', { ogee: 2, bullnose: 1, tray: 1.2 });
    const footStyle = P.pick('feet', { pad: 1, scroll: 1.2 });
    const wd = P.pick('wood', { walnut: 2, mahogany: 2, rosewood: 1 });
    const wood = pickColor(rng, wd, 0.03), wood2 = shade(wood, -0.05);
    const k = k0.with({ group: 'table', color: wood, color2: wood2, blend: 0.016 });
    const parts = [];
    // top
    const b = rng.range(0.012, 0.028), rc = rng.range(0.04, 0.08);
    const topOl = serpentineTop(L, W, b, rc);
    const t1 = rng.range(0.028, 0.038);
    if (edge === 'bullnose') {
      parts.push(k.slab({ outline: topOl, t: t1 + 0.01, top: H, name: 'top' }));
    } else {
      parts.push(k.extrude({ axis: 'y', outline: topOl, from: H - t1, to: H, front: edge === 'tray' ? 0.007 : 0.014, name: 'top' }));
      // stepped bead moulding under the overhang reads as an ogee edge
      const m = 0.024;
      parts.push(k.slab({ outline: OL.scale(topOl, (L / 2 - m) / (L / 2), (W / 2 - m) / (W / 2)), t: 0.026, top: H - t1 + 0.006, name: 'edge moulding' }));
      if (edge === 'tray') {
        const mi = rng.range(0.05, 0.07);
        parts.push(k.extrude({ axis: 'y', outline: OL.scale(topOl, (L / 2 - mi) / (L / 2), (W / 2 - mi) / (W / 2)), from: H - 0.012, to: H + 0.04, op: 'subtract', front: 0.001, wobble: 0, name: 'tray recess' }));
      }
    }
    const tTot = edge === 'bullnose' ? t1 + 0.01 : t1 + 0.02;
    // aprons with shaped lower edges + knee brackets
    const inset = rng.range(0.07, 0.09);
    const ax = L / 2 - inset, az = W / 2 - inset;
    const aTop = H - tTot + 0.006, ah = rng.range(0.06, 0.085), aBot = aTop - ah;
    const at = 0.022;
    for (const sz of [-1, 1]) {
      parts.push(k.extrude({ axis: 'z', outline: apronOutline(-ax, ax, aTop, aBot, ah * rng.range(0.35, 0.55)), from: sz * (az - at), to: sz * az, front: 0.006, name: 'apron' }));
    }
    for (const sx of [-1, 1]) {
      parts.push(k.extrude({ axis: 'x', outline: apronOutline(-az, az, aTop, aBot, ah * 0.3, { cusps: W > 0.55 }), from: sx * (ax - at), to: sx * ax, front: 0.006, name: 'end apron' }));
    }
    // cabriole legs on the corner diagonals, knees out
    const legH = aTop + 0.005;
    const legO = { h: legH, top: rng.range(0.055, 0.065), knee: rng.range(0.075, 0.09), ankle: 0.031, foot: rng.range(0.06, 0.07), kneeOut: 0.02 + curve * 0.045, footStyle };
    const eb = rng.range(0.045, 0.06);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      parts.push(...cabrioleLeg(k, { x: sx * (ax - at * 0.5), z: sz * (az - at * 0.5), dir: [sx, sz], ...legO }));
      // knee brackets ("ears") in both apron planes, concave curve from apron down to the knee
      const ex = sx * (ax - at * 0.5 - legO.top * 0.45), ez = sz * (az - at * 0.5 - legO.top * 0.45);
      const brX = OL.polygon([[ex, aBot + 0.01], [ex - sx * eb, aBot + 0.01], [ex - sx * eb * 0.6, aBot - eb * 0.5], [ex, aBot - eb]], true, [0, 1, 3]);
      parts.push(k.extrude({ axis: 'z', outline: brX, from: sz * (az - at), to: sz * (az - 0.002), front: 0.005, name: 'knee bracket' }));
      const brZ = OL.polygon([[ez, aBot + 0.01], [ez - sz * eb, aBot + 0.01], [ez - sz * eb * 0.6, aBot - eb * 0.5], [ez, aBot - eb]], true, [0, 1, 3]);
      parts.push(k.extrude({ axis: 'x', outline: brZ, from: sx * (ax - at), to: sx * (ax - 0.002), front: 0.005, name: 'knee bracket' }));
    }
    // stretcher low between the legs, turned finial where the arms cross
    const ys = rng.range(0.075, 0.1);
    const f = ys / legH;
    const s = cabrioleCentre(legO, f) / Math.SQRT2;
    const lp = (sx, sz) => [sx * (ax - at * 0.5 + s), sz * (az - at * 0.5 + s)];
    const st = 0.038;
    const finial = (y) => k.lathe({ profile: [[0.032, 0], [0.034, 0.012], [0.02, 0.02], [0.026, 0.038], [0.014, 0.055], [0.006, 0.07], [0, 0.078]], base: [0, y, 0], name: 'finial' });
    if (str === 'x') {
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const [px, pz] = lp(sx, sz);
        const path = [[px, pz], [px * 0.62, pz * 0.42], [px * 0.28, pz * 0.14], [0, 0]];
        parts.push(k.pillowAxis({ axis: 'y', outline: OL.strokePath(path, [st, st * 0.85]), at: ys, thickness: 0.03, name: 'stretcher arm' }));
      }
      parts.push(k.disc({ r: 0.04, h: 0.03, base: [0, ys - 0.015, 0], front: 0.008, name: 'stretcher boss' }));
      parts.push(...finial(ys + 0.012));
    } else if (str === 'h') {
      for (const sx of [-1, 1]) {
        const [px, pz] = lp(sx, 1);
        parts.push(k.pillowAxis({ axis: 'y', outline: OL.strokePath([[px, -pz], [px * 0.97, 0], [px, pz]], st), at: ys, thickness: 0.026, name: 'side stretcher' }));
      }
      const [px] = lp(1, 1);
      const bow = rng.range(0.02, 0.04);
      parts.push(k.pillowAxis({ axis: 'y', outline: OL.strokePath([[-px * 0.97, 0], [-px * 0.5, bow], [0, 0], [px * 0.5, -bow], [px * 0.97, 0]], st * 0.9), at: ys, thickness: 0.024, name: 'centre stretcher' }));
      parts.push(k.disc({ r: 0.035, h: 0.028, base: [0, ys - 0.014, 0], front: 0.008, name: 'stretcher boss' }));
      parts.push(...finial(ys + 0.01));
    }
    return thing('carved_coffee_table', parts, { voxelSize: 0.0075, blend: 0.016, paint: { pickup: 0.05 }, paintRules: parlourPaint(shade(wood, 0.18), 0.2) });
  },
});
