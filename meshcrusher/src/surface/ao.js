// Ambient occlusion: per-vertex AO for a Thing's output meshes, plus "shadow catcher" patches on
// dummy planes (soft contact shadows on floors / walls).
//
//   computeAO(meshes, { dummies = [], radius, samples, strength, color = '#000000', bounce = 0, rng, smooth = 2 } = {})
//     -> meshes (same objects) with mesh.ao = Float32Array(V), 1 = open, 0 = fully occluded, and
//        mesh.aoColor = Float32Array(3V), a LINEAR RGB multiplier (white = open).
//   buildShadowCatchers(meshes, dummies, { radius, samples, strength, color, bounce, cell, rng } = {})
//     -> Mesh[] (one per dummy with catchShadow:true that actually receives some shadow)
//
// Method (both): cosine-weighted hemisphere rays around the surface normal, closest hit within
// `radius` against one BVH over ALL meshes (so a drawer shadows the carcass) plus, for computeAO,
// every dummy with occlude !== false (finite two-sided rectangles).
//
// AO curve (exact):
//   per ray     w(d)       = 1 - (d / radius)^2                    a hit right at the surface counts 1,
//                            a hit at radius/2 counts 0.75, at `radius` 0, no hit 0
//   per vertex  occlusion  = mean of w over the `samples` rays    (cosine-weighted, so it is the
//                                                                   irradiance-weighted blocked fraction)
//   then        occlusion is smoothed over welded neighbours (`smooth` passes of 50% Laplacian)
//               ao         = clamp(1 - strength * occlusion, 0, 1)
//
// Coloured occlusion (exact). With o = 1 - ao (occlusion after strength) and lin() = sRGB -> linear:
//   gathered  G = sum(w_i * c_i) / sum(w_i) over the rays that hit something, w_i = the ray's
//                 occlusion weight (falloff, 1 for "inside" hits), c_i = linear colour at the hit:
//                 the hit triangle's interpolated mesh.colors (grey #808080 when a mesh has none),
//                 dummy.color for dummy planes. Numerator and denominator are smoothed like the
//                 occlusion (same welded Laplacian passes), so G is seam-consistent.
//   bounce tint B = tint(G): luminance L = 0.2126 r + 0.7152 g + 0.0722 b,
//                 Lt = clamp(L, 0.25, 0.6), B' = G * Lt / L (hue kept, dark neighbours lifted, bright
//                 ones capped so bounce TINTS the crease instead of muddying or erasing it),
//                 B = clamp01(Lt + 1.25 * (B' - Lt)) (gentle saturation boost). L ~ 0 -> grey 0.25.
//                 No hit at all (G undefined) -> B = lin(color).
//   target    T = lerp(lin(color), B, bounce)
//   aoColor     = ao + o * T          ( = lerp(white, T, o); color '#000000' + bounce 0 gives aoColor == ao
//                                      exactly, bit for bit)
//
// Sampling: a stratified spiral set of `samples` directions (stratified in cos^2 theta, golden-angle
// azimuth), Cranley-Patterson-rotated per vertex by a hash of its quantised position and the rng
// seed, so duplicated seam vertices, reordered vertices and rebuilds all get the same rays.
// Vertices are welded by exact position per mesh (unwrap duplicates them along UV seams); AO is
// evaluated once per welded vertex and copied to every duplicate, so seams can't show.
// Ray origins are pushed off the surface along the normal by ~30% of the local edge length
// (clamped 1.5 mm .. 15 mm) to avoid self-hits on janky tessellation. A ray whose first hit is the
// back side of a mesh triangle started inside a solid (buried vertex, floor point under a foot) and
// counts as fully blocked. Dummy planes are two-sided.

import { buildBVH } from './bvh.js';
import { composeMatrix, transformPoint } from '../core/transform.js';
import { hexToRgb, srgbToLinear, linearToSrgb } from '../core/color.js';

