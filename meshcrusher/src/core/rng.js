// Deterministic seeded RNG. Everything procedural in MeshCrusher must draw from one of
// these (never Math.random) so a Thing rebuilds identically from its seed.

function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function toSeed(seed) {
  if (typeof seed === 'number') return (seed >>> 0) || 1;
  return hashString(String(seed)) || 1;
}

export class RNG {
  constructor(seed = 1) {
    this.s = toSeed(seed);
  }
  /** float in [0,1) (mulberry32) */
  next() {
    let t = (this.s += 0x6d2b79f5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** float in [a,b) */
  range(a, b) { return a + (b - a) * this.next(); }
  /** integer in [a,b] inclusive */
  int(a, b) { return Math.floor(this.range(a, b + 1)); }
  /** true with probability p */
  chance(p = 0.5) { return this.next() < p; }
  /** random element */
  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }
  /** weighted pick: items [[value, weight], ...] */
  weighted(items) {
    let total = 0;
    for (const [, w] of items) total += w;
    let r = this.next() * total;
    for (const [v, w] of items) { r -= w; if (r <= 0) return v; }
    return items[items.length - 1][0];
  }
  /** approx gaussian, mean 0, sd 1 */
  gauss() {
    let u = 0;
    for (let i = 0; i < 6; i++) u += this.next();
    return (u - 3) / Math.SQRT1_2;
  }
  /** v * (1 +- amount) */
  vary(v, amount = 0.1) { return v * (1 + this.range(-amount, amount)); }
  /** independent child stream; use one per sub-object so edits don't reshuffle siblings */
  fork(label = '') { return new RNG(toSeed(this.s + ':' + label + ':' + this.int(0, 1e9))); }
  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
}

// ---- value noise (deterministic, seedable), used for wobble / paint ----

function hash3(ix, iy, iz, seed) {
  let h = seed ^ Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(iz, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
const smooth = (t) => t * t * (3 - 2 * t);

/** 3D value noise in [0,1] */
export function noise3(x, y, z, seed = 1) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = smooth(x - ix), fy = smooth(y - iy), fz = smooth(z - iz);
  const l = (a, b, t) => a + (b - a) * t;
  const c = (dx, dy, dz) => hash3(ix + dx, iy + dy, iz + dz, seed);
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), fx), l(c(0, 1, 0), c(1, 1, 0), fx), fy),
    l(l(c(0, 0, 1), c(1, 0, 1), fx), l(c(0, 1, 1), c(1, 1, 1), fx), fy),
    fz
  );
}

/** fractal value noise in [0,1] */
export function fbm3(x, y, z, seed = 1, octaves = 4) {
  let sum = 0, amp = 0.5, norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise3(x, y, z, seed + o * 1013);
    norm += amp;
    x *= 2.03; y *= 2.03; z *= 2.03; amp *= 0.5;
  }
  return sum / norm;
}
