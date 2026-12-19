// Two-level Surface Nets: a coarse grid with nested fine grids ("detail regions").
//
// A region is a box of whole coarse cells [lo, hi] (coarse lattice indices, lo < hi per axis) with
// its own fine lattice of R x R x R sub-cells per coarse cell, aligned so every coarse lattice point
// in the box is also a fine lattice point. Leaves are the fine cells inside regions and the coarse
// cells outside them. Surface Nets generalised to these leaves (a dual method, so watertight by
// construction, no stitching):
//   - minimal edges = fine edges of the regions (including the ones lying on a region's boundary)
//     plus the coarse edges that are not in any region's closed box;
//   - one vertex per leaf touching a sign-changing minimal edge, at the mean of those crossings
//     (a coarse cell next to a region can get a vertex from fine edges on its faces even when its
//     8 corners agree);
//   - one polygon per sign-changing minimal edge through the leaves around it: 4 coarse cells for
//     a coarse edge; for a fine edge the 4 fine-sized cells around it, each mapped to the leaf that
//     contains it, consecutive repeats removed (3 leaves on a region face, 4 elsewhere).
//
// The mesh is edge-manifold when every face between two leaves has at most 2 sign-changing minimal
// edges on its border. The caller (merge.js) prepares the fields so that holds:
//   - the coarse field went through prepareField (border outside, coarse checkerboards fixed);
//   - on the region boundary the fine field IS the coarse field's trilinear interpolant, so along a
//     coarse edge on the boundary the fine samples are monotone (<= 1 sign change, none when the
//     ends agree) and a coarse/coarse face sees the same changes as without the region;
//   - fine checkerboards are fixed by fixFineCheckerboards, which never changes a coarse lattice
//     point and never breaks that monotonicity.
// Regions must be at least 3 coarse cells apart on some axis (merge.js merges closer ones), so a
// coarse cell borders at most one region. isClosedOriented() is the safety net: merge.js falls back
// to the uniform coarse extraction if the result is not a closed, consistently oriented surface.

import { hash01 } from './util.js';

const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
const CX = [0, 1, 0, 1, 0, 1, 0, 1], CY = [0, 0, 1, 1, 0, 0, 1, 1], CZ = [0, 0, 0, 0, 1, 1, 1, 1];
// cells around an edge along axis a, as offsets on the two other axes, in the uniform extractor's order
const RING = [
  [[0, -1, -1], [0, 0, -1], [0, 0, 0], [0, -1, 0]],   // x-edge: (dy, dz)
  [[-1, 0, -1], [-1, 0, 0], [0, 0, 0], [0, 0, -1]],   // y-edge: (dx, dz)
  [[-1, -1, 0], [0, -1, 0], [0, 0, 0], [-1, 0, 0]],   // z-edge: (dx, dy)
];

/** Fine lattice dims of a region. */
export function regionDims(r) {
  return [0, 1, 2].map((k) => r.R * (r.hi[k] - r.lo[k]) + 1);
}

/**
 * Resolve checkerboard faces of a region's fine field by moving an outside corner inside, without
 * ever changing a coarse lattice point or making a coarse edge on the region boundary change sign
 * more than once (see the header). Returns the number of faces that could not be fixed (0 in
 * practice: one of the two candidates is always allowed when R >= 2).
 */
