// Small procedural test meshes for the surface module (tests, previews, debugging).
// Pure JS, deterministic.

import { RNG, fbm3 } from '../core/rng.js';
import { computeNormals, mergeMeshes } from '../core/mesh.js';
import { hexToRgb } from '../core/color.js';

/** Unit icosphere (radius r) subdivided `level` times. 20 * 4^level triangles. */
export function makeIcosphere(level = 3, r = 1) {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map((v) => { const l = Math.hypot(...v); return v.map((x) => x / l); });
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let l = 0; l < level; l++) {
    const cache = new Map();
    const mid = (a, b) => {
      const k = a < b ? a + '_' + b : b + '_' + a;
      if (cache.has(k)) return cache.get(k);
      const m = verts[a].map((x, i) => (x + verts[b][i]) / 2);
      const len = Math.hypot(...m);
      verts.push(m.map((x) => x / len));
      cache.set(k, verts.length - 1);
      return verts.length - 1;
    };
    const nf = [];
    for (const [a, b, c] of faces) {
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nf;
  }
  const mesh = { positions: new Float32Array(verts.flat().map((x) => x * r)), indices: new Uint32Array(faces.flat()) };
  computeNormals(mesh);
  return mesh;
}

/** Axis-aligned box subdivided into n x n quads per side (shared vertices along edges). */
export function makeBox(sx = 1, sy = 1, sz = 1, n = 4) {
  const pos = [], idx = [];
  const map = new Map();
  const vid = (x, y, z) => {
    const k = `${x.toFixed(5)},${y.toFixed(5)},${z.toFixed(5)}`;
    if (map.has(k)) return map.get(k);
    pos.push(x, y, z);
    map.set(k, pos.length / 3 - 1);
    return pos.length / 3 - 1;
  };
  const faces = [
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  const h = [sx / 2, sy / 2, sz / 2];
  for (const [nn, u, v] of faces) {
    const g = [];
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const a = -1 + (2 * i) / n, b = -1 + (2 * j) / n;
        const p = [0, 1, 2].map((k) => (nn[k] + u[k] * a + v[k] * b) * h[k]);
        g.push(vid(p[0], p[1], p[2]));
      }
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const a = g[j * (n + 1) + i], b = g[j * (n + 1) + i + 1], c = g[(j + 1) * (n + 1) + i + 1], d = g[(j + 1) * (n + 1) + i];
        idx.push(a, b, c, a, c, d);
      }
    }
  }
  const mesh = { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
  computeNormals(mesh);
  return mesh;
}

/**
 * Lumpy noise-displaced sphere with two-colour vertex colours (soft blend around x = 0) and
 * partIds 0 (x<0, colorA) / 1 (x>0, colorB). Tessellation is jittered to mimic iso output.
 */
export function makeLumpySphere({ level = 4, radius = 0.5, lump = 0.12, seed = 7, colorA = '#c0392b', colorB = '#2e5fa8', blend = 0.08, center = [0, 0.5, 0], scale = [1, 1, 1] } = {}) {
  const m = makeIcosphere(level, 1);
  const rng = new RNG(seed);
  const P = m.positions, V = P.length / 3;
  const ca = hexToRgb(colorA), cb = hexToRgb(colorB);
  const colors = new Float32Array(V * 3), partIds = new Uint16Array(V);
  for (let i = 0; i < V; i++) {
    let x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    // tangential jitter -> uneven triangles
    const j = 0.35 / (1 << level); x += rng.range(-j, j); y += rng.range(-j, j); z += rng.range(-j, j);
    const l = Math.hypot(x, y, z); x /= l; y /= l; z /= l;
    const d = 1 + lump * (fbm3(x * 1.7 + 3, y * 1.7, z * 1.7, seed, 3) - 0.5) * 2;
    const px = x * d * radius * scale[0], py = y * d * radius * scale[1], pz = z * d * radius * scale[2];
    P[i * 3] = px + center[0]; P[i * 3 + 1] = py + center[1]; P[i * 3 + 2] = pz + center[2];
    const t = Math.min(1, Math.max(0, 0.5 + px / (2 * blend * radius * 2)));
    const s = t * t * (3 - 2 * t);
    for (let k = 0; k < 3; k++) colors[i * 3 + k] = ca[k] * (1 - s) + cb[k] * s;
    partIds[i] = px < 0 ? 0 : 1;
  }
  m.colors = colors; m.partIds = partIds;
  computeNormals(m);
  return m;
}

/** A crude globby "stool": seat blob + 3 leg blobs merged by concatenation, coloured per part. */
export function makeStool(seed = 3) {
  const parts = [];
  const seat = makeLumpySphere({ level: 4, radius: 0.25, lump: 0.06, seed, colorA: '#b5793f', colorB: '#b5793f', center: [0, 0.45, 0], scale: [1.2, 0.22, 1.0] });
  seat.partIds.fill(0);
  parts.push(seat);
  const legCols = ['#3f6e4a', '#3f6e4a', '#3f6e4a'];
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.4;
    const leg = makeLumpySphere({ level: 3, radius: 0.22, lump: 0.08, seed: seed + i + 1, colorA: legCols[i], colorB: legCols[i], center: [Math.cos(a) * 0.17, 0.21, Math.sin(a) * 0.15], scale: [0.16, 1.0, 0.16] });
    leg.partIds.fill(1 + i);
    parts.push(leg);
  }
  const m = mergeMeshes(parts);
  computeNormals(m);
  m.name = 'stool';
  return m;
}
