// Small-object vocabulary shared by generators: cutlery, utensils, containers, books, food, junk.
//
// Every item builder has the signature (k, rng, o = {}) -> Part[] and returns the object built
// around the origin, resting on y = 0 (settled with estimated bounds). The kit `k` decides the
// group / merge / wobble: if k.defaults.merge === false the item is built in "raw" mode (no
// subtractive cavities, single-copy lathes) so it never forces a voxel merge.

import * as OL from '../outlines.js';
import { settle, placeParts, pickColor, varyColor, shade, PALETTES, vadd } from '../build.js';

const isRaw = (k) => k.defaults.merge === false;

/** Round body: merged -> proper lathe (auto mode); raw -> single silhouette or a plain cylinder. */
export function roundBody(k, o) {
  const prof = o.profile;
  const H = prof[prof.length - 1][1] - prof[0][1];
  const maxR = Math.max(...prof.map((p) => p[0]));
  if (isRaw(k)) {
    if (H > maxR * 2.2) return k.lathe({ ...o, mode: 'silhouette', copies: 1 });
    return [k.disc({ ...o, r: maxR, h: H, base: o.base || [0, prof[0][1], 0] })];
  }
  return k.lathe(o);
}

const flat = (k, outline, t, o = {}) => k.pillowAxis({ axis: 'y', outline, at: t / 2, thickness: t, ...o });

// ---------------------------------------------------------------- cutlery
export function fork(k, rng, o = {}) {
  const L = rng.range(0.17, 0.21), s = L / 0.195;
  const tines = rng.pick([3, 4, 4]);
  const hw = 0.013 * s, tw = 0.0042 * s, g = (2 * hw - tines * tw) / (tines - 1);
  const pts = [[0, -0.008 * s], [0.02 * s, -0.011 * s], [0.09 * s, -0.005 * s], [0.11 * s, -0.004 * s], [0.13 * s, -hw], [0.145 * s, -hw]];
  for (let i = 0; i < tines; i++) {
    const z0 = -hw + i * (tw + g), z1 = z0 + tw;
    if (i > 0) pts.push([0.152 * s, z0]);
    pts.push([L, z0], [L, z1]);
    if (i < tines - 1) pts.push([0.152 * s, z1]);
  }
  pts.push([0.145 * s, hw], [0.13 * s, hw], [0.11 * s, 0.004 * s], [0.09 * s, 0.005 * s], [0.02 * s, 0.011 * s], [0, 0.008 * s]);
  const ol = OL.center(OL.polygon(pts, false));
  return settle([flat(k, ol, 0.0042, { name: 'fork', color: o.color || pickColor(rng, 'chrome'), edgeLen: 0.0025, wobble: (k.defaults.wobble || 0) * 0.3 })]);
}

export function knife(k, rng, o = {}) {
  const L = rng.range(0.2, 0.24), s = L / 0.22;
  const pts = [[0, -0.007], [0.09, -0.008], [0.095, -0.006], [0.2, -0.004], [0.22, 0.004], [0.21, 0.009], [0.1, 0.01], [0.095, 0.008], [0.09, 0.008], [0, 0.008]].map(([x, z]) => [x * s, z * s]);
  const handleWood = rng.chance(0.5);
  const col = pickColor(rng, 'chrome');
  const parts = [flat(k, OL.center(OL.polygon(pts, true, [0, 9])), 0.004, { name: 'knife', color: col, edgeLen: 0.003 })];
  if (handleWood) {
    const h = OL.translate(OL.roundedRect(0.085 * s, 0.019 * s, 0.006), -(0.22 * s) / 2 + 0.045 * s, 0.0005);
    parts.push(flat(k, h, 0.012, { name: 'knife handle', color: pickColor(rng, rng.pick(['walnut', 'bakelite', 'oak'])) }));
  }
  return settle(parts);
}

export function spoon(k, rng, o = {}) {
  const s = (o.scale ?? 1) * rng.range(0.9, 1.1);
  const wood = o.wood ?? false;
  const prof = [[0.006, 0], [0.008, 0.012], [0.006, 0.08], [0.0045, 0.11], [0.013, 0.125], [0.02, 0.148], [0.021, 0.165], [0.015, 0.183], [0, 0.192]].map(([r, y]) => [r * s * (wood ? 1.3 : 1), y * s * (wood ? 1.5 : 1)]);
  const ol = OL.rotate(OL.center(OL.fromProfile(prof)), Math.PI / 2);
  const t = wood ? 0.009 : 0.0042;
  const col = o.color || (wood ? pickColor(rng, 'pine') : pickColor(rng, 'chrome'));
  const parts = [flat(k, ol, t, { name: wood ? 'wooden spoon' : 'spoon', color: col, edgeLen: 0.003 })];
  const b = OL.bbox(ol.points);
  const bowlX = b.minX + 0.03 * s * (wood ? 1.5 : 1); // bowl end: rotate put tip at -x
  parts.push(k.pillowAxis({ axis: 'y', outline: OL.translate(OL.ellipse(0.024 * s * (wood ? 1.5 : 1), 0.016 * s * (wood ? 1.3 : 1)), bowlX, 0), at: t * 0.8, thickness: t * 2.2, name: 'bowl', color: col }));
  return settle(parts);
}

