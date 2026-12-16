// MeshCrusher library: building fixtures (things that sit in / on walls).
// Convention: the piece faces +z, its back (the wall side) is at z = 0, bottom on the ground.

import * as OL from '../outlines.js';
import { thing, pickColor, shade, varyColor, rotateAbout } from '../build.js';
import { defineGenerator, num, int, choice, yesno } from '../params.js';

const WOODS = ['pine', 'oak', 'walnut', 'mahogany'];
const D2R = Math.PI / 180;

// ============================================================================ boarded-up window
export const boarded_window = defineGenerator({
  id: 'boarded_window', name: 'Boarded-up window', category: 'building',
  description: 'A window casing with rough planks nailed across it.',
  params: {
    width: num(0.6, 1.5),
    height: num(0.8, 1.9),
    boards: int(2, 8),
    pattern: choice(['horizontal', 'diagonal', 'cross', 'haphazard', 'covered', 'covered_vertical']),
    glass: choice(['intact', 'broken', 'none']),
    muntins: choice(['none', 'cross', 'vertical', 'grid']),
    sill: yesno(),
    frame: choice(['white', 'cream', 'green', 'wood']),
    wood: choice(WOODS),
  },
  build(P, rng, k0) {
    const w = P.num('width', 0.75, 1.15);
    const h = P.num('height', 1.0, 1.5);
    const pattern = P.pick('pattern', { horizontal: 3, diagonal: 2, cross: 1.5, haphazard: 3, covered: 1.5, covered_vertical: 1 });
    let nBoards = P.int('boards', 3, 6);
    const glass = P.pick('glass', { intact: 1, broken: 3, none: 1 });
    const muntins = P.pick('muntins', { none: 1, cross: 3, vertical: 1, grid: 1 });
    const sill = P.yes('sill', 0.75);
    const frameKind = P.pick('frame', { white: 2, cream: 2, green: 1, wood: 2 });
    const boardWood = P.pick('wood', { pine: 4, oak: 2, walnut: 1, mahogany: 0.5 });

    const FRAME_COLORS = { white: '#d8d4c6', cream: '#cfc19a', green: '#5f7460' };
    const frameC = frameKind === 'wood' ? pickColor(rng, rng.pick(['oak', 'walnut'])) : varyColor(FRAME_COLORS[frameKind], rng, 0.04);
    const fw = rng.range(0.065, 0.095);      // casing board width
    const fd = rng.range(0.07, 0.1);         // casing depth (out from the wall)
    const x0 = -w / 2, x1 = w / 2;
    const ix0 = x0 + fw, ix1 = x1 - fw, iy0 = fw, iy1 = h - fw;
    const parts = [];

    // ---- casing: two jambs, head and bottom rail, fused into one frame
    const kf = k0.with({ group: 'frame', color: frameC, color2: shade(frameC, -0.25) });
    parts.push(kf.block({ min: [x0, 0, 0], max: [ix0 + 0.004, h, fd], facing: '+z', name: 'jamb left' }));
    parts.push(kf.block({ min: [ix1 - 0.004, 0, 0], max: [x1, h, fd], facing: '+z', name: 'jamb right' }));
    parts.push(kf.block({ min: [x0 - 0.015, iy1 - 0.004, 0], max: [x1 + 0.015, h + 0.012, fd + 0.008], facing: '+z', name: 'head' }));
    parts.push(kf.block({ min: [x0, 0, 0], max: [x1, iy0 + 0.004, fd], facing: '+z', name: 'bottom rail' }));
    if (sill) {
      const so = rng.range(0.03, 0.06);
      parts.push(kf.block({ min: [x0 - so, -0.035, 0], max: [x1 + so, 0.004, fd + rng.range(0.035, 0.07)], facing: '+y', name: 'sill' }));
    }
    // glazing bars
    const mt = rng.range(0.022, 0.032), mz0 = fd * 0.25, mz1 = fd * 0.6;
    const vBars = muntins === 'cross' || muntins === 'vertical' ? [0] : muntins === 'grid' ? [-(ix1 - ix0) / 6, (ix1 - ix0) / 6] : [];
    const hBars = muntins === 'cross' ? [(iy0 + iy1) / 2 + rng.range(-0.05, 0.12)] : muntins === 'grid' ? [iy0 + (iy1 - iy0) / 3, iy0 + (2 * (iy1 - iy0)) / 3] : [];
    for (const x of vBars) parts.push(kf.block({ min: [x - mt / 2, iy0 - 0.004, mz0], max: [x + mt / 2, iy1 + 0.004, mz1], facing: '+z', name: 'glazing bar' }));
    for (const y of hBars) parts.push(kf.block({ min: [ix0 - 0.004, y - mt / 2, mz0], max: [ix1 + 0.004, y + mt / 2, mz1], facing: '+z', name: 'glazing bar' }));

    // ---- glass (its own un-fused group so it stays a thin sheet)
    const gz = fd * 0.42;
    const glassC = varyColor(rng.pick(['#39474d', '#2f3a44', '#4a5a52']), rng, 0.03);
    const kg = k0.with({ group: 'glass', merge: false, color: glassC, color2: shade(glassC, 0.35), wobble: 0 });
    if (glass === 'intact') {
      parts.push(kg.panel({ w: ix1 - ix0 + 0.01, h: iy1 - iy0 + 0.01, t: 0.005, center: [0, (iy0 + iy1) / 2, gz], facing: '+z', corner: 0, name: 'glass' }));
    } else if (glass === 'broken') {
      // jagged shards still stuck in the putty around the edges
      const n = rng.int(4, 7);
      for (let i = 0; i < n; i++) {
        const side = rng.int(0, 3);                    // 0 bottom, 1 top, 2 left, 3 right
        const horiz = side < 2;
        const span = horiz ? ix1 - ix0 : iy1 - iy0;
        const a = rng.range(0, 0.75) * span, len = rng.range(0.12, 0.4) * span;
        const b = Math.min(span, a + len);
        const reach = rng.range(0.08, 0.38) * (horiz ? iy1 - iy0 : ix1 - ix0);
        const tip = a + (b - a) * rng.range(0.2, 0.8);
        const mid = a + (b - a) * rng.range(0.35, 0.65);
        // triangle-ish shard with one extra notch point, in (along-edge, away-from-edge) coords
        const local = [[a, 0], [b, 0], [b - (b - tip) * 0.3, reach * rng.range(0.3, 0.6)], [tip, reach], [mid < tip ? mid : a + (tip - a) * 0.5, reach * rng.range(0.25, 0.5)]];
        const pts = local.map(([s, d]) => side === 0 ? [ix0 + s, iy0 + d] : side === 1 ? [ix0 + s, iy1 - d] : side === 2 ? [ix0 + d, iy0 + s] : [ix1 - d, iy0 + s]);
        if (OL.signedArea(pts) < 0) pts.reverse();
        if (!OL.isSimple(pts) || OL.area(pts) < 1e-4) continue;
        parts.push(kg.pillowAxis({ axis: 'z', outline: OL.polygon(pts, false), at: gz, thickness: 0.005, name: 'glass shard' }));
      }
    }

    // ---- boards nailed across the front of the casing
    const woodC = pickColor(rng, boardWood);
    const kb = k0.with({ group: 'boards', merge: false });
    const kn = k0.with({ group: 'nails', merge: false, wobble: 0, color: '#3a3532', color2: '#6b5a4a' });
    const zFace = fd + 0.002;
    const jx = w / 2 - fw / 2;                         // jamb centre lines, where the nails go
    const boards = [];                                  // { cy, ang, layer, bw, len }
    const spread = (i, n) => iy0 + ((i + 0.5) / n) * (iy1 - iy0);
    if (pattern === 'covered' || pattern === 'covered_vertical') {
      // Totally boarded over: planks side by side across the whole casing, each overlapping
      // the last by a couple of centimetres so the wobbly edges never leave a gap. The
      // 'boards' count is ignored; however many it takes.
      const vertical = pattern === 'covered_vertical';
      const span = vertical ? w : h;
      const overlap = 0.04;
      let pos = -rng.range(0.005, 0.03);
      const end = span + 0.005;
      for (let i = 0; pos < end && i < 40; i++) {
        const bw = Math.min(rng.range(0.1, 0.17), Math.max(0.09, end - pos + 0.02));
        boards.push({ vertical, c: pos + bw / 2, cy: pos + bw / 2, bw, ang: rng.range(-0.8, 0.8), layer: 0, lift: (i % 2) * 0.005 });
        pos += bw - overlap;
      }
    } else if (pattern === 'cross') {
      const diag = Math.atan2(h - 2 * fw, w - fw) / D2R;
      boards.push({ cy: h / 2 + rng.range(-0.04, 0.04), ang: diag + rng.range(-5, 5), layer: 0 });
      boards.push({ cy: h / 2 + rng.range(-0.04, 0.04), ang: -diag + rng.range(-5, 5), layer: 1 });
      const extra = Math.max(0, nBoards - 2);
      for (let i = 0; i < extra; i++) boards.push({ cy: spread(i, extra) + rng.range(-0.05, 0.05), ang: rng.range(-5, 5), layer: 2 });
    } else {
      for (let i = 0; i < nBoards; i++) {
        const cy = spread(i, nBoards) + rng.range(-0.06, 0.06) * (pattern === 'haphazard' ? 1.6 : 1);
        const ang = pattern === 'horizontal' ? rng.range(-4, 4)
          : pattern === 'diagonal' ? rng.range(12, 30) * (rng.chance(0.85) ? 1 : -1) * (boards.length && rng.chance(0.8) ? Math.sign(boards[0].ang) : 1)
          : rng.chance(0.3) ? rng.range(-38, 38) : rng.range(-12, 12);
        boards.push({ cy, ang, layer: pattern === 'haphazard' ? i % 2 : 0 });
      }
    }
    boards.forEach((b, i) => {
      const bw = b.bw ?? rng.range(0.085, 0.15);
      const bt = rng.range(0.016, 0.024);
      const ca = Math.cos(b.ang * D2R), sa = Math.sin(b.ang * D2R);
      // long enough to reach past both jambs, with uneven overhang at each end
      const reach = jx / Math.max(0.5, ca);
      const l0 = reach + rng.range(0.03, 0.14), l1 = reach + rng.range(0.03, 0.14);
      const z = zFace + b.layer * 0.022 + (b.lift || 0) + bt / 2;
      const col = varyColor(woodC, rng, 0.07);
      let from = [-l0 * ca, b.cy - l0 * sa, z], to = [l1 * ca, b.cy + l1 * sa, z];
      if (b.vertical) {
        const x = -w / 2 + b.c, e0 = rng.range(0.0, 0.05), e1 = rng.range(0.0, 0.06), lean = Math.tan(b.ang * D2R) * h / 2;
        from = [x - lean, -e0, z]; to = [x + lean, h + e1, z];
      }
      parts.push(kb.beam({ from, to, w: bw, w2: bw * rng.range(0.85, 1.1), d: bt, face: '+z', front: 0.004, color: col, color2: shade(col, -0.3), wobble: (k0.defaults.wobble || 0) * (b.bw ? 0.7 : 1.3), name: 'board' }));
      // two nails where the board crosses each jamb
      if (b.vertical) {
        // nailed to the head and the bottom rail instead of the jambs
        for (const ny0 of [fw / 2, h - fw / 2]) {
          const t = ny0 / h, bx = from[0] + (to[0] - from[0]) * t;
          for (const o of [-1, 1]) parts.push(kn.disc({ r: rng.range(0.006, 0.009), h: 0.004, axis: '+z', base: [bx + o * bw * 0.25 + rng.range(-0.01, 0.01), ny0 + rng.range(-0.012, 0.012), z + bt / 2 - 0.001], name: 'nail' }));
        }
      } else for (const sx of [-1, 1]) {
        const cx = sx * jx, cyN = b.cy + Math.tan(b.ang * D2R) * cx;
        const m = rng.chance(0.15) ? 1 : 2;
        for (let j = 0; j < m; j++) {
          const off = (m === 1 ? 0 : (j ? 1 : -1) * bw * 0.25) + rng.range(-0.01, 0.01);
          const nx = cx - sa * off + rng.range(-0.012, 0.012), ny = cyN + ca * off;
          parts.push(kn.disc({ r: rng.range(0.006, 0.009), h: 0.004, axis: '+z', base: [nx, ny, z + bt / 2 - 0.001], name: 'nail' }));
        }
      }
    });

    return thing('boarded_window', parts, { voxelSize: 0.007, blend: 0.009 }, { center: false });
  },
});

