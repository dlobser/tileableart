// Minimal DICOM reader for MR/CT image series (runs in the scan worker).
//
// Only the technical tags needed to rebuild a volume are decoded: transfer syntax, image size, bit
// depth, photometric interpretation, rescale, pixel spacing, slice thickness / spacing, image
// position / orientation, series instance UID, instance number, number of frames and pixel data.
// Every other element - including all patient, study, institution and operator attributes - is
// skipped by its length without being decoded, stored or logged.
//
// Supported transfer syntaxes: implicit VR little endian, explicit VR little endian, deflated explicit
// VR little endian, explicit VR big endian, RLE lossless, JPEG lossless (process 14, any predictor,
// including the common "selection value 1" syntax). Other compressed syntaxes are reported as such.
// Files without the 128-byte preamble + "DICM" are accepted when they parse as an implicit or
// explicit VR little-endian dataset that contains an image.

export const TS = {
  IMPLICIT_LE: '1.2.840.10008.1.2',
  EXPLICIT_LE: '1.2.840.10008.1.2.1',
  DEFLATED_LE: '1.2.840.10008.1.2.1.99',
  EXPLICIT_BE: '1.2.840.10008.1.2.2',
  RLE: '1.2.840.10008.1.2.5',
  JPEG_LOSSLESS: '1.2.840.10008.1.2.4.57',
  JPEG_LOSSLESS_SV1: '1.2.840.10008.1.2.4.70',
};

const COMPRESSED_NAMES = [
  [/^1\.2\.840\.10008\.1\.2\.4\.5[01]$/, 'JPEG (lossy)'],
  [/^1\.2\.840\.10008\.1\.2\.4\.(5[2-9]|6\d)$/, 'JPEG (extended / retired)'],
  [/^1\.2\.840\.10008\.1\.2\.4\.8[01]$/, 'JPEG-LS'],
  [/^1\.2\.840\.10008\.1\.2\.4\.9[0-3]$/, 'JPEG 2000'],
  [/^1\.2\.840\.10008\.1\.2\.4\.20[1-3]$/, 'HTJ2K'],
  [/^1\.2\.840\.10008\.1\.2\.4\.10[0-8]$/, 'MPEG / video'],
];

export function supportedTS(ts) {
  return Object.values(TS).includes(ts);
}
export function describeTS(ts) {
  for (const [re, name] of COMPRESSED_NAMES) if (re.test(ts)) return name;
  return 'an unsupported transfer syntax (' + ts + ')';
}

const tagOf = (g, e) => g * 65536 + e;
const ITEM = tagOf(0xFFFE, 0xE000), ITEM_END = tagOf(0xFFFE, 0xE00D), SEQ_END = tagOf(0xFFFE, 0xE0DD);
const PIXEL = tagOf(0x7FE0, 0x0010);
const SHARED_FG = tagOf(0x5200, 0x9229), PERFRAME_FG = tagOf(0x5200, 0x9230);
// functional-group macros that hold geometry / rescale (descended into only inside the groups above)
const FG_MACROS = new Set([tagOf(0x0020, 0x9113), tagOf(0x0020, 0x9116), tagOf(0x0028, 0x9110), tagOf(0x0028, 0x9145)]);
const LONG_VR = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'UC', 'UN', 'UR', 'UT', 'SV', 'UV']);