export function teaspoon(k, rng, o = {}) { return spoon(k, rng, { ...o, scale: 0.7 }); }
export function woodenSpoon(k, rng, o = {}) { return spoon(k, rng, { ...o, scale: 1.2, wood: true }); }

export function spatula(k, rng) {
  const L = rng.range(0.26, 0.32);
  const col = pickColor(rng, rng.pick(['pine', 'chrome', 'walnut']));
  const handle = OL.translate(OL.taperedCapsule(L * 0.65, 0.02, 0.012), -L * 0.17, 0);
  const blade = OL.translate(OL.roundedRect(L * 0.36, rng.range(0.055, 0.075), 0.01), L * 0.3, 0);
  return settle([
    flat(k, handle, 0.014, { name: 'spatula handle', color: pickColor(rng, rng.pick(['walnut', 'bakelite', 'pine'])) }),
    flat(k, blade, 0.004, { name: 'spatula blade', color: col }),
  ]);
}

export function ladle(k, rng) {
  const L = rng.range(0.26, 0.32), R = rng.range(0.035, 0.05);
  const col = pickColor(rng, rng.pick(['chrome', 'galvanized', 'enamelWhite']));
  const path = [[-L / 2, 0], [-L * 0.1, 0.002], [L * 0.3, 0.004], [L / 2, 0.012]];
  const parts = [flat(k, OL.strokePath(path, 0.012), 0.004, { name: 'ladle handle', color: col })];
  parts.push(k.pillowAxis({ axis: 'y', outline: OL.translate(OL.ellipse(R, R), -L / 2 - R * 0.8, 0), at: R * 0.45, thickness: R * 0.9, name: 'ladle bowl', color: col }));
  return settle(parts);
}

export function whisk(k, rng) {
  const L = rng.range(0.22, 0.28), col = pickColor(rng, 'chrome');
  const parts = [k.rod({ from: [-L / 2, 0.012, 0], to: [-L / 2 + 0.11, 0.012, 0], t: 0.022, t2: 0.018, name: 'whisk handle', color: pickColor(rng, rng.pick(['pine', 'chrome', 'bakelite'])) })];
  const loops = rng.int(3, 4);
  const lw = L - 0.1;
  for (let i = 0; i < loops; i++) {
    const ang = (i / loops) * 180;
    const path = [];
    for (let j = 0; j <= 16; j++) {
      const t = j / 16, a = t * Math.PI;
      path.push([-lw / 2 + 0.005 + Math.sin(a) * lw * 0.95, Math.cos(a) * 0.028 * Math.sin(a * 0.5 + 0.6)]);
    }
    const wire = OL.strokePath(path, 0.0038);
    const pr = placeParts([k.pillow({ outline: wire, center: [0, 0, 0], n: '+z', name: 'whisk wire', color: col, wobble: 0 })], { rotation: [ang, 0, 0] });
    parts.push(...placeParts(pr, { position: [0.05, 0.03, 0] }));
  }
  return settle(parts);
}

export function rollingPin(k, rng) {
  const L = rng.range(0.25, 0.32), r = rng.range(0.022, 0.03);
  const col = pickColor(rng, rng.pick(['pine', 'oak']));
  return settle([
    k.rod({ from: [-L / 2, r, 0], to: [L / 2, r, 0], t: r * 2, caps: 'round', name: 'rolling pin', color: col }),
    k.rod({ from: [-L / 2 - 0.07, r, 0], to: [-L / 2 + 0.01, r, 0], t: r * 0.8, name: 'pin handle', color: col }),
    k.rod({ from: [L / 2 - 0.01, r, 0], to: [L / 2 + 0.07, r, 0], t: r * 0.8, name: 'pin handle', color: col }),
  ]);
}

export function scissors(k, rng) {
  const s = rng.range(0.8, 1.2);
  const col = pickColor(rng, 'chrome'), hcol = pickColor(rng, rng.pick(['redEnamel', 'castIron', 'greenPaint', 'chrome']));
  const a = rng.range(-12, 12);
  const blade = (sign) => flat(k, OL.translate(OL.rotate(OL.taperedCapsule(0.12 * s, 0.014 * s, 0.003), sign * 0.12), 0.05 * s, sign * 0.004), 0.003, { name: 'blade', color: col, edgeLen: 0.003 });
  const loop = (sign) => flat(k, OL.translate(OL.horseshoe(0.014 * s, 0.006 * s, 30, sign > 0 ? 300 : 60), -0.04 * s, sign * 0.018 * s), 0.004, { name: 'finger loop', color: hcol, edgeLen: 0.003 });
  return settle(placeParts([blade(1), blade(-1), loop(1), loop(-1)], { rotation: [0, a, 0] }));
}

export function key(k, rng) {
  const s = rng.range(0.7, 1.3);
  const col = pickColor(rng, rng.pick(['brass', 'brass', 'castIron', 'chrome']));
  const bow = rng.pick(['round', 'ring', 'ngon']);
  const parts = [];
  const shank = OL.translate(OL.bar(0.05 * s, 0.005 * s), 0.025 * s, 0);
  parts.push(flat(k, shank, 0.003, { name: 'key shank', color: col, edgeLen: 0.002 }));
  const bit = OL.translate(OL.notchedRect(0.014 * s, 0.012 * s, 0.004 * s, 0.005 * s), 0.044 * s, -0.008 * s);
  parts.push(flat(k, bit, 0.003, { name: 'key bit', color: col, edgeLen: 0.002 }));
  const bowO = bow === 'ring' ? OL.horseshoe(0.01 * s, 0.004 * s, 25, 0) : bow === 'ngon' ? OL.ngon(rng.int(5, 8), 0.012 * s) : OL.ellipse(0.012 * s, 0.01 * s);
  parts.push(flat(k, OL.translate(bowO, -0.008 * s, 0), 0.003, { name: 'key bow', color: col, edgeLen: 0.002 }));
  return settle(parts);
}

