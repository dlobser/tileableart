/* Tileable Art: renders the library thumbnails in the browser (driven by thumbs.mjs).
 *
 * Query parameters
 *   size     picture size in pixels (default 256)
 *   quality  WebP quality 0..1 (default 0.75)
 *   only     comma-separated generator ids (default: every procedural generator)
 *
 * window.__thumbs = { list, total, done, failed, finished, error, take(maxItems, maxBytes) }
 *   list      [{ hash, gen, name }] every entry to be rendered, known before rendering starts
 *   take()    removes and returns finished results: { hash, gen, name, color, base64 } or { hash, gen, name, error }
 */
import { Engine } from '../js/engine/engine.js';
import { loadGenerators, allPresets } from '../js/generators/index.js';
import { thumbHash } from '../js/ui/static-thumbs.js';

const q = new URLSearchParams(location.search);
const size = +(q.get('size') || 256);
const quality = +(q.get('quality') || 0.75);
const only = q.get('only') ? new Set(q.get('only').split(',').map(s => s.trim()).filter(Boolean)) : null;
const status = document.getElementById('status');

const state = window.__thumbs = {
  list: null, total: 0, done: 0, failed: 0, finished: false, error: null, ready: [],
  take(maxItems = 20, maxBytes = 1500000) {
    const out = [];
    let bytes = 0;
    while (this.ready.length && out.length < maxItems) {
      const n = (this.ready[0].base64 || '').length;
      if (out.length && bytes + n > maxBytes) break;
      bytes += n;
      out.push(this.ready.shift());
    }
    return out;
  },
};

/** The same entries the library shows (see Library._collect): presets, plus one default per preset-less generator. */
function collect(engine) {
  const out = allPresets(engine);
  for (const def of engine.defs.values()) {
    if (def.presets.length) continue;
    out.push({ key: def.id + ':default', def, preset: { name: def.name, params: {} }, name: def.name });
  }
  return out.filter(e => e.def.kind !== 'image' && (!only || only.has(e.def.id)));
}

const blobToBase64 = blob => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});

function averageColor(img) {
  const d = img.data;
  let r = 0, g = 0, b = 0;
  const n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
  const hex = v => Math.round(v / n).toString(16).padStart(2, '0');
  return hex(r) + hex(g) + hex(b);
}

async function main() {
  const engine = new Engine(document.getElementById('gl'), { previewSize: 256 });
  const report = await loadGenerators(engine);
  if (report.failed.length) console.warn('modules failed: ' + report.failed.map(f => f.module + ': ' + f.error).join('; '));
  if (only) for (const id of only) if (!engine.defs.has(id)) throw new Error(`Unknown generator "${id}"`);

  // one render per distinct picture: two presets with identical settings share a hash and a file
  const seen = new Set();
  const entries = [];
  for (const e of collect(engine)) {
    const hash = thumbHash(e);
    if (seen.has(hash)) continue;
    seen.add(hash);
    entries.push({ e, hash });
  }
  state.list = entries.map(({ e, hash }) => ({ hash, gen: e.def.id, name: e.name }));
  state.total = entries.length;

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const cx = canvas.getContext('2d');

  for (let i = 0; i < entries.length; i++) {
    const { e, hash } = entries[i];
    const base = { hash, gen: e.def.id, name: e.name };
    // let the next few compile their shaders side by side while this one draws
    for (let k = 1; k <= 4 && i + k < entries.length; k++) {
      const n = entries[i + k];
      if (n.warmed) continue;
      n.warmed = true;
      try { engine.warmThumb(n.e.def.id, n.e.preset.params || {}); } catch {}
    }
    try {
      const img = await engine.renderThumb(e.def.id, e.preset.params || {}, e.preset.post || {}, size);
      if (!img) throw new Error('renderThumb returned nothing');
      cx.putImageData(img, 0, 0);
      const blob = await new Promise(res => canvas.toBlob(res, 'image/webp', quality));
      if (!blob || blob.type !== 'image/webp') throw new Error('WebP encoding is not available in this browser');
      state.ready.push({ ...base, color: averageColor(img), base64: await blobToBase64(blob) });
    } catch (err) {
      state.failed++;
      state.ready.push({ ...base, error: String((err && err.message) || err) });
    }
    state.done++;
    status.textContent = `${state.done} / ${state.total}  (${state.failed} failed)  ${e.def.id}: ${e.name}`;
  }
  state.finished = true;
  status.textContent += '\nfinished';
}

main().catch((e) => {
  state.error = String((e && (e.stack || e.message)) || e);
  state.finished = true;
  status.textContent = 'error: ' + state.error;
});
