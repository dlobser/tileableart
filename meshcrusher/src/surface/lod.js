// Automatic levels of detail for the final (unwrapped) meshes.
//
//   buildLOD(meshes, { ratio = 0.5, textured = true, rng, minTriangles = 24, textureSize = 1024,
//                      uvTolerance = 2 } = {})
//     -> new Mesh[] (same order / names). ratio = fraction of LOD0 triangles KEPT (never below
//        minTriangles per mesh). Every LOD mesh also carries `lod = { ratio, textured, triangles,
//        achievedRatio }`.
//   planLODs(mesh, levels: [{ ratio, textured }], opts) -> plans (topology only, cacheable)
//   materializeLOD(mesh0, plan) -> Mesh            (copies the CURRENT attributes of LOD0 onto a plan)
//   The pipeline caches plans (they depend on geometry + LOD settings only) and re-materialises them
//   on every build, so new AO / paint / vertex colours flow into the LODs without re-decimating.
//
// Method: half-edge collapses (a vertex merges INTO a neighbour, so every LOD vertex is an original
// LOD0 vertex: its uv, normal and position are exact copies) ordered by quadric error (Garland-
// Heckbert face quadrics, area weighted, + a tiny squared-length term so flat areas collapse short
// edges first). Each LOD vertex's ao / aoColor / vcolors / colors are the area-weighted average over
// the cluster of LOD0 vertices that collapsed into it (pre-filtering: a low LOD looks like a blurred
// version of LOD0, not a point-sampled one). Every collapse must pass:
//   - manifold / closed: the edge has exactly two faces, link condition (the two endpoints share
//     exactly the two opposite vertices), no vertex on an open or non-manifold edge moves.
//   - no 3D flip: every surviving modified face keeps its orientation (normal dot > 0.2).
// textured:true additionally (UV preserving, the LOD samples the SAME texture):
//   - vertices are welded by position for topology; a collapse U -> V must map EVERY uv copy of U to
//     the copy of V in the same chart, found through the edge's two faces. An interior vertex (one
//     copy) collapses freely inside its chart; a seam vertex (two copies) can only slide along its
//     own seam to the next seam vertex; seam corners where 3+ charts meet never move.
//   - seams are protected by constraint quadrics (planes through the seam edge, perpendicular to the
//     surface), so curved seam stretches stay.
//   - a seam collapse straightens the chart border in uv: every original border point absorbed into
//     the new border edge must stay within `uvTolerance` texels of it, in both charts (the bake pads
//     charts by dilation, so the texels just outside a border hold the border colour).
//   - no uv triangle may flip or collapse: same uv winding, and uv-area / 3D-area may not drop below
//     min(0.25, 0.5 x before) of the atlas's mean density. Because every chart is an orthographic
//     projection, uv stays a linear function of 3D position inside a chart: any re-triangulation
//     samples the texture at the projection of the (slightly moved) surface point. No swimming.
// textured:false: everything welded (seams vanish), no uv constraints, uvs dropped; vcolors/colors/ao
// carried. Meshes stay closed in both modes. Deterministic (no randomness is used; `rng` is accepted
// for API symmetry).

import { weldByPosition } from './ao.js';

const ATTRS3 = ['colors', 'aoColor', 'vcolors'];

