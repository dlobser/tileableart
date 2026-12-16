// Mesh -> signed distance field on a regular grid.
//
// Unsigned distance: exact point-triangle distance, but only in a narrow band around each
// triangle (each triangle is splatted into the grid cells within `band` of its plane and bbox).
// Cells further away keep the clamp value `band`.
//
// Sign: winding number along grid columns, computed for all three axes and combined by
// majority vote. Each triangle is rasterised onto the column grid of the axis with an exact,
// canonical edge-function test (shared edges evaluate bit-identically from both sides with a
// consistent tie rule == symbolic perturbation), so a ray grazing an edge or vertex is counted
// exactly once. Winding (not parity) also tolerates overlapping / self-intersecting shells.

const EMPTY = new Float32Array(0);
const EXACT_BAND = 2.5; // cells around each triangle that get exact distances
const CP = new Float64Array(3); // closest-point scratch written by pointTri2 / pointSeg2

/**
 * @param {Mesh} mesh closed triangle mesh (world space)
 * @param {{origin:number[], dims:number[], cell:number, band?:number}} grid
 *        band (world units, optional, default 4 cells): distances are exact up to this, clamped beyond.
 * @returns {Float32Array} signed distances (negative inside), index i + nx*(j + ny*k)
 */
export function meshToSdf(mesh, grid) {
  if (!grid || !grid.dims) return EMPTY;
  const nx = Math.max(0, grid.dims[0] | 0), ny = Math.max(0, grid.dims[1] | 0), nz = Math.max(0, grid.dims[2] | 0);
  const N = nx * ny * nz;
  const cell = +grid.cell;
  if (!N || !(cell > 0) || !Number.isFinite(cell)) return new Float32Array(N);
  const bandW = grid.band > 0 ? +grid.band : 4 * cell;
  const bandC = Math.max(1, bandW / cell);
  const out = new Float32Array(N).fill(bandC * cell);
  const tris = validTriangles(mesh);
  if (!tris) return out;
  const { G, T } = toGridCoords(mesh, grid, tris);
  const dims = [nx, ny, nz];

  // exact distances in a thin shell, then closest-point propagation out to the full band
  const exactBand = bandC <= EXACT_BAND + 1 ? bandC : EXACT_BAND;
  const dist2 = new Float32Array(N).fill(Infinity);
  const cp = new Float32Array(N * 3);
  splatDistances(G, T, dims, exactBand, dist2, cp);
  if (bandC > exactBand) propagate(dims, dist2, cp, bandC);
  const band2 = bandC * bandC;
  for (let i = 0; i < N; i++) if (!(dist2[i] < band2)) dist2[i] = band2;

  const votes = new Uint8Array(N);
  for (let a = 0; a < 3; a++) windingAxis(G, T, dims, a, votes);

  for (let i = 0; i < N; i++) {
    const d = Math.sqrt(dist2[i]) * cell;
    out[i] = votes[i] >= 2 ? -d : d;
  }
  return out;
}

/** Indices of valid triangles (in range, finite, distinct verts) as Uint32Array triples, or null. */
function validTriangles(mesh) {
  if (!mesh || !mesh.positions || !mesh.indices) return null;
  const p = mesh.positions, idx = mesh.indices;
  const V = Math.floor(p.length / 3);
  const out = new Uint32Array(idx.length - (idx.length % 3));
  let n = 0;
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    if (!(a < V && b < V && c < V) || a === b || b === c || a === c) continue;
    if (!(Number.isFinite(p[a * 3] + p[a * 3 + 1] + p[a * 3 + 2]) &&
          Number.isFinite(p[b * 3] + p[b * 3 + 1] + p[b * 3 + 2]) &&
          Number.isFinite(p[c * 3] + p[c * 3 + 1] + p[c * 3 + 2]))) continue;
    out[n++] = a; out[n++] = b; out[n++] = c;
  }
  return n ? out.subarray(0, n) : null;
}

function toGridCoords(mesh, grid, T) {
  const p = mesh.positions, o = grid.origin || [0, 0, 0], inv = 1 / grid.cell;
  const G = new Float64Array(p.length);
  for (let i = 0; i + 2 < p.length; i += 3) {
    G[i] = (p[i] - o[0]) * inv;
    G[i + 1] = (p[i + 1] - o[1]) * inv;
    G[i + 2] = (p[i + 2] - o[2]) * inv;
  }
  return { G, T };
}

// ---------------------------------------------------------------- unsigned distance band

