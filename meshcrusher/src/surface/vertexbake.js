// Vertex-colour bake: what goes into the exported COLOR_0 (Thing.settings.vertexColors).
//
//   bakeVertexColors(meshes, image, { mode = 'ao', intoTexture = false, assign = true } = {})
//     -> Array<Float32Array(3V) | null> (same order), LINEAR RGB. With assign (default) also sets
//        mesh.vcolors (deleted when null) and mesh.vcolorsMode = mode.
//
// Modes (exact):
//   'none'  -> null (no COLOR_0)
//   'ao'    -> occlusion only, the multiplier a textured material wants:
//                vcolors = mesh.aoColor, else grey mesh.ao, else null (AO off).
//                null as well when intoTexture (AO already multiplied into the albedo).
//   'paint' -> the baked albedo per vertex, usable with NO texture:
//                vcolors = A(v) * O(v)
//              A(v) = linear albedo averaged over the vertex's footprint: on every triangle around the
//                     vertex, bilinear samples (sRGB -> linear) at barycentric points nearer to the
//                     vertex than to the other two corners — (1,0,0) w1, (2/3,1/3,0) (2/3,0,1/3)
//                     (1/2,1/4,1/4) w1, (1/2,1/2,0) (1/2,0,1/2) w0.5 — weighted by triangle area.
//                     The samples stay inside the vertex's own triangles, i.e. its own UV chart, so
//                     nothing bleeds across seams; then all welded duplicates of a position get the
//                     area-weighted average of their copies (identical colour on both sides of a seam).
//                     Without an image (or uvs): A = linear(mesh.colors), grey 0.5 when missing.
//              O(v) = mesh.aoColor (else grey mesh.ao, else 1); O = 1 when intoTexture (the texture
//                     already contains the occlusion, don't multiply twice).

import { srgbToLinear } from '../core/color.js';
import { weldByPosition } from './ao.js';

const TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) TO_LIN[i] = srgbToLinear(i / 255);

const PATTERN = [
  [1, 0, 0, 1], [2 / 3, 1 / 3, 0, 1], [2 / 3, 0, 1 / 3, 1], [0.5, 0.25, 0.25, 1], [0.5, 0.5, 0, 0.5], [0.5, 0, 0.5, 0.5],
];
const PW = PATTERN.reduce((a, p) => a + p[3], 0);

export const VERTEX_COLOR_MODES = Object.freeze(['ao', 'paint', 'none']);

/** Bilinear linear-RGB sample of an sRGB RGBA image at internal uv (v up). */
export function sampleImageLinear(image, u, v, out) {
  const W = image.width, H = image.height, d = image.data;
  const fx = u * W - 0.5, fy = (1 - v) * H - 0.5;
  let x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  let x1 = x0 + 1, y1 = y0 + 1;
  x0 = x0 < 0 ? 0 : x0 >= W ? W - 1 : x0; x1 = x1 < 0 ? 0 : x1 >= W ? W - 1 : x1;
  y0 = y0 < 0 ? 0 : y0 >= H ? H - 1 : y0; y1 = y1 < 0 ? 0 : y1 >= H ? H - 1 : y1;
  const i00 = (y0 * W + x0) * 4, i10 = (y0 * W + x1) * 4, i01 = (y1 * W + x0) * 4, i11 = (y1 * W + x1) * 4;
  const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
  for (let c = 0; c < 3; c++) out[c] = TO_LIN[d[i00 + c]] * w00 + TO_LIN[d[i10 + c]] * w10 + TO_LIN[d[i01 + c]] * w01 + TO_LIN[d[i11 + c]] * w11;
  return out;
}

function occlusionOf(m, V) {
  if (m.aoColor && m.aoColor.length >= V * 3) return { rgb: m.aoColor, grey: null };
  if (m.ao && m.ao.length >= V) return { rgb: null, grey: m.ao };
  return null;
}