// the only attributes ever decoded
const WANT = new Map([
  [tagOf(0x0020, 0x000E), 'seriesUID'], [tagOf(0x0020, 0x0013), 'instance'],
  [tagOf(0x0020, 0x0032), 'ipp'], [tagOf(0x0020, 0x0037), 'iop'],
  [tagOf(0x0028, 0x0002), 'spp'], [tagOf(0x0028, 0x0004), 'photometric'], [tagOf(0x0028, 0x0008), 'frames'],
  [tagOf(0x0028, 0x0010), 'rows'], [tagOf(0x0028, 0x0011), 'cols'], [tagOf(0x0028, 0x0030), 'pixelSpacing'],
  [tagOf(0x0028, 0x0100), 'bitsAlloc'], [tagOf(0x0028, 0x0101), 'bitsStored'], [tagOf(0x0028, 0x0103), 'pixelRep'],
  [tagOf(0x0028, 0x1052), 'intercept'], [tagOf(0x0028, 0x1053), 'slope'],
  [tagOf(0x0018, 0x0050), 'thickness'], [tagOf(0x0018, 0x0088), 'spacingBetween'],
]);
const US_KEYS = new Set(['spp', 'rows', 'cols', 'bitsAlloc', 'bitsStored', 'pixelRep']);
const LIST_KEYS = new Set(['ipp', 'iop', 'pixelSpacing']);
const STR_KEYS = new Set(['seriesUID', 'photometric']);

class Reader {
  constructor(u8, le) { this.u8 = u8; this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); this.le = le; this.n = u8.length; }
  u16(p) { return this.dv.getUint16(p, this.le); }
  u32(p) { return this.dv.getUint32(p, this.le); }
  str(p, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(this.u8[p + i]);
    return s.replace(/[\0 ]+$/, '').replace(/^ +/, '');
  }
}

function fail(msg) { throw new Error(msg); }

// store a whitelisted value into target
function capture(rd, target, key, p, len, vr) {
  if (US_KEYS.has(key) && (vr === 'US' || vr === 'SS' || vr === null || vr === 'UL')) {
    if (len >= 4 && vr === 'UL') target[key] = rd.u32(p);
    else if (len >= 2) target[key] = rd.u16(p);
    return;
  }
  const s = rd.str(p, Math.min(len, 1024));
  if (STR_KEYS.has(key)) target[key] = s;
  else if (LIST_KEYS.has(key)) target[key] = s.split('\\').map((x) => parseFloat(x));
  else { const v = parseFloat(s.split('\\')[0]); if (Number.isFinite(v)) target[key] = v; }
}

// Walk elements in [pos, end). ctx: { top, shared, perFrame } ; target: object receiving values or null.
// Returns the position after the dataset (after an item delimiter when one ends it), or -1 when the
// top-level pixel data was reached (parsing stops there).
function readDataset(rd, pos, end, explicit, target, ctx, depth) {
  if (depth > 12) fail('DICOM: sequences nested too deeply');
  while (pos + 8 <= end) {
    const g = rd.u16(pos), e = rd.u16(pos + 2), tag = tagOf(g, e);
    if (tag === ITEM_END || tag === SEQ_END) return pos + 8;
    let vr = null, len, hdr;
    if (g === 0xFFFE) { len = rd.u32(pos + 4); hdr = 8; }
    else if (explicit) {
      const a = rd.u8[pos + 4], b = rd.u8[pos + 5];
      if (a < 65 || a > 90 || b < 65 || b > 90) fail('DICOM: invalid value representation');
      vr = String.fromCharCode(a, b);
      if (LONG_VR.has(vr)) { len = rd.u32(pos + 8); hdr = 12; } else { len = rd.u16(pos + 6); hdr = 8; }
    } else { len = rd.u32(pos + 4); hdr = 8; }
    const vp = pos + hdr;
    if (tag === PIXEL) {
      const isTop = target && target === ctx.top;
      if (len === 0xFFFFFFFF) {
        const frags = [];
        const after = readFragments(rd, vp, end, frags);
        if (isTop) { ctx.top.pixel = { encapsulated: true, fragments: frags }; return -1; }
        pos = after; continue;
      }
      if (vp + len > end && isTop) {
        // a few writers produce a pixel element that is a little short or long at the end of the file
        if (vp + len > end + 2) fail('DICOM: pixel data truncated');
      }
      if (isTop) { ctx.top.pixel = { encapsulated: false, offset: vp, length: Math.min(len, end - vp), vr }; return -1; }
      pos = vp + len; continue;
    }
    if (len === 0xFFFFFFFF) {
      // undefined length: a sequence (SQ, UN-encoded sequence, or implicit VR)
      const childExplicit = vr === 'UN' ? false : explicit;
      pos = readSequence(rd, vp, end, childExplicit, tag, target, ctx, depth);
      continue;
    }
    if (vp + len > end) fail('DICOM: element runs past the end of the file');
    const isSeq = vr === 'SQ' || (!explicit && (tag === SHARED_FG || tag === PERFRAME_FG || (target && target !== ctx.top && FG_MACROS.has(tag))));
    if (isSeq) {
      if (tag === SHARED_FG || tag === PERFRAME_FG || (target && target !== ctx.top && FG_MACROS.has(tag))) {
        readSequence(rd, vp, vp + len, explicit, tag, target, ctx, depth);
      }
      // any other defined-length sequence is skipped without looking inside
    } else if (target) {
      const key = WANT.get(tag);
      if (key) capture(rd, target, key, vp, len, vr);
    }
    pos = vp + len;
  }
  return pos;
}

