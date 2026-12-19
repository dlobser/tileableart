// Uneven quadric-error edge-collapse decimation.
//
// Garland & Heckbert style: per-vertex plane quadrics, edges in a lazy min-heap keyed by
//   cost = (QEM error + lambda * edgeLen^2) * noiseMult(midpoint) + colour/part penalty
// where noiseMult = exp(jank * 3 * n), n in [-1,1] from smooth fbm3 noise over space. Regions
// where the noise is low collapse far more eagerly -> coarse patches next to fine ones ("janky"
// hand-made tessellation).
//
// Topology safety (mesh stays closed / edge-manifold):
//   - only interior manifold edges (exactly 2 incident triangles) are collapsed;
//   - link condition: the endpoints share exactly the two opposite vertices;
//   - opposite vertices must keep degree >= 3 afterwards;
//   - vertices on non-manifold edges or with non-disc fans (pinch points) are locked;
//   - no triangle may flip (normal rotation > ~80 deg) or become a needle sliver.

import { fbm3 } from '../core/rng.js';
import { computeNormals, computeBounds } from '../core/mesh.js';
import { seedFrom } from './util.js';

const LAMBDA = 0.03;
const MIN_COS = 0.2;
const MIN_QUALITY = 0.04;

/**
 * @param {Mesh} mesh closed triangle mesh (positions/indices, optional colors/partIds)
 * @param {{ratio?:number, jank?:number, rng?:RNG, weights?:Float32Array}} opts ratio = fraction of triangles to remove;
 *        weights (optional, per vertex): an edge's cost is multiplied by the larger weight of its two
 *        ends (a collapsed vertex keeps the larger one), so heavy areas are collapsed later
 * @returns {Mesh} new mesh with positions, indices, normals and carried colors/partIds
 */
