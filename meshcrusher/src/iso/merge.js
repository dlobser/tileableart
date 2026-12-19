// mergeMeshesIso: several closed meshes -> one globby watertight mesh through an SDF.
//
//  1. grid = union bbox of 'add' inputs + (blend + 3 cells) padding; voxelSize raised until
//     the cell count fits maxCells.
//  2. per input: narrow-band SDF on a sub-box of the grid around that input (meshToSdf).
//  3. adds combined with polynomial smooth-min, then subtracts with smooth-max(a, -b).
//     Blend radius rules (order independent):
//       - every input has its own radius r_i = input.blend ?? options.blend
//       - when an ADD input is unioned in, the radius used at a cell is
//             k = max(r_i, r_nearest)
//         where r_nearest is the radius of the add input that is currently closest at that cell
//         (tracked per cell). So the fillet between two parts uses the LARGER of their two blends:
//         raising one part's blend widens its joins with all of its neighbours, whichever part was
//         applied first.
//       - a SUBTRACT input uses only its own radius (carves stay as crisp as they ask to be).
//     Polynomial smin: the deepest fillet sits k/4 off the sharp crease, so radii below about one
//     voxel have no visible effect (the pipeline warns about that).
//     Alongside, per-cell colour is blended with the same smooth-min weight but a wider radius and
//     an fbm3-perturbed boundary (organic colour bleed), and the dominant partId is tracked.
//     Each input's SDF sub-box / narrow band is sized from ITS effective radius (its own and those
//     of the add inputs whose boxes it touches), not from the largest blend in the group.
//  4. Surface Nets extraction, colour/partId sampled at vertices, uneven QEM decimation,
//     slight seeded wobble along normals, normals recomputed.
//
// Fine detail (inputs with detail: true whose asked cell - their own detailVoxel, else voxelSize -
// is below the coarse cell actually used, e.g. because maxCells raised it):
// around each such input (its bbox + 1.5 x its effective blend + 3 coarse cells, in whole coarse
// cells; boxes closer than 3 cells merged, a merged box takes the smallest asked cell) the same
// accumulation runs again on a fine grid of coarse/R cells (R = ceil(coarse / asked), 2..8, per
// region; the largest R lowered first if the regions would exceed detailMaxCells, regions dropped
// as a last resort, with warnings). Blend radii are metres, so
// fillets keep their real size. Within DETAIL_SHELL coarse cells of the region boundary the fine
// field fades (smoothstep) into the trilinear interpolant of the coarse field, so on the boundary
// both levels agree exactly and the coarse surface continues into the fine one without a crack.
// Two-level Surface Nets (twolevel.js) meshes it in one piece; attributes are sampled from the level
// a vertex lives in, decimation weights fine-region edges by (coarse/local cell)^4 so the fine
// region is not collapsed first, and the wobble amplitude uses the local cell size.
// Without such inputs none of this runs: output is unchanged.

import { RNG, fbm3 } from '../core/rng.js';
import { computeNormals } from '../core/mesh.js';
import { meshToSdf } from './sdf.js';
import { extractSurfaceInternal, prepareField } from './surfacenets.js';
import { extractTwoLevel, fixFineCheckerboards, isClosedOriented } from './twolevel.js';
import { decimateMesh } from './decimate.js';
import { emptyMesh, seedFrom } from './util.js';

const COLOR_WIDEN = 1.7;   // colour bleed radius relative to the geometric blend radius
const COLOR_WOBBLE = 0.9;  // noise offset of the colour boundary, in units of blend radius
const DETAIL_MAX_CELLS = 2e6; // fine lattice points over all detail regions of one merge (~32 B each while meshing)
const DETAIL_MAX_RATIO = 8;   // finest detail cell = coarse cell / 8
const DETAIL_SHELL = 1;       // coarse cells over which a region's fine field fades into the coarse one

/**
 * @param {Array<{mesh:Mesh, op?:'add'|'subtract', color?:number[], partId?:number, blend?:number}>} inputs
 * @param {{voxelSize?:number, blend?:number, decimate?:number, jank?:number, rng?:RNG, maxCells?:number}} options
 * @returns {Mesh} closed, CCW-outward; positions, indices, normals, colors, partIds
 */
