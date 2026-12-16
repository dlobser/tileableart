// Thin wrappers around the server's JSON API (server.js).
//
// On the hosted copy (tools/build-site.mjs sets window.MESHCRUSHER_STATIC) there is no server:
// things and your own paint presets are kept in this browser's storage, the built-in presets
// come from paint-presets/index.json, and an export is downloaded instead of written to disk.

async function req(method, url, body, type) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.body = body;
    if (type) opts.headers['Content-Type'] = type;
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    throw new Error(`server unreachable (${method} ${url}): ${e.message}. Is "npm start" running?`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    // An older server process (started before a feature was added) answers 'unknown api'.
    if (res.status === 404 && data && data.error === 'unknown api') {
      const err = new Error('The MeshCrusher server that is running is an older version and does not have this feature. Stop it (Ctrl+C in its terminal) and run "npm start" again, then reload this page.');
      err.staleServer = true;
      throw err;
    }
    throw new Error((data && data.error) || `${method} ${url} -> HTTP ${res.status}`);
  }
  return data;
}

const enc = encodeURIComponent;

export const isStatic = () => globalThis.MESHCRUSHER_STATIC === true;

// ---- hosted copy: browser storage -----------------------------------------------------------

const THING_PREFIX = 'meshcrusher.thing.';
const PRESET_PREFIX = 'meshcrusher.paintPreset.';
const cleanName = (name) => String(name ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 100);

function lsList(prefix) {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(prefix)) continue;
    const raw = localStorage.getItem(k) || '';
    let mtime = new Date(0).toISOString();
    try { mtime = JSON.parse(raw).savedAt || mtime; } catch { /* listed anyway */ }
    out.push({ name: k.slice(prefix.length), size: raw.length, mtime });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
function lsGet(prefix, name, what) {
  const raw = localStorage.getItem(prefix + cleanName(name));
  if (raw == null) throw new Error(`no such ${what}: ${name}`);
  return JSON.parse(raw).value;
}
function lsPut(prefix, name, value) {
  const n = cleanName(name);
  if (!n) throw new Error('bad name');
  try { localStorage.setItem(prefix + n, JSON.stringify({ savedAt: new Date().toISOString(), value })); }
  catch { throw new Error('This browser\'s storage is full. Delete a saved thing, or use Download to keep this one as a file.'); }
  return { ok: true, name: n };
}
function lsDelete(prefix, name, what) {
  const k = prefix + cleanName(name);
  if (localStorage.getItem(k) == null) throw new Error(`no such ${what}: ${name}`);
  localStorage.removeItem(k);
  return { ok: true, name: cleanName(name) };
}

let builtinPresets = null; // Promise<{ name: preset }>
const builtins = () => (builtinPresets ||= fetch(new URL('../paint-presets/index.json', import.meta.url))
  .then((r) => (r.ok ? r.json() : {})).catch(() => ({})));

function download(bytes, file) {
  const blob = new Blob([bytes]);
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: file });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---- API --------------------------------------------------------------------------------------

export const listThings = async () => (isStatic() ? lsList(THING_PREFIX) : req('GET', '/api/things'));
export const loadThing = async (name) => (isStatic() ? lsGet(THING_PREFIX, name, 'thing') : req('GET', '/api/things/' + enc(name)));
export const saveThing = async (name, thing) => (isStatic() ? lsPut(THING_PREFIX, name, thing)
  : req('PUT', '/api/things/' + enc(name), JSON.stringify(thing, null, 2), 'application/json'));
export const deleteThing = async (name) => (isStatic() ? lsDelete(THING_PREFIX, name, 'thing') : req('DELETE', '/api/things/' + enc(name)));
export const serverInfo = async () => (isStatic() ? { static: true, unityFound: true } : req('GET', '/api/info'));

export async function listPaintPresets() {
  if (!isStatic()) return req('GET', '/api/paint-presets');
  const b = await builtins();
  const own = lsList(PRESET_PREFIX).filter((p) => !(p.name in b)).map((p) => ({ ...p, builtin: false, description: '' }));
  return [...Object.keys(b).sort().map((name) => ({ name, builtin: true, description: b[name].description || '', size: 0, mtime: '' })), ...own];
}
export async function loadPaintPreset(name) {
  if (!isStatic()) return req('GET', '/api/paint-presets/' + enc(name));
  const b = await builtins();
  return b[cleanName(name)] || lsGet(PRESET_PREFIX, name, 'preset');
}
export async function savePaintPreset(name, preset) {
  if (!isStatic()) return req('PUT', '/api/paint-presets/' + enc(name), JSON.stringify(preset, null, 2), 'application/json');
  if (cleanName(name) in (await builtins())) throw new Error(`"${name}" is a built-in preset (read-only); save under another name`);
  return lsPut(PRESET_PREFIX, name, preset);
}
export async function deletePaintPreset(name) {
  if (!isStatic()) return req('DELETE', '/api/paint-presets/' + enc(name));
  if (cleanName(name) in (await builtins())) throw new Error(`"${name}" is a built-in preset and cannot be deleted`);
  return lsDelete(PRESET_PREFIX, name, 'preset');
}

/** bytes: Uint8Array | string. target: 'unity' | 'out'. On the hosted copy the file is downloaded. */
export async function exportFile(name, file, bytes, target = 'unity') {
  const body = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  if (isStatic()) { download(body, file); return { ok: true, path: file, bytes: body.length }; }
  return req('POST', `/api/export/${enc(name)}?target=${enc(target)}&file=${enc(file)}`, body, 'application/octet-stream');
}
