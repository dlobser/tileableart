// In-browser port of bake/bake.py (+ volio.reorient_lps / crop / resample_iso): native slice stack
// -> LPS index order -> head crop -> isotropic resample -> uint8 intensity, heuristic labels and
// half-resolution direction fields in the viewer's file layout (i fastest).
import { gaussian, percentiles, bbox, pyRound, otsu } from './imgproc.js';
import { headMask, segment, REGIONS } from './segment.js';

// same arithmetic as numpy.linalg.norm(axis=0), so crop margins (ceil(mm / spacing)) match bake.py bit for bit
const norm3 = (v) => Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);

// native: typed array of slices (s * R + r) * C + c ; geom: { dims:[C,R,S], M:[[...3 rows] x 3 cols], origin, positions, gap }
// opts: { maxDim, labelMode: 'anatomy' (heuristic head regions, default) | 'bands' (intensity bands, any subject) }
export function bakeVolume(native, geom, opts, progress = () => {}, log = () => {}) {
  const maxDim = opts.maxDim || 224;
  const bands = opts.labelMode === 'bands';
  const [C, R, S] = geom.dims;
  const nStride = [1, C, R * C];
  // ---- reorient to LPS (volio.reorient_lps): greedy max |cos| assignment of array axes to world axes
  const M = geom.M;                       // M[w][a]: world component w of array axis a (mm per index)
  const colNorm = [0, 1, 2].map((a) => norm3([M[0][a], M[1][a], M[2][a]]));
  const absd = (w, a) => Math.abs(M[w][a] / colNorm[a]);
  const perm = [null, null, null], used = new Set();
  for (let it = 0; it < 3; it++) {
    let best = null;
    for (let a = 0; a < 3; a++) {
      if (used.has(a)) continue;
      for (let w = 0; w < 3; w++) {
        if (perm[w] !== null) continue;
        if (best === null || absd(w, a) > absd(best[0], best[1])) best = [w, a];
      }
    }
    perm[best[0]] = best[1]; used.add(best[1]);
  }
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], origin = [...geom.origin], flip = [false, false, false];
  const n = [0, 1, 2].map((w) => geom.dims[perm[w]]);
  for (let w = 0; w < 3; w++) for (let r = 0; r < 3; r++) A[r][w] = M[r][perm[w]];
  for (let w = 0; w < 3; w++) {
    if (A[w][w] < 0) {
      flip[w] = true;
      for (let r = 0; r < 3; r++) { origin[r] += A[r][w] * (n[w] - 1); A[r][w] = -A[r][w]; }
    }
  }
  const sp = [0, 1, 2].map((w) => norm3([A[0][w], A[1][w], A[2][w]]));
  log(`LPS-reoriented [${n.join(', ')}], spacing ${sp.map((x) => x.toFixed(3)).join(' x ')} mm`);
  for (let w = 0; w < 3; w++) log(`   axis ${'ijk'[w]}: [${[0, 1, 2].map((r) => (A[r][w] / sp[w]).toFixed(3)).join(', ')}]`);

  // native coordinate (fractional, along array axis perm[w]) for LPS view coordinate x
  const sliceAxis = 2, pos = geom.positions, gap = geom.gap;
  const toNative = (w, x) => {
    const a = perm[w];
    let u = flip[w] ? n[w] - 1 - x : x;
    if (a === sliceAxis && pos && pos.length > 1) {
      // non-uniform slice positions: map the uniform-model coordinate onto the real positions
      const t = pos[0] + u * gap;
      if (t <= pos[0]) u = 0;
      else if (t >= pos[pos.length - 1]) u = pos.length - 1;
      else {
        let lo = 0, hi = pos.length - 1;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pos[mid] <= t) lo = mid; else hi = mid; }
        u = lo + (t - pos[lo]) / Math.max(1e-9, pos[hi] - pos[lo]);
      }
    }
    return u;
  };

  // ---- head bbox on the native grid (coarse ~2 mm subsample)
  const headBBox = (sample, shape, spv, marginMm) => {
    const f = spv.map((s) => Math.max(1, Math.floor(2.0 / s)));
    const sd = shape.map((x, w) => Math.ceil(x / f[w]));
    const small = new Float32Array(sd[0] * sd[1] * sd[2]);
    sample(small, sd, f);
    const m = bands ? foregroundMask(small, sd) : headMask(small, sd, (spv[0] * f[0] + spv[1] * f[1] + spv[2] * f[2]) / 3);
    const b = bbox(m, sd) || (bands ? { lo: [0, 0, 0], hi: sd.map((x) => x - 1) } : null);
    if (!b) throw new Error('Could not find a head in this series. If it is not a head MRI, tick "Skip anatomical labelling".');
    const lo = [0, 1, 2].map((w) => Math.min(shape[w], Math.max(0, b.lo[w] * f[w] - Math.ceil(marginMm / spv[w]))));
    const hi = [0, 1, 2].map((w) => Math.min(shape[w], Math.max(0, (b.hi[w] + 1) * f[w] + Math.ceil(marginMm / spv[w]))));
    return { lo, hi };
  };
  const nativeSample = (small, sd, f) => {
    const off = [0, 1, 2].map((w) => {
      const o = new Float64Array(sd[w]), st = nStride[perm[w]];
      for (let t = 0; t < sd[w]; t++) { const x = t * f[w]; o[t] = (flip[w] ? n[w] - 1 - x : x) * st; }
      return o;
    });
    let p = 0;
    for (let a = 0; a < sd[0]; a++) for (let b = 0; b < sd[1]; b++) { const ab = off[0][a] + off[1][b]; for (let c = 0; c < sd[2]; c++) small[p++] = native[ab + off[2][c]]; }
  };
  progress(bands ? 'Finding the subject' : 'Finding the head', 0.02);
  let bb = headBBox(nativeSample, n, sp, 8.0);
  const lo = bb.lo, hi = bb.hi;
  log(`head crop (native grid) lo [${lo.join(', ')}] hi [${hi.join(', ')}]`);
  for (let w = 0; w < 3; w++) for (let r = 0; r < 3; r++) origin[r] += A[r][w] * lo[w];
  const nc = [0, 1, 2].map((w) => hi[w] - lo[w]);
  const extent = nc.map((x, w) => x * sp[w]);
  let spacing = Math.max(Math.min(...sp), Math.max(...extent) / maxDim);
  spacing = Math.ceil(spacing * 1000) / 1000;

  // ---- isotropic resample (trilinear, clamped to the crop like scipy mode='nearest')
  progress('Resampling', 0.04);
  const resampleNative = (spc) => {
    const shape = nc.map((x, w) => Math.max(1, Math.floor((x - 1) * sp[w] / spc) + 1));
    const tabs = [0, 1, 2].map((w) => {
      const m = shape[w], o0 = new Float64Array(m), o1 = new Float64Array(m), wt = new Float64Array(m);
      const st = nStride[perm[w]], na = geom.dims[perm[w]], step = spc / sp[w];
      for (let t = 0; t < m; t++) {
        const x = Math.min(hi[w] - 1, Math.max(lo[w], lo[w] + t * step));
        let u = toNative(w, x);
        u = Math.min(na - 1, Math.max(0, u));
        const i0 = Math.floor(u), i1 = Math.min(na - 1, i0 + 1);
        o0[t] = i0 * st; o1[t] = i1 * st; wt[t] = u - i0;
      }
      return { o0, o1, wt };
    });
    return { shape, data: trilinear(native, shape, tabs) };
  };
  let { shape, data: v } = resampleNative(spacing);
  const debugIso = opts.debugIso ? { shape: shape.slice(), data: v.slice() } : null;
  for (let w = 0; w < 3; w++) for (let r = 0; r < 3; r++) A[r][w] = A[r][w] / sp[w] * spacing;
  const spIso = [0, 1, 2].map((w) => norm3([A[0][w], A[1][w], A[2][w]]));

  // ---- tight crop on the isotropic grid
  bb = headBBox((small, sd, f) => {
    let p = 0;
    for (let a = 0; a < sd[0]; a++) for (let b = 0; b < sd[1]; b++) for (let c = 0; c < sd[2]; c++) small[p++] = v[((a * f[0]) * shape[1] + b * f[1]) * shape[2] + c * f[2]];
  }, shape, spIso, 4 * spacing);
  log(`resampled [${shape.join(', ')}]; head crop lo [${bb.lo.join(', ')}] hi [${bb.hi.join(', ')}]`);
  ({ shape, data: v } = cropCopy(v, shape, bb.lo, bb.hi));
  for (let w = 0; w < 3; w++) for (let r = 0; r < 3; r++) origin[r] += A[r][w] * bb.lo[w];
  while (Math.max(...shape) > maxDim) {   // safety (should not trigger)
    const sp0 = spacing;
    spacing *= 1.02;
    const step = spacing / sp0, ns = shape.map((x) => Math.max(1, Math.floor((x - 1) / step) + 1));
    const st = [shape[1] * shape[2], shape[2], 1];
    const tabs = [0, 1, 2].map((w) => {
      const m = ns[w], o0 = new Float64Array(m), o1 = new Float64Array(m), wt = new Float64Array(m);
      for (let t = 0; t < m; t++) { const u = Math.min(shape[w] - 1, t * step), i0 = Math.floor(u), i1 = Math.min(shape[w] - 1, i0 + 1); o0[t] = i0 * st[w]; o1[t] = i1 * st[w]; wt[t] = u - i0; }
      return { o0, o1, wt };
    });
    v = trilinear(v, ns, tabs); shape = ns;
    for (let w = 0; w < 3; w++) for (let r = 0; r < 3; r++) A[r][w] *= step;
  }
  const [X, Y, Z] = shape;
  log(`isotropic ${spacing.toFixed(3)} mm, dims [${shape.join(', ')}]`);

  // ---- intensity normalisation (percentiles 0.5 / 99.8 of head / foreground voxels) and labels
  const N = X * Y * Z, u8c = new Uint8Array(N);
  let lab, regions;
  const normalise = (mask) => {
    let nh = 0;
    for (let i = 0; i < N; i++) if (mask[i]) nh++;
    const hv = new Float32Array(nh);
    for (let i = 0, o = 0; i < N; i++) if (mask[i]) hv[o++] = v[i];
    const [pLo, pHi] = nh ? percentiles(hv, [0.5, 99.8]) : [0, 1];
    const sc = 255 / Math.max(pHi - pLo, 1e-6);
    for (let i = 0; i < N; i++) u8c[i] = pyRound(Math.min(255, Math.max(0, (v[i] - pLo) * sc)));
  };
  if (bands) {
    progress('Intensity bands', 0.3);
    const fg = foregroundMask(v, shape);
    normalise(fg);
    ({ lab, regions } = bandLabels(u8c, fg, log));
  } else {
    progress('Head mask', 0.06);
    // heuristic segmentation; its head mask is the same computation as bake.py's
    let seg;
    try { seg = segment(v, shape, spacing, log, (stage, f) => progress(stage, 0.06 + 0.8 * f)); } catch (e) {
      throw new Error(`The head labelling failed (${e.message}). If this is not a head MRI, tick "Skip anatomical labelling" to use intensity bands instead.`);
    }
    const head = seg.head;
    normalise(head);
    lab = seg.lab;
    for (let i = 0; i < N; i++) if (!head[i] && lab[i] <= 4) lab[i] = 0;
    regions = null;
  }
  v = null;

  // ---- direction fields at half resolution
  progress('Direction fields', 0.88);
  const df = directionFields(u8c, shape);
  log(`direction fields [${df.dims.join(', ')}]`);

  // ---- outputs in the viewer layout (i fastest)
  progress('Writing', 0.97);
  const intensity = new Uint8Array(N), labels = new Uint8Array(N);
  for (let i = 0, p = 0; i < X; i++) for (let j = 0; j < Y; j++) for (let k = 0; k < Z; k++, p++) {
    const o = (k * Y + j) * X + i;
    intensity[o] = u8c[p]; labels[o] = lab[p];
  }
  const counts = new Array(256).fill(0);
  for (let i = 0; i < N; i++) counts[labels[i]]++;
  regions = regions ? regions.map((r) => ({ ...r, voxels: counts[r.id] })) : regionMeta(counts);
  for (const r of regions) log(`  ${String(r.id).padStart(2)} ${r.name.padEnd(13)} ${String(counts[r.id]).padStart(9)}  (${(counts[r.id] * spacing ** 3 / 1000).toFixed(1)} cm3)`);
  return {
    regions, labelMode: bands ? 'bands' : 'anatomy', debugIso, dims: shape, spacing, dirDims: df.dims, intensity, labels, normal: df.normal, tangent: df.tangent, counts,
    affine: [[A[0][0], A[0][1], A[0][2], origin[0]], [A[1][0], A[1][1], A[1][2], origin[1]], [A[2][0], A[2][1], A[2][2], origin[2]]],
  };
}

