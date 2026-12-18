// Brush strokes on a triangle mesh: surface graph, geodesic stroke tracer and the ribbon/bristle
// profile shared by the procedural strokes and the hand-painted touch-ups (paint.js).
//
//   buildSurfaceGraph(G)                      welded face adjacency of the (unwrapped) meshes
//   traceSurfacePath(SG, G, t, p, d, length, step, steer, out)
//       walks `length` metres over the surface from point p (on triangle t) in tangent direction d.
//       The walk is exact on the triangle mesh: straight inside a face, and at an edge the
//       direction is unfolded into the next face (rotation about the shared edge), so an unsteered
//       walk is a discrete geodesic. Every `step` metres a sample is recorded and `steer` may turn
//       the direction (guide field, meander, bend). Returns the end triangle (or -1).
//   ribbon(...)                               alpha + value modulation (+ relief) of a brush stroke at a point,
//                                             for each brush tip shape in BRUSH_SHAPES
//
// Pure JS, no allocation in the hot paths beyond the output arrays.

import { hashCell } from './spatial.js';

// ---------------------------------------------------------------- 1D value noise (bristles)

export function h1(i, seed) {
  let h = Math.imul(i ^ seed, 0x27d4eb2d);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}
export function n1(x, seed) {
  const i = Math.floor(x), f = x - i, s = f * f * (3 - 2 * f);
  return h1(i, seed) * (1 - s) + h1(i + 1, seed) * s;
}
export const smoothstep = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

// ---------------------------------------------------------------- surface graph

/**
 * G: { V, T, pos, nrm, idx, triMesh } (see paint.js gather). Vertices are welded by position
 * *within each mesh* (unwrap duplicates them along chart seams), so walks cross UV seams but never
 * jump from one output mesh to another.
 * -> { adj: Int32Array(T*3) neighbour across edge k (v_k -> v_k+1) or -1, fn: Float32Array(T*3) unit
 *      face normals, ok: Uint8Array(T) non-degenerate }
 */
export function buildSurfaceGraph(G) {
  const { V, T, pos, idx, triMesh } = G;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < V * 3; i++) { const v = pos[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const q = Math.max(1e-9, (mx - mn) * 1e-6);
  // vertex -> mesh
  const vMesh = new Int32Array(V);
  for (let t = 0; t < T; t++) { const m = triMesh[t]; vMesh[idx[t * 3]] = m; vMesh[idx[t * 3 + 1]] = m; vMesh[idx[t * 3 + 2]] = m; }
  const weld = new Int32Array(V);
  const map = new Map();
  let W = 0;
  for (let i = 0; i < V; i++) {
    const key = vMesh[i] + ':' + Math.round(pos[i * 3] / q) + ',' + Math.round(pos[i * 3 + 1] / q) + ',' + Math.round(pos[i * 3 + 2] / q);
    let w = map.get(key);
    if (w === undefined) { w = W++; map.set(key, w); }
    weld[i] = w;
  }
  const adj = new Int32Array(T * 3).fill(-1);
  const edges = new Map();
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const a = weld[idx[t * 3 + k]], b = weld[idx[t * 3 + (k + 1) % 3]];
      if (a === b) continue;
      const key = a < b ? a * W + b : b * W + a;
      const e = edges.get(key);
      if (e === undefined) edges.set(key, t * 3 + k);
      else if (e >= 0) {
        const t2 = (e / 3) | 0;
        if (t2 !== t) { adj[e] = t; adj[t * 3 + k] = t2; }
        edges.set(key, -1); // paired (non-manifold extras stay unlinked)
      }
    }
  }
  const fn = new Float32Array(T * 3), ok = new Uint8Array(T);
  for (let t = 0; t < T; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const ux = pos[b * 3] - pos[a * 3], uy = pos[b * 3 + 1] - pos[a * 3 + 1], uz = pos[b * 3 + 2] - pos[a * 3 + 2];
    const vx = pos[c * 3] - pos[a * 3], vy = pos[c * 3 + 1] - pos[a * 3 + 1], vz = pos[c * 3 + 2] - pos[a * 3 + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    const e2 = Math.max(ux * ux + uy * uy + uz * uz, vx * vx + vy * vy + vz * vz);
    if (l > 1e-14 && l > e2 * 1e-5 && Number.isFinite(l)) { fn[t * 3] = nx / l; fn[t * 3 + 1] = ny / l; fn[t * 3 + 2] = nz / l; ok[t] = 1; }
  }
  return { adj, fn, ok, weld };
}

