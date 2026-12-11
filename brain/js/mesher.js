// Web Worker: per-region isosurfaces (naive Surface Nets) and OBJ text building.
//
// in:  {type:'volume', gen, dims, labels, intensity}
//      {type:'mesh', gen, reqId, id, thr, smooth, res}      -> mesh of (label==id && intensity>=thr), blurred,
//                                                              resampled to cells of 100/res voxels, iso 0.5
//      {type:'obj', reqId, objects:[{name,offset,pos,nrm,quads}], spacing, header}
// out: {type:'mesh', gen, reqId, id, pos, nrm, quads, tris, nv, nq, ms}
//      {type:'obj', reqId, chunks:[Uint8Array], ms}
//      {type:'error', job, reqId, id, message}
//
// Positions/normals are in world voxel units (same mapping as the particles:
// x = i+0.5-X/2, y = k+0.5-Z/2, z = -(j+0.5-Y/2)); quads/triangles wind CCW seen from outside.

let vol = null;
const jobs = new Map();   // latest job per key: a newer mesh request for a region replaces a queued one
let busy = false;

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'volume') {
    vol = m;
    for (const [k, j] of jobs) if (j.type === 'mesh') jobs.delete(k);
    return;
  }
  jobs.set(m.type === 'mesh' ? 'm' + m.id : 'o' + m.reqId, m);
  kick();
};

// yield between jobs so newer requests can supersede queued ones
function kick() { if (!busy && jobs.size) { busy = true; setTimeout(run, 0); } }

function run() {
  const [key, m] = jobs.entries().next().value;
  jobs.delete(key);
  try {
    if (m.type === 'mesh') { if (vol && m.gen === vol.gen) meshJob(m); } else if (m.type === 'obj') objJob(m);
  } catch (err) {
    self.postMessage({ type: 'error', job: m.type, reqId: m.reqId, id: m.id, gen: m.gen, message: String((err && err.message) || err) });
  }
  busy = false;
  kick();
}

// ------------------------------------------------------------------ meshing
// the 12 cell edges as corner pairs; corner c = dx + 2*dy + 4*dz
const EA = [], EB = [];
for (let c = 0; c < 8; c++) for (const b of [1, 2, 4]) if (!(c & b)) { EA.push(c); EB.push(c | b); }

function blurAxis(src, dst, nx, ny, nz, axis, w, r) {
  const st = axis === 0 ? 1 : axis === 1 ? nx : nx * ny;
  const n = axis === 0 ? nx : axis === 1 ? ny : nz;
  const [na, nb, sa, sb] = axis === 0 ? [ny, nz, nx, nx * ny] : axis === 1 ? [nx, nz, 1, nx * ny] : [nx, ny, 1, nx];
  const taps = 2 * r + 1;
  dst.fill(0);
  for (let b = 0; b < nb; b++) {
    for (let a = 0; a < na; a++) {
      const base = a * sa + b * sb;
      let any = false;
      for (let p = 0, q = base; p < n; p++, q += st) if (src[q] !== 0) { any = true; break; }
      if (!any) continue;
      // the field is zero within the padding, so only interior samples need the full kernel
      for (let p = r; p < n - r; p++) {
        let s = 0;
        for (let t = 0, q = base + (p - r) * st; t < taps; t++, q += st) s += w[t] * src[q];
        dst[base + p * st] = s;
      }
    }
  }
}

