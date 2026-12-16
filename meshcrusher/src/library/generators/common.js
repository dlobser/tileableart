// Shared furniture assemblies: carcasses with hollow bays, drawers (open boxes, pulled out,
// filled), hinged doors (opened by rotating about the hinge), pulls, legs, content filling.
// World coordinates throughout; furniture front faces +Z.

import * as OL from '../outlines.js';
import { rotateAbout, translateParts, scatterInto, assign, pickColor, shade, varyColor, vadd, partsBounds } from '../build.js';
import { ITEMS, itemsWithTags } from './items.js';

export const PULL_STYLES = ['dome', 'mushroom', 'ball', 'bar', 'bow', 'cup', 'ring', 'tbar'];

/**
 * A pull (knob / handle) centred at `at` on a surface with outward normal n.
 * along: 'x' | 'y' handle orientation. size: nominal width (handles) or knob radius scale.
 */
export function pull(k, { at, n = '+z', style = 'dome', along = 'x', size = 1, color, name = 'pull' }) {
  const nv = typeof n === 'string' ? n : n;
  if (['dome', 'mushroom', 'ball', 'tbar', 'pointer', 'disc'].includes(style)) {
    return k.knob({ at, n: nv, r: 0.015 * size, depth: 0.022 * size, style, color, name });
  }
  const half = (style === 'cup' ? 0.045 : 0.06) * size;
  const dv = along === 'y' ? [0, half, 0] : [half, 0, 0];
  const a = [at[0] - dv[0], at[1] - dv[1], at[2] - dv[2]], b = [at[0] + dv[0], at[1] + dv[1], at[2] + dv[2]];
  return k.handle({ a, b, n: nv, standoff: style === 'cup' ? 0.022 : 0.028, t: style === 'ring' ? 0.008 : 0.011, style, color, name });
}

/** Solid carcass block with hollow bays open to the front (+z). openings: [{x0,x1,y0,y1}] */
export function carcass(k, { w, h, d, y0 = 0, openings = [], back = 0.022, color, color2 = null, corner = 0.006, name = 'carcass' }) {
  // The walls between the bays and the outside are only ~2 cm: a full-strength wobble on the
  // big outer outline (or on the bays) would eat right through them, so both are kept nearly straight.
  const wob = Math.min(k.defaults.wobble ?? 0.012, 0.004);
  const parts = [k.block({ min: [-w / 2, y0, -d / 2], max: [w / 2, y0 + h, d / 2], facing: '+z', corner, front: 0.004, name, color, color2, wobble: wob })];
  for (const o of openings) {
    parts.push(k.cavity({ min: [o.x0, o.y0, -d / 2 + back], max: [o.x1, o.y1, d / 2 + 0.03], facing: '+z', name: 'bay', cavityWobble: 0, corner: 0.003 }));
  }
  return parts;
}

/**
 * Drawer occupying the opening x0..x1, y0..y1 of a carcass whose front plane is z = zf.
 * Returns { parts, region } where region is the world AABB of the drawer's interior floor (after
 * pull-out), ready for scatterInto. kd: kit with the drawer's group/merge set.
 */
export function drawer(kd, rng, { x0, x1, y0, y1, zf, depth, pull: pullOut = 0, color, pullStyle = 'dome', pullColor, frontStyle = 'plain', gap = 0.003, overlay = 0.006 }) {
  const ft = 0.022, side = 0.006, wt = 0.016, bt = 0.013;
  const parts = [];
  // the front is a little bigger than its opening (it laps onto the carcass), so no slit shows
  const fx0 = x0 - overlay, fx1 = x1 + overlay, fy0 = y0 - overlay, fy1 = y1 + overlay;
  parts.push(kd.block({ min: [fx0, fy0, zf], max: [fx1, fy1, zf + ft], facing: '+z', corner: 0.005, front: 0.005, name: 'drawer front', color, blend: 0.005 }));
  if (frontStyle === 'panel' && fy1 - fy0 > 0.09) {
    const m = 0.025;
    parts.push(kd.block({ min: [fx0 + m, fy0 + m, zf + ft - 0.002], max: [fx1 - m, fy1 - m, zf + ft + 0.006], facing: '+z', corner: 0.004, front: 0.004, name: 'drawer panel', color: shade(color, -0.04), blend: 0.003 }));
  }
  const bx0 = x0 + gap + side, bx1 = x1 - gap - side, by0 = y0 + gap + 0.004, by1 = y1 - gap - 0.012;
  parts.push(kd.block({ min: [bx0, by0, zf - depth], max: [bx1, by1, zf + 0.004], facing: '+y', corner: 0.004, front: 0.003, name: 'drawer box', color: shade(color, -0.02), blend: 0.005 }));
  parts.push(kd.cavity({ min: [bx0 + wt, by0 + bt, zf - depth + wt], max: [bx1 - wt, by1 + 0.05, zf - 0.001], facing: '+y', name: 'drawer hollow' }));
  const zfront = zf + ft + (frontStyle === 'panel' ? 0.004 : 0);
  const cy = (fy0 + fy1) / 2;
  const wFront = fx1 - fx0;
  if (wFront > 0.55 && ['dome', 'mushroom', 'ball', 'tbar'].includes(pullStyle)) {
    parts.push(...pull(kd, { at: [fx0 + wFront * 0.25, cy, zfront], style: pullStyle, color: pullColor, name: 'drawer knob' }));
    parts.push(...pull(kd, { at: [fx0 + wFront * 0.75, cy, zfront], style: pullStyle, color: pullColor, name: 'drawer knob' }));
  } else {
    parts.push(...pull(kd, { at: [(fx0 + fx1) / 2, cy, zfront], style: pullStyle, color: pullColor, size: Math.min(1, wFront / 0.25), name: 'drawer pull' }));
  }
  const moved = translateParts(parts, [0, 0, pullOut]);
  const region = { min: [bx0 + wt + 0.004, by0 + bt, zf - depth + wt + 0.004 + pullOut], max: [bx1 - wt - 0.004, by1 - 0.005, zf - 0.006 + pullOut] };
  return { parts: moved, region };
}