// ============================================================================ doors
const DOOR_PAINTS = { white: 'enamelWhite', cream: 'cream', green: 'greenPaint', blue: 'bluePaint', grey: 'greyPaint', red: 'oxblood', navy: 'navyEnamel' };
// panel layouts, top to bottom: [share of the height, columns]
const PANEL_LAYOUTS = {
  six: [[0.2, 2], [0.42, 2], [0.38, 2]],
  four: [[0.6, 2], [0.4, 2]],
  two: [[0.55, 1], [0.45, 1]],
  five_cross: [[0.2, 1], [0.2, 1], [0.2, 1], [0.2, 1], [0.2, 1]],
};

/**
 * One door leaf in its closed position: x in [xa, xb], y in [y0, y1], back face at zb, t thick,
 * front (+z) carries the detail. Returns { body: Part[], glass: Part[] }.
 */
function doorLeaf(k0, rng, { style, xa, xb, y0, y1, zb, t, color, panels, hingeSign, glassColor }) {
  const lw = xb - xa, lh = y1 - y0, zf = zb + t;
  const body = [], glass = [];
  if (style === 'plank') {
    // ledge-and-brace: vertical planks, with ledges and diagonal braces nailed across the front
    const kp = k0.with({ group: 'door', merge: false });
    const n = Math.max(3, Math.round(lw / rng.range(0.11, 0.16)));
    const pw = lw / n, tp = t - 0.02;
    for (let i = 0; i < n; i++) {
      const c = varyColor(color, rng, 0.06);
      body.push(kp.block({ min: [xa + i * pw + 0.0015, y0 + rng.range(0, 0.012), zb], max: [xa + (i + 1) * pw - 0.0015, y1 - rng.range(0, 0.012), zb + tp], facing: '+z', corner: 0.004, front: 0.004, color: c, color2: shade(c, -0.3), name: 'plank' }));
    }
    const lc = shade(color, -0.08), lhh = rng.range(0.09, 0.12), inset = 0.035;
    const tall = lh > 1.3;
    const ys = tall ? [y0 + 0.22, y0 + lh * 0.52, y1 - 0.22] : [y0 + Math.min(0.18, lh * 0.22), y1 - Math.min(0.18, lh * 0.22)];
    for (const y of ys) body.push(kp.block({ min: [xa + inset, y - lhh / 2, zb + tp - 0.002], max: [xb - inset, y + lhh / 2, zf], facing: '+z', corner: 0.006, front: 0.005, color: lc, color2: shade(lc, -0.3), name: 'ledge' }));
    // braces rise away from the hinge side
    const xh = hingeSign < 0 ? xa + inset + 0.05 : xb - inset - 0.05, xl = hingeSign < 0 ? xb - inset - 0.05 : xa + inset + 0.05;
    for (let i = 0; i + 1 < ys.length; i++) {
      body.push(kp.beam({ from: [xh, ys[i] + lhh * 0.3, zb + tp + 0.009], to: [xl, ys[i + 1] - lhh * 0.3, zb + tp + 0.009], w: 0.09, d: 0.018, face: '+z', front: 0.005, color: lc, color2: shade(lc, -0.3), name: 'brace' }));
    }
    return { body, glass, ledges: ys };
  }
  const k = k0.with({ group: 'door', color, color2: shade(color, -0.22) });
  if (style === 'flush') {
    // one big sheet: keep the edge wobble small or the whole door goes banana-shaped
    body.push(k.block({ min: [xa, y0, zb], max: [xb, y1, zf], facing: '+z', corner: 0.006, front: 0.005, wobble: Math.min(k0.defaults.wobble || 0, 0.004), name: 'door leaf' }));
    return { body, glass };
  }
  // framed construction (panel / glazed): stiles and rails full thickness, thinner fields between
  const sw = Math.min(0.11, lw * 0.14), topR = 0.11, botR = rng.range(0.18, 0.24), midR = 0.095;
  const fieldBack = zb + 0.006, fieldFront = zf - 0.015;
  const stile = (x0, x1, name) => body.push(k.block({ min: [x0, y0, zb], max: [x1, y1, zf], facing: '+z', corner: 0.004, front: 0.004, name }));
  const rail = (ya, yb, name, x0 = xa + sw - 0.004, x1 = xb - sw + 0.004) => body.push(k.block({ min: [x0, ya, zb], max: [x1, yb, zf], facing: '+z', corner: 0.004, front: 0.004, name }));
  stile(xa, xa + sw, 'hinge stile'); stile(xb - sw, xb, 'lock stile');
  rail(y1 - topR, y1, 'top rail'); rail(y0, y0 + botR, 'bottom rail');
  const ix0 = xa + sw, ix1 = xb - sw;
  let iyTop = y1 - topR;
  const iy0 = y0 + botR;
  let layout = (PANEL_LAYOUTS[panels] || PANEL_LAYOUTS.four).map((r) => r.slice());
  if (style === 'glazed') {
    // glass in the upper part, panels below a lock rail
    const gh = (iyTop - iy0) * rng.range(0.42, 0.6);
    const gy0 = iyTop - gh;
    const cols = rng.int(2, 3), rows = Math.max(1, Math.round(gh / ((ix1 - ix0) / cols) * rng.range(0.6, 1)));
    const bar = 0.024;
    for (let c = 1; c < cols; c++) { const x = ix0 + ((ix1 - ix0) * c) / cols; body.push(k.block({ min: [x - bar / 2, gy0 - 0.004, zb + t * 0.25], max: [x + bar / 2, iyTop + 0.004, zf - 0.006], facing: '+z', corner: 0.003, name: 'glazing bar' })); }
    for (let r = 1; r < rows; r++) { const y = gy0 + (gh * r) / rows; body.push(k.block({ min: [ix0 - 0.004, y - bar / 2, zb + t * 0.25], max: [ix1 + 0.004, y + bar / 2, zf - 0.006], facing: '+z', corner: 0.003, name: 'glazing bar' })); }
    glass.push(k0.with({ group: 'door_glass', merge: false, wobble: 0, color: glassColor, color2: shade(glassColor, 0.35) }).panel({ w: ix1 - ix0 + 0.012, h: gh + 0.012, t: 0.005, center: [(ix0 + ix1) / 2, gy0 + gh / 2, zb + t * 0.5], facing: '+z', corner: 0, name: 'door glass' }));
    rail(gy0 - midR, gy0, 'lock rail');
    iyTop = gy0 - midR;
    layout = rng.chance(0.5) ? [[1, 2]] : [[1, 1]];
  }
  // panel rows
  const usable = iyTop - iy0 - midR * (layout.length - 1);
  let yTop = iyTop;
  layout.forEach(([share, cols], ri) => {
    const rh = usable * share;
    const ya = yTop - rh;
    if (ri < layout.length - 1) rail(ya - midR, ya, ri === Math.floor((layout.length - 1) / 2) ? 'lock rail' : 'rail');
    const mw = sw * 0.8;
    const cw = (ix1 - ix0 - mw * (cols - 1)) / cols;
    for (let c = 0; c < cols; c++) {
      const cx0 = ix0 + c * (cw + mw), cx1 = cx0 + cw;
      if (c > 0) body.push(k.block({ min: [cx0 - mw, ya - 0.004, zb], max: [cx0, yTop + 0.004, zf], facing: '+z', corner: 0.004, front: 0.004, name: 'muntin' }));
      // recessed field with a raised, slightly pillowy centre
      body.push(k.block({ min: [cx0 - 0.004, ya - 0.004, fieldBack], max: [cx1 + 0.004, yTop + 0.004, fieldFront], facing: '+z', corner: 0, front: 0.002, name: 'panel field' }));
      const m = Math.min(0.03, cw * 0.14, rh * 0.14);
      if (cw > 0.1 && rh > 0.1) body.push(k.block({ min: [cx0 + m, ya + m, fieldFront - 0.004], max: [cx1 - m, yTop - m, zf - 0.003], facing: '+z', corner: 0.008, front: 0.009, name: 'raised panel' }));
    }
    yTop = ya - midR;
  });
  return { body, glass };
}

