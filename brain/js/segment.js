// Port of bake/segment.py: dependency-free heuristic head + brain parcellation.
//
// Works on an isotropic float volume indexed [i, j, k] in LPS order (i -> patient Left,
// j -> Posterior, k -> Superior), flat index (i * Y + j) * Z + k (numpy C order). Sizes in mm are
// converted with the voxel spacing. The steps, thresholds and constants follow the Python file
// one to one; see the comments there for the reasoning.
import {
  gaussian, percentiles, gather, otsu, kmeans1d, label, sumPerLabel, keepLabels, largestCC, edtSq, nearestIndex2D,
  not, dilateBall, erodeBall, closingBall, openingBall, dilate6, dilate26, growGeodesic6, closingIter2D, dilateIter2D,
  fillHoles, fillHoles2D, bbox, centerOfMass, count, minFilter2D, nanMedianFilter2D, pyRound, INF,
} from './imgproc.js';

export const REGIONS = [
  [1, 'Scalp', '#d9a58c'], [2, 'Skull', '#efe6c8'], [3, 'Face', '#e07a5f'], [4, 'Neck', '#b56576'],
  [5, 'CSF', '#5bc0eb'], [6, 'Cortex', '#9b5de5'], [7, 'White matter', '#f2f2f2'], [8, 'Ventricles', '#1f6feb'],
  [9, 'Deep nuclei', '#f4a261'], [10, 'Cerebellum', '#2a9d8f'], [11, 'Brainstem', '#e9c46a'],
];
const [SCALP, SKULL, FACE, NECK, CSF, CORTEX, WM, VENT, DEEP, CEREB, STEM] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const and = (...ms) => { const o = new Uint8Array(ms[0].length); for (let i = 0; i < o.length; i++) { let v = 1; for (const m of ms) if (!m[i]) { v = 0; break; } o[i] = v; } return o; };
const or = (a, b) => { const o = new Uint8Array(a.length); for (let i = 0; i < o.length; i++) o[i] = a[i] || b[i] ? 1 : 0; return o; };
const any = (m) => { for (let i = 0; i < m.length; i++) if (m[i]) return true; return false; };

// keep components of m whose voxel count * vol > minVol
function dropSmall(m, shape, minCount) {
  const { lab, n, sizes } = label(m, shape);
  const keep = new Uint8Array(n + 1);
  for (let i = 1; i <= n; i++) keep[i] = sizes[i] > minCount ? 1 : 0;
  return keepLabels(lab, keep);
}

// k indices (along the last axis) where any voxel of m is set
function kRange(m, shape) {
  const [X, Y, Z] = shape, has = new Uint8Array(Z);
  for (let p = 0; p < m.length; p++) if (m[p]) has[p % Z] = 1;
  let lo = -1, hi = -1;
  for (let k = 0; k < Z; k++) if (has[k]) { if (lo < 0) lo = k; hi = k; }
  void X; void Y;
  return lo < 0 ? null : [lo, hi];
}

// ----------------------------------------------------------------------------- masks
export function headMask(v, shape, sp) {
  const s = gaussian(v, shape, 1.0);
  const [p5] = percentiles(s, [5]);
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] > p5) n++;
  const sel = new Float32Array(n);
  for (let i = 0, o = 0; i < s.length; i++) if (s[i] > p5) sel[o++] = s[i];
  const t = otsu(sel);
  let m = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) m[i] = s[i] > 0.35 * t ? 1 : 0;
  m = largestCC(m, shape);
  m = closingBall(m, shape, 3.0 / sp);
  m = fillHoles(m, shape);
  m = fillHoles2D(m, shape, 2);
  m = fillHoles2D(m, shape, 1);
  m = largestCC(openingBall(m, shape, 1.5 / sp), shape);
  return m;
}