export function decimateMesh(mesh, { ratio = 0.5, jank = 0.5, detail = 0, rng, weights = null } = {}) {
  if (!mesh || !mesh.positions || !mesh.indices) return { positions: new Float32Array(0), indices: new Uint32Array(0), normals: new Float32Array(0) };
  const V = Math.floor(mesh.positions.length / 3);
  const T = Math.floor(mesh.indices.length / 3);
  ratio = Number.isFinite(ratio) ? Math.min(0.98, Math.max(0, ratio)) : 0.5;
  jank = Number.isFinite(jank) ? Math.min(1.5, Math.max(0, jank)) : 0.5;
  // detail 0 = the old even tessellation (edge length rules); towards 1 the surface error rules:
  // flat areas collapse into big triangles and the budget goes to curved / creased areas.
  detail = Number.isFinite(detail) ? Math.min(1, Math.max(0, detail)) : 0;
  const LEN4 = Math.pow(10, 0.5 - 4.5 * detail);   // weight of the (dimensionally matched) length^4 term
  const noiseAmp = detail > 0 ? 3 * (1 - 0.6 * detail) : 3;
  const hasCol = !!(mesh.colors && mesh.colors.length >= V * 3);
  const hasPid = !!(mesh.partIds && mesh.partIds.length >= V);

  const pos = Float64Array.from(mesh.positions.subarray(0, V * 3));
  const col = hasCol ? Float32Array.from(mesh.colors.subarray(0, V * 3)) : null;
  const pid = hasPid ? Uint16Array.from(mesh.partIds.subarray(0, V)) : null;
  const wt = weights && weights.length >= V ? Float32Array.from(weights.subarray(0, V)) : null;
  const tri = new Int32Array(T * 3);
  const talive = new Uint8Array(T);
  for (let t = 0; t < T; t++) {
    const a = mesh.indices[t * 3], b = mesh.indices[t * 3 + 1], c = mesh.indices[t * 3 + 2];
    tri[t * 3] = a; tri[t * 3 + 1] = b; tri[t * 3 + 2] = c;
    talive[t] = a < V && b < V && c < V && a !== b && b !== c && a !== c ? 1 : 0;
  }
  const target = Math.floor(T * ratio);
  if (target < 2 || T < 8) return finish();

  // vertex -> triangles
  const vt = new Array(V);
  for (let v = 0; v < V; v++) vt[v] = [];
  for (let t = 0; t < T; t++) if (talive[t]) for (let k = 0; k < 3; k++) vt[tri[t * 3 + k]].push(t);

  // ---- quadrics
  const Q = new Float64Array(V * 10);
  for (let t = 0; t < T; t++) {
    if (!talive[t]) continue;
    const a = tri[t * 3] * 3, b = tri[t * 3 + 1] * 3, c = tri[t * 3 + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const wx = pos[c] - pos[a], wy = pos[c + 1] - pos[a + 1], wz = pos[c + 2] - pos[a + 2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz);
    if (!(l > 0)) continue;
    const area = l / 2;
    nx /= l; ny /= l; nz /= l;
    const d = -(nx * pos[a] + ny * pos[a + 1] + nz * pos[a + 2]);
    const q = [nx * nx, nx * ny, nx * nz, nx * d, ny * ny, ny * nz, ny * d, nz * nz, nz * d, d * d];
    for (let k = 0; k < 3; k++) {
      const o = tri[t * 3 + k] * 10;
      for (let m = 0; m < 10; m++) Q[o + m] += q[m] * area;
    }
  }

  // ---- locks: vertices on non-manifold / open edges, or with non-disc fans
  const locked = new Uint8Array(V);
  {
    const ec = new Map();
    for (let t = 0; t < T; t++) {
      if (!talive[t]) continue;
      for (let e = 0; e < 3; e++) {
        const a = tri[t * 3 + e], b = tri[t * 3 + (e + 1) % 3];
        const key = a < b ? a * V + b : b * V + a;
        ec.set(key, (ec.get(key) || 0) + 1);
      }
    }
    for (const [key, c] of ec) {
      if (c !== 2) { const a = Math.floor(key / V); locked[a] = 1; locked[key - a * V] = 1; }
    }
    for (let v = 0; v < V; v++) if (!locked[v] && !discFan(v)) locked[v] = 1;
  }

  // ---- noise field for uneven density
  const bb = computeBounds({ positions: pos });
  const diag = Math.hypot(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]) || 1;
  let avgEdge = 0;
  { let n = 0; for (let t = 0; t < T && n < 3000; t += Math.max(1, (T / 3000) | 0)) { if (!talive[t]) continue; const a = tri[t * 3] * 3, b = tri[t * 3 + 1] * 3; avgEdge += Math.hypot(pos[a] - pos[b], pos[a + 1] - pos[b + 1], pos[a + 2] - pos[b + 2]); n++; } avgEdge = n ? avgEdge / n : diag / 100; }
  const nScale = 1 / Math.max(avgEdge * 10, diag / 10, 1e-9);
  const seed = seedFrom(rng, 4242);
  const noiseMult = (x, y, z) => {
    if (jank <= 0) return 1;
    let n = (fbm3(x * nScale, y * nScale, z * nScale, seed, 3) - 0.5) * 4;
    n = n < -1 ? -1 : n > 1 ? 1 : n;
    return Math.exp(jank * noiseAmp * n);
  };

  // ---- heap (lazy deletion with per-vertex version stamps)
  const ver = new Int32Array(V);
  const heap = new Heap();
  const P = new Float64Array(3);
  const evalEdge = (a, b) => {
    const cost = edgeCost(a, b, P);
    heap.push(cost, a, b, ver[a], ver[b], P[0], P[1], P[2]);
  };
  for (let t = 0; t < T; t++) {
    if (!talive[t]) continue;
    for (let e = 0; e < 3; e++) {
      const a = tri[t * 3 + e], b = tri[t * 3 + (e + 1) % 3];
      if (a < b && !locked[a] && !locked[b]) evalEdge(a, b);
    }
  }

  const markA = new Int32Array(V), markB = new Int32Array(V);
  let stamp = 0;
  let removed = 0;
  let guard = 0;
  const guardMax = T * 40 + 1000;
  const vdead = new Uint8Array(V);
  const tmpNb = [];

  while (removed < target && heap.size > 0 && guard++ < guardMax) {
    const e = heap.pop();
    const a = heap.ea[e], b = heap.eb[e];
    if (vdead[a] || vdead[b] || ver[a] !== heap.va[e] || ver[b] !== heap.vb[e]) continue;
    const px = heap.px[e], py = heap.py[e], pz = heap.pz[e];
    if (!tryCollapse(a, b, px, py, pz)) continue;
    removed += 2;
    // re-queue edges around a
    stamp++;
    tmpNb.length = 0;
    for (const t of vt[a]) {
      for (let k = 0; k < 3; k++) {
        const n = tri[t * 3 + k];
        if (n !== a && markA[n] !== stamp) { markA[n] = stamp; tmpNb.push(n); }
      }
    }
    for (const n of tmpNb) if (!locked[n]) evalEdge(a, n);
  }

  return finish();

  // ------------------------------------------------------------------ helpers

  function discFan(v) {
    const list = vt[v];
    const n = list.length;
    if (n < 3) return false;
    const xs = new Array(n), ys = new Array(n);
    for (let i = 0; i < n; i++) {
      const t = list[i] * 3;
      const k = tri[t] === v ? 0 : tri[t + 1] === v ? 1 : 2;
      xs[i] = tri[t + (k + 1) % 3]; ys[i] = tri[t + (k + 2) % 3];
    }
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (xs[i] === xs[j]) return false;
    let cur = ys[0], steps = 1;
    while (cur !== xs[0] && steps <= n) {
      const i = xs.indexOf(cur);
      if (i < 0) return false;
      cur = ys[i]; steps++;
    }
    return steps === n && cur === xs[0];
  }

  function quadErr(q, x, y, z) {
    return q[0] * x * x + 2 * q[1] * x * y + 2 * q[2] * x * z + 2 * q[3] * x
      + q[4] * y * y + 2 * q[5] * y * z + 2 * q[6] * y
      + q[7] * z * z + 2 * q[8] * z + q[9];
  }

  function edgeCost(a, b, out) {
    const q = new Float64Array(10);
    for (let m = 0; m < 10; m++) q[m] = Q[a * 10 + m] + Q[b * 10 + m];
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
    const mx = (ax + bx) / 2, my = (ay + by) / 2, mz = (az + bz) / 2;
    const L2 = (ax - bx) ** 2 + (ay - by) ** 2 + (az - bz) ** 2;
    let best = quadErr(q, mx, my, mz), ox = mx, oy = my, oz = mz;
    const ea = quadErr(q, ax, ay, az); if (ea < best) { best = ea; ox = ax; oy = ay; oz = az; }
    const eb = quadErr(q, bx, by, bz); if (eb < best) { best = eb; ox = bx; oy = by; oz = bz; }
    // optimal point
    const a00 = q[0], a01 = q[1], a02 = q[2], a11 = q[4], a12 = q[5], a22 = q[7];
    const c00 = a11 * a22 - a12 * a12, c01 = a02 * a12 - a01 * a22, c02 = a01 * a12 - a02 * a11;
    const det = a00 * c00 + a01 * c01 + a02 * c02;
    const tr = a00 + a11 + a22;
    if (Math.abs(det) > 1e-6 * tr * tr * tr && tr > 0) {
      const c11 = a00 * a22 - a02 * a02, c12 = a01 * a02 - a00 * a12, c22 = a00 * a11 - a01 * a01;
      const r0 = -q[3], r1 = -q[6], r2 = -q[8];
      const x = (c00 * r0 + c01 * r1 + c02 * r2) / det;
      const y = (c01 * r0 + c11 * r1 + c12 * r2) / det;
      const z = (c02 * r0 + c12 * r1 + c22 * r2) / det;
      if ((x - mx) ** 2 + (y - my) ** 2 + (z - mz) ** 2 < L2 * 0.25) {
        const eo = quadErr(q, x, y, z);
        if (eo < best) { best = eo; ox = x; oy = y; oz = z; }
      }
    }
    out[0] = ox; out[1] = oy; out[2] = oz;
    const lenTerm = detail > 0 ? LEN4 * L2 * L2 : LAMBDA * L2;
    let cost = (Math.max(0, best) + lenTerm) * noiseMult(mx, my, mz);
    if (col) {
      const dr = col[a * 3] - col[b * 3], dg = col[a * 3 + 1] - col[b * 3 + 1], db = col[a * 3 + 2] - col[b * 3 + 2];
      cost += (dr * dr + dg * dg + db * db) * L2 * 0.5;
    }
    if (pid && pid[a] !== pid[b]) cost += L2 * 0.05;
    if (wt) cost *= wt[a] > wt[b] ? wt[a] : wt[b];
    return cost;
  }

  function tryCollapse(a, b, px, py, pz) {
    // shared triangles
    let s0 = -1, s1 = -1, ns = 0;
    for (const t of vt[a]) {
      const o = t * 3;
      if (tri[o] === b || tri[o + 1] === b || tri[o + 2] === b) { if (ns === 0) s0 = t; else s1 = t; ns++; }
    }
    if (ns !== 2) return false;
    const c = opposite(s0, a, b), d = opposite(s1, a, b);
    if (c === d || c < 0 || d < 0) return false;
    if (vt[c].length <= 3 || vt[d].length <= 3) return false;
    // link condition
    stamp++;
    for (const t of vt[a]) for (let k = 0; k < 3; k++) markA[tri[t * 3 + k]] = stamp;
    let common = 0;
    for (const t of vt[b]) {
      for (let k = 0; k < 3; k++) {
        const n = tri[t * 3 + k];
        if (n === a || n === b || markB[n] === stamp) continue;
        markB[n] = stamp;
        if (markA[n] === stamp) common++;
      }
    }
    if (common !== 2) return false;
    // geometric checks on all surviving triangles around a and b
    if (!checkFan(a, b, s0, s1, px, py, pz)) return false;
    if (!checkFan(b, a, s0, s1, px, py, pz)) return false;

    // ---- perform: b -> a
    for (const s of [s0, s1]) {
      talive[s] = 0;
      for (let k = 0; k < 3; k++) {
        const v = tri[s * 3 + k];
        if (v === b) continue;
        const arr = vt[v], i = arr.indexOf(s);
        if (i >= 0) { arr[i] = arr[arr.length - 1]; arr.pop(); }
      }
    }
    for (const t of vt[b]) {
      if (!talive[t]) continue;
      for (let k = 0; k < 3; k++) if (tri[t * 3 + k] === b) tri[t * 3 + k] = a;
      vt[a].push(t);
    }
    vt[b] = [];
    vdead[b] = 1;
    // attributes
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const dx = pos[b * 3] - ax, dy = pos[b * 3 + 1] - ay, dz = pos[b * 3 + 2] - az;
    const l2 = dx * dx + dy * dy + dz * dz;
    let s = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / l2 : 0.5;
    s = s < 0 ? 0 : s > 1 ? 1 : s;
    if (col) for (let k = 0; k < 3; k++) col[a * 3 + k] += (col[b * 3 + k] - col[a * 3 + k]) * s;
    if (pid && s > 0.5) pid[a] = pid[b];
    if (wt && wt[b] > wt[a]) wt[a] = wt[b];
    pos[a * 3] = px; pos[a * 3 + 1] = py; pos[a * 3 + 2] = pz;
    for (let m = 0; m < 10; m++) Q[a * 10 + m] += Q[b * 10 + m];
    ver[a]++; ver[b]++;
    return true;
  }

  function opposite(t, a, b) {
    for (let k = 0; k < 3; k++) { const v = tri[t * 3 + k]; if (v !== a && v !== b) return v; }
    return -1;
  }

  // every triangle of `v` except the two shared ones, with v moved to p
  function checkFan(v, other, s0, s1, px, py, pz) {
    for (const t of vt[v]) {
      if (t === s0 || t === s1) continue;
      const o = t * 3;
      const k = tri[o] === v ? 0 : tri[o + 1] === v ? 1 : 2;
      const i1 = tri[o + (k + 1) % 3] * 3, i2 = tri[o + (k + 2) % 3] * 3, i0 = v * 3;
      // old normal
      const ux = pos[i1] - pos[i0], uy = pos[i1 + 1] - pos[i0 + 1], uz = pos[i1 + 2] - pos[i0 + 2];
      const wx = pos[i2] - pos[i0], wy = pos[i2 + 1] - pos[i0 + 1], wz = pos[i2 + 2] - pos[i0 + 2];
      const n0x = uy * wz - uz * wy, n0y = uz * wx - ux * wz, n0z = ux * wy - uy * wx;
      // new normal
      const Ux = pos[i1] - px, Uy = pos[i1 + 1] - py, Uz = pos[i1 + 2] - pz;
      const Wx = pos[i2] - px, Wy = pos[i2 + 1] - py, Wz = pos[i2 + 2] - pz;
      const n1x = Uy * Wz - Uz * Wy, n1y = Uz * Wx - Ux * Wz, n1z = Ux * Wy - Uy * Wx;
      const l0 = Math.hypot(n0x, n0y, n0z), l1 = Math.hypot(n1x, n1y, n1z);
      if (!(l1 > 0)) return false;
      if (l0 > 0 && (n0x * n1x + n0y * n1y + n0z * n1z) < MIN_COS * l0 * l1) return false;
      // sliver check: 4*sqrt(3)*area / sum(edge^2) in (0,1]
      const e1 = Ux * Ux + Uy * Uy + Uz * Uz, e2 = Wx * Wx + Wy * Wy + Wz * Wz;
      const vx = pos[i2] - pos[i1], vy = pos[i2 + 1] - pos[i1 + 1], vz = pos[i2 + 2] - pos[i1 + 2];
      const e3 = vx * vx + vy * vy + vz * vz;
      const qual = (3.4641016 * l1) / (e1 + e2 + e3);
      if (qual < MIN_QUALITY) {
        // allow if it was already that bad (don't block on pre-existing slivers)
        const qOld = (3.4641016 * l0) / (ux * ux + uy * uy + uz * uz + wx * wx + wy * wy + wz * wz + e3);
        if (qual < qOld * 0.999) return false;
      }
    }
    return true;
  }

  function finish() {
    const remap = new Int32Array(V).fill(-1);
    let nv = 0, nt = 0;
    for (let t = 0; t < T; t++) if (talive[t]) nt++;
    const ind = new Uint32Array(nt * 3);
    let w = 0;
    for (let t = 0; t < T; t++) {
      if (!talive[t]) continue;
      for (let k = 0; k < 3; k++) {
        const v = tri[t * 3 + k];
        if (remap[v] < 0) remap[v] = nv++;
        ind[w++] = remap[v];
      }
    }
    const out = { positions: new Float32Array(nv * 3), indices: ind };
    if (col) out.colors = new Float32Array(nv * 3);
    if (pid) out.partIds = new Uint16Array(nv);
    for (let v = 0; v < V; v++) {
      const r = remap[v];
      if (r < 0) continue;
      out.positions[r * 3] = pos[v * 3]; out.positions[r * 3 + 1] = pos[v * 3 + 1]; out.positions[r * 3 + 2] = pos[v * 3 + 2];
      if (col) { out.colors[r * 3] = col[v * 3]; out.colors[r * 3 + 1] = col[v * 3 + 1]; out.colors[r * 3 + 2] = col[v * 3 + 2]; }
      if (pid) out.partIds[r] = pid[v];
    }
    if (mesh.name) out.name = mesh.name;
    computeNormals(out);
    return out;
  }
}

