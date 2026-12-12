// "Load your own scan": gather files (drop, folder picker, file input), recognise a baked dataset
// folder / zip or a DICOM series, and run the DICOM bake in a worker (scanworker.js).
//
// Everything happens in this browser tab: files are read with the File API and processed in memory;
// nothing is sent over the network. File and folder names are only used to recognise a baked
// dataset (volume.json, *.bin, *.zip) and are never shown.
import { REGIONS } from './segment.js';
import { imageKind } from './imagestack.js';

const MAX_TOTAL = 3 * 1024 ** 3;

// ------------------------------------------------------------------ gathering files -> [{name, file}]
async function readAllEntries(reader) {
  const out = [];
  for (;;) {
    const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) return out;
    out.push(...batch);
  }
}
async function walkEntry(entry, path, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ name: path + entry.name, file });
  } else if (entry.isDirectory) {
    for (const e of await readAllEntries(entry.createReader())) await walkEntry(e, path + entry.name + '/', out);
  }
}
// must be called synchronously inside the drop handler (the item list dies afterwards)
export function entriesFromDrop(dt) {
  const entries = [];
  if (dt.items && dt.items.length && typeof dt.items[0].webkitGetAsEntry === 'function') {
    for (const it of dt.items) { if (it.kind !== 'file') continue; const e = it.webkitGetAsEntry(); if (e) entries.push(e); }
  }
  const files = entries.length ? null : [...(dt.files || [])];
  return async () => {
    const out = [];
    if (files) for (const f of files) out.push({ name: f.name, file: f });
    for (const e of entries) await walkEntry(e, '', out);
    return out;
  };
}
export async function filesFromDirectoryHandle(dir, path = '', out = []) {
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file') out.push({ name: path + name, file: await h.getFile() });
    else if (h.kind === 'directory') await filesFromDirectoryHandle(h, path + name + '/', out);
  }
  return out;
}
export function filesFromInput(input) {
  return [...input.files].map((f) => ({ name: f.webkitRelativePath || f.name, file: f }));
}

const base = (n) => n.split('/').pop();
const skipName = (n) => { const b = base(n); return b.startsWith('.') || /^(thumbs\.db|desktop\.ini)$/i.test(b); };

export async function readFiles(list, onProgress) {
  const keep = list.filter((x) => !skipName(x.name));
  const total = keep.reduce((s, x) => s + x.file.size, 0);
  if (total > MAX_TOTAL) throw new Error(`That is ${(total / 1024 ** 3).toFixed(1)} GB of files; choose just the folder of one series.`);
  const out = [];
  let done = 0;
  for (const x of keep) {
    out.push({ name: x.name, buffer: await x.file.arrayBuffer() });
    done += x.file.size;
    onProgress && onProgress(done / Math.max(1, total));
  }
  return out;
}

// ------------------------------------------------------------------ zip (store + deflate)
async function inflateRaw(u8) {
  if (typeof DecompressionStream !== 'function') throw new Error('This browser cannot unpack compressed zip files; unzip it first.');
  const s = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return await new Response(s).arrayBuffer();
}
export async function unzip(buffer) {
  const u8 = new Uint8Array(buffer), dv = new DataView(buffer);
  let e = u8.length - 22;
  const stop = Math.max(0, u8.length - 22 - 65535);
  while (e >= stop && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < stop) throw new Error('Not a readable zip file.');
  const n = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  if (n === 0xFFFF || p === 0xFFFFFFFF) throw new Error('This zip uses ZIP64; unzip it first and load the folder.');
  const out = [];
  for (let i = 0; i < n; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip file.');
    const flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    if (name.endsWith('/')) continue;
    if (flags & 1) throw new Error('Encrypted zip files are not supported.');
    if (dv.getUint32(off, true) !== 0x04034b50) throw new Error('Damaged zip file.');
    const ds = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
    const data = u8.subarray(ds, ds + csize);
    if (method === 0) out.push({ name, buffer: data.slice().buffer });
    else if (method === 8) out.push({ name, buffer: await inflateRaw(data) });
    else throw new Error('This zip uses an unsupported compression method; unzip it first.');
  }
  return out;
}
const isZip = (x) => /\.zip$/i.test(x.name) || (x.buffer.byteLength > 4 && new DataView(x.buffer).getUint32(0, true) === 0x04034b50);

// ------------------------------------------------------------------ baked dataset folder
const HEX = /^#[0-9a-f]{6}$/i;
export function bakedFromFiles(list) {
  const metas = list.filter((x) => base(x.name).toLowerCase() === 'volume.json');
  if (!metas.length) return null;
  metas.sort((a, b) => a.name.split('/').length - b.name.split('/').length);
  const mf = metas[0], dir = mf.name.slice(0, mf.name.length - base(mf.name).length);
  let meta;
  try { meta = JSON.parse(new TextDecoder().decode(mf.buffer)); } catch (_) { throw new Error('volume.json is not valid JSON.'); }
  const find = (fn) => {
    if (typeof fn !== 'string' || !/^[\w.-]+$/.test(fn)) throw new Error('volume.json names an invalid file.');
    const f = list.find((x) => x.name === dir + fn) || list.find((x) => base(x.name) === fn);
    if (!f) throw new Error(`The baked folder is missing ${fn}.`);
    return new Uint8Array(f.buffer);
  };
  const dims = meta.dims, dd = meta.dirs && meta.dirs.dims;
  const okDims = (d) => Array.isArray(d) && d.length === 3 && d.every((x) => Number.isInteger(x) && x > 0 && x <= 2048);
  if (!okDims(dims) || !okDims(dd)) throw new Error('volume.json has invalid dimensions.');
  const sp = +meta.spacing_mm;
  const clean = {
    name: 'your-scan', dims: dims.slice(), spacing_mm: sp > 0 && sp < 100 ? sp : 1, orientation: 'LPS',
    intensity: 'intensity.bin', labels: 'labels.bin',
    dirs: { dims: dd.slice(), normal: 'normal.bin', tangent: 'tangent.bin' },
    regions: (Array.isArray(meta.regions) ? meta.regions : []).filter((r) => r && Number.isInteger(r.id) && r.id > 0 && r.id < 256).map((r) => ({
      id: r.id, name: String(r.name || 'Region ' + r.id).slice(0, 40), color: HEX.test(r.color) ? r.color : '#cccccc', voxels: Number.isFinite(r.voxels) ? r.voxels : 0,
    })),
  };
  if (!clean.regions.length) clean.regions = REGIONS.map(([id, name, color]) => ({ id, name, color, voxels: 0 }));
  return {
    meta: clean,
    intensity: find(meta.intensity), labels: find(meta.labels),
    normal: find(meta.dirs.normal), tangent: find(meta.dirs.tangent),
  };
}

