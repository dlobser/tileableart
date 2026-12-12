// numpy / scipy.ndimage equivalents used by the in-browser bake (scan worker).
//
// Arrays are flat typed arrays in C order like numpy: shape [n0, n1, n2] is indexed
// (i * n1 + j) * n2 + k (last axis fastest). 2-D arrays use shape [n0, n1]. Masks are Uint8Array 0/1.
// Behaviour follows scipy where it matters (gaussian_filter truncate 4 / mode 'reflect', exact
// Euclidean distance transform, 6- / 4-connected labelling, border handling of binary erosion).

export const INF = 1e20;

export const size = (shape) => shape.reduce((a, b) => a * b, 1);

// Python's round(): half to even
export function pyRound(x) {
  const r = Math.round(x);
  return (Math.abs(x % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

function reflectIndex(i, n) {
  if (n === 1) return 0;
  const p = 2 * n;
  i = ((i % p) + p) % p;
  return i < n ? i : p - 1 - i;
}

// correlation weights for offsets -r..r (scipy gaussian_filter1d: kernel reversed, so a first-order
// filter gives +d/dx)
export function gaussWeights(sigma, order = 0) {
  const r = Math.floor(4 * sigma + 0.5), w = new Float64Array(2 * r + 1);
  let s = 0;
  for (let x = -r; x <= r; x++) { w[x + r] = Math.exp(-0.5 * x * x / (sigma * sigma)); s += w[x + r]; }
  for (let x = -r; x <= r; x++) w[x + r] /= s;
  if (order === 1) for (let x = -r; x <= r; x++) w[x + r] *= x / (sigma * sigma);
  else if (order !== 0) throw new Error('gaussian order > 1 not implemented');
  return w;
}

// 1-D correlation along one axis, mode 'reflect' (or 'nearest')
export function correlateAxis(src, shape, ax, w, dst, mode = 'reflect') {
  const r = (w.length - 1) >> 1, n = shape[ax];
  let outer = 1, inner = 1;
  for (let i = 0; i < ax; i++) outer *= shape[i];
  for (let i = ax + 1; i < shape.length; i++) inner *= shape[i];
  dst = dst || new Float32Array(src.length);
  const idx = new Int32Array(n + 2 * r);
  for (let t = 0; t < n + 2 * r; t++) idx[t] = mode === 'nearest' ? Math.min(n - 1, Math.max(0, t - r)) : reflectIndex(t - r, n);
  if (inner === 1) {
    const line = new Float64Array(n + 2 * r);
    for (let o = 0; o < outer; o++) {
      const base = o * n;
      for (let t = 0; t < n + 2 * r; t++) line[t] = src[base + idx[t]];
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let q = 0; q <= 2 * r; q++) s += w[q] * line[i + q];
        dst[base + i] = s;
      }
    }
  } else {
    const acc = new Float64Array(inner);
    for (let o = 0; o < outer; o++) {
      for (let i = 0; i < n; i++) {
        acc.fill(0);
        for (let q = 0; q <= 2 * r; q++) {
          const wq = w[q];
          if (wq === 0) continue;
          const sb = (o * n + idx[i + q]) * inner;
          for (let x = 0; x < inner; x++) acc[x] += wq * src[sb + x];
        }
        const db = (o * n + i) * inner;
        for (let x = 0; x < inner; x++) dst[db + x] = acc[x];
      }
    }
  }
  return dst;
}

// scipy.ndimage.gaussian_filter(src, sigma, order) -> new Float32Array
export function gaussian(src, shape, sigma, orders = null, mode = 'reflect') {
  let cur = src, A = null, B = null;
  const nd = shape.length;
  for (let ax = 0; ax < nd; ax++) {
    const sg = Array.isArray(sigma) ? sigma[ax] : sigma, od = orders ? orders[ax] : 0;
    if (!(sg > 1e-15)) continue;
    const w = gaussWeights(sg, od);
    let dst;
    if (cur === A) dst = B = B || new Float32Array(src.length);
    else dst = A = A || new Float32Array(src.length);
    correlateAxis(cur, shape, ax, w, dst, mode);
    cur = dst;
  }
  return cur === src ? Float32Array.from(src) : cur;
}

// numpy.percentile (linear interpolation) of values -> array of results
export function percentiles(values, qs) {
  const a = Float32Array.from(values).sort(), n = a.length;
  if (!n) return qs.map(() => NaN);
  return qs.map((q) => {
    const pos = q / 100 * (n - 1), lo = Math.floor(pos), hi = Math.min(n - 1, lo + 1), f = pos - lo;
    return a[lo] + (a[hi] - a[lo]) * f;
  });
}

// values of src where mask (or all), every `step`-th -> Float32Array
export function gather(src, mask, step = 1) {
  let n = 0;
  if (mask) { for (let i = 0; i < mask.length; i++) if (mask[i]) n++; } else n = src.length;
  const out = new Float32Array(Math.ceil(n / step));
  let c = 0, o = 0;
  for (let i = 0; i < src.length; i++) {
    if (mask && !mask[i]) continue;
    if (c++ % step === 0) out[o++] = src[i];
  }
  return out;
}

// segment.otsu: threshold from a numpy-style histogram (bin centres)
export function otsu(x, bins = 256) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < x.length; i++) { const v = x[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  if (!(mx > mn)) { mn -= 0.5; mx += 0.5; }
  const h = new Float64Array(bins), wd = (mx - mn) / bins;
  for (let i = 0; i < x.length; i++) {
    let b = Math.floor((x[i] - mn) / (mx - mn) * bins);
    if (b >= bins) b = bins - 1; if (b < 0) b = 0;
    h[b]++;
  }
  let w0 = 0, s0 = 0, mt = 0, tot = 0;
  for (let b = 0; b < bins; b++) { const c = mn + (b + 0.5) * wd; mt += h[b] * c; tot += h[b]; }
  let best = -1, arg = 0;
  for (let b = 0; b < bins; b++) {
    const c = mn + (b + 0.5) * wd;
    w0 += h[b]; s0 += h[b] * c;
    const w1 = tot - w0, m0 = s0 / Math.max(w0, 1), m1 = (mt - s0) / Math.max(w1, 1);
    const v = w0 * w1 * (m0 - m1) * (m0 - m1);
    if (v > best) { best = v; arg = b; }
  }
  return mn + (arg + 0.5) * wd;
}

// segment.kmeans1d -> sorted centres
export function kmeans1d(x, init, iters = 30) {
  let c = Float64Array.from(init);
  const K = c.length, sum = new Float64Array(K), cnt = new Float64Array(K);
  for (let it = 0; it < iters; it++) {
    sum.fill(0); cnt.fill(0);
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      let bk = 0, bd = Math.abs(v - c[0]);
      for (let k = 1; k < K; k++) { const d = Math.abs(v - c[k]); if (d < bd) { bd = d; bk = k; } }
      sum[bk] += v; cnt[bk]++;
    }
    const nc = c.map((ck, k) => (cnt[k] ? sum[k] / cnt[k] : ck));
    let close = true;
    for (let k = 0; k < K; k++) if (Math.abs(nc[k] - c[k]) > 1e-8 + 1e-5 * Math.abs(c[k])) close = false;
    if (close) break;
    c = nc;
  }
  return Array.from(c).sort((a, b) => a - b);
}

