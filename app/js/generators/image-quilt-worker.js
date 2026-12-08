/* Tileable Art: "Quilt" synthesis, the CPU half (see image-quilt.js for the generator and the shader).
 *
 * Image quilting (Efros & Freeman 2001) on a torus. The tile is covered by B x B overlapping square patches
 * of the image. Patches are placed in raster order; each one is chosen so that it agrees with what is already
 * there in the overlaps (the last column and row also have to agree with the first ones, because the tile
 * wraps around), and every overlap is then cut along the least visible path.
 *
 * Differences from the textbook algorithm:
 *   - Candidates are scored by the cut itself, not only by the squared difference of the overlap: an FFT gives
 *     the squared difference for every position at half resolution, the best local minima are refined at full
 *     resolution, and for those the real cut is computed and its cost decides.
 *   - The cut runs along the cracks between pixels and may travel sideways freely, so it can follow a mortar
 *     line for as long as it likes. A step is cheap where both patches agree, or where one of them has an edge
 *     of its own (an object boundary hides a join); it is expensive in flat areas that differ.
 *   - After the raster pass every block is revisited with all four neighbours known, which spreads the
 *     wrap-around error over the whole tile instead of leaving it in the last row and column.
 *   - A dominant repeat in the image (rows of bricks, tiles) is measured, and the tile size is nudged so that
 *     a whole number of repeats fits.
 *   - Source regions that are already in use are penalised, which avoids obvious repeats.
 *
 * The result is not pixels but a map: for every texel of a T x T grid over the tile, where in the image it
 * comes from (as an offset), plus the offset of the nearest other patch and the distance to the cut, which is
 * what the shader needs to feather the joins at any output resolution.
 *
 * This file is a module worker and a plain module at once: image-quilt.js runs quilt() on the main thread
 * when workers are not available.
 */
import { mulberry32 } from '../engine/util.js';

const INF = 1e30;
const CANCEL = { cancelled: true };
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const NEAR_X = [0, -1, 1, 0, 0, -1, 1, -1, 1], NEAR_Y = [0, 0, 0, -1, 1, -1, -1, 1, 1];     // centre first

// ------------------------------------------------------------------------------------------------ FFT

function fftTables(n) {
  const levels = Math.round(Math.log2(n));
  const rev = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n >> 1), sin = new Float64Array(n >> 1);
  for (let i = 0; i < n >> 1; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
  return { n, rev, cos, sin };
}