export const DEFAULT_AO = Object.freeze({ enabled: true, strength: 1, radius: 0.35, samples: 48, intoTexture: false, color: '#000000', bounce: 0 });
export const DEFAULT_DUMMY_COLOR = '#808080';

// Occlusion gain: open-air AO of a 90 degree crease is ~0.5 x falloff, which reads too faint on
// these soft, globby shapes; 1.5 makes creases and contact shadows clearly visible at strength 1.
const OCC_GAIN = 1.5;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function resolveOpts(o = {}) {
  return {
    radius: Math.max(1e-3, num(o.radius, DEFAULT_AO.radius)),
    samples: Math.max(1, Math.min(1024, Math.round(num(o.samples, DEFAULT_AO.samples)))),
    strength: Math.max(0, num(o.strength, DEFAULT_AO.strength)),
    seed: o.rng && typeof o.rng.next === 'function' ? (o.rng.next() * 4294967296) >>> 0 : 0x9e3779b9,
    color: linHex(typeof o.color === 'string' ? o.color : DEFAULT_AO.color),
    bounce: Math.min(1, Math.max(0, num(o.bounce, DEFAULT_AO.bounce))),
  };
}

const linHex = (hex) => hexToRgb(hex).map(srgbToLinear);

/** Bounce tint of a gathered linear colour (see the header for the exact formula). Writes out[0..2]. */
export function bounceTint(r, g, b, out = [0, 0, 0]) {
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (!(L > 1e-5)) { out[0] = out[1] = out[2] = 0.25; return out; }
  const Lt = L < 0.25 ? 0.25 : L > 0.6 ? 0.6 : L;
  const s = Lt / L;
  const c = (v) => { const x = Lt + 1.25 * (v * s - Lt); return x < 0 ? 0 : x > 1 ? 1 : x; };
  out[0] = c(r); out[1] = c(g); out[2] = c(b);
  return out;
}

/** Falloff weight of a hit at distance d (0..1). */
export function aoFalloff(d, radius) {
  if (!(d < radius)) return 0;
  const x = d <= 0 ? 0 : d / radius;
  return 1 - x * x;
}