// ------------------------------------------------------------------ connected components
// 6-connected (3-D) / 4-connected (2-D) like scipy's default structure; labels in raster order.
export function label(mask, shape) {
  const N = mask.length, lab = new Int32Array(N), stack = new Int32Array(N);
  const nd = shape.length, [n0, n1, n2] = nd === 3 ? shape : [1, shape[0], shape[1]];
  const s1 = n2, s0 = n1 * n2;
  const sizes = [0];
  let n = 0;
  for (let p0 = 0; p0 < N; p0++) {
    if (!mask[p0] || lab[p0]) continue;
    n++;
    let sp = 0, cnt = 0;
    stack[sp++] = p0; lab[p0] = n;
    while (sp) {
      const p = stack[--sp]; cnt++;
      const i = (p / s0) | 0, rem = p - i * s0, j = (rem / s1) | 0, k = rem - j * s1;
      if (k > 0 && mask[p - 1] && !lab[p - 1]) { lab[p - 1] = n; stack[sp++] = p - 1; }
      if (k < n2 - 1 && mask[p + 1] && !lab[p + 1]) { lab[p + 1] = n; stack[sp++] = p + 1; }
      if (j > 0 && mask[p - s1] && !lab[p - s1]) { lab[p - s1] = n; stack[sp++] = p - s1; }
      if (j < n1 - 1 && mask[p + s1] && !lab[p + s1]) { lab[p + s1] = n; stack[sp++] = p + s1; }
      if (i > 0 && mask[p - s0] && !lab[p - s0]) { lab[p - s0] = n; stack[sp++] = p - s0; }
      if (i < n0 - 1 && mask[p + s0] && !lab[p + s0]) { lab[p + s0] = n; stack[sp++] = p + s0; }
    }
    sizes.push(cnt);
  }
  return { lab, n, sizes };
}

