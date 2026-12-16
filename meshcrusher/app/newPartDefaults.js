// What new parts start with: the curve settings last set by hand (resample spacing, unevenness,
// roundness) and, optionally, a fixed colour instead of the cycling palette. Remembered in
// localStorage so they stick between lines and between sessions.
const KEY = 'meshcrusher.newPartDefaults.v1';
const CURVE_KEYS = { edgeLen: [0.002, 0.5], jitter: [0, 1], tension: [0, 1.5] };

function load() {
  try { const o = JSON.parse(localStorage.getItem(KEY) || 'null'); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}
function save(o) { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch { /* ignore */ } }

/** Remember a curve setting the user just set by hand: key = edgeLen | jitter | tension. */
export function rememberCurve(key, value) {
  const r = CURVE_KEYS[key], v = Number(value);
  if (!r || !Number.isFinite(v)) return;
  const o = load();
  o[key] = Math.min(r[1], Math.max(r[0], v));
  save(o);
}

/** -> { inflate: {edgeLen?, jitter?}, tension? } for a new part (empty where nothing was ever set). */
export function newPartCurve() {
  const o = load(), inflate = {};
  for (const k of ['edgeLen', 'jitter']) if (Number.isFinite(o[k])) inflate[k] = o[k];
  return { inflate, tension: Number.isFinite(o.tension) ? o.tension : undefined };
}

/** -> { fixed: boolean, color: '#rrggbb' } */
export function newPartColor() {
  const o = load();
  return { fixed: o.colorFixed === true, color: /^#[0-9a-f]{6}$/i.test(o.color || '') ? o.color : '#b08050' };
}
export function setNewPartColor({ fixed, color }) {
  const o = load();
  if (typeof fixed === 'boolean') o.colorFixed = fixed;
  if (/^#[0-9a-f]{6}$/i.test(color || '')) o.color = color;
  save(o);
}

/** The colour a new part should get: the fixed colour when set, else `fallback` (palette / default). */
export function colorForNewPart(fallback) {
  const c = newPartColor();
  return c.fixed ? c.color : fallback;
}