// ---------------------------------------------------------------- small junk
export function pencil(k, rng) {
  const L = rng.range(0.08, 0.19), r = 0.0038;
  const col = pickColor(rng, rng.pick(['butter', 'redEnamel', 'greenPaint', 'navyEnamel']));
  return settle([
    k.rod({ from: [-L / 2, r, 0], to: [L / 2 - 0.018, r, 0], t: r * 2, caps: 'flat', name: 'pencil', color: col, edgeLen: 0.003 }),
    k.rod({ from: [L / 2 - 0.02, r, 0], to: [L / 2, r, 0], t: r * 2, t2: 0.0015, name: 'pencil tip', color: '#d8b888', edgeLen: 0.002 }),
  ]);
}

export function battery(k, rng) {
  const L = rng.range(0.045, 0.06), r = rng.range(0.0065, 0.009);
  return settle([
    k.rod({ from: [-L / 2, r, 0], to: [L / 2, r, 0], t: r * 2, caps: 'flat', name: 'battery', color: pickColor(rng, rng.pick(['redEnamel', 'castIron', 'butter', 'navyEnamel'])), edgeLen: 0.003 }),
    k.rod({ from: [L / 2 - 0.001, r, 0], to: [L / 2 + 0.002, r, 0], t: r * 0.6, caps: 'flat', name: 'battery tip', color: pickColor(rng, 'chrome'), edgeLen: 0.002 }),
  ]);
}

export function candle(k, rng) {
  const L = rng.range(0.1, 0.22), r = rng.range(0.008, 0.012);
  return settle([
    k.rod({ from: [-L / 2, r, 0], to: [L / 2, r, 0], t: r * 2, caps: 'flat', name: 'candle', color: pickColor(rng, rng.pick(['ivory', 'cream', 'redEnamel'])) }),
    k.rod({ from: [L / 2, r, 0], to: [L / 2 + 0.008, r, 0], t: 0.002, name: 'wick', color: '#2a2622', edgeLen: 0.001 }),
  ]);
}

export function spool(k, rng) {
  const r = rng.range(0.012, 0.018), h = rng.range(0.025, 0.04);
  const wood = pickColor(rng, 'pine');
  const thread = pickColor(rng, 'fabric', 0.1);
  if (isRaw(k)) {
    return settle([
      k.disc({ r: r * 1.35, h: 0.004, base: [0, 0, 0], name: 'flange', color: wood }),
      k.disc({ r, h, base: [0, 0.002, 0], name: 'thread', color: thread }),
      k.disc({ r: r * 1.35, h: 0.004, base: [0, h - 0.002, 0], name: 'flange', color: wood }),
    ]);
  }
  return settle(k.lathe({ profile: [[r * 1.35, 0], [r * 1.35, 0.004], [r, 0.006], [r, h - 0.006], [r * 1.35, h - 0.004], [r * 1.35, h]], color: thread, color2: wood, name: 'spool' }));
}

export function yarnBall(k, rng) {
  const r = rng.range(0.025, 0.05);
  return settle([k.pillow({ outline: OL.blob(r, 2, 0.12, rng), center: [0, r, 0], n: '+z', thickness: null, name: 'yarn ball', color: pickColor(rng, 'fabric', 0.12), color2: pickColor(rng, 'linen') })]);
}

export function matchbox(k, rng) {
  const w = rng.range(0.045, 0.055), d = rng.range(0.032, 0.038), h = rng.range(0.012, 0.017);
  return settle([k.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '+y', corner: 0.002, front: 0.002, name: 'matchbox', color: pickColor(rng, rng.pick(['butter', 'redEnamel', 'navyEnamel', 'cardboard'])), color2: '#3a3028' })]);
}

export function coin(k, rng) {
  const r = rng.range(0.009, 0.015);
  return settle([k.disc({ r, h: 0.002, base: [0, 0, 0], name: rng.chance(0.5) ? 'coin' : 'button', color: pickColor(rng, rng.pick(['brass', 'copper', 'chrome', 'bakelite', 'ivory'])), front: 0.0008, edgeLen: 0.003 })]);
}

export function screw(k, rng) {
  const L = rng.range(0.025, 0.07), r = rng.range(0.0015, 0.003);
  const col = pickColor(rng, rng.pick(['galvanized', 'rust', 'brass', 'castIron']));
  return settle([
    k.rod({ from: [-L / 2, r * 2, 0], to: [L / 2, r * 2, 0], t: r * 2, t2: r * 0.7, name: rng.chance(0.5) ? 'nail' : 'screw', color: col, edgeLen: 0.0015 }),
    k.disc({ r: r * 2, h: 0.0015, base: [-L / 2, r * 2, 0], axis: '-x', name: 'head', color: col, edgeLen: 0.0015 }),
  ]);
}