// ------------------------------------------------------------------ DICOM worker
export class ScanProcessor {
  constructor() { this.worker = null; this.job = null; this.hasFiles = false; }
  _ensure() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./scanworker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._msg(e.data);
    this.worker.onerror = (e) => { const j = this.job; this.job = null; if (j) j.rej(new Error('The processing worker failed: ' + (e.message || 'unknown error'))); };
  }
  _msg(m) {
    const j = this.job;
    if (!j) return;
    if (m.type === 'progress') j.onProgress(m.stage, m.frac);
    else if (m.type === 'series') { this.series = m; j.onSeries && j.onSeries(m); }
    else if (m.type === 'stack') { this.job = null; this.stack = m; j.res(m); }
    else if (m.type === 'done') { this.job = null; j.res(m.result); }
    else if (m.type === 'error') { this.job = null; j.rej(new Error(m.message)); }
  }
  // buffers: ArrayBuffer[] (transferred to the worker)
  _post(msg, transfer, onProgress, onSeries) {
    this._ensure();
    if (this.job) throw new Error('Already processing a scan.');
    return new Promise((res, rej) => {
      this.job = { res, rej, onProgress, onSeries };
      this.worker.postMessage({ ...msg, debugIso: !!this.debugIso }, transfer || []);
    });
  }
  // DICOM: buffers = ArrayBuffer[] (transferred), or null to re-bake another series of the held files
  run(buffers, opts, onProgress, onSeries) {
    const o = { maxDim: opts.maxDim, group: opts.group, labelMode: opts.labelMode };
    if (buffers) { this.hasFiles = 'dicom'; this.stack = null; return this._post({ type: 'scan', buffers, ...o }, buffers, onProgress, onSeries); }
    return this._post({ type: 'process', ...o }, null, onProgress, onSeries);
  }
  // image stack: decode (-> {n, w, h, bits, warnings}), then bake with the user's geometry
  decodeImages(buffers, onProgress) {
    this.hasFiles = 'images'; this.series = null;
    return this._post({ type: 'images', buffers }, buffers, onProgress);
  }
  runImages(params, opts, onProgress) {
    return this._post({ type: 'processImages', params, maxDim: opts.maxDim, labelMode: opts.labelMode }, null, onProgress);
  }
  cancel() {
    if (this.worker) this.worker.terminate();
    this.worker = null; this.hasFiles = false; this.series = null; this.stack = null;
    const j = this.job; this.job = null;
    if (j) j.rej(Object.assign(new Error('Cancelled.'), { cancelled: true }));
  }
}

// list: [{name, buffer}] -> { kind:'baked', mem } | { kind:'dicom', buffers }
export async function classify(list) {
  let files = list;
  const zips = files.filter(isZip);
  if (zips.length) {
    const rest = files.filter((x) => !isZip(x));
    for (const z of zips) rest.push(...(await unzip(z.buffer)).map((x) => ({ name: x.name, buffer: x.buffer })));
    files = rest.filter((x) => !skipName(x.name));
  }
  const baked = bakedFromFiles(files);
  if (baked) return { kind: 'baked', mem: baked, nFiles: files.length };
  // image stack: ordinary images (PNG, JPEG, WebP, BMP, GIF, TIFF) and no DICOM files
  const isDicm = (x) => x.buffer.byteLength > 132 && new DataView(x.buffer).getUint32(128) === 0x4449434d;
  const imgs = files.filter((x) => imageKind(x.buffer));
  if (imgs.length && !files.some(isDicm) && (imgs.length >= 20 || imgs.some((x) => imageKind(x.buffer) === 'tiff') || imgs.length * 2 >= files.length)) {
    const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    imgs.sort((a, b) => coll.compare(a.name, b.name));
    return { kind: 'images', buffers: imgs.map((x) => x.buffer), nFiles: imgs.length };
  }
  const dicom = files.filter((x) => !imageKind(x.buffer) && !/\.(json|txt|md|html?|js|css|png|jpe?g|gif|webp|bmp|tiff?|pdf|xml|exe|bat|zip)$/i.test(x.name) && base(x.name).toUpperCase() !== 'DICOMDIR');
  if (!dicom.length) throw new Error('No scan files found. Choose a folder of DICOM images, a stack of images, a .zip of one, or a baked dataset folder (volume.json + .bin files).');
  return { kind: 'dicom', buffers: dicom.map((x) => x.buffer), nFiles: dicom.length };
}