/**
 * Hinged door covering x0..x1, y0..y1 in front of the plane z = zf.
 * hinge 'left' | 'right' | 'bottom' | 'top'; open: degrees. style 'plain'|'panel'|'board'|'glazed'.
 * Glazed doors return glass as a separate part list so callers can keep it in the door group.
 */
export function door(kd, rng, { x0, x1, y0, y1, zf, hinge = 'left', open = 0, color, style = 'plain', pullStyle = 'dome', pullColor, pullAt = 'auto', thick = 0.02, gap = 0.003, overlay = 0.006, corner = 0.006 }) {
  const parts = [];
  // overlay door: laps onto the carcass edges so the opening never shows round it
  const fx0 = x0 - overlay, fx1 = x1 + overlay, fy0 = y0 - overlay, fy1 = y1 + overlay;
  const W = fx1 - fx0, H = fy1 - fy0;
  const z1 = zf + thick;
  if (style === 'glazed' && W > 0.18 && H > 0.25) {
    const f = Math.min(0.06, W * 0.18);
    parts.push(kd.block({ min: [fx0, fy0, zf], max: [fx1, fy0 + f, z1], facing: '+z', corner: 0.004, name: 'door rail', color }));
    parts.push(kd.block({ min: [fx0, fy1 - f, zf], max: [fx1, fy1, z1], facing: '+z', corner: 0.004, name: 'door rail', color }));
    parts.push(kd.block({ min: [fx0, fy0 + f * 0.6, zf], max: [fx0 + f, fy1 - f * 0.6, z1], facing: '+z', corner: 0.004, name: 'door stile', color }));
    parts.push(kd.block({ min: [fx1 - f, fy0 + f * 0.6, zf], max: [fx1, fy1 - f * 0.6, z1], facing: '+z', corner: 0.004, name: 'door stile', color }));
    const bars = rng.int(0, 2);
    for (let i = 1; i <= bars; i++) {
      const y = fy0 + f + ((H - 2 * f) * i) / (bars + 1);
      parts.push(kd.rod({ from: [fx0 + f * 0.5, y, zf + thick * 0.5], to: [fx1 - f * 0.5, y, zf + thick * 0.5], t: 0.014, name: 'glazing bar', color }));
    }
    parts.push(kd.panel({ w: W - f * 1.4, h: H - f * 1.4, t: 0.004, center: [(fx0 + fx1) / 2, (fy0 + fy1) / 2, zf + thick * 0.45], facing: '+z', name: 'glass', color: pickColor(rng, 'glass'), wobble: 0 }));
  } else if (style === 'board') {
    const n = Math.max(2, Math.round(W / rng.range(0.08, 0.12)));
    const pw = W / n;
    for (let i = 0; i < n; i++) {
      parts.push(kd.block({ min: [fx0 + i * pw + 0.0015, fy0, zf], max: [fx0 + (i + 1) * pw - 0.0015, fy1, z1], facing: '+z', corner: 0.004, front: 0.004, name: 'door board', color: varyColor(color, rng, 0.03) }));
    }
    for (const yy of [fy0 + H * 0.15, fy1 - H * 0.15]) {
      parts.push(kd.block({ min: [fx0 + 0.02, yy - 0.04, zf - 0.016], max: [fx1 - 0.02, yy + 0.04, zf + 0.002], facing: '-z', corner: 0.004, name: 'door ledge', color }));
    }
  } else {
    parts.push(kd.block({ min: [fx0, fy0, zf], max: [fx1, fy1, z1], facing: '+z', corner, front: 0.005, name: 'door', color }));
    if (style === 'panel' && W > 0.12 && H > 0.12) {
      const m = Math.min(0.06, W * 0.15, H * 0.15);
      parts.push(kd.block({ min: [fx0 + m, fy0 + m, z1 - 0.002], max: [fx1 - m, fy1 - m, z1 + 0.007], facing: '+z', corner: 0.006, front: 0.006, name: 'door panel', color: shade(color, -0.03) }));
    }
  }
  // pull
  const zp = z1 + (style === 'panel' ? 0.003 : 0);
  let px, py;
  if (hinge === 'left') px = fx1 - Math.min(0.04, W * 0.15);
  else if (hinge === 'right') px = fx0 + Math.min(0.04, W * 0.15);
  else px = (fx0 + fx1) / 2;
  if (hinge === 'bottom') py = fy1 - Math.min(0.04, H * 0.2);
  else if (hinge === 'top') py = fy0 + Math.min(0.04, H * 0.2);
  else py = pullAt === 'top' ? fy1 - Math.min(0.06, H * 0.15) : pullAt === 'bottom' ? fy0 + Math.min(0.06, H * 0.15) : (fy0 + fy1) / 2;
  const along = hinge === 'left' || hinge === 'right' ? 'y' : 'x';
  parts.push(...pull(kd, { at: [px, py, zp], style: pullStyle, along, color: pullColor, name: 'door pull' }));
  if (open) {
    if (hinge === 'left') return rotateAbout(parts, [fx0, 0, z1], [0, -open, 0]);
    if (hinge === 'right') return rotateAbout(parts, [fx1, 0, z1], [0, open, 0]);
    if (hinge === 'bottom') return rotateAbout(parts, [0, fy0, z1], [open, 0, 0]);
    if (hinge === 'top') return rotateAbout(parts, [0, fy1, z1], [-open, 0, 0]);
  }
  return parts;
}