export function tapeRoll(k, rng) {
  const R = rng.range(0.025, 0.045), t = rng.range(0.008, 0.016), h = rng.range(0.012, 0.025);
  const ol = OL.horseshoe(R, t, 14, rng.range(0, 360));
  return settle([k.extrude({ axis: 'y', outline: ol, from: 0, to: h, name: 'tape roll', color: pickColor(rng, rng.pick(['paper', 'cardboard', 'castIron', 'linen'])), front: 0.002 })]);
}

export function lightBulb(k, rng) {
  const s = rng.range(0.85, 1.15);
  const prof = [[0.011, 0], [0.012, 0.022], [0.014, 0.03], [0.028, 0.06], [0.031, 0.08], [0.026, 0.1], [0.012, 0.11], [0, 0.112]].map(([r, y]) => [r * s, y * s]);
  const glass = k.lathe({ profile: prof.slice(2).map(([r, y]) => [r, y - 0.03 * s]), base: [0, 0.03 * s, 0], mode: 'silhouette', copies: isRaw(k) ? 1 : 2, name: 'bulb', color: pickColor(rng, 'glass') });
  const cap = k.disc({ r: 0.012 * s, h: 0.032 * s, base: [0, 0, 0], name: 'bulb base', color: pickColor(rng, 'brass'), front: 0.003 });
  return settle(placeParts([...glass, cap], { rotation: [0, 0, 90] }));
}

export function rag(k, rng) {
  const s = rng.range(0.12, 0.3);
  const ol = OL.blob(s / 2, rng.int(2, 4), rng.range(0.15, 0.4), rng, 32);
  return settle([flat(k, ol, rng.range(0.006, 0.015), { name: 'rag', color: pickColor(rng, rng.pick(['fabric', 'linen'])), color2: pickColor(rng, 'fabric'), wobble: 0.04 })]);
}

export function folded(k, rng) {
  const w = rng.range(0.18, 0.32), d = rng.range(0.14, 0.24), th = rng.range(0.02, 0.05);
  return settle([k.puff({ w, d, thickness: th, center: [0, th / 2, 0], name: 'folded cloth', color: pickColor(rng, rng.pick(['linen', 'fabric'])), color2: pickColor(rng, 'fabric') })]);
}

export function comb(k, rng) {
  const L = rng.range(0.1, 0.16), h = rng.range(0.022, 0.03);
  const teeth = Math.round(L / 0.004);
  const pts = [[-L / 2, h / 2], [-L / 2, -h * 0.05]];
  const tw = L / teeth;
  for (let i = 0; i < teeth; i++) {
    const x = -L / 2 + i * tw;
    pts.push([x + tw * 0.15, -h / 2], [x + tw * 0.55, -h / 2], [x + tw * 0.6, -h * 0.05], [x + tw, -h * 0.05]);
  }
  pts.push([L / 2, h / 2]);
  return settle([flat(k, OL.polygon(OL.dedupePoints(pts)), 0.003, { name: 'comb', color: pickColor(rng, rng.pick(['bakelite', 'castIron', 'ivory'])), edgeLen: 0.0015, wobble: 0.004 })]);
}

export function screwdriver(k, rng) {
  const L = rng.range(0.15, 0.25), hr = rng.range(0.011, 0.015);
  const hc = pickColor(rng, rng.pick(['redEnamel', 'butter', 'pine', 'bakelite']));
  const parts = [
    k.rod({ from: [-L / 2, hr, 0], to: [-L / 2 + L * 0.42, hr, 0], t: hr * 2, t2: hr * 1.7, name: 'screwdriver handle', color: hc }),
    k.rod({ from: [-L / 2 + L * 0.4, hr, 0], to: [L / 2, hr, 0], t: 0.006, t2: 0.004, caps: 'flat', name: 'shaft', color: pickColor(rng, 'chrome'), edgeLen: 0.002 }),
  ];
  return settle(parts);
}

export function wrench(k, rng) {
  const L = rng.range(0.15, 0.3);
  const col = pickColor(rng, rng.pick(['chrome', 'castIron', 'rust']));
  const parts = [flat(k, OL.bar(L * 0.8, 0.014, 0.018), 0.006, { name: 'wrench shank', color: col })];
  parts.push(flat(k, OL.translate(OL.horseshoe(0.017, 0.012, 70, 0), L * 0.42, 0), 0.007, { name: 'wrench jaw', color: col }));
  parts.push(flat(k, OL.translate(OL.ellipse(0.016, 0.016), -L * 0.42, 0), 0.007, { name: 'wrench ring', color: col }));
  return settle(parts);
}

export function hammerSmall(k, rng) {
  const L = rng.range(0.25, 0.33);
  const parts = [
    k.rod({ from: [-L / 2, 0.014, 0], to: [L / 2 - 0.01, 0.014, 0], t: 0.026, t2: 0.022, name: 'hammer handle', color: pickColor(rng, rng.pick(['pine', 'oak'])) }),
    k.block({ min: [L / 2 - 0.03, 0, -0.06], max: [L / 2, 0.03, 0.05], facing: '+y', corner: 0.006, name: 'hammer head', color: pickColor(rng, rng.pick(['castIron', 'rust'])) }),
  ];
  return settle(parts);
}