function brainMask(v, head, shape, sp, sG06, log, P = {}) {
  const { erodeMm = 4.5, growMm = 10.0, fineErodeMm = 2.0, fineReachMm = 12.0, loFrac = 0.2, finePasses = 3, floorWinMm = 20.0 } = P;
  const mm = (x) => x / sp;
  const [X, Y, Z] = shape, N = v.length;
  const inside7 = gather(v, head, 7);
  const c = kmeans1d(inside7, percentiles(inside7, [10, 50, 75, 95]));
  log(`  head k-means centres: ${c.map((x) => x.toFixed(1)).join(' ')}`);
  const s = sG06;
  const lo = c[1] - loFrac * (c[2] - c[1]);
  const hi = 0.5 * (c[2] + c[3]);
  const tissue = new Uint8Array(N);
  for (let i = 0; i < N; i++) tissue[i] = head[i] && s[i] > lo && s[i] < hi ? 1 : 0;
  log(`  tissue band ${lo.toFixed(1)}..${hi.toFixed(1)}`);
  const er = erodeBall(tissue, shape, mm(erodeMm));
  const L = label(er, shape);
  if (!L.n) throw new Error('brain mask: no components after erosion');
  const kr = kRange(head, shape), ktop = kr[1];
  const kmin = Math.max(0, Math.trunc(ktop - mm(110)));
  const upper = new Uint8Array(N);
  for (let p = 0; p < N; p++) if (p % Z >= kmin) upper[p] = 1;
  const sizes = sumPerLabel(L.lab, L.n, upper);
  let best = 1;
  for (let i = 2; i <= L.n; i++) if (sizes[i] > sizes[best]) best = i;
  const core = new Uint8Array(N);
  for (let p = 0; p < N; p++) core[p] = L.lab[p] === best ? 1 : 0;
  // geodesic dilation back into tissue, alternating 6- and 26-neighbourhoods
  let m = core;
  const steps = pyRound(mm(growMm)), tmp = new Uint8Array(N);
  for (let it = 0; it < steps; it++) {
    const d = it % 2 ? dilate26(m, shape) : dilate6(m, shape, tmp);
    const nm = new Uint8Array(N);
    for (let p = 0; p < N; p++) nm[p] = d[p] && tissue[p] ? 1 : 0;
    m = nm;
  }
  m = or(m, core);
  // floor of the first-pass mask per (i, j) column, extended to empty columns by nearest neighbour
  const has = new Uint8Array(X * Y), floor0 = new Float64Array(X * Y);
  for (let i = 0; i < X; i++) for (let j = 0; j < Y; j++) {
    const b = (i * Y + j) * Z;
    for (let k = 0; k < Z; k++) if (m[b + k]) { has[i * Y + j] = 1; floor0[i * Y + j] = k; break; }
  }
  const near = nearestIndex2D(has, [X, Y]);
  let floor = new Float64Array(X * Y);
  for (let q = 0; q < X * Y; q++) floor[q] = floor0[near[q]];
  const fv = [];
  for (let q = 0; q < X * Y; q++) if (has[q]) fv.push(floor[q]);
  const fthr = otsu(Float64Array.from(fv), 64);
  let pfCols = new Uint8Array(X * Y);
  for (let q = 0; q < X * Y; q++) pfCols[q] = has[q] && floor[q] < fthr ? 1 : 0;
  if (any(pfCols)) pfCols = dilateBall(pfCols, [X, Y], mm(6));
  const fA = minFilter2D(floor, [X, Y], Math.trunc(mm(3)) | 1), fB = minFilter2D(floor, [X, Y], Math.trunc(mm(floorWinMm)) | 1);
  for (let q = 0; q < X * Y; q++) floor[q] = pfCols[q] ? fA[q] : fB[q];
  const aboveFloor = new Uint8Array(N);
  for (let q = 0, p = 0; q < X * Y; q++) { const f = floor[q] - mm(2); for (let k = 0; k < Z; k++, p++) aboveFloor[p] = k >= f ? 1 : 0; }
  const dtT = edtSq(tissue, shape);
  const fe2 = (fineErodeMm / sp) ** 2;
  for (let pass = 0; pass < finePasses; pass++) {
    const nearM = dilateBall(m, shape, mm(fineReachMm));
    const er2 = new Uint8Array(N);
    for (let p = 0; p < N; p++) er2[p] = dtT[p] > fe2 && nearM[p] && aboveFloor[p] ? 1 : 0;
    const L2 = label(er2, shape);
    if (!L2.n) break;
    const hit = new Uint8Array(L2.n + 1);
    for (let p = 0; p < N; p++) if (er2[p] && m[p]) hit[L2.lab[p]] = 1;
    const core2 = keepLabels(L2.lab, hit);
    const d2 = dilateBall(core2, shape, mm(fineErodeMm + 1.0));
    let add = 0;
    const nm = new Uint8Array(N);
    for (let p = 0; p < N; p++) {
      const m2 = d2[p] && tissue[p] && aboveFloor[p];
      if (m2 && !m[p]) add++;
      nm[p] = m[p] || m2 ? 1 : 0;
    }
    const addCm3 = Math.trunc(add * sp ** 3 / 1000);
    log(`  fine pass adds ${addCm3} cm3`);
    m = nm;
    if (addCm3 < 5) break;
  }
  m = largestCC(m, shape);
  m = erodeBall(dilateBall(m, shape, mm(5)), shape, mm(5));
  m = fillHoles(m, shape);
  m = fillHoles2D(m, shape, 2);
  m = largestCC(m, shape);
  // thin layer of extra-axial CSF
  const csfLo = c[0] + 0.5 * (lo - c[0]);
  const dl = dilateBall(m, shape, mm(2.5));
  const out = new Uint8Array(N);
  for (let p = 0; p < N; p++) out[p] = m[p] || (dl[p] && head[p] && s[p] > csfLo && s[p] < lo) ? 1 : 0;
  return { brain: largestCC(out, shape), c, lo, hi };
}