// ---------------------------------------------------------------- heap
class Heap {
  constructor(cap = 1024) { this.c = new Float64Array(cap); this.p = new Int32Array(cap * 4); this.n = 0; }
  push(cost, a, b, va, vb) {
    if (this.n >= this.c.length) {
      const c = new Float64Array(this.c.length * 2); c.set(this.c); this.c = c;
      const p = new Int32Array(this.p.length * 2); p.set(this.p); this.p = p;
    }
    let i = this.n++;
    const C = this.c, P = this.p;
    while (i > 0) {
      const q = (i - 1) >> 1;
      if (C[q] <= cost) break;
      C[i] = C[q]; P[i * 4] = P[q * 4]; P[i * 4 + 1] = P[q * 4 + 1]; P[i * 4 + 2] = P[q * 4 + 2]; P[i * 4 + 3] = P[q * 4 + 3];
      i = q;
    }
    C[i] = cost; P[i * 4] = a; P[i * 4 + 1] = b; P[i * 4 + 2] = va; P[i * 4 + 3] = vb;
  }
  pop(out) {
    const C = this.c, P = this.p;
    out[0] = P[0]; out[1] = P[1]; out[2] = P[2]; out[3] = P[3];
    const cost0 = C[0];
    const n = --this.n;
    if (n > 0) {
      const lc = C[n], l0 = P[n * 4], l1 = P[n * 4 + 1], l2 = P[n * 4 + 2], l3 = P[n * 4 + 3];
      let i = 0;
      for (;;) {
        let k = 2 * i + 1;
        if (k >= n) break;
        if (k + 1 < n && C[k + 1] < C[k]) k++;
        if (C[k] >= lc) break;
        C[i] = C[k]; P[i * 4] = P[k * 4]; P[i * 4 + 1] = P[k * 4 + 1]; P[i * 4 + 2] = P[k * 4 + 2]; P[i * 4 + 3] = P[k * 4 + 3];
        i = k;
      }
      C[i] = lc; P[i * 4] = l0; P[i * 4 + 1] = l1; P[i * 4 + 2] = l2; P[i * 4 + 3] = l3;
    }
    return cost0;
  }
}

// ---------------------------------------------------------------- quadrics
function addPlane(Q, o, a, b, c, d, w) {
  Q[o] += w * a * a; Q[o + 1] += w * a * b; Q[o + 2] += w * a * c; Q[o + 3] += w * a * d;
  Q[o + 4] += w * b * b; Q[o + 5] += w * b * c; Q[o + 6] += w * b * d;
  Q[o + 7] += w * c * c; Q[o + 8] += w * c * d; Q[o + 9] += w * d * d;
}
function evalQ(Q, o, R, r, x, y, z) {
  const q = (k) => Q[o + k] + R[r + k];
  return q(0) * x * x + 2 * q(1) * x * y + 2 * q(2) * x * z + 2 * q(3) * x
    + q(4) * y * y + 2 * q(5) * y * z + 2 * q(6) * y
    + q(7) * z * z + 2 * q(8) * z + q(9);
}

/**
 * Topology plans for several LOD levels of ONE mesh. levels: [{ ratio, textured }].
 * Returns plans in the same order: { textured, ratio, indices: Uint32Array (into LOD0 vertices when
 * textured, into welded ids otherwise), weld: Uint32Array(V0), cluster: Uint32Array(W) (welded root),
 * triangles, achievedRatio }.
 */
export function planLODs(mesh, levels, opts = {}) {
  const res = new Array(levels.length).fill(null);
  const hasUV = !!(mesh.uvs && mesh.uvs.length >= (mesh.positions.length / 3) * 2);
  for (const textured of [true, false]) {
    // a textured request on a mesh without uvs degrades to an untextured plan
    const idx = levels.map((l, i) => i).filter((i) => (!!levels[i].textured && hasUV) === textured);
    if (!idx.length) continue;
    const plans = decimate(mesh, idx.map((i) => levels[i].ratio), textured, opts);
    idx.forEach((i, k) => { res[i] = plans[k]; });
  }
  return res;
}