function trilinear(src, shape, tabs) {
  const [na, nb, nc] = shape, out = new Float32Array(na * nb * nc);
  const [ta, tb, tc] = tabs;
  let p = 0;
  for (let a = 0; a < na; a++) {
    const a0 = ta.o0[a], a1 = ta.o1[a], wa = ta.wt[a];
    for (let b = 0; b < nb; b++) {
      const b0 = tb.o0[b], b1 = tb.o1[b], wb = tb.wt[b];
      const q00 = a0 + b0, q01 = a0 + b1, q10 = a1 + b0, q11 = a1 + b1;
      for (let c = 0; c < nc; c++, p++) {
        const c0 = tc.o0[c], c1 = tc.o1[c], wc = tc.wt[c];
        const v00 = src[q00 + c0] + (src[q00 + c1] - src[q00 + c0]) * wc;
        const v01 = src[q01 + c0] + (src[q01 + c1] - src[q01 + c0]) * wc;
        const v10 = src[q10 + c0] + (src[q10 + c1] - src[q10 + c0]) * wc;
        const v11 = src[q11 + c0] + (src[q11 + c1] - src[q11 + c0]) * wc;
        const v0 = v00 + (v01 - v00) * wb, v1 = v10 + (v11 - v10) * wb;
        out[p] = v0 + (v1 - v0) * wa;
      }
    }
  }
  return out;
}

