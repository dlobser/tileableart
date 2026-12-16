// Pure-JS PNG encoder (8-bit RGBA, non-interlaced). No dependencies: own CRC32, Adler32 and a
// small LZ77 + fixed-Huffman deflate. Runs in node, Web Workers and the browser.
//
// image = { width, height, data: Uint8Array|Uint8ClampedArray RGBA, row 0 = top }

// ---------------------------------------------------------------- checksums

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

export function adler32(bytes) {
  let a = 1, b = 0;
  const n = bytes.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(n, i + 3800); // keep sums < 2^31 before the modulo
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- deflate (fixed Huffman)

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length (3..258) -> code index 0..28
const LEN_CODE = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const top = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1;
  for (let l = LEN_BASE[c]; l <= top && l <= 258; l++) LEN_CODE[l] = c;
}
LEN_CODE[258] = 28;
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return lo;
}

function reverseBits(v, n) {
  let r = 0;
  for (let i = 0; i < n; i++) { r = (r << 1) | (v & 1); v >>= 1; }
  return r;
}
// fixed literal/length table, pre-reversed for LSB-first output
const LIT_CODE = new Uint16Array(288), LIT_LEN = new Uint8Array(288);
for (let v = 0; v < 288; v++) {
  let code, len;
  if (v < 144) { code = 0x30 + v; len = 8; }
  else if (v < 256) { code = 0x190 + (v - 144); len = 9; }
  else if (v < 280) { code = v - 256; len = 7; }
  else { code = 0xc0 + (v - 280); len = 8; }
  LIT_CODE[v] = reverseBits(code, len); LIT_LEN[v] = len;
}
const DIST_CODE_REV = new Uint8Array(30);
for (let d = 0; d < 30; d++) DIST_CODE_REV[d] = reverseBits(d, 5);

class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(Math.max(1024, cap)); this.pos = 0; this.bits = 0; this.n = 0; }
  ensure(k) {
    if (this.pos + k < this.buf.length) return;
    const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + k + 1024));
    nb.set(this.buf.subarray(0, this.pos)); this.buf = nb;
  }
  write(value, nbits) {
    this.bits |= value << this.n; this.n += nbits;
    while (this.n >= 8) { this.buf[this.pos++] = this.bits & 255; this.bits >>>= 8; this.n -= 8; }
  }
  flush() { if (this.n > 0) { this.buf[this.pos++] = this.bits & 255; this.bits = 0; this.n = 0; } }
}

/** Raw deflate (RFC 1951), one fixed-Huffman block with greedy+lazy LZ77 over a 32K window. */
export function deflateRaw(data, { level = 6 } = {}) {
  const n = data.length;
  const out = new BitWriter((n >> 1) + 64);
  out.write(1, 1); // BFINAL
  out.write(1, 2); // BTYPE = 01 fixed
  const HBITS = 15, HSIZE = 1 << HBITS, HMASK = HSIZE - 1, WIN = 32768, WMASK = WIN - 1;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(WIN);
  const maxChain = level >= 6 ? 48 : 12;
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761 >>> (32 - HBITS)) & HMASK;
  const insert = (i) => { if (i + 2 < n) { const h = hashAt(i); prev[i & WMASK] = head[h]; head[h] = i; } };
  const findMatch = (i) => {
    let bestLen = 0, bestDist = 0;
    if (i + 2 >= n) return [0, 0];
    let cand = head[hashAt(i)];
    const maxLen = Math.min(258, n - i);
    let chain = maxChain;
    while (cand >= 0 && i - cand <= WIN - 1 && chain-- > 0) {
      if (data[cand + bestLen] === data[i + bestLen] && data[cand] === data[i]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > bestLen) { bestLen = l; bestDist = i - cand; if (l >= maxLen) break; }
      }
      const p = prev[cand & WMASK];
      if (p >= cand) break;
      cand = p;
    }
    return bestLen >= 3 ? [bestLen, bestDist] : [0, 0];
  };
  const emitLit = (b) => out.write(LIT_CODE[b], LIT_LEN[b]);
  const emitMatch = (len, dist) => {
    const lc = LEN_CODE[len];
    out.write(LIT_CODE[257 + lc], LIT_LEN[257 + lc]);
    if (LEN_EXTRA[lc]) out.write(len - LEN_BASE[lc], LEN_EXTRA[lc]);
    const dc = distCode(dist);
    out.write(DIST_CODE_REV[dc], 5);
    if (DIST_EXTRA[dc]) out.write(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
  };

  let i = 0;
  while (i < n) {
    out.ensure(16);
    let [len, dist] = findMatch(i);
    if (len >= 3 && len < 32 && i + 1 < n) {
      // lazy evaluation: is the match starting at i+1 better?
      insert(i);
      const [l2, d2] = findMatch(i + 1);
      if (l2 > len + 1) {
        emitLit(data[i]); i++;
        len = l2; dist = d2;
        emitMatch(len, dist);
        const end = i + len;
        for (let k = i; k < end; k++) insert(k);
        i = end;
        continue;
      }
      emitMatch(len, dist);
      const end = i + len;
      for (let k = i + 1; k < end; k++) insert(k);
      i = end;
      continue;
    }
    if (len >= 3) {
      emitMatch(len, dist);
      const end = i + len;
      for (let k = i; k < end; k++) insert(k);
      i = end;
    } else {
      emitLit(data[i]); insert(i); i++;
    }
  }
  out.ensure(4);
  out.write(LIT_CODE[256], LIT_LEN[256]);
  out.flush();
  return out.buf.subarray(0, out.pos);
}