/** barycentrics (u for vertex b, v for vertex c) of point p on triangle t */
export function baryOf(G, t, px, py, pz, out) {
  const P = G.pos, I = G.idx;
  const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
  const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
  const e1x = P[b * 3] - ax, e1y = P[b * 3 + 1] - ay, e1z = P[b * 3 + 2] - az;
  const e2x = P[c * 3] - ax, e2y = P[c * 3 + 1] - ay, e2z = P[c * 3 + 2] - az;
  const wx = px - ax, wy = py - ay, wz = pz - az;
  const d11 = e1x * e1x + e1y * e1y + e1z * e1z, d12 = e1x * e2x + e1y * e2y + e1z * e2z, d22 = e2x * e2x + e2y * e2y + e2z * e2z;
  const dw1 = wx * e1x + wy * e1y + wz * e1z, dw2 = wx * e2x + wy * e2y + wz * e2z;
  const den = d11 * d22 - d12 * d12;
  let u = 0, v = 0;
  if (Math.abs(den) > 1e-30) { u = (d22 * dw1 - d12 * dw2) / den; v = (d11 * dw2 - d12 * dw1) / den; }
  out[0] = u; out[1] = v;
  return out;
}

const _b = [0, 0];

/**
 * Walk over the surface. p: [x,y,z] on triangle t (mutated), d: [x,y,z] unit tangent (mutated).
 * steer(p, n, d, t, s, fn) (n = smooth normal, fn = face normals) may rotate d in the face plane (d stays
 * unit and in-plane; the tracer re-projects anyway). Samples go to out = { pts: [], nrm: [], s: [], tri?: [] }
 * (flat number arrays), including the starting point. Stops early when the walk leaves the mesh
 * (open boundary / degenerate face) or folds over a crease sharper than ~100 degrees.
 * -> end triangle, or -1 if the walk could not even start.
 */