export function fixFineCheckerboards(f, inside, fd, R, tiny) {
  const [nx, ny, nz] = fd;
  const sxy = nx * ny;
  const max = [nx - 1, ny - 1, nz - 1];
  const strides = [1, nx, sxy];
  const faceAxes = [[1, 2], [0, 2], [0, 1]]; // normal x: spans y,z ...
  const P = [0, 0, 0];
  let stuck = 0;
  // may point p (coords in P) be moved inside? ax = face normal (u, v its axes); du / dv = step from p
  // to the face's other corner along u / v
  const allowed = (pIdx, ax, faceU, faceV, du, dv) => {
    let nonLat = 0, d = -1, onB = false;
    for (let k = 0; k < 3; k++) {
      if (P[k] % R !== 0) { nonLat++; d = k; }
      if (P[k] === 0 || P[k] === max[k]) onB = true;
    }
    if (nonLat === 0) return false;          // coarse lattice point: shared with the coarse grid
    if (!onB || nonLat >= 2) return true;    // not on a boundary coarse edge
    // on the boundary coarse edge along d: its neighbour along d in this face must be inside
    if (d === ax) return false;
    const step = d === faceU ? du : dv;      // direction towards the face's other corner along d
    return inside[pIdx + step * strides[d]] === 1;
  };
  for (let pass = 0; pass < 64; pass++) {
    let changed = 0;
    stuck = 0;
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        let g = nx * (j + ny * k);
        for (let i = 0; i < nx; i++, g++) {
          for (let ax = 0; ax < 3; ax++) {
            const [u, v] = faceAxes[ax];
            if ((u === 0 ? i : u === 1 ? j : k) >= max[u] || (v === 0 ? i : v === 1 ? j : k) >= max[v]) continue;
            const s1 = strides[u], s2 = strides[v];
            const a = inside[g], b = inside[g + s1], cc = inside[g + s2], dd = inside[g + s1 + s2];
            if (!(a === dd && b === cc && a !== b)) continue;
            // outside diagonal: (g, g+s1+s2) when a is outside, else (g+s1, g+s2)
            let cand;
            if (!a) cand = [[g, 0, 0, +1, +1], [g + s1 + s2, 1, 1, -1, -1]];
            else cand = [[g + s1, 1, 0, -1, +1], [g + s2, 0, 1, +1, -1]];
            // [index, offset u, offset v, step along u to the face's other corner, step along v]
            let pick = -1, best = Infinity;
            for (const [idx, ou, ov, du, dv] of cand) {
              P[0] = i; P[1] = j; P[2] = k; P[u] += ou; P[v] += ov;
              if (!allowed(idx, ax, u, v, du, dv)) continue;
              if (f[idx] < best) { best = f[idx]; pick = idx; }
            }
            if (pick < 0) { stuck++; continue; }
            f[pick] = -tiny; inside[pick] = 1; changed++;
          }
        }
      }
    }
    if (!changed) break;
  }
  return stuck;
}

/**
 * @param {{f: Float32Array, inside: Uint8Array}} coarse prepared coarse field (prepareField)
 * @param {{origin:number[], dims:number[], cell:number}} grid coarse grid
 * @param {Array<{lo:number[], hi:number[], R:number, f:Float32Array, inside:Uint8Array}>} regions
 * @returns {{positions: Float32Array, indices: Uint32Array, level: Int16Array, ok: boolean}}
 *          level[v] = -1 for a vertex of a coarse cell, else the region index
 */