// per-label count of weight mask (ndi.sum(weight, lab, 1..n))
export function sumPerLabel(lab, n, weight) {
  const s = new Float64Array(n + 1);
  for (let i = 0; i < lab.length; i++) if (lab[i] && (!weight || weight[i])) s[lab[i]]++;
  return s;
}

export function keepLabels(lab, keepSet) {
  const out = new Uint8Array(lab.length);
  for (let i = 0; i < lab.length; i++) if (lab[i] && keepSet[lab[i]]) out[i] = 1;
  return out;
}

// segment.largest_cc(m, n)
export function largestCC(mask, shape, nKeep = 1) {
  const { lab, n, sizes } = label(mask, shape);
  if (!n) return mask;
  const order = Array.from({ length: n }, (_, i) => i + 1).sort((a, b) => sizes[b] - sizes[a] || a - b);
  const keep = new Uint8Array(n + 1);
  for (let i = 0; i < Math.min(nKeep, n); i++) keep[order[i]] = 1;
  return keepLabels(lab, keep);
}

// ------------------------------------------------------------------ distance transforms
// Felzenszwalb & Huttenlocher lower envelope, squared distances. v (Int32) / z (Float64) scratch.
function dt1d(f, d, n, v, z, site) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let vk = v[k];
    let s = ((f[q] + q * q) - (f[vk] + vk * vk)) / (2 * q - 2 * vk);
    while (s <= z[k]) {
      k--; vk = v[k];
      s = ((f[q] + q * q) - (f[vk] + vk * vk)) / (2 * q - 2 * vk);
    }
    k++;
    v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const vk = v[k];
    d[q] = (q - vk) * (q - vk) + f[vk];
    if (site) site[q] = vk;
  }
}

// squared Euclidean distance from every nonzero element of `mask` to the nearest zero element
// (scipy.ndimage.distance_transform_edt(mask)**2). Zero elements get 0. 2-D or 3-D.
export function edtSq(mask, shape) {
  const nd = shape.length, [n0, n1, n2] = nd === 3 ? shape : [1, shape[0], shape[1]];
  const N = mask.length, D = new Float32Array(N);
  const m = Math.max(n0, n1, n2);
  const f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
  // last axis: exact 1-D distance by two scans
  for (let base = 0; base < N; base += n2) {
    let last = -INF;
    for (let k = 0; k < n2; k++) { if (!mask[base + k]) last = k; d[k] = last <= -INF ? INF : k - last; }
    last = INF;
    for (let k = n2 - 1; k >= 0; k--) {
      if (!mask[base + k]) last = k;
      const dd = last >= INF ? INF : last - k;
      const x = Math.min(d[k], dd);
      D[base + k] = x >= INF ? INF : x * x;
    }
  }
  const pass = (n, stride, count, baseOf) => {
    for (let c = 0; c < count; c++) {
      const b = baseOf(c);
      for (let t = 0; t < n; t++) f[t] = D[b + t * stride];
      dt1d(f, d, n, v, z, null);
      for (let t = 0; t < n; t++) D[b + t * stride] = d[t] > INF ? INF : d[t];
    }
  };
  if (n1 > 1) pass(n1, n2, n0 * n2, (c) => ((c / n2) | 0) * n1 * n2 + (c % n2));
  if (n0 > 1) pass(n0, n1 * n2, n1 * n2, (c) => c);
  return D;
}