export function traceSurfacePath(SG, G, t, p, d, length, step, steer, out) {
  const { adj, fn, ok } = SG;
  const P = G.pos, I = G.idx, NR = G.nrm;
  if (t < 0 || !ok[t]) return -1;
  step = Math.max(step, length * 1e-3, 1e-7);
  const n = [0, 0, 0];
  const record = (tt, s) => {
    baryOf(G, tt, p[0], p[1], p[2], _b);
    const u = _b[0], v = _b[1], w = 1 - u - v;
    const a = I[tt * 3], b = I[tt * 3 + 1], c = I[tt * 3 + 2];
    let nx = NR[a * 3] * w + NR[b * 3] * u + NR[c * 3] * v;
    let ny = NR[a * 3 + 1] * w + NR[b * 3 + 1] * u + NR[c * 3 + 1] * v;
    let nz = NR[a * 3 + 2] * w + NR[b * 3 + 2] * u + NR[c * 3 + 2] * v;
    let l = Math.hypot(nx, ny, nz);
    // smooth normal flipped against the face (bad input normals): use the face normal
    if (!(l > 1e-9) || nx * fn[tt * 3] + ny * fn[tt * 3 + 1] + nz * fn[tt * 3 + 2] < 0.2 * l) { nx = fn[tt * 3]; ny = fn[tt * 3 + 1]; nz = fn[tt * 3 + 2]; l = 1; }
    n[0] = nx / l; n[1] = ny / l; n[2] = nz / l;
    out.pts.push(p[0], p[1], p[2]); out.nrm.push(n[0], n[1], n[2]); out.s.push(s);
    if (out.tri) out.tri.push(tt);
  };
  const toPlane = (tt) => {
    const fx = fn[tt * 3], fy = fn[tt * 3 + 1], fz = fn[tt * 3 + 2];
    const dd = d[0] * fx + d[1] * fy + d[2] * fz;
    d[0] -= fx * dd; d[1] -= fy * dd; d[2] -= fz * dd;
    const l = Math.hypot(d[0], d[1], d[2]);
    if (!(l > 1e-9)) return false;
    d[0] /= l; d[1] /= l; d[2] /= l;
    return true;
  };
  if (!toPlane(t)) return -1;
  let s = 0, nextSample = step;
  record(t, 0);
  const maxIter = Math.ceil(length / step) * 4 + 4000;
  let stuck = 0;
  for (let it = 0; it < maxIter; it++) {
    const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
    const fx = fn[t * 3], fy = fn[t * 3 + 1], fz = fn[t * 3 + 2];
    // exit edge: inward edge normals m_k = f x (V_k+1 - V_k)  (CCW wrt the face normal -> inward)
    let best = Infinity, bk = -1;
    for (let k = 0; k < 3; k++) {
      const i0 = k === 0 ? a : k === 1 ? b : c, i1 = k === 0 ? b : k === 1 ? c : a;
      const ex = P[i1 * 3] - P[i0 * 3], ey = P[i1 * 3 + 1] - P[i0 * 3 + 1], ez = P[i1 * 3 + 2] - P[i0 * 3 + 2];
      const mx = fy * ez - fz * ey, my = fz * ex - fx * ez, mz = fx * ey - fy * ex;
      const den = d[0] * mx + d[1] * my + d[2] * mz;
      if (den >= -1e-14) continue;
      let sk = ((P[i0 * 3] - p[0]) * mx + (P[i0 * 3 + 1] - p[1]) * my + (P[i0 * 3 + 2] - p[2]) * mz) / den;
      if (sk < 0) sk = 0;
      if (sk < best) { best = sk; bk = k; }
    }
    if (bk < 0) break;
    const toSample = nextSample - s, toEnd = length - s;
    const mv = Math.min(best, toSample, toEnd);
    p[0] += d[0] * mv; p[1] += d[1] * mv; p[2] += d[2] * mv;
    s += mv;
    if (mv < 1e-12) { if (++stuck > 12) break; } else stuck = 0;
    if (toEnd <= best && toEnd <= toSample) { record(t, s); return t; }
    if (toSample <= best) {
      record(t, s);
      nextSample += step;
      if (steer) { steer(p, n, d, t, s, fn); if (!toPlane(t)) break; }
      continue;
    }
    // cross edge bk into the neighbour, unfolding the direction about the shared edge
    const nt = adj[t * 3 + bk];
    if (nt < 0 || !ok[nt]) break;
    const gx = fn[nt * 3], gy = fn[nt * 3 + 1], gz = fn[nt * 3 + 2];
    if (fx * gx + fy * gy + fz * gz < -0.2) break; // folds back over a knife edge
    const i0 = bk === 0 ? a : bk === 1 ? b : c, i1 = bk === 0 ? b : bk === 1 ? c : a;
    let ex = P[i1 * 3] - P[i0 * 3], ey = P[i1 * 3 + 1] - P[i0 * 3 + 1], ez = P[i1 * 3 + 2] - P[i0 * 3 + 2];
    const el = Math.hypot(ex, ey, ez) || 1; ex /= el; ey /= el; ez /= el;
    // inward normal of the old face for this edge, and of the new face (orient by its opposite vertex)
    let mx = fy * ez - fz * ey, my = fz * ex - fx * ez, mz = fx * ey - fy * ex;
    let qx = gy * ez - gz * ey, qy = gz * ex - gx * ez, qz = gx * ey - gy * ex;
    {
      const o0 = I[nt * 3], o1 = I[nt * 3 + 1], o2 = I[nt * 3 + 2];
      // vertex of nt farthest from the edge line
      let ox = 0, oy = 0, oz = 0, bd = -1;
      for (const o of [o0, o1, o2]) {
        const wx = P[o * 3] - P[i0 * 3], wy = P[o * 3 + 1] - P[i0 * 3 + 1], wz = P[o * 3 + 2] - P[i0 * 3 + 2];
        const al = wx * ex + wy * ey + wz * ez;
        const rx = wx - ex * al, ry = wy - ey * al, rz = wz - ez * al;
        const r2 = rx * rx + ry * ry + rz * rz;
        if (r2 > bd) { bd = r2; ox = rx; oy = ry; oz = rz; }
      }
      if (qx * ox + qy * oy + qz * oz < 0) { qx = -qx; qy = -qy; qz = -qz; }
    }
    const ae = d[0] * ex + d[1] * ey + d[2] * ez, bm = d[0] * mx + d[1] * my + d[2] * mz; // bm < 0 (leaving)
    d[0] = ae * ex - bm * qx; d[1] = ae * ey - bm * qy; d[2] = ae * ez - bm * qz;
    t = nt;
    if (!toPlane(t)) break;
  }
  // stopped early: record where we got to (if it moved since the last sample)
  const np = out.s.length;
  if (np && s > out.s[np - 1] + 1e-9) record(t, s);
  return t;
}