export function ropeCoil(k, rng) {
  const turns = rng.range(2.2, 3.6), R = rng.range(0.06, 0.14), t = rng.range(0.01, 0.018);
  const path = [];
  const N = Math.round(turns * 18);
  for (let i = 0; i <= N; i++) {
    const a = (i / N) * turns * Math.PI * 2;
    const r = R * (0.35 + 0.65 * (i / N));
    path.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return settle([flat(k, OL.strokePath(path, t), t, { name: 'rope coil', color: pickColor(rng, rng.pick(['burlap', 'straw', 'linen'])), wobble: 0.004 })]);
}

export function rubberBand(k, rng) {
  const R = rng.range(0.012, 0.025);
  return settle([flat(k, OL.horseshoe(R, 0.003, 10, rng.range(0, 360)), 0.002, { name: 'rubber band', color: pickColor(rng, rng.pick(['terracotta', 'butter', 'rubber'])), edgeLen: 0.002 })]);
}

export function clothespeg(k, rng) {
  const L = rng.range(0.07, 0.09);
  const col = pickColor(rng, 'pine');
  return settle([
    flat(k, OL.translate(OL.bar(L, 0.009, 0.007), 0, -0.0045), 0.01, { name: 'peg half', color: col }),
    flat(k, OL.translate(OL.bar(L, 0.009, 0.007), 0, 0.0045), 0.01, { name: 'peg half', color: col }),
    k.rod({ from: [-0.008, 0.005, -0.009], to: [-0.008, 0.005, 0.009], t: 0.004, name: 'spring', color: pickColor(rng, 'chrome'), edgeLen: 0.0015 }),
  ]);
}

// ---------------------------------------------------------------- tableware / containers
export function mug(k, rng, o = {}) {
  const r = o.r ?? rng.range(0.037, 0.047), h = o.h ?? rng.range(0.08, 0.105);
  const style = o.style || rng.pick(['straight', 'tapered', 'belly', 'enamel']);
  const col = o.color || (style === 'enamel' ? pickColor(rng, rng.pick(['enamelWhite', 'mint', 'butter', 'navyEnamel'])) : pickColor(rng, rng.pick(['ceramic', 'ceramic', 'terracotta', 'mint', 'butter', 'duckEgg'])));
  const rim = style === 'enamel' ? pickColor(rng, rng.pick(['navyEnamel', 'castIron'])) : null;
  const prof = style === 'tapered' ? [[r * 0.8, 0], [r * 0.82, 0.006], [r, h]] : style === 'belly' ? [[r * 0.8, 0], [r * 0.95, 0.008], [r * 1.05, h * 0.45], [r * 0.95, h]] : [[r * 0.92, 0], [r, 0.006], [r, h]];
  const parts = [];
  const raw = isRaw(k);
  // merged: an open gore shell with a floor (really hollow); raw: a plain body
  parts.push(...roundBody(k, { profile: prof, name: 'mug', color: col, color2: rim, hollow: raw ? null : { wall: Math.max(0.0055, r * 0.13), floor: 0.007 } }));
  const ht = Math.max(0.007, r * 0.22), hs = rng.range(0.022, 0.032);
  const hx = (style === 'belly' ? r * 1.0 : r) - 0.004;
  const path = rng.chance(0.5)
    ? [[hx, h * 0.85], [hx + hs * 0.8, h * 0.85], [hx + hs, h * 0.6], [hx + hs * 0.8, h * 0.25], [hx, h * 0.22]]
    : [[hx, h * 0.8], [hx + hs, h * 0.82], [hx + hs, h * 0.3], [hx, h * 0.28]];
  parts.push(k.pillowAxis({ axis: 'z', outline: OL.strokePath(path, ht, { smooth: 2 }), at: 0, thickness: ht * 0.9, name: 'mug handle', color: col, blend: 0.004 }));
  return settle(parts);
}

export function cup(k, rng) {
  const r = rng.range(0.038, 0.045), h = rng.range(0.05, 0.065);
  const col = pickColor(rng, 'ceramic');
  const cupParts = mug(k, rng, { r, h, style: 'tapered', color: col });
  const saucer = plate(k, rng, { r: rng.range(0.065, 0.08), color: col });
  const sb = saucer.reduce((m, p) => Math.max(m, p.transform.position[1]), 0);
  return settle([...saucer, ...placeParts(cupParts, { position: [0, 0.01 + sb * 0, 0] })]);
}

export function plate(k, rng, o = {}) {
  const r = o.r ?? rng.range(0.1, 0.135), h = o.h ?? rng.range(0.014, 0.022);
  const col = o.color || pickColor(rng, rng.pick(['ceramic', 'ceramic', 'enamelWhite', 'duckEgg', 'butter']));
  const rimC = rng.chance(0.4) ? pickColor(rng, rng.pick(['navyEnamel', 'greenPaint', 'redEnamel'])) : null;
  const parts = [k.disc({ r, h, base: [0, 0, 0], front: h * 0.35, name: 'plate', color: col, color2: rimC, wobble: (k.defaults.wobble || 0) * 0.4 })];
  if (!isRaw(k)) parts.push(k.disc({ r: r * 0.68, h: h, base: [0, h * 0.45, 0], op: 'subtract', front: h * 0.3, wobble: 0, name: 'plate well', color: col }));
  return settle(parts);
}

export function bowl(k, rng, o = {}) {
  const r = o.r ?? rng.range(0.06, 0.12), h = o.h ?? r * rng.range(0.45, 0.7);
  const col = o.color || pickColor(rng, rng.pick(['ceramic', 'terracotta', 'mint', 'butter', 'pine', 'enamelWhite']));
  const prof = [[r * 0.45, 0], [r * 0.5, h * 0.08], [r * 0.85, h * 0.45], [r, h]];
  const parts = roundBody(k, { profile: prof, name: 'bowl', color: col, hollow: isRaw(k) ? null : { wall: Math.max(0.006, r * 0.08), floor: 0.008 } });
  return settle(parts);
}

const BOTTLE_PROFILES = {
  wine: [[0.037, 0], [0.038, 0.02], [0.038, 0.2], [0.03, 0.235], [0.016, 0.26], [0.014, 0.29], [0.015, 0.3]],
  milk: [[0.04, 0], [0.042, 0.02], [0.042, 0.13], [0.035, 0.17], [0.027, 0.19], [0.028, 0.2]],
  medicine: [[0.024, 0], [0.026, 0.01], [0.026, 0.08], [0.018, 0.094], [0.009, 0.1], [0.009, 0.115]],
  soda: [[0.028, 0], [0.03, 0.02], [0.025, 0.06], [0.031, 0.1], [0.031, 0.13], [0.018, 0.17], [0.012, 0.2], [0.013, 0.21]],
  jug: [[0.07, 0], [0.085, 0.05], [0.09, 0.12], [0.07, 0.2], [0.03, 0.24], [0.02, 0.26], [0.022, 0.28]],
  flask: [[0.03, 0], [0.034, 0.02], [0.034, 0.12], [0.02, 0.15], [0.011, 0.16], [0.011, 0.18]],
  oil: [[0.032, 0], [0.034, 0.015], [0.034, 0.17], [0.026, 0.2], [0.012, 0.24], [0.012, 0.26]],
};

export function bottle(k, rng, o = {}) {
  const kind = o.kind || rng.pick(Object.keys(BOTTLE_PROFILES));
  const sr = rng.range(0.85, 1.2) * (o.scale ?? 1), sh = rng.range(0.85, 1.2) * (o.scale ?? 1);
  const prof = BOTTLE_PROFILES[kind].map(([r, y]) => [r * sr, y * sh]);
  const H = prof[prof.length - 1][1], R = Math.max(...prof.map((p) => p[0]));
  const glass = kind === 'jug' ? pickColor(rng, rng.pick(['ceramic', 'terracotta', 'cream'])) : pickColor(rng, rng.pick(['glass', 'glassGreen', 'glassBrown', 'glassGreen']));
  const parts = [];
  const raw = isRaw(k);
  parts.push(...(raw ? k.lathe({ profile: prof, mode: 'silhouette', copies: 1, name: kind + ' bottle', color: glass })
    : k.lathe({ profile: prof, mode: 'silhouette', copies: 3, name: kind + ' bottle', color: glass })));
  const neckR = prof[prof.length - 1][0];
  const capCol = pickColor(rng, rng.pick(['cardboard', 'brass', 'redEnamel', 'chrome', 'castIron']));
  parts.push(k.disc({ r: neckR * 1.12, h: rng.range(0.012, 0.022) * sh, base: [0, H - 0.006, 0], name: 'cap', color: capCol, front: 0.003 }));
  if (rng.chance(0.65) && kind !== 'jug') {
    const lh = H * rng.range(0.2, 0.35), ly = H * rng.range(0.15, 0.3);
    const lr = Math.min(...prof.filter((p) => p[1] >= ly && p[1] <= ly + lh).map((p) => p[0]).concat([R]));
    const label = pickColor(rng, rng.pick(['paper', 'cream', 'butter', 'redEnamel']));
    if (raw) parts.push(k.pillowAxis({ axis: 'z', outline: OL.translate(OL.rect(lr * 1.3, lh), 0, ly + lh / 2), at: lr * 0.75, thickness: 0.004, name: 'label', color: label }));
    else parts.push(k.disc({ r: lr + 0.0015, h: lh, base: [0, ly, 0], name: 'label', color: label, front: 0.001, blend: 0.002 }));
  }
  if (kind === 'jug') {
    const path = [[R * 0.3, H * 0.86], [R * 0.8, H * 0.84], [R * 1.05, H * 0.6], [R * 0.95, H * 0.45]];
    parts.push(k.pillowAxis({ axis: 'z', outline: OL.strokePath(path, 0.014, { smooth: 2 }), at: 0, name: 'jug handle', color: glass }));
  }
  return settle(parts);
}

export function jar(k, rng, o = {}) {
  const r = rng.range(0.03, 0.06), h = r * rng.range(1.4, 2.4);
  const contents = pickColor(rng, rng.pick(['food', 'food', 'glass', 'straw']));
  const glass = pickColor(rng, 'glass');
  const prof = [[r * 0.95, 0], [r, 0.008], [r, h * 0.85], [r * 0.8, h * 0.93], [r * 0.8, h]];
  const parts = roundBody(k, { profile: prof, name: 'jar', color: contents, color2: glass });
  const lid = pickColor(rng, rng.pick(['chrome', 'brass', 'redEnamel', 'butter', 'paper']));
  parts.push(k.disc({ r: r * 0.86, h: rng.range(0.012, 0.02), base: [0, h - 0.004, 0], name: 'jar lid', color: lid, front: 0.004 }));
  if (rng.chance(0.4)) parts.push(k.pillowAxis({ axis: 'z', outline: OL.translate(OL.roundedRect(r * 1.1, h * 0.35, 0.004), 0, h * 0.45), at: r * 0.82, thickness: 0.003, name: 'label', color: pickColor(rng, 'paper') }));
  return settle(parts);
}

export function can(k, rng, o = {}) {
  const r = rng.range(0.032, 0.05), h = rng.range(0.07, 0.12) * (o.tall ? 1.4 : 1);
  const metal = pickColor(rng, rng.pick(['galvanized', 'chrome', 'rust']));
  const label = pickColor(rng, rng.pick(['redEnamel', 'butter', 'mint', 'navyEnamel', 'paper', 'greenPaint']));
  const parts = [k.disc({ r, h, base: [0, 0, 0], name: 'can', color: label, color2: metal, front: 0.003 })];
  parts.push(k.disc({ r: r + 0.0015, h: 0.006, base: [0, 0, 0], name: 'rim', color: metal, front: 0.002 }));
  parts.push(k.disc({ r: r + 0.0015, h: 0.006, base: [0, h - 0.006, 0], name: 'rim', color: metal, front: 0.002 }));
  if (rng.chance(0.3)) return settle(placeParts(parts, { rotation: [90, 0, 0] })); // lying on its side
  return settle(parts);
}

export function tin(k, rng) {
  const round = rng.chance(0.5);
  const col = pickColor(rng, rng.pick(['redEnamel', 'butter', 'mint', 'navyEnamel', 'greenPaint', 'rust', 'galvanized']));
  const lidC = rng.chance(0.5) ? col : pickColor(rng, rng.pick(['brass', 'castIron', 'chrome']));
  if (round) {
    const r = rng.range(0.04, 0.11), h = r * rng.range(0.35, 1.2);
    return settle([
      k.disc({ r, h: h * 0.85, base: [0, 0, 0], name: 'tin', color: col, front: 0.003 }),
      k.disc({ r: r + 0.002, h: h * 0.22, base: [0, h * 0.8, 0], name: 'tin lid', color: lidC, front: 0.004 }),
    ]);
  }
  const w = rng.range(0.08, 0.25), d = w * rng.range(0.5, 1), h = rng.range(0.04, 0.12);
  return settle([
    k.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h * 0.82, d / 2], facing: '+y', corner: Math.min(w, d) * 0.12, front: 0.003, name: 'tin', color: col }),
    k.block({ min: [-w / 2 - 0.002, h * 0.78, -d / 2 - 0.002], max: [w / 2 + 0.002, h, d / 2 + 0.002], facing: '+y', corner: Math.min(w, d) * 0.12, front: 0.005, name: 'tin lid', color: lidC }),
  ]);
}