function decimate(mesh, ratios, textured, opts) {
  const P = mesh.positions, I = mesh.indices;
  const V0 = (P.length / 3) | 0;
  const F = (I.length / 3) | 0;
  const minT = Math.max(4, Math.round(opts.minTriangles ?? 24));
  const S = Math.max(16, opts.textureSize ?? 1024);
  const tolUV = Math.max(0, opts.uvTolerance ?? 2) / S;
  const { id: weld, count: W } = weldByPosition(P);
  const UV = textured ? mesh.uvs : null;
  // attribute vertex ids per corner: unwelded (textured) or welded (untextured)
  const fc = new Int32Array(F * 3);
  for (let i = 0; i < F * 3; i++) { const v = I[i] < V0 ? I[i] : 0; fc[i] = textured ? v : weld[v]; }
  const aw = textured ? weld : null; // attr id -> welded id
  const wOf = (a) => (aw ? aw[a] : a);
  const wp = new Float64Array(W * 3);
  for (let v = 0; v < V0; v++) { const w = weld[v]; wp[w * 3] = P[v * 3]; wp[w * 3 + 1] = P[v * 3 + 1]; wp[w * 3 + 2] = P[v * 3 + 2]; }
  // shading normal per attr vertex (LOD vertices keep these): a new face must agree with its corners'
  const NA0 = textured ? V0 : W;
  const an = new Float64Array(NA0 * 3);
  if (mesh.normals && mesh.normals.length >= V0 * 3) {
    for (let v = 0; v < V0; v++) { const a = textured ? v : weld[v]; for (let k = 0; k < 3; k++) an[a * 3 + k] += mesh.normals[v * 3 + k]; }
    for (let a = 0; a < NA0; a++) { const l = Math.hypot(an[a * 3], an[a * 3 + 1], an[a * 3 + 2]); if (l > 0) for (let k = 0; k < 3; k++) an[a * 3 + k] /= l; }
  }
  const NORMAL_AGREE = 0.35; // cos ~70 deg between a face and each corner's shading normal
  const agree = (ca, nx, ny, nz, l) => an[ca * 3] * nx + an[ca * 3 + 1] * ny + an[ca * 3 + 2] * nz >= NORMAL_AGREE * l || (an[ca * 3] === 0 && an[ca * 3 + 1] === 0 && an[ca * 3 + 2] === 0);
  const quality = (p0, p1, p2, l) => { // 4 sqrt3 area / sum of squared edges, 1 = equilateral
    const e = (i, j) => (wp[i] - wp[j]) ** 2 + (wp[i + 1] - wp[j + 1]) ** 2 + (wp[i + 2] - wp[j + 2]) ** 2;
    const s2 = e(p0, p1) + e(p1, p2) + e(p2, p0);
    return s2 > 0 ? (2 * Math.sqrt(3) * l) / s2 : 0;
  };

  // ---- adjacency: faces per welded vertex
  const vf = Array.from({ length: W }, () => []);
  const alive = new Uint8Array(F);
  let faces = 0;
  for (let f = 0; f < F; f++) {
    const a = wOf(fc[f * 3]), b = wOf(fc[f * 3 + 1]), c = wOf(fc[f * 3 + 2]);
    if (a === b || b === c || a === c) continue; // degenerate in welded space: drop
    alive[f] = 1; faces++;
    vf[a].push(f); vf[b].push(f); vf[c].push(f);
  }
  const F0 = faces;
  // ---- edge use counts (welded) -> lock vertices on open / non-manifold edges
  const locked = new Uint8Array(W);
  const edgeKey = (a, b) => (a < b ? a * W + b : b * W + a);
  const ecount = new Map();
  for (let f = 0; f < F; f++) {
    if (!alive[f]) continue;
    for (let e = 0; e < 3; e++) {
      const a = wOf(fc[f * 3 + e]), b = wOf(fc[f * 3 + (e + 1) % 3]);
      const k = edgeKey(a, b);
      ecount.set(k, (ecount.get(k) || 0) + 1);
    }
  }
  for (const [k, n] of ecount) if (n !== 2) { locked[Math.floor(k / W)] = 1; locked[k % W] = 1; }

  // ---- quadrics
  const Q = new Float64Array(W * 10);
  const fnormal = (f, out) => {
    const a = wOf(fc[f * 3]) * 3, b = wOf(fc[f * 3 + 1]) * 3, c = wOf(fc[f * 3 + 2]) * 3;
    const ux = wp[b] - wp[a], uy = wp[b + 1] - wp[a + 1], uz = wp[b + 2] - wp[a + 2];
    const vx = wp[c] - wp[a], vy = wp[c + 1] - wp[a + 1], vz = wp[c + 2] - wp[a + 2];
    out[0] = uy * vz - uz * vy; out[1] = uz * vx - ux * vz; out[2] = ux * vy - uy * vx;
    return out;
  };
  const nrm = [0, 0, 0];
  let meanEdge2 = 0, nEdge = 0;
  for (let f = 0; f < F; f++) {
    if (!alive[f]) continue;
    fnormal(f, nrm);
    const l = Math.hypot(nrm[0], nrm[1], nrm[2]);
    if (!(l > 1e-20)) continue;
    const nx = nrm[0] / l, ny = nrm[1] / l, nz = nrm[2] / l;
    const a = wOf(fc[f * 3]);
    const d = -(nx * wp[a * 3] + ny * wp[a * 3 + 1] + nz * wp[a * 3 + 2]);
    const area = l / 2;
    for (let k = 0; k < 3; k++) addPlane(Q, wOf(fc[f * 3 + k]) * 10, nx, ny, nz, d, area);
    for (let e = 0; e < 3; e++) {
      const p = wOf(fc[f * 3 + e]) * 3, q = wOf(fc[f * 3 + (e + 1) % 3]) * 3;
      meanEdge2 += (wp[p] - wp[q]) ** 2 + (wp[p + 1] - wp[q + 1]) ** 2 + (wp[p + 2] - wp[q + 2]) ** 2; nEdge++;
    }
  }
  meanEdge2 = nEdge ? meanEdge2 / nEdge : 1e-4;
  const LEN_W = 1e-3; // tiny length term: ties on flat areas collapse short edges first

  // ---- textured: seam edges (the two faces use different uv copies) -> constraint quadrics
  let rho = 1;
  if (textured) {
    let a3 = 0, a2 = 0;
    for (let f = 0; f < F; f++) {
      if (!alive[f]) continue;
      fnormal(f, nrm);
      a3 += Math.hypot(nrm[0], nrm[1], nrm[2]) / 2;
      a2 += Math.abs(uvArea(UV, fc[f * 3], fc[f * 3 + 1], fc[f * 3 + 2]));
    }
    rho = a3 > 0 ? a2 / a3 : 1;
    // edge -> first face's attr pair; compare with the second
    const first = new Map();
    for (let f = 0; f < F; f++) {
      if (!alive[f]) continue;
      for (let e = 0; e < 3; e++) {
        const ca = fc[f * 3 + e], cb = fc[f * 3 + (e + 1) % 3];
        const a = wOf(ca), b = wOf(cb);
        const k = edgeKey(a, b);
        const prev = first.get(k);
        if (prev === undefined) { first.set(k, [f, ca, cb]); continue; }
        const [g, pa, pb] = prev;
        // same chart <=> the other face uses the same two copies (in reverse order)
        if (pa === cb && pb === ca) continue;
        // seam edge: planes through the edge perpendicular to each face
        for (const ff of [f, g]) {
          fnormal(ff, nrm);
          const l = Math.hypot(nrm[0], nrm[1], nrm[2]);
          if (!(l > 1e-20)) continue;
          const ex = wp[b * 3] - wp[a * 3], ey = wp[b * 3 + 1] - wp[a * 3 + 1], ez = wp[b * 3 + 2] - wp[a * 3 + 2];
          let px = ey * nrm[2] - ez * nrm[1], py = ez * nrm[0] - ex * nrm[2], pz = ex * nrm[1] - ey * nrm[0];
          const pl = Math.hypot(px, py, pz);
          if (!(pl > 1e-20)) continue;
          px /= pl; py /= pl; pz /= pl;
          const d = -(px * wp[a * 3] + py * wp[a * 3 + 1] + pz * wp[a * 3 + 2]);
          const w = 4 * (ex * ex + ey * ey + ez * ez);
          addPlane(Q, a * 10, px, py, pz, d, w); addPlane(Q, b * 10, px, py, pz, d, w);
        }
      }
    }
  }
  // absorbed original border uv points per border edge (attr pair), textured only
  const absorbed = new Map();
  const NA = textured ? V0 : W;
  const akey = (a, b) => (a < b ? a * NA + b : b * NA + a);

  // ---- candidates
  const ver = new Uint32Array(W);
  const removed = new Uint8Array(W);
  const parent = new Int32Array(W);
  for (let w = 0; w < W; w++) parent[w] = w;
  const heap = new Heap(Math.max(1024, F * 4));
  const costOf = (u, v) => {
    const x = wp[v * 3], y = wp[v * 3 + 1], z = wp[v * 3 + 2];
    const l2 = (wp[u * 3] - x) ** 2 + (wp[u * 3 + 1] - y) ** 2 + (wp[u * 3 + 2] - z) ** 2;
    return Math.max(0, evalQ(Q, u * 10, Q, v * 10, x, y, z)) + LEN_W * l2 * meanEdge2;
  };
  const pushEdgesOf = (w) => {
    const seen = new Set();
    for (const f of vf[w]) {
      if (!alive[f]) continue;
      for (let k = 0; k < 3; k++) {
        const o = wOf(fc[f * 3 + k]);
        if (o === w || seen.has(o)) continue;
        seen.add(o);
        if (!locked[w]) heap.push(costOf(w, o), w, o, ver[w], ver[o]);
        if (!locked[o]) heap.push(costOf(o, w), o, w, ver[o], ver[w]);
      }
    }
  };
  for (let f = 0; f < F; f++) {
    if (!alive[f]) continue;
    for (let e = 0; e < 3; e++) {
      // each undirected edge once (from the face that has it as a < b), both directions
      const a = wOf(fc[f * 3 + e]), b = wOf(fc[f * 3 + (e + 1) % 3]);
      if (a > b) continue;
      if (!locked[a]) heap.push(costOf(a, b), a, b, 0, 0);
      if (!locked[b]) heap.push(costOf(b, a), b, a, 0, 0);
    }
  }

  // ---- scratch
  const stamp = new Int32Array(W).fill(-1);
  let stampId = 0;
  const map = new Map(); // attr copy of U -> attr copy of V
  const n0 = [0, 0, 0], n1 = [0, 0, 0];
  const pos = (a) => wOf(a) * 3;

  const tryCollapse = (u, v) => {
    const fu = vf[u];
    // edge faces
    const ef = [];
    for (const f of fu) {
      if (!alive[f]) continue;
      const a = wOf(fc[f * 3]), b = wOf(fc[f * 3 + 1]), c = wOf(fc[f * 3 + 2]);
      if (a === v || b === v || c === v) ef.push(f);
    }
    if (ef.length !== 2) return false;
    // link condition
    stampId++;
    let nu = 0;
    for (const f of fu) {
      if (!alive[f]) continue;
      for (let k = 0; k < 3; k++) { const o = wOf(fc[f * 3 + k]); if (o !== u && stamp[o] !== stampId) { stamp[o] = stampId; nu++; } }
    }
    const opp = [];
    for (const f of ef) for (let k = 0; k < 3; k++) { const o = wOf(fc[f * 3 + k]); if (o !== u && o !== v) opp.push(o); }
    if (opp.length !== 2 || opp[0] === opp[1]) return false;
    let common = 0;
    const sid2 = ++stampId;
    for (const f of vf[v]) {
      if (!alive[f]) continue;
      for (let k = 0; k < 3; k++) {
        const o = wOf(fc[f * 3 + k]);
        if (o === v || o === u) continue;
        if (stamp[o] === sid2 - 1) { stamp[o] = sid2; common++; }
      }
    }
    if (common !== 2) return false;
    if (nu < 3) return false;
    // copy map from the edge faces
    map.clear();
    for (const f of ef) {
      let cu = -1, cv = -1;
      for (let k = 0; k < 3; k++) { const a = fc[f * 3 + k]; const w = wOf(a); if (w === u) cu = a; else if (w === v) cv = a; }
      const prev = map.get(cu);
      if (prev !== undefined && prev !== cv) return false;
      map.set(cu, cv);
    }
    // every copy of u used by its faces must be mapped (else u is a seam vertex leaving its seam)
    for (const f of fu) {
      if (!alive[f]) continue;
      for (let k = 0; k < 3; k++) { const a = fc[f * 3 + k]; if (wOf(a) === u && !map.has(a)) return false; }
    }
    // textured seam collapse: border straightening within tolerance, per copy
    const borderUpdates = [];
    if (textured && map.size > 1) {
      for (const [cu, cv] of map) {
        // border neighbours of cu: attr ids that appear once among cu's faces
        const cnt = new Map();
        for (const f of fu) {
          if (!alive[f]) continue;
          let has = false;
          for (let k = 0; k < 3; k++) if (fc[f * 3 + k] === cu) has = true;
          if (!has) continue;
          for (let k = 0; k < 3; k++) { const a = fc[f * 3 + k]; if (a !== cu) cnt.set(a, (cnt.get(a) || 0) + 1); }
        }
        const border = [];
        for (const [a, n] of cnt) if (n === 1) border.push(a);
        if (border.length !== 2 || !border.includes(cv)) return false;
        const p = border[0] === cv ? border[1] : border[0];
        const pts = [UV[cu * 2], UV[cu * 2 + 1]];
        for (const k of [akey(p, cu), akey(cu, cv)]) { const ab = absorbed.get(k); if (ab) for (const x of ab) pts.push(x); }
        const ax = UV[p * 2], ay = UV[p * 2 + 1], bx = UV[cv * 2], by = UV[cv * 2 + 1];
        for (let i = 0; i < pts.length; i += 2) if (segDist(pts[i], pts[i + 1], ax, ay, bx, by) > tolUV) return false;
        borderUpdates.push([p, cu, cv, pts]);
      }
    }
    // per surviving face: no 3D flip, no uv flip / collapse
    for (const f of fu) {
      if (!alive[f] || ef.includes(f)) continue;
      fnormal(f, n0);
      const l0 = Math.hypot(n0[0], n0[1], n0[2]);
      // new normal with u's position replaced by v's
      const c = [fc[f * 3], fc[f * 3 + 1], fc[f * 3 + 2]];
      const pa = [0, 1, 2].map((k) => (wOf(c[k]) === u ? v * 3 : pos(c[k])));
      const ux = wp[pa[1]] - wp[pa[0]], uy = wp[pa[1] + 1] - wp[pa[0] + 1], uz = wp[pa[1] + 2] - wp[pa[0] + 2];
      const vx = wp[pa[2]] - wp[pa[0]], vy = wp[pa[2] + 1] - wp[pa[0] + 1], vz = wp[pa[2] + 2] - wp[pa[0] + 2];
      n1[0] = uy * vz - uz * vy; n1[1] = uz * vx - ux * vz; n1[2] = ux * vy - uy * vx;
      const l1 = Math.hypot(n1[0], n1[1], n1[2]);
      if (!(l1 > 1e-14 * meanEdge2)) return false;
      if (l0 > 1e-20 && (n0[0] * n1[0] + n0[1] * n1[1] + n0[2] * n1[2]) / (l0 * l1) < 0.2) return false;
      const nc = c.map((a) => (wOf(a) === u ? map.get(a) : a));
      // shading: every corner's normal must roughly agree with the new face (unless it already didn't)
      for (let k = 0; k < 3; k++) {
        if (!agree(nc[k], n1[0], n1[1], n1[2], l1) && agree(c[k], n0[0], n0[1], n0[2], l0)) return false;
      }
      // no needles: quality may not drop below 0.12 (unless it was already that bad)
      const q1 = quality(pa[0], pa[1], pa[2], l1);
      if (q1 < 0.12 && q1 < quality(pos(c[0]), pos(c[1]), pos(c[2]), l0)) return false;
      if (textured) {
        const ao = uvArea(UV, c[0], c[1], c[2]), an = uvArea(UV, nc[0], nc[1], nc[2]);
        if (ao !== 0 && Math.sign(an) !== Math.sign(ao)) return false;
        const sOld = l0 > 0 ? Math.abs(ao) / (rho * l0 / 2) : 1;
        const sNew = Math.abs(an) / (rho * l1 / 2);
        if (!(sNew >= Math.min(0.25, 0.5 * sOld))) return false;
      }
    }
    // ---- apply
    for (const f of ef) {
      alive[f] = 0; faces--;
      for (let k = 0; k < 3; k++) {
        const w = wOf(fc[f * 3 + k]);
        if (w === u) continue;
        const L = vf[w], i = L.indexOf(f);
        if (i >= 0) { L[i] = L[L.length - 1]; L.pop(); }
      }
    }
    for (const f of fu) {
      if (!alive[f]) continue;
      for (let k = 0; k < 3; k++) { const a = fc[f * 3 + k]; if (wOf(a) === u) fc[f * 3 + k] = textured ? map.get(a) : v; }
      vf[v].push(f);
    }
    vf[u] = [];
    for (const [p, cu, cv, pts] of borderUpdates) {
      absorbed.delete(akey(p, cu)); absorbed.delete(akey(cu, cv));
      absorbed.set(akey(p, cv), pts);
    }
    for (let k = 0; k < 10; k++) Q[v * 10 + k] += Q[u * 10 + k];
    removed[u] = 1; parent[u] = v;
    ver[v]++;
    return true;
  };

  // ---- run, snapshot at each target (largest ratio first)
  const order = ratios.map((r, i) => i).sort((a, b) => ratios[b] - ratios[a]);
  const out = new Array(ratios.length);
  const snapshot = (i) => {
    const idx = [];
    for (let f = 0; f < F; f++) if (alive[f]) idx.push(fc[f * 3], fc[f * 3 + 1], fc[f * 3 + 2]);
    const cluster = new Uint32Array(W);
    for (let w = 0; w < W; w++) { let r = w; while (parent[r] !== r) r = parent[r]; cluster[w] = r; }
    out[i] = {
      textured, ratio: ratios[i], indices: new Uint32Array(idx), weld, cluster,
      triangles: idx.length / 3, achievedRatio: F0 ? idx.length / 3 / F0 : 1,
    };
  };
  const ev = [0, 0, 0, 0];
  let oi = 0;
  let guard = 0;
  while (oi < order.length) {
    const target = Math.max(minT, Math.round(ratios[order[oi]] * F0));
    if (faces <= target || heap.n === 0 || guard++ > 50 * F + 1000) { snapshot(order[oi]); oi++; continue; }
    heap.pop(ev);
    const [u, v, vu, vv] = ev;
    if (removed[u] || removed[v] || ver[u] !== vu || ver[v] !== vv) continue;
    if (tryCollapse(u, v)) pushEdgesOf(v);
  }
  return out;
}