function cutSpinalCord(brain, shape, sp, log) {
  const [X, Y, Z] = shape;
  const area = new Float64Array(Z);
  for (let p = 0; p < brain.length; p++) if (brain[p]) area[p % Z]++;
  for (let k = 0; k < Z; k++) area[k] *= sp * sp;
  let kminNZ = -1;
  for (let k = 0; k < Z; k++) if (area[k]) { kminNZ = k; break; }
  if (kminNZ < 0) return { brain, kcut: 0 };
  let kmax = 0;
  for (let k = 1; k < Z; k++) if (area[k] > area[kmax]) kmax = k;
  const amax = area[kmax];
  let k = kmax;
  while (k > kminNZ && area[k] > 0.09 * amax) k--;
  const kStem = k;
  while (k > kminNZ && area[k] > 0.025 * amax && (kStem - k) * sp < 25) k--;
  const kcut = k;
  const out = Uint8Array.from(brain);
  for (let p = 0; p < out.length; p++) if (p % Z < kcut) out[p] = 0;
  log(`  cord cut at k=${kcut} (stem-only from k=${kStem}, widest k=${kmax}, area ${amax.toFixed(0)} mm2)`);
  void X; void Y;
  return { brain: largestCC(out, shape), kcut };
}

function addFissure(head, brain, shape, sp, log, reachMm = 14.0) {
  const [X, Y, Z] = shape, YZ = Y * Z;
  const L = Math.max(1, pyRound(reachMm / sp));
  const fis = new Uint8Array(brain.length);
  const cs = new Int32Array(X + 1);
  for (let q = 0; q < YZ; q++) {
    cs[0] = 0;
    for (let i = 0; i < X; i++) cs[i + 1] = cs[i] + brain[i * YZ + q];
    for (let i = 0; i < X; i++) {
      const p = i * YZ + q;
      if (!head[p] || brain[p]) continue;
      const right = cs[i] - cs[Math.max(0, i - L)];
      const left = cs[Math.min(X, i + L + 1)] - cs[Math.min(X, i + 1)];
      if (right > 0 && left > 0) fis[p] = 1;
    }
  }
  const kr = kRange(brain, shape);
  const kcut = kr[0] + Math.trunc((kr[1] - kr[0]) * 0.4);
  let n = 0;
  for (let p = 0; p < fis.length; p++) { if (p % Z < kcut) fis[p] = 0; if (fis[p]) n++; }
  log(`  interhemispheric fissure added: ${(n * sp ** 3 / 1000).toFixed(1)} cm3`);
  return or(brain, fis);
}