function readSequence(rd, pos, end, explicit, seqTag, target, ctx, depth) {
  let n = 0;
  while (pos + 8 <= end) {
    const t = tagOf(rd.u16(pos), rd.u16(pos + 2)), len = rd.u32(pos + 4);
    pos += 8;
    if (t === SEQ_END) return pos;
    if (t !== ITEM) fail('DICOM: malformed sequence');
    // choose where values found inside this item go
    let tg = null;
    if (target && target === ctx.top && seqTag === SHARED_FG) tg = ctx.shared;
    else if (target && target === ctx.top && seqTag === PERFRAME_FG) { tg = ctx.perFrame[n] = ctx.perFrame[n] || {}; }
    else if (target && target !== ctx.top && FG_MACROS.has(seqTag)) tg = target;
    if (len === 0xFFFFFFFF) pos = readDataset(rd, pos, end, explicit, tg, ctx, depth + 1);
    else {
      if (pos + len > end) fail('DICOM: sequence item runs past the end');
      if (tg) readDataset(rd, pos, pos + len, explicit, tg, ctx, depth + 1);
      else if (seqTag === SHARED_FG || seqTag === PERFRAME_FG || FG_MACROS.has(seqTag)) { /* nothing to capture */ }
      pos += len;
    }
    n++;
  }
  return pos;
}

function readFragments(rd, pos, end, frags) {
  let first = true;
  while (pos + 8 <= end) {
    const t = tagOf(rd.u16(pos), rd.u16(pos + 2)), len = rd.u32(pos + 4);
    pos += 8;
    if (t === SEQ_END) return pos;
    if (t !== ITEM) fail('DICOM: malformed encapsulated pixel data');
    if (pos + len > end) fail('DICOM: pixel data fragment truncated');
    if (first) { frags.bot = { offset: pos, length: len }; first = false; }
    else frags.push({ offset: pos, length: len });
    pos += len;
  }
  return pos;
}

async function inflateRaw(u8) {
  if (typeof DecompressionStream !== 'function') fail('This browser cannot decompress deflated DICOM files');
  const run = async (b) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  try { return await run(u8); } catch (e) {
    // files are padded to an even length: a trailing zero byte after the deflate stream is rejected
    if (u8.length > 1 && u8[u8.length - 1] === 0) return await run(u8.subarray(0, u8.length - 1));
    throw e;
  }
}

const PLAUSIBLE_FIRST_GROUPS = new Set([0x0002, 0x0008, 0x0010, 0x0018, 0x0020, 0x0028]);