/** Handle furniture on the front face at (x, y); dirSign points from the handle toward the hinge. */
function doorHandle(kh, rng, { kind, x, y, z, dirSign }) {
  const parts = [];
  if (kind === 'none') return parts;
  if (kind === 'knob') {
    parts.push(kh.disc({ r: 0.03, h: 0.008, axis: '+z', base: [x, y, z], name: 'rose' }));
    parts.push(kh.rod({ from: [x, y, z + 0.004], to: [x, y, z + 0.04], t: 0.018, name: 'knob neck' }));
    parts.push(kh.pillow({ outline: OL.circle(rng.range(0.026, 0.032), 10), center: [x, y, z + 0.052], n: '+z', name: 'knob' }));
    parts.push(kh.pillow({ outline: OL.capsule(0.03, 0.012), center: [x, y - 0.1, z + 0.002], u: [0, 1, 0], v: [-1, 0, 0], thickness: 0.005, color: '#1c1a19', name: 'keyhole' }));
  } else if (kind === 'lever') {
    parts.push(kh.block({ min: [x - 0.022, y - 0.11, z - 0.001], max: [x + 0.022, y + 0.05, z + 0.006], facing: '+z', corner: 0.008, name: 'backplate' }));
    parts.push(kh.rod({ from: [x, y, z + 0.004], to: [x, y, z + 0.045], t: 0.018, name: 'lever neck' }));
    parts.push(kh.rod({ from: [x, y, z + 0.042], to: [x + dirSign * 0.11, y - 0.006, z + 0.042], t: 0.02, t2: 0.015, name: 'lever' }));
    parts.push(kh.pillow({ outline: OL.capsule(0.026, 0.011), center: [x, y - 0.075, z + 0.006], u: [0, 1, 0], v: [-1, 0, 0], thickness: 0.004, color: '#1c1a19', name: 'keyhole' }));
  } else if (kind === 'ring') {
    parts.push(kh.disc({ r: 0.028, h: 0.01, axis: '+z', base: [x, y, z], name: 'ring boss' }));
    parts.push(kh.pillow({ outline: OL.horseshoe(0.055, 0.012, 24, 90), center: [x, y - 0.045, z + 0.014], n: '+z', thickness: 0.012, name: 'ring pull' }));
  } else if (kind === 'latch') {
    parts.push(kh.block({ min: [x - 0.018, y - 0.09, z - 0.001], max: [x + 0.018, y + 0.09, z + 0.005], facing: '+z', corner: 0.01, name: 'latch plate' }));
    parts.push(kh.pillow({ outline: OL.strokePath([[0, -0.05], [0.03, -0.02], [0.03, 0.03], [0, 0.055]], 0.014, { smooth: 1 }), center: [x, y, z + 0.006], u: [0, 0, 1], v: [0, 1, 0], thickness: 0.014, name: 'grip' }));
    parts.push(kh.rod({ from: [x - dirSign * 0.02, y + 0.075, z + 0.012], to: [x + dirSign * 0.03, y + 0.082, z + 0.012], t: 0.012, name: 'thumb piece' }));
  }
  return parts;
}