export function book(k, rng, o = {}) {
  const h = o.h ?? rng.range(0.17, 0.3), d = o.d ?? h * rng.range(0.62, 0.78), t = o.t ?? rng.range(0.015, 0.06);
  const col = o.color || pickColor(rng, 'books', 0.06);
  const parts = [
    k.block({ min: [-t / 2, 0, -d / 2], max: [t / 2, h, d / 2], facing: '+z', corner: Math.min(0.004, t * 0.2), front: 0.004, name: 'book', color: col, color2: pickColor(rng, 'paper') }),
  ];
  if (!o.noPages) parts.push(k.block({ min: [-t / 2 + 0.002, 0.003, -d / 2 - 0.002], max: [t / 2 - 0.002, h - 0.003, -d / 2 + 0.01], facing: '-z', corner: 0.001, front: 0.001, name: 'pages', color: pickColor(rng, 'paper'), wobble: 0 }));
  if (o.lying) return settle(placeParts(parts, { rotation: [0, 0, 90] }));
  return parts;
}

export function smallBox(k, rng) {
  const w = rng.range(0.06, 0.25), d = w * rng.range(0.5, 1), h = rng.range(0.03, 0.15);
  return settle([k.block({ min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2], facing: '+y', corner: 0.004, front: 0.004, name: 'box', color: pickColor(rng, rng.pick(['cardboard', 'paper', 'redEnamel', 'butter', 'walnut'])) })]);
}