function splatDistances(G, T, dims, band, dist2, cp) {
  const stride = [1, dims[0], dims[0] * dims[1]];
  const P = new Float64Array(3);
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t] * 3, b = T[t + 1] * 3, c = T[t + 2] * 3;
    const ax = G[a], ay = G[a + 1], az = G[a + 2];
    const bx = G[b], by = G[b + 1], bz = G[b + 2];
    const cx = G[c], cy = G[c + 1], cz = G[c + 2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
    const nl = Math.hypot(nx, ny, nz);
    const lo = [Math.min(ax, bx, cx) - band, Math.min(ay, by, cy) - band, Math.min(az, bz, cz) - band];
    const hi = [Math.max(ax, bx, cx) + band, Math.max(ay, by, cy) + band, Math.max(az, bz, cz) + band];
    const i0 = [0, 0, 0], i1 = [0, 0, 0];
    let skip = false;
    for (let k = 0; k < 3; k++) {
      i0[k] = Math.max(0, Math.ceil(lo[k]));
      i1[k] = Math.min(dims[k] - 1, Math.floor(hi[k]));
      if (i0[k] > i1[k]) skip = true;
    }
    if (skip) continue;
    const scale = Math.abs(abx) + Math.abs(aby) + Math.abs(abz) + Math.abs(acx) + Math.abs(acy) + Math.abs(acz);
    const degenerate = !(nl > 1e-9 * scale * scale) || nl === 0;
    const n = [nx, ny, nz];
    if (!degenerate) {
      // iterate the two minor axes; the dominant normal axis only within the plane slab
      const an = [Math.abs(nx), Math.abs(ny), Math.abs(nz)];
      const d = an[0] >= an[1] ? (an[0] >= an[2] ? 0 : 2) : (an[1] >= an[2] ? 1 : 2);
      const p = (d + 1) % 3, q = (d + 2) % 3;
      const A = [ax, ay, az];
      const nd = n[d], half = band * nl / an[d];
      for (let iq = i0[q]; iq <= i1[q]; iq++) {
        for (let ip = i0[p]; ip <= i1[p]; ip++) {
          const Xd = A[d] - (n[p] * (ip - A[p]) + n[q] * (iq - A[q])) / nd;
          const l0 = Math.max(i0[d], Math.ceil(Xd - half));
          const l1 = Math.min(i1[d], Math.floor(Xd + half));
          if (l0 > l1) continue;
          P[p] = ip; P[q] = iq;
          let idx = ip * stride[p] + iq * stride[q] + l0 * stride[d];
          const sd = stride[d];
          for (let id = l0; id <= l1; id++, idx += sd) {
            P[d] = id;
            const d2 = pointTri2(P[0], P[1], P[2], ax, ay, az, bx, by, bz, cx, cy, cz, abx, aby, abz, acx, acy, acz);
            if (d2 < dist2[idx]) { dist2[idx] = d2; cp[idx * 3] = CP[0]; cp[idx * 3 + 1] = CP[1]; cp[idx * 3 + 2] = CP[2]; }
          }
        }
      }
    } else {
      for (let iz = i0[2]; iz <= i1[2]; iz++) {
        for (let iy = i0[1]; iy <= i1[1]; iy++) {
          let idx = i0[0] + dims[0] * (iy + dims[1] * iz);
          for (let ix = i0[0]; ix <= i1[0]; ix++, idx++) {
            for (let e = 0; e < 3; e++) {
              const d2 = e === 0 ? pointSeg2(ix, iy, iz, ax, ay, az, bx, by, bz)
                : e === 1 ? pointSeg2(ix, iy, iz, bx, by, bz, cx, cy, cz) : pointSeg2(ix, iy, iz, cx, cy, cz, ax, ay, az);
              if (d2 < dist2[idx]) { dist2[idx] = d2; cp[idx * 3] = CP[0]; cp[idx * 3 + 1] = CP[1]; cp[idx * 3 + 2] = CP[2]; }
            }
          }
        }
      }
    }
  }
}

function pointSeg2(px, py, pz, ax, ay, az, bx, by, bz) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const l2 = dx * dx + dy * dy + dz * dz;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  CP[0] = ax + dx * t; CP[1] = ay + dy * t; CP[2] = az + dz * t;
  const ex = CP[0] - px, ey = CP[1] - py, ez = CP[2] - pz;
  return ex * ex + ey * ey + ez * ez;
}