function cropCopy(v, shape, lo, hi) {
  const ns = [0, 1, 2].map((w) => hi[w] - lo[w]), out = new Float32Array(ns[0] * ns[1] * ns[2]);
  let p = 0;
  for (let i = lo[0]; i < hi[0]; i++) for (let j = lo[1]; j < hi[1]; j++) {
    const b = (i * shape[1] + j) * shape[2];
    out.set(v.subarray(b + lo[2], b + hi[2]), p); p += ns[2];
  }
  return { shape: ns, data: out };
}

// ------------------------------------------------------------------ direction fields (bake.direction_fields)
export function directionFields(u8, shape, sigmaGrad = 1.0, sigmaTensor = 2.5) {
  const [X, Y, Z] = shape, hx = (X + 1) >> 1, hy = (Y + 1) >> 1, hz = (Z + 1) >> 1;
  const hs = [hx, hy, hz], Nh = hx * hy * hz;
  const h = new Float32Array(Nh);
  const cl = (x, n) => Math.min(n - 1, x);   // edge padding
  for (let a = 0, p = 0; a < hx; a++) for (let b = 0; b < hy; b++) for (let c = 0; c < hz; c++, p++) {
    let s = 0;
    for (let da = 0; da < 2; da++) for (let db = 0; db < 2; db++) {
      const base = (cl(2 * a + da, X) * Y + cl(2 * b + db, Y)) * Z;
      s += u8[base + cl(2 * c, Z)] + u8[base + cl(2 * c + 1, Z)];
    }
    h[p] = s / 8;
  }
  const g = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((o) => gaussian(h, hs, sigmaGrad, o));
  const T = [];
  for (let a = 0; a < 3; a++) for (let b = a; b < 3; b++) {
    const prod = new Float32Array(Nh), ga = g[a], gb = g[b];
    for (let i = 0; i < Nh; i++) prod[i] = ga[i] * gb[i];
    T.push(gaussian(prod, hs, sigmaTensor));
  }
  const [txx, txy, txz, tyy, tyz, tzz] = T;
  const normal = new Uint8Array(Nh * 3), tangent = new Uint8Array(Nh * 3);
  const Am = new Float64Array(9), V = new Float64Array(9);
  const enc = (out, o, x, y, z) => {
    const l = Math.max(Math.hypot(x, y, z), 1e-8);
    out[o] = Math.min(255, Math.max(0, pyRound(x / l * 127.5 + 127.5)));
    out[o + 1] = Math.min(255, Math.max(0, pyRound(y / l * 127.5 + 127.5)));
    out[o + 2] = Math.min(255, Math.max(0, pyRound(z / l * 127.5 + 127.5)));
  };
  for (let a = 0, p = 0; a < hx; a++) for (let b = 0; b < hy; b++) for (let c = 0; c < hz; c++, p++) {
    Am[0] = txx[p]; Am[1] = txy[p]; Am[2] = txz[p];
    Am[3] = txy[p]; Am[4] = tyy[p]; Am[5] = tyz[p];
    Am[6] = txz[p]; Am[7] = tyz[p]; Am[8] = tzz[p];
    jacobi3(Am, V);
    let imax = 0, imin = 0;
    for (let e = 1; e < 3; e++) { if (Am[4 * e] > Am[4 * imax]) imax = e; if (Am[4 * e] < Am[4 * imin]) imin = e; }
    if (imax === imin) { imax = 2; imin = 0; }
    const o = ((c * hy + b) * hx + a) * 3;
    enc(normal, o, V[imax], V[3 + imax], V[6 + imax]);
    enc(tangent, o, V[imin], V[3 + imin], V[6 + imin]);
  }
  return { dims: hs, normal, tangent };
}

