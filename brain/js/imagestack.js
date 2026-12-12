// Image stacks (one slice per image): sniffing and decoding to greyscale, for scanworker.js.
// PNG / JPEG / WebP / BMP / GIF go through the browser decoder (createImageBitmap + OffscreenCanvas),
// except 16-bit PNG, which is decoded here so no precision is lost. TIFF is decoded here:
// greyscale or RGB, 8 / 16 / 32-bit (integer or float), uncompressed, LZW, PackBits or Deflate,
// strips (not tiles), several pages = several slices.

export function imageKind(buf) {
  const u = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
  if (u.length < 4) return null;
  if (u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47) return 'png';
  if (u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return 'jpeg';
  if (u[0] === 0x42 && u[1] === 0x4d) return 'bmp';
  if (u[0] === 0x47 && u[1] === 0x49 && u[2] === 0x46) return 'gif';
  if (u.length >= 12 && u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 && u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50) return 'webp';
  if ((u[0] === 0x49 && u[1] === 0x49 && u[2] === 42 && u[3] === 0) || (u[0] === 0x4d && u[1] === 0x4d && u[2] === 0 && u[3] === 42)) return 'tiff';
  return null;
}

const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;   // ITU-R BT.601 luma

async function inflate(u8, format) {
  const s = new Blob([u8]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// -> [{ w, h, data: Float32Array (row-major), bits }]  (several entries for a multi-page TIFF)
export async function decodeImage(buf) {
  const kind = imageKind(buf);
  if (!kind) throw new Error('not an image');
  if (kind === 'tiff') return decodeTiff(buf);
  if (kind === 'png') { const p = await decodePng16(buf); if (p) return [p]; }
  return [await decodeBrowser(buf)];
}

async function decodeBrowser(buf) {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') throw new Error('This browser cannot decode images in a worker.');
  const bmp = await createImageBitmap(new Blob([buf]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const w = bmp.width, h = bmp.height;
  const cv = new OffscreenCanvas(w, h), cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0);
  bmp.close();
  const px = cx.getImageData(0, 0, w, h).data, data = new Float32Array(w * h);
  for (let i = 0, o = 0; i < data.length; i++, o += 4) data[i] = px[o] === px[o + 1] && px[o] === px[o + 2] ? px[o] : lum(px[o], px[o + 1], px[o + 2]);
  return { w, h, data, bits: 8 };
}

// ------------------------------------------------------------------ PNG, 16-bit only (null = let the browser do it)
async function decodePng16(buf) {
  const u = new Uint8Array(buf), dv = new DataView(buf);
  let p = 8, w = 0, h = 0, depth = 0, ct = 0, il = 0;
  const idat = [];
  while (p + 8 <= u.length) {
    const len = dv.getUint32(p), type = String.fromCharCode(u[p + 4], u[p + 5], u[p + 6], u[p + 7]);
    const d = u.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); depth = u[p + 16]; ct = u[p + 17]; il = u[p + 20]; if (depth !== 16) return null; }
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 16) return null;
  if (il) throw new Error('interlaced 16-bit PNG is not supported; save it without interlacing');
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  if (!ch) throw new Error('unsupported PNG colour type');
  let total = 0; for (const d of idat) total += d.length;
  const z = new Uint8Array(total); let o = 0; for (const d of idat) { z.set(d, o); o += d.length; }
  const raw = await inflate(z, 'deflate');
  const bpp = ch * 2, stride = w * bpp;
  if (raw.length < h * (stride + 1)) throw new Error('truncated PNG');
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride), data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = src[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (f !== 0) throw new Error('bad PNG filter');
      cur[x] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const q = x * bpp, s16 = (k) => (cur[q + 2 * k] << 8) | cur[q + 2 * k + 1];
      data[y * w + x] = ch >= 3 ? lum(s16(0), s16(1), s16(2)) : s16(0);
    }
    prev.set(cur);
  }
  return { w, h, data, bits: 16 };
}

// ------------------------------------------------------------------ TIFF
function decodeLZW(src, expected) {
  const out = new Uint8Array(expected);
  let op = 0, bitPos = 0;
  const nbits = src.length * 8;
  const prefix = new Int32Array(4096), suffix = new Uint8Array(4096), first = new Uint8Array(4096), lenOf = new Int32Array(4096);
  for (let i = 0; i < 256; i++) { prefix[i] = -1; suffix[i] = i; first[i] = i; lenOf[i] = 1; }
  let next = 258, width = 9, old = -1;
  const stack = new Uint8Array(4096);
  const read = () => {
    if (bitPos + width > nbits) return 257;
    let v = 0;
    for (let i = 0; i < width; i++) { const b = bitPos + i; v = (v << 1) | ((src[b >> 3] >> (7 - (b & 7))) & 1); }
    bitPos += width;
    return v;
  };
  const emit = (code) => {
    let n = lenOf[code], c = code;
    for (let i = n - 1; i >= 0; i--) { stack[i] = suffix[c]; c = prefix[c]; }
    for (let i = 0; i < n && op < expected; i++) out[op++] = stack[i];
  };
  for (;;) {
    const code = read();
    if (code === 257) break;
    if (code === 256) { next = 258; width = 9; old = -1; continue; }
    if (old === -1) { if (code > 255) throw new Error('bad LZW data'); emit(code); old = code; continue; }
    const add = (fc) => { if (next < 4096) { prefix[next] = old; suffix[next] = fc; first[next] = first[old]; lenOf[next] = lenOf[old] + 1; next++; } };
    if (code < next) { emit(code); add(first[code]); }
    else if (code === next) { add(first[old]); emit(code); }
    else throw new Error('bad LZW data');
    old = code;
    if (next + 1 >= (1 << width) && width < 12) width++;   // TIFF "early change"
    if (op >= expected) break;
  }
  return out;
}

