// Web Worker: DICOM series -> baked viewer dataset, entirely on this computer.
//
// in:  {type:'scan', buffers:[ArrayBuffer], maxDim, group?}   parse headers, pick a series, bake it
//      {type:'process', maxDim, group}                        bake another series of the files already held
//      {type:'images', buffers}                               decode an image stack, answer {type:'stack', ...}
//      {type:'processImages', maxDim, params}                 bake the held image stack with the user's geometry
//      (every bake message may carry labelMode: 'anatomy' | 'bands')
// out: {type:'progress', stage, frac}
//      {type:'series', groups:[{index, n, rows, cols, plane, spacing, looks3d, ok, reason}], chosen}
//      {type:'done', result:{dims, spacing, dirDims, intensity, labels, normal, tangent, counts, ...}}
//      {type:'error', message}
//
// Privacy: file names are never sent here, and only the technical DICOM tags listed in dicom.js
// are decoded. Nothing is logged to the console.
import { parseDicom, decodeFrameInto, supportedTS, describeTS } from './dicom.js';
import { bakeVolume } from './bakecore.js';
import { decodeImage } from './imagestack.js';

let held = null;   // { headers, groups } of the last scan

const post = (m, t) => self.postMessage(m, t || []);
const progress = (stage, frac) => post({ type: 'progress', stage, frac });

self.onmessage = async (e) => {
  const m = e.data;
  self.__debugIso = !!m.debugIso;   // tests only: return the resampled volume before cropping
  try {
    if (m.type === 'scan') {
      held = null;
      held = await scanSeries(m.buffers);
      const chosen = Number.isInteger(m.group) ? m.group : 0;
      post({ type: 'series', groups: held.groups.map(summary), chosen, nonImage: held.nonImage, errors: held.errors });
      await processGroup(chosen, m.maxDim, m.labelMode);
    } else if (m.type === 'process') {
      if (!held || !held.groups) throw new Error('The files are no longer in memory: load the scan again.');
      await processGroup(m.group, m.maxDim, m.labelMode);
    } else if (m.type === 'images') {
      held = null;
      held = await decodeStack(m.buffers);
      post({ type: 'stack', n: held.n, w: held.w, h: held.h, bits: held.bits, warnings: held.warnings });
    } else if (m.type === 'processImages') {
      if (!held || !held.pages) throw new Error('The images are no longer in memory: load them again.');
      await processStack(m.params || {}, m.maxDim, m.labelMode);
    } else if (m.type === 'clear') {
      held = null;
    }
  } catch (err) {
    post({ type: 'error', message: String((err && err.message) || err) });
  }
};

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const median = (a) => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) >> 1] : 0.5 * (s[n / 2 - 1] + s[n / 2])) : NaN; };