/** In-place radix-2 FFT of n contiguous values starting at `off` (unscaled in both directions). */
function fft1(t, re, im, off, inverse) {
  const n = t.n, rev = t.rev, cos = t.cos, sin = t.sin;
  for (let i = 1; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      const a = off + i, b = off + j;
      let x = re[a]; re[a] = re[b]; re[b] = x;
      x = im[a]; im[a] = im[b]; im[b] = x;
    }
  }
  for (let half = 1; half < n; half <<= 1) {
    const step = n / (half << 1);
    for (let i = 0; i < n; i += half << 1) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = cos[k], wi = inverse ? sin[k] : -sin[k];
        const a = off + i + j, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

class FFT2 {
  constructor(nx, ny) {
    this.nx = nx;
    this.ny = ny;
    this.tx = fftTables(nx);
    this.ty = nx === ny ? this.tx : fftTables(ny);
    this.cr = new Float64Array(ny);
    this.ci = new Float64Array(ny);
  }

  /** 2D transform in place. `rows`: only this many leading rows are non-zero (saves work for small templates). */
  transform(re, im, inverse, rows = this.ny) {
    const nx = this.nx, ny = this.ny, cr = this.cr, ci = this.ci;
    for (let y = 0; y < rows; y++) fft1(this.tx, re, im, y * nx, inverse);
    for (let x = 0; x < nx; x++) {
      for (let y = 0, i = x; y < ny; y++, i += nx) { cr[y] = re[i]; ci[y] = im[i]; }
      fft1(this.ty, cr, ci, 0, inverse);
      for (let y = 0, i = x; y < ny; y++, i += nx) { re[i] = cr[y]; im[i] = ci[y]; }
    }
  }

  /** Inverse 2D transform in place when only the first `rowsOut` rows of the result are needed. */
  inverseRows(re, im, rowsOut) {
    const nx = this.nx, ny = this.ny, cr = this.cr, ci = this.ci;
    for (let x = 0; x < nx; x++) {
      for (let y = 0, i = x; y < ny; y++, i += nx) { cr[y] = re[i]; ci[y] = im[i]; }
      fft1(this.ty, cr, ci, 0, true);
      for (let y = 0, i = x; y < ny; y++, i += nx) { re[i] = cr[y]; im[i] = ci[y]; }
    }
    for (let y = 0; y < rowsOut; y++) fft1(this.tx, re, im, y * nx, true);
  }
}

const pow2 = n => { let p = 1; while (p < n) p <<= 1; return p; };

// ------------------------------------------------------------------------------------------------ repeats

/** `src` minus its local mean over a (2r+1)^2 box: removes lighting, keeps structure. */
function highpass(src, w, h, r) {
  const W = w + 1;
  const integral = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += src[x + y * w];
      integral[(x + 1) + (y + 1) * W] = integral[(x + 1) + y * W] + row;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const s = integral[x1 + y1 * W] - integral[x0 + y1 * W] - integral[x1 + y0 * W] + integral[x0 + y0 * W];
      out[x + y * w] = src[x + y * w] - s / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

/** Normalised correlation of the image with itself shifted by d pixels along one axis, d = 0..D. */
function shiftProfile(img, w, h, vertical, D) {
  const a = new Float32Array(D + 2);
  a[0] = 1;
  const len = vertical ? h : w, across = vertical ? w : h;
  const skip = Math.max(1, Math.round(across / 128));
  const lineStep = vertical ? w : 1, pixStep = vertical ? 1 : w;
  // energy of every line (row or column), as a prefix sum
  const energy = new Float64Array(len + 1);
  for (let l = 0; l < len; l++) {
    let e = 0;
    for (let p = 0, i = l * lineStep; p < across; p += skip, i += pixStep * skip) e += img[i] * img[i];
    energy[l + 1] = energy[l] + e;
  }
  for (let d = 1; d <= D; d++) {
    let num = 0;
    for (let l = 0; l + d < len; l++) {
      let i = l * lineStep, j = (l + d) * lineStep;
      const st = pixStep * skip;
      for (let p = 0; p < across; p += skip, i += st, j += st) num += img[i] * img[j];
    }
    const e0 = energy[len - d] - energy[0], e1 = energy[len] - energy[d];
    a[d] = num / Math.sqrt(e0 * e1 + 1e-9);
  }
  a[D + 1] = a[D];
  return a;
}

/** Sub-pixel position of a peak from its two neighbours. */
function peakPos(a, i) {
  const l = a[i - 1], c = a[i], r = a[i + 1];
  const den = l - 2 * c + r;
  return den < -1e-9 ? i + clamp(0.5 * (l - r) / den, -0.5, 0.5) : i;
}

/** The repeat distance in a shift profile, or null when the image does not repeat along that axis. */
function findRepeat(a, D) {
  let i0 = 1;
  while (i0 < D && a[i0 + 1] <= a[i0]) i0++;            // end of the central lobe
  if (i0 >= D - 2) return null;
  const peaks = [];
  let low = a[i0], top = -1, topLow = 0;
  for (let i = i0 + 1; i < D; i++) {
    if (a[i] < low) low = a[i];
    if (a[i] >= a[i - 1] && a[i] > a[i + 1]) {
      peaks.push(i);
      if (a[i] > top) { top = a[i]; topLow = low; }
    }
  }
  if (top < 0.3 || top - topLow < 0.22) return null;
  let i1 = -1;
  for (const i of peaks) if (a[i] >= 0.8 * top) { i1 = i; break; }
  if (i1 < 3) return null;
  const strength = a[i1];
  let p = peakPos(a, i1);
  if (2 * p > D - 1 && strength < 0.45) return null;      // a single peak has to be a strong one
  // Follow the multiples: confirms that it really is periodic and sharpens the estimate.
  for (let k = 2; k * p <= D - 1; k++) {
    const c = k * p, tol = Math.max(1.5, 0.12 * p);
    let bi = -1, bv = -1;
    for (let i = Math.max(2, Math.ceil(c - tol)); i <= Math.min(D - 1, Math.floor(c + tol)); i++) if (a[i] > bv) { bv = a[i]; bi = i; }
    if (bi < 0 || bv < 0.5 * strength) { if (k === 2) return null; break; }
    if (a[bi] >= a[bi - 1] && a[bi] >= a[bi + 1]) p = peakPos(a, bi) / k;
  }
  return { period: p, strength };
}

/** Tile size (in analysis pixels) near T0 that holds a whole number of repeats in both directions. */
function snapTile(T0, repeats) {
  const lo = Math.max(12, Math.floor(T0 * 0.7)), hi = Math.ceil(T0 * 1.4);
  let best = Math.round(T0), bestCost = INF;
  for (let T = lo; T <= hi; T++) {
    let cost = 0.5 * Math.abs(T - T0) / T0;
    for (const r of repeats) {
      if (!r) continue;
      const k = Math.max(1, Math.round(T / r.period));
      const miss = Math.abs(T - k * r.period) / 1.5;
      cost += r.strength * miss * miss;
    }
    if (cost < bestCost) { bestCost = cost; best = T; }
  }
  return best;
}

// ------------------------------------------------------------------------------------------------ quilting

class Quilter {
  constructor(job) {
    const w = this.w = job.width | 0, h = this.h = job.height | 0, n = w * h;
    const d = job.data;
    const sR = this.sR = new Float32Array(n), sG = this.sG = new Float32Array(n), sB = this.sB = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) { sR[i] = d[j]; sG[i] = d[j + 1]; sB[i] = d[j + 2]; }
    this.rnd = mulberry32((Math.imul((job.seed | 0) + 1, 0x9E3779B1) ^ 0x2545F491) >>> 0);
    this.variation = clamp(+job.variation || 0, 0, 1);
    this.fast = !!job.fast;
    this.debug = !!job.debug;
    this.info = {};
    this.initLayout(job);
    if (!this.degenerate) {
      this.initGradients();
      this.initPairs();
      this.initSearch();
      this.initState();
    }
  }

  // ---------------------------------------------------------------- setup
  initLayout(job) {
    const { w, h } = this;
    const short = Math.min(w, h);
    this.degenerate = short < 24;
    const scale = clamp(+job.scale || 1, 0.05, 16);
    const T0 = clamp(short / scale, 16, 1024);
    let T = Math.round(T0);
    if (job.snap && !this.degenerate) {
      const n = w * h, lum = new Float32Array(n);
      for (let i = 0; i < n; i++) lum[i] = 0.299 * this.sR[i] + 0.587 * this.sG[i] + 0.114 * this.sB[i];
      const hp = highpass(lum, w, h, Math.max(4, Math.round(short / 5)));
      const rx = findRepeat(shiftProfile(hp, w, h, false, Math.floor(w * 0.6)), Math.floor(w * 0.6));
      const ry = findRepeat(shiftProfile(hp, w, h, true, Math.floor(h * 0.6)), Math.floor(h * 0.6));
      this.info.repeatX = rx ? +rx.period.toFixed(2) : 0;
      this.info.repeatY = ry ? +ry.period.toFixed(2) : 0;
      if (rx || ry) T = snapTile(T0, [rx, ry]);
    }
    const maxP = Math.floor(short * 0.8);                  // a patch must leave positions to choose from
    const S = clamp((+job.patch || 0.25) * short, 8, short * 0.6);
    let B = clamp(Math.round(T / S), 2, 24);
    while (B < 64 && Math.ceil(T / B) + 3 > maxP) B++;
    const Smin = Math.floor(T / B), Smax = Math.ceil(T / B);
    let O = Math.round(clamp(+job.overlap || 0.3, 0.05, 0.9) * T / B);
    O = Math.max(2, Math.min(O, Smin - 2, maxP - Smax));
    if (Smin < 5 || T < 12) this.degenerate = true;
    this.T = T;
    this.B = B;
    this.O = O;
    this.Pmax = Smax + O;
    const bx = this.bx = new Int32Array(B + 1);
    for (let i = 0; i <= B; i++) bx[i] = Math.round(i * T / B);
    Object.assign(this.info, { T, B, O, patch: Smax + O });
  }

  initGradients() {
    const { w, h, sR, sG, sB } = this, n = w * h;
    const gx = this.gx2 = new Float32Array(n), gy = this.gy2 = new Float32Array(n);   // squared colour step to the left / upper neighbour
    const hist = new Uint32Array(512);
    let count = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = x + y * w;
      if (x > 0) {
        const dr = sR[i] - sR[i - 1], dg = sG[i] - sG[i - 1], db = sB[i] - sB[i - 1], m = dr * dr + dg * dg + db * db;
        gx[i] = m; hist[Math.min(511, Math.sqrt(m) | 0)]++; count++;
      }
      if (y > 0) {
        const dr = sR[i] - sR[i - w], dg = sG[i] - sG[i - w], db = sB[i] - sB[i - w], m = dr * dr + dg * dg + db * db;
        gy[i] = m; hist[Math.min(511, Math.sqrt(m) | 0)]++; count++;
      }
    }
    let med = 0;
    for (let acc = 0; med < 511; med++) { acc += hist[med]; if (acc * 2 >= count) break; }
    med += 0.5;
    // Differences below `noise` do not show; `eps` is the step that starts to show.
    const eps = clamp(1.5 * med, 4, 24), noise = clamp(2 * med, 4, 32);
    this.E2 = eps * eps;
    this.n2 = noise * noise;
    this.K2 = 9;                                       // (how strongly an edge hides a change behind it)^2
    this.info.medianStep = med;
  }

  /**
   * Which colours occur next to each other in this image? The image is reduced to a palette, every pair of
   * neighbouring pixels is noted, and for every possible pair of palette colours the distance to the nearest
   * pair that does occur is tabulated (separately for left|right and above|below). A cut that puts brick red
   * directly against a different brick red, with no mortar between, is unnatural for a wall however sharp
   * the edge, and this is what tells.
   */
  initPairs() {
    const { w, h, sR, sG, sB, n2, E2 } = this, n = w * h;
    const K = this.K = 128;
    // 1. palette by farthest-point sampling: covers rare colours (thin joints) as well as common ones
    const stride = Math.max(1, Math.round(Math.sqrt(n / 5000)));
    const samples = [];
    for (let y = (stride >> 1); y < h; y += stride) for (let x = (stride >> 1); x < w; x += stride) samples.push(x + y * w);
    const ns = samples.length, far = new Float32Array(ns).fill(INF);
    const pr = new Float32Array(K), pg = new Float32Array(K), pb = new Float32Array(K);
    let next = 0, used = 0;
    for (; used < K; used++) {
      const c = samples[next], r = pr[used] = sR[c], g = pg[used] = sG[c], b = pb[used] = sB[c];
      let worst = -1;
      for (let k = 0; k < ns; k++) {
        const i = samples[k], dr = sR[i] - r, dg = sG[i] - g, db = sB[i] - b, d = dr * dr + dg * dg + db * db;
        if (d < far[k]) far[k] = d;
        if (far[k] > worst) { worst = far[k]; next = k; }
      }
      if (worst < 4) { used++; break; }
    }
    // 2. palette index of every pixel (through a lazily filled 64^3 lookup)
    const lut = new Int16Array(64 * 64 * 64).fill(-1);
    const pal = this.pal = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const r = sR[i], g = sG[i], b = sB[i], cell = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
      let k = lut[cell];
      if (k < 0) {
        const cr = (r >> 2) * 4 + 2, cg = (g >> 2) * 4 + 2, cb = (b >> 2) * 4 + 2;
        let bd = INF;
        for (let q = 0; q < used; q++) { const dr = pr[q] - cr, dg = pg[q] - cg, db = pb[q] - cb, d = dr * dr + dg * dg + db * db; if (d < bd) { bd = d; k = q; } }
        lut[cell] = k;
      }
      pal[i] = k;
    }
    // 3. distance of every palette pair to the nearest pair that occurs
    const D = new Float32Array(K * K);
    for (let i = 0; i < used; i++) for (let j = 0; j < used; j++) { const dr = pr[i] - pr[j], dg = pg[i] - pg[j], db = pb[i] - pb[j]; D[i * K + j] = dr * dr + dg * dg + db * db; }
    const iE2 = 1 / E2;
    const table = (step, x1, y1) => {
      const seen = new Uint8Array(K * K);
      for (let y = 0; y < y1; y++) for (let x = 0; x < x1; x++) { const i = x + y * w; seen[pal[i] * K + pal[i + step]] = 1; }
      const M = new Float32Array(K * K).fill(INF);          // M[p][j]: nearest second colour that follows p
      for (let p = 0; p < used; p++) for (let q = 0; q < used; q++) {
        if (!seen[p * K + q]) continue;
        for (let j = 0; j < used; j++) { const d = D[j * K + q]; if (d < M[p * K + j]) M[p * K + j] = d; }
      }
      const out = new Float32Array(K * K);
      for (let i = 0; i < used; i++) for (let j = 0; j < used; j++) {
        let best = INF;
        for (let q = 0; q < used; q++) { const d = D[i * K + q] + M[q * K + j]; if (d < best) best = d; }
        out[i * K + j] = best > n2 ? (best - n2) * iE2 : 0;
      }
      return out;
    };
    this.pairH = table(1, w - 1, h);
    this.pairV = table(w, w, h - 1);
    this.info.palette = used;
  }

  /** Half-resolution copy of the image and its spectra, for the exhaustive overlap search. */
  initSearch() {
    const { w, sR, sG, sB } = this;
    const cw = this.cw = w >> 1, ch = this.ch = this.h >> 1;
    const nx = this.nx = pow2(cw), ny = this.ny = pow2(ch), N = nx * ny;
    this.fft = new FFT2(nx, ny);
    const spectra = this.spectra = [];
    for (let c = 0; c < 4; c++) spectra.push({ re: new Float64Array(N), im: new Float64Array(N) });
    const chans = [sR, sG, sB];
    for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
      const i = 2 * cx + 2 * cy * w, o = cx + cy * nx;
      let sq = 0;
      for (let c = 0; c < 3; c++) {
        const s = chans[c], v = 0.25 * (s[i] + s[i + 1] + s[i + w] + s[i + w + 1]);
        spectra[c + 1].re[o] = v;
        sq += v * v;
      }
      spectra[0].re[o] = sq;
    }
    for (const s of spectra) this.fft.transform(s.re, s.im, false, ch);
    this.tr = new Float64Array(N);
    this.ti = new Float64Array(N);
    this.ar = new Float64Array(N);
    this.ai = new Float64Array(N);
    this.ssd = new Float32Array(cw * ch);
  }

  initState() {
    const { w, h, T, B, O, Pmax } = this;
    this.label = new Int16Array(T * T).fill(-1);       // which block owns each texel of the tile
    this.srcIdx = new Int32Array(T * T).fill(-1);      // which image pixel it shows
    this.usage = new Uint16Array(w * h);               // how many texels show each image pixel
    this.usageInt = new Int32Array((w + 1) * (h + 1));
    this.srcX = new Int32Array(B * B).fill(-1);
    this.srcY = new Int32Array(B * B).fill(-1);
    this.colIdx = new Int32Array(Pmax + 2);
    this.rowIdx = new Int32Array(Pmax + 2);
    const pc = (Pmax + 1) >> 1;
    this.tM = new Float32Array(pc * pc);
    this.tR = new Float32Array(pc * pc);
    this.tG = new Float32Array(pc * pc);
    this.tB = new Float32Array(pc * pc);
    this.mOff = new Int32Array(Pmax * Pmax);
    this.mR = new Float32Array(Pmax * Pmax);
    this.mG = new Float32Array(Pmax * Pmax);
    this.mB = new Float32Array(Pmax * Pmax);
    this.maskN = 0;
    const W1 = O + 1;
    // The four overlap strips in a common frame: u runs across the strip from the old side to the new one,
    // v runs along it. (fx0, fy0) is the patch texel at u = v = 0; (ux, uy) and (vx, vy) are the unit steps.
    const mk = (fx0, fy0, ux, uy, vx, vy) => ({
      fx0, fy0, ux, uy, vx, vy, len: 0, du: ux + uy * w, dv: vx + vy * w,
      // what is on the tile now; (O + 1) texels per row: column 0 is the texel just outside the patch
      oR: new Float32Array(W1 * Pmax), oG: new Float32Array(W1 * Pmax), oB: new Float32Array(W1 * Pmax),
      ok: new Uint8Array(W1 * Pmax), oP: new Uint8Array(W1 * Pmax),
      gU: new Float32Array(W1 * Pmax),                 // its squared step across the strip (to the texel at u - 1)
      gV: new Float32Array(W1 * Pmax),                 // ... and along it (to the texel at v - 1)
      maxCut: new Int16Array(Pmax).fill(O),
      cut: new Int16Array(Pmax),
    });
    this.sides = [mk(0, 0, 1, 0, 0, 1), mk(0, 0, 0, 1, 1, 0), mk(0, 0, -1, 0, 0, 1), mk(0, 0, 0, -1, 1, 0)];
    this.e = new Float32Array(W1 * Pmax);
    this.dpHe = new Float64Array(O + 1);
    this.dpHw = new Float64Array(O + 1);
    this.dpA = new Float64Array(O + 1);
    this.dpB = new Float64Array(O + 1);
    this.dpV = new Float64Array(O + 1);
    this.dpE = new Float64Array(O + 1);
    this.dpFe = new Int16Array(O + 1);
    this.dpFrom = new Int16Array((Pmax + 1) * (O + 1));
    this.candX = new Int32Array(96);
    this.candY = new Int32Array(96);
    this.candScore = new Float64Array(96);
  }

  // ---------------------------------------------------------------- per block
  setBlock(i, j) {
    const { T, O, bx } = this;
    this.bi = i;
    this.bj = j;
    const x0 = bx[i], y0 = bx[j];
    const Pw = this.Pw = bx[i + 1] - x0 + O, Ph = this.Ph = bx[j + 1] - y0 + O;
    for (let f = -1; f <= Pw; f++) this.colIdx[f + 1] = ((x0 + f) % T + T) % T;
    for (let f = -1; f <= Ph; f++) this.rowIdx[f + 1] = (((y0 + f) % T + T) % T) * T;
    const s = this.sides;
    s[0].len = Ph;
    s[1].len = Pw;
    s[2].len = Ph; s[2].fx0 = Pw - 1;
    s[3].len = Pw; s[3].fy0 = Ph - 1;
    for (const side of s) side.maxCut.fill(O);
  }

  setTexel(ci, b, si) {
    const old = this.srcIdx[ci];
    if (old >= 0) this.usage[old]--;
    this.srcIdx[ci] = si;
    this.label[ci] = b;
    if (si >= 0) this.usage[si]++;
  }

  buildUsageIntegral() {
    const { w, h, usage, usageInt } = this, W = w + 1;
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += usage[x + y * w];
        usageInt[(x + 1) + (y + 1) * W] = usageInt[(x + 1) + y * W] + row;
      }
    }
  }

  /** Average use count of the image area a patch at (sx, sy) would bring in (its part outside the overlaps). */
  usageAt(sx, sy) {
    const { O, Pw, Ph, usageInt } = this, W = this.w + 1;
    const m = Pw - 2 * O >= 2 && Ph - 2 * O >= 2 ? O : 0;
    const x0 = sx + m, x1 = sx + Pw - m, y0 = sy + m, y1 = sy + Ph - m;
    const s = usageInt[x1 + y1 * W] - usageInt[x0 + y1 * W] - usageInt[x1 + y0 * W] + usageInt[x0 + y0 * W];
    return s / ((x1 - x0) * (y1 - y0));
  }

  /** What is already on the tile under the current patch: half-resolution template and full-resolution list. */
  buildTarget() {
    const { Pw, Ph, w, srcIdx, sR, sG, sB, colIdx, rowIdx, tM, tR, tG, tB, mOff, mR, mG, mB } = this;
    const pwc = (Pw + 1) >> 1, phc = (Ph + 1) >> 1;
    tM.fill(0, 0, pwc * phc); tR.fill(0, 0, pwc * phc); tG.fill(0, 0, pwc * phc); tB.fill(0, 0, pwc * phc);
    let n = 0;
    for (let fy = 0; fy < Ph; fy++) {
      const ri = rowIdx[fy + 1], kr = (fy >> 1) * pwc;
      for (let fx = 0; fx < Pw; fx++) {
        const si = srcIdx[ri + colIdx[fx + 1]];
        if (si < 0) continue;
        const k = kr + (fx >> 1), r = sR[si], g = sG[si], b = sB[si];
        tM[k] += 0.25; tR[k] += 0.25 * r; tG[k] += 0.25 * g; tB[k] += 0.25 * b;
        mOff[n] = fx + fy * w; mR[n] = r; mG[n] = g; mB[n] = b;
        n++;
      }
    }
    this.maskN = n;
  }

  /** Squared difference between the template and the image at every half-resolution position (FFT). */
  searchAll() {
    const { Pw, Ph, cw, ch, nx, ny, tr, ti, ar, ai, fft, spectra, tM, tR, tG, tB, ssd } = this;
    const pwc = (Pw + 1) >> 1, phc = (Ph + 1) >> 1, N = nx * ny;
    const ncx = this.ncx = cw - pwc + 1, ncy = this.ncy = ch - phc + 1, inv = 1 / N;
    ar.fill(0);
    ai.fill(0);
    // The four templates (mask, R, G, B) are real, so two complex transforms carry all of them: with
    // z = a + i b,  A(k) = (Z(k) + conj Z(-k)) / 2  and  B(k) = (Z(k) - conj Z(-k)) / 2i.
    for (let pair = 0; pair < 2; pair++) {
      const ta = pair ? tG : tM, tb = pair ? tB : tR;
      tr.fill(0);
      ti.fill(0);
      for (let ky = 0; ky < phc; ky++) for (let kx = 0; kx < pwc; kx++) {
        const o = kx + ky * nx, k = kx + ky * pwc;
        tr[o] = ta[k];
        ti[o] = tb[k];
      }
      fft.transform(tr, ti, false, phc);
      const far = spectra[pair * 2].re, fai = spectra[pair * 2].im, fbr = spectra[pair * 2 + 1].re, fbi = spectra[pair * 2 + 1].im;
      const sa = pair ? -2 : 1, sb = -2;
      for (let y = 0; y < ny; y++) {
        const row = y * nx, mrow = (y ? ny - y : 0) * nx;
        for (let x = 0; x < nx; x++) {
          const i = row + x, j = mrow + (x ? nx - x : 0);
          const zr = tr[i], zi = ti[i], cr = tr[j], ci = -ti[j];
          const Ar = 0.5 * (zr + cr), Ai = 0.5 * (zi + ci), Br = 0.5 * (zi - ci), Bi = 0.5 * (cr - zr);
          const ar0 = far[i], ai0 = fai[i], br0 = fbr[i], bi0 = fbi[i];
          ar[i] += sa * (ar0 * Ar + ai0 * Ai) + sb * (br0 * Br + bi0 * Bi);
          ai[i] += sa * (ai0 * Ar - ar0 * Ai) + sb * (bi0 * Br - br0 * Bi);
        }
      }
    }
    fft.inverseRows(ar, ai, ncy);
    let konst = 0;
    for (let k = 0; k < pwc * phc; k++) if (tM[k] > 0) konst += (tR[k] * tR[k] + tG[k] * tG[k] + tB[k] * tB[k]) / tM[k];
    for (let cy = 0; cy < ncy; cy++) for (let cx = 0; cx < ncx; cx++) {
      const v = ar[cx + cy * nx] * inv + konst;
      ssd[cx + cy * ncx] = v > 0 ? v : 0;
    }
  }

  /** Masked squared difference at a full-resolution position; gives up once it exceeds `bound`. */
  ssdAt(sx, sy, bound) {
    const { sR, sG, sB, mOff, mR, mG, mB, maskN } = this;
    const base = sx + sy * this.w, step = maskN > 700 ? 2 : 1;
    let sum = 0;
    for (let k = 0; k < maskN;) {
      const end = Math.min(maskN, k + 48 * step);
      for (; k < end; k += step) {
        const i = base + mOff[k];
        const dr = sR[i] - mR[k], dg = sG[i] - mG[k], db = sB[i] - mB[k];
        sum += dr * dr + dg * dg + db * db;
      }
      if (sum > bound) return sum;
    }
    return sum;
  }

  /** The `max` most promising positions: local minima of the search, refined to full resolution. */
  shortlist(max) {
    const { ncx, ncy, ssd, w, h, Pw, Ph, candX, candY } = this;
    const mins = [];
    for (let cy = 0; cy < ncy; cy++) for (let cx = 0; cx < ncx; cx++) {
      const i = cx + cy * ncx, v = ssd[i];
      let isMin = true;
      for (let dy = -1; dy <= 1 && isMin; dy++) {
        const y = cy + dy;
        if (y < 0 || y >= ncy) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const x = cx + dx;
          if (x < 0 || x >= ncx || (dx === 0 && dy === 0)) continue;
          const j = x + y * ncx, u = ssd[j];
          if (u < v || (u === v && j < i)) { isMin = false; break; }
        }
      }
      if (!isMin) continue;
      const sx = Math.min(2 * cx, w - Pw), sy = Math.min(2 * cy, h - Ph);
      mins.push({ v: v * (1 + this.reuse1 * this.usageAt(sx, sy)), cx, cy });
    }
    mins.sort((a, b) => a.v - b.v || a.cy - b.cy || a.cx - b.cx);
    let n = 0;
    for (let m = 0; m < mins.length && n < max; m++) {
      const { cx, cy } = mins[m];
      let best = INF, bx = -1, by = -1;
      for (let t = 0; t < 9; t++) {
        const dx = NEAR_X[t], dy = NEAR_Y[t];
        const sx = 2 * cx + dx, sy = 2 * cy + dy;
        if (sx < 0 || sy < 0 || sx > w - Pw || sy > h - Ph) continue;
        const s = this.ssdAt(sx, sy, best);
        if (s < best) { best = s; bx = sx; by = sy; }
      }
      if (bx < 0) continue;
      let dup = false;
      for (let k = 0; k < n; k++) if (candX[k] === bx && candY[k] === by) { dup = true; break; }
      if (!dup) { candX[n] = bx; candY[n] = by; n++; }
    }
    return n;
  }

  /** Copy what is on the tile in the given overlap strips, with its own colour steps. */
  gatherOld(mask) {
    const { O, srcIdx, sR, sG, sB, colIdx, rowIdx } = this, W1 = O + 1;
    for (let s = 0; s < 4; s++) {
      if (!(mask & (1 << s))) continue;
      const side = this.sides[s], Hs = side.len;
      const { fx0, fy0, ux, uy, vx, vy, oR, oG, oB, ok, oP, gU, gV } = side, pal = this.pal;
      for (let v = 0; v < Hs; v++) {
        for (let u = -1; u < O; u++) {
          const fx = fx0 + u * ux + v * vx, fy = fy0 + u * uy + v * vy;
          const si = srcIdx[rowIdx[fy + 1] + colIdx[fx + 1]], k = u + 1 + v * W1;
          if (si < 0) { oR[k] = oG[k] = oB[k] = 0; ok[k] = 0; oP[k] = 0; gU[k] = gV[k] = 0; continue; }
          oP[k] = pal[si];
          const r = oR[k] = sR[si], g = oG[k] = sG[si], b = oB[k] = sB[si];
          ok[k] = 1;
          let q = k - 1;
          if (u >= 0 && ok[q]) { const dr = r - oR[q], dg = g - oG[q], db = b - oB[q]; gU[k] = dr * dr + dg * dg + db * db; } else gU[k] = 0;
          q = k - W1;
          if (v > 0 && ok[q]) { const dr = r - oR[q], dg = g - oG[q], db = b - oB[q]; gV[k] = dr * dr + dg * dg + db * db; } else gV[k] = 0;
        }
      }
    }
  }

  /**
   * Cost of the best cut through one overlap strip for the patch at (sx, sy); with `wantCut` also the cut
   * itself (side.cut[v] = how many texels of row v stay with the old image).
   *
   * The path runs from v = 0 to the far end along the cracks between texels, old image on the low-u side. It
   * crosses every row once and may run sideways between rows for any distance. Crossing a crack between an
   * old texel s and a new texel t leaves old(s) next to new(t). That is invisible if
   *   - the two are alike (no step at all), or
   *   - the old image has an edge there, the step is still an edge, and new(t) is not far from old(t)
   *     compared to the strength of that edge (an edge hides what changes behind it), or
   *   - the same with the roles of old and new swapped.
   * The cost is the squared size of the smallest of those three mismatches, in units of a just visible step.
   */
  seamCost(s, sx, sy, wantCut, bound = INF) {
    const side = this.sides[s];
    const Ws = this.O, Hs = side.len, W1 = Ws + 1;
    const { sR, sG, sB, w, n2, e, E2, K2 } = this, iE2 = 1 / E2;
    const { oR, oG, oB, ok, oP, gU, gV, maxCut, du, dv } = side;
    const src0 = sx + side.fx0 + (sy + side.fy0) * w;
    const arrU = du === 1 || du === -1 ? this.gx2 : this.gy2, shU = du < 0 ? -du : 0;
    const arrV = dv === 1 ? this.gx2 : this.gy2;
    const pal = this.pal, K = this.K;
    const pairU = du === 1 || du === -1 ? this.pairH : this.pairV, pairV = dv === 1 ? this.pairH : this.pairV;
    const fwd = du > 0;                                  // does u run in the image's reading direction?
    // squared difference between new and old, above the noise floor
    for (let v = 0; v < Hs; v++) {
      let i = src0 + v * dv, k = 1 + v * W1;
      for (let u = 0; u < Ws; u++, k++, i += du) {
        if (!ok[k]) { e[k] = 0; continue; }
        const dr = sR[i] - oR[k], dg = sG[i] - oG[k], db = sB[i] - oB[k];
        const q = dr * dr + dg * dg + db * db - n2;
        e[k] = q > 0 ? q : 0;
      }
    }
    let prev = this.dpA, cur = this.dpB;
    const V = this.dpV, E = this.dpE, fe = this.dpFe, from = this.dpFrom, he = this.dpHe, hw = this.dpHw;
    for (let u = 0; u <= Ws; u++) prev[u] = 0;
    for (let v = 0; v < Hs; v++) {
      const row = v * W1, base = src0 + v * dv, mc = maxCut[v];
      // cross row v at corner column u: the texel at u - 1 stays old, the texel at u becomes new
      for (let u = 0; u <= Ws; u++) {
        if (u > mc) { V[u] = INF; continue; }
        const js = row + u, it = base + u * du;
        let c = 0;
        if (ok[js]) {
          const dr = sR[it] - oR[js], dg = sG[it] - oG[js], db = sB[it] - oB[js], c2 = dr * dr + dg * dg + db * db;
          if (c2 > n2) {
            c = (c2 - n2) * iE2;
            if (u < Ws) { const g = gU[js + 1], t = e[js + 1] / (E2 + K2 * (g < c2 ? g : c2)); if (t < c) c = t; }
            if (u > 0) { const g = arrU[it + shU], t = e[js] / (E2 + K2 * (g < c2 ? g : c2)); if (t < c) c = t; }
            c += fwd ? pairU[oP[js] * K + pal[it]] : pairU[pal[it] * K + oP[js]];
          }
        }
        V[u] = prev[u] + c;
      }
      const fr = (v + 1) * W1;
      if (v + 1 < Hs) {
        // run sideways between rows v and v + 1: towards higher u the old image is below the path
        // (new above), towards lower u it is the other way round
        const base1 = base + dv;
        for (let u = 0; u < Ws; u++) {
          const ja = row + u + 1, jb = ja + W1, ia = base + u * du, ib = base1 + u * du;
          let ce = 0, cw = 0;
          if (ok[ja] && ok[jb]) {
            const gO = gV[jb], gN = arrV[ib], ea = e[ja], eb = e[jb];
            let dr = sR[ia] - oR[jb], dg = sG[ia] - oG[jb], db = sB[ia] - oB[jb], c2 = dr * dr + dg * dg + db * db;
            if (c2 > n2) {
              ce = (c2 - n2) * iE2;
              let t = ea / (E2 + K2 * (gO < c2 ? gO : c2)); if (t < ce) ce = t;
              t = eb / (E2 + K2 * (gN < c2 ? gN : c2)); if (t < ce) ce = t;
              ce += pairV[pal[ia] * K + oP[jb]];
            }
            dr = sR[ib] - oR[ja]; dg = sG[ib] - oG[ja]; db = sB[ib] - oB[ja]; c2 = dr * dr + dg * dg + db * db;
            if (c2 > n2) {
              cw = (c2 - n2) * iE2;
              let t = eb / (E2 + K2 * (gO < c2 ? gO : c2)); if (t < cw) cw = t;
              t = ea / (E2 + K2 * (gN < c2 ? gN : c2)); if (t < cw) cw = t;
              cw += pairV[oP[ja] * K + pal[ib]];
            }
          }
          he[u] = ce; hw[u] = cw;
        }
        E[0] = V[0]; fe[0] = 0;
        for (let u = 0; u < Ws; u++) {
          const alt = E[u] + he[u];
          if (alt < V[u + 1]) { E[u + 1] = alt; fe[u + 1] = fe[u]; } else { E[u + 1] = V[u + 1]; fe[u + 1] = u + 1; }
        }
        let wv = V[Ws], wf = Ws;
        if (E[Ws] <= wv) { cur[Ws] = E[Ws]; from[fr + Ws] = fe[Ws]; } else { cur[Ws] = wv; from[fr + Ws] = wf; }
        for (let u = Ws - 1; u >= 0; u--) {
          const alt = wv + hw[u];
          if (alt < V[u]) wv = alt; else { wv = V[u]; wf = u; }
          if (E[u] <= wv) { cur[u] = E[u]; from[fr + u] = fe[u]; } else { cur[u] = wv; from[fr + u] = wf; }
        }
      } else {
        for (let u = 0; u <= Ws; u++) { cur[u] = V[u]; from[fr + u] = u; }
      }
      const t = prev; prev = cur; cur = t;
      if (bound < INF && (v & 3) === 3) {
        // Costs only add up along the path: once every way through this row is over the limit, give up.
        let mn = prev[0];
        for (let u = 1; u <= Ws; u++) if (prev[u] < mn) mn = prev[u];
        if (mn > bound) return INF;
      }
    }
    let best = INF, bu = 0;
    for (let u = 0; u <= Ws; u++) if (prev[u] < best) { best = prev[u]; bu = u; }
    if (wantCut) {
      const cut = side.cut;
      for (let v = Hs - 1, u = bu; v >= 0; v--) { u = from[(v + 1) * W1 + u]; cut[v] = u; }
    }
    return best;
  }

  /** Score of the patch at (sx, sy) against the strips in `mask`: lower is better, 0 is a perfect fit. */
  score(mask, sx, sy, bound = INF) {
    let cost = 0, len = 0;
    for (let s = 0; s < 4; s++) if (mask & (1 << s)) len += this.sides[s].len;
    len = Math.max(1, len);
    const reuse = this.reuse2 * this.usageAt(sx, sy);
    // Scores above `bound` are of no use to the caller: turn it into a limit on the summed cut cost.
    let limit = INF;
    if (bound < INF) {
      if (reuse > bound) return INF;
      limit = (bound - reuse) * (bound - reuse) * len * 1.0001 + 1e-6;
    }
    for (let s = 0; s < 4; s++) {
      if (!(mask & (1 << s))) continue;
      cost += this.seamCost(s, sx, sy, false, limit < INF ? limit - cost : INF);
      if (cost > limit) return INF;
    }
    return Math.sqrt(cost / len) + reuse;
  }

  /** Paint the patch at (sx, sy) onto the tile, inside its cuts. */
  place(b, sx, sy, mask) {
    const { O, Pw, Ph, w, colIdx, rowIdx } = this;
    for (let s = 0; s < 4; s++) if (mask & (1 << s)) this.seamCost(s, sx, sy, true);
    const cl = this.sides[0].cut, ct = this.sides[1].cut, cr = this.sides[2].cut, cb = this.sides[3].cut;
    const mL = mask & 1, mT = mask & 2, mR = mask & 4, mB = mask & 8;
    this.srcX[b] = sx;
    this.srcY[b] = sy;
    for (let fy = 0; fy < Ph; fy++) {
      const inT = mT && fy < O, inB = mB && fy >= Ph - O;
      const ri = rowIdx[fy + 1], srow = sx + (sy + fy) * w;
      for (let fx = 0; fx < Pw; fx++) {
        if (mL && fx < O && fx < cl[fy]) continue;
        if (mR && fx >= Pw - O && Pw - 1 - fx < cr[fy]) continue;
        if (inT && fy < ct[fx]) continue;
        if (inB && Ph - 1 - fy < cb[fx]) continue;
        this.setTexel(ri + colIdx[fx + 1], b, srow + fx);
      }
    }
  }

  /** Raster pass: choose and place block (i, j) against whatever is already on the tile. */
  placeNew(i, j) {
    const { B, w, h } = this, b = j * B + i;
    this.setBlock(i, j);
    const mask = (i > 0 ? 1 : 0) | (j > 0 ? 2 : 0) | (i === B - 1 ? 4 : 0) | (j === B - 1 ? 8 : 0);
    if (b === 0) {
      this.place(b, Math.floor(this.rnd() * (w - this.Pw + 1)), Math.floor(this.rnd() * (h - this.Ph + 1)), 0);
      return;
    }
    this.buildTarget();
    this.buildUsageIntegral();
    this.searchAll();
    const n = this.shortlist(this.fast ? 16 : 28);
    this.gatherOld(mask);
    const { candX, candY, candScore } = this;
    // Any candidate within the tolerance of the best may be taken: this is where the variation comes from.
    const tol = this.variation * this.tolerance;
    let best = INF;
    for (let k = 0; k < n; k++) {
      const sc = candScore[k] = this.score(mask, candX[k], candY[k], best + tol);
      if (sc < best) best = sc;
    }
    const limit = best + tol;
    let count = 0;
    for (let k = 0; k < n; k++) if (candScore[k] <= limit) count++;
    let pick = Math.floor(this.rnd() * count), chosen = 0;
    for (let k = 0; k < n; k++) if (candScore[k] <= limit && pick-- === 0) { chosen = k; break; }
    this.place(b, candX[chosen], candY[chosen], mask);
  }

  /** Image pixel that block `nb` shows at tile texel (X, Y) (which must lie inside its patch). */
  srcOf(nb, X, Y) {
    const { T, B, bx, w } = this;
    const fx = ((X - bx[nb % B]) % T + T) % T, fy = ((Y - bx[(nb / B) | 0]) % T + T) % T;
    return this.srcX[nb] + fx + (this.srcY[nb] + fy) * w;
  }

  /**
   * Second look at block (i, j) now that all four neighbours exist: take it out, let the neighbours fill its
   * overlaps, and put back whichever patch (the old one included) cuts best against all four sides.
   */
  refine(i, j) {
    const { B, O, T, label, colIdx, rowIdx } = this, b = j * B + i;
    this.setBlock(i, j);
    const { Pw, Ph } = this;
    const nl = j * B + (i + B - 1) % B, nr = j * B + (i + 1) % B, nt = ((j + B - 1) % B) * B + i, nbm = ((j + 1) % B) * B + i;
    const mcL = this.sides[0].maxCut, mcT = this.sides[1].maxCut, mcR = this.sides[2].maxCut, mcB = this.sides[3].maxCut;
    for (let fy = 0; fy < Ph; fy++) {
      const inT = fy < O, inB = fy >= Ph - O, ri = rowIdx[fy + 1];
      for (let fx = 0; fx < Pw; fx++) {
        const ci = ri + colIdx[fx + 1];
        if (label[ci] !== b) continue;
        const inL = fx < O, inR = fx >= Pw - O;
        if ((inL || inR) && (inT || inB)) {
          // Corner: three other patches meet here. The new patch must cover at least what the old one did,
          // so that no join between those three is exposed that was never cut properly.
          if (inL) { if (fx < mcL[fy]) mcL[fy] = fx; } else if (Pw - 1 - fx < mcR[fy]) mcR[fy] = Pw - 1 - fx;
          if (inT) { if (fy < mcT[fx]) mcT[fx] = fy; } else if (Ph - 1 - fy < mcB[fx]) mcB[fx] = Ph - 1 - fy;
        }
        const nb = inL ? nl : inR ? nr : inT ? nt : inB ? nbm : -1;
        if (nb < 0) this.setTexel(ci, -1, -1);
        else this.setTexel(ci, nb, this.srcOf(nb, ci % T, (ci / T) | 0));
      }
    }
    this.gatherOld(15);
    this.buildUsageIntegral();
    const curX = this.srcX[b], curY = this.srcY[b];
    const cur = this.score(15, curX, curY);
    let bestX = curX, bestY = curY;
    if (cur > this.goodEnough) {
      this.buildTarget();
      this.searchAll();
      const n = this.shortlist(this.fast ? 12 : 20);
      let best = cur * 0.9;                              // only move for a real improvement
      for (let k = 0; k < n; k++) {
        const sc = this.score(15, this.candX[k], this.candY[k], best);
        if (sc < best) { best = sc; bestX = this.candX[k]; bestY = this.candY[k]; }
      }
      if (bestX !== curX || bestY !== curY) this.moved++;
    }
    this.place(b, bestX, bestY, 15);
    return cur;
  }

  // ---------------------------------------------------------------- driver
  async run(hooks) {
    if (this.degenerate) return this.finishDegenerate();
    const { B } = this, nb = B * B;
    const progress = hooks.progress || (() => {}), cancelled = hooks.cancelled || (() => false);
    const tick = hooks.tick || (() => Promise.resolve());
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    // How strongly reuse of image areas is avoided (in the search and in the final choice), the score range
    // that counts as "equally good" at full variation, and the score below which a block is left alone.
    this.reuse1 = 0.6;
    this.reuse2 = 0.25;
    this.tolerance = 0.6;
    this.goodEnough = 0.12;
    const passes = nb > 200 ? 0 : (this.fast || nb > 40) ? 1 : 2;
    const total = nb * (1 + passes);
    let done = 0, last = now();
    const step = async () => {
      done++;
      if (now() - last < 30) return;
      progress(done / total);
      await tick();
      last = now();
      if (cancelled()) throw CANCEL;
    };
    for (let j = 0; j < B; j++) for (let i = 0; i < B; i++) { this.placeNew(i, j); await step(); }
    this.moved = 0;
    const order = new Int32Array(nb);
    for (let p = 0; p < passes; p++) {
      // Visit the blocks in a seeded random order: a fixed order would push the error in one direction.
      for (let k = 0; k < nb; k++) order[k] = k;
      for (let k = nb - 1; k > 0; k--) { const r = Math.floor(this.rnd() * (k + 1)), t = order[k]; order[k] = order[r]; order[r] = t; }
      const before = this.moved;
      for (let k = 0; k < nb; k++) { this.refine(order[k] % B, (order[k] / B) | 0); await step(); }
      if (this.moved === before) break;
    }
    this.info.moved = this.moved;
    return this.finish();
  }

  /** Total cost and visible length of all joins on the finished tile (same measure as the cuts use). */
  evaluate() {
    const { T, w, label, srcIdx, sR, sG, sB, n2, E2, K2 } = this, n = T * T, iE2 = 1 / E2;
    const d2 = (i, j) => { const dr = sR[i] - sR[j], dg = sG[i] - sG[j], db = sB[i] - sB[j]; return dr * dr + dg * dg + db * db; };
    let cost = 0, len = 0, visible = 0;
    const marks = this.debug ? (this.marks = new Float32Array(n * 2)) : null;
    for (let i = 0; i < n; i++) {
      const X = i % T, la = label[i], sa = srcIdx[i];
      for (let dir = 0; dir < 2; dir++) {
        const j = dir === 0 ? (X < T - 1 ? i + 1 : i - T + 1) : (i + T < n ? i + T : i + T - n);
        if (label[j] === la) continue;
        const sb = srcIdx[j], st = dir === 0 ? 1 : w, g2 = dir === 0 ? this.gx2 : this.gy2;
        const c2 = d2(sb, sa);
        let c = c2 > n2 ? (c2 - n2) * iE2 : 0;
        if (c > 0) {
          const aOk = dir === 0 ? (sa % w) + 1 < w : sa + w < sR.length, bOk = dir === 0 ? sb % w >= 1 : sb - w >= 0;
          if (aOk) { const et = Math.max(0, d2(sb, sa + st) - n2), g = g2[sa + st], t = et / (E2 + K2 * Math.min(g, c2)); if (t < c) c = t; }
          if (bOk) { const es = Math.max(0, d2(sb - st, sa) - n2), g = g2[sb], t = es / (E2 + K2 * Math.min(g, c2)); if (t < c) c = t; }
          c += (dir === 0 ? this.pairH : this.pairV)[this.pal[sa] * this.K + this.pal[sb]];
        }
        cost += c;
        len++;
        if (c > 1) visible++;
        if (marks) marks[i * 2 + dir] = c;
      }
    }
    return { cost: +cost.toFixed(1), len, visible };
  }

  /** Turn the label map into what the shader needs. */
  finish() {
    const { T, w, O, label, srcIdx } = this, n = T * T;
    const mapA = new Float32Array(n * 4), mapD = new Float32Array(n);
    const radius = clamp(Math.ceil(O * 0.5), 1, 12);         // widest feather, in texels
    const far = radius + 2;
    const offX = new Float32Array(n), offY = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const si = srcIdx[i], X = i % T, Y = (i / T) | 0;
      offX[i] = (si % w) - X;
      offY[i] = ((si / w) | 0) - Y;
      mapA[i * 4] = mapA[i * 4 + 2] = offX[i];
      mapA[i * 4 + 1] = mapA[i * 4 + 3] = offY[i];
      mapD[i] = far;
    }
    // Every texel next to a cut tells the texels of other patches around it how far away it is.
    const best = new Float32Array(n).fill(INF);
    for (let Y = 0; Y < T; Y++) for (let X = 0; X < T; X++) {
      const i = X + Y * T, l = label[i];
      const xl = X > 0 ? i - 1 : i + T - 1, xr = X < T - 1 ? i + 1 : i - T + 1;
      const yu = Y > 0 ? i - T : i + n - T, yd = Y < T - 1 ? i + T : i - n + T;
      if (label[xl] === l && label[xr] === l && label[yu] === l && label[yd] === l) continue;
      for (let dy = -radius; dy <= radius; dy++) {
        const y = Y + dy, yy = y < 0 ? y + T : y >= T ? y - T : y, wy = y < 0 ? -1 : y >= T ? 1 : 0;
        for (let dx = -radius; dx <= radius; dx++) {
          const d2 = dx * dx + dy * dy;
          if (d2 === 0 || d2 > radius * radius) continue;
          const x = X + dx, xx = x < 0 ? x + T : x >= T ? x - T : x, wx = x < 0 ? -1 : x >= T ? 1 : 0;
          const q = xx + yy * T;
          if (label[q] === l || d2 >= best[q]) continue;
          best[q] = d2;
          // offset of this patch as seen from texel q (which may lie across the tile border)
          mapA[q * 4 + 2] = offX[i] + wx * T;
          mapA[q * 4 + 3] = offY[i] + wy * T;
          mapD[q] = Math.sqrt(d2) - 0.5;
        }
      }
    }
    if (this.debug) this.info.seams = this.evaluate();
    const out = { T, width: w, height: this.h, radius, mapA, mapD, info: this.info };
    if (this.debug) { out.label = label; out.srcIdx = srcIdx; out.marks = this.marks; }
    return out;
  }

  /** Images too small to quilt: show the image as it is (it still repeats, with a visible join). */
  finishDegenerate() {
    const T = Math.max(2, Math.min(this.w, this.h));
    const mapA = new Float32Array(T * T * 4), mapD = new Float32Array(T * T).fill(4);
    return { T, width: this.w, height: this.h, radius: 1, mapA, mapD, info: { ...this.info, degenerate: true } };
  }
}

