// Farm / yard generators. Builder functions (buildX(k, rng, opts) -> Part[] at the origin, on
// y = 0) are exported too so the junk generators can reuse them.
import * as OL from '../outlines.js';
import { thing, pickColor, shade, varyColor, rotateAbout, translateParts, placeParts, settle, partsBounds, pileUp } from '../build.js';
import { defineGenerator, num, int, choice, yesno } from '../params.js';
import { fillRegion } from './common.js';
import * as IT from './items.js';

const isRaw = (k) => k.defaults.merge === false;

// ============================================================================ crate
export function buildCrate(k, rng, o = {}) {
  const style = o.style || rng.pick(['slatted', 'slatted', 'solid', 'tea_chest']);
  const w = o.w ?? rng.range(0.4, 0.65), d = o.d ?? w * rng.range(0.6, 0.8), h = o.h ?? rng.range(0.25, 0.42);
  const col = o.color || pickColor(rng, rng.pick(['pine', 'weatheredWood', 'oak', 'pine']));
  const kc = k.with({ color: col, color2: shade(col, -0.08) });
  const parts = [];
  const wall = style === 'tea_chest' ? 0.014 : 0.022;
  parts.push(kc.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '+z', corner: 0.006, front: 0.004, name: 'crate' }));
  if (isRaw(k)) return parts;
  const open = style !== 'tea_chest' || rng.chance(0.5);
  if (open) parts.push(kc.cavity({ min: [-w / 2 + wall, 0.014, -d / 2 + wall], max: [w / 2 - wall, h + 0.05, d / 2 - wall], facing: '+y', name: 'crate hollow' }));
  if (style === 'slatted') {
    const n = rng.int(3, 4);
    const post = 0.04;
    const gap = rng.range(0.012, 0.03);
    for (let i = 1; i < n; i++) {
      const y = (h * i) / n;
      parts.push(kc.cavity({ min: [-w / 2 + post, y - gap / 2, -d / 2 - 0.02], max: [w / 2 - post, y + gap / 2, d / 2 + 0.02], facing: '+z', name: 'slat gap' }));
      parts.push(kc.cavity({ min: [-w / 2 - 0.02, y - gap / 2, -d / 2 + post], max: [w / 2 + 0.02, y + gap / 2, d / 2 - post], facing: '+x', name: 'slat gap' }));
    }
  } else {
    // hand holds on the ends
    for (const sx of [-1, 1]) {
      parts.push(kc.extrude({ axis: 'x', outline: OL.translate(OL.capsule(Math.min(0.12, d * 0.4), 0.03), 0, h * 0.75), from: sx * (w / 2 + 0.02), to: sx * (w / 2 - 0.05), op: 'subtract', front: 0.002, wobble: 0, name: 'hand hold' }));
    }
    if (style === 'tea_chest') {
      const metal = pickColor(rng, 'galvanized');
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        parts.push(kc.block({ min: [sx * w / 2 - 0.015, 0, sz * d / 2 - 0.015], max: [sx * w / 2 + 0.015, h, sz * d / 2 + 0.015], facing: '+z', corner: 0.004, name: 'edge strip', color: metal }));
      }
    }
  }
  return parts;
}

export const crate = defineGenerator({
  id: 'crate', name: 'Crate', category: 'farm',
  params: {
    style: choice(['slatted', 'solid', 'tea_chest']),
    width: num(0.3, 0.8),
    height: num(0.2, 0.6),
    stack: int(1, 3),
    contents: choice(['none', 'apples', 'potatoes', 'onions', 'junk', 'straw']),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const w = P.num('width', 0.4, 0.65), h = P.num('height', 0.25, 0.42);
    const stack = P.int('stack', 1, 3);
    const contents = P.pick('contents', { none: 2, apples: 2, potatoes: 2, onions: 1, junk: 2, straw: 1 });
    const d = w * rng.range(0.6, 0.8);
    const col = pickColor(rng, rng.pick(['pine', 'weatheredWood', 'oak']));
    const parts = [];
    let y = 0;
    for (let i = 0; i < stack; i++) {
      const kc = k0.with({ group: `crate_${i + 1}` });
      const off = [rng.range(-0.04, 0.04), y, rng.range(-0.04, 0.04)];
      const yaw = rng.range(-8, 8);
      let c = buildCrate(kc, rng, { style, w, d, h, color: varyColor(col, rng, 0.04) });
      c = placeParts(c, { position: off, rotation: [0, yaw, 0] });
      parts.push(...c);
      if (i === stack - 1 && contents !== 'none') {
        const region = { min: [off[0] - w / 2 + 0.03, y + 0.016, off[2] - d / 2 + 0.03], max: [off[0] + w / 2 - 0.03, y + h + 0.1, off[2] + d / 2 - 0.03] };
        if (contents === 'straw') {
          parts.push(k0.puff({ w: w - 0.04, d: d - 0.04, thickness: h * 0.7, center: [off[0], y + h * 0.6, off[2]], group: 'straw', color: pickColor(rng, 'straw'), color2: pickColor(rng, 'burlap'), wobble: 0.05, name: 'straw' }));
        } else {
          const theme = contents === 'junk' ? 'junk' : { apples: { apple: 1 }, potatoes: { potato: 1 }, onions: { onion: 1 } }[contents];
          const n = contents === 'junk' ? rng.int(4, 9) : rng.int(8, 20);
          parts.push(...fillRegion(k0, rng, region, { theme, count: n, prefix: 'content' }));
        }
      }
      y += h - 0.004;
    }
    return thing('crate', parts, { voxelSize: 0.007, blend: 0.006 });
  },
});

