/* Tileable Art: small shared helpers for generators and the engine. */

/** Rendered windows never leave [-MAX_PAD, 1 + MAX_PAD] in tile units. */
export const MAX_PAD = 0.125;

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, t) => a + (b - a) * t;
export const fract = x => x - Math.floor(x);
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const nextPow2 = n => 2 ** Math.ceil(Math.log2(Math.max(1, n)));

/** Small fast seeded RNG. `const rnd = mulberry32(seed); rnd()` gives [0, 1). */
export function mulberry32(seed) {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 32-bit integer hash (same family as the GLSL ihash). */
export function hash32(x) {
  x = Math.imul((x ^ (x >>> 16)) >>> 0, 0x7feb352d) >>> 0;
  x = Math.imul((x ^ (x >>> 15)) >>> 0, 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/** '#rgb' / '#rrggbb' (or [r,g,b] 0..1) to [r, g, b] in 0..1. */
export function hexToRgb(hex) {
  if (Array.isArray(hex)) return [hex[0], hex[1], hex[2]];
  let s = String(hex || '#000').trim().replace('#', '');
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  const n = parseInt(s.slice(0, 6), 16) || 0;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex(rgb) {
  const h = v => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0');
  return '#' + h(rgb[0]) + h(rgb[1]) + h(rgb[2]);
}

/**
 * Integer tile offsets [dx, dy] at which an object centred at (x, y) (tile units, usually inside 0..1)
 * with half-extent (rx, ry) touches the renderable region [-pad, 1 + pad]^2. Always includes the copies a
 * seamless texture needs; draw the object once per returned offset.
 */
export function wrapOffsets(x, y, rx, ry = rx, pad = MAX_PAD) {
  const out = [];
  const x0 = Math.ceil(-pad - rx - x), x1 = Math.floor(1 + pad + rx - x);
  const y0 = Math.ceil(-pad - ry - y), y1 = Math.floor(1 + pad + ry - y);
  for (let dy = y0; dy <= y1; dy++) for (let dx = x0; dx <= x1; dx++) out.push([dx, dy]);
  return out;
}

/** Shortest signed distance from b to a on the unit torus. */
export const torusDelta = (a, b) => { const d = a - b; return d - Math.round(d); };

export function deepClone(v) {
  if (Array.isArray(v)) return v.map(deepClone);
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = deepClone(v[k]); return o; }
  return v;
}

/**
 * Let the browser breathe during long work (an 8K export, a simulation). Uses a message channel rather than a
 * timer: timers are slowed to one a second, later one a minute, in a tab the visitor has switched away from,
 * which would make a big export crawl.
 */
const yieldChannel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
const yieldWaiting = [];
if (yieldChannel) yieldChannel.port1.onmessage = () => { const next = yieldWaiting.shift(); if (next) next(); };
export const yieldToBrowser = () => new Promise(resolve => {
  if (yieldChannel) { yieldWaiting.push(resolve); yieldChannel.port2.postMessage(0); } else setTimeout(resolve, 0);
});
export const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));

/** Default parameter values of a generator definition. */
export function defaultParams(def) {
  const o = {};
  for (const p of def.params || []) if (p.id && p.type !== 'group') o[p.id] = deepClone(p.default);
  return o;
}

/** Index of a select parameter's current value within its options. */
export function optionIndex(param, value) {
  const opts = param.options || [];
  for (let i = 0; i < opts.length; i++) {
    const v = (opts[i] && typeof opts[i] === 'object') ? opts[i].value : opts[i];
    if (v === value) return i;
  }
  return 0;
}
