/* Tileable Art: colour gradients ("ramps") as 256x1 lookup textures. */
import { hexToRgb, clamp } from './util.js';
import { makeTexture } from './gl.js';

const RAMP_SIZE = 256;

/** Accepts [{t, c}], [[t, '#hex'], ...] or ['#hex', '#hex', ...] (evenly spaced). Returns sorted [{t, c:[r,g,b]}]. */
export function normalizeStops(stops) {
  if (!Array.isArray(stops) || !stops.length) return [{ t: 0, c: [0, 0, 0] }, { t: 1, c: [1, 1, 1] }];
  const out = stops.map((s, i) => {
    if (typeof s === 'string') return { t: stops.length > 1 ? i / (stops.length - 1) : 0, c: hexToRgb(s) };
    if (Array.isArray(s)) return { t: +s[0], c: hexToRgb(s[1]) };
    return { t: +s.t, c: hexToRgb(s.c) };
  });
  out.sort((a, b) => a.t - b.t);
  return out;
}

const toLinear = v => Math.pow(v, 2.2);
const toSrgb = v => Math.pow(clamp(v, 0, 1), 1 / 2.2);

/** Colour of a gradient at x (0..1), interpolated in linear light. Returns [r, g, b] in 0..1 (sRGB). */
export function sampleStops(stops, x) {
  const s = stops;
  if (x <= s[0].t) return s[0].c.slice();
  if (x >= s[s.length - 1].t) return s[s.length - 1].c.slice();
  let i = 0;
  while (i < s.length - 2 && x > s[i + 1].t) i++;
  const a = s[i], b = s[i + 1];
  const k = b.t > a.t ? (x - a.t) / (b.t - a.t) : 0;
  return [0, 1, 2].map(j => toSrgb(toLinear(a.c[j]) + (toLinear(b.c[j]) - toLinear(a.c[j])) * k));
}

/** RGBA8 pixels of a gradient, `n` wide. */
export function rampPixels(stops, n = RAMP_SIZE) {
  const s = normalizeStops(stops);
  const data = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const c = sampleStops(s, i / (n - 1));
    data[i * 4] = Math.round(c[0] * 255);
    data[i * 4 + 1] = Math.round(c[1] * 255);
    data[i * 4 + 2] = Math.round(c[2] * 255);
    data[i * 4 + 3] = 255;
  }
  return data;
}

/** CSS linear-gradient() for a stop list (used by the gradient editor). */
export function rampCss(stops, dir = 'to right') {
  const s = normalizeStops(stops);
  const parts = [];
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const c = sampleStops(s, i / steps);
    parts.push(`rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)}) ${(i / steps * 100).toFixed(1)}%`);
  }
  return `linear-gradient(${dir}, ${parts.join(', ')})`;
}

/** Caches gradient textures by content. */
export class RampCache {
  constructor(gl, max = 96) { this.gl = gl; this.map = new Map(); this.max = max; }

  get(stops) {
    const key = JSON.stringify(stops);
    let tex = this.map.get(key);
    if (tex) { this.map.delete(key); this.map.set(key, tex); return tex; }
    const gl = this.gl;
    tex = makeTexture(gl, { width: RAMP_SIZE, height: 1, data: rampPixels(stops), wrap: gl.CLAMP_TO_EDGE });
    this.map.set(key, tex);
    if (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      gl.deleteTexture(this.map.get(oldest));
      this.map.delete(oldest);
    }
    return tex;
  }
}