// ============================================================================ barrel
export function buildBarrel(k, rng, o = {}) {
  const style = o.style || rng.pick(['wine', 'rain', 'keg', 'oil_drum']);
  const H = o.h ?? ({ wine: [0.8, 0.95], rain: [0.75, 0.95], keg: [0.4, 0.55], oil_drum: [0.85, 0.9] }[style].reduce((a, b) => rng.range(a, b)));
  const R = o.r ?? H * ({ wine: [0.32, 0.38], rain: [0.32, 0.4], keg: [0.36, 0.44], oil_drum: [0.33, 0.34] }[style].reduce((a, b) => rng.range(a, b)));
  const metal = style === 'oil_drum';
  const col = o.color || (metal ? pickColor(rng, rng.pick(['rust', 'redEnamel', 'navyEnamel', 'greenPaint', 'galvanized'])) : pickColor(rng, rng.pick(['oak', 'weatheredWood', 'walnut'])));
  const hoop = pickColor(rng, rng.pick(['castIron', 'rust', 'galvanized']));
  const kb = k.with({ color: col, color2: metal ? pickColor(rng, 'rust') : shade(col, -0.1) });
  const bulge = style === 'wine' || style === 'keg' ? rng.range(1.12, 1.22) : style === 'rain' ? rng.range(1.0, 1.08) : 1;
  const r0 = R / bulge;
  const prof = [];
  for (let i = 0; i <= 6; i++) {
    const t = i / 6;
    prof.push([r0 + (R - r0) * Math.sin(Math.PI * t), H * t]);
  }
  const parts = [];
  const open = !isRaw(k) && (style === 'rain' || (o.open ?? false));
  if (isRaw(k)) parts.push(kb.disc({ r: R * 0.97, h: H, base: [0, 0, 0], name: 'barrel', front: 0.02 }));
  else if (open) parts.push(...kb.lathe({ profile: prof, name: 'barrel', hollow: { wall: 0.024, floor: 0.03 } }));
  else parts.push(...kb.lathe({ profile: prof, mode: 'solid', name: 'barrel' }));
  const rAt = (y) => r0 + (R - r0) * Math.sin(Math.PI * (y / H));
  const hoops = metal ? [0.32, 0.66] : style === 'keg' ? [0.1, 0.3, 0.7, 0.9] : [0.06, 0.2, 0.8, 0.94];
  for (const f of hoops) {
    const y = H * f;
    const hh = metal ? 0.018 : 0.035;
    parts.push(...kb.ring({ r: rAt(y) + (metal ? 0.008 : 0.006), h: hh, t: 0.014, base: [0, y - hh / 2, 0], color: metal ? col : hoop, name: metal ? 'rib' : 'hoop' }));
  }
  if (open) {
    if (style === 'rain') parts.push(k.with({ merge: true }).disc({ r: r0 - 0.03, h: 0.01, base: [0, H * rng.range(0.5, 0.85), 0], color: pickColor(rng, rng.pick(['navyEnamel', 'greenPaint'])), name: 'water', front: 0.002 }));
  } else if (metal) {
    parts.push(kb.disc({ r: R * 0.25, h: 0.01, base: [R * 0.5, H - 0.004, 0], color: hoop, name: 'bung' }));
  }
  return parts;
}

export const barrel = defineGenerator({
  id: 'barrel', name: 'Barrel', category: 'farm',
  params: {
    style: choice(['wine', 'rain', 'keg', 'oil_drum']),
    height: num(0.35, 1.0),
    lying: yesno(),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const h = P.num('height', ...({ wine: [0.8, 0.95], rain: [0.75, 0.95], keg: [0.4, 0.55], oil_drum: [0.85, 0.9] }[style]));
    const lying = P.yes('lying', style === 'keg' ? 0.4 : style === 'rain' ? 0 : 0.15);
    let parts = buildBarrel(k0.with({ group: 'barrel' }), rng, { style, h });
    if (lying) parts = settle(placeParts(parts, { rotation: [90, rng.range(-30, 30), 0] }));
    return thing('barrel', parts, { voxelSize: 0.01, blend: 0.01 });
  },
});

// ============================================================================ bucket
export function buildBucket(k, rng, o = {}) {
  const style = o.style || rng.pick(['galvanized', 'wooden', 'enamel']);
  const H = o.h ?? rng.range(0.22, 0.32);
  const rt = H * rng.range(0.5, 0.6), rb = rt * rng.range(0.72, 0.85);
  const col = style === 'galvanized' ? pickColor(rng, 'galvanized') : style === 'wooden' ? pickColor(rng, rng.pick(['oak', 'weatheredWood'])) : pickColor(rng, rng.pick(['enamelWhite', 'cream', 'mint', 'redEnamel']));
  const kb = k.with({ color: col, color2: style === 'galvanized' ? pickColor(rng, 'rust') : null });
  const prof = [[rb, 0], [rt, H]];
  const parts = [];
  if (isRaw(k)) parts.push(...kb.lathe({ profile: prof, mode: 'silhouette', copies: 1, name: 'bucket' }));
  else {
    parts.push(...kb.lathe({ profile: prof, name: 'bucket', hollow: { wall: style === 'wooden' ? 0.016 : 0.009, floor: 0.012 } }));
    // rolled rim
    parts.push(...kb.lathe({ profile: [[rt - 0.003, H - 0.008], [rt - 0.003, H + 0.002]], mode: 'shell', wall: 0.013, gores: 14, name: 'rolled rim' }));
    if (style === 'galvanized') for (const f of [0.35, 0.65]) parts.push(...kb.ring({ r: rb + (rt - rb) * f + 0.004, h: 0.012, t: 0.01, base: [0, H * f, 0], name: 'rib' }));
    else if (style === 'wooden') { const hc = pickColor(rng, 'castIron'); for (const f of [0.15, 0.8]) parts.push(...kb.ring({ r: rb + (rt - rb) * f + 0.005, r2: rb + (rt - rb) * (f + 0.02 / H) + 0.005, h: 0.02, t: 0.012, base: [0, H * f, 0], color: hc, name: 'hoop' })); }

    if (o.contents) parts.push(k.disc({ r: rb + (rt - rb) * 0.6 - 0.01, h: 0.01, base: [0, H * rng.range(0.3, 0.7), 0], color: o.contents, name: 'contents', front: 0.004 }));
  }
  // bail
  const kh = k.with({ group: (k.defaults.group || 'bucket') + '_bail', merge: false, color: pickColor(rng, rng.pick(['galvanized', 'castIron'])) });
  const up = rng.chance(0.4);
  const path = [];
  for (let i = 0; i <= 14; i++) { const a = Math.PI * (i / 14); path.push([-Math.cos(a) * (rt + 0.01), Math.sin(a) * rt * 0.9]); }
  const ang = up ? 0 : rng.range(50, 85) * (rng.chance(0.5) ? 1 : -1);
  const a = (ang * Math.PI) / 180;
  parts.push(kh.pillow({ outline: OL.strokePath(path, 0.007), center: [0, H * 0.88, 0], u: [1, 0, 0], v: [0, Math.cos(a), Math.sin(a)], name: 'bail' }));
  if (rng.chance(0.6)) parts.push(kh.rod({ from: [-0.05, H * 0.88 + rt * 0.9 * Math.cos(a), rt * 0.9 * Math.sin(a)], to: [0.05, H * 0.88 + rt * 0.9 * Math.cos(a), rt * 0.9 * Math.sin(a)], t: 0.022, name: 'grip', color: pickColor(rng, rng.pick(['pine', 'walnut'])) }));
  return parts;
}