// -> header object (see below) or null when the buffer is not a DICOM image
export async function parseDicom(buffer) {
  let u8 = new Uint8Array(buffer);
  if (u8.length < 16) return null;
  let pos, ts, explicit = true, le = true;
  const hasMagic = u8.length > 132 && u8[128] === 0x44 && u8[129] === 0x49 && u8[130] === 0x43 && u8[131] === 0x4D;
  if (hasMagic) {
    // file meta group: always explicit VR little endian
    const rd = new Reader(u8, true);
    pos = 132;
    const meta = {};
    while (pos + 8 <= u8.length && rd.u16(pos) === 0x0002) {
      const e = rd.u16(pos + 2), vr = String.fromCharCode(u8[pos + 4], u8[pos + 5]);
      let len, hdr;
      if (LONG_VR.has(vr)) { len = rd.u32(pos + 8); hdr = 12; } else { len = rd.u16(pos + 6); hdr = 8; }
      if (e === 0x0010) meta.ts = rd.str(pos + hdr, len);
      pos += hdr + len;
    }
    ts = meta.ts || TS.EXPLICIT_LE;
  } else {
    // headerless: accept only a plausible little-endian dataset start
    const g = u8[0] | (u8[1] << 8);
    if (!PLAUSIBLE_FIRST_GROUPS.has(g)) return null;
    const a = u8[4], b = u8[5];
    explicit = a >= 65 && a <= 90 && b >= 65 && b <= 90;
    ts = explicit ? TS.EXPLICIT_LE : TS.IMPLICIT_LE;
    pos = 0;
  }
  if (ts === TS.IMPLICIT_LE) explicit = false;
  if (ts === TS.EXPLICIT_BE) le = false;
  if (ts === TS.DEFLATED_LE) { u8 = await inflateRaw(u8.subarray(pos)); pos = 0; }

  const top = {}, ctx = { top, shared: {}, perFrame: [] };
  const rd = new Reader(u8, le);
  try {
    readDataset(rd, pos, u8.length, explicit, top, ctx, 0);
  } catch (e) {
    if (!hasMagic) return null;
    throw e;
  }
  if (!top.rows || !top.cols || !top.pixel) return null;   // not an image (DICOMDIR, report, ...)
  const hdr = {
    ts, le, data: u8,
    seriesUID: top.seriesUID || '', instance: Number.isFinite(top.instance) ? top.instance : 0,
    rows: top.rows, cols: top.cols, spp: top.spp || 1,
    bitsAlloc: top.bitsAlloc || 16, bitsStored: top.bitsStored || top.bitsAlloc || 16, pixelRep: top.pixelRep || 0,
    photometric: (top.photometric || 'MONOCHROME2').toUpperCase(),
    frames: Math.max(1, Math.round(top.frames || 1)),
    pixel: top.pixel,
    thickness: top.thickness, spacingBetween: top.spacingBetween,
  };
  // geometry / rescale: per-frame groups override shared groups override top level
  const sh = ctx.shared;
  const pick = (k, f) => (f && f[k] !== undefined ? f[k] : sh[k] !== undefined ? sh[k] : top[k]);
  hdr.frameInfo = [];
  for (let f = 0; f < hdr.frames; f++) {
    const pf = ctx.perFrame[f];
    hdr.frameInfo.push({
      ipp: pick('ipp', pf), iop: pick('iop', pf), pixelSpacing: pick('pixelSpacing', pf),
      thickness: pick('thickness', pf), slope: pick('slope', pf), intercept: pick('intercept', pf),
    });
  }
  return hdr;
}

// ------------------------------------------------------------------ pixel decoding
// Writes frame f of hdr into dst[dstOff ...] (rows*cols values, row-major) after applying
// value = raw * slope + intercept (and the MONOCHROME1 inversion handled by the caller via `sign`).
// When `raw` is true the stored values are written unchanged (dst has a suitable integer type).
export function decodeFrameInto(hdr, f, dst, dstOff, { raw, slope = 1, intercept = 0, sign = 1 }) {
  const n = hdr.rows * hdr.cols;
  const vals = decodeFrameRaw(hdr, f);   // Int32Array / Uint16Array / Int16Array / Uint8Array of stored values
  if (raw) {
    for (let i = 0; i < n; i++) dst[dstOff + i] = vals[i];
  } else {
    const a = slope * sign, b = intercept * sign;
    for (let i = 0; i < n; i++) dst[dstOff + i] = vals[i] * a + b;
  }
}