// 2-D: for every element, flat index of the nearest nonzero element of `feat`
// (scipy distance_transform_edt(~feat, return_indices=True) combined to a flat index)
export function nearestIndex2D(feat, shape) {
  const [n0, n1] = shape, N = n0 * n1;
  const f1 = new Float64Array(N), col = new Int32Array(N);
  for (let i = 0; i < n0; i++) {
    const b = i * n1;
    let last = -1;
    for (let j = 0; j < n1; j++) { if (feat[b + j]) last = j; col[b + j] = last; f1[b + j] = last < 0 ? INF : (j - last) * (j - last); }
    last = -1;
    for (let j = n1 - 1; j >= 0; j--) {
      if (feat[b + j]) last = j;
      if (last >= 0) { const dd = (last - j) * (last - j); if (dd < f1[b + j]) { f1[b + j] = dd; col[b + j] = last; } }
    }
  }
  const out = new Int32Array(N);
  const f = new Float64Array(n0), d = new Float64Array(n0), v = new Int32Array(n0), z = new Float64Array(n0 + 1), site = new Int32Array(n0);
  for (let j = 0; j < n1; j++) {
    for (let i = 0; i < n0; i++) f[i] = f1[i * n1 + j];
    dt1d(f, d, n0, v, z, site);
    for (let i = 0; i < n0; i++) { const si = site[i]; out[i * n1 + j] = si * n1 + col[si * n1 + j]; }
  }
  return out;
}

export function not(m) { const o = new Uint8Array(m.length); for (let i = 0; i < m.length; i++) o[i] = m[i] ? 0 : 1; return o; }

// segment.binary_dilate_ball / binary_erode_ball (EDT based, no border effect)
export function dilateBall(m, shape, r) {
  const D = edtSq(not(m), shape), r2 = r * r, o = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) o[i] = D[i] <= r2 ? 1 : 0;
  return o;
}
export function erodeBall(m, shape, r) {
  const D = edtSq(m, shape), r2 = r * r, o = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) o[i] = D[i] > r2 ? 1 : 0;
  return o;
}

// radius of segment.ball(r)
export const ballR = (r) => Math.max(1, pyRound(r));

// ndi.binary_erosion(m, ball(R)) with scipy's border_value=0 (elements within R of the edge go)
function erodeBallBorder(m, shape, R) {
  const D = edtSq(m, shape), R2 = R * R, o = new Uint8Array(m.length);
  const nd = shape.length, [n0, n1, n2] = nd === 3 ? shape : [1, shape[0], shape[1]];
  const ok0 = (i) => nd < 3 || (i >= R && i <= n0 - 1 - R);
  let p = 0;
  for (let i = 0; i < n0; i++) {
    const a = ok0(i);
    for (let j = 0; j < n1; j++) {
      const b = a && j >= R && j <= n1 - 1 - R;
      for (let k = 0; k < n2; k++, p++) o[p] = b && k >= R && k <= n2 - 1 - R && D[p] > R2 ? 1 : 0;
    }
  }
  return o;
}
function dilateBallInt(m, shape, R) {
  const D = edtSq(not(m), shape), R2 = R * R, o = new Uint8Array(m.length);
  for (let i = 0; i < m.length; i++) o[i] = D[i] <= R2 ? 1 : 0;
  return o;
}
// ndi.binary_closing(m, ball(r)) / binary_opening(m, ball(r))
export function closingBall(m, shape, r) { const R = ballR(r); return erodeBallBorder(dilateBallInt(m, shape, R), shape, R); }
export function openingBall(m, shape, r) { const R = ballR(r); return dilateBallInt(erodeBallBorder(m, shape, R), shape, R); }

// ------------------------------------------------------------------ simple structuring elements
// one dilation step with the 6-neighbourhood (cross) or the full 3x3x3 cube, border value 0
export function dilate6(m, shape, out) {
  const [n0, n1, n2] = shape, s0 = n1 * n2;
  out = out || new Uint8Array(m.length);
  let p = 0;
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) for (let k = 0; k < n2; k++, p++) {
    out[p] = (m[p] || (k > 0 && m[p - 1]) || (k < n2 - 1 && m[p + 1]) || (j > 0 && m[p - n2]) || (j < n1 - 1 && m[p + n2]) ||
      (i > 0 && m[p - s0]) || (i < n0 - 1 && m[p + s0])) ? 1 : 0;
  }
  return out;
}
export function dilate26(m, shape) {
  const [n0, n1, n2] = shape, s0 = n1 * n2, N = m.length;
  const a = new Uint8Array(N), b = new Uint8Array(N);
  let p = 0;
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) for (let k = 0; k < n2; k++, p++) a[p] = m[p] | (k > 0 ? m[p - 1] : 0) | (k < n2 - 1 ? m[p + 1] : 0);
  p = 0;
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) for (let k = 0; k < n2; k++, p++) b[p] = a[p] | (j > 0 ? a[p - n2] : 0) | (j < n1 - 1 ? a[p + n2] : 0);
  p = 0;
  for (let i = 0; i < n0; i++) for (let q = 0; q < s0; q++, p++) a[p] = b[p] | (i > 0 ? b[p - s0] : 0) | (i < n0 - 1 ? b[p + s0] : 0);
  return a;
}