export const bucket = defineGenerator({
  id: 'bucket', name: 'Bucket', category: 'farm',
  params: { style: choice(['galvanized', 'wooden', 'enamel']), height: num(0.18, 0.36), contents: choice(['empty', 'water', 'coal', 'milk']) },
  build(P, rng, k0) {
    const style = P.pick('style');
    const h = P.num('height', 0.22, 0.32);
    const c = P.pick('contents');
    const cc = { empty: null, water: pickColor(rng, 'navyEnamel'), coal: pickColor(rng, 'castIron'), milk: pickColor(rng, 'enamelWhite') }[c];
    return thing('bucket', buildBucket(k0.with({ group: 'bucket' }), rng, { style, h, contents: cc }), { voxelSize: 0.004, blend: 0.005 });
  },
});

// ============================================================================ milk churn
export const milk_churn = defineGenerator({
  id: 'milk_churn', name: 'Milk churn', category: 'farm',
  params: { style: choice(['churn', 'cream_can']), height: num(0.3, 0.75), lid: choice(['on', 'off']) },
  build(P, rng, k0) {
    const style = P.pick('style', { churn: 3, cream_can: 1 });
    const H = P.num('height', ...(style === 'churn' ? [0.6, 0.72] : [0.32, 0.45]));
    const lidOn = P.pick('lid', { on: 3, off: 1 }) === 'on';
    const col = pickColor(rng, rng.pick(['galvanized', 'galvanized', 'chrome']));
    const k = k0.with({ group: 'churn', color: col, color2: pickColor(rng, 'rust') });
    const R = H * (style === 'churn' ? rng.range(0.22, 0.26) : rng.range(0.28, 0.33));
    const rn = R * rng.range(0.5, 0.6);
    const prof = style === 'churn'
      ? [[R * 0.97, 0], [R, 0.02], [R, H * 0.62], [R * 0.95, H * 0.66], [rn * 1.05, H * 0.82], [rn, H * 0.86], [rn, H * 0.96], [rn * 1.12, H]]
      : [[R * 0.97, 0], [R, 0.02], [R, H * 0.75], [rn * 1.1, H * 0.88], [rn, H * 0.92], [rn * 1.08, H]];
    const parts = k.lathe({ profile: prof, mode: 'silhouette', copies: 4, name: 'churn body' });
    parts.push(k.disc({ r: R + 0.006, h: 0.03, base: [0, 0, 0], name: 'foot ring', front: 0.004 }));
    if (style === 'churn') {
      parts.push(k.disc({ r: R + 0.005, h: 0.025, base: [0, H * 0.5, 0], name: 'band', front: 0.004 }));
      for (const sx of [-1, 1]) {
        const ear = OL.horseshoe(0.04, 0.014, 110, sx > 0 ? 180 : 0);
        parts.push(k.pillow({ outline: OL.translate(ear, sx * (R * 0.85 + 0.03), H * 0.7), center: [0, 0, 0], n: '+z', name: 'handle', blend: 0.004 }));
      }
    } else {
      const path = []; for (let i = 0; i <= 12; i++) { const a = Math.PI * (i / 12); path.push([-Math.cos(a) * rn * 1.3, Math.sin(a) * rn * 1.4]); }
      parts.push(k0.with({ group: 'bail', merge: false, color: col }).pillow({ outline: OL.strokePath(path, 0.008), center: [0, H * 0.9, 0], u: [1, 0, 0], v: [0, 1, 0], name: 'bail' }));
    }
    const kl = k0.with({ group: 'lid', color: col });
    let lid = kl.lathe({ profile: [[rn * 0.85, 0], [rn * 0.85, 0.04], [rn * 1.2, 0.045], [rn * 1.15, 0.06], [rn * 0.5, 0.075], [0.02, 0.08]], name: 'churn lid' });
    lid.push(...kl.knob({ at: [0, 0.075, 0], n: 'up', r: 0.02, depth: 0.025, style: 'mushroom', name: 'lid grip' }));
    lid = lidOn ? translateParts(lid, [0, H - 0.04, 0]) : translateParts(settle(placeParts(lid, { rotation: [rng.range(60, 100), 0, 0] })), [R + rn + 0.06, 0, rng.range(-0.1, 0.1)]);
    parts.push(...lid);
    return thing('milk_churn', parts, { voxelSize: 0.005, blend: 0.008 });
  },
});