async function scanSeries(buffers) {
  const headers = [];
  let nonImage = 0, errors = 0;
  for (let i = 0; i < buffers.length; i++) {
    if (i % 16 === 0) progress('Reading DICOM headers', i / buffers.length);
    try {
      const h = await parseDicom(buffers[i]);
      if (h) headers.push(h); else nonImage++;
    } catch (_) { errors++; }
  }
  if (!headers.length) {
    throw new Error(buffers.length ? `No DICOM images found in ${buffers.length} file${buffers.length > 1 ? 's' : ''}.` : 'No files.');
  }
  // one entry per frame; group by series, orientation and matrix (localizers often mix planes)
  const map = new Map();
  for (const h of headers) {
    for (let f = 0; f < h.frames; f++) {
      const fi = h.frameInfo[f];
      const iop = fi.iop && fi.iop.length === 6 && fi.iop.every(Number.isFinite) ? fi.iop : null;
      const ipp = fi.ipp && fi.ipp.length === 3 && fi.ipp.every(Number.isFinite) ? fi.ipp : null;
      const key = [h.seriesUID, iop ? iop.map((x) => x.toFixed(3)).join(',') : '-', h.rows, h.cols].join('|');
      let g = map.get(key);
      if (!g) map.set(key, g = { slices: [], rows: h.rows, cols: h.cols, iop });
      g.slices.push({ h, f, ipp, fi, inst: h.instance * 100000 + f });
    }
  }
  const groups = [];
  for (const g of map.values()) {
    const iop = g.iop || [1, 0, 0, 0, 1, 0];
    const nrm = cross(iop.slice(0, 3), iop.slice(3));
    const geo = g.slices.every((s) => s.ipp) && !!g.iop;
    for (const s of g.slices) s.pos = geo ? dot(s.ipp, nrm) : s.inst;
    g.slices.sort((a, b) => a.pos - b.pos || a.inst - b.inst);
    // drop repeated positions (several echoes / time points): keep the first
    const uniq = [];
    for (const s of g.slices) if (!uniq.length || Math.abs(s.pos - uniq[uniq.length - 1].pos) > 0.01) uniq.push(s);
    g.repeats = g.slices.length - uniq.length;
    g.slices = uniq;
    g.n = uniq.length;
    g.geo = geo;
    g.nrm = nrm;
    const gaps = [];
    for (let i = 1; i < uniq.length; i++) gaps.push(uniq[i].pos - uniq[i - 1].pos);
    g.gap = geo && gaps.length ? median(gaps) : null;
    g.regular = !!g.gap && gaps.every((d) => Math.abs(d - g.gap) < 0.25 * g.gap + 0.05);
    g.looks3d = g.n >= 20 && g.regular;
    const a = nrm.map(Math.abs);
    g.plane = !g.iop ? 'unknown plane' : ['sagittal', 'coronal', 'axial'][a.indexOf(Math.max(...a))];
    const fi0 = g.slices[0].fi, h0 = g.slices[0].h;
    g.ps = fi0.pixelSpacing && fi0.pixelSpacing.length >= 2 && fi0.pixelSpacing.every((x) => x > 0) ? fi0.pixelSpacing : null;
    g.ts = h0.ts;
    groups.push(g);
  }
  groups.sort((a, b) => (b.looks3d - a.looks3d) || (b.n - a.n));
  groups.forEach((g, i) => { g.index = i; });
  return { headers, groups, nonImage, errors };
}

function groupProblem(g) {
  if (g.n < 20) return `only ${g.n} slice${g.n === 1 ? '' : 's'} (a 3-D head scan needs at least 20)`;
  const bad = g.slices.find((s) => !supportedTS(s.h.ts));
  if (bad) return `compressed as ${describeTS(bad.h.ts)}`;
  const h = g.slices[0].h;
  if (h.spp !== 1 || !/^MONOCHROME[12]$/.test(h.photometric)) return 'a colour image, not a greyscale scan';
  if (![8, 16, 32].includes(h.bitsAlloc)) return `${h.bitsAlloc}-bit pixels`;
  return null;
}

function summary(g) {
  const p = groupProblem(g);
  return {
    index: g.index, n: g.n, rows: g.rows, cols: g.cols, plane: g.plane, looks3d: g.looks3d,
    spacing: g.ps ? [g.ps[0], g.ps[1], g.gap] : null, ok: !p, reason: p,
  };
}