// ----------------------------------------------------------------------------- parcellation
function parcellateBrain(v, brain, shape, sp, log, brainCore) {
  const mm = (x) => x / sp;
  const [X, Y, Z] = shape, N = v.length;
  const lab = new Uint8Array(N);
  const x3 = gather(v, brain, 3);
  const c = kmeans1d(x3, percentiles(x3, [15, 50, 85]));
  log(`  brain k-means centres: ${c.map((x) => x.toFixed(1)).join(' ')}`);
  const s = gaussian(v, shape, 0.5 / sp);
  const t1 = (c[0] + c[1]) / 2, t2 = (c[1] + c[2]) / 2;
  for (let p = 0; p < N; p++) if (brain[p]) lab[p] = s[p] < t1 ? CSF : s[p] < t2 ? CORTEX : WM;

  const bb = bbox(brain, shape), lo = bb.lo, hi = bb.hi, ext = [0, 1, 2].map((a) => hi[a] - lo[a] + 1);
  let imid = 0, nb = 0;
  for (let p = 0; p < N; p++) if (brain[p]) { imid += Math.floor(p / (Y * Z)); nb++; }
  imid /= nb;
  const distIn = edtSq(brainCore || brain, shape);   // squared, voxels
  const din = (p) => Math.sqrt(distIn[p]) * sp;

  // ---- ventricles
  const csf = new Uint8Array(N), strict = new Uint8Array(N);
  const sthr = t1 - 0.1 * (t1 - c[0]);
  for (let p = 0; p < N; p++) { csf[p] = lab[p] === CSF ? 1 : 0; strict[p] = csf[p] && s[p] < sthr ? 1 : 0; }
  const thick = and(dilateBall(erodeBall(strict, shape, mm(2.5)), shape, mm(2.5)), strict);
  let seeds = new Uint8Array(N);
  for (let p = 0; p < N; p++) seeds[p] = thick[p] && din(p) > 12 ? 1 : 0;
  {
    const L = label(seeds, shape);
    if (L.n) {
      const keep = new Uint8Array(L.n + 1);
      for (let i = 1; i <= L.n; i++) keep[i] = L.sizes[i] * sp ** 3 > 150 ? 1 : 0;
      seeds = keepLabels(L.lab, keep);
    }
  }
  const midThin = and(dilateBall(erodeBall(strict, shape, mm(1.0)), shape, mm(1.0)), strict);
  const growOk = new Uint8Array(N);
  for (let p = 0; p < N; p++) growOk[p] = midThin[p] && din(p) > 5 ? 1 : 0;
  let vent = growGeodesic6(seeds, growOk, shape, pyRound(mm(10)));
  if (any(vent)) {
    const kc = centerOfMass(vent, shape)[2];
    for (let p = 0; p < N; p++) {
      if (!vent[p]) continue;
      const i = Math.floor(p / (Y * Z)), k = p % Z;
      if (Math.abs(i - imid) <= mm(4) && k > kc + mm(3)) vent[p] = 0;
    }
    const L = label(vent, shape);
    if (L.n) {
      const keep = new Uint8Array(L.n + 1);
      for (let i = 1; i <= L.n; i++) keep[i] = L.sizes[i] * sp ** 3 > 300 ? 1 : 0;
      vent = keepLabels(L.lab, keep);
    }
  }
  log(`  ventricles: ${(count(vent) * sp ** 3 / 1000).toFixed(1)} cm3`);
  {
    const allow = new Uint8Array(N);
    for (let p = 0; p < N; p++) allow[p] = csf[p] && din(p) > 6 ? 1 : 0;
    vent = growGeodesic6(vent, allow, shape, pyRound(mm(1.0)));
  }
  for (let p = 0; p < N; p++) if (vent[p]) lab[p] = VENT;

  // ---- cerebellum: (a) posterior-fossa columns
  const XY = X * Y, has = new Uint8Array(XY), floor = new Float64Array(XY).fill(1e6);
  for (let q = 0; q < XY; q++) { const b = q * Z; for (let k = 0; k < Z; k++) if (brain[b + k]) { has[q] = 1; floor[q] = k; break; } }
  const postcols = new Uint8Array(XY);
  for (let i = 0; i < X; i++) for (let j = 0; j < Y; j++) postcols[i * Y + j] = has[i * Y + j] && j > lo[1] + 0.40 * ext[1] ? 1 : 0;
  const fv = [];
  for (let q = 0; q < XY; q++) if (postcols[q] && floor[q] < lo[2] + 0.5 * ext[2]) fv.push(floor[q]);
  const fthr = fv.length > 50 ? otsu(Float64Array.from(fv), 64) : lo[2] + 0.2 * ext[2];
  let pf = new Uint8Array(XY);
  for (let q = 0; q < XY; q++) pf[q] = postcols[q] && floor[q] < fthr ? 1 : 0;
  pf = closingIter2D(pf, [X, Y], Math.trunc(mm(3)));
  pf = fillHoles(pf, [X, Y]);
  pf = largestCC(pf, [X, Y]);
  pf = dilateIter2D(pf, [X, Y], Math.trunc(mm(4)));
  for (let q = 0; q < XY; q++) pf[q] = pf[q] && postcols[q] ? 1 : 0;
  log(`  posterior fossa floor threshold k<${fthr.toFixed(0)}; columns ${count(pf)}`);
  // (b) tentorium height per column
  const H = new Float64Array(XY).fill(-1);
  const sm = gaussian(v, shape, 0.8 / sp);
  const kLo = lo[2], kHi = Math.trunc(Math.min(Z, lo[2] + 0.6 * ext[2]));
  const gapThr = t1 + 0.3 * (c[1] - t1);
  for (let q = 0; q < XY; q++) {
    if (!pf[q]) continue;
    const b = q * Z;
    let tot = 0, start = -1;
    for (let k = kLo; k < kHi; k++) if (brain[b + k]) { tot++; if (start < 0) start = k - kLo; }
    if (tot < mm(12)) continue;
    if (start < 0) start = 0;
    let run = 0, seen = 0;
    for (let kk = start; kk < kHi - kLo; kk++) {
      if (!brain[b + kk + kLo]) { H[q] = kk + kLo; break; }
      if (sm[b + kk + kLo] > gapThr) { seen++; run = 0; }
      else {
        run++;
        if (seen * sp >= 10 && run * sp >= 1.0) { H[q] = kk + kLo - run; break; }
      }
    }
  }
  let nValid = 0;
  for (let q = 0; q < XY; q++) if (H[q] > 0) nValid++;
  log(`  tentorium columns found: ${nValid}`);
  let Hf;
  if (nValid > 50) {
    const Hm = new Float64Array(XY);
    for (let q = 0; q < XY; q++) Hm[q] = H[q] > 0 ? H[q] : NaN;
    const Hs = nanMedianFilter2D(Hm, [X, Y], Math.trunc(mm(9)) | 1);
    const good = new Uint8Array(XY);
    for (let q = 0; q < XY; q++) good[q] = Number.isNaN(Hs[q]) ? 0 : 1;
    const ind = nearestIndex2D(good, [X, Y]);
    const filled = new Float32Array(XY);
    for (let q = 0; q < XY; q++) filled[q] = Hs[ind[q]];
    Hf = gaussian(filled, [X, Y], mm(3));
  } else {
    Hf = new Float32Array(XY).fill(lo[2] + 0.33 * ext[2]);
  }
  const hLo = lo[2] + 0.10 * ext[2], hHi = lo[2] + 0.45 * ext[2];
  for (let q = 0; q < XY; q++) Hf[q] = Math.min(hHi, Math.max(hLo, Hf[q]));

  // ---- brainstem: anterior edge of the stem on the midline, ellipse behind it
  const stem = new Uint8Array(N);
  const i0 = Math.max(0, pyRound(imid - mm(2))), i1 = Math.min(X, pyRound(imid + mm(2)) + 1);
  const mid = new Uint8Array(Y * Z);   // (j, k)
  for (let i = i0; i < i1; i++) for (let j = 0; j < Y; j++) for (let k = 0; k < Z; k++) if (brain[(i * Y + j) * Z + k]) mid[j * Z + k] = 1;
  const k0 = lo[2];
  const im = Math.min(X - 1, Math.max(0, pyRound(imid)));
  let hfMax = -Infinity;
  for (let j = 0; j < Y; j++) hfMax = Math.max(hfMax, Hf[im * Y + j]);
  const kTop = Math.min(Z - 1, pyRound(Math.min(hfMax + mm(8), lo[2] + 0.5 * ext[2])));
  let jprev = null;
  const edge = new Map();
  for (let k = k0; k <= kTop; k++) {
    const runs = [];
    let cur = null;
    for (let j = 0; j < Y; j++) {
      if (mid[j * Z + k]) { if (cur && cur[1] === j - 1) cur[1] = j; else { cur = [j, j]; runs.push(cur); } }
    }
    if (!runs.length) continue;
    let ja;
    if (jprev === null) ja = runs[0][0];
    else {
      const cands = runs.filter((r) => r[1] >= jprev - mm(3)).map((r) => r[0]);
      if (cands.length) { ja = cands[0]; for (const x of cands) if (Math.abs(x - jprev) < Math.abs(ja - jprev)) ja = x; }
      else ja = jprev;
      ja = Math.trunc(Math.min(jprev + mm(2.5), Math.max(jprev - mm(2.5), ja)));
    }
    edge.set(k, ja);
    jprev = ja;
  }
  for (const [k, ja] of edge) {
    const t = (k - k0) / Math.max(1, kTop - k0);
    const depth = mm(16 + 12 * Math.exp(-(((t - 0.45) / 0.22) ** 2)));
    const halfW = mm(9 + 8 * Math.exp(-(((t - 0.45) / 0.25) ** 2)) + 4 * (t > 0.75 ? 1 : 0));
    const cj = ja + depth / 2;
    for (let i = 0; i < X; i++) {
      const a = ((i - imid) / halfW) ** 2;
      if (a > 1) continue;
      for (let j = 0; j < Y; j++) {
        if (a + ((j - cj) / (depth / 2)) ** 2 <= 1) { const p = (i * Y + j) * Z + k; if (brain[p]) stem[p] = 1; }
      }
    }
  }
  for (let p = 0; p < N; p++) if (lab[p] === VENT) stem[p] = 0;

  let cereb = new Uint8Array(N);
  for (let q = 0, p = 0; q < XY; q++) {
    const h = Hf[q], ok = pf[q];
    for (let k = 0; k < Z; k++, p++) cereb[p] = ok && k < h && brain[p] && !stem[p] && lab[p] !== VENT ? 1 : 0;
  }
  if (any(cereb)) cereb = largestCC(cereb, shape, 2);
  for (let p = 0; p < N; p++) {
    if (cereb[p] && lab[p] !== CSF) lab[p] = CEREB;
    if (stem[p] && lab[p] !== CSF) lab[p] = STEM;
  }

  // ---- deep nuclei: central ellipsoid below / around the lateral ventricles
  let centJ, centK;
  if (any(vent)) { const vc = centerOfMass(vent, shape); centJ = vc[1]; centK = vc[2] - mm(6); }
  else { centJ = lo[1] + 0.45 * ext[1]; centK = lo[2] + 0.52 * ext[2]; }
  const s2 = gaussian(v, shape, 2.0 / sp);
  const upperT = c[1] + 0.72 * (c[2] - c[1]);
  let cand = new Uint8Array(N);
  for (let i = 0, p = 0; i < X; i++) {
    const ei = ((i - imid) * sp / 30.0) ** 2;
    for (let j = 0; j < Y; j++) {
      const ej = ei + ((j - centJ) * sp / 32.0) ** 2;
      for (let k = 0; k < Z; k++, p++) {
        if (!brain[p] || ej + ((k - centK) * sp / 22.0) ** 2 > 1) continue;
        const l = lab[p];
        if (s2[p] > t1 && s2[p] < upperT && din(p) > 12 && l !== VENT && l !== STEM && l !== CEREB) cand[p] = 1;
      }
    }
  }
  cand = openingBall(cand, shape, mm(1.0));
  if (any(cand)) cand = largestCC(cand, shape, 4);
  for (let p = 0; p < N; p++) if (cand[p]) lab[p] = DEEP;
  return { lab, c, imid };
}