// ============================================================================ hay bale
export const hay_bale = defineGenerator({
  id: 'hay_bale', name: 'Hay bale', category: 'farm',
  params: { style: choice(['square', 'round', 'loose']), stack: int(1, 3), wrapped: yesno() },
  build(P, rng, k0) {
    const style = P.pick('style', { square: 3, round: 2, loose: 1 });
    const stack = P.int('stack', 1, 3);
    const wrapped = P.yes('wrapped', 0.25);
    const straw = pickColor(rng, 'straw');
    const parts = [];
    if (style === 'square') {
      const L = rng.range(0.85, 1.05), W = rng.range(0.42, 0.5), H = rng.range(0.33, 0.4);
      let y = 0;
      for (let i = 0; i < stack; i++) {
        const k = k0.with({ group: `bale_${i + 1}`, color: varyColor(straw, rng, 0.05), color2: pickColor(rng, rng.pick(['straw', 'burlap'])) });
        let b = [k.block({ min: [-L / 2, 0, -W / 2], max: [L / 2, H, W / 2], facing: '+y', corner: 0.05, front: 0.05, puff: 1.4, name: 'bale', wobble: 0.03 })];
        b.push(k.block({ min: [-L / 2, 0, -W / 2], max: [L / 2, H - 0.04, W / 2], facing: '-y', corner: 0.05, front: 0.03, name: 'bale bottom', wobble: 0.03 }));
        const kt = k0.with({ group: `bale_${i + 1}_twine`, merge: false, color: pickColor(rng, rng.pick(['redEnamel', 'butter', 'burlap'])), wobble: 0.01 });
        for (const f of [-0.25, 0.25]) {
          const x = f * L;
          b.push(kt.block({ min: [x - 0.006, H - 0.004, -W / 2 - 0.004], max: [x + 0.006, H + 0.006, W / 2 + 0.004], facing: '+y', corner: 0.002, name: 'twine' }));
          for (const sz of [-1, 1]) b.push(kt.block({ min: [x - 0.006, 0.01, sz * W / 2 - 0.006], max: [x + 0.006, H, sz * W / 2 + 0.006], facing: sz > 0 ? '+z' : '-z', corner: 0.002, name: 'twine' }));
        }
        const yaw = i === 0 ? 0 : rng.chance(0.4) ? 90 + rng.range(-8, 8) : rng.range(-10, 10);
        b = placeParts(b, { position: [rng.range(-0.05, 0.05), y, rng.range(-0.05, 0.05)], rotation: [0, yaw, 0] });
        parts.push(...b);
        y += H - 0.02;
      }
    } else if (style === 'round') {
      const R = rng.range(0.55, 0.8), W = rng.range(1.1, 1.5);
      const n = Math.min(stack, 2);
      for (let i = 0; i < n; i++) {
        const col = wrapped ? pickColor(rng, rng.pick(['castIron', 'greenPaint', 'enamelWhite'])) : varyColor(straw, rng, 0.05);
        const k = k0.with({ group: `bale_${i + 1}`, color: col, color2: wrapped ? shade(col, 0.1) : pickColor(rng, 'burlap') });
        const prof = [[R * 0.88, 0], [R * 0.98, 0.08], [R, W * 0.5], [R * 0.98, W - 0.08], [R * 0.88, W]];
        let b = k.lathe({ profile: prof, base: [-W / 2, R, 0], axis: '+x', name: 'round bale', wobble: 0.02, blend: 0.08 });
        b = placeParts(b, { position: [0, 0, i * (R * 2 + 0.05)], rotation: [0, rng.range(-10, 10), 0] });
        parts.push(...b);
      }
    } else {
      const k = k0.with({ group: 'hay', color: straw, color2: pickColor(rng, 'straw'), wobble: 0.05 });
      const n = rng.int(4, 9);
      const R = rng.range(0.4, 0.8);
      for (let i = 0; i < n; i++) {
        const a = rng.range(0, Math.PI * 2), r = rng.range(0, R * 0.6);
        const s = rng.range(0.3, 0.7) * R;
        parts.push(k.puff({ outline: OL.blob(s, 3, 0.4, rng), thickness: s * rng.range(0.6, 1.0), center: [Math.cos(a) * r, s * 0.3, Math.sin(a) * r], yaw: rng.range(0, 360), name: 'hay lump', blend: 0.08 }));
      }
    }
    return thing('hay_bale', parts, { voxelSize: 0.018, blend: 0.04 });
  },
});

// ============================================================================ fence
export const fence_section = defineGenerator({
  id: 'fence_section', name: 'Fence section', category: 'farm',
  params: {
    style: choice(['post_rail', 'picket', 'split_rail', 'wire']),
    length: num(1.2, 3.0),
    height: num(0.8, 1.5),
    decay: num(0, 1, 0.05),
    paint: choice(['weathered', 'white', 'green', 'red']),
  },
  build(P, rng, k0) {
    const style = P.pick('style');
    const L = P.num('length', 1.6, 2.5), H = P.num('height', ...(style === 'picket' ? [0.85, 1.15] : [1.0, 1.35]));
    const decay = P.num('decay', 0, 0.6);
    const paint = P.pick('paint', style === 'picket' ? { weathered: 1, white: 3, green: 1, red: 0.5 } : { weathered: 4, white: 1, green: 0.5, red: 0.5 });
    const col = paint === 'weathered' ? pickColor(rng, 'weatheredWood') : paint === 'white' ? pickColor(rng, 'enamelWhite') : paint === 'green' ? pickColor(rng, 'greenPaint') : pickColor(rng, 'oxblood');
    const k = k0.with({ group: 'fence', color: col, color2: pickColor(rng, 'weatheredWood') });
    const parts = [];
    const pw = rng.range(0.08, 0.11);
    const posts = [-L / 2, L / 2];
    if (L > 2.2 && style === 'wire') posts.splice(1, 0, 0);
    for (const x of posts) {
      const lean = decay * rng.range(-6, 6);
      const top = H + rng.range(0.02, 0.1);
      const p = [k.beam({ from: [x, 0, 0], to: [x, top, 0], w: pw, d: pw, face: '+z', name: 'post', caps: style === 'split_rail' ? 'round' : 'flat' })];
      parts.push(...rotateAbout(p, [x, 0, 0], [rng.range(-1, 1) * decay * 4, 0, lean]));
    }
    const sag = () => rng.range(-0.04, 0.01) * (0.3 + decay);
    if (style === 'wire') {
      const kw = k0.with({ group: 'wire', merge: false, color: pickColor(rng, rng.pick(['galvanized', 'rust'])), wobble: 0.02 });
      const n = rng.int(3, 5);
      for (let i = 0; i < n; i++) {
        const y = 0.2 + ((H - 0.25) * i) / (n - 1);
        if (rng.chance(decay * 0.3)) continue;
        parts.push(kw.rod({ from: [-L / 2, y, pw / 2 + 0.004], to: [L / 2, y + sag(), pw / 2 + 0.004], t: 0.005, name: 'wire' }));
      }
    } else {
      const n = style === 'picket' ? 2 : style === 'split_rail' ? rng.int(2, 3) : rng.int(2, 4);
      const rh = style === 'split_rail' ? rng.range(0.08, 0.12) : rng.range(0.07, 0.1);
      const rd = style === 'split_rail' ? rng.range(0.06, 0.09) : 0.025;
      for (let i = 0; i < n; i++) {
        const y = style === 'picket' ? [0.2, H - 0.22][i] : 0.25 + ((H - 0.35) * i) / Math.max(1, n - 1);
        if (rng.chance(decay * 0.25) && style !== 'picket') {
          // a broken rail hanging off one post
          const side = rng.chance(0.5) ? -1 : 1;
          const r = [k.beam({ from: [side * L / 2, y, pw / 2 + rd / 2], to: [0, y, pw / 2 + rd / 2], w: rh, d: rd, face: '+z', name: 'broken rail' })];
          parts.push(...rotateAbout(r, [side * L / 2, y, 0], [0, 0, side * rng.range(15, 40)]));
          continue;
        }
        const from = [-L / 2 - 0.05, y, pw / 2 + rd / 2], to = [L / 2 + 0.05, y + sag(), pw / 2 + rd / 2];
        if (style === 'split_rail') parts.push(k.rod({ from, to, t: rh, caps: 'round', name: 'rail' }));
        else parts.push(k.beam({ from, to, w: rh, d: rd, face: '+z', name: 'rail' }));
      }
      if (style === 'picket') {
        const pk = rng.range(0.06, 0.09), gap = rng.range(0.03, 0.06);
        const top = rng.pick(['point', 'round', 'flat']);
        const z0 = pw / 2 + rd + 0.001;
        const ph = H - 0.03;
        let x = -L / 2 + pw / 2 + gap;
        let i = 0;
        while (x + pk < L / 2 - pw / 2 && i < 60) {
          i++;
          if (!rng.chance(decay * 0.3)) {
            const hh = ph * rng.range(0.97, 1.0) * (rng.chance(decay * 0.15) ? rng.range(0.5, 0.8) : 1);
            const ol = top === 'point' ? OL.polygon([[0, 0], [pk, 0], [pk, hh - pk * 0.6], [pk / 2, hh], [0, hh - pk * 0.6]], true, [0, 1, 2, 3, 4]) : top === 'round' ? OL.translate(OL.arch(pk, hh, pk / 2), pk / 2, hh / 2) : OL.polygon([[0, 0], [pk, 0], [pk, hh], [0, hh]], true, [0, 1, 2, 3]);
            let pc = [k.extrude({ axis: 'z', outline: OL.translate(ol, x, rng.range(0.02, 0.06)), from: z0, to: z0 + 0.02, front: 0.006, name: 'picket' })];
            if (decay > 0 && rng.chance(decay * 0.2)) pc = rotateAbout(pc, [x + pk / 2, 0.2, z0], [0, 0, rng.range(-10, 10)]);
            parts.push(...pc);
          }
          x += pk + gap;
        }
      }
    }
    return thing('fence_section', parts, { voxelSize: 0.012, blend: 0.01 });
  },
});

