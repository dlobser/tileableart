// Small shared helpers for the iso module.

/** integer -> float in [0,1), stateless hash */
export function hash01(n) {
  let h = Math.imul((n | 0) ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** integer seed from an RNG-like (or a default) without throwing */
export function seedFrom(rng, fallback = 1337) {
  if (rng && typeof rng.next === 'function') return 1 + Math.floor(rng.next() * 2147483000);
  return fallback;
}

export function emptyMesh(withAttrs = true) {
  const m = { positions: new Float32Array(0), indices: new Uint32Array(0) };
  if (withAttrs) {
    m.normals = new Float32Array(0);
    m.colors = new Float32Array(0);
    m.partIds = new Uint16Array(0);
  }
  return m;
}