async function processGroup(index, maxDim, labelMode) {
  const g = held.groups[index];
  if (!g) throw new Error('No such series.');
  const prob = groupProblem(g);
  if (prob) {
    if (/^compressed/.test(prob)) {
      throw new Error(`This series is ${prob}, which this page cannot decode. Convert it to uncompressed DICOM first ` +
        '(for example "gdcmconv --raw in.dcm out.dcm", or dcm2niix to NIfTI for the local bake), or use the local Python bake.');
    }
    throw new Error(`This series cannot be used: ${prob}.`);
  }
  const t0 = performance.now();
  const warnings = [];
  if (!g.geo) warnings.push('the files have no position / orientation information: slices were ordered by instance number and assumed axial');
  if (g.repeats) warnings.push(`${g.repeats} slices at repeated positions were skipped (several echoes or time points?)`);
  if (g.gap && !g.regular) warnings.push('slice spacing is not uniform: resampled along the real slice positions');
  const insts = g.slices.map((s) => s.h.instance).filter((x) => x > 0).sort((a, b) => a - b);
  if (insts.length > 2 && g.slices.every((s) => s.h.frames === 1) && insts[insts.length - 1] - insts[0] + 1 !== insts.length) {
    warnings.push('instance numbers have gaps: the series may be incomplete');
  }
  const R = g.rows, C = g.cols, S = g.n, frame = R * C;
  // storage: raw integers when no rescale is needed, else float32
  const h0 = g.slices[0].h;
  const mono1 = g.slices.some((s) => s.h.photometric === 'MONOCHROME1');
  const plain = !mono1 && g.slices.every((s) => (s.fi.slope ?? 1) === 1 && (s.fi.intercept ?? 0) === 0 &&
    s.h.bitsAlloc === h0.bitsAlloc && s.h.pixelRep === h0.pixelRep);
  let Arr = Float32Array;
  if (plain && h0.bitsAlloc === 8) Arr = h0.pixelRep ? Int8Array : Uint8Array;
  else if (plain && h0.bitsAlloc === 16) Arr = h0.pixelRep ? Int16Array : Uint16Array;
  let native;
  try { native = new Arr(frame * S); } catch (_) { throw new Error('Not enough memory for this series.'); }
  for (let s = 0; s < S; s++) {
    if (s % 8 === 0) progress('Decoding images', s / S);
    const sl = g.slices[s];
    decodeFrameInto(sl.h, sl.f, native, s * frame, {
      raw: Arr !== Float32Array, slope: sl.fi.slope ?? 1, intercept: sl.fi.intercept ?? 0,
      sign: sl.h.photometric === 'MONOCHROME1' ? -1 : 1,
    });
  }
  if (mono1) {
    // MONOCHROME1 (low values bright): values were negated while decoding; shift so the darkest
    // value of the inverted image is the old maximum's place (air ends near zero, as on MONOCHROME2)
    let mn = Infinity;
    for (let i = 0; i < native.length; i++) if (native[i] < mn) mn = native[i];
    for (let i = 0; i < native.length; i++) native[i] -= mn;
  }
  if (held.errors) warnings.push(`${held.errors} file${held.errors > 1 ? 's' : ''} could not be read and ${held.errors > 1 ? 'were' : 'was'} skipped`);
  const tDecode = performance.now() - t0;
  // geometry (volio.load_dicom_series): array axes (col, row, slice)
  const iop = g.iop || [1, 0, 0, 0, 1, 0];
  const Xd = iop.slice(0, 3), Yd = iop.slice(3), Nd = g.nrm;
  const ps = g.ps || [1, 1];
  if (!g.ps) warnings.push('no pixel spacing in the files: 1 mm assumed');
  const thick = g.slices[0].fi.thickness || g.slices[0].h.spacingBetween;
  const gap = g.gap > 0 ? g.gap : (g.slices[0].h.spacingBetween || thick || 1);
  const M = [0, 1, 2].map((r) => [Xd[r] * ps[1], Yd[r] * ps[0], Nd[r] * gap]);
  const origin = g.slices[0].ipp ? [...g.slices[0].ipp] : [0, 0, 0];
  // real slice positions only when the spacing is irregular (regular series use the median gap, as bake.py)
  const positions = g.geo && !g.regular ? Float64Array.from(g.slices.map((s) => s.pos)) : null;
  const log = [];
  const res = bakeVolume(native, { dims: [C, R, S], M, origin, positions, gap }, { maxDim: maxDim || 224, labelMode, debugIso: self.__debugIso },
    progress, (s) => log.push(s));
  native = null;
  const ms = performance.now() - t0;
  const result = {
    ...res, ms, decodeMs: tDecode, log, warnings, group: index,
    source: { slices: S, rows: R, cols: C, plane: g.plane, spacing: [ps[0], ps[1], gap] },
  };
  post({ type: 'done', result }, [res.intensity.buffer, res.labels.buffer, res.normal.buffer, res.tangent.buffer]);
}