// ============================================================================ trough
export const trough = defineGenerator({
  id: 'trough', name: 'Trough', category: 'farm',
  params: { style: choice(['wood', 'stone', 'galvanized']), length: num(0.8, 2.4), water: yesno() },
  build(P, rng, k0) {
    const style = P.pick('style');
    const L = P.num('length', 1.0, 2.0);
    const water = P.yes('water', 0.5);
    const parts = [];
    const W = rng.range(0.4, 0.6), H = rng.range(0.35, 0.55);
    const col = style === 'wood' ? pickColor(rng, rng.pick(['weatheredWood', 'oak'])) : style === 'stone' ? pickColor(rng, 'stone') : pickColor(rng, 'galvanized');
    const k = k0.with({ group: 'trough', color: col, color2: style === 'galvanized' ? pickColor(rng, 'rust') : shade(col, -0.08) });
    let floorY, innerTop, innerW;
    if (style === 'wood') {
      const legH = rng.chance(0.5) ? rng.range(0.08, 0.15) : 0;
      const prof = OL.polygon([[-W * 0.35, legH], [W * 0.35, legH], [W / 2, legH + H], [-W / 2, legH + H]], true, [0, 1, 2, 3]);
      parts.push(k.extrude({ axis: 'x', outline: prof, from: -L / 2, to: L / 2, front: 0.008, name: 'trough body' }));
      const t = 0.035;
      parts.push(k.extrude({ axis: 'x', outline: OL.polygon([[-W * 0.35 + t, legH + t], [W * 0.35 - t, legH + t], [W / 2 - t + 0.02, legH + H + 0.1], [-W / 2 + t - 0.02, legH + H + 0.1]], true, [0, 1, 2, 3]), from: -L / 2 + t, to: L / 2 - t, op: 'subtract', front: 0.002, wobble: 0, name: 'trough hollow' }));
      for (const sx of [-1, 1]) {
        const end = OL.polygon([[-W * 0.45, 0], [W * 0.45, 0], [W * 0.55, legH + H * 0.9], [-W * 0.55, legH + H * 0.9]], true, [0, 1, 2, 3]);
        parts.push(k.extrude({ axis: 'x', outline: end, from: sx * (L / 2 - 0.12), to: sx * (L / 2 - 0.08), front: 0.008, name: 'end trestle' }));
      }
      floorY = legH + t; innerTop = legH + H; innerW = W * 0.6;
    } else if (style === 'stone') {
      parts.push(k.block({ min: [-L / 2, 0, -W / 2], max: [L / 2, H, W / 2], facing: '+y', corner: 0.04, front: 0.03, name: 'stone trough', wobble: 0.03 }));
      parts.push(k.block({ min: [-L / 2, 0, -W / 2], max: [L / 2, H * 0.8, W / 2], facing: '-y', corner: 0.04, front: 0.03, name: 'stone base', wobble: 0.03 }));
      const t = rng.range(0.06, 0.1);
      parts.push(k.cavity({ min: [-L / 2 + t, t * 1.2, -W / 2 + t], max: [L / 2 - t, H + 0.1, W / 2 - t], facing: '+y', corner: 0.05, front: 0.02, name: 'trough hollow' }));
      floorY = t * 1.2; innerTop = H; innerW = W - 2 * t;
    } else {
      const legH = rng.range(0.15, 0.3);
      const u = [];
      for (let i = 0; i <= 12; i++) { const a = Math.PI + (Math.PI * i) / 12; u.push([Math.cos(a) * W / 2, legH + H + Math.sin(a) * H]); }
      parts.push(k.extrude({ axis: 'x', outline: OL.polygon(u, true, [0, 12]), from: -L / 2, to: L / 2, front: 0.006, name: 'trough body' }));
      const ui = []; const t = 0.006;
      for (let i = 0; i <= 12; i++) { const a = Math.PI + (Math.PI * i) / 12; ui.push([Math.cos(a) * (W / 2 - t), legH + H + 0.05 + Math.sin(a) * (H + 0.05 - t)]); }
      parts.push(k.extrude({ axis: 'x', outline: OL.polygon(ui, true, [0, 12]), from: -L / 2 + t * 2, to: L / 2 - t * 2, op: 'subtract', front: 0.001, wobble: 0, name: 'trough hollow' }));
      for (const sz of [-1, 1]) parts.push(k.rod({ from: [-L / 2, legH + H, sz * W / 2], to: [L / 2, legH + H, sz * W / 2], t: 0.018, name: 'rolled rim' }));
      for (const sx of [-1, 1]) {
        const x = sx * (L / 2 - 0.15);
        for (const sz of [-1, 1]) parts.push(k.rod({ from: [x, 0, sz * W * 0.45], to: [x, legH + H * 0.4, sz * W * 0.15], t: 0.025, name: 'stand leg', color: pickColor(rng, 'castIron') }));
      }
      floorY = legH + t; innerTop = legH + H; innerW = W * 0.7;
    }
    if (water) parts.push(k0.pillowAxis({ axis: 'y', outline: OL.roundedRect(L - 0.12, innerW, 0.05), at: floorY + (innerTop - floorY) * rng.range(0.4, 0.85), thickness: 0.006, group: 'water', merge: false, color: pickColor(rng, rng.pick(['navyEnamel', 'greenPaint', 'duckEgg'])), name: 'water', wobble: 0.005 }));
    return thing('trough', parts, { voxelSize: 0.012, blend: 0.012 });
  },
});