// Ericson, Real-Time Collision Detection 5.1.5. Writes the closest point to CP, returns squared distance.
function pointTri2(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, abx, aby, abz, acx, acy, acz) {
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return setCP(px, py, pz, ax, ay, az);
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return setCP(px, py, pz, bx, by, bz);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return setCP(px, py, pz, ax + v * abx, ay + v * aby, az + v * abz);
  }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return setCP(px, py, pz, cx, cy, cz);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return setCP(px, py, pz, ax + w * acx, ay + w * acy, az + w * acz);
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return setCP(px, py, pz, bx + w * (cx - bx), by + w * (cy - by), bz + w * (cz - bz));
  }
  const den = va + vb + vc;
  if (!(den !== 0)) return setCP(px, py, pz, ax, ay, az);
  const v = vb / den, w = vc / den;
  return setCP(px, py, pz, ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w);
}

function setCP(px, py, pz, qx, qy, qz) {
  CP[0] = qx; CP[1] = qy; CP[2] = qz;
  const ex = qx - px, ey = qy - py, ez = qz - pz;
  return ex * ex + ey * ey + ez * ez;
}

/**
 * Extend the exact shell outwards: two raster sweeps (forward + backward) over the 26-neighbourhood
 * passing each neighbour's closest surface point on and keeping it if it is closer
 * (vector distance propagation). Error is a small fraction of a cell in practice.
 */
function propagate(dims, dist2, cp, band) {
  const [nx, ny, nz] = dims;
  const sxy = nx * ny;
  const lim2 = (band + 1.8) * (band + 1.8);
  // the 13 neighbours preceding a cell in raster order
  const off = [];
  for (let dz = -1; dz <= 0; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (dz === 0 && (dy > 0 || (dy === 0 && dx >= 0))) continue;
    off.push([dx, dy, dz]);
  }
  for (let pass = 0; pass < 4; pass++) {
    const fwd = (pass & 1) === 0;
    const sgn = fwd ? 1 : -1;
    for (let kk = 0; kk < nz; kk++) {
      const k = fwd ? kk : nz - 1 - kk;
      for (let jj = 0; jj < ny; jj++) {
        const j = fwd ? jj : ny - 1 - jj;
        for (let ii = 0; ii < nx; ii++) {
          const i = fwd ? ii : nx - 1 - ii;
          const idx = i + nx * j + sxy * k;
          let best = dist2[idx];
          let bx = 0, by = 0, bz = 0, got = false;
          for (let o = 0; o < 13; o++) {
            const dx = off[o][0] * sgn, dy = off[o][1] * sgn, dz = off[o][2] * sgn;
            const ni = i + dx, nj = j + dy, nk = k + dz;
            if (ni < 0 || nj < 0 || nk < 0 || ni >= nx || nj >= ny || nk >= nz) continue;
            const n = ni + nx * nj + sxy * nk;
            if (!(dist2[n] < lim2)) continue;
            const qx = cp[n * 3], qy = cp[n * 3 + 1], qz = cp[n * 3 + 2];
            const d2 = (qx - i) ** 2 + (qy - j) ** 2 + (qz - k) ** 2;
            if (d2 < best) { best = d2; bx = qx; by = qy; bz = qz; got = true; }
          }
          if (got) { dist2[idx] = best; cp[idx * 3] = bx; cp[idx * 3 + 1] = by; cp[idx * 3 + 2] = bz; }
        }
      }
    }
  }
}

// ---------------------------------------------------------------- winding along one axis

/**
 * Rasterise all triangles onto the column grid perpendicular to axis `a` (columns at integer
 * (u,v)), collect the crossing position along `a` and the projected orientation, then sweep each
 * column accumulating the winding number. Adds 1 to votes[cell] where winding != 0.
 */