export function mergeMeshesIso(inputs, options = {}) {
  const {
    voxelSize = 0.02, blend = 0.03, decimate = 0.5, decimateDetail = 0, jank = 0.5, maxCells = 6e6,
    detailMaxCells = DETAIL_MAX_CELLS,
  } = options || {};
  const rng = options && options.rng && typeof options.rng.next === 'function' ? options.rng : new RNG(1);
  const seedColor = seedFrom(rng, 77);
  const seedWobble = seedFrom(rng, 78);
  const decRng = new RNG(seedFrom(rng, 79));

  const items = sanitizeInputs(inputs, blend);
  const adds = items.filter((it) => it.op !== 'subtract');
  const subs = items.filter((it) => it.op === 'subtract');
  if (!adds.length) return emptyMesh();

  // ---- grid
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const it of adds) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], it.min[k]); max[k] = Math.max(max[k], it.max[k]); }
  let maxBlend = 0;
  for (const it of items) maxBlend = Math.max(maxBlend, it.blend);
  let cell = Number.isFinite(voxelSize) && voxelSize > 0 ? voxelSize : 0.02;
  const cellsCap = Number.isFinite(maxCells) && maxCells >= 1000 ? maxCells : 6e6;
  let dims, origin;
  for (let iter = 0; iter < 60; iter++) {
    const pad = maxBlend + 3 * cell;
    // world-aligned lattice (origin on a multiple of the cell): changing a blend radius (which
    // changes the padding) must not shift the sampling grid and re-alias the whole surface
    origin = [0, 1, 2].map((k) => Math.floor((min[k] - pad) / cell) * cell);
    dims = [0, 1, 2].map((k) => Math.max(4, Math.ceil((max[k] + pad - origin[k]) / cell) + 1));
    const n = dims[0] * dims[1] * dims[2];
    if (n <= cellsCap) break;
    cell *= Math.cbrt(n / cellsCap) * 1.02;
  }
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const grid = { origin, dims, cell };
  // band must cover the colour-bleed zone of the blend radius in use
  const bandFor = (k) => Math.max(3 * cell, 2 * COLOR_WIDEN * k + 2 * cell, (COLOR_WIDEN + COLOR_WOBBLE) * k + 2 * cell);
  const bandW = bandFor(maxBlend); // "far" value of the accumulator
  // effective radius per input: its own, or (adds) the largest radius of any add input whose
  // padded box touches it — the widest fillet this input can take part in
  for (const it of items) {
    let k = it.blend;
    if (it.op !== 'subtract') {
      for (const o of adds) {
        if (o === it || o.blend <= k) continue;
        const pad = bandFor(o.blend);
        let overlap = true;
        for (let d = 0; d < 3 && overlap; d++) if (o.min[d] - pad > it.max[d] || o.max[d] + pad < it.min[d]) overlap = false;
        if (overlap) k = o.blend;
      }
    }
    it.kEff = k;
  }

  // ---- accumulators
  const acc = new Float32Array(N).fill(bandW);
  const kNear = new Float32Array(N); // blend radius of the add input currently closest at each cell
  const colr = new Float32Array(N * 3);
  const pid = new Uint16Array(N);
  const touched = new Uint8Array(N);
  const noiseScale = 1 / Math.max(maxBlend * 2.5, cell * 4);

  const applyInput = makeApplier({ origin, dims, cell, acc, kNear, colr, pid, touched, bandFor, noiseScale, seedColor });

  for (const it of adds) applyInput(it, false);
  for (const it of subs) applyInput(it, true);

  // ---- fine detail: nested fine grids around detail inputs when the voxel had to be raised
  const reqCell = Number.isFinite(voxelSize) && voxelSize > 0 ? voxelSize : 0.02;
  let detailInfo = null;
  const askOf = (it) => (it.detailVoxel > 0 ? it.detailVoxel : reqCell);
  if (items.some((it) => it.detail && cell > askOf(it) * 1.01)) {
    const res = mergeDetail({
      items, adds, subs, grid, cell, askOf, acc, colr, pid, touched, maxBlend, noiseScale, seedColor, seedWobble, decRng,
      decimate, decimateDetail, jank, detailMaxCells,
    });
    if (res.mesh) return res.mesh;
    detailInfo = res.info; // no region could be meshed: the uniform coarse surface, with the reason
  }

  // ---- surface
  const surf = extractSurfaceInternal(acc, grid);
  const V = surf.positions.length / 3;
  if (!V || !surf.indices.length) return emptyMesh();
  const colors = new Float32Array(V * 3);
  const partIds = new Uint16Array(V);
  sampleAttributes(surf.positions, grid, colr, pid, touched, adds[0], colors, partIds);
  let mesh = { positions: surf.positions, indices: surf.indices, colors, partIds };

  // ---- uneven decimation
  const ratio = Number.isFinite(decimate) ? Math.max(0, Math.min(0.95, decimate)) : 0.5;
  const jk = Number.isFinite(jank) ? Math.max(0, Math.min(1.5, jank)) : 0.5;
  if (ratio > 0.001) mesh = decimateMesh(mesh, { ratio, jank: jk, detail: decimateDetail, rng: decRng });
  else computeNormals(mesh);

  // ---- wobble along normals (<= 0.15 cell)
  if (jk > 0) {
    const p = mesh.positions, n = mesh.normals;
    const amp = 0.15 * cell * Math.min(1, jk);
    const wr = new RNG(seedWobble);
    const ns = noiseScale * 1.7;
    for (let v = 0; v < p.length / 3; v++) {
      const x = p[v * 3], y = p[v * 3 + 1], z = p[v * 3 + 2];
      const smooth = (fbm3(x * ns, y * ns, z * ns, seedWobble, 2) - 0.5) * 2;
      const w = amp * Math.max(-1, Math.min(1, 0.6 * smooth + 0.4 * (wr.next() * 2 - 1)));
      p[v * 3] += n[v * 3] * w; p[v * 3 + 1] += n[v * 3 + 1] * w; p[v * 3 + 2] += n[v * 3 + 2] * w;
    }
  }
  computeNormals(mesh);
  mesh.voxelSize = cell;
  if (detailInfo) mesh.detail = detailInfo;
  return mesh;
}