// ---------------------------------------------------------------- food
export function apple(k, rng) {
  const r = rng.range(0.03, 0.042);
  return settle([
    k.pillow({ outline: OL.scale(OL.blob(r, 2, 0.08, rng), 1, 0.9), center: [0, r * 0.9, 0], n: '+z', name: 'apple', color: pickColor(rng, rng.pick(['food', 'redEnamel', 'mint'])) }),
    k.rod({ from: [0, r * 1.6, 0], to: [0.003, r * 2.05, 0], t: 0.003, name: 'stalk', color: '#4a3a22', edgeLen: 0.0015 }),
  ]);
}
export function potato(k, rng) {
  const r = rng.range(0.03, 0.05);
  const ol = OL.scale(OL.blob(r, 2, 0.25, rng), rng.range(1.1, 1.5), 1);
  return settle([k.puff({ outline: ol, thickness: r * 1.3, center: [0, r * 0.65, 0], yaw: rng.range(0, 180), name: 'potato', color: pickColor(rng, rng.pick(['cardboard', 'burlap'])) })]);
}
export function onion(k, rng) {
  const r = rng.range(0.03, 0.045);
  return settle(k.lathe({ profile: [[0.006, 0], [r * 0.7, r * 0.3], [r, r * 0.9], [r * 0.7, r * 1.5], [0.006, r * 2.1]], mode: 'silhouette', copies: isRaw(k) ? 1 : 2, name: 'onion', color: pickColor(rng, rng.pick(['terracotta', 'straw', 'food'])) }));
}
export function bread(k, rng) {
  const w = rng.range(0.18, 0.3), d = w * rng.range(0.45, 0.6), th = rng.range(0.08, 0.11);
  return settle([k.puff({ w, d, thickness: th, center: [0, th / 2, 0], puff: 0.9, squareness: 3, name: 'bread loaf', color: pickColor(rng, rng.pick(['cardboard', 'oak', 'pine'])) })]);
}
export function cheese(k, rng) {
  const r = rng.range(0.06, 0.12), h = rng.range(0.04, 0.07);
  const a = rng.range(0.4, 0.9);
  const ol = OL.polygon([[0, 0], [r, -r * Math.tan(a / 2)], [r, r * Math.tan(a / 2)]], false);
  return settle([k.extrude({ axis: 'y', outline: ol, from: 0, to: h, name: 'cheese', color: pickColor(rng, 'butter'), front: 0.006 })]);
}