function windingAxis(G, T, dims, a, votes) {
  const u = (a + 1) % 3, v = (a + 2) % 3;
  const nu = dims[u], nv = dims[v], na = dims[a];
  const stride = [1, dims[0], dims[0] * dims[1]];
  let cap = 4096, count = 0;
  let cols = new Int32Array(cap), xs = new Float64Array(cap), sg = new Int8Array(cap);

  for (let t = 0; t < T.length; t += 3) {
    const i0 = T[t] * 3, i1 = T[t + 1] * 3, i2 = T[t + 2] * 3;
    const U0 = G[i0 + u], V0 = G[i0 + v], A0 = G[i0 + a];
    const U1 = G[i1 + u], V1 = G[i1 + v], A1 = G[i1 + a];
    const U2 = G[i2 + u], V2 = G[i2 + v], A2 = G[i2 + a];
    const j0 = Math.max(0, Math.ceil(Math.min(U0, U1, U2)));
    const j1 = Math.min(nu - 1, Math.floor(Math.max(U0, U1, U2)));
    if (j0 > j1) continue;
    const k0 = Math.max(0, Math.ceil(Math.min(V0, V1, V2)));
    const k1 = Math.min(nv - 1, Math.floor(Math.max(V0, V1, V2)));
    if (k0 > k1) continue;
    // canonical edge setup: for directed edge P->Q store canonical (A,B) with A <lex B, and swap flag
    const s01 = lexLess(U0, V0, U1, V1), s12 = lexLess(U1, V1, U2, V2), s20 = lexLess(U2, V2, U0, V0);
    const e01au = s01 ? U0 : U1, e01av = s01 ? V0 : V1, e01du = s01 ? U1 - U0 : U0 - U1, e01dv = s01 ? V1 - V0 : V0 - V1;
    const e12au = s12 ? U1 : U2, e12av = s12 ? V1 : V2, e12du = s12 ? U2 - U1 : U1 - U2, e12dv = s12 ? V2 - V1 : V1 - V2;
    const e20au = s20 ? U2 : U0, e20av = s20 ? V2 : V0, e20du = s20 ? U0 - U2 : U2 - U0, e20dv = s20 ? V0 - V2 : V2 - V0;
    const amin = Math.min(A0, A1, A2), amax = Math.max(A0, A1, A2);
    for (let k = k0; k <= k1; k++) {
      for (let j = j0; j <= j1; j++) {
        // canonical edge function; >= 0 counts as "left of canonical"
        const c01 = e01du * (k - e01av) - e01dv * (j - e01au);
        const c12 = e12du * (k - e12av) - e12dv * (j - e12au);
        const c20 = e20du * (k - e20av) - e20dv * (j - e20au);
        const l01 = (c01 >= 0) === s01, l12 = (c12 >= 0) === s12, l20 = (c20 >= 0) === s20;
        let sign;
        if (l01 && l12 && l20) sign = 1;
        else if (!l01 && !l12 && !l20) sign = -1;
        else continue;
        // barycentric weights from the (directed) edge functions
        const w0 = s12 ? c12 : -c12; // opposite vertex 0
        const w1 = s20 ? c20 : -c20;
        const w2 = s01 ? c01 : -c01;
        const sum = w0 + w1 + w2;
        let x = sum !== 0 ? (w0 * A0 + w1 * A1 + w2 * A2) / sum : (A0 + A1 + A2) / 3;
        if (!(x >= amin)) x = amin; else if (x > amax) x = amax;
        if (count === cap) {
          cap *= 2;
          const nc = new Int32Array(cap); nc.set(cols); cols = nc;
          const nxs = new Float64Array(cap); nxs.set(xs); xs = nxs;
          const ns = new Int8Array(cap); ns.set(sg); sg = ns;
        }
        cols[count] = j + nu * k; xs[count] = x; sg[count] = sign; count++;
      }
    }
  }
  if (!count) return;

  // bucket by column (counting sort)
  const NC = nu * nv;
  const start = new Int32Array(NC + 1);
  for (let i = 0; i < count; i++) start[cols[i] + 1]++;
  for (let i = 0; i < NC; i++) start[i + 1] += start[i];
  const fill = start.slice(0, NC);
  const order = new Int32Array(count);
  for (let i = 0; i < count; i++) order[fill[cols[i]]++] = i;

  let tx = new Float64Array(64), ts = new Int8Array(64);
  const sa = stride[a], su = stride[u], sv = stride[v];
  for (let c = 0; c < NC; c++) {
    const s = start[c], e = start[c + 1], m = e - s;
    if (!m) continue;
    if (m > tx.length) { tx = new Float64Array(m * 2); ts = new Int8Array(m * 2); }
    for (let q = 0; q < m; q++) {
      const id = order[s + q];
      // insertion sort by x
      const x = xs[id], sgn = sg[id];
      let r = q - 1;
      while (r >= 0 && tx[r] > x) { tx[r + 1] = tx[r]; ts[r + 1] = ts[r]; r--; }
      tx[r + 1] = x; ts[r + 1] = sgn;
    }
    const j = c % nu, k = (c - j) / nu;
    let idx = j * su + k * sv;
    let w = 0, ptr = 0;
    for (let i = 0; i < na; i++, idx += sa) {
      while (ptr < m && tx[ptr] < i) { w += ts[ptr]; ptr++; }
      if (w !== 0) votes[idx]++;
      if (ptr === m && w === 0) break;
    }
  }
}

function lexLess(u0, v0, u1, v1) {
  return u0 < u1 || (u0 === u1 && v0 < v1);
}