function labelOutside(v, head, brain, lab, shape, sp, sG06, log) {
  const mm = (x) => x / sp;
  const [X, Y, Z] = shape, N = v.length;
  const dOut = edtSq(not(brain), shape);
  const s = sG06;
  const xb = gather(v, brain, 5);
  const cb = kmeans1d(xb, percentiles(xb, [15, 50, 85]));
  const darkT = 0.5 * (cb[0] + cb[1]);
  const bb = bbox(brain, shape), blo = bb.lo, bhi = bb.hi, ext = [0, 1, 2].map((a) => bhi[a] - blo[a] + 1);

  // skull-base plane in the sagittal (j, k) plane
  const minK = (j0, j1) => {
    let km = Infinity;
    for (let i = 0; i < X; i++) for (let j = Math.max(0, j0); j < Math.min(Y, j1); j++) {
      const b = (i * Y + j) * Z;
      for (let k = 0; k < Math.min(Z, km); k++) if (brain[b + k]) { km = k; break; }
    }
    return km;
  };
  let kFront = minK(0, Math.trunc(blo[1] + 0.2 * ext[1]));
  if (!Number.isFinite(kFront)) kFront = blo[2] + 0.35 * ext[2];
  let kBack = minK(Math.trunc(blo[1] + 0.75 * ext[1]), Y);
  if (!Number.isFinite(kBack)) kBack = blo[2];
  const jFront = blo[1], jBack = bhi[1];
  const slope = (kBack - kFront) / Math.max(1, jBack - jFront);
  const plane = new Float64Array(Y);
  for (let j = 0; j < Y; j++) {
    const tj = Math.min(1, Math.max(0, (j - jFront) / Math.max(1, jBack - jFront)));
    plane[j] = kFront + (j - jFront) * slope + mm(6) * (1 - tj) - mm(6) * tj;
  }
  log(`  skull-base plane k_front=${kFront} k_back=${kBack}`);

  const d14 = mm(14) ** 2, d16 = mm(16) ** 2, d30 = mm(30) ** 2;
  let skull = new Uint8Array(N);
  for (let i = 0, p = 0; i < X; i++) for (let j = 0; j < Y; j++) {
    const pl = plane[j] - mm(12);
    for (let k = 0; k < Z; k++, p++) skull[p] = head[p] && !brain[p] && dOut[p] < d14 && s[p] < darkT && k >= pl ? 1 : 0;
  }
  skull = closingBall(skull, shape, mm(2.5));
  for (let p = 0; p < N; p++) if (skull[p] && !(head[p] && !brain[p] && dOut[p] < d16)) skull[p] = 0;
  skull = dropSmall(skull, shape, mm(1) ** 3 * 200);

  const jSplit = blo[1] + 0.50 * ext[1];
  const out = Uint8Array.from(lab);
  for (let i = 0, p = 0; i < X; i++) for (let j = 0; j < Y; j++) {
    for (let k = 0; k < Z; k++, p++) {
      if (!head[p]) { out[p] = 0; continue; }
      if (brain[p] || out[p]) continue;
      if (skull[p]) { out[p] = SKULL; continue; }
      const cranial = k >= plane[j];
      if (cranial && dOut[p] < d30) out[p] = SCALP;
      else out[p] = j < jSplit ? FACE : NECK;
    }
  }
  return out;
}

// -> { lab: Uint8Array (C order), head, brain }
export function segment(v, shape, sp, log = () => {}, progress = () => {}) {
  progress('Head mask', 0.05);
  const head = headMask(v, shape, sp);
  log(`  head voxels ${count(head)}`);
  progress('Brain mask', 0.15);
  const sG06 = gaussian(v, shape, 0.6 / sp);
  let { brain } = brainMask(v, head, shape, sp, sG06, log);
  progress('Brain mask', 0.5);
  brain = cutSpinalCord(brain, shape, sp, log).brain;
  const brainCore = brain;
  brain = addFissure(head, brain, shape, sp, log);
  log(`  brain volume ${(count(brain) * sp ** 3 / 1000).toFixed(0)} cm3`);
  progress('Brain regions', 0.6);
  const { lab } = parcellateBrain(v, brain, shape, sp, log, brainCore);
  progress('Scalp, skull, face, neck', 0.85);
  const out = labelOutside(v, head, brain, lab, shape, sp, sG06, log);
  void INF;
  return { lab: out, head, brain };
}