/** zlib stream (RFC 1950) around deflateRaw. */
export function zlibCompress(data, opts) {
  const raw = deflateRaw(data, opts);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x01; // CMF/FLG: 32K window, fastest-compression hint; (0x7801 % 31 == 0)
  out.set(raw, 2);
  const a = adler32(data);
  out[raw.length + 2] = a >>> 24; out[raw.length + 3] = (a >>> 16) & 255;
  out[raw.length + 4] = (a >>> 8) & 255; out[raw.length + 5] = a & 255;
  return out;
}

// ---------------------------------------------------------------- PNG

function filterScanlines(data, width, height) {
  const stride = width * 4;
  const out = new Uint8Array((stride + 1) * height);
  const zero = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = y * stride, up = y > 0 ? row - stride : -1;
    const prevRow = up >= 0 ? data.subarray(up, up + stride) : zero;
    const cur = data.subarray(row, row + stride);
    // pick the filter with the smallest sum of |signed residual| (standard heuristic)
    let best = 0, bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      let sum = 0;
      for (let x = 0; x < stride && sum < bestSum; x++) {
        const a = x >= 4 ? cur[x - 4] : 0, b = prevRow[x], c = x >= 4 ? prevRow[x - 4] : 0;
        let r;
        switch (f) {
          case 0: r = cur[x]; break;
          case 1: r = cur[x] - a; break;
          case 2: r = cur[x] - b; break;
          case 3: r = cur[x] - ((a + b) >> 1); break;
          default: r = cur[x] - paeth(a, b, c);
        }
        r &= 255;
        sum += r < 128 ? r : 256 - r;
      }
      if (sum < bestSum) { bestSum = sum; best = f; }
    }
    const o = y * (stride + 1);
    out[o] = best;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? cur[x - 4] : 0, b = prevRow[x], c = x >= 4 ? prevRow[x - 4] : 0;
      let r;
      switch (best) {
        case 0: r = cur[x]; break;
        case 1: r = cur[x] - a; break;
        case 2: r = cur[x] - b; break;
        case 3: r = cur[x] - ((a + b) >> 1); break;
        default: r = cur[x] - paeth(a, b, c);
      }
      out[o + 1 + x] = r & 255;
    }
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function chunk(type, payload) {
  const out = new Uint8Array(12 + payload.length);
  const len = payload.length;
  out[0] = len >>> 24; out[1] = (len >>> 16) & 255; out[2] = (len >>> 8) & 255; out[3] = len & 255;
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  const c = crc32(out, 4, 8 + len);
  out[8 + len] = c >>> 24; out[9 + len] = (c >>> 16) & 255; out[10 + len] = (c >>> 8) & 255; out[11 + len] = c & 255;
  return out;
}

/** -> Uint8Array PNG bytes (8-bit RGBA). */
export function encodePNG(image, { level = 6 } = {}) {
  const width = Math.max(1, image.width | 0), height = Math.max(1, image.height | 0);
  let data = image.data;
  if (!data || data.length < width * height * 4) {
    const d = new Uint8Array(width * height * 4);
    if (data) d.set(data.subarray(0, Math.min(data.length, d.length)));
    data = d;
  }
  const ihdr = new Uint8Array(13);
  ihdr[0] = width >>> 24; ihdr[1] = (width >>> 16) & 255; ihdr[2] = (width >>> 8) & 255; ihdr[3] = width & 255;
  ihdr[4] = height >>> 24; ihdr[5] = (height >>> 16) & 255; ihdr[6] = (height >>> 8) & 255; ihdr[7] = height & 255;
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlibCompress(filterScanlines(data, width, height), { level });
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