function uvArea(UV, a, b, c) {
  return 0.5 * ((UV[b * 2] - UV[a * 2]) * (UV[c * 2 + 1] - UV[a * 2 + 1]) - (UV[c * 2] - UV[a * 2]) * (UV[b * 2 + 1] - UV[a * 2 + 1]));
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/**
 * Build a LOD mesh from LOD0's CURRENT attributes and a plan from planLODs().
 * Positions / uvs / normals / tangents / partIds: exact copies of the surviving LOD0 vertex.
 * colors / ao / aoColor / vcolors: area-weighted average over the vertex's collapse cluster.
 */
export function materializeLOD(m0, plan) {
  const P = m0.positions, V0 = (P.length / 3) | 0;
  const { weld, cluster, textured } = plan;
  const W = cluster.length;
  // vertex areas (1/3 of incident LOD0 triangle areas) for the cluster averages
  const area = new Float64Array(V0);
  const I0 = m0.indices;
  for (let t = 0; t + 2 < I0.length; t += 3) {
    const a = I0[t], b = I0[t + 1], c = I0[t + 2];
    if (a >= V0 || b >= V0 || c >= V0) continue;
    const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
    const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
    const A = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 6 + 1e-14;
    area[a] += A; area[b] += A; area[c] += A;
  }
  // per welded root: averages of the 1- and 3-component attributes over the cluster
  const avg = {};
  const wsum = new Float64Array(W);
  for (let v = 0; v < V0; v++) wsum[cluster[weld[v]]] += area[v];
  const avgAttr = (key, n) => {
    const src = m0[key];
    if (!src || src.length < V0 * n) return;
    const acc = new Float64Array(W * n);
    for (let v = 0; v < V0; v++) {
      const r = cluster[weld[v]], a = area[v];
      for (let k = 0; k < n; k++) acc[r * n + k] += src[v * n + k] * a;
    }
    for (let r = 0; r < W; r++) if (wsum[r] > 0) for (let k = 0; k < n; k++) acc[r * n + k] /= wsum[r];
    avg[key] = acc;
  };
  for (const k of ATTRS3) avgAttr(k, 3);
  avgAttr('ao', 1);

  // compact the vertices the plan uses
  const I = plan.indices;
  const NA = textured ? V0 : W;
  const remap = new Int32Array(NA).fill(-1);
  const used = [];
  for (let i = 0; i < I.length; i++) if (remap[I[i]] < 0) { remap[I[i]] = used.length; used.push(I[i]); }
  const V = used.length;
  // representative LOD0 vertex per attr id (untextured: first copy of the welded vertex)
  let rep = used;
  if (!textured) {
    const first = new Int32Array(W).fill(-1);
    for (let v = 0; v < V0; v++) if (first[weld[v]] < 0) first[weld[v]] = v;
    rep = used.map((w) => first[w]);
  }
  const out = { name: m0.name };
  for (const k of Object.keys(m0)) {
    if (!ArrayBuffer.isView(m0[k]) && k !== 'name' && k !== 'lod') out[k] = m0[k];
  }
  out.positions = new Float32Array(V * 3);
  out.indices = new Uint32Array(I.length);
  for (let i = 0; i < I.length; i++) out.indices[i] = remap[I[i]];
  for (let i = 0; i < V; i++) { const s = rep[i]; out.positions[i * 3] = P[s * 3]; out.positions[i * 3 + 1] = P[s * 3 + 1]; out.positions[i * 3 + 2] = P[s * 3 + 2]; }
  // normals: exact copy (textured) / average of the welded copies (untextured)
  if (m0.normals && m0.normals.length >= V0 * 3) {
    const n = new Float32Array(V * 3);
    if (textured) for (let i = 0; i < V; i++) for (let k = 0; k < 3; k++) n[i * 3 + k] = m0.normals[rep[i] * 3 + k];
    else {
      const acc = new Float64Array(W * 3);
      for (let v = 0; v < V0; v++) for (let k = 0; k < 3; k++) acc[weld[v] * 3 + k] += m0.normals[v * 3 + k];
      for (let i = 0; i < V; i++) {
        const w = used[i];
        const l = Math.hypot(acc[w * 3], acc[w * 3 + 1], acc[w * 3 + 2]) || 1;
        for (let k = 0; k < 3; k++) n[i * 3 + k] = acc[w * 3 + k] / l;
      }
    }
    out.normals = n;
  }
  if (textured && m0.uvs && m0.uvs.length >= V0 * 2) {
    out.uvs = new Float32Array(V * 2);
    for (let i = 0; i < V; i++) { out.uvs[i * 2] = m0.uvs[rep[i] * 2]; out.uvs[i * 2 + 1] = m0.uvs[rep[i] * 2 + 1]; }
  }
  if (textured && m0.tangents && m0.tangents.length >= V0 * 4) {
    out.tangents = new Float32Array(V * 4);
    for (let i = 0; i < V; i++) for (let k = 0; k < 4; k++) out.tangents[i * 4 + k] = m0.tangents[rep[i] * 4 + k];
  }
  if (m0.partIds && m0.partIds.length >= V0) {
    out.partIds = new Uint16Array(V);
    for (let i = 0; i < V; i++) out.partIds[i] = m0.partIds[rep[i]];
  }
  for (const k of [...ATTRS3, 'ao']) {
    if (!avg[k]) continue;
    const n = k === 'ao' ? 1 : 3;
    const a = new Float32Array(V * n);
    for (let i = 0; i < V; i++) {
      const r = cluster[weld[rep[i]]];
      for (let c = 0; c < n; c++) a[i * n + c] = avg[k][r * n + c];
    }
    out[k] = a;
  }
  if (m0.vcolorsMode && out.vcolors) out.vcolorsMode = m0.vcolorsMode;
  out.lod = { ratio: plan.ratio, textured, triangles: plan.triangles, achievedRatio: plan.achievedRatio };
  return out;
}

/** One LOD level for a list of meshes (convenience: plan + materialise). */
export function buildLOD(meshes, { ratio = 0.5, textured = true, rng, minTriangles = 24, textureSize = 1024, uvTolerance = 2 } = {}) {
  void rng;
  const r = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0.5));
  const list = Array.isArray(meshes) ? meshes : [meshes];
  return list.map((m) => {
    if (!m || !m.positions || !m.indices || m.indices.length < 3) return m ? { ...m } : m;
    const [plan] = planLODs(m, [{ ratio: r, textured }], { minTriangles, textureSize, uvTolerance });
    return materializeLOD(m, plan);
  });
}