const fmtCm = (v) => `${Math.round(v * 1000) / 10} cm`;
const smooth01 = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/**
 * Fine-detail merge (see the header). Returns { mesh } or, when no region could be meshed,
 * { info } for the caller's uniform fallback. info / mesh.detail =
 *   { voxelSize (finest fine cell used, m), ratio (largest R), regions, cells (fine lattice points),
 *   boxes [{ lo, hi, R, voxelSize, asked, partIds }] (coarse lattice indices), dims (coarse grid),
 *   parts [{ partId, asked, voxelSize }] (every detail input; voxelSize = the cell its area was meshed
 *   at, the coarse one when it was not refined), warnings: string[] }.
 */
function mergeDetail(c) {
  const { items, adds, subs, grid, cell, askOf, acc, colr, pid, touched, maxBlend, noiseScale, seedColor, seedWobble, decRng } = c;
  const { origin, dims } = grid;
  const warnings = [];
  const detailItems = items.filter((it) => it.detail);
  const partsReport = (boxesUsed) => detailItems.map((it) => {
    const b = boxesUsed.find((x) => x.partIds.includes(it.partId));
    return { partId: it.partId, asked: askOf(it), voxelSize: b ? cell / b.R : cell };
  });
  const info = () => ({ voxelSize: cell, ratio: 1, regions: 0, cells: 0, boxes: [], dims: dims.slice(), parts: partsReport([]), warnings });
  const fmtAsk = (b) => {
    const names = b.partIds.map((id) => { const it = detailItems.find((x) => x.partId === id); return it && it.name ? `'${it.name}'` : `#${id}`; });
    return `${names.length > 3 ? names.slice(0, 3).join(', ') + ` +${names.length - 3}` : names.join(', ')}`;
  };
  const prep = prepareField(acc, grid);
  if (!prep) return { info: info() };

  // ---- regions: boxes of whole coarse cells (coarse lattice indices, closed)
  let boxes = [];
  for (const it of detailItems) {
    const ask = askOf(it);
    if (!(cell > ask * 1.01)) continue; // the coarse cell is already as fine as asked: not refined
    const pad = 1.5 * it.kEff + (DETAIL_SHELL + 2) * cell;
    const lo = [0, 0, 0], hi = [0, 0, 0];
    let ok = true;
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.max(0, Math.floor((it.min[k] - pad - origin[k]) / cell));
      hi[k] = Math.min(dims[k] - 1, Math.ceil((it.max[k] + pad - origin[k]) / cell));
      if (hi[k] - lo[k] < 1) ok = false;
    }
    if (ok) boxes.push({ lo, hi, ask, partIds: [it.partId] });
  }
  // merge boxes closer than 3 coarse cells on every axis: a coarse cell may border one region only
  for (let changed = true, guard = 0; changed && guard < 10000; guard++) {
    changed = false;
    for (let a = 0; a < boxes.length && !changed; a++) {
      for (let b = a + 1; b < boxes.length && !changed; b++) {
        const A = boxes[a], B = boxes[b];
        if ([0, 1, 2].every((k) => B.lo[k] - A.hi[k] <= 2 && A.lo[k] - B.hi[k] <= 2)) {
          for (let k = 0; k < 3; k++) { A.lo[k] = Math.min(A.lo[k], B.lo[k]); A.hi[k] = Math.max(A.hi[k], B.hi[k]); }
          A.ask = Math.min(A.ask, B.ask);
          for (const id of B.partIds) if (!A.partIds.includes(id)) A.partIds.push(id);
          boxes.splice(b, 1);
          changed = true;
        }
      }
    }
  }

  if (!boxes.length) return { info: info() };

  // ---- refinement ratio per region (from its smallest asked cell) and the cell budget
  for (const b of boxes) {
    b.R0 = Math.max(2, Math.min(DETAIL_MAX_RATIO, Math.ceil(cell / b.ask - 1e-9)));
    b.R = b.R0;
    if (cell / b.R0 > b.ask * 1.05) warnings.push(`fine detail around ${fmtAsk(b)} is capped at 1/${DETAIL_MAX_RATIO} of the ${fmtCm(cell)} voxel (${fmtCm(cell / b.R0)}), coarser than the ${fmtCm(b.ask)} asked for`);
  }
  const budget = Number.isFinite(c.detailMaxCells) && c.detailMaxCells > 0 ? c.detailMaxCells : DETAIL_MAX_CELLS;
  const pts = (b, r) => (r * (b.hi[0] - b.lo[0]) + 1) * (r * (b.hi[1] - b.lo[1]) + 1) * (r * (b.hi[2] - b.lo[2]) + 1);
  const total = () => boxes.reduce((t, b) => t + pts(b, b.R), 0);
  // over budget: lower the finest regions together (one step at a time), then drop the largest
  while (total() > budget) {
    const top = Math.max(...boxes.map((b) => b.R));
    if (top <= 2) break;
    for (const b of boxes) if (b.R === top) b.R--;
  }
  const dropped = [];
  while (boxes.length && total() > budget) {
    let big = 0;
    for (let i = 1; i < boxes.length; i++) if (pts(boxes[i], boxes[i].R) > pts(boxes[big], boxes[big].R)) big = i;
    dropped.push(boxes.splice(big, 1)[0]);
  }
  for (const b of boxes) if (b.R < b.R0) warnings.push(`fine detail around ${fmtAsk(b)} was coarsened to ${fmtCm(cell / b.R)} (instead of ${fmtCm(cell / b.R0)}, ${fmtCm(b.ask)} asked for) to stay within the fine-detail cell budget: make the fine detail parts smaller or fewer`);
  if (dropped.length) warnings.push(`${dropped.length} fine detail region${dropped.length > 1 ? 's' : ''} (${dropped.map(fmtAsk).join('; ')}) too large for the fine-detail cell budget, meshed at the coarse ${fmtCm(cell)} voxel`);
  if (!boxes.length) return { info: info() };

  // ---- fine fields
  const regions = [];
  let cells = 0;
  for (const b of boxes) {
    const R = b.R, fcell = cell / R;
    const bandForF = (k) => Math.max(3 * fcell, 2 * COLOR_WIDEN * k + 2 * fcell, (COLOR_WIDEN + COLOR_WOBBLE) * k + 2 * fcell);
    const fd = [0, 1, 2].map((k) => R * (b.hi[k] - b.lo[k]) + 1);
    const forigin = [0, 1, 2].map((k) => origin[k] + b.lo[k] * cell);
    const NF = fd[0] * fd[1] * fd[2];
    cells += NF;
    const facc = new Float32Array(NF).fill(bandForF(maxBlend));
    const fcolr = new Float32Array(NF * 3), fpid = new Uint16Array(NF), ftouched = new Uint8Array(NF);
    const apply = makeApplier({
      origin: forigin, dims: fd, cell: fcell, acc: facc, kNear: new Float32Array(NF), colr: fcolr, pid: fpid, touched: ftouched,
      bandFor: bandForF, noiseScale, seedColor,
    });
    for (const it of adds) apply(it, false);
    for (const it of subs) apply(it, true);
    const finside = new Uint8Array(NF);
    fadeToCoarse(facc, finside, fd, b.lo, R, prep.f, grid, fcell);
    fixFineCheckerboards(facc, finside, fd, R, 1e-6 * fcell);
    regions.push({
      lo: b.lo, hi: b.hi, R, fcell, f: facc, inside: finside,
      grid: { origin: forigin, dims: fd, cell: fcell }, colr: fcolr, pid: fpid, touched: ftouched,
      wlo: forigin, whi: forigin.map((v, k) => v + (fd[k] - 1) * fcell),
    });
  }

  // ---- surface
  const surf = extractTwoLevel(prep, grid, regions);
  const V = surf.positions.length / 3;
  if (!V || !surf.indices.length) return { info: info() };
  if (!surf.ok || !isClosedOriented(surf.indices, V)) {
    warnings.push('fine detail meshing produced an open surface here, so this fused mesh fell back to the coarse voxel (please report the model)');
    return { info: info() };
  }
  const colors = new Float32Array(V * 3);
  const partIds = new Uint16Array(V);
  sampleLevel(surf, -1, grid, colr, pid, touched, adds[0], colors, partIds);
  regions.forEach((r, ri) => sampleLevel(surf, ri, r.grid, r.colr, r.pid, r.touched, adds[0], colors, partIds));
  let mesh = { positions: surf.positions, indices: surf.indices, colors, partIds };

  // local cell size: the fine cell inside a region, fading to the coarse one across the shell
  const shellW = DETAIL_SHELL * cell;
  const localCell = (x, y, z) => {
    let lc = cell;
    for (const r of regions) {
      const d = Math.min(x - r.wlo[0], r.whi[0] - x, y - r.wlo[1], r.whi[1] - y, z - r.wlo[2], r.whi[2] - z);
      if (!(d > 0)) continue;
      const v = cell + (r.fcell - cell) * smooth01(d / shellW);
      if (v < lc) lc = v;
    }
    return lc;
  };

  // ---- uneven decimation (fine-region edges cost as much as coarse edges of the same cell count)
  const ratio = Number.isFinite(c.decimate) ? Math.max(0, Math.min(0.95, c.decimate)) : 0.5;
  const jk = Number.isFinite(c.jank) ? Math.max(0, Math.min(1.5, c.jank)) : 0.5;
  if (ratio > 0.001) {
    const weights = new Float32Array(V);
    for (let v = 0; v < V; v++) weights[v] = (cell / localCell(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2])) ** 4;
    mesh = decimateMesh(mesh, { ratio, jank: jk, detail: c.decimateDetail, rng: decRng, weights });
  } else computeNormals(mesh);

  // ---- wobble along normals (<= 0.15 local cell)
  if (jk > 0) {
    const p = mesh.positions, n = mesh.normals;
    const ampK = 0.15 * Math.min(1, jk);
    const wr = new RNG(seedWobble);
    const ns = noiseScale * 1.7;
    for (let v = 0; v < p.length / 3; v++) {
      const x = p[v * 3], y = p[v * 3 + 1], z = p[v * 3 + 2];
      const smooth = (fbm3(x * ns, y * ns, z * ns, seedWobble, 2) - 0.5) * 2;
      const w = ampK * localCell(x, y, z) * Math.max(-1, Math.min(1, 0.6 * smooth + 0.4 * (wr.next() * 2 - 1)));
      p[v * 3] += n[v * 3] * w; p[v * 3 + 1] += n[v * 3 + 1] * w; p[v * 3 + 2] += n[v * 3 + 2] * w;
    }
  }
  computeNormals(mesh);
  mesh.voxelSize = cell;
  mesh.detail = {
    voxelSize: Math.min(...boxes.map((b) => cell / b.R)), ratio: Math.max(...boxes.map((b) => b.R)), regions: regions.length, cells,
    boxes: boxes.map((b) => ({ lo: b.lo.slice(), hi: b.hi.slice(), R: b.R, voxelSize: cell / b.R, asked: b.ask, partIds: b.partIds.slice() })),
    dims: dims.slice(), parts: partsReport(boxes), warnings,
  };
  return { mesh };
}