/**
 * job: { data (RGBA8, top row first), width, height, scale, patch, overlap, variation, seed, snap, fast }
 * hooks: { progress(fraction), cancelled() -> bool, tick() -> Promise (lets the caller breathe) }
 * Resolves to { T, width, height, radius, mapA (T*T*4 floats), mapD (T*T floats), info }, or null if cancelled.
 */
export async function quilt(job, hooks = {}) {
  try {
    return await new Quilter(job).run(hooks);
  } catch (e) {
    if (e === CANCEL) return null;
    throw e;
  }
}

// ------------------------------------------------------------------------------------------------ worker entry
if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
  const cancelledIds = new Set();
  let chain = Promise.resolve();
  self.onmessage = (ev) => {
    const m = ev.data || {};
    if (m.type === 'cancel') { cancelledIds.add(m.id); return; }
    if (m.type !== 'run') return;
    chain = chain.then(async () => {
      try {
        const result = cancelledIds.has(m.id) ? null : await quilt(m.job, {
          progress: fraction => self.postMessage({ type: 'progress', id: m.id, fraction }),
          cancelled: () => cancelledIds.has(m.id),
          tick: () => new Promise(r => setTimeout(r, 0)),
        });
        if (result) self.postMessage({ type: 'done', id: m.id, result }, [result.mapA.buffer, result.mapD.buffer]);
        else self.postMessage({ type: 'done', id: m.id, result: null });
      } catch (e) {
        self.postMessage({ type: 'error', id: m.id, message: String((e && (e.stack || e.message)) || e) });
      } finally {
        cancelledIds.delete(m.id);
      }
    });
  };
}