function frameBytes(hdr, f) {
  const px = hdr.pixel, u8 = hdr.data;
  if (!px.encapsulated) {
    const bpp = hdr.bitsAlloc / 8, size = hdr.rows * hdr.cols * bpp * hdr.spp;
    const off = px.offset + f * size;
    if (off + size > px.offset + px.length + 1) fail('DICOM: pixel data shorter than the image size');
    return u8.subarray(off, Math.min(off + size, u8.length));
  }
  const fr = px.fragments;
  if (!fr.length) fail('DICOM: no compressed pixel data');
  if (hdr.frames === 1) return concatFragments(u8, fr);
  if (fr.length === hdr.frames) return u8.subarray(fr[f].offset, fr[f].offset + fr[f].length);
  const bot = fr.bot;
  if (bot && bot.length >= 4 * hdr.frames) {
    const dv = new DataView(u8.buffer, u8.byteOffset + bot.offset, bot.length);
    const start = dv.getUint32(4 * f, true), stop = f + 1 < hdr.frames ? dv.getUint32(4 * (f + 1), true) : Infinity;
    // offsets are relative to the first fragment's item tag (8 bytes before its data)
    const base = fr[0].offset - 8, pick = fr.filter((x) => x.offset - 8 - base >= start && x.offset - 8 - base < stop);
    return concatFragments(u8, pick);
  }
  fail('DICOM: cannot split the compressed multi-frame pixel data into frames');
}

function concatFragments(u8, fr) {
  if (fr.length === 1) return u8.subarray(fr[0].offset, fr[0].offset + fr[0].length);
  const tot = fr.reduce((s, x) => s + x.length, 0), out = new Uint8Array(tot);
  let o = 0;
  for (const x of fr) { out.set(u8.subarray(x.offset, x.offset + x.length), o); o += x.length; }
  return out;
}

function signExtend(vals, bits) {
  const sh = 32 - bits;
  const out = new Int32Array(vals.length);
  for (let i = 0; i < vals.length; i++) out[i] = (vals[i] << sh) >> sh;
  return out;
}
function maskBits(vals, bits) {
  if (bits >= 32) return vals;
  const m = bits >= 31 ? 0x7FFFFFFF : (1 << bits) - 1;
  for (let i = 0; i < vals.length; i++) vals[i] &= m;
  return vals;
}

export function decodeFrameRaw(hdr, f) {
  const n = hdr.rows * hdr.cols, bs = hdr.bitsStored, signed = hdr.pixelRep === 1;
  const bytes = frameBytes(hdr, f);
  let vals;
  if (hdr.ts === TS.RLE) vals = decodeRLE(bytes, n, hdr.bitsAlloc);
  else if (hdr.ts === TS.JPEG_LOSSLESS || hdr.ts === TS.JPEG_LOSSLESS_SV1) {
    const j = decodeJpegLossless(bytes);
    if (j.width !== hdr.cols || j.height !== hdr.rows) fail('JPEG image size does not match the DICOM header');
    vals = j.samples;
  } else {
    // native
    if (bytes.length < n * hdr.bitsAlloc / 8) fail('DICOM: pixel data shorter than the image size');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), le = hdr.le;
    if (hdr.bitsAlloc === 8) vals = new Uint8Array(bytes.subarray(0, n));
    else if (hdr.bitsAlloc === 16) { vals = new Uint16Array(n); for (let i = 0; i < n; i++) vals[i] = dv.getUint16(2 * i, le); }
    else if (hdr.bitsAlloc === 32) { vals = new Uint32Array(n); for (let i = 0; i < n; i++) vals[i] = dv.getUint32(4 * i, le); }
    else fail(`DICOM: ${hdr.bitsAlloc}-bit pixels are not supported`);
  }
  if (signed) return signExtend(vals, Math.min(bs, hdr.bitsAlloc));
  if (bs < hdr.bitsAlloc) {
    const v32 = vals instanceof Uint32Array ? vals : Uint32Array.from(vals);
    return maskBits(v32, bs);
  }
  return vals;
}