/**
 * Region field from its fine accumulation: NaN -> outside; within DETAIL_SHELL coarse cells of the
 * region boundary the value fades (smoothstep) into the trilinear interpolant of the prepared coarse
 * field, which it equals exactly on the boundary (lerp weights of exactly 0 there).
 */
function fadeToCoarse(fv, inside, fd, lo, R, cf, grid, fcell) {
  const [nx, ny, nz] = grid.dims;
  const sxy = nx * ny;
  const [fx, fy, fz] = fd;
  const lerp = (a, b, t) => a + (b - a) * t;
  // coarse cell index + fraction along one axis for fine index I (exact at lattice points)
  const split = (I, l, n) => {
    let ci = l + Math.floor(I / R), t = (I - (ci - l) * R) / R;
    if (ci > n - 2) { ci = n - 2; t = 1; }
    return [ci, t];
  };
  let idx = 0;
  for (let K = 0; K < fz; K++) {
    const dz = Math.min(K, fz - 1 - K);
    const [ck, tz] = split(K, lo[2], nz);
    for (let J = 0; J < fy; J++) {
      const dy = Math.min(J, fy - 1 - J, dz);
      const [cj, ty] = split(J, lo[1], ny);
      for (let I = 0; I < fx; I++, idx++) {
        let v = fv[idx];
        if (!(v === v)) v = fcell;
        const dB = Math.min(I, fx - 1 - I, dy) / R; // coarse cells to the region boundary
        if (dB < DETAIL_SHELL) {
          const [ci, tx] = split(I, lo[0], nx);
          const g = ci + nx * (cj + ny * ck);
          const c00 = lerp(cf[g], cf[g + 1], tx), c10 = lerp(cf[g + nx], cf[g + nx + 1], tx);
          const c01 = lerp(cf[g + sxy], cf[g + sxy + 1], tx), c11 = lerp(cf[g + sxy + nx], cf[g + sxy + nx + 1], tx);
          const cI = lerp(lerp(c00, c10, ty), lerp(c01, c11, ty), tz);
          v = cI + (v - cI) * smooth01(dB / DETAIL_SHELL);
        }
        fv[idx] = v;
        inside[idx] = v < 0 ? 1 : 0;
      }
    }
  }
}

