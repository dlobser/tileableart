// The one mesh type every MeshCrusher module passes around. Plain typed arrays, no three.js,
// so the whole pipeline runs in node, in a Web Worker, or on the main thread.
//
// Mesh = {
//   positions: Float32Array(3 * V)   meters, Y up, right-handed (three.js convention)
//   indices:   Uint32Array(3 * T)    CCW winding seen from outside
//   normals?:  Float32Array(3 * V)
//   uvs?:      Float32Array(2 * V)   0..1, v up (glTF/three flipY handled by exporters)
//   colors?:   Float32Array(3 * V)   sRGB 0..1 base paint colour per vertex
//   partIds?:  Uint16Array(V)        index into thing.parts of the dominant part at the vertex
//   name?:     string
// }

export function makeMesh(positions, indices, extra = {}) {
  return {
    positions: positions instanceof Float32Array ? positions : new Float32Array(positions),
    indices: indices instanceof Uint32Array ? indices : new Uint32Array(indices),
    ...extra,
  };
}

export const vertexCount = (m) => m.positions.length / 3;
export const triangleCount = (m) => m.indices.length / 3;

export function cloneMesh(m) {
  const out = { ...m };
  for (const k of ['positions', 'indices', 'normals', 'uvs', 'colors', 'partIds']) {
    if (m[k]) out[k] = m[k].slice();
  }
  return out;
}

/** Area-weighted smooth vertex normals. Writes and returns mesh.normals. */
export function computeNormals(m) {
  const p = m.positions, idx = m.indices;
  const n = new Float32Array(p.length);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
  }
  m.normals = n;
  return n;
}

export function computeBounds(m) {
  const p = m.positions;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (p[i + k] < min[k]) min[k] = p[i + k];
      if (p[i + k] > max[k]) max[k] = p[i + k];
    }
  }
  return { min, max };
}

/** Concatenate meshes (attributes kept only if present on all). */
export function mergeMeshes(meshes) {
  let V = 0, T = 0;
  for (const m of meshes) { V += vertexCount(m); T += m.indices.length; }
  const out = { positions: new Float32Array(V * 3), indices: new Uint32Array(T) };
  const attrs = [['normals', 3, Float32Array], ['uvs', 2, Float32Array], ['colors', 3, Float32Array], ['partIds', 1, Uint16Array]];
  for (const [k, size, Type] of attrs) {
    if (meshes.length && meshes.every((m) => m[k])) out[k] = new Type(V * size);
  }
  let vo = 0, to = 0;
  for (const m of meshes) {
    out.positions.set(m.positions, vo * 3);
    for (const [k, size] of attrs) if (out[k]) out[k].set(m[k], vo * size);
    for (let i = 0; i < m.indices.length; i++) out.indices[to + i] = m.indices[i] + vo;
    vo += vertexCount(m); to += m.indices.length;
  }
  return out;
}

/** Signed volume; positive when winding is CCW-outward. Handy for tests. */
export function signedVolume(m) {
  const p = m.positions, idx = m.indices;
  let v = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
       - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
       + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return v / 6;
}

/** Count edges not shared by exactly two triangles (0 == closed manifold-ish). Handy for tests. */
export function countOpenEdges(m) {
  const idx = m.indices, map = new Map();
  const V = vertexCount(m);
  for (let t = 0; t < idx.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + (e + 1) % 3];
      const key = a < b ? a * V + b : b * V + a;
      map.set(key, (map.get(key) || 0) + 1);
    }
  }
  let open = 0;
  for (const c of map.values()) if (c !== 2) open++;
  return open;
}