// cyclic Jacobi for a symmetric 3x3 (row-major A, modified in place: eigenvalues on the diagonal);
// V receives the eigenvectors as columns
function jacobi3(A, V) {
  V.fill(0); V[0] = V[4] = V[8] = 1;
  for (let sweep = 0; sweep < 12; sweep++) {
    const off = A[1] * A[1] + A[2] * A[2] + A[5] * A[5];
    const dg = A[0] * A[0] + A[4] * A[4] + A[8] * A[8];
    if (off <= 1e-24 * dg || off === 0) return;
    for (const [pp, qq] of PAIRS) {
      const apq = A[pp * 3 + qq];
      if (apq === 0) continue;
      const theta = (A[qq * 3 + qq] - A[pp * 3 + pp]) / (2 * apq);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = A[k * 3 + pp], akq = A[k * 3 + qq];
        A[k * 3 + pp] = c * akp - s * akq; A[k * 3 + qq] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = A[pp * 3 + k], aqk = A[qq * 3 + k];
        A[pp * 3 + k] = c * apk - s * aqk; A[qq * 3 + k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = V[k * 3 + pp], vkq = V[k * 3 + qq];
        V[k * 3 + pp] = c * vkp - s * vkq; V[k * 3 + qq] = s * vkp + c * vkq;
      }
    }
  }
}
const PAIRS = [[0, 1], [0, 2], [1, 2]];