function hash4(a, b, c, s) {
  let h = s ^ Math.imul(a, 374761393) ^ Math.imul(b, 668265263) ^ Math.imul(c, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  h = Math.imul(h, 2654435761);
  h ^= h >>> 15;
  return h >>> 0;
}

/** Two per-point random numbers in [0,1) from a quantised position (stable under reordering). */
function pointRandom(x, y, z, seed, out) {
  const qx = Math.round(x * 1e4) | 0, qy = Math.round(y * 1e4) | 0, qz = Math.round(z * 1e4) | 0;
  const h1 = hash4(qx, qy, qz, seed);
  const h2 = hash4(qz, qx, qy, seed ^ 0x5bd1e995);
  out[0] = h1 / 4294967296; out[1] = h2 / 4294967296;
}

/** Base stratified cosine-hemisphere set: u in [0,1) stratified, phi golden-angle. */
function baseSamples(n) {
  const u = new Float64Array(n), phi = new Float64Array(n);
  for (let i = 0; i < n; i++) { u[i] = (i + 0.5) / n; phi[i] = i * GOLDEN; }
  return { u, phi };
}

/**
 * Occlusion (0..1, before strength) at point p with unit normal n.
 * The rotated sample set is built in a tangent frame around n.
 */
function occlusionAt(bvh, px, py, pz, nx, ny, nz, offset, radius, base, r0, r1, triCol = null, gather = null) {
  // tangent frame (Frisvad / Duff et al. branchless ONB)
  const sgn = nz >= 0 ? 1 : -1;
  const a = -1 / (sgn + nz), b = nx * ny * a;
  const tx = 1 + sgn * nx * nx * a, ty = sgn * b, tz = -sgn * nx;
  const bx = b, by = sgn + ny * ny * a, bz = -ny;
  const ox = px + nx * offset, oy = py + ny * offset, oz = pz + nz * offset;
  const n = base.u.length;
  const tmin = offset * 0.05;
  // inside a solid (buried vertex, floor point under a foot)? One unlimited ray along the normal:
  // if the first thing it meets is the back of a mesh triangle, everything is blocked.
  if (bvh.intersect(ox, oy, oz, nx, ny, nz, tmin, 1e6) !== Infinity && bvh.backHit()) {
    if (gather) addHitColor(bvh, triCol, gather, 1);
    return 1;
  }
  let occ = 0;
  for (let i = 0; i < n; i++) {
    let u = base.u[i] + r0; if (u >= 1) u -= 1;
    const phi = base.phi[i] + r1 * 2 * Math.PI;
    const r = Math.sqrt(u), c = Math.sqrt(1 - u);
    const lx = r * Math.cos(phi), ly = r * Math.sin(phi);
    const dx = tx * lx + bx * ly + nx * c, dy = ty * lx + by * ly + ny * c, dz = tz * lx + bz * ly + nz * c;
    const t = bvh.intersect(ox, oy, oz, dx, dy, dz, tmin, radius);
    // hitting the inside of a closed mesh first means the ray started inside a solid: fully blocked
    if (t !== Infinity) {
      const w = bvh.backHit() ? 1 : aoFalloff(t + offset * c, radius);
      occ += w;
      if (gather && w > 0) addHitColor(bvh, triCol, gather, w);
    }
  }
  return Math.min(1, OCC_GAIN * occ / n);
}

/** gather[0..2] += w * colour at the last hit, gather[3] += w */
function addHitColor(bvh, triCol, gather, w) {
  const t = bvh.hitTriangle();
  if (t < 0) return;
  const u = bvh.hitU(), v = bvh.hitV(), a = 1 - u - v, o = t * 9;
  gather[0] += w * (a * triCol[o] + u * triCol[o + 3] + v * triCol[o + 6]);
  gather[1] += w * (a * triCol[o + 1] + u * triCol[o + 4] + v * triCol[o + 7]);
  gather[2] += w * (a * triCol[o + 2] + u * triCol[o + 5] + v * triCol[o + 8]);
  gather[3] += w;
}

/** Linear per-corner colours (9 floats per triangle) in the same order as meshTriangles(). */
function triangleColors(meshes, extraColors = []) {
  let T = 0;
  for (const m of meshes) if (m && m.positions && m.indices) T += (m.indices.length / 3) | 0;
  T += extraColors.length * 2;
  const out = new Float32Array(T * 9);
  const grey = srgbToLinear(0.5);
  let o = 0;
  for (const m of meshes) {
    if (!m || !m.positions || !m.indices) continue;
    const I = m.indices, V = m.positions.length / 3;
    const C = m.colors && m.colors.length >= V * 3 ? m.colors : null;
    for (let t = 0; t + 2 < I.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const v = I[t + k];
        for (let c = 0; c < 3; c++) out[o + c] = C && v < V ? srgbToLinear(Math.min(1, Math.max(0, C[v * 3 + c]))) : grey;
        o += 3;
      }
    }
  }
  for (const col of extraColors) for (let k = 0; k < 6; k++) { out[o] = col[0]; out[o + 1] = col[1]; out[o + 2] = col[2]; o += 3; }
  return out;
}

function meshTriangles(meshes, extra = []) {
  let T = 0;
  for (const m of meshes) if (m && m.positions && m.indices) T += (m.indices.length / 3) | 0;
  for (const q of extra) T += q.length / 9;
  const tris = new Float32Array(T * 9);
  let o = 0;
  for (const m of meshes) {
    if (!m || !m.positions || !m.indices) continue;
    const P = m.positions, I = m.indices, V = P.length / 3;
    for (let t = 0; t + 2 < I.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const v = I[t + k];
        if (v >= V) { tris[o] = tris[o + 1] = tris[o + 2] = 0; } else { tris[o] = P[v * 3]; tris[o + 1] = P[v * 3 + 1]; tris[o + 2] = P[v * 3 + 2]; }
        o += 3;
      }
    }
  }
  const meshTris = o / 9;
  for (const q of extra) { tris.set(q, o); o += q.length; }
  const twoSided = new Uint8Array(o / 9);
  twoSided.fill(1, meshTris); // dummy planes have no inside
  return { tris: tris.subarray(0, o), twoSided };
}