/** sampleAttributes for the vertices of one level (level -1 = coarse, else a region index). */
function sampleLevel(surf, level, grid, colr, pid, touched, fallback, colors, partIds) {
  const L = surf.level, P = surf.positions;
  const list = [];
  for (let v = 0; v < L.length; v++) if (L[v] === level) list.push(v);
  if (!list.length) return;
  const sub = new Float32Array(list.length * 3);
  list.forEach((v, i) => { sub[i * 3] = P[v * 3]; sub[i * 3 + 1] = P[v * 3 + 1]; sub[i * 3 + 2] = P[v * 3 + 2]; });
  const sc = new Float32Array(list.length * 3), sp = new Uint16Array(list.length);
  sampleAttributes(sub, grid, colr, pid, touched, fallback, sc, sp);
  list.forEach((v, i) => { colors[v * 3] = sc[i * 3]; colors[v * 3 + 1] = sc[i * 3 + 1]; colors[v * 3 + 2] = sc[i * 3 + 2]; partIds[v] = sp[i]; });
}

/**
 * The accumulation step for one grid (coarse, or a detail region's fine grid): returns
 * applyInput(item, subtract) which adds / carves one input into ctx.acc with the smooth-min /
 * smooth-max, colour bleed and partId rules described at the top of this file.
 */