// ---------------------------------------------------------------- stroke segments -> grid

/**
 * Segment layout (SEGF floats each): p0 xyz, p1 xyz, n xyz (unit, average of the two samples),
 * s0, s1 (arc length at p0 / p1), stroke index, flags (1 = first segment, 2 = last)
 */
export const SEGF = 13;

/** hash-grid query helper shared by bake + touch-ups */
export function bucketOf(grid, x, y, z) {
  const inv = 1 / grid.cell;
  return hashCell(Math.floor(x * inv), Math.floor(y * inv), Math.floor(z * inv)) & grid.mask;
}

// ---------------------------------------------------------------- ribbon / bristle profile

/** value modulation of the last ribbon() call (kept out of the return value to avoid allocations).
 *  With wantH: RIB.h = paint relief contribution (thickness in units of the half width, already including
 *  its own coverage); RIB.tpm (set by the caller) = texels per metre, used to fade out relief detail that
 *  would be finer than ~1.5 texels (it would only alias in the normal map). */
export const RIB = { vm: 1, h: 0, tpm: 1e9 };

/** brush tip shapes (paint option `brush`; index = the `shape` argument of ribbon()) */
export const BRUSH_SHAPES = Object.freeze(['flat', 'round', 'fan', 'bristle', 'blob']);
/** brushRoundness at which a flat brush has exactly the original caps (the default) */
export const ROUND0 = 0.35;
/** largest |brushAngle| (degrees): beyond it the swept width of a turned flat tip goes to nothing */
export const MAX_BRUSH_ANGLE = 75;

/**
 * Brush-stroke coverage at a point described in stroke coordinates.
 *   across  signed lateral distance from the stroke spine (m)
 *   s       arc length along the stroke (m; < 0 before the start, > len after the end)
 *   len     stroke length (0 = round dab: then `across` is the radial distance)
 *   hw      nominal half width (m)
 *   brush   per-stroke parameters: seed, taper 0..1, dry 0..1, contrast
 *   shape   index into BRUSH_SHAPES (0 flat = the original footprint)
 *   round   brushRoundness 0..1: 0 = square-cut ends, ROUND0 = the original blunt flat-brush caps,
 *           1 = semicircular caps (a 'round' brush is biased towards 1)
 *   angle   brushAngle in radians: the tip is turned by this angle from square-on to the stroke, so its
 *           swept width shrinks by cos(angle) and both ends are cut on the slant (shear s by across * tan)
 * -> alpha 0..1 (before the stroke's own opacity); RIB.vm = value multiplier (bristle streaks,
 *    darker thick edges). Alpha, RIB.vm and RIB.h come from the same per-shape masks (gaps between
 *    fan tracks / broken bristle coverage are gaps in all three), so the normal map matches the colour.
 */