export function regionMeta(counts) {
  return REGIONS.map(([id, name, color]) => ({ id, name, color, voxels: counts[id] || 0 }));
}

// ------------------------------------------------------------------ intensity-band labelling (any subject)
// foreground: lightly smoothed values above half-way between the minimum and an Otsu threshold
export function foregroundMask(v, shape) {
  const s = gaussian(v, shape, 1.0);
  let mn = Infinity;
  for (let i = 0; i < s.length; i++) if (s[i] < mn) mn = s[i];
  const t = otsu(s);
  const thr = mn + 0.5 * (t - mn);
  const m = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) m[i] = s[i] > thr ? 1 : 0;
  return m;
}

export const BAND_REGIONS = [
  [1, 'Darkest', '#4a6fe3'], [2, 'Dark', '#5fb4d9'], [3, 'Middle', '#8fd18a'], [4, 'Bright', '#f2b84b'], [5, 'Brightest', '#e8603c'],
];
// foreground voxels split into equal-count bands of normalised intensity
function bandLabels(u8, fg, log) {
  const hist = new Float64Array(256);
  let n = 0;
  for (let i = 0; i < u8.length; i++) if (fg[i]) { hist[u8[i]]++; n++; }
  const nb = BAND_REGIONS.length, edge = new Uint8Array(256);
  let acc = 0;
  for (let x = 0; x < 256; x++) { edge[x] = Math.min(nb - 1, Math.floor((acc + hist[x] / 2) / Math.max(1, n) * nb)); acc += hist[x]; }
  const lab = new Uint8Array(u8.length);
  for (let i = 0; i < u8.length; i++) if (fg[i]) lab[i] = 1 + edge[u8[i]];
  log(`  intensity bands: ${n} foreground voxels in ${nb} bands`);
  return { lab, regions: BAND_REGIONS.map(([id, name, color]) => ({ id, name, color, voxels: 0 })) };
}