/** Dummy plane frame: matrix, centre, unit axes, half sizes. */
export function dummyFrame(d) {
  const M = composeMatrix({ position: d.position || [0, 0, 0], rotation: d.rotation || [-90, 0, 0], scale: [1, 1, 1] });
  const size = Array.isArray(d.size) ? d.size : [3, 3];
  const hx = Math.max(1e-4, num(Number(size[0]), 3)) / 2, hy = Math.max(1e-4, num(Number(size[1]), 3)) / 2;
  const unit = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
  return {
    M,
    origin: [M[12], M[13], M[14]],
    ax: unit([M[0], M[1], M[2]]),
    ay: unit([M[4], M[5], M[6]]),
    nz: unit([M[8], M[9], M[10]]),
    hx, hy,
  };
}

/** Two triangles (9 floats each) for a dummy rectangle. */
export function dummyTriangles(d) {
  const { M, hx, hy } = dummyFrame(d);
  const c = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]].map(([x, y]) => transformPoint(M, [x, y, 0]));
  return new Float32Array([...c[0], ...c[1], ...c[2], ...c[0], ...c[2], ...c[3]]);
}

/** Weld vertices by exact position. Returns { id: Uint32Array(V), count }. */
export function weldByPosition(P) {
  const V = (P.length / 3) | 0;
  const id = new Uint32Array(V);
  const map = new Map();
  let count = 0;
  for (let i = 0; i < V; i++) {
    const key = P[i * 3] + ',' + P[i * 3 + 1] + ',' + P[i * 3 + 2];
    let w = map.get(key);
    if (w === undefined) { w = count++; map.set(key, w); }
    id[i] = w;
  }
  return { id, count };
}

/**
 * Per-vertex ambient occlusion. Sets mesh.ao on every mesh (same objects are returned).
 */