// iterate `vent = vent | (dilate6(vent) & allow)` `iters` times (geodesic growth, exact via BFS layers)
export function growGeodesic6(seed, allow, shape, iters) {
  const [n0, n1, n2] = shape, s0 = n1 * n2, N = seed.length;
  const out = Uint8Array.from(seed);
  let front = [];
  for (let p = 0; p < N; p++) if (out[p]) front.push(p);
  for (let it = 0; it < iters && front.length; it++) {
    const next = [];
    for (const p of front) {
      const i = (p / s0) | 0, rem = p - i * s0, j = (rem / n2) | 0, k = rem - j * n2;
      const nb = [k > 0 ? p - 1 : -1, k < n2 - 1 ? p + 1 : -1, j > 0 ? p - n2 : -1, j < n1 - 1 ? p + n2 : -1, i > 0 ? p - s0 : -1, i < n0 - 1 ? p + s0 : -1];
      for (const q of nb) if (q >= 0 && !out[q] && allow[q]) { out[q] = 1; next.push(q); }
    }
    front = next;
  }
  return out;
}

// 2-D city-block distance (exact for the 4-neighbourhood), optionally counting the outside as background
function cityBlock2D(m, n0, n1, borderBg) {
  const D = new Float64Array(n0 * n1);
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) {
    const p = i * n1 + j;
    if (!m[p]) { D[p] = 0; continue; }
    let d = INF;
    if (borderBg) d = Math.min(i + 1, j + 1);
    if (i > 0) d = Math.min(d, D[p - n1] + 1);
    if (j > 0) d = Math.min(d, D[p - 1] + 1);
    D[p] = d;
  }
  for (let i = n0 - 1; i >= 0; i--) for (let j = n1 - 1; j >= 0; j--) {
    const p = i * n1 + j;
    if (!D[p]) continue;
    let d = D[p];
    if (borderBg) d = Math.min(d, n0 - i, n1 - j);
    if (i < n0 - 1) d = Math.min(d, D[p + n1] + 1);
    if (j < n1 - 1) d = Math.min(d, D[p + 1] + 1);
    D[p] = d;
  }
  return D;
}
// ndi.binary_dilation(m, iterations=it) (2-D, cross)
export function dilateIter2D(m, shape, it) {
  const [n0, n1] = shape, D = cityBlock2D(not(m), n0, n1, false), o = new Uint8Array(m.length);
  for (let p = 0; p < m.length; p++) o[p] = D[p] <= it ? 1 : 0;
  return o;
}
// ndi.binary_erosion(m, iterations=it) (2-D, cross, border value 0)
export function erodeIter2D(m, shape, it) {
  const [n0, n1] = shape, D = cityBlock2D(m, n0, n1, true), o = new Uint8Array(m.length);
  for (let p = 0; p < m.length; p++) o[p] = D[p] > it ? 1 : 0;
  return o;
}
export function closingIter2D(m, shape, it) { return erodeIter2D(dilateIter2D(m, shape, it), shape, it); }

// ------------------------------------------------------------------ hole filling
// ndi.binary_fill_holes (background connectivity: 6 in 3-D, 4 in 2-D)
export function fillHoles(m, shape) {
  const nd = shape.length, [n0, n1, n2] = nd === 3 ? shape : [1, shape[0], shape[1]];
  const s0 = n1 * n2, N = m.length, out = new Uint8Array(N).fill(1), stack = new Int32Array(N);
  let sp = 0;
  const push = (p) => { if (!m[p] && out[p]) { out[p] = 0; stack[sp++] = p; } };
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) for (let k = 0; k < n2; k++) {
    if ((nd === 3 && (i === 0 || i === n0 - 1)) || j === 0 || j === n1 - 1 || k === 0 || k === n2 - 1) push((i * n1 + j) * n2 + k);
  }
  while (sp) {
    const p = stack[--sp];
    const i = (p / s0) | 0, rem = p - i * s0, j = (rem / n2) | 0, k = rem - j * n2;
    if (k > 0) push(p - 1); if (k < n2 - 1) push(p + 1);
    if (j > 0) push(p - n2); if (j < n1 - 1) push(p + n2);
    if (nd === 3) { if (i > 0) push(p - s0); if (i < n0 - 1) push(p + s0); }
  }
  return out;
}

