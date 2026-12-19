// Naive Surface Nets isosurface extraction (Gibson '98 / "SurfaceNets" style).
//
// One vertex per grid cube that straddles the surface (mean of the edge crossings), one quad
// per sign-changing grid edge connecting the 4 cubes around it. Quads are split along a
// hash-chosen diagonal (unless one diagonal is clearly better) for a slightly irregular look.
//
// Guarantees a closed, edge-manifold mesh:
//   - the field is forced positive on the grid border, so no sign change touches the border;
//   - ambiguous "checkerboard" faces (which would make a dual edge shared by 4 quads) are
//     resolved first by moving the smallest outside corner inside (joins rather than splits).
// Non-manifold *vertices* (pinch points) can still occur; decimation locks them.

import { hash01 } from './util.js';

/**
 * @param {Float32Array} sdf  negative inside, index i + nx*(j + ny*k)
 * @param {{origin:number[], dims:number[], cell:number}} grid
 * @returns {Mesh} positions (world), indices (CCW outward), normals not set
 */
export function extractSurface(sdf, grid) {
  const res = extractSurfaceInternal(sdf, grid);
  return { positions: res.positions, indices: res.indices };
}

export function extractSurfaceInternal(sdf, grid) {
  const empty = { positions: new Float32Array(0), indices: new Uint32Array(0) };
  const prep = prepareField(sdf, grid);
  if (!prep) return empty;
  const { f, inside } = prep;
  const nx = grid.dims[0] | 0, ny = grid.dims[1] | 0, nz = grid.dims[2] | 0;
  const cell = +grid.cell;
  const o = grid.origin || [0, 0, 0];
  const sxy = nx * ny;

  // ---- vertices: one per straddling cube
  const cnx = nx - 1, cny = ny - 1, cnz = nz - 1;
  const vmap = new Int32Array(cnx * cny * cnz).fill(-1);
  let pcap = 1 << 14, pos = new Float32Array(pcap * 3), V = 0;
  // corner offsets in grid index space and their (dx,dy,dz)
  const co = [0, 1, nx, nx + 1, sxy, sxy + 1, sxy + nx, sxy + nx + 1];
  const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  const cx = [0, 1, 0, 1, 0, 1, 0, 1], cy = [0, 0, 1, 1, 0, 0, 1, 1], cz = [0, 0, 0, 0, 1, 1, 1, 1];
  const fv = new Float64Array(8);
  for (let k = 0; k < cnz; k++) {
    for (let j = 0; j < cny; j++) {
      let g = nx * (j + ny * k);
      let cidx = cnx * (j + cny * k);
      for (let i = 0; i < cnx; i++, g++, cidx++) {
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
          sx += cx[a] + (cx[b] - cx[a]) * t;
          sy += cy[a] + (cy[b] - cy[a]) * t;
          sz += cz[a] + (cz[b] - cz[a]) * t;
          n++;
        }
        if (V === pcap) { pcap *= 2; const np = new Float32Array(pcap * 3); np.set(pos); pos = np; }
        pos[V * 3] = o[0] + (i + sx / n) * cell;
        pos[V * 3 + 1] = o[1] + (j + sy / n) * cell;
        pos[V * 3 + 2] = o[2] + (k + sz / n) * cell;
        vmap[cidx] = V++;
      }
    }
  }

  // ---- quads
  let icap = 1 << 15, ind = new Uint32Array(icap), I = 0;
  const cubeIdx = (i, j, k) => i + cnx * (j + cny * k);
  const quad = (q0, q1, q2, q3, flip, h) => {
    if (I + 6 > icap) { icap *= 2; const ni = new Uint32Array(icap); ni.set(ind); ind = ni; }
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
  for (let k = 0; k < nz; k++) {
    const kin = k >= 1 && k < nz - 1;
    for (let j = 0; j < ny; j++) {
      const jin = j >= 1 && j < ny - 1;
      if (!kin && !jin) continue;
      for (let i = 0; i < nx; i++) {
        const iin = i >= 1 && i < nx - 1;
        const g = i + nx * (j + ny * k);
        const s0 = inside[g];
        // x-edge (i,j,k)-(i+1,j,k): cubes in (y,z) around it, outward +x if low end inside
        if (jin && kin && i < nx - 1 && s0 !== inside[g + 1]) {
          quad(vmap[cubeIdx(i, j - 1, k - 1)], vmap[cubeIdx(i, j, k - 1)], vmap[cubeIdx(i, j, k)], vmap[cubeIdx(i, j - 1, k)],
            !s0, hash01(g * 3));
        }
        if (iin && kin && j < ny - 1 && s0 !== inside[g + nx]) {
          // y-edge: cyclic (z,x) plane
          quad(vmap[cubeIdx(i - 1, j, k - 1)], vmap[cubeIdx(i - 1, j, k)], vmap[cubeIdx(i, j, k)], vmap[cubeIdx(i, j, k - 1)],
            !s0, hash01(g * 3 + 1));
        }
        if (iin && jin && k < nz - 1 && s0 !== inside[g + sxy]) {
          quad(vmap[cubeIdx(i - 1, j - 1, k)], vmap[cubeIdx(i, j - 1, k)], vmap[cubeIdx(i, j, k)], vmap[cubeIdx(i - 1, j, k)],
            !s0, hash01(g * 3 + 2));
        }
      }
    }
  }
  return { positions: pos.slice(0, V * 3), indices: ind.slice(0, I), field: f };
}