function meshJob(m) {
  const t0 = performance.now();
  const [X, Y, Z] = vol.dims, L = vol.labels, I = vol.intensity, id = m.id, thr = m.thr;

  // bounding box of the mask
  let x0 = X, y0 = Y, z0 = Z, x1 = -1, y1 = -1, z1 = -1;
  for (let k = 0, q = 0; k < Z; k++) for (let j = 0; j < Y; j++) for (let i = 0; i < X; i++, q++) {
    if (L[q] === id && I[q] >= thr) {
      if (i < x0) x0 = i; if (i > x1) x1 = i;
      if (j < y0) y0 = j; if (j > y1) y1 = j;
      if (k < z0) z0 = k; if (k > z1) z1 = k;
    }
  }
  const empty = () => self.postMessage({ type: 'mesh', gen: m.gen, reqId: m.reqId, id, nv: 0, nq: 0,
    pos: new Float32Array(0), nrm: new Float32Array(0), quads: new Uint32Array(0), tris: new Uint32Array(0), ms: performance.now() - t0 });
  if (x1 < 0) { empty(); return; }

  // mask on a padded sub-grid, then separable gaussian blur
  const sigma = Math.max(0, +m.smooth || 0);
  const r = sigma >= 0.05 ? Math.ceil(3 * sigma) : 0;
  // resolution: mesh cell size h (voxels), 0.5 (200%) to 5 (20%); the padding guarantees the coarse grid still has
  // an all-outside layer on every side, so surfaces stay closed
  const h = 100 / Math.max(20, Math.min(200, +m.res || 100));
  const pad = r + 2 + Math.ceil(h);
  const ox = x0 - pad, oy = y0 - pad, oz = z0 - pad;
  const fx = x1 - x0 + 1 + 2 * pad, fy = y1 - y0 + 1 + 2 * pad, fz = z1 - z0 + 1 + 2 * pad;
  let F = new Float32Array(fx * fy * fz);
  for (let k = z0; k <= z1; k++) for (let j = y0; j <= y1; j++) {
    let q = x0 + X * (j + Y * k), o = (x0 - ox) + fx * (j - oy) + fx * fy * (k - oz);
    for (let i = x0; i <= x1; i++, q++, o++) if (L[q] === id && I[q] >= thr) F[o] = 1;
  }
  if (r > 0) {
    const w = new Float32Array(2 * r + 1);
    let ws = 0;
    for (let t = -r; t <= r; t++) { w[t + r] = Math.exp(-0.5 * (t / sigma) ** 2); ws += w[t + r]; }
    for (let t = 0; t < w.length; t++) w[t] /= ws;
    const T = new Float32Array(F.length);
    blurAxis(F, T, fx, fy, fz, 0, w, r);
    blurAxis(T, F, fx, fy, fz, 1, w, r);
    blurAxis(F, T, fx, fy, fz, 2, w, r);
    F = T;
  }
  const tBlur = performance.now();

  // coarser grid: trilinear samples of the smoothed field at fine-grid positions h*(x,y,z),
  // so mesh coordinates scale back by h with the same origin (no shift or scale drift)
  let nx = fx, ny = fy, nz = fz;
  if (Math.abs(h - 1) > 1e-4) {
    nx = Math.floor((fx - 1) / h) + 1; ny = Math.floor((fy - 1) / h) + 1; nz = Math.floor((fz - 1) / h) + 1;
    const G = new Float32Array(nx * ny * nz), fs = fx * fy;
    for (let z = 0, o = 0; z < nz; z++) {
      const pz = z * h, kz = Math.min(fz - 2, Math.floor(pz)), tz = pz - kz;
      for (let y = 0; y < ny; y++) {
        const py = y * h, ky = Math.min(fy - 2, Math.floor(py)), ty = py - ky;
        for (let x = 0; x < nx; x++, o++) {
          const px = x * h, kx = Math.min(fx - 2, Math.floor(px)), tx = px - kx;
          const b = kx + fx * ky + fs * kz;
          const c00 = F[b] + tx * (F[b + 1] - F[b]), c10 = F[b + fx] + tx * (F[b + fx + 1] - F[b + fx]);
          const c01 = F[b + fs] + tx * (F[b + fs + 1] - F[b + fs]), c11 = F[b + fs + fx] + tx * (F[b + fs + fx + 1] - F[b + fs + fx]);
          const c0 = c00 + ty * (c10 - c00), c1 = c01 + ty * (c11 - c01);
          G[o] = c0 + tz * (c1 - c0);
        }
      }
    }
    F = G;
  }
  const sy = nx, sz = nx * ny;

  // naive Surface Nets: one vertex per sign-changing cell at the mean of its edge crossings,
  // one quad per sign-changing grid edge joining the 4 cells around it
  const iso = 0.5;
  const vid = new Int32Array(nx * ny * nz);
  let P = new Float32Array(3 << 16), Q = new Uint32Array(4 << 16);
  let nv = 0, nq = 0;
  const g = new Float32Array(8);
  const cOff = [0, 1, sy, 1 + sy, sz, 1 + sz, sy + sz, 1 + sy + sz];
  const wx0 = ox + 0.5 - X / 2, wy0 = oz + 0.5 - Z / 2, wz0 = oy + 0.5 - Y / 2;
  const quad = (a, b, c, d) => {
    if (nq * 4 + 4 > Q.length) { const t = new Uint32Array(Q.length * 2); t.set(Q); Q = t; }
    const o = nq++ * 4; Q[o] = a; Q[o + 1] = b; Q[o + 2] = c; Q[o + 3] = d;
  };
  for (let z = 0; z < nz - 1; z++) for (let y = 0; y < ny - 1; y++) {
    let idx = sy * y + sz * z;
    for (let x = 0; x < nx - 1; x++, idx++) {
      let mask = 0;
      for (let c = 0; c < 8; c++) { const v = F[idx + cOff[c]]; g[c] = v; if (v > iso) mask |= 1 << c; }
      if (mask === 0 || mask === 255) continue;
      let ax = 0, ay = 0, az = 0, ne = 0;
      for (let e = 0; e < 12; e++) {
        const a = EA[e], b = EB[e];
        if (((mask >> a) & 1) === ((mask >> b) & 1)) continue;
        const t = (iso - g[a]) / (g[b] - g[a]);
        ax += (a & 1) + t * ((b & 1) - (a & 1));
        ay += ((a >> 1) & 1) + t * (((b >> 1) & 1) - ((a >> 1) & 1));
        az += ((a >> 2) & 1) + t * (((b >> 2) & 1) - ((a >> 2) & 1));
        ne++;
      }
      if (nv * 3 + 3 > P.length) { const t = new Float32Array(P.length * 2); t.set(P); P = t; }
      const o = nv * 3;
      P[o] = wx0 + h * (x + ax / ne);           // i
      P[o + 1] = wy0 + h * (z + az / ne);       // k -> up
      P[o + 2] = -(wz0 + h * (y + ay / ne));    // -j
      vid[idx] = nv++;

      // grid edges leaving corner 0 along +x/+y/+z; (u,v) chosen so u x v = edge axis
      const in0 = mask & 1;
      if (((mask >> 1) & 1) !== in0 && y > 0 && z > 0) {          // x edge, (u,v) = (y,z)
        const A = vid[idx - sy - sz], B = vid[idx - sz], C = vid[idx], D = vid[idx - sy];
        if (in0) quad(A, B, C, D); else quad(A, D, C, B);
      }
      if (((mask >> 2) & 1) !== in0 && x > 0 && z > 0) {          // y edge, (u,v) = (z,x)
        const A = vid[idx - sz - 1], B = vid[idx - 1], C = vid[idx], D = vid[idx - sz];
        if (in0) quad(A, B, C, D); else quad(A, D, C, B);
      }
      if (((mask >> 4) & 1) !== in0 && x > 0 && y > 0) {          // z edge, (u,v) = (x,y)
        const A = vid[idx - 1 - sy], B = vid[idx - sy], C = vid[idx], D = vid[idx - 1];
        if (in0) quad(A, B, C, D); else quad(A, D, C, B);
      }
    }
  }
  // NB: index space (i,j,k) -> world (x,y,z) = (i,k,-j) has determinant +1, so winding survives.

  const pos = P.slice(0, nv * 3), quads = Q.slice(0, nq * 4);
  // area-weighted vertex normals from the quads (cross of the diagonals = 2 x area x normal)
  const nrm = new Float32Array(nv * 3);
  const tris = new Uint32Array(nq * 6);
  for (let f = 0; f < nq; f++) {
    const a = quads[f * 4] * 3, b = quads[f * 4 + 1] * 3, c = quads[f * 4 + 2] * 3, d = quads[f * 4 + 3] * 3;
    const ux = pos[c] - pos[a], uy = pos[c + 1] - pos[a + 1], uz = pos[c + 2] - pos[a + 2];
    const vx = pos[d] - pos[b], vy = pos[d + 1] - pos[b + 1], vz = pos[d + 2] - pos[b + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    for (const q of [a, b, c, d]) { nrm[q] += cx; nrm[q + 1] += cy; nrm[q + 2] += cz; }
    const t = f * 6;
    tris[t] = a / 3; tris[t + 1] = b / 3; tris[t + 2] = c / 3;
    tris[t + 3] = a / 3; tris[t + 4] = c / 3; tris[t + 5] = d / 3;
  }
  for (let o = 0; o < nrm.length; o += 3) {
    const l = Math.hypot(nrm[o], nrm[o + 1], nrm[o + 2]);
    if (l > 1e-12) { nrm[o] /= l; nrm[o + 1] /= l; nrm[o + 2] /= l; } else { nrm[o] = 0; nrm[o + 1] = 1; nrm[o + 2] = 0; }
  }
  const t1 = performance.now();
  self.postMessage({ type: 'mesh', gen: m.gen, reqId: m.reqId, id, nv, nq, pos, nrm, quads, tris,
    ms: t1 - t0, msBlur: tBlur - t0, grid: [nx, ny, nz] }, [pos.buffer, nrm.buffer, quads.buffer, tris.buffer]);
}

// ------------------------------------------------------------------ OBJ
function objJob(m) {
  const t0 = performance.now();
  const enc = new TextEncoder(), chunks = [];
  let parts = [];
  const flush = () => { if (parts.length) { chunks.push(enc.encode(parts.join(''))); parts = []; } };
  const put = (s) => { parts.push(s); if (parts.length >= 32768) flush(); };
  put(m.header);
  const sp = m.spacing;
  let base = 1;
  for (const o of m.objects) {
    const P = o.pos, N = o.nrm, Q = o.quads, nv = P.length / 3, off = +o.offset || 0;
    put(`o ${o.name}\n`);
    // same displacement along the normals as the view's vertex shader, then voxels -> mm
    for (let i = 0; i < P.length; i += 3) {
      put(`v ${((P[i] + off * N[i]) * sp).toFixed(3)} ${((P[i + 1] + off * N[i + 1]) * sp).toFixed(3)} ${((P[i + 2] + off * N[i + 2]) * sp).toFixed(3)}\n`);
    }
    for (let i = 0; i < N.length; i += 3) put(`vn ${N[i].toFixed(4)} ${N[i + 1].toFixed(4)} ${N[i + 2].toFixed(4)}\n`);
    for (let i = 0; i < Q.length; i += 4) {
      const a = Q[i] + base, b = Q[i + 1] + base, c = Q[i + 2] + base, d = Q[i + 3] + base;
      put(`f ${a}//${a} ${b}//${b} ${c}//${c} ${d}//${d}\n`);
    }
    base += nv;
  }
  flush();
  self.postMessage({ type: 'obj', reqId: m.reqId, chunks, ms: performance.now() - t0 }, chunks.map((c) => c.buffer));
}