function makeApplier(ctx) {
  const { origin, dims, cell, acc, kNear, colr, pid, touched, bandFor, noiseScale, seedColor } = ctx;
  const nx = dims[0], ny = dims[1];
  return (it, subtract) => {
    // sub-box (grid-aligned) around this input
    const lo = [0, 0, 0], hi = [0, 0, 0];
    const bandI = bandFor(it.kEff);
    const bandC = Math.ceil(bandI / cell) + 1;
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.max(0, Math.floor((it.min[k] - origin[k]) / cell) - bandC);
      hi[k] = Math.min(dims[k] - 1, Math.ceil((it.max[k] - origin[k]) / cell) + bandC);
      if (lo[k] > hi[k]) return;
    }
    const sd = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
    const sub = meshToSdf(it.mesh, {
      origin: [origin[0] + lo[0] * cell, origin[1] + lo[1] * cell, origin[2] + lo[2] * cell],
      dims: sd, cell, band: bandI,
    });
    const kOwn = it.blend;
    const [cr, cg, cb] = it.color;
    const id = it.partId;
    for (let z = 0; z < sd[2]; z++) {
      for (let y = 0; y < sd[1]; y++) {
        let s = sd[0] * (y + sd[1] * z);
        let g = lo[0] + nx * (lo[1] + y + ny * (lo[2] + z));
        for (let x = 0; x < sd[0]; x++, s++, g++) {
          const b = sub[s];
          const a = acc[g];
          // pairwise radius: the larger of this input's and the nearest earlier add input's
          const kn = kNear[g];
          const k = !subtract && kn > kOwn ? kn : kOwn;
          const kc = Math.max(k * COLOR_WIDEN, cell * 0.75), wob = COLOR_WOBBLE * Math.max(k, cell * 0.5);
          if (!subtract) {
            if (b < a || !touched[g]) kNear[g] = kOwn;
            // ---- geometry: smooth union
            let v;
            const m = a < b ? a : b;
            if (k > 0 && m < k) {
              let h = 0.5 + 0.5 * (b - a) / k;
              h = h < 0 ? 0 : h > 1 ? 1 : h;
              v = b + (a - b) * h - k * h * (1 - h);
            } else v = m;
            // ---- colour
            if (!touched[g]) {
              if (b < bandI) {
                colr[g * 3] = cr; colr[g * 3 + 1] = cg; colr[g * 3 + 2] = cb; pid[g] = id; touched[g] = 1;
              }
            } else {
              let diff = b - a;
              let hc;
              if (diff > kc + wob) hc = 1;
              else if (diff < -kc - wob) hc = 0;
              else {
                const px = origin[0] + (lo[0] + x) * cell, py = origin[1] + (lo[1] + y) * cell, pz = origin[2] + (lo[2] + z) * cell;
                diff += (fbm3(px * noiseScale, py * noiseScale, pz * noiseScale, seedColor + id * 31, 3) - 0.5) * 2 * wob;
                hc = 0.5 + 0.5 * diff / kc;
                hc = hc < 0 ? 0 : hc > 1 ? 1 : hc;
                hc = hc * hc * (3 - 2 * hc);
              }
              if (hc < 1) {
                const o = g * 3;
                colr[o] = cr + (colr[o] - cr) * hc;
                colr[o + 1] = cg + (colr[o + 1] - cg) * hc;
                colr[o + 2] = cb + (colr[o + 2] - cb) * hc;
                if (hc < 0.5) pid[g] = id;
              }
            }
            acc[g] = v;
          } else {
            // ---- geometry: smooth subtraction max(a, -b)
            const nb = -b;
            const m = a > nb ? a : nb;
            let v;
            if (k > 0 && m > -k) {
              let h = 0.5 + 0.5 * (b + a) / k;
              h = h < 0 ? 0 : h > 1 ? 1 : h;
              v = nb + (a - nb) * h + k * h * (1 - h);
            } else v = m;
            // ---- colour: carved surface takes the subtract part's colour
            if (touched[g]) {
              let diff = b + a;
              let hc;
              if (diff > kc + wob) hc = 1;
              else if (diff < -kc - wob) hc = 0;
              else {
                const px = origin[0] + (lo[0] + x) * cell, py = origin[1] + (lo[1] + y) * cell, pz = origin[2] + (lo[2] + z) * cell;
                diff += (fbm3(px * noiseScale, py * noiseScale, pz * noiseScale, seedColor + id * 31, 3) - 0.5) * 2 * wob;
                hc = 0.5 + 0.5 * diff / kc;
                hc = hc < 0 ? 0 : hc > 1 ? 1 : hc;
                hc = hc * hc * (3 - 2 * hc);
              }
              if (hc < 1) {
                const o = g * 3;
                colr[o] = cr + (colr[o] - cr) * hc;
                colr[o + 1] = cg + (colr[o + 1] - cg) * hc;
                colr[o + 2] = cb + (colr[o + 2] - cb) * hc;
                if (hc < 0.5) pid[g] = id;
              }
            }
            acc[g] = v;
          }
        }
      }
    }
  };

}