// ------------------------------------------------------------------ RLE lossless (PS3.5 G)
export function decodeRLE(bytes, n, bitsAlloc) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nseg = dv.getUint32(0, true), bps = bitsAlloc / 8;
  if (nseg !== bps) fail(`RLE: ${nseg} segments for ${bitsAlloc}-bit samples (only single-sample images are supported)`);
  const planes = [];
  for (let s = 0; s < nseg; s++) {
    const start = dv.getUint32(4 + 4 * s, true), stop = s + 1 < nseg ? dv.getUint32(8 + 4 * s, true) : bytes.length;
    const out = new Uint8Array(n);
    let p = start, o = 0;
    while (o < n && p < stop) {
      const c = bytes[p++];
      if (c < 128) { const k = c + 1; out.set(bytes.subarray(p, p + Math.min(k, n - o)), o); p += k; o += k; }
      else if (c > 128) { const k = 257 - c; out.fill(bytes[p++], o, Math.min(n, o + k)); o += k; }
    }
    if (o < n) fail('RLE: segment too short');
    planes.push(out);
  }
  if (bps === 1) return planes[0];
  if (bps === 2) { const v = new Uint16Array(n), a = planes[0], b = planes[1]; for (let i = 0; i < n; i++) v[i] = (a[i] << 8) | b[i]; return v; }
  if (bps === 4) {
    const v = new Uint32Array(n);
    for (let i = 0; i < n; i++) v[i] = ((planes[0][i] << 24) | (planes[1][i] << 16) | (planes[2][i] << 8) | planes[3][i]) >>> 0;
    return v;
  }
  fail('RLE: unsupported sample size');
}

// ------------------------------------------------------------------ JPEG lossless (ITU T.81 process 14, Huffman)
function buildLut(counts, symbols) {
  const lut = new Uint32Array(65536);
  let code = 0, k = 0;
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < counts[l - 1]; i++) {
      const sym = symbols[k++], shift = 16 - l, start = code << shift;
      if (start + (1 << shift) > 65536) fail('JPEG: invalid Huffman table');
      lut.fill((l << 8) | sym, start, start + (1 << shift));
      code++;
    }
    code <<= 1;
  }
  return lut;
}

export function decodeJpegLossless(data) {
  const n = data.length;
  const u16 = (q) => (data[q] << 8) | data[q + 1];
  if (n < 4 || u16(0) !== 0xFFD8) fail('JPEG: missing start-of-image marker');
  let p = 2, frame = null, ri = 0, result = null;
  const tables = [];
  while (p < n - 1) {
    if (data[p] !== 0xFF) { p++; continue; }
    const m = data[p + 1];
    if (m === 0xFF) { p++; continue; }
    p += 2;
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) continue;
    if (m === 0xD9) break;
    const len = u16(p), seg = p + 2, end = p + len;
    if (end > n) fail('JPEG: truncated segment');
    if (m === 0xC3) {
      const nf = data[seg + 5];
      frame = { P: data[seg], Y: u16(seg + 1), X: u16(seg + 3), Nf: nf, comp: data[seg + 6] };
      if (nf !== 1) fail('JPEG lossless with more than one component (colour) is not supported');
      if (!frame.Y) fail('JPEG: image height defined by a DNL marker is not supported');
    } else if ((m >= 0xC0 && m <= 0xCF) && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      fail(m === 0xC0 || m === 0xC1 || m === 0xC2 ? 'lossy JPEG' : 'this JPEG variant is not supported (only lossless Huffman, process 14)');
    } else if (m === 0xC4) {
      let q = seg;
      while (q < end) {
        const th = data[q] & 15, counts = data.subarray(q + 1, q + 17);
        let tot = 0; for (let i = 0; i < 16; i++) tot += counts[i];
        tables[th] = buildLut(counts, data.subarray(q + 17, q + 17 + tot));
        q += 17 + tot;
      }
    } else if (m === 0xDD) {
      ri = u16(seg);
    } else if (m === 0xDA) {
      if (!frame) fail('JPEG: scan before frame header');
      const ns = data[seg];
      if (ns !== 1) fail('JPEG: interleaved scans are not supported');
      const td = data[seg + 2] >> 4, ss = data[seg + 1 + 2 * ns], pt = data[seg + 3 + 2 * ns] & 15;
      if (ss < 1 || ss > 7) fail('JPEG: invalid lossless predictor ' + ss);
      if (!tables[td]) fail('JPEG: missing Huffman table');
      const r = decodeScan(data, end, frame, tables[td], ss, pt, ri);
      result = r.out; p = r.pos;
      continue;
    }
    p = end;
  }
  if (!result) fail('JPEG: no image data');
  return { width: frame.X, height: frame.Y, precision: frame.P, samples: result };
}