// ------------------------------------------------------------------ image stacks
// buffers arrive already in slice order (natural file-name order, sorted on the page)
async function decodeStack(buffers) {
  const pages = [], warnings = [];
  let failed = 0, maxBits = 8, float = false;
  for (let i = 0; i < buffers.length; i++) {
    if (i % 4 === 0) progress('Decoding images', i / buffers.length);
    let got;
    try { got = await decodeImage(buffers[i]); } catch (e) {
      if (/not supported|interlaced|cannot decode/.test(e.message)) throw new Error(`An image cannot be read: ${e.message}.`);
      failed++; continue;
    }
    buffers[i] = null;
    for (const p of got) {
      maxBits = Math.max(maxBits, p.bits);
      // integer images are kept as 16-bit to halve the memory; floating-point TIFF stays float
      let data = p.data;
      let neg = false;
      for (let k = 0; k < data.length && !neg; k++) if (data[k] < 0) neg = true;
      if (p.bits === 32 || neg || float) float = true;
      else { const q = new Uint16Array(data.length); for (let k = 0; k < q.length; k++) q[k] = Math.max(0, Math.min(65535, Math.round(data[k]))); data = q; }
      pages.push({ w: p.w, h: p.h, data });
    }
  }
  if (!pages.length) throw new Error('None of the images could be decoded.');
  if (float) for (const p of pages) if (!(p.data instanceof Float32Array)) p.data = Float32Array.from(p.data);
  // keep the most common size
  const sizes = new Map();
  for (const p of pages) { const k = p.w + 'x' + p.h; sizes.set(k, (sizes.get(k) || 0) + 1); }
  const [best] = [...sizes.entries()].sort((a, b) => b[1] - a[1]);
  const [w, h] = best[0].split('x').map(Number);
  const keep = pages.filter((p) => p.w === w && p.h === h);
  if (keep.length < pages.length) warnings.push(`${pages.length - keep.length} image${pages.length - keep.length > 1 ? 's' : ''} of a different size ${pages.length - keep.length > 1 ? 'were' : 'was'} skipped`);
  if (failed) warnings.push(`${failed} file${failed > 1 ? 's' : ''} could not be decoded and ${failed > 1 ? 'were' : 'was'} skipped`);
  if (keep.length < 20) throw new Error(`Only ${keep.length} usable image${keep.length === 1 ? '' : 's'} of the same size: a 3-D stack needs at least 20 slices.`);
  return { pages: keep, n: keep.length, w, h, bits: float ? 32 : maxBits, float, warnings };
}

// planes: image column direction, image row direction, slice direction (LPS); same conventions as a
// DICOM viewer shows them: axial image right = patient left, down = posterior, slices foot -> head
const PLANES = {
  axial: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  coronal: [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
  sagittal: [[0, 1, 0], [0, 0, -1], [-1, 0, 0]],
};

async function processStack(params, maxDim, labelMode) {
  const { pages, w: C, h: R } = held;
  const S = pages.length, frame = R * C;
  const px = +params.pixel > 0 ? +params.pixel : 1, gap = +params.spacing > 0 ? +params.spacing : 1;
  const plane = PLANES[params.plane] ? params.plane : 'axial';
  const t0 = performance.now();
  let native;
  try { native = held.float ? new Float32Array(frame * S) : new Uint16Array(frame * S); } catch (_) { throw new Error('Not enough memory for this stack.'); }
  let mx = -Infinity;
  if (params.invert) for (const p of pages) for (let i = 0; i < frame; i++) if (p.data[i] > mx) mx = p.data[i];
  for (let s = 0; s < S; s++) {
    if (s % 8 === 0) progress('Arranging slices', s / S);
    const src = pages[params.reverse ? S - 1 - s : s].data, base = s * frame;
    for (let r = 0; r < R; r++) {
      const rr = params.flipV ? R - 1 - r : r;
      for (let c = 0; c < C; c++) {
        let v = src[rr * C + (params.flipH ? C - 1 - c : c)];
        if (params.invert) v = mx - v;   // brightest -> 0, so a white background becomes black
        native[base + r * C + c] = v;
      }
    }
  }
  const [Xd, Yd, Nd] = PLANES[plane];
  const M = [0, 1, 2].map((r) => [Xd[r] * px, Yd[r] * px, Nd[r] * gap]);
  const log = [];
  const res = bakeVolume(native, { dims: [C, R, S], M, origin: [0, 0, 0], positions: null, gap },
    { maxDim: maxDim || 224, labelMode, debugIso: self.__debugIso }, progress, (s) => log.push(s));
  native = null;
  const result = {
    ...res, ms: performance.now() - t0, decodeMs: 0, log, warnings: held.warnings.slice(), group: 0,
    source: { slices: S, rows: R, cols: C, plane, spacing: [px, px, gap], images: true },
  };
  post({ type: 'done', result }, [res.intensity.buffer, res.labels.buffer, res.normal.buffer, res.tangent.buffer]);
}
