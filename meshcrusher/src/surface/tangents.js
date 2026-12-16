// Per-vertex tangent frames for normal mapping.
//
//   computeTangents(mesh) -> Float32Array(4V), also stored as mesh.tangents (null when the mesh has no uvs)
//
// Convention (shared by the painter's normal map, the preview and the GLB export):
//   - uvs are the INTERNAL ones (mesh.uvs, 0..1, v UP: v = 1 is the top row of the image).
//   - tangent.xyz = dP/du, made orthogonal to the vertex normal and normalised.
//   - tangent.w   = handedness = sign(dot(cross(n, t), dP/dv)), so that
//         bitangent B = cross(n, t.xyz) * w   points along INCREASING internal v (towards the top of
//                                             the image).
//   - a tangent-space normal (x, y, z) from the normal map (RGB * 2 - 1, OpenGL / "+Y up") is
//         n_world = normalize(x * t + y * B + z * n)
//   This is exactly glTF's convention once TEXCOORD_0 is written as (u, 1 - v): glTF's normal-map +Y is
//   "up" in the image, i.e. towards decreasing glTF v = increasing internal v, and glTF defines
//   B = cross(N, T) * w. So exportGLB writes TANGENT unchanged and only flips the texture coordinate.
//
// Method: per triangle dP/du and dP/dv from the uv gradients (Lengyel), each weighted by the
// triangle's signed uv area (so slivers with collapsed uvs barely count), accumulated per vertex
// (vertices are already split along uv seams, so seams get their own frames), Gram-Schmidt against
// the normal. Degenerate cases fall back to any unit vector perpendicular to the normal, w = +1.

import { computeNormals } from '../core/mesh.js';

export function computeTangents(mesh) {
  if (!mesh || !mesh.positions || !mesh.indices) return null;
  const P = mesh.positions, I = mesh.indices, V = (P.length / 3) | 0;
  const UV = mesh.uvs;
  if (!UV || UV.length < V * 2) { delete mesh.tangents; return null; }
  const N = mesh.normals && mesh.normals.length >= V * 3 ? mesh.normals : computeNormals(mesh);
  const tan = new Float64Array(V * 3), bit = new Float64Array(V * 3);
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    if (a >= V || b >= V || c >= V) continue;
    const e1x = P[b * 3] - P[a * 3], e1y = P[b * 3 + 1] - P[a * 3 + 1], e1z = P[b * 3 + 2] - P[a * 3 + 2];
    const e2x = P[c * 3] - P[a * 3], e2y = P[c * 3 + 1] - P[a * 3 + 1], e2z = P[c * 3 + 2] - P[a * 3 + 2];
    const du1 = UV[b * 2] - UV[a * 2], dv1 = UV[b * 2 + 1] - UV[a * 2 + 1];
    const du2 = UV[c * 2] - UV[a * 2], dv2 = UV[c * 2 + 1] - UV[a * 2 + 1];
    const r = du1 * dv2 - du2 * dv1;
    if (!(Math.abs(r) > 1e-14) || !Number.isFinite(r)) continue;
    // (dP/du, dP/dv) * |r|  = uv-area weighted
    const s = r > 0 ? 1 : -1;
    const sx = (e1x * dv2 - e2x * dv1) * s, sy = (e1y * dv2 - e2y * dv1) * s, sz = (e1z * dv2 - e2z * dv1) * s;
    const bx = (e2x * du1 - e1x * du2) * s, by = (e2y * du1 - e1y * du2) * s, bz = (e2z * du1 - e1z * du2) * s;
    for (const v of [a, b, c]) {
      tan[v * 3] += sx; tan[v * 3 + 1] += sy; tan[v * 3 + 2] += sz;
      bit[v * 3] += bx; bit[v * 3 + 1] += by; bit[v * 3 + 2] += bz;
    }
  }
  const out = new Float32Array(V * 4);
  for (let v = 0; v < V; v++) {
    let nx = N[v * 3], ny = N[v * 3 + 1], nz = N[v * 3 + 2];
    const nl = Math.hypot(nx, ny, nz);
    if (nl > 1e-12) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = 1; nz = 0; }
    let tx = tan[v * 3], ty = tan[v * 3 + 1], tz = tan[v * 3 + 2];
    const d = tx * nx + ty * ny + tz * nz;
    tx -= nx * d; ty -= ny * d; tz -= nz * d;
    let tl = Math.hypot(tx, ty, tz);
    if (!(tl > 1e-12) || !Number.isFinite(tl)) {
      // any perpendicular: the axis least aligned with n
      const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = ax ? 0 : 1;
      tx = ay * nz; ty = -ax * nz; tz = ax * ny - ay * nx; // cross(axis, n)
      tl = Math.hypot(tx, ty, tz) || 1;
    }
    tx /= tl; ty /= tl; tz /= tl;
    // handedness: does cross(n, t) agree with dP/dv?
    const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
    const w = cx * bit[v * 3] + cy * bit[v * 3 + 1] + cz * bit[v * 3 + 2] < 0 ? -1 : 1;
    out[v * 4] = tx; out[v * 4 + 1] = ty; out[v * 4 + 2] = tz; out[v * 4 + 3] = w;
  }
  mesh.tangents = out;
  return out;
}