class Heap {
  constructor() {
    this.cap = 1024; this.n = 0; this.size = 0;
    this.alloc(this.cap);
    this.h = new Int32Array(this.cap);
  }
  alloc(cap) {
    const grow = (A, old) => { const x = new A(cap); if (old) x.set(old); return x; };
    this.cost = grow(Float64Array, this.cost);
    this.ea = grow(Int32Array, this.ea); this.eb = grow(Int32Array, this.eb);
    this.va = grow(Int32Array, this.va); this.vb = grow(Int32Array, this.vb);
    this.px = grow(Float64Array, this.px); this.py = grow(Float64Array, this.py); this.pz = grow(Float64Array, this.pz);
  }
  push(cost, a, b, va, vb, px, py, pz) {
    if (this.n === this.cap) {
      this.cap *= 2; this.alloc(this.cap);
      const nh = new Int32Array(this.cap); nh.set(this.h); this.h = nh;
    }
    // entry slots are never reused; compact when the slot array is mostly garbage
    const e = this.n++;
    this.cost[e] = cost; this.ea[e] = a; this.eb[e] = b; this.va[e] = va; this.vb[e] = vb;
    this.px[e] = px; this.py[e] = py; this.pz[e] = pz;
    const h = this.h, c = this.cost;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (c[h[p]] <= cost) break;
      h[i] = h[p]; i = p;
    }
    h[i] = e;
  }
  pop() {
    const h = this.h, c = this.cost;
    const top = h[0];
    const last = h[--this.size];
    let i = 0;
    const n = this.size;
    if (n > 0) {
      const lc = c[last];
      for (;;) {
        let l = 2 * i + 1;
        if (l >= n) break;
        if (l + 1 < n && c[h[l + 1]] < c[h[l]]) l++;
        if (c[h[l]] >= lc) break;
        h[i] = h[l]; i = l;
      }
      h[i] = last;
    }
    return top;
  }
}