/** Linear albedo per vertex (footprint average, weld-consistent). */
export function sampleVertexAlbedo(m, image) {
  const P = m.positions, I = m.indices, V = (P.length / 3) | 0;
  const out = new Float32Array(V * 3);
  const UV = m.uvs && m.uvs.length >= V * 2 ? m.uvs : null;
  const hasImg = !!(image && image.data && image.width > 0 && image.height > 0);
  if (!hasImg || !UV) {
    const C = m.colors && m.colors.length >= V * 3 ? m.colors : null;
    for (let i = 0; i < V * 3; i++) out[i] = C ? srgbToLinear(Math.min(1, Math.max(0, C[i]))) : srgbToLinear(0.5);
    return out;
  }
  const acc = new Float64Array(V * 3), wsum = new Float64Array(V);
  const s = [0, 0, 0];
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    if (a >= V || b >= V || c >= V) continue;
    const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
    const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
    const area = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) + 1e-12;
    const corners = [a, b, c];
    for (let k = 0; k < 3; k++) {
      const v0 = corners[k], v1 = corners[(k + 1) % 3], v2 = corners[(k + 2) % 3];
      let r = 0, g = 0, bl = 0;
      for (const [w0, w1, w2, pw] of PATTERN) {
        const u = w0 * UV[v0 * 2] + w1 * UV[v1 * 2] + w2 * UV[v2 * 2];
        const v = w0 * UV[v0 * 2 + 1] + w1 * UV[v1 * 2 + 1] + w2 * UV[v2 * 2 + 1];
        sampleImageLinear(image, u, v, s);
        r += s[0] * pw; g += s[1] * pw; bl += s[2] * pw;
      }
      const w = area / PW;
      acc[v0 * 3] += r * w; acc[v0 * 3 + 1] += g * w; acc[v0 * 3 + 2] += bl * w; wsum[v0] += area;
    }
  }
  // weld: every copy of a position gets the area-weighted average of all copies
  const { id, count } = weldByPosition(P);
  const wa = new Float64Array(count * 3), ww = new Float64Array(count);
  for (let v = 0; v < V; v++) {
    const w = id[v];
    wa[w * 3] += acc[v * 3]; wa[w * 3 + 1] += acc[v * 3 + 1]; wa[w * 3 + 2] += acc[v * 3 + 2]; ww[w] += wsum[v];
  }
  for (let v = 0; v < V; v++) {
    const w = id[v], d = ww[w];
    if (d > 0) for (let c = 0; c < 3; c++) out[v * 3 + c] = wa[w * 3 + c] / d;
    else { sampleImageLinear(image, UV[v * 2], UV[v * 2 + 1], s); out[v * 3] = s[0]; out[v * 3 + 1] = s[1]; out[v * 3 + 2] = s[2]; }
  }
  return out;
}

export function bakeVertexColors(meshes, image, { mode = 'ao', intoTexture = false, assign = true } = {}) {
  const list = Array.isArray(meshes) ? meshes : [meshes];
  const md = VERTEX_COLOR_MODES.includes(mode) ? mode : 'ao';
  const out = list.map((m) => {
    if (!m || !m.positions || !m.indices) return null;
    const V = (m.positions.length / 3) | 0;
    if (md === 'none') return null;
    const occ = occlusionOf(m, V);
    if (md === 'ao') {
      if (!occ || intoTexture) return null;
      const res = new Float32Array(V * 3);
      if (occ.rgb) res.set(occ.rgb.subarray(0, V * 3));
      else for (let i = 0; i < V; i++) res[i * 3] = res[i * 3 + 1] = res[i * 3 + 2] = occ.grey[i];
      return res;
    }
    const res = sampleVertexAlbedo(m, image);
    if (occ && !intoTexture) {
      for (let i = 0; i < V; i++) {
        for (let c = 0; c < 3; c++) res[i * 3 + c] *= occ.rgb ? occ.rgb[i * 3 + c] : occ.grey[i];
      }
    }
    return res;
  });
  if (assign) {
    list.forEach((m, i) => {
      if (!m || typeof m !== 'object') return;
      if (out[i]) { m.vcolors = out[i]; m.vcolorsMode = md; } else { delete m.vcolors; delete m.vcolorsMode; }
    });
  }
  return out;
}