/** Content item ids for a drawer/shelf theme. */
export function contentIds(theme) {
  if (theme && typeof theme === 'object') return theme;
  switch (theme) {
    case 'cutlery': return { fork: 3, knife: 3, spoon: 3, teaspoon: 2 };
    case 'utensils': return { woodenSpoon: 2, spatula: 2, ladle: 1, whisk: 1, rollingPin: 1, spoon: 1, scissors: 1 };
    case 'linen': return { folded: 4, rag: 2, yarnBall: 1, clothespeg: 1 };
    case 'junk': {
      const w = {};
      for (const id of itemsWithTags(['junk', 'tool'])) w[id] = 1;
      return w;
    }
    case 'pantry': return { jar: 3, can: 3, bottle: 2, tin: 2, bread: 1, potato: 1, onion: 1, apple: 1, cheese: 1 };
    case 'tableware': return { plate: 2, bowl: 2, mug: 2, cup: 1 };
    default: {
      const w = { fork: 1, spoon: 1, knife: 1 };
      for (const id of itemsWithTags(['junk', 'utensil'])) w[id] = (w[id] || 0) + 1;
      return w;
    }
  }
}

/**
 * Fill a region with N random items (each its own raw group `${prefix}_${i}`).
 * maxH caps item height (drawers); items taller than the region are skipped.
 */
export function fillRegion(k, rng, region, { theme = 'mixed', count = 6, prefix = 'item', maxH = Infinity, tilt = 0 } = {}) {
  const weights = contentIds(theme);
  const asms = [];
  const fx = region.max[0] - region.min[0], fz = region.max[2] - region.min[2];
  for (let i = 0, guard = 0; asms.length < count && guard < count * 4; guard++) {
    const id = rng.weighted(Object.entries(weights));
    const ki = k.with({ group: `${prefix}_${asms.length + 1}`, merge: false, wobble: (k.defaults.wobble ?? 0.012) * 0.7 });
    const parts = ITEMS[id].fn(ki, rng.fork(id + i), {});
    // reject items that cannot fit
    let hmax = 0, maxExt = 0, minExt = Infinity;
    for (const p of parts) hmax = Math.max(hmax, p.transform.position[1]);
    const ext = estimateFootprint(parts);
    maxExt = Math.max(ext[0], ext[2]); minExt = Math.min(ext[0], ext[2]);
    if (ext[1] > maxH) continue;
    if (minExt > Math.min(fx, fz) * 1.05 || maxExt > Math.max(fx, fz) * 1.05) continue;
    asms.push(parts);
    i++;
  }
  return scatterInto(asms, region, rng, { tilt });
}

function estimateFootprint(parts) {
  return partsBounds(parts).size;
}

/** Four legs under a rectangle footprint. Returns Part[]. */
export function fourLegs(k, rng, { w, d, h, inset = 0.04, t = 0.04, style = 'round', splay = 0, y0 = 0, color, name = 'leg' }) {
  const parts = [];
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const x = sx * (w / 2 - inset), z = sz * (d / 2 - inset);
      parts.push(...k.leg({ x, z, h, t, style, splay: [sx * splay, sz * splay], y0, color, name }));
    }
  }
  return parts;
}

export { pickColor, shade, varyColor, vadd, OL, assign };