export function ribbon(across, s, len, hw, seed, taper, dry, contrast, wantH = false, shape = 0, round = ROUND0, angle = 0) {
  if (wantH) RIB.h = 0;
  if (len <= 0) return dab(across, s, hw, seed, contrast, wantH, shape);
  if (angle !== 0) {
    s -= across * Math.tan(angle);
    hw *= Math.cos(angle);
  }
  if (shape === 1) round += (1 - round) * 0.7;   // a round brush has round ends
  const tt = s / len;
  const tc = tt < 0 ? 0 : tt > 1 ? 1 : tt;
  // width profile: pressed-in, slightly swollen start; taper towards the lift-off; wobbly edges
  let w = hw * (1 + 0.12 * (1 - smoothstep(0, 0.16, tc))) * (1 - taper * 0.82 * smoothstep(0.4, 1.0, tc));
  w *= 1 + 0.1 * (n1(s / hw * 0.45, seed ^ 0x1234) - 0.5);
  if (shape === 2) w *= 1 + 0.35 * smoothstep(0, 1, tc);                              // fan: bristles splay out
  else if (shape === 4) w *= 1 + 0.35 * (n1(s / hw * 0.6 + 11.1, seed ^ 0xb10b) - 0.5);  // blob: bulging body
  const bx = across / w;
  let ab = bx < 0 ? -bx : bx;
  // lumpy (blob) / ragged (bristle) outline, different on each side of the stroke
  if (shape === 4) ab *= 1 + 0.44 * (n1(s / hw * 1.3 + (bx < 0 ? 37.7 : 0), seed ^ 0x2b1d) - 0.5);
  else if (shape === 3) ab *= 1 + 0.24 * (n1(s / hw * 5 + (bx < 0 ? 19.3 : 0), seed ^ 0x3c5a) - 0.5);
  if (ab >= 1) return 0;
  // bristle streaks: a function of the position across the brush only -> continuous along the stroke
  const streak = n1(bx * 5.5 + tc * 0.4, seed) * 0.6 + n1(bx * 14 + 3.1, seed ^ 0x5bd1) * 0.4;
  // caps: rounded start where the brush lands; ragged bristle ends at the tail
  let cap = 0;
  if (s < 0) cap = (-s + (streak - 0.5) * hw * 0.3) / (hw * 0.45); // blunt, slightly ragged landing
  const tail = len - len * 0.12 * streak - hw * 0.2;
  if (s > tail) cap = (s - tail) / (hw * 0.5 + len * 0.06);
  let e = cap > 0 ? Math.sqrt(ab * ab * (s < 0 ? (ab > 0.6 ? 1 : 0.4) : 0.3) + cap * cap) : ab;
  if (round !== ROUND0) {
    if (round > ROUND0) {
      // towards semicircular caps of radius w at both ends
      const cr = s < 0 ? -s / w : s > len ? (s - len) / w : 0;
      e += (Math.sqrt(ab * ab + cr * cr) - e) * ((round - ROUND0) / (1 - ROUND0));
    } else {
      // towards square-cut ends
      const q = hw * 0.06;
      const cs = s < 0 ? -s / q : s > len - q ? (s - len + q) / q : 0;
      e += (Math.max(ab, cs) - e) * ((ROUND0 - round) / ROUND0);
    }
  }
  if (e >= 1) return 0;
  // per-shape masks (shared by alpha, value and relief)
  let mask = 1, g = 0, fanN = 0;
  if (shape === 2) {
    // fan: separate bristle tracks with gaps; as many as fit at >= ~3.5 texels per track
    fanN = Math.max(2, Math.min(6, Math.floor((2 * hw * Math.min(RIB.tpm, 1e6)) / 3.5)));
    const u = (bx * 0.5 + 0.5) * fanN;
    const k = Math.floor(u);
    g = Math.abs(u - k - 0.5) * 2;                                  // 0 at a track's centre, 1 in the gap
    const tw = 0.5 + 0.3 * h1(k + 7, seed ^ 0x0fa7);                 // each track its own width
    mask = smoothstep(tw, tw - 0.22, g);
  } else if (shape === 3) {
    // dry bristle: coverage breaks up all along the stroke, not just at the tail
    const bp = n1(bx * 9 + 1.7, seed ^ 0x99) * 0.6 + n1(s / (hw * 0.7) + bx * 4.1, seed ^ 0x4d) * 0.4;
    mask = smoothstep(0.34, 0.52, bp);
  }
  const dryE = shape === 4 ? dry * 0.35 : shape === 3 ? Math.min(1, dry * 1.25 + 0.15) : dry;
  let alpha = shape === 1 ? smoothstep(1, 0.5, e) : shape === 4 ? smoothstep(1, 0.88, e) : smoothstep(1, 0.78, e);
  // paint is thinner between the bristle grooves
  alpha *= 1 - (shape === 0 || shape === 3 ? 0.3 : shape === 2 ? 0.2 : 0.12) * contrast * smoothstep(0.45, 0.15, streak);
  if (shape !== 0) alpha *= mask;
  // paint load runs out along the stroke: bristles skip, the layer beneath shows through
  if (dryE > 0) {
    const empty = dryE * smoothstep(0.15, 1.0, tc) * 1.05;
    if (empty > 0.01) {
      const bp = streak * 0.72 + 0.28 * n1(s / (hw * 1.6) + bx * 3.3, seed ^ 0x77);
      alpha *= smoothstep(empty - 0.12, empty + 0.06, bp);
    }
  }
  if (wantH) {
    // relief: body thickness + raised edge ridges (paint pushed aside by the brush), bristle grooves running
    // along the stroke, load fading towards the tail; coverage edge softened to >= ~1.8 texels
    const tpw = w * RIB.tpm;
    const soft = Math.min(0.6, 1.8 / Math.max(1e-9, tpw));
    let cov = smoothstep(1, Math.min(shape === 1 ? 0.5 : 0.78, 1 - soft), e);
    // bristle pattern with the detail finer than ~1.5 texels replaced by its mean (it would only alias)
    const f1 = smoothstep(1.2, 3, tpw / 5.5), f2 = smoothstep(1.2, 3, tpw / 14);
    const g1 = f1 * (n1(bx * 5.5 + tc * 0.4, seed) - 0.5), g2 = f2 > 0 ? f2 * (n1(bx * 14 + 3.1, seed ^ 0x5bd1) - 0.5) : 0;
    if (dryE > 0) {
      const empty = dryE * smoothstep(0.15, 1.0, tc) * 1.05;
      if (empty > 0.01) {
        const fd = smoothstep(1.2, 3, hw * 1.6 * RIB.tpm);
        const bp = (0.5 + g1 * 0.6 + g2 * 0.4) * 0.72 + 0.28 * (0.5 + fd * (n1(s / (hw * 1.6) + bx * 3.3, seed ^ 0x77) - 0.5));
        cov *= smoothstep(empty - 0.16, empty + 0.1, bp);
      }
    }
    const groove = 0.6 * g1 + 0.4 * g2;
    const load = (1 - 0.5 * dryE * smoothstep(0.1, 1, tc)) * (1 + 0.3 * (1 - smoothstep(0, 0.18, tc)));
    const ridge = 0.5 * Math.exp(-((ab - 0.8) * (ab - 0.8)) / 0.02);
    if (shape === 0) RIB.h = cov * load * Math.max(0, 0.55 + ridge + (0.8 + 0.8 * contrast) * groove);
    else if (shape === 1) RIB.h = cov * load * Math.max(0, 0.75 * (1 - ab * ab) + 0.4 * (0.8 + 0.8 * contrast) * groove);
    else if (shape === 2) {
      // each track a rounded ridge of its own; gaps at the base level (faded out when tracks get too thin)
      const ff = smoothstep(2.5, 4.5, (2 * tpw) / fanN);
      const tr = mask * (1 - g * g);
      RIB.h = cov * load * Math.max(0, 0.3 + 0.75 * (tr * ff + 0.5 * (1 - ff)) + 0.6 * (0.8 + 0.8 * contrast) * groove);
    } else if (shape === 3) {
      const fm = smoothstep(1.2, 3, tpw / 9);
      RIB.h = cov * load * (mask * fm + (1 - fm) * 0.6) * Math.max(0, 0.45 + 0.3 * ridge + (1.2 + 1.0 * contrast) * groove);
    } else {
      // blob: a thick, domed body with a pooled rim and soft lumps
      const lump = n1(s / hw * 0.8 + bx * 1.3, seed ^ 0x6f1b) - 0.5;
      RIB.h = cov * load * Math.max(0, 1.05 * Math.sqrt(Math.max(0, 1 - ab * ab)) + 0.45 * ridge + 0.5 * lump + 0.3 * contrast * groove);
    }
  }
  const sAmp = shape === 1 ? 0.15 : shape === 3 ? 0.5 : shape === 4 ? 0.12 : 0.36;
  let vm = 1 + contrast * sAmp * (streak - 0.5);
  vm -= contrast * (shape === 1 ? 0.08 : shape === 4 ? 0.3 : 0.2) * smoothstep(0.7, 1.0, ab);   // thick darker ridges at the edges
  vm -= contrast * 0.05 * (1 - smoothstep(0, 0.12, tc));                  // loaded, slightly deeper start
  if (shape === 2) vm -= contrast * 0.15 * smoothstep(0.3, 0.8, g);       // fan: darker track edges
  RIB.vm = vm;
  return alpha;
}