function sanitizeInputs(inputs, defBlend) {
  const out = [];
  if (!Array.isArray(inputs)) return out;
  const db = Number.isFinite(defBlend) && defBlend >= 0 ? defBlend : 0.03;
  for (const inp of inputs) {
    if (!inp || !inp.mesh || !inp.mesh.positions || !inp.mesh.indices) continue;
    const p = inp.mesh.positions;
    if (p.length < 9 || inp.mesh.indices.length < 3) continue;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 2 < p.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = p[i + k];
        if (!Number.isFinite(v)) continue;
        if (v < min[k]) min[k] = v;
        if (v > max[k]) max[k] = v;
      }
    }
    if (!(min[0] <= max[0] && min[1] <= max[1] && min[2] <= max[2])) continue;
    // orientation does not matter: the SDF sign uses winding != 0
    const c = Array.isArray(inp.color) || ArrayBuffer.isView(inp.color) ? inp.color : null;
    const color = [0, 1, 2].map((k) => (c && Number.isFinite(+c[k]) ? Math.max(0, Math.min(1, +c[k])) : 0.6));
    const bl = Number.isFinite(inp.blend) && inp.blend >= 0 ? inp.blend : db;
    out.push({
      mesh: inp.mesh, op: inp.op === 'subtract' ? 'subtract' : 'add', color,
      partId: Number.isFinite(inp.partId) ? Math.max(0, Math.min(65535, inp.partId | 0)) : 0,
      blend: bl, min, max,
      ...(inp.detail === true ? { detail: true } : {}),
      ...(inp.detail === true && Number.isFinite(inp.detailVoxel) && inp.detailVoxel > 0 ? { detailVoxel: +inp.detailVoxel } : {}),
      ...(typeof inp.name === 'string' && inp.name ? { name: inp.name } : {}),
    });
  }
  return out;
}