// ============================================================================ sack
export function buildSack(k, rng, o = {}) {
  const style = o.style || rng.pick(['upright', 'lying', 'slumped']);
  const H = o.h ?? rng.range(0.5, 0.85);
  const R = H * rng.range(0.25, 0.32);
  const col = o.color || pickColor(rng, rng.pick(['burlap', 'burlap', 'linen', 'paper']));
  const ks = k.with({ color: col, color2: shade(col, -0.1), wobble: 0.04 });
  const parts = [];
  if (style === 'upright') {
    const neck = R * rng.range(0.2, 0.35);
    const prof = [[R * 0.9, 0], [R * 1.05, H * 0.15], [R * 1.1, H * 0.45], [R * 0.95, H * 0.68], [neck * 1.2, H * 0.84], [neck, H * 0.88], [neck * 1.6, H * 0.95], [neck * 1.1, H]];
    const outline = OL.lean(OL.fromProfile(prof), rng.range(-0.15, 0.15));
    parts.push(...ks.lathe({ profile: prof, mode: 'silhouette', copies: isRaw(k) ? 1 : 2, name: 'sack' }).map((p, i) => ({ ...p, outline: i === 0 ? OL.wobble(outline, 0.03, rng) : p.outline })));
    if (!isRaw(k)) parts.push(ks.puff({ w: R * 2.3, d: R * 2.1, thickness: H * 0.3, center: [0, H * 0.14, 0], name: 'sack bottom' }));
    parts.push(k.with({ color: pickColor(rng, rng.pick(['straw', 'burlap'])), wobble: 0.01 }).pillow({ outline: OL.horseshoe(neck * 1.15, 0.008, 20, 90), center: [0, H * 0.87, 0], n: 'up', thickness: 0.012, name: 'twine tie' }));
  } else {
    const L = H, Wd = R * 2.4, th = style === 'slumped' ? R * 0.9 : R * 1.4;
    const ol = OL.polygon([[-L / 2, -Wd / 2], [L * 0.35, -Wd / 2], [L / 2, -Wd * 0.2], [L * 0.55, 0], [L / 2, Wd * 0.2], [L * 0.35, Wd / 2], [-L / 2, Wd / 2]], true, [0, 6]);
    parts.push(ks.puff({ outline: OL.roundCorners(ol.points, 0.04, 3, [0, 6]), thickness: th, center: [0, th / 2, 0], yaw: o.yaw ?? rng.range(0, 360), name: 'sack' }));
  }
  if (rng.chance(0.35)) {
    const lab = OL.roundedRect(R * 1.0, H * 0.25, 0.01);
    parts.push(k.with({ color: pickColor(rng, rng.pick(['redEnamel', 'navyEnamel', 'castIron'])), wobble: 0.01 }).pillowAxis({ axis: 'z', outline: OL.translate(lab, 0, style === 'upright' ? H * 0.42 : 0.0), at: style === 'upright' ? R * 1.0 : 0, thickness: 0.004, name: 'print' }));
  }
  return parts;
}

export const sack = defineGenerator({
  id: 'sack', name: 'Sack', category: 'farm',
  params: { style: choice(['upright', 'lying', 'slumped']), height: num(0.35, 1.0), count: int(1, 4) },
  build(P, rng, k0) {
    const style = P.pick('style');
    const h = P.num('height', 0.5, 0.85);
    const n = P.int('count', 1, 2);
    const asms = [];
    for (let i = 0; i < n; i++) asms.push(settle(buildSack(k0.with({ group: `sack_${i + 1}` }), rng, { style: i === 0 ? style : undefined, h: h * rng.range(0.85, 1.1) })));
    const parts = n === 1 ? asms[0] : pileUp(asms, rng, { radius: 0.35, tilt: 6, sink: 0.35 });
    return thing('sack', parts.map((p) => p.op === 'subtract' ? p : p), { voxelSize: 0.01, blend: 0.03 });
  },
});