function decodeScan(data, pos, frame, lut, pred, pt, ri) {
  const X = frame.X, Y = frame.Y, P = frame.P, n = data.length;
  const out = new Uint16Array(X * Y);
  let buf = 0, cnt = 0, marker = false;
  const fill = () => {
    while (cnt <= 24) {
      let b = 0;
      if (!marker && pos < n) {
        b = data[pos];
        if (b === 0xFF) {
          const nx = data[pos + 1];
          if (nx === 0x00) pos += 2;
          else if (nx === 0xFF) { pos++; continue; }   // fill byte before a marker
          else { marker = true; b = 0; }
        } else pos++;
      }
      buf = (buf | (b << (24 - cnt))) >>> 0;
      cnt += 8;
    }
  };
  const init = 1 << (P - pt - 1);
  let restartRow = 0, mcu = 0;
  if (ri && ri % X) fail('JPEG: restart intervals that do not start at a row are not supported');
  for (let y = 0; y < Y; y++) {
    if (ri && mcu && mcu % ri === 0) {
      // restart marker: drop remaining bits, skip RSTn, reset prediction
      buf = 0; cnt = 0; marker = false;
      while (pos < n - 1 && !(data[pos] === 0xFF && data[pos + 1] >= 0xD0 && data[pos + 1] <= 0xD7)) pos++;
      pos += 2;
      restartRow = y;
    }
    const row = y * X;
    for (let x = 0; x < X; x++) {
      fill();
      const e = lut[buf >>> 16];
      if (!e) fail('JPEG: corrupt data (invalid Huffman code)');
      const l = e >>> 8, t = e & 255;
      buf = (buf << l) >>> 0; cnt -= l;
      let diff = 0;
      if (t === 16) diff = 32768;
      else if (t) {
        if (cnt < t) fill();
        const bits = buf >>> (32 - t);
        buf = (buf << t) >>> 0; cnt -= t;
        diff = bits < (1 << (t - 1)) ? bits - (1 << t) + 1 : bits;
      }
      const i = row + x;
      let pr;
      if (y === restartRow) pr = x === 0 ? init : out[i - 1];
      else if (x === 0) pr = out[i - X];
      else {
        const ra = out[i - 1], rb = out[i - X], rc = out[i - X - 1];
        switch (pred) {
          case 1: pr = ra; break;
          case 2: pr = rb; break;
          case 3: pr = rc; break;
          case 4: pr = ra + rb - rc; break;
          case 5: pr = ra + ((rb - rc) >> 1); break;
          case 6: pr = rb + ((ra - rc) >> 1); break;
          default: pr = (ra + rb) >> 1;
        }
      }
      out[i] = (pr + diff) & 0xFFFF;
      mcu++;
    }
  }
  if (pt) for (let i = 0; i < out.length; i++) out[i] = (out[i] << pt) & 0xFFFF;
  // continue after the entropy-coded data: the next marker
  if (!marker) while (pos < n - 1 && !(data[pos] === 0xFF && data[pos + 1] !== 0 && data[pos + 1] !== 0xFF)) pos++;
  return { out, pos };
}