/**
 * Working copy of the field for extraction: NaN -> outside, the grid border forced outside (so no
 * sign change touches it), ambiguous checkerboard faces resolved (fixCheckerboards).
 * @returns {{f: Float32Array, inside: Uint8Array} | null} null for an invalid grid or no inside cell
 */
export function prepareField(sdf, grid) {
  if (!sdf || !grid || !grid.dims) return null;
  const nx = grid.dims[0] | 0, ny = grid.dims[1] | 0, nz = grid.dims[2] | 0;
  const N = nx * ny * nz;
  const cell = +grid.cell;
  if (nx < 3 || ny < 3 || nz < 3 || sdf.length < N || !(cell > 0)) return null;
  const f = new Float32Array(N);
  const inside = new Uint8Array(N);
  const tiny = 1e-6 * cell;
  let any = false;
  for (let k = 0; k < nz; k++) {
    const bk = k === 0 || k === nz - 1;
    for (let j = 0; j < ny; j++) {
      const bj = bk || j === 0 || j === ny - 1;
      let idx = nx * (j + ny * k);
      for (let i = 0; i < nx; i++, idx++) {
        let v = sdf[idx];
        if (!(v === v)) v = cell;
        if (bj || i === 0 || i === nx - 1) { if (v <= 0) v = tiny; }
        f[idx] = v;
        if (v < 0) { inside[idx] = 1; any = true; }
      }
    }
  }
  if (!any) return null;

  fixCheckerboards(f, inside, nx, ny, nz, tiny);
  return { f, inside };
}

function dist2(p, a, b) {
  const dx = p[a * 3] - p[b * 3], dy = p[a * 3 + 1] - p[b * 3 + 1], dz = p[a * 3 + 2] - p[b * 3 + 2];
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Resolve faces whose 4 corners alternate in/out/in/out. Repeats until none are left (capped).
 */
export function fixCheckerboards(f, inside, nx, ny, nz, tiny) {
  const sxy = nx * ny;
  // face spanned by axes (s1, s2) at corner g: corners g, g+s1, g+s2, g+s1+s2
  const axes = [[nx, sxy], [1, sxy], [1, nx]]; // normal x, y, z
  for (let pass = 0; pass < 16; pass++) {
    let changed = 0;
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        let g = nx * (j + ny * k);
        for (let i = 0; i < nx; i++, g++) {
          for (let ax = 0; ax < 3; ax++) {
            // bounds: face must fit in grid
            if (ax === 0 && (j >= ny - 1 || k >= nz - 1)) continue;
            if (ax === 1 && (i >= nx - 1 || k >= nz - 1)) continue;
            if (ax === 2 && (i >= nx - 1 || j >= ny - 1)) continue;
            const s1 = axes[ax][0], s2 = axes[ax][1];
            const a = inside[g], b = inside[g + s1], c = inside[g + s2], d = inside[g + s1 + s2];
            if (a === d && b === c && a !== b) {
              // the two outside corners: pick the one closest to the surface and move it inside
              let p0, p1;
              if (a) { p0 = g + s1; p1 = g + s2; } else { p0 = g; p1 = g + s1 + s2; }
              const pick = f[p0] <= f[p1] ? p0 : p1;
              f[pick] = -tiny; inside[pick] = 1; changed++;
            }
          }
        }
      }
    }
    if (!changed) break;
  }
}
