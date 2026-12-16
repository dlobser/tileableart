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

import { RNG, fbm3 } from '../core/rng.js';
import { computeNormals } from '../core/mesh.js';
import { meshToSdf } from './sdf.js';
import { extractSurfaceInternal } from './surfacenets.js';
import { decimateMesh } from './decimate.js';
import { emptyMesh, seedFrom } from './util.js';

const COLOR_WIDEN = 1.7;   // colour bleed radius relative to the geometric blend radius
const COLOR_WOBBLE = 0.9;  // noise offset of the colour boundary, in units of blend radius

/**
 * @param {Array<{mesh:Mesh, op?:'add'|'subtract', color?:number[], partId?:number, blend?:number}>} inputs
 * @param {{voxelSize?:number, blend?:number, decimate?:number, jank?:number, rng?:RNG, maxCells?:number}} options
 * @returns {Mesh} closed, CCW-outward; positions, indices, normals, colors, partIds
 */
export function mergeMeshesIso(inputs, options = {}) {
  const {
    voxelSize = 0.02, blend = 0.03, decimate = 0.5, decimateDetail = 0, jank = 0.5, maxCells = 6e6,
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

  const applyInput = (it, subtract) => {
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

  for (const it of adds) applyInput(it, false);
  for (const it of subs) applyInput(it, true);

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
  return mesh;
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