export const door = defineGenerator({
  id: 'door', name: 'Door', category: 'building',
  description: 'Panelled, plank, glazed, flush and stable doors, with or without a frame, open or shut.',
  params: {
    style: choice(['panel', 'plank', 'glazed', 'flush', 'stable']),
    panels: choice(['six', 'four', 'two', 'five_cross']),
    width: num(0.68, 1.05),
    height: num(1.85, 2.25),
    open: num(0, 110, 1),
    hinge: choice(['left', 'right']),
    handle: choice(['knob', 'lever', 'ring', 'latch', 'none']),
    frame: yesno(),
    finish: choice(['white', 'cream', 'green', 'blue', 'grey', 'red', 'navy', 'pine', 'oak', 'walnut', 'mahogany', 'weathered']),
    metal: choice(['brass', 'iron', 'chrome']),
    kickplate: yesno(),
    letterbox: yesno(),
  },
  build(P, rng, k0) {
    const style = P.pick('style', { panel: 4, plank: 3, glazed: 2, flush: 1.5, stable: 1.5 });
    const planky = style === 'plank' || style === 'stable';
    const panels = P.pick('panels', { six: 2, four: 3, two: 1.5, five_cross: 1.5 });
    const lw = P.num('width', 0.74, 0.92);
    const lh = P.num('height', 1.95, 2.1);
    const openRaw = P.raw('open');
    const open = openRaw === null || openRaw === undefined || openRaw === '' ? (rng.chance(0.6) ? 0 : rng.range(8, 85)) : P.num('open');
    const hingeSign = P.pick('hinge') === 'left' ? -1 : 1;                 // x side the hinges are on
    const handleKind = P.pick('handle', planky ? { latch: 3, ring: 2, knob: 0.5 } : style === 'flush' ? { lever: 3, knob: 1 } : { knob: 3, lever: 1.5 });
    const hasFrame = P.yes('frame', 0.8);
    const finish = P.pick('finish', planky ? { weathered: 3, pine: 2, oak: 2, green: 1, blue: 1, red: 1 } : { white: 2, cream: 2, green: 1.5, blue: 1, grey: 1, red: 1, navy: 1, oak: 1.5, walnut: 1, mahogany: 1, pine: 1 });
    const metalName = P.pick('metal', planky ? { iron: 4, brass: 1 } : { brass: 3, iron: 1, chrome: 1 });
    const kick = !planky && P.yes('kickplate', style === 'flush' ? 0.5 : 0.15);
    const letter = !planky && P.yes('letterbox', 0.3);

    const color = pickColor(rng, finish === 'weathered' ? 'weatheredWood' : DOOR_PAINTS[finish] || finish);
    const metal = pickColor(rng, { brass: 'brass', iron: 'castIron', chrome: 'chrome' }[metalName]);
    const glassColor = varyColor(rng.pick(['#39474d', '#2f3a44', '#55636a']), rng, 0.03);
    const t = planky ? 0.05 : 0.044;
    const fd = 0.11, fw = rng.range(0.06, 0.085), gap = 0.004;
    const zb = (fd - t) / 2, zf = zb + t;
    const xa = -lw / 2, xb = lw / 2, y0 = 0.006, y1 = y0 + lh;
    const parts = [];

    // ---- frame (stays put; the leaf swings in it)
    if (hasFrame) {
      const fc = planky ? shade(color, -0.12) : rng.chance(0.6) ? color : pickColor(rng, 'enamelWhite');
      const kf = k0.with({ group: 'frame', color: fc, color2: shade(fc, -0.25) });
      parts.push(kf.block({ min: [xa - gap - fw, 0, 0], max: [xa - gap, y1 + gap + 0.004, fd], facing: '+z', name: 'jamb left' }));
      parts.push(kf.block({ min: [xb + gap, 0, 0], max: [xb + gap + fw, y1 + gap + 0.004, fd], facing: '+z', name: 'jamb right' }));
      parts.push(kf.block({ min: [xa - gap - fw - 0.012, y1 + gap, 0], max: [xb + gap + fw + 0.012, y1 + gap + fw, fd + 0.006], facing: '+z', name: 'head' }));
      if (rng.chance(0.5)) parts.push(kf.block({ min: [xa - gap, -0.002, 0.01], max: [xb + gap, 0.014, fd - 0.01], facing: '+y', color: shade(fc, -0.15), name: 'threshold' }));
    }

    // ---- leaf / leaves
    const hx = hingeSign < 0 ? xa : xb;                 // hinge edge
    const lx = hingeSign < 0 ? xb : xa;                 // latch edge
    const kh = k0.with({ group: 'hardware', merge: false, wobble: 0, color: metal, color2: shade(metal, -0.3) });
    const swing = (leafParts, deg) => (deg > 0.5 ? rotateAbout(leafParts, [hx, 0, zf], [0, hingeSign * deg, 0]) : leafParts);
    const handleX = lx + hingeSign * (planky ? 0.09 : 0.065);
    const butt = (y) => kh.rod({ from: [hx - hingeSign * 0.004, y - 0.045, zf + 0.004], to: [hx - hingeSign * 0.004, y + 0.045, zf + 0.004], t: 0.014, caps: 'flat', name: 'hinge' });
    const strap = (y) => kh.beam({ from: [hx + -hingeSign * -0.0 , y, zf + 0.004], to: [hx - hingeSign * Math.min(0.42, lw * 0.55), y, zf + 0.004], w: 0.045, w2: 0.022, d: 0.007, face: '+z', caps: 'round', name: 'strap hinge' });

    const sections = style === 'stable'
      ? (() => { const split = y0 + lh * rng.range(0.5, 0.58); return [{ a: y0, b: split - 0.004, deg: open * (rng.chance(0.5) ? 0 : 1) }, { a: split + 0.004, b: y1, deg: open }]; })()
      : [{ a: y0, b: y1, deg: open }];
    sections.forEach((sec, si) => {
      const leaf = doorLeaf(k0, rng, { style: style === 'stable' ? 'plank' : style, xa, xb, y0: sec.a, y1: sec.b, zb, t, color, panels, hingeSign, glassColor });
      const lp = [...leaf.body, ...leaf.glass];
      const sh = sec.b - sec.a;
      if (planky) {
        const ys = leaf.ledges || [];
        for (const y of ys.length > 2 ? [ys[0], ys[ys.length - 1]] : ys) lp.push(strap(y));
      } else {
        for (const f of [0.1, 0.5, 0.9]) lp.push(butt(sec.a + sh * f));
      }
      const handleY = style === 'stable' ? (si === 0 ? sec.b - 0.16 : sec.a + 0.2) : y0 + rng.range(0.98, 1.06);
      if (style !== 'stable' || si === 0 || handleKind === 'latch') lp.push(...doorHandle(kh, rng, { kind: style === 'stable' && si === 1 ? 'ring' : handleKind, x: handleX, y: handleY, z: zf, dirSign: hingeSign }));
      if (si === 0 && kick) lp.push(kh.block({ min: [xa + 0.03, sec.a + 0.03, zf - 0.001], max: [xb - 0.03, sec.a + rng.range(0.16, 0.22), zf + 0.004], facing: '+z', corner: 0.004, front: 0.002, name: 'kickplate' }));
      if (si === 0 && letter) {
        const ly = y0 + rng.range(0.72, 0.85);
        lp.push(kh.block({ min: [-0.13, ly - 0.03, zf - 0.001], max: [0.13, ly + 0.03, zf + 0.006], facing: '+z', corner: 0.008, name: 'letterbox' }));
        lp.push(kh.block({ min: [-0.105, ly - 0.012, zf + 0.004], max: [0.105, ly + 0.012, zf + 0.008], facing: '+z', corner: 0.004, color: '#1c1a19', name: 'letter slot' }));
      }
      parts.push(...swing(lp, sec.deg));
    });

    return thing('door', parts, { voxelSize: 0.008, blend: 0.009 }, { center: false });
  },
});