// ============================================================================ wheelbarrow
export const wheelbarrow = defineGenerator({
  id: 'wheelbarrow', name: 'Wheelbarrow', category: 'farm',
  params: { style: choice(['steel', 'wooden']), width: num(0.5, 0.75), load: choice(['empty', 'dirt', 'junk', 'hay']) },
  build(P, rng, k0) {
    const style = P.pick('style');
    const W = P.num('width', 0.55, 0.7);
    const load = P.pick('load', { empty: 3, dirt: 1, junk: 1.5, hay: 1 });
    const trayCol = style === 'steel' ? pickColor(rng, rng.pick(['greenPaint', 'redEnamel', 'galvanized', 'rust', 'bluePaint'])) : pickColor(rng, rng.pick(['weatheredWood', 'pine']));
    const frameCol = style === 'steel' ? pickColor(rng, rng.pick(['castIron', 'redEnamel', 'rust'])) : pickColor(rng, 'oak');
    const k = k0.with({ group: 'barrow', color: trayCol, color2: pickColor(rng, 'rust') });
    const parts = [];
    const r = rng.range(0.16, 0.2);
    const zw = 0.48;
    const yb = 0.36;
    // tray: side profile in (z, y), extruded along x
    const tray = OL.polygon([[-0.32, yb], [0.2, yb], [0.48, yb + 0.26], [-0.5, yb + 0.28]], true, [0, 1, 2, 3]);
    parts.push(k.extrude({ axis: 'x', outline: tray, from: -W / 2, to: W / 2, front: 0.01, name: 'tray' }));
    const t = style === 'steel' ? 0.012 : 0.025;
    parts.push(k.extrude({ axis: 'x', outline: OL.polygon([[-0.32 + t, yb + t], [0.2 - t * 0.5, yb + t], [0.48 - t * 1.5, yb + 0.33], [-0.5 + t * 1.2, yb + 0.33]], true, [0, 1, 2, 3]), from: -W / 2 + t, to: W / 2 - t, op: 'subtract', front: 0.002, wobble: 0, name: 'tray hollow' }));
    const kf = k0.with({ group: 'barrow', color: frameCol });
    for (const sx of [-1, 1]) {
      const a = [sx * 0.06, r, zw], b = [sx * 0.22, yb - 0.02, -0.25], c = [sx * 0.28, yb + 0.12, -0.95];
      parts.push(kf.rod({ from: a, to: b, t: 0.035, name: 'handle arm' }));
      parts.push(kf.rod({ from: b, to: c, t: 0.035, name: 'handle arm' }));
      parts.push(kf.rod({ from: [sx * 0.285, yb + 0.125, -0.82], to: [sx * 0.29, yb + 0.13, -0.97], t: 0.04, name: 'grip', color: pickColor(rng, rng.pick(['rubber', 'walnut'])) }));
      parts.push(kf.rod({ from: [sx * 0.22, yb, -0.22], to: [sx * 0.24, 0, -0.3], t: 0.03, name: 'leg' }));
    }
    // wheel
    const kw = k0.with({ group: 'wheel', merge: false, color: pickColor(rng, style === 'steel' ? 'rubber' : 'oak'), wobble: 0.006 });
    parts.push(kw.extrude({ axis: 'x', outline: OL.translate(OL.ellipse(r, r, 32), zw, r), from: -0.04, to: 0.04, front: 0.025, name: 'tyre' }));
    parts.push(kw.extrude({ axis: 'x', outline: OL.translate(OL.ellipse(r * 0.5, r * 0.5, 20), zw, r), from: -0.05, to: 0.05, front: 0.01, color: pickColor(rng, rng.pick(['galvanized', 'redEnamel'])), name: 'hub' }));
    parts.push(kw.rod({ from: [-0.08, r, zw], to: [0.08, r, zw], t: 0.025, color: frameCol, name: 'axle' }));
    if (load !== 'empty') {
      if (load === 'junk') {
        const region = { min: [-W / 2 + 0.05, yb + 0.03, -0.3], max: [W / 2 - 0.05, yb + 0.35, 0.2] };
        parts.push(...fillRegion(k0, rng, region, { theme: 'junk', count: rng.int(4, 9), prefix: 'load', tilt: 25 }));
      } else {
        const lc = load === 'dirt' ? pickColor(rng, rng.pick(['walnut', 'cardboard'])) : pickColor(rng, 'straw');
        parts.push(k0.puff({ outline: OL.blob(0.3, 3, 0.25, rng), w: W - 0.08, thickness: 0.2, center: [0, yb + 0.2, -0.08], group: 'load', color: lc, color2: shade(lc, 0.1), wobble: 0.05, name: load }));
      }
    }
    return thing('wheelbarrow', parts, { voxelSize: 0.009, blend: 0.01 });
  },
});

// ============================================================================ tools
function shovelTool(k, rng, kind) {
  const parts = [];
  const L = rng.range(1.0, 1.35), ht = rng.range(0.032, 0.04);
  const wood = pickColor(rng, rng.pick(['pine', 'oak', 'weatheredWood']));
  const steel = pickColor(rng, rng.pick(['castIron', 'rust', 'galvanized']));
  const y = ht / 2;
  parts.push(k.rod({ from: [-L / 2, y, 0], to: [L / 2 - 0.05, y, 0], t: ht, name: 'shaft', color: wood }));
  if (rng.chance(0.6)) parts.push(k.pillowAxis({ axis: 'y', outline: OL.translate(OL.horseshoe(0.06, 0.022, 80, 0), -L / 2 - 0.05, 0), at: y, thickness: 0.03, name: 'D grip', color: wood }));
  let blade;
  if (kind === 'spade') blade = OL.roundedRect(0.28, 0.19, [0.01, 0.01, 0.03, 0.03]);
  else blade = OL.fromProfile([[0.0, 0], [0.09, 0.05], [0.13, 0.15], [0.12, 0.27], [0.05, 0.3], [0.025, 0.32]]);
  blade = OL.rotate(blade, -Math.PI / 2); // tip toward +x
  const bb = OL.bbox(blade.points);
  parts.push(k.pillowAxis({ axis: 'y', outline: OL.translate(blade, L / 2 - 0.05 - bb.minX + 0.02, 0), at: 0.012, thickness: 0.012, name: kind === 'spade' ? 'spade blade' : 'shovel blade', color: steel }));
  parts.push(k.rod({ from: [L / 2 - 0.2, y, 0], to: [L / 2 + 0.02, 0.018, 0], t: 0.045, t2: 0.03, name: 'socket', color: steel }));
  return parts;
}