/** trilinear colour (touched corners only), partId from the nearest touched corner */
function sampleAttributes(P, grid, colr, pid, touched, fallback, colors, partIds) {
  const [nx, ny, nz] = grid.dims, o = grid.origin, inv = 1 / grid.cell;
  const V = P.length / 3;
  for (let v = 0; v < V; v++) {
    let gx = (P[v * 3] - o[0]) * inv, gy = (P[v * 3 + 1] - o[1]) * inv, gz = (P[v * 3 + 2] - o[2]) * inv;
    let i = Math.floor(gx), j = Math.floor(gy), k = Math.floor(gz);
    i = Math.max(0, Math.min(nx - 2, i)); j = Math.max(0, Math.min(ny - 2, j)); k = Math.max(0, Math.min(nz - 2, k));
    const fx = Math.max(0, Math.min(1, gx - i)), fy = Math.max(0, Math.min(1, gy - j)), fz = Math.max(0, Math.min(1, gz - k));
    let r = 0, g = 0, b = 0, wsum = 0, bestW = -1, bestId = fallback.partId;
    for (let c = 0; c < 8; c++) {
      const dx = c & 1, dy = (c >> 1) & 1, dz = (c >> 2) & 1;
      const idx = (i + dx) + nx * ((j + dy) + ny * (k + dz));
      if (!touched[idx]) continue;
      const w = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (dz ? fz : 1 - fz) + 1e-6;
      r += colr[idx * 3] * w; g += colr[idx * 3 + 1] * w; b += colr[idx * 3 + 2] * w; wsum += w;
      if (w > bestW) { bestW = w; bestId = pid[idx]; }
    }
    if (wsum > 0) { colors[v * 3] = r / wsum; colors[v * 3 + 1] = g / wsum; colors[v * 3 + 2] = b / wsum; }
    else { colors[v * 3] = fallback.color[0]; colors[v * 3 + 1] = fallback.color[1]; colors[v * 3 + 2] = fallback.color[2]; }
    partIds[v] = bestId;
  }
}