export function extractTwoLevel(coarse, grid, regions) {
  const nx = grid.dims[0] | 0, ny = grid.dims[1] | 0, nz = grid.dims[2] | 0;
  const cell = +grid.cell;
  const o = grid.origin;
  const sxy = nx * ny;
  const cnx = nx - 1, cny = ny - 1, cnz = nz - 1;
  const { f, inside } = coarse;
  let ok = true;

  // ---- per-region constants
  const regs = regions.map((r) => {
    const fd = regionDims(r);
    return {
      ...r, fd, fsxy: fd[0] * fd[1], fcell: cell / r.R,
      forigin: [0, 1, 2].map((k) => o[k] + r.lo[k] * cell),
      vmap: new Int32Array((fd[0] - 1) * (fd[1] - 1) * (fd[2] - 1)).fill(-1),
    };
  });

  // ---- coarse cube flags: 0 = ordinary leaf, 1 = inside a region (not a leaf), 2 = leaf next to a region
  const flag = new Uint8Array(cnx * cny * cnz);
  const owner = new Map(); // transition cube -> region index
  regs.forEach((r, ri) => {
    const a = [0, 1, 2].map((k) => Math.max(0, r.lo[k] - 1));
    const b = [Math.min(cnx - 1, r.hi[0]), Math.min(cny - 1, r.hi[1]), Math.min(cnz - 1, r.hi[2])];
    for (let k = a[2]; k <= b[2]; k++) for (let j = a[1]; j <= b[1]; j++) for (let i = a[0]; i <= b[0]; i++) {
      const c = i + cnx * (j + cny * k);
      const inR = i >= r.lo[0] && i < r.hi[0] && j >= r.lo[1] && j < r.hi[1] && k >= r.lo[2] && k < r.hi[2];
      if (inR) flag[c] = 1;
      else if (flag[c] !== 1) { flag[c] = 2; owner.set(c, ri); }
    }
  });
  const inBox = (r, i, j, k) => i >= r.lo[0] && i <= r.hi[0] && j >= r.lo[1] && j <= r.hi[1] && k >= r.lo[2] && k <= r.hi[2];

  // ---- vertices
  const vmap = new Int32Array(cnx * cny * cnz).fill(-1);
  let pcap = 1 << 14, pos = new Float32Array(pcap * 3), lev = new Int16Array(pcap), V = 0;
  const pushV = (x, y, z, l) => {
    if (V === pcap) {
      pcap *= 2;
      const np = new Float32Array(pcap * 3); np.set(pos); pos = np;
      const nl = new Int16Array(pcap); nl.set(lev); lev = nl;
    }
    pos[V * 3] = x; pos[V * 3 + 1] = y; pos[V * 3 + 2] = z; lev[V] = l;
    return V++;
  };
  const co = [0, 1, nx, nx + 1, sxy, sxy + 1, sxy + nx, sxy + nx + 1];
  const fv = new Float64Array(8);
  const acc = [0, 0, 0, 0]; // sx, sy, sz (world), n

  // crossing on the fine edge between fine points (A along axis d, A + e_d) of region r
  const fineCross = (r, A, d) => {
    const ia = A[0] + r.fd[0] * (A[1] + r.fd[1] * A[2]);
    const ib = ia + (d === 0 ? 1 : d === 1 ? r.fd[0] : r.fsxy);
    if (r.inside[ia] === r.inside[ib]) return;
    const fa = r.f[ia], fb = r.f[ib];
    let t = fa / (fa - fb);
    if (!(t >= 0)) t = 0; else if (t > 1) t = 1;
    acc[0] += r.forigin[0] + (A[0] + (d === 0 ? t : 0)) * r.fcell;
    acc[1] += r.forigin[1] + (A[1] + (d === 1 ? t : 0)) * r.fcell;
    acc[2] += r.forigin[2] + (A[2] + (d === 2 ? t : 0)) * r.fcell;
    acc[3]++;
  };
  const transitionVertex = (i, j, k, r) => {
    acc[0] = acc[1] = acc[2] = acc[3] = 0;
    const g = i + nx * (j + ny * k);
    const R = r.R;
    // 12 coarse edges: subdivided when on the region boundary
    for (let e = 0; e < 12; e++) {
      const a = EDGES[e][0], b = EDGES[e][1];
      const ai = i + CX[a], aj = j + CY[a], ak = k + CZ[a];
      const bi = i + CX[b], bj = j + CY[b], bk = k + CZ[b];
      if (inBox(r, ai, aj, ak) && inBox(r, bi, bj, bk)) {
        const d = bi !== ai ? 0 : bj !== aj ? 1 : 2;
        const A = [(ai - r.lo[0]) * R, (aj - r.lo[1]) * R, (ak - r.lo[2]) * R];
        for (let s = 0; s < R; s++) { fineCross(r, A, d); A[d]++; }
        continue;
      }
      const ga = g + co[a], gb = g + co[b];
      if (inside[ga] === inside[gb]) continue;
      const fa = f[ga], fb = f[gb];
      let t = fa / (fa - fb);
      if (!(t >= 0)) t = 0; else if (t > 1) t = 1;
      acc[0] += o[0] + (ai + (bi - ai) * t) * cell;
      acc[1] += o[1] + (aj + (bj - aj) * t) * cell;
      acc[2] += o[2] + (ak + (bk - ak) * t) * cell;
      acc[3]++;
    }
    // faces lying on the region boundary: the fine edges inside the face
    for (let n = 0; n < 3; n++) {
      const u = (n + 1) % 3, v = (n + 2) % 3;
      for (let side = 0; side < 2; side++) {
        const p = [i, j, k]; p[n] += side;
        const q = p.slice(); q[u]++; q[v]++;
        if (!inBox(r, p[0], p[1], p[2]) || !inBox(r, q[0], q[1], q[2])) continue;
        const B = [(p[0] - r.lo[0]) * R, (p[1] - r.lo[1]) * R, (p[2] - r.lo[2]) * R];
        const A = [0, 0, 0];
        for (let V2 = 1; V2 < R; V2++) for (let U = 0; U < R; U++) { // edges along u, interior lines
          A[0] = B[0]; A[1] = B[1]; A[2] = B[2]; A[u] += U; A[v] += V2;
          fineCross(r, A, u);
        }
        for (let U = 1; U < R; U++) for (let V2 = 0; V2 < R; V2++) { // edges along v
          A[0] = B[0]; A[1] = B[1]; A[2] = B[2]; A[u] += U; A[v] += V2;
          fineCross(r, A, v);
        }
      }
    }
    if (!acc[3]) return -1;
    return pushV(acc[0] / acc[3], acc[1] / acc[3], acc[2] / acc[3], -1);
  };

  for (let k = 0; k < cnz; k++) {
    for (let j = 0; j < cny; j++) {
      let g = nx * (j + ny * k);
      let cidx = cnx * (j + cny * k);
      for (let i = 0; i < cnx; i++, g++, cidx++) {
        const fl = flag[cidx];
        if (fl === 1) continue;
        if (fl === 2) {
          const vi = transitionVertex(i, j, k, regs[owner.get(cidx)]);
          if (vi >= 0) vmap[cidx] = vi;
          continue;
        }
        let mask = 0;
        for (let c = 0; c < 8; c++) if (inside[g + co[c]]) mask |= 1 << c;
        if (mask === 0 || mask === 255) continue;
        for (let c = 0; c < 8; c++) fv[c] = f[g + co[c]];
        let sx = 0, sy = 0, sz = 0, n = 0;
        for (let e = 0; e < 12; e++) {
          const a = EDGES[e][0], b = EDGES[e][1];
          if (((mask >> a) & 1) === ((mask >> b) & 1)) continue;
          const fa = fv[a], fb = fv[b];
          let t = fa / (fa - fb);
          if (!(t >= 0)) t = 0; else if (t > 1) t = 1;
          sx += CX[a] + (CX[b] - CX[a]) * t;
          sy += CY[a] + (CY[b] - CY[a]) * t;
          sz += CZ[a] + (CZ[b] - CZ[a]) * t;
          n++;
        }
        vmap[cidx] = pushV(o[0] + (i + sx / n) * cell, o[1] + (j + sy / n) * cell, o[2] + (k + sz / n) * cell, -1);
      }
    }
  }
  // fine cells
  regs.forEach((r, ri) => {
    const [fx, fy, fz] = r.fd;
    const fsxy = r.fsxy;
    const fco = [0, 1, fx, fx + 1, fsxy, fsxy + 1, fsxy + fx, fsxy + fx + 1];
    const cfx = fx - 1, cfy = fy - 1;
    for (let k = 0; k < fz - 1; k++) {
      for (let j = 0; j < fy - 1; j++) {
        let g = fx * (j + fy * k);
        let cidx = cfx * (j + cfy * k);
        for (let i = 0; i < fx - 1; i++, g++, cidx++) {
          let mask = 0;
          for (let c = 0; c < 8; c++) if (r.inside[g + fco[c]]) mask |= 1 << c;
          if (mask === 0 || mask === 255) continue;
          for (let c = 0; c < 8; c++) fv[c] = r.f[g + fco[c]];
          let sx = 0, sy = 0, sz = 0, n = 0;
          for (let e = 0; e < 12; e++) {
            const a = EDGES[e][0], b = EDGES[e][1];
            if (((mask >> a) & 1) === ((mask >> b) & 1)) continue;
            const fa = fv[a], fb = fv[b];
            let t = fa / (fa - fb);
            if (!(t >= 0)) t = 0; else if (t > 1) t = 1;
            sx += CX[a] + (CX[b] - CX[a]) * t;
            sy += CY[a] + (CY[b] - CY[a]) * t;
            sz += CZ[a] + (CZ[b] - CZ[a]) * t;
            n++;
          }
          r.vmap[cidx] = pushV(r.forigin[0] + (i + sx / n) * r.fcell, r.forigin[1] + (j + sy / n) * r.fcell, r.forigin[2] + (k + sz / n) * r.fcell, ri);
        }
      }
    }
  });

  // ---- polygons
  let icap = 1 << 15, ind = new Uint32Array(icap), I = 0;
  const grow = () => { icap *= 2; const ni = new Uint32Array(icap); ni.set(ind); ind = ni; };
  const quad = (q0, q1, q2, q3, flip, h) => {
    if (I + 6 > icap) grow();
    if (flip) { const t = q1; q1 = q3; q3 = t; }
    const d02 = dist2(pos, q0, q2), d13 = dist2(pos, q1, q3);
    let use02;
    if (d02 < d13 * 0.6) use02 = true;
    else if (d13 < d02 * 0.6) use02 = false;
    else use02 = h < 0.5;
    if (use02) {
      ind[I++] = q0; ind[I++] = q1; ind[I++] = q2;
      ind[I++] = q0; ind[I++] = q2; ind[I++] = q3;
    } else {
      ind[I++] = q0; ind[I++] = q1; ind[I++] = q3;
      ind[I++] = q1; ind[I++] = q2; ind[I++] = q3;
    }
  };
  const tri = (q0, q1, q2, flip) => {
    if (I + 3 > icap) grow();
    ind[I++] = q0;
    if (flip) { ind[I++] = q2; ind[I++] = q1; } else { ind[I++] = q1; ind[I++] = q2; }
  };
  const cube = (i, j, k) => (i < 0 || j < 0 || k < 0 || i >= cnx || j >= cny || k >= cnz ? -1 : vmap[i + cnx * (j + cny * k)]);
  const edgeInRegion = (i, j, k, a) => {
    for (const r of regs) {
      if (!inBox(r, i, j, k)) continue;
      if (inBox(r, i + (a === 0), j + (a === 1), k + (a === 2))) return true;
    }
    return false;
  };
  // coarse minimal edges
  for (let k = 0; k < nz; k++) {
    const kin = k >= 1 && k < nz - 1;
    for (let j = 0; j < ny; j++) {
      const jin = j >= 1 && j < ny - 1;
      if (!kin && !jin) continue;
      for (let i = 0; i < nx; i++) {
        const iin = i >= 1 && i < nx - 1;
        const g = i + nx * (j + ny * k);
        const s0 = inside[g];
        if (jin && kin && i < nx - 1 && s0 !== inside[g + 1] && !edgeInRegion(i, j, k, 0)) {
          const q = [cube(i, j - 1, k - 1), cube(i, j, k - 1), cube(i, j, k), cube(i, j - 1, k)];
          if (q.includes(-1)) ok = false; else quad(q[0], q[1], q[2], q[3], !s0, hash01(g * 3));
        }
        if (iin && kin && j < ny - 1 && s0 !== inside[g + nx] && !edgeInRegion(i, j, k, 1)) {
          const q = [cube(i - 1, j, k - 1), cube(i - 1, j, k), cube(i, j, k), cube(i, j, k - 1)];
          if (q.includes(-1)) ok = false; else quad(q[0], q[1], q[2], q[3], !s0, hash01(g * 3 + 1));
        }
        if (iin && jin && k < nz - 1 && s0 !== inside[g + sxy] && !edgeInRegion(i, j, k, 2)) {
          const q = [cube(i - 1, j - 1, k), cube(i, j - 1, k), cube(i, j, k), cube(i - 1, j, k)];
          if (q.includes(-1)) ok = false; else quad(q[0], q[1], q[2], q[3], !s0, hash01(g * 3 + 2));
        }
      }
    }
  }
  // fine minimal edges
  const q = [0, 0, 0, 0], L = [0, 0, 0, 0];
  regs.forEach((r, ri) => {
    const [fx, fy, fz] = r.fd;
    const R = r.R;
    const cfx = fx - 1, cfy = fy - 1, cfz = fz - 1;
    const leaf = (ci, cj, ck) => {
      if (ci >= 0 && cj >= 0 && ck >= 0 && ci < cfx && cj < cfy && ck < cfz) return r.vmap[ci + cfx * (cj + cfy * ck)];
      return cube(r.lo[0] + Math.floor(ci / R), r.lo[1] + Math.floor(cj / R), r.lo[2] + Math.floor(ck / R));
    };
    const hseed = Math.imul(ri + 1, 0x2545f491);
    const st = [1, fx, r.fsxy];
    for (let k = 0; k < fz; k++) {
      for (let j = 0; j < fy; j++) {
        let g = fx * (j + fy * k);
        for (let i = 0; i < fx; i++, g++) {
          const s0 = r.inside[g];
          for (let a = 0; a < 3; a++) {
            if ((a === 0 ? i : a === 1 ? j : k) >= r.fd[a] - 1) continue;
            if (s0 === r.inside[g + st[a]]) continue;
            const ring = RING[a];
            for (let m = 0; m < 4; m++) q[m] = leaf(i + ring[m][0], j + ring[m][1], k + ring[m][2]);
            if (q[0] < 0 || q[1] < 0 || q[2] < 0 || q[3] < 0) { ok = false; continue; }
            let n = 0;
            for (let m = 0; m < 4; m++) if (n === 0 || L[n - 1] !== q[m]) L[n++] = q[m];
            if (n > 1 && L[0] === L[n - 1]) n--;
            if (n === 4) quad(L[0], L[1], L[2], L[3], !s0, hash01((g * 3 + a) ^ hseed));
            else if (n === 3) tri(L[0], L[1], L[2], !s0);
            else ok = false;
          }
        }
      }
    }
  });

  return { positions: pos.slice(0, V * 3), indices: ind.slice(0, I), level: lev.slice(0, V), ok };
}

