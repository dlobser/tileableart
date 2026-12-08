/* Tileable Art: streaming PNG encoder.
 *
 * Rows are filtered and pushed through the browser's native deflate (CompressionStream), so an 8K texture
 * never has to exist as one giant canvas. Supports 8-bit RGB / grey and 16-bit grey.
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, crc = 0xFFFFFFFF) {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return crc;
}

function chunk(type, data) {
  const head = new Uint8Array(8);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) head[4 + i] = type.charCodeAt(i);
  let c = crc32(head.subarray(4));
  c = crc32(data, c);
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, (c ^ 0xFFFFFFFF) >>> 0);
  return [head, data, tail];
}

export const supportsStreamingPng = () => typeof CompressionStream !== 'undefined';

export class PNGStream {
  /**
   * @param {number} width
   * @param {number} height
   * @param {{channels?: 1|3, depth?: 8|16}} opts  channels 3 = RGB, 1 = greyscale; 16-bit only for greyscale
   */
  constructor(width, height, { channels = 3, depth = 8 } = {}) {
    this.width = width;
    this.height = height;
    this.channels = channels;
    this.depth = depth;
    this.bpp = channels * (depth / 8);          // bytes per pixel
    this.stride = width * this.bpp;
    this.prev = new Uint8Array(this.stride);    // previous unfiltered row
    this.cur = new Uint8Array(this.stride);
    this.fSub = new Uint8Array(this.stride);
    this.fUp = new Uint8Array(this.stride);
    this.rows = 0;
    this.batch = [];
    this.batchBytes = 0;
    const cs = new CompressionStream('deflate');
    this.writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    this.compressed = (async () => {
      const parts = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      return parts;
    })();
  }

  /** Add one row of RGBA8 pixels (alpha ignored; for greyscale the red channel is used). */
  async writeRowRGBA(rgba) {
    const cur = this.cur, w = this.width;
    if (this.channels === 3) {
      for (let x = 0, s = 0, d = 0; x < w; x++, s += 4, d += 3) { cur[d] = rgba[s]; cur[d + 1] = rgba[s + 1]; cur[d + 2] = rgba[s + 2]; }
    } else {
      for (let x = 0, s = 0; x < w; x++, s += 4) cur[x] = rgba[s];
    }
    return this._emit();
  }

  /** Add one row of 16-bit grey from floats in 0..1 (`stride` = floats per pixel in `values`). */
  async writeRowGray16(values, stride = 1) {
    const cur = this.cur, w = this.width;
    for (let x = 0, s = 0, d = 0; x < w; x++, s += stride, d += 2) {
      const v = Math.max(0, Math.min(65535, Math.round(values[s] * 65535)));
      cur[d] = v >> 8;
      cur[d + 1] = v & 255;
    }
    return this._emit();
  }

  async _emit() {
    const { cur, prev, fSub, fUp, stride, bpp } = this;
    // Pick the cheaper of the Sub and Up filters (minimum sum of absolute differences).
    let sSub = 0, sUp = 0;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const s = (cur[i] - a) & 255, u = (cur[i] - prev[i]) & 255;
      fSub[i] = s;
      fUp[i] = u;
      sSub += s < 128 ? s : 256 - s;
      sUp += u < 128 ? u : 256 - u;
    }
    const line = new Uint8Array(stride + 1);
    if (sUp < sSub) { line[0] = 2; line.set(fUp, 1); } else { line[0] = 1; line.set(fSub, 1); }
    this.prev.set(cur);
    this.rows++;
    this.batch.push(line);
    this.batchBytes += line.length;
    if (this.batchBytes >= (1 << 20)) await this._flush();
  }

  async _flush() {
    if (!this.batch.length) return;
    const buf = new Uint8Array(this.batchBytes);
    let o = 0;
    for (const l of this.batch) { buf.set(l, o); o += l.length; }
    this.batch = [];
    this.batchBytes = 0;
    await this.writer.write(buf);
  }

  /** Finish and return the PNG as a Blob. */
  async finish() {
    if (this.rows !== this.height) throw new Error(`PNG got ${this.rows} rows, expected ${this.height}`);
    await this._flush();
    await this.writer.close();
    const parts = await this.compressed;
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, this.width);
    dv.setUint32(4, this.height);
    ihdr[8] = this.depth;
    ihdr[9] = this.channels === 3 ? 2 : 0;   // colour type: 2 = RGB, 0 = greyscale
    const out = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), ...chunk('IHDR', ihdr)];
    for (const p of parts) out.push(...chunk('IDAT', p));
    out.push(...chunk('IEND', new Uint8Array(0)));
    return new Blob(out, { type: 'image/png' });
  }
}