/** round dab (len 0) with bristle texture; shapes change its edge and texture */
function dab(across, s, hw, seed, contrast, wantH, shape) {
  const r = Math.abs(across) / hw;
  if (r >= 1) return 0;
  const st = n1(across / hw * 5.5, seed) * 0.6 + n1(s / hw * 5.5 + 7.3, seed ^ 0x5bd1) * 0.4;
  const tex = shape === 3 ? 1.8 : shape === 1 || shape === 4 ? 0.5 : 1;
  RIB.vm = 1 + contrast * 0.18 * tex * (st - 0.5) - contrast * (shape === 4 ? 0.2 : 0.1) * smoothstep(0.7, 1, r);
  const edge = shape === 1 ? 0.55 : shape === 4 ? 0.9 : 0.8;
  let da = smoothstep(1, edge, r + (st - 0.5) * 0.15);
  if (wantH) {
    // a low mound with a slightly raised rim and a little bristle texture
    const soft = Math.min(0.6, 1.8 / Math.max(1e-9, hw * RIB.tpm));
    const cov = smoothstep(1, Math.min(edge, 1 - soft), r + (st - 0.5) * 0.15);
    const fade = smoothstep(1.2, 3, hw * RIB.tpm / 5.5);
    const body = shape === 4 ? 0.95 * Math.sqrt(1 - r * r) : shape === 1 ? 0.7 * (1 - r * r) : 0.55 * (1 - r * r);
    RIB.h = cov * (body + 0.25 * Math.exp(-((r - 0.75) * (r - 0.75)) / 0.02) + 0.3 * tex * contrast * fade * (st - 0.5));
  }
  return da;
}