function dist2(p, a, b) {
  const dx = p[a * 3] - p[b * 3], dy = p[a * 3 + 1] - p[b * 3 + 1], dz = p[a * 3 + 2] - p[b * 3 + 2];
  return dx * dx + dy * dy + dz * dz;
}

/**
 * True when every directed edge of the triangle soup occurs exactly once and its reverse exactly
 * once (closed, consistently oriented, edge-manifold) and no triangle repeats a vertex.
 */
export function isClosedOriented(indices, V) {
  const T = Math.floor(indices.length / 3);
  if (!T) return false;
  const keys = new Float64Array(T * 3);
  for (let t = 0; t < T; t++) {
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    if (a === b || b === c || a === c || a >= V || b >= V || c >= V) return false;
    keys[t * 3] = a * V + b; keys[t * 3 + 1] = b * V + c; keys[t * 3 + 2] = c * V + a;
  }
  keys.sort();
  for (let i = 1; i < keys.length; i++) if (keys[i] === keys[i - 1]) return false;
  for (let i = 0; i < keys.length; i++) {
    const a = Math.floor(keys[i] / V), b = keys[i] - a * V;
    const rev = b * V + a;
    let lo = 0, hi = keys.length - 1, found = false;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const x = keys[mid];
      if (x === rev) { found = true; break; }
      if (x < rev) lo = mid + 1; else hi = mid - 1;
    }
    if (!found) return false;
  }
  return true;
}