export function computeAO(meshes, opts = {}) {
  const list = (Array.isArray(meshes) ? meshes : [meshes]).filter((m) => m && m.positions && m.indices);
  const { radius, samples, strength, seed, color, bounce } = resolveOpts(opts);
  const smoothPasses = Math.max(0, Math.min(8, Math.round(num(opts.smooth, 2))));
  const dummies = Array.isArray(opts.dummies) ? opts.dummies : [];
  const occluders = dummies.filter((d) => d && d.occlude !== false);
  const extra = occluders.map(dummyTriangles);

  if (strength === 0) {
    for (const m of list) {
      m.ao = new Float32Array(m.positions.length / 3).fill(1);
      m.aoColor = new Float32Array(m.positions.length).fill(1);
    }
    return meshes;
  }
  const mt = meshTriangles(list, extra);
  const bvh = buildBVH(mt.tris, mt.twoSided);
  const base = baseSamples(samples);
  const rnd = [0, 0];
  const doBounce = bounce > 0;
  const triCol = doBounce ? triangleColors(list, occluders.map((d) => linHex(typeof d.color === 'string' ? d.color : DEFAULT_DUMMY_COLOR))) : null;
  const gather = [0, 0, 0, 0], tint = [0, 0, 0];

  for (const m of list) {
    const P = m.positions, I = m.indices, V = (P.length / 3) | 0;
    const { id, count: W } = weldByPosition(P);
    // welded position, normal (sum of copies' normals, or area-weighted face normals), edge length
    const wp = new Float64Array(W * 3), wn = new Float64Array(W * 3), wcount = new Uint32Array(W);
    const hasN = m.normals && m.normals.length >= V * 3;
    for (let i = 0; i < V; i++) {
      const w = id[i];
      if (wcount[w]++ === 0) { wp[w * 3] = P[i * 3]; wp[w * 3 + 1] = P[i * 3 + 1]; wp[w * 3 + 2] = P[i * 3 + 2]; }
      if (hasN) { wn[w * 3] += m.normals[i * 3]; wn[w * 3 + 1] += m.normals[i * 3 + 1]; wn[w * 3 + 2] += m.normals[i * 3 + 2]; }
    }
    const fn = new Float64Array(W * 3); // face-normal fallback
    const edgeSum = new Float64Array(W), edgeCnt = new Uint32Array(W);
    // welded adjacency (CSR) for smoothing
    const deg = new Uint32Array(W + 1);
    const T = (I.length / 3) | 0;
    for (let t = 0; t < T; t++) {
      const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
      if (a >= V || b >= V || c >= V) continue;
      const wa = id[a], wb = id[b], wc = id[c];
      const ux = wp[wb * 3] - wp[wa * 3], uy = wp[wb * 3 + 1] - wp[wa * 3 + 1], uz = wp[wb * 3 + 2] - wp[wa * 3 + 2];
      const vx = wp[wc * 3] - wp[wa * 3], vy = wp[wc * 3 + 1] - wp[wa * 3 + 1], vz = wp[wc * 3 + 2] - wp[wa * 3 + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l1 = Math.hypot(ux, uy, uz), l2 = Math.hypot(vx, vy, vz);
      const l3 = Math.hypot(vx - ux, vy - uy, vz - uz);
      for (const [w, la, lb] of [[wa, l1, l2], [wb, l1, l3], [wc, l2, l3]]) {
        fn[w * 3] += nx; fn[w * 3 + 1] += ny; fn[w * 3 + 2] += nz;
        edgeSum[w] += la + lb; edgeCnt[w] += 2;
        deg[w] += 2;
      }
    }
    const off = new Uint32Array(W + 1);
    for (let w = 0; w < W; w++) off[w + 1] = off[w] + deg[w];
    const nbr = new Uint32Array(off[W]);
    const fill = off.slice(0, W);
    for (let t = 0; t < T; t++) {
      const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
      if (a >= V || b >= V || c >= V) continue;
      const wa = id[a], wb = id[b], wc = id[c];
      nbr[fill[wa]++] = wb; nbr[fill[wa]++] = wc;
      nbr[fill[wb]++] = wa; nbr[fill[wb]++] = wc;
      nbr[fill[wc]++] = wa; nbr[fill[wc]++] = wb;
    }

    const occ = new Float32Array(W);
    const gcol = doBounce ? new Float32Array(W * 4) : null; // sum(w c) rgb, sum(w)
    for (let w = 0; w < W; w++) {
      let nx = wn[w * 3], ny = wn[w * 3 + 1], nz = wn[w * 3 + 2];
      let l = Math.hypot(nx, ny, nz);
      if (!(l > 1e-9)) { nx = fn[w * 3]; ny = fn[w * 3 + 1]; nz = fn[w * 3 + 2]; l = Math.hypot(nx, ny, nz); }
      if (!(l > 1e-12)) { occ[w] = 0; continue; }
      nx /= l; ny /= l; nz /= l;
      const el = edgeCnt[w] ? edgeSum[w] / edgeCnt[w] : 0.02;
      const offset = Math.min(0.015, Math.max(0.0015, 0.3 * el));
      const px = wp[w * 3], py = wp[w * 3 + 1], pz = wp[w * 3 + 2];
      pointRandom(px, py, pz, seed, rnd);
      if (gcol) { gather[0] = gather[1] = gather[2] = gather[3] = 0; }
      occ[w] = occlusionAt(bvh, px, py, pz, nx, ny, nz, offset, radius, base, rnd[0], rnd[1], triCol, gcol ? gather : null);
      if (gcol) for (let k = 0; k < 4; k++) gcol[w * 4 + k] = gather[k];
    }
    // light Laplacian smoothing over welded neighbours
    const cur = smoothWelded(occ, 1, W, off, nbr, smoothPasses);
    const gs = gcol ? smoothWelded(gcol, 4, W, off, nbr, smoothPasses) : null;
    const ao = new Float32Array(V), aoColor = new Float32Array(V * 3);
    const wo = new Float64Array(W), wc = new Float64Array(W * 3);
    for (let w = 0; w < W; w++) {
      const v = 1 - strength * cur[w];
      const a = v < 0 ? 0 : v > 1 ? 1 : v;
      wo[w] = a;
      const o = 1 - a;
      let tr = color[0], tg = color[1], tb = color[2];
      if (gs && gs[w * 4 + 3] > 1e-6) {
        const ws = gs[w * 4 + 3];
        bounceTint(gs[w * 4] / ws, gs[w * 4 + 1] / ws, gs[w * 4 + 2] / ws, tint);
        tr += (tint[0] - tr) * bounce; tg += (tint[1] - tg) * bounce; tb += (tint[2] - tb) * bounce;
      }
      wc[w * 3] = a + o * tr; wc[w * 3 + 1] = a + o * tg; wc[w * 3 + 2] = a + o * tb;
    }
    for (let i = 0; i < V; i++) {
      const w = id[i];
      ao[i] = wo[w];
      aoColor[i * 3] = wc[w * 3]; aoColor[i * 3 + 1] = wc[w * 3 + 1]; aoColor[i * 3 + 2] = wc[w * 3 + 2];
    }
    m.ao = ao;
    m.aoColor = aoColor;
  }
  return meshes;
}

/** `passes` of 50% Laplacian smoothing of a `stride`-component per-welded-vertex field (CSR adjacency). */
function smoothWelded(src, stride, W, off, nbr, passes) {
  let cur = src, tmp = new Float32Array(src.length);
  for (let pass = 0; pass < passes; pass++) {
    for (let w = 0; w < W; w++) {
      const s = off[w], e = off[w + 1];
      for (let c = 0; c < stride; c++) {
        if (e === s) { tmp[w * stride + c] = cur[w * stride + c]; continue; }
        let sum = 0;
        for (let k = s; k < e; k++) sum += cur[nbr[k] * stride + c];
        tmp[w * stride + c] = 0.5 * cur[w * stride + c] + 0.5 * sum / (e - s);
      }
    }
    const sw = cur; cur = tmp; tmp = sw;
  }
  return cur;
}

/**
 * Shadow catcher patches on dummy planes with catchShadow:true.
 * Grid over the part of the plane within `radius` of the meshes' bounds, AO evaluated at grid
 * points with rays in the plane-normal hemisphere (the side the objects are on) against the meshes
 * only. Cells without visible shadow are trimmed; a one-cell border fading to 0 is kept around the
 * shadow so the patch has no hard edge. Lifted 1 mm along the normal.
 */
export function buildShadowCatchers(meshes, dummies, opts = {}) {
  const list = (Array.isArray(meshes) ? meshes : [meshes]).filter((m) => m && m.positions && m.indices && m.positions.length >= 9);
  const catchers = (Array.isArray(dummies) ? dummies : []).filter((d) => d && d.catchShadow === true);
  if (!list.length || !catchers.length) return [];
  const { radius, samples, strength, seed, color, bounce } = resolveOpts(opts);
  if (strength === 0) return [];
  const doBounce = bounce > 0;
  const triCol = doBounce ? triangleColors(list) : null;
  const gather = [0, 0, 0, 0], tint = [0, 0, 0];
  const MAX_TRIS = 20000;
  const lift = num(opts.lift, 0.001);
  const threshold = 0.01; // alpha below this counts as "no visible shadow"

  const mt = meshTriangles(list);
  const bvh = buildBVH(mt.tris, mt.twoSided);
  const base = baseSamples(samples);
  const rnd = [0, 0];
  // world bounds of everything
  const bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
  for (const m of list) {
    const P = m.positions;
    for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) {
      const v = P[i + k];
      if (v < bmin[k]) bmin[k] = v; if (v > bmax[k]) bmax[k] = v;
    }
  }
  const out = [];

  catchers.forEach((d, di) => {
    const { origin, ax, ay, nz, hx, hy } = dummyFrame(d);
    // which side are the objects on? (sum of signed distances of the bounds corners)
    let side = 0;
    for (let c = 0; c < 8; c++) {
      const p = [c & 1 ? bmax[0] : bmin[0], c & 2 ? bmax[1] : bmin[1], c & 4 ? bmax[2] : bmin[2]];
      side += (p[0] - origin[0]) * nz[0] + (p[1] - origin[1]) * nz[1] + (p[2] - origin[2]) * nz[2];
    }
    const sgn = side < 0 ? -1 : 1;
    const N = [nz[0] * sgn, nz[1] * sgn, nz[2] * sgn];
    // footprint of the bounds (+ radius) in plane coordinates, clipped to the rectangle
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity, near = Infinity;
    for (let c = 0; c < 8; c++) {
      const p = [c & 1 ? bmax[0] : bmin[0], c & 2 ? bmax[1] : bmin[1], c & 4 ? bmax[2] : bmin[2]];
      const rx = p[0] - origin[0], ry = p[1] - origin[1], rz = p[2] - origin[2];
      const u = rx * ax[0] + ry * ax[1] + rz * ax[2], v = rx * ay[0] + ry * ay[1] + rz * ay[2];
      const h = (rx * N[0] + ry * N[1] + rz * N[2]);
      if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
      if (h < near) near = h;
    }
    if (near > radius) return; // nothing close enough to the plane
    u0 = Math.max(-hx, u0 - radius); u1 = Math.min(hx, u1 + radius);
    v0 = Math.max(-hy, v0 - radius); v1 = Math.min(hy, v1 + radius);
    if (!(u1 > u0 && v1 > v0)) return;
    let cell = Math.max(1e-3, num(opts.cell, radius / 8));
    const areaUV = (u1 - u0) * (v1 - v0);
    if (2 * areaUV / (cell * cell) > MAX_TRIS) cell = Math.sqrt(2 * areaUV / MAX_TRIS) * 1.01;
    const nu = Math.max(1, Math.ceil((u1 - u0) / cell)), nv = Math.max(1, Math.ceil((v1 - v0) / cell));
    const du = (u1 - u0) / nu, dv = (v1 - v0) / nv;
    const GX = nu + 1, GY = nv + 1;
    const gp = new Float64Array(GX * GY * 3);
    const occ = new Float32Array(GX * GY);
    const gcol = doBounce ? new Float32Array(GX * GY * 4) : null;
    const offset = Math.min(0.01, Math.max(0.002, 0.1 * cell));
    for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
      const u = u0 + i * du, v = v0 + j * dv;
      const g = j * GX + i;
      const x = origin[0] + ax[0] * u + ay[0] * v, y = origin[1] + ax[1] * u + ay[1] * v, z = origin[2] + ax[2] * u + ay[2] * v;
      gp[g * 3] = x; gp[g * 3 + 1] = y; gp[g * 3 + 2] = z;
      pointRandom(x, y, z, seed ^ (0x27d4eb2d + di), rnd);
      if (gcol) { gather[0] = gather[1] = gather[2] = gather[3] = 0; }
      occ[g] = occlusionAt(bvh, x, y, z, N[0], N[1], N[2], offset, radius, base, rnd[0], rnd[1], triCol, gcol ? gather : null);
      if (gcol) for (let k = 0; k < 4; k++) gcol[g * 4 + k] = gather[k];
    }
    // 3x3 blur (removes sampling noise on the flat patch)
    const blur = new Float32Array(GX * GY);
    const gblur = gcol ? new Float32Array(GX * GY * 4) : null;
    for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
      let s = 0, wsum = 0;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
        const ii = i + a, jj = j + b;
        if (ii < 0 || jj < 0 || ii >= GX || jj >= GY) continue;
        const w = (a ? 1 : 2) * (b ? 1 : 2);
        s += occ[jj * GX + ii] * w; wsum += w;
        if (gblur) for (let k = 0; k < 4; k++) gblur[(j * GX + i) * 4 + k] += gcol[(jj * GX + ii) * 4 + k] * w;
      }
      blur[j * GX + i] = s / wsum;
    }
    const alpha = new Float32Array(GX * GY);
    for (let g = 0; g < alpha.length; g++) alpha[g] = Math.min(1, Math.max(0, strength * blur[g]));
    // keep cells with a shadowed corner, dilate by one cell
    const shaded = new Uint8Array(nu * nv);
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      const g = j * GX + i;
      if (alpha[g] > threshold || alpha[g + 1] > threshold || alpha[g + GX] > threshold || alpha[g + GX + 1] > threshold) shaded[j * nu + i] = 1;
    }
    const keep = new Uint8Array(nu * nv);
    let kept = 0;
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      let k = 0;
      for (let b = -1; b <= 1 && !k; b++) for (let a = -1; a <= 1 && !k; a++) {
        const ii = i + a, jj = j + b;
        if (ii >= 0 && jj >= 0 && ii < nu && jj < nv && shaded[jj * nu + ii]) k = 1;
      }
      keep[j * nu + i] = k; kept += k;
    }
    if (!kept) return;
    // boundary vertices of the kept region fade to exactly 0
    const isKept = (i, j) => i >= 0 && j >= 0 && i < nu && j < nv && keep[j * nu + i] === 1;
    const vmap = new Int32Array(GX * GY).fill(-1);
    const pos = [], aoArr = [], colArr = [];
    for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
      const k00 = isKept(i - 1, j - 1), k10 = isKept(i, j - 1), k01 = isKept(i - 1, j), k11 = isKept(i, j);
      if (!(k00 || k10 || k01 || k11)) continue;
      const g = j * GX + i;
      const boundary = !(k00 && k10 && k01 && k11);
      vmap[g] = pos.length / 3;
      pos.push(gp[g * 3] + N[0] * lift, gp[g * 3 + 1] + N[1] * lift, gp[g * 3 + 2] + N[2] * lift);
      aoArr.push(boundary ? 1 : 1 - alpha[g]);
      // shadow colour: lerp(lin(color), bounce tint of what is above, bounce), stored sRGB like mesh.colors
      let tr = color[0], tg = color[1], tb = color[2];
      if (gblur && gblur[g * 4 + 3] > 1e-6) {
        const ws = gblur[g * 4 + 3];
        bounceTint(gblur[g * 4] / ws, gblur[g * 4 + 1] / ws, gblur[g * 4 + 2] / ws, tint);
        tr += (tint[0] - tr) * bounce; tg += (tint[1] - tg) * bounce; tb += (tint[2] - tb) * bounce;
      }
      colArr.push(linearToSrgb(tr), linearToSrgb(tg), linearToSrgb(tb));
    }
    const idx = [];
    // winding CCW seen from N: (ax, ay) frame is right-handed with nz; flip if N = -nz
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      if (!keep[j * nu + i]) continue;
      const a = vmap[j * GX + i], b = vmap[j * GX + i + 1], c = vmap[(j + 1) * GX + i + 1], e = vmap[(j + 1) * GX + i];
      if (sgn > 0) idx.push(a, b, c, a, c, e); else idx.push(a, c, b, a, e, c);
    }
    const V = pos.length / 3;
    const normals = new Float32Array(V * 3);
    for (let i = 0; i < V; i++) { normals[i * 3] = N[0]; normals[i * 3 + 1] = N[1]; normals[i * 3 + 2] = N[2]; }
    const name = 'shadow_' + (typeof d.name === 'string' && d.name ? d.name : d.id || 'dummy' + di);
    out.push({
      name,
      positions: new Float32Array(pos),
      indices: new Uint32Array(idx),
      normals,
      ao: new Float32Array(aoArr),
      colors: new Float32Array(colArr), // sRGB shadow colour (black by default)
      dummyId: d.id,
      catcher: true,
    });
  });
  return out;
}