// segment.fill_holes_2d(m, axis): fill holes slice by slice
export function fillHoles2D(m, shape, axis) {
  const [n0, n1, n2] = shape, out = Uint8Array.from(m);
  const dims = [n0, n1, n2], others = [0, 1, 2].filter((a) => a !== axis), [a, b] = others;
  const na = dims[a], nb = dims[b], st = [n1 * n2, n2, 1];
  const sl = new Uint8Array(na * nb);
  for (let t = 0; t < dims[axis]; t++) {
    let any = false;
    for (let x = 0; x < na; x++) for (let y = 0; y < nb; y++) { const v = m[t * st[axis] + x * st[a] + y * st[b]]; sl[x * nb + y] = v; if (v) any = true; }
    if (!any) continue;
    const f = fillHoles(sl, [na, nb]);
    for (let x = 0; x < na; x++) for (let y = 0; y < nb; y++) out[t * st[axis] + x * st[a] + y * st[b]] = f[x * nb + y];
  }
  return out;
}

// ------------------------------------------------------------------ misc
export function bbox(m, shape) {
  const [n0, n1, n2] = shape, lo = [Infinity, Infinity, Infinity], hi = [-1, -1, -1];
  let p = 0;
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) for (let k = 0; k < n2; k++, p++) {
    if (!m[p]) continue;
    if (i < lo[0]) lo[0] = i; if (i > hi[0]) hi[0] = i;
    if (j < lo[1]) lo[1] = j; if (j > hi[1]) hi[1] = j;
    if (k < lo[2]) lo[2] = k; if (k > hi[2]) hi[2] = k;
  }
  return hi[0] < 0 ? null : { lo, hi };
}

export function centerOfMass(m, shape) {
  const [n0, n1, n2] = shape;
  let c = 0, si = 0, sj = 0, sk = 0, p = 0;
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) for (let k = 0; k < n2; k++, p++) if (m[p]) { c++; si += i; sj += j; sk += k; }
  return c ? [si / c, sj / c, sk / c] : [NaN, NaN, NaN];
}

export function count(m) { let c = 0; for (let i = 0; i < m.length; i++) if (m[i]) c++; return c; }

// ndi.minimum_filter(a2d, size), mode reflect
export function minFilter2D(a, shape, sz) {
  const [n0, n1] = shape, r0 = sz >> 1, tmp = new Float64Array(a.length), out = new Float64Array(a.length);
  // scipy centres even sizes at sz//2 (origin 0): offsets -sz//2 .. sz-1-sz//2
  const lo = -(sz >> 1), hi = sz - 1 - (sz >> 1);
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) {
    let mn = Infinity;
    for (let t = lo; t <= hi; t++) mn = Math.min(mn, a[i * n1 + reflectIndex(j + t, n1)]);
    tmp[i * n1 + j] = mn;
  }
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) {
    let mn = Infinity;
    for (let t = lo; t <= hi; t++) mn = Math.min(mn, tmp[reflectIndex(i + t, n0) * n1 + j]);
    out[i * n1 + j] = mn;
  }
  void r0;
  return out;
}

// ndi.generic_filter(a2d, nanmedian, size, mode='nearest')
export function nanMedianFilter2D(a, shape, sz) {
  const [n0, n1] = shape, out = new Float64Array(a.length), lo = -(sz >> 1), hi = sz - 1 - (sz >> 1);
  const buf = new Float64Array(sz * sz);
  for (let i = 0; i < n0; i++) for (let j = 0; j < n1; j++) {
    let c = 0;
    for (let di = lo; di <= hi; di++) {
      const ii = Math.min(n0 - 1, Math.max(0, i + di));
      for (let dj = lo; dj <= hi; dj++) {
        const v = a[ii * n1 + Math.min(n1 - 1, Math.max(0, j + dj))];
        if (!Number.isNaN(v)) buf[c++] = v;
      }
    }
    if (!c) { out[i * n1 + j] = NaN; continue; }
    const s = buf.subarray(0, c).sort();
    out[i * n1 + j] = c % 2 ? s[(c - 1) >> 1] : 0.5 * (s[c / 2 - 1] + s[c / 2]);
  }
  return out;
}