function forkTool(k, rng, kind) {
  const parts = [];
  const L = rng.range(1.1, 1.5), ht = 0.032;
  const wood = pickColor(rng, rng.pick(['pine', 'oak', 'weatheredWood']));
  const steel = pickColor(rng, rng.pick(['castIron', 'rust', 'galvanized']));
  const y = ht / 2;
  parts.push(k.rod({ from: [-L / 2, y, 0], to: [L / 2, y, 0], t: ht, name: 'shaft', color: wood }));
  if (kind === 'rake') {
    const hw = rng.range(0.15, 0.25);
    parts.push(k.rod({ from: [L / 2 + 0.02, 0.025, -hw], to: [L / 2 + 0.02, 0.025, hw], t: 0.03, name: 'rake head', color: steel }));
    const n = rng.int(8, 14);
    for (let i = 0; i < n; i++) {
      const z = -hw + (2 * hw * i) / (n - 1);
      parts.push(k.rod({ from: [L / 2 + 0.02, 0.02, z], to: [L / 2 + 0.09, 0.01, z], t: 0.014, t2: 0.01, name: 'tooth', color: steel }));
    }
    return parts;
  }
  const n = kind === 'pitchfork' ? rng.int(2, 4) : 4;
  const tl = kind === 'pitchfork' ? rng.range(0.25, 0.32) : rng.range(0.2, 0.26);
  const spread = kind === 'pitchfork' ? rng.range(0.1, 0.16) : rng.range(0.16, 0.2);
  parts.push(k.rod({ from: [L / 2 - 0.12, y, 0], to: [L / 2 + 0.03, 0.02, 0], t: 0.04, t2: 0.03, name: 'ferrule', color: steel }));
  for (let i = 0; i < n; i++) {
    const z = -spread / 2 + (spread * i) / Math.max(1, n - 1);
    const path = [[0, 0], [0.04, z * 0.6], [0.1, z], [tl, z * 1.05]];
    parts.push(k.pillowAxis({ axis: 'y', outline: OL.translate(OL.strokePath(path, [0.02, 0.012], { smooth: 1 }), L / 2 + 0.02, 0), at: 0.012, thickness: 0.016, name: 'tine', color: steel }));
  }
  return parts;
}

function hammerTool(k, rng, kind) {
  const parts = [];
  const L = kind === 'axe' ? rng.range(0.6, 0.85) : rng.range(0.3, 0.4);
  const wood = pickColor(rng, rng.pick(['pine', 'oak', 'walnut']));
  const steel = pickColor(rng, rng.pick(['castIron', 'rust']));
  const ht = kind === 'axe' ? 0.034 : 0.028;
  const path = [[-L / 2, 0], [-L * 0.1, 0.008], [L * 0.3, 0.0], [L / 2, -0.004]];
  parts.push(k.pillowAxis({ axis: 'y', outline: OL.strokePath(path, [ht * 1.1, ht * 0.85], { smooth: 2 }), at: ht / 2, thickness: ht * 0.8, name: 'haft', color: wood }));
  if (kind === 'axe') {
    const head = OL.polygon([[-0.03, -0.035], [0.03, -0.035], [0.04, 0.02], [0.07, 0.12], [-0.07, 0.12], [-0.04, 0.02]], true, [0, 1, 3, 4]);
    parts.push(k.pillowAxis({ axis: 'y', outline: OL.translate(head, L / 2 - 0.04, 0.02), at: 0.02, thickness: 0.035, name: 'axe head', color: steel }));
  } else {
    parts.push(k.block({ min: [L / 2 - 0.05, 0, -0.06], max: [L / 2, 0.035, 0.04], facing: '+y', corner: 0.008, name: 'hammer head', color: steel }));
    parts.push(k.pillowAxis({ axis: 'y', outline: OL.translate(OL.strokePath([[0, 0], [0.01, 0.04], [-0.01, 0.075]], [0.03, 0.012], { smooth: 1 }), L / 2 - 0.025, 0.035), at: 0.016, thickness: 0.02, name: 'claw', color: steel }));
  }
  return parts;
}

function broomTool(k, rng) {
  const parts = [];
  const L = rng.range(1.0, 1.3);
  const wood = pickColor(rng, rng.pick(['pine', 'oak', 'redEnamel', 'greenPaint']));
  parts.push(k.rod({ from: [-L / 2, 0.015, 0], to: [L / 2, 0.015, 0], t: 0.028, name: 'broom handle', color: wood }));
  const bw = rng.range(0.2, 0.3), bl = rng.range(0.28, 0.38);
  const ol = OL.translate(OL.rotate(OL.trapezoid(0.08, bw, bl, 0.02), -Math.PI / 2), L / 2 + bl / 2 - 0.04, 0);
  parts.push(k.puff({ outline: ol, thickness: 0.06, center: [0, 0.03, 0], u: [1, 0, 0], n: 'up', name: 'bristles', color: pickColor(rng, 'straw'), color2: pickColor(rng, 'burlap') }));
  for (const f of [0.1, 0.25]) parts.push(k.rod({ from: [L / 2 + bl * f, 0.035, -bw * 0.25], to: [L / 2 + bl * f, 0.035, bw * 0.25], t: 0.012, name: 'binding', color: pickColor(rng, rng.pick(['redEnamel', 'navyEnamel', 'castIron'])) }));
  return parts;
}

export const TOOL_KINDS = ['shovel', 'spade', 'pitchfork', 'garden_fork', 'rake', 'hammer', 'axe', 'broom'];
export function buildTool(k, rng, kind) {
  kind = kind || rng.pick(TOOL_KINDS);
  let p;
  if (kind === 'shovel' || kind === 'spade') p = shovelTool(k, rng, kind);
  else if (kind === 'pitchfork' || kind === 'garden_fork' || kind === 'rake') p = forkTool(k, rng, kind);
  else if (kind === 'hammer' || kind === 'axe') p = hammerTool(k, rng, kind);
  else p = broomTool(k, rng);
  return settle(p);
}

export const tools = defineGenerator({
  id: 'tools', name: 'Hand tools', category: 'farm',
  params: { tool: choice(TOOL_KINDS), count: int(1, 3) },
  build(P, rng, k0) {
    const kind = P.pick('tool');
    const n = P.int('count', 1, 1);
    const parts = [];
    for (let i = 0; i < n; i++) {
      const t = buildTool(k0.with({ group: `tool_${i + 1}`, merge: false }), rng.fork('tool' + i), i === 0 ? kind : undefined);
      parts.push(...placeParts(t, { position: [rng.range(-0.1, 0.1), 0.0 + i * 0.045, (i - (n - 1) / 2) * 0.22], rotation: [0, rng.range(-15, 15), 0] }));
    }
    return thing('tools', parts, { voxelSize: 0.0065, blend: 0.006 });
  },
});