function decodePackBits(src, expected) {
  const out = new Uint8Array(expected);
  let i = 0, o = 0;
  while (i < src.length && o < expected) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) { for (let k = 0; k <= n && o < expected; k++) out[o++] = src[i++]; }
    else if (n !== -128) { const v = src[i++]; for (let k = 0; k < 1 - n && o < expected; k++) out[o++] = v; }
  }
  return out;
}

async function decodeTiff(buf) {
  const u = new Uint8Array(buf), dv = new DataView(buf), le = u[0] === 0x49;
  const u16 = (p) => dv.getUint16(p, le), u32 = (p) => dv.getUint32(p, le);
  const SZ = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8 };
  const pages = [];
  let ifd = u32(4), guard = 0;
  while (ifd && ifd + 2 <= u.length && guard++ < 10000) {
    const n = u16(ifd), tags = {};
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12, tag = u16(e), type = u16(e + 2), cnt = u32(e + 4), sz = (SZ[type] || 1) * cnt;
      const at = sz <= 4 ? e + 8 : u32(e + 8);
      const vals = [];
      for (let k = 0; k < Math.min(cnt, 1 << 20); k++) {
        if (type === 3) vals.push(u16(at + 2 * k)); else if (type === 4) vals.push(u32(at + 4 * k)); else if (type === 1 || type === 7) vals.push(u[at + k]); else break;
      }
      tags[tag] = vals;
    }
    ifd = u32(ifd + 2 + n * 12);
    const g = (t, d) => (tags[t] && tags[t].length ? tags[t][0] : d);
    if (g(254, 0) & 1) continue;   // reduced-resolution preview page
    const w = g(256), h = g(257), spp = g(277, 1), bits = g(258, 1), comp = g(259, 1), photo = g(262, 1);
    const fmt = g(339, 1), pred = g(317, 1), planar = g(284, 1);
    if (!w || !h) throw new Error('TIFF page without size');
    if (tags[322]) throw new Error('tiled TIFF is not supported; save it with strips');
    if (photo === 3) throw new Error('palette (indexed-colour) TIFF is not supported');
    if (![0, 1, 2].includes(photo)) throw new Error('unsupported TIFF colour model');
    if (planar !== 1 && spp > 1) throw new Error('planar-configuration TIFF is not supported');
    if (![8, 16, 32].includes(bits) || (bits === 32 && fmt !== 3 && fmt !== 1 && fmt !== 2)) throw new Error(`${bits}-bit TIFF is not supported`);
    if (![1, 5, 8, 32946, 32773].includes(comp)) throw new Error('this TIFF compression is not supported (use uncompressed, LZW, Deflate or PackBits)');
    const offs = tags[273], cnts = tags[279], rps = g(278, h);
    if (!offs || !cnts) throw new Error('TIFF page without strips');
    const bpp = (bits / 8) * spp, rowBytes = w * bpp;
    const raw = new Uint8Array(rowBytes * h);
    for (let s = 0; s < offs.length; s++) {
      const rows = Math.min(rps, h - s * rps);
      if (rows <= 0) break;
      const want = rows * rowBytes, src = u.subarray(offs[s], offs[s] + cnts[s]);
      let strip;
      if (comp === 1) strip = src;
      else if (comp === 5) strip = decodeLZW(src, want);
      else if (comp === 32773) strip = decodePackBits(src, want);
      else strip = await inflate(src, 'deflate');
      if (pred === 2) {
        for (let r = 0; r < rows; r++) {
          const b = r * rowBytes;
          if (bits === 8) for (let x = spp; x < rowBytes; x++) strip[b + x] = (strip[b + x] + strip[b + x - spp]) & 255;
          else if (bits === 16) {
            const sv = new DataView(strip.buffer, strip.byteOffset, strip.byteLength);
            for (let x = spp; x < w * spp; x++) sv.setUint16(b + 2 * x, (sv.getUint16(b + 2 * x, le) + sv.getUint16(b + 2 * (x - spp), le)) & 0xffff, le);
          } else throw new Error('TIFF predictor on 32-bit samples is not supported');
        }
      } else if (pred !== 1) throw new Error('TIFF floating-point predictor is not supported');
      raw.set(strip.subarray(0, Math.min(want, strip.length)), s * rps * rowBytes);
    }
    const rv = new DataView(raw.buffer), data = new Float32Array(w * h);
    const sample = (i, c) => {
      const q = i * spp + c;
      if (bits === 8) return fmt === 2 ? (raw[q] << 24) >> 24 : raw[q];
      if (bits === 16) return fmt === 2 ? rv.getInt16(2 * q, le) : rv.getUint16(2 * q, le);
      return fmt === 3 ? rv.getFloat32(4 * q, le) : fmt === 2 ? rv.getInt32(4 * q, le) : rv.getUint32(4 * q, le);
    };
    const maxv = fmt === 3 ? 0 : bits === 32 ? 4294967295 : (1 << bits) - 1;
    for (let i = 0; i < w * h; i++) {
      let v = photo === 2 && spp >= 3 ? lum(sample(i, 0), sample(i, 1), sample(i, 2)) : sample(i, 0);
      if (photo === 0) v = (fmt === 3 ? -v : maxv - v);   // WhiteIsZero
      data[i] = Number.isFinite(v) ? v : 0;
    }
    pages.push({ w, h, data, bits });
  }
  if (!pages.length) throw new Error('TIFF without images');
  return pages;
}