// ---------------------------------------------------------------- registry
export const ITEMS = {
  fork: { fn: fork, tags: ['cutlery'] },
  knife: { fn: knife, tags: ['cutlery'] },
  spoon: { fn: spoon, tags: ['cutlery'] },
  teaspoon: { fn: teaspoon, tags: ['cutlery'] },
  woodenSpoon: { fn: woodenSpoon, tags: ['utensil'] },
  spatula: { fn: spatula, tags: ['utensil'] },
  ladle: { fn: ladle, tags: ['utensil'] },
  whisk: { fn: whisk, tags: ['utensil'] },
  rollingPin: { fn: rollingPin, tags: ['utensil'] },
  scissors: { fn: scissors, tags: ['utensil', 'junk'] },
  key: { fn: key, tags: ['junk'] },
  pencil: { fn: pencil, tags: ['junk'] },
  battery: { fn: battery, tags: ['junk'] },
  candle: { fn: candle, tags: ['junk'] },
  spool: { fn: spool, tags: ['junk'] },
  yarnBall: { fn: yarnBall, tags: ['junk', 'linen'] },
  matchbox: { fn: matchbox, tags: ['junk'] },
  coin: { fn: coin, tags: ['junk'] },
  screw: { fn: screw, tags: ['junk', 'tool'] },
  tapeRoll: { fn: tapeRoll, tags: ['junk'] },
  lightBulb: { fn: lightBulb, tags: ['junk'] },
  rag: { fn: rag, tags: ['junk', 'linen'] },
  folded: { fn: folded, tags: ['linen'] },
  comb: { fn: comb, tags: ['junk'] },
  screwdriver: { fn: screwdriver, tags: ['tool', 'junk'] },
  wrench: { fn: wrench, tags: ['tool', 'junk'] },
  hammer: { fn: hammerSmall, tags: ['tool'] },
  ropeCoil: { fn: ropeCoil, tags: ['junk', 'tool'] },
  rubberBand: { fn: rubberBand, tags: ['junk'] },
  clothespeg: { fn: clothespeg, tags: ['junk', 'linen'] },
  mug: { fn: mug, tags: ['tableware'] },
  cup: { fn: cup, tags: ['tableware'] },
  plate: { fn: plate, tags: ['tableware'] },
  bowl: { fn: bowl, tags: ['tableware'] },
  bottle: { fn: bottle, tags: ['container'] },
  jar: { fn: jar, tags: ['container', 'food'] },
  can: { fn: can, tags: ['container', 'food'] },
  tin: { fn: tin, tags: ['container', 'junk'] },
  smallBox: { fn: smallBox, tags: ['container', 'junk'] },
  book: { fn: (k, rng) => book(k, rng, { lying: rng.chance(0.5) }), tags: ['book'] },
  apple: { fn: apple, tags: ['food'] },
  potato: { fn: potato, tags: ['food'] },
  onion: { fn: onion, tags: ['food'] },
  bread: { fn: bread, tags: ['food'] },
  cheese: { fn: cheese, tags: ['food'] },
};

/** Item ids carrying any of the tags. */
export function itemsWithTags(tags) {
  return Object.keys(ITEMS).filter((id) => ITEMS[id].tags.some((t) => tags.includes(t)));
}

/** Build a random item from ids (uniform) or weights {id: w}. */
export function randomItem(k, rng, idsOrWeights) {
  const id = Array.isArray(idsOrWeights) ? rng.pick(idsOrWeights) : rng.weighted(Object.entries(idsOrWeights));
  return { id, parts: ITEMS[id].fn(k, rng.fork(id), {}) };
}

export { vadd, shade, varyColor, PALETTES };
