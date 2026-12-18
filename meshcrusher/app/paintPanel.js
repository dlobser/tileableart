// Paint section helpers for the inspector:
//   paintControl()  — the control for one painter option (used by the Paint section AND by the
//                     "overrides" of paint rules, so both look and behave the same)
//   presetBar()     — save / load / import / export painting settings (paint + paintRules + ao),
//                     and copy them from another saved Thing
//   rulesEditor()   — Thing.settings.paintRules: "interpolate paint settings by a surface property"
//
// Everything here commits ONE store update per user action (slider release, button click), so
// each action is one undo step.

import { el, guard, log, setStatus, clone, downloadBlob, sanitizeName, round } from './util.js';
import { slider, selectInput, checkInput, colorInput, textInput, MIXED, fmtLen } from './controls.js';
import * as api from './api.js';
import { migrateRangeKeys } from '../src/surface/paintRules.js';

// ---- paint option controls ------------------------------------------------------------------

/** Plain-language one-liners for the painter options (tooltips). */
export const PAINT_HELP = {
  strokeLength: 'Typical stroke length along the surface. "auto" ticked = about 28% of the object size; untick it to set your own length.',
  strokeLengthVariation: 'How different the stroke lengths are. 0 = every stroke the typical length, 0.5 = 0.75x to 1.25x, 1 = 0.25x to 3x. The number of strokes adjusts so the coverage stays the same.',
  strokeWidth: 'Typical brush width. "auto" ticked = about 3% of the object size; untick it to set your own width.',
  strokeWidthVariation: 'How different the brush widths are. 0 = all the same, 0.3 = 0.85x to 1.15x, 0.5 = 0.75x to 1.25x, 1 = 0.25x to 3x.',
  brush: 'Brush tip: flat (the classic flat brush), round (soft round tip, round ends, even edges), fan (separate splayed bristle tracks with gaps), bristle (coarse dry bristles, broken ragged coverage), blob (thick wet paint, lumpy edge). Changes colour and normal-map relief together.',
  brushRoundness: 'Ends of the strokes: 0 = cut square, 0.35 = the usual blunt flat-brush ends, 1 = fully rounded. A round brush is always fairly round.',
  brushAngle: 'Degrees the brush tip is turned from square-on to the stroke (like a chisel / calligraphy brush): the stroke gets narrower by cos(angle) and both ends are cut on the slant. 0 = square-on.',
  strokeCurve: '0 = straight strokes that follow the guide, 1 = swirly, wavering strokes',
  strokeDirection: 'Which way strokes run: along each part, around it, vertical, horizontal or random',
  strokeTaper: 'How much strokes narrow towards the end',
  dryBrush: 'Paint running out along the stroke: bristle gaps open towards the tail',
  strokeDensity: 'How many layers of strokes cover the surface',
  strokeContrast: 'Strength of bristle streaks, darker rims and loaded starts',
  underpainting: 'Broad thin first-layer strokes',
  hueJitter: 'Per-stroke hue variation', valueJitter: 'Per-stroke lightness variation', satJitter: 'Per-stroke saturation variation',
  saturation: 'Global saturation multiplier', bleed: 'How far each stroke carries the colour of the spot where it started before it fades into the local colour (only shows where strokes cross into another colour)',
  pickup: 'Chance a stroke is loaded with some colour 2 or a neighbouring part\'s colour (12% = a few strokes)',
  smear: 'Wet-on-wet: each stroke drags the paint already underneath along its direction (other strokes and the part colours), in liquid streaks that fade along the stroke. 0 = off.',
  flow: 'How much strokes meander away from the part axis',
  cavity: 'Darker crevices, lighter convex edges', grime: 'Darker, warmer dirt towards the ground and in cavities',
  topLight: 'Baked soft light from above', undercoat: 'Colour seen in missed spots and stroke gaps (unchecked = auto)',
  missed: 'Spots where the undercoat shows through', speckle: 'Tiny flecks', dabs: 'Small round dabs on top',
  normalStrength: 'Strength of the brush-stroke normal map (relief of ridges and bristles). 0 = no normal map.',
  normalSoftness: 'Softens the brush-stroke relief before the normal map is made: fine bristle grooves fade first, at 1 only the broad stroke mounds remain. 0 = full detail.',
};

/** shorter labels than the camel-case split, where that reads badly */
const PAINT_LABELS = { strokeLengthVariation: 'length variation', strokeWidthVariation: 'width variation', brushAngle: 'brush angle °', normalSoftness: 'normal softness' };

/**
 * One painter-option control. defaults = DEFAULT_PAINT, specs = PAINT_CONTROLS, directions =
 * STROKE_DIRECTIONS. get() -> value (undefined = default), set(v, final).
 */
/** 'strokeTaper' -> 'stroke taper' (readable, and able to wrap in a narrow panel) */
export const paintLabel = (k) => PAINT_LABELS[k] || String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();

export function paintControl(k, ctx, get, set, label = paintLabel(k)) {
  const c = paintControlFor(k, ctx, get, set, label);
  if (c && c.el) c.el.dataset.paintKey = k; // lets tests (and CSS) find a setting's row
  return c;
}

function paintControlFor(k, { defaults, specs, directions }, get, set, label) {
  const def = defaults ? defaults[k] : undefined;
  const spec = specs ? specs[k] : null;
  const title = PAINT_HELP[k] || k;
  const options = spec && Array.isArray(spec.options) ? spec.options
    : k === 'strokeDirection' && Array.isArray(directions) ? directions : null;
  const getV = () => { const v = get(); return v === undefined ? def : v; };
  if (options) return selectInput(label, options, getV, (v) => set(v, true), { title });
  const isLen = spec && spec.unit === 'm';
  if (spec && Number.isFinite(spec.min) && Number.isFinite(spec.max) && (typeof def === 'number' || def === null || def === undefined)) {
    const nullable = def === null || !!spec.auto;
    return slider(label, getV, set, {
      min: spec.min, max: spec.max, step: spec.step || 0.01, nullable, autoBox: nullable, title,
      readout: isLen ? fmtLen : null, nullText: '–', nullLabel: 'ticked = automatic (from the object size); untick to set your own value',
      disp: null,
    });
  }
  if (typeof def === 'number') {
    let min = 0, max = 1, step = 0.01;
    const a = Math.abs(def);
    if (def < 0) { min = -Math.max(1, a * 4); max = Math.max(1, a * 4); }
    else if (def > 1) { max = Math.max(2, def * 4); step = Number.isInteger(def) ? 1 : Math.pow(10, Math.floor(Math.log10(def)) - 2); }
    if (k === 'normalStrength') { min = 0; max = 2; step = 0.01; }
    return slider(label, getV, set, { min, max, step, title });
  }
  if (typeof def === 'boolean') return checkInput(label, getV, (v) => set(!!v, true), { title });
  if (typeof def === 'string' && /^#[0-9a-f]{3,6}$/i.test(def)) return colorInput(label, getV, set, { title });
  if (typeof def === 'string') return textInput(label, getV, (v) => set(v, true), { title });
  if (def === null) {
    if (/colou?r|coat|tint/i.test(k)) return colorInput(label, getV, set, { nullable: true, title });
    const max = /length/i.test(k) ? 1 : /size|len|width/i.test(k) ? 0.2 : 1;
    return slider(label, getV, set, { min: 0, max, step: 0.001, nullable: true, title, readout: /length|width|size/i.test(k) ? fmtLen : null, nullText: 'auto' });
  }
  if (typeof def === 'object') {
    return textInput(label + ' (json)', () => JSON.stringify(getV()), (v) => {
      try { set(JSON.parse(v), true); } catch { throw new Error(`paint.${k}: not valid JSON`); }
    }, { title });
  }
  // unknown to DEFAULT_PAINT (e.g. normalStrength before the painter has it): a 0..2 slider
  return slider(label, getV, set, { min: 0, max: k === 'normalStrength' ? 2 : 1, step: 0.01, title });
}

/** Ordered painter option keys (stroke shape first). */
export function paintKeys(defaults) {
  const FIRST = ['strokeLength', 'strokeLengthVariation', 'strokeWidth', 'strokeWidthVariation', 'brush', 'brushRoundness', 'brushAngle', 'strokeCurve', 'strokeDirection'];
  const keys = Object.keys(defaults || {});
  return [...FIRST.filter((k) => keys.includes(k)), ...keys.filter((k) => !FIRST.includes(k))];
}

// ---- drivers --------------------------------------------------------------------------------

export const FALLBACK_DRIVERS = [
  { id: 'curvature', label: 'curvature', min: -1, max: 1, desc: '−1 = crevice / concave … +1 = convex edge. Runs high on rounded furniture: edge rules want min ≈ 0.5 or more.' },
  { id: 'normalUp', label: 'faces up', min: -1, max: 1, desc: 'normal · +Y: 1 = top surfaces, −1 = undersides' },
  { id: 'normalFront', label: 'faces front', min: -1, max: 1, desc: 'normal · +Z: 1 = front, −1 = back' },
  { id: 'normalSide', label: 'faces side', min: -1, max: 1, desc: 'normal · +X: 1 = right side, −1 = left side' },
  { id: 'ao', label: 'occlusion', min: 0, max: 1, desc: '0 = deep inside / occluded … 1 = open (needs AO on)' },
  { id: 'height', label: 'height', min: 0, max: 1, desc: '0 = bottom of the object … 1 = top' },
  { id: 'noise', label: 'noise', min: 0, max: 1, desc: 'low-frequency random patches (0..1)' },
];

/** PAINT_RULE_DRIVERS in whatever shape the painter exports -> [{ id, label, min, max, desc }]. */
export function normalizeDrivers(x) {
  const fb = new Map(FALLBACK_DRIVERS.map((d) => [d.id, d]));
  const one = (id, o) => {
    const f = fb.get(id) || { id, label: id, min: -1, max: 1, desc: '' };
    if (typeof o === 'string') return { ...f, desc: o };
    if (!o || typeof o !== 'object') return { ...f };
    const r = Array.isArray(o.range) ? o.range : null;
    return {
      id,
      label: o.label || f.label,
      min: Number.isFinite(o.min) ? o.min : r && Number.isFinite(r[0]) ? r[0] : f.min,
      max: Number.isFinite(o.max) ? o.max : r && Number.isFinite(r[1]) ? r[1] : f.max,
      desc: o.description || o.desc || f.desc,
    };
  };
  try {
    if (Array.isArray(x) && x.length) {
      return x.map((d) => (typeof d === 'string' ? one(d, null) : one(d.id || d.name || d.key, d))).filter((d) => d.id);
    }
    if (x && typeof x === 'object' && Object.keys(x).length) return Object.entries(x).map(([id, o]) => one(id, o));
  } catch { /* fall through */ }
  return FALLBACK_DRIVERS.map((d) => ({ ...d }));
}

export const FALLBACK_RULE = Object.freeze({ name: 'rule', enabled: true, driver: 'normalUp', min: 0.3, max: 0.9, paint: {}, tint: null, tintAmount: 0.5 });

/**
 * PAINT_RULE_EXAMPLES in any of: array of rules, { name: rule }, { name: [rules] } (the painter's
 * shape: each example is a rule SET) -> [{ label, rules: [rule] }].
 */
export function normalizeExamples(x) {
  const out = [];
  const isRule = (r) => r && typeof r === 'object' && !Array.isArray(r);
  try {
    if (Array.isArray(x)) for (const r of x) { if (isRule(r)) out.push({ label: r.name || r.id || 'example', rules: [r] }); }
    else if (x && typeof x === 'object') {
      for (const [k, r] of Object.entries(x)) {
        if (Array.isArray(r)) { const rs = r.filter(isRule); if (rs.length) out.push({ label: k + (rs.length > 1 ? ` (${rs.length} rules)` : ''), rules: rs }); }
        else if (isRule(r)) out.push({ label: r.name || k, rules: [{ name: k, ...r }] });
      }
    }
  } catch { /* none */ }
  return out;
}

/**
 * Plain-words readout of a rule's range (weight = smoothstep(a, b, value), a = min handle, b = max handle)
 * over the driver's range [lo, hi], e.g. "none below 0.20, full above 0.60, blending between".
 */
export function ruleReadout(a, b, lo = -Infinity, hi = Infinity) {
  const f = (v) => Number(v).toFixed(2);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return '';
  if (a <= b) {
    if (b <= lo) return 'applies fully everywhere (the whole driver range is at or above max)';
    if (a >= hi) return 'applies nowhere (the whole driver range is at or below min)';
    if (a === b) return `none below ${f(a)}, full from ${f(a)} up (hard step)`;
    return `none below ${f(a)}, full above ${f(b)}, blending between` + (a <= lo && b >= hi ? ' (a ramp across the whole range: half weight at ' + f((a + b) / 2) + ')' : '');
  }
  // inverted: full at low values
  if (b >= hi) return 'applies fully everywhere (the whole driver range is at or below max)';
  if (a <= lo) return 'applies nowhere (the whole driver range is at or above min)';
  return `full below ${f(b)}, none above ${f(a)}, blending between (inverted)` + (b <= lo && a >= hi ? ' (a ramp across the whole range: half weight at ' + f((a + b) / 2) + ')' : '');
}

const smooth01 = (e0, e1, x) => { if (e0 === e1) return x >= e1 ? 1 : 0; const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
export { smooth01 as ruleSmoothstep };

function nextRuleId(rules) {
  const ids = new Set((rules || []).map((r) => r && r.id));
  let n = 1;
  while (ids.has('r' + n)) n++;
  return 'r' + n;
}

/** Give every rule a unique id (in place on a draft array). */
export function ensureRuleIds(rules) {
  const seen = new Set();
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue;
    if (!r.id || seen.has(r.id)) { let n = 1; while (seen.has('r' + n) || rules.some((q) => q !== r && q && q.id === 'r' + n)) n++; r.id = 'r' + n; }
    seen.add(r.id);
  }
  return rules;
}

// ---- presets --------------------------------------------------------------------------------

let presetCache = null; // [{ name, builtin, description }]
let presetFetch = null;
let presetError = null; // why the preset list could not be loaded (shown in the preset bar)
async function fetchPresets(force = false) {
  if (presetCache && !force) return presetCache;
  if (!presetFetch || force) {
    presetFetch = api.listPaintPresets().then((l) => { presetError = null; presetCache = Array.isArray(l) ? l : []; return presetCache; })
      .catch((e) => { presetError = e.message; log('paint presets unavailable: ' + e.message, 'warn'); if (e.staleServer) setStatus('Paint presets unavailable: ' + e.message, 'warn'); presetCache = []; return presetCache; })
      .finally(() => { presetFetch = null; });
  }
  return presetFetch;
}

const PRESET_AO_KEYS = ['strength', 'radius', 'color', 'bounce', 'intoTexture'];

/** The current document's painting settings as a preset object. */
export function currentPreset(thing) {
  const s = thing.settings || {};
  const ao = {};
  for (const k of PRESET_AO_KEYS) if (s.ao && s.ao[k] !== undefined) ao[k] = s.ao[k];
  return { paint: clone(s.paint || {}), paintRules: clone(Array.isArray(s.paintRules) ? s.paintRules : []), ao };
}

/** Validate an imported preset object (same rules as the server). */
export function checkPreset(p) {
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(p)) throw new Error('a preset must be a JSON object');
  if (p.paint !== undefined && !isObj(p.paint)) throw new Error('preset.paint must be an object');
  if (p.paintRules !== undefined && !(Array.isArray(p.paintRules) && p.paintRules.every(isObj))) throw new Error('preset.paintRules must be an array of objects');
  if (p.ao !== undefined && p.ao !== null && !isObj(p.ao)) throw new Error('preset.ao must be an object');
  if (p.paint === undefined && p.paintRules === undefined && (p.ao === undefined || p.ao === null)) throw new Error('the file has none of paint / paintRules / ao');
  // a whole Thing file works too: take its settings
  return p;
}

/** Apply { paint, paintRules, ao } to the document as ONE undo step. which: { paint, rules, ao } booleans. */
export function applyPreset(store, preset, which, label) {
  const parts = [];
  // presets saved before the length / width variation sliders carry min / max ranges: convert them
  const mig = (p) => (p && typeof p === 'object' ? migrateRangeKeys(clone(p)) : p);
  store.update(label, (d) => {
    if (which.paint && preset.paint) { d.settings.paint = mig(preset.paint); parts.push('paint'); }
    if (which.rules && (preset.paintRules || preset.paint)) { d.settings.paintRules = ensureRuleIds(clone(preset.paintRules || []).map((r) => (r && r.paint ? { ...r, paint: mig(r.paint) } : r))); parts.push(`${(preset.paintRules || []).length} rule(s)`); }
    if (which.ao && preset.ao && typeof preset.ao === 'object') { d.settings.ao = { ...(d.settings.ao || {}), ...clone(preset.ao) }; parts.push('occlusion'); }
  });
  store.endGesture();
  return parts;
}

/**
 * Preset bar (top of the Paint section). Returns { el, refresh }.
 */
export function presetBar(store) {
  const which = { paint: true, rules: true, ao: true };
  const sel = el('select', { class: 'preset-select', title: 'Saved painting settings: built-in presets first, then yours (paint-presets/ on the server)' });
  const desc = el('div', { class: 'hint preset-desc' });
  const cb = (k, label, title) => {
    const c = el('input', { type: 'checkbox', checked: which[k] });
    c.addEventListener('change', () => { which[k] = c.checked; });
    return el('label', { title }, [c, ' ' + label]);
  };
  const btnOverwrite = el('button', { text: 'Overwrite', title: 'Save the current painting settings into the selected (non-built-in) preset' });
  const btnDelete = el('button', { class: 'danger', text: 'Delete', title: 'Delete the selected preset (built-ins cannot be deleted)' });
  const fileInp = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
  const thingSel = el('select', { class: 'thing-select', title: 'Another saved Thing (things/) to copy painting settings from' }, [el('option', { value: '', text: 'copy from a saved Thing…' })]);
  let thingsLoaded = false;

  const selected = () => (presetCache || []).find((p) => p.name === sel.value) || null;
  const fill = (keep) => {
    const list = presetCache || [];
    const cur = keep || sel.value;
    sel.innerHTML = '';
    sel.append(el('option', { value: '', text: list.length ? 'choose a preset…' : presetError ? '(unavailable — restart server)' : '(no presets)' }));
    const built = list.filter((p) => p.builtin), mine = list.filter((p) => !p.builtin);
    if (built.length) sel.append(el('optgroup', { label: 'built-in' }, built.map((p) => el('option', { value: p.name, text: p.name.replace(/_/g, ' ') }))));
    if (mine.length) sel.append(el('optgroup', { label: 'saved' }, mine.map((p) => el('option', { value: p.name, text: p.name }))));
    if (list.some((p) => p.name === cur)) sel.value = cur;
    sync();
  };
  const sync = () => {
    const p = selected();
    desc.hidden = !(!p && presetError);
    if (!p && presetError) { desc.textContent = presetError; btnOverwrite.disabled = btnDelete.disabled = true; return; }
    const tipText = p ? (p.description || (p.builtin ? 'Built-in preset.' : 'Saved preset.')) : 'A preset holds the Paint options, the Paint rules and the occlusion colour / bounce / strength.';
    if (desc.parentElement) desc.parentElement.title = tipText;
    btnOverwrite.disabled = !p || p.builtin;
    btnDelete.disabled = !p || p.builtin;
  };
  sel.addEventListener('change', sync);
  fetchPresets().then(() => fill());

  const apply = guard(async () => {
    const name = sel.value;
    if (!name) { setStatus('Choose a preset first', 'warn'); return; }
    const p = await api.loadPaintPreset(name);
    checkPreset(p);
    const what = applyPreset(store, p, which, 'apply paint preset ' + name);
    setStatus(`Applied preset "${name}" (${what.join(', ') || 'nothing selected'}) — Ctrl+Z undoes it`, 'ok');
  }, 'apply preset');
  const saveAs = guard(async () => {
    const suggestion = sel.value && !selected()?.builtin ? sel.value : sanitizeName(store.thing.name) + '_paint';
    const raw = prompt('Save the current painting settings (paint, rules, occlusion colour) as preset:', suggestion);
    if (raw == null) return;
    const name = sanitizeName(raw);
    const ex = (presetCache || []).find((p) => p.name === name);
    if (ex && ex.builtin) throw new Error(`"${name}" is a built-in preset; choose another name`);
    if (ex && !confirm(`Preset "${name}" exists. Overwrite it?`)) return;
    await api.savePaintPreset(name, currentPreset(store.thing));
    await fetchPresets(true);
    fill(name);
    setStatus(`Saved paint preset "${name}" (paint-presets/${name}.json)`, 'ok');
  }, 'save preset');
  const overwrite = guard(async () => {
    const p = selected();
    if (!p || p.builtin) return;
    if (!confirm(`Overwrite preset "${p.name}" with the current painting settings?`)) return;
    await api.savePaintPreset(p.name, currentPreset(store.thing));
    await fetchPresets(true);
    fill(p.name);
    setStatus(`Overwrote paint preset "${p.name}"`, 'ok');
  }, 'overwrite preset');
  const del = guard(async () => {
    const p = selected();
    if (!p || p.builtin) return;
    if (!confirm(`Delete paint preset "${p.name}"? This cannot be undone.`)) return;
    await api.deletePaintPreset(p.name);
    await fetchPresets(true);
    fill('');
    setStatus(`Deleted paint preset "${p.name}"`, 'ok');
  }, 'delete preset');
  const exportJson = guard(() => {
    const name = (sel.value && sel.value) || sanitizeName(store.thing.name) + '_paint';
    downloadBlob(JSON.stringify(currentPreset(store.thing), null, 2), name + '.json', 'application/json');
    setStatus(`Downloaded ${name}.json (current painting settings)`, 'ok');
  }, 'export preset');
  fileInp.addEventListener('change', guard(async () => {
    const f = fileInp.files && fileInp.files[0];
    fileInp.value = '';
    if (!f) return;
    let j;
    try { j = JSON.parse(await f.text()); } catch { throw new Error(f.name + ' is not valid JSON'); }
    if (j && Array.isArray(j.parts) && j.settings) j = currentPreset(j); // a Thing file: take its painting settings
    checkPreset(j);
    const what = applyPreset(store, j, which, 'import paint preset ' + f.name);
    setStatus(`Imported ${f.name} (${what.join(', ')}) — "Save as…" keeps it in the preset list`, 'ok');
  }, 'import preset'));

  const loadThings = guard(async () => {
    if (thingsLoaded) return;
    thingsLoaded = true;
    const list = await api.listThings();
    for (const t of list) thingSel.append(el('option', { value: t.name, text: t.name }));
    if (!list.length) thingSel.append(el('option', { value: '', text: '(no saved Things)', disabled: true }));
  }, 'list things');
  thingSel.addEventListener('focus', loadThings);
  thingSel.addEventListener('pointerdown', loadThings);
  const copyFromThing = guard(async () => {
    const name = thingSel.value;
    if (!name) { setStatus('Pick a saved Thing to copy from', 'warn'); return; }
    const t = await api.loadThing(name);
    if (!t || typeof t !== 'object') throw new Error('could not read ' + name);
    const what = applyPreset(store, currentPreset({ settings: t.settings || {} }), which, 'copy paint from ' + name);
    setStatus(`Copied painting settings from "${name}" (${what.join(', ')})`, 'ok');
  }, 'copy paint settings');

  const box = el('div', { class: 'preset-bar' }, [
    el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'preset' }), el('div', { class: 'ctl' }, [
      sel,
      el('button', { class: 'primary', text: 'Apply', title: 'Apply the selected preset to this Thing (one undo step)', onclick: apply }),
    ])]),
    desc,
    el('div', { class: 'row buttons preset-which' }, [
      el('span', { class: 'muted', text: 'apply:' }),
      cb('paint', 'paint', 'Replace the Paint options'),
      cb('rules', 'rules', 'Replace the Paint rules'),
      cb('ao', 'occlusion', 'Merge the occlusion colour / bounce / strength'),
    ]),
    el('div', { class: 'row buttons' }, [
      el('button', { text: 'Save as…', title: 'Save the current painting settings as a new preset', onclick: saveAs }),
      btnOverwrite, btnDelete,
      el('button', { text: 'Import…', title: 'Load a preset .json file (or a Thing .json: its painting settings) and apply it', onclick: () => fileInp.click() }),
      el('button', { text: 'Export', title: 'Download the current painting settings as a preset .json file', onclick: exportJson }),
      fileInp,
    ]),
    el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'from Thing' }), el('div', { class: 'ctl' }, [
      thingSel,
      el('button', { text: 'Copy', title: 'Copy the paint / rules / occlusion settings (per the apply checkboxes) from that saved Thing', onclick: copyFromThing }),
    ])]),
  ]);
  btnOverwrite.addEventListener('click', overwrite);
  btnDelete.addEventListener('click', del);
  sync();
  return { el: box, refresh: () => {} };
}

// ---- paint rules ----------------------------------------------------------------------------

/**
 * Paint rules editor. ctx: { defaults, specs, directions, drivers, defaultRule, examples,
 * hooks: { previewDriver(ruleId|null), driverData() -> { [driver]: Float32Array } | null, previewRuleId() } }
 */
export function rulesEditor(store, ctx) {
  const root = el('div', { class: 'rules' });
  const list = el('div', { class: 'rule-list' });
  const drivers = ctx.drivers && ctx.drivers.length ? ctx.drivers : FALLBACK_DRIVERS;
  const driverById = new Map(drivers.map((d) => [d.id, d]));
  const examples = ctx.examples || [];
  const hooks = ctx.hooks || {};
  let controls = [];
  let sig = null;

  const rules = () => (Array.isArray(store.thing.settings.paintRules) ? store.thing.settings.paintRules : []);
  const ruleById = (id) => rules().find((r) => r && r.id === id);
  const editRule = (id, label, fn) => {
    store.update(label, (d) => {
      const list2 = Array.isArray(d.settings.paintRules) ? d.settings.paintRules : (d.settings.paintRules = []);
      ensureRuleIds(list2);
      const r = list2.find((x) => x.id === id);
      if (r) fn(r, list2);
    });
    store.endGesture();
  };
  const editList = (label, fn) => {
    store.update(label, (d) => {
      d.settings.paintRules = ensureRuleIds(Array.isArray(d.settings.paintRules) ? d.settings.paintRules : []);
      fn(d.settings.paintRules);
    });
    store.endGesture();
  };
  const newRule = (base) => {
    const dflt = ctx.defaultRule && typeof ctx.defaultRule === 'object' ? ctx.defaultRule : FALLBACK_RULE;
    const r = { ...clone(FALLBACK_RULE), ...clone(dflt), ...(base ? clone(base) : {}) };
    r.paint = r.paint && typeof r.paint === 'object' ? r.paint : {};
    delete r.id;
    return r;
  };

  const addBtn = el('button', { text: '+ rule', title: 'Add a rule: paint settings that blend in where a surface property is in a range', onclick: () => {
    editList('add paint rule', (l) => { const r = newRule(); r.id = nextRuleId(l); r.name = 'rule ' + (l.length + 1); l.push(r); });
  } });
  const exSel = el('select', { title: 'Add an example rule' }, [el('option', { value: '', text: examples.length ? '+ example…' : '(no examples)' }),
    ...examples.map((x, i) => el('option', { value: String(i), text: x.label }))]);
  exSel.disabled = !examples.length;
  exSel.addEventListener('change', guard(() => {
    const ex = examples[Number(exSel.value)];
    exSel.value = '';
    if (!ex) return;
    editList('add example rule ' + ex.label, (l) => { for (const base of ex.rules) { const r = newRule(base); r.id = nextRuleId(l); l.push(r); } });
  }));

  root.append(
    list,
    el('div', { class: 'row buttons' }, [addBtn, exSel]),
  );

  addBtn.title += '. Rules blend extra paint settings and a tint in by a surface property: weight = smoothstep(min, max, value). Later rules paint over earlier ones. Visible in Full build.';

  function histogram(canvas, driverId, d) {
    const data = hooks.driverData ? hooks.driverData() : null;
    const vals = data && data[driverId];
    const ctx2 = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx2.clearRect(0, 0, W, H);
    if (!vals || !vals.length) { canvas.hidden = true; return; }
    canvas.hidden = false;
    const bins = new Float32Array(W);
    const span = d.max - d.min || 1;
    for (let i = 0; i < vals.length; i++) {
      const b = Math.floor(((vals[i] - d.min) / span) * W);
      if (b >= 0 && b < W) bins[b]++;
    }
    let mx = 0;
    for (const b of bins) mx = Math.max(mx, b);
    ctx2.fillStyle = '#5aa0ff66';
    for (let x = 0; x < W; x++) { const h = mx ? Math.sqrt(bins[x] / mx) * H : 0; ctx2.fillRect(x, H - h, 1, h); }
  }

  function buildRule(r, idx, n) {
    const id = r.id;
    const R = () => ruleById(id) || r;
    const drv = () => driverById.get(R().driver) || { id: R().driver, label: R().driver, min: -1, max: 1, desc: 'unknown driver' };
    const on = el('input', { type: 'checkbox', title: 'enabled' });
    on.addEventListener('change', guard(() => editRule(id, on.checked ? 'enable rule' : 'disable rule', (q) => { q.enabled = on.checked; })));
    const name = el('input', { type: 'text', class: 'rule-name', title: 'rule name' });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); e.stopPropagation(); });
    name.addEventListener('change', guard(() => editRule(id, 'rename rule', (q) => { q.name = name.value.trim() || 'rule'; })));
    const dsel = el('select', { title: 'what surface property drives this rule' }, drivers.map((d) => el('option', { value: d.id, text: d.label })));
    dsel.addEventListener('change', guard(() => editRule(id, 'rule driver', (q) => {
      const d = driverById.get(dsel.value);
      q.driver = dsel.value;
      // keep min/max inside the new driver's range
      if (d) { const span = d.max - d.min; const fit = (v) => Math.min(d.max, Math.max(d.min, v)); q.min = fit(q.min); q.max = fit(q.max); if (q.min === q.max) { q.min = d.min + span * 0.3; q.max = d.min + span * 0.9; } }
    })));
    const eye = el('button', { class: 'eye', text: '👁', title: 'Preview: show this rule\'s weight on the model in greyscale (white = full weight). Click again to go back.' });
    eye.addEventListener('click', guard(() => { if (hooks.previewDriver) hooks.previewDriver(hooks.previewRuleId && hooks.previewRuleId() === id ? null : id); }));
    if (!hooks.previewDriver) eye.hidden = true;
    const btn = (t, title, fn, cls) => el('button', { text: t, title, class: cls || '', onclick: guard(fn) });
    const head = el('div', { class: 'rule-head' }, [
      on, name, eye,
      btn('↑', 'move up (applied earlier)', () => editList('move rule up', (l) => { const i = l.findIndex((x) => x.id === id); if (i > 0) [l[i - 1], l[i]] = [l[i], l[i - 1]]; })),
      btn('↓', 'move down (applied later, paints over earlier rules)', () => editList('move rule down', (l) => { const i = l.findIndex((x) => x.id === id); if (i >= 0 && i < l.length - 1) [l[i + 1], l[i]] = [l[i], l[i + 1]]; })),
      btn('⧉', 'duplicate', () => editList('duplicate rule', (l) => { const i = l.findIndex((x) => x.id === id); if (i < 0) return; const c = clone(l[i]); c.id = nextRuleId(l); c.name = (c.name || 'rule') + ' copy'; l.splice(i + 1, 0, c); })),
      btn('×', 'delete rule', () => editList('delete rule', (l) => { const i = l.findIndex((x) => x.id === id); if (i >= 0) l.splice(i, 1); }), 'danger'),
    ]);
    const descEl = el('div', { hidden: true });

    // dual min/max slider over the driver's range
    const step = 0.01;
    const rmin = el('input', { type: 'range', step, class: 'dual-a' });
    const rmax = el('input', { type: 'range', step, class: 'dual-b' });
    const hist = el('canvas', { class: 'rule-hist', width: 160, height: 18 });
    const dual = el('div', { class: 'dual' }, [hist, rmin, rmax]);
    const minNum = el('input', { type: 'number', class: 'num num-s', step, title: 'min: weight is 0 at (and beyond) this value' });
    const maxNum = el('input', { type: 'number', class: 'num num-s', step, title: 'max: weight is 1 at (and beyond) this value' });
    const weightTxt = el('span', { class: 'muted rule-weight' });
    const setMinMax = (a, b) => editRule(id, 'rule range', (q) => { q.min = round(a, 4); q.max = round(b, 4); });
    const live = () => { minNum.value = rmin.value; maxNum.value = rmax.value; weightTxt.textContent = weightText(Number(rmin.value), Number(rmax.value), drv()); };
    rmin.addEventListener('input', live); rmax.addEventListener('input', live);
    rmin.addEventListener('change', guard(() => setMinMax(Number(rmin.value), R().max)));
    rmax.addEventListener('change', guard(() => setMinMax(R().min, Number(rmax.value))));
    for (const [inp, isMin] of [[minNum, true], [maxNum, false]]) {
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); e.stopPropagation(); });
      inp.addEventListener('change', guard(() => { const v = Number(inp.value); if (!Number.isFinite(v)) return; if (isMin) setMinMax(v, R().max); else setMinMax(R().min, v); }));
    }
    const invert = btn('⇄', 'invert: swap min and max (weight 1 where it was 0)', () => editRule(id, 'invert rule', (q) => { const t = q.min; q.min = q.max; q.max = t; }));
    const weightText = (a, b, d) => ruleReadout(a, b, d && d.min, d && d.max);
    const driverRow = el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'driver' }), el('div', { class: 'ctl' }, [dsel])]);
    const rangeRow = el('div', { class: 'row rule-range', title: 'The rule is a ramp, not a window: its weight is 0 at the min handle and rises smoothly to full (1) at the max handle; past max it stays full. Drag max below min to invert.' }, [el('label', { class: 'lbl', text: 'range' }), el('div', { class: 'ctl' }, [dual])]);
    const numRow = el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'min → max' }), el('div', { class: 'ctl' }, [minNum, el('span', { class: 'muted', text: '→' }), maxNum, invert])]);
    const weightRow = el('div', { class: 'rule-readout', title: 'where this rule applies, from its driver range and the two handles' }, [weightTxt]);

    // tint
    const tint = colorInput('tint', () => R().tint ?? null, (v) => editRule(id, 'rule tint', (q) => { q.tint = v; }), { nullable: true, title: 'colour the base paint is pulled toward where the rule applies' });
    const tintAmt = slider('tint amount', () => R().tintAmount ?? 0.5, (v) => editRule(id, 'rule tint amount', (q) => { q.tintAmount = v; }), { min: 0, max: 1, step: 0.01, title: 'how far toward the tint at full weight' });

    // overrides
    const ovBox = el('div', { class: 'overrides' });
    const ovCtls = [];
    const ov = R().paint && typeof R().paint === 'object' ? R().paint : {};
    for (const k of Object.keys(ov)) {
      const c = paintControl(k, ctx, () => { const p = (R().paint || {}); return k in p ? p[k] : undefined; },
        (v) => editRule(id, 'rule override ' + k, (q) => { q.paint = { ...(q.paint || {}), [k]: v }; }));
      const rm = el('button', { class: 'danger ov-x', text: '×', title: `remove the ${k} override`, onclick: guard(() => editRule(id, 'remove override ' + k, (q) => { const p = { ...(q.paint || {}) }; delete p[k]; q.paint = p; })) });
      c.el.classList.add('override');
      c.el.querySelector('.ctl').append(rm);
      ovCtls.push(c);
      ovBox.append(c.el);
    }
    const allKeys = paintKeys(ctx.defaults || {});
    if (!allKeys.includes('normalStrength')) allKeys.push('normalStrength');
    const addOv = el('select', { title: 'Override a paint option where this rule applies (blended in by weight)' }, [el('option', { value: '', text: '+ override…' }),
      ...allKeys.filter((k) => !(k in ov)).map((k) => el('option', { value: k, text: k }))]);
    addOv.addEventListener('change', guard(() => {
      const k = addOv.value;
      if (!k) return;
      const curPaint = store.thing.settings.paint || {};
      let v = curPaint[k] !== undefined ? curPaint[k] : ctx.defaults ? ctx.defaults[k] : undefined;
      if (v === undefined || v === null) {
        const spec = ctx.specs && ctx.specs[k];
        v = spec && Number.isFinite(spec.min) && Number.isFinite(spec.max) ? round((spec.min + spec.max) / 2, 3) : k === 'normalStrength' ? 0.6 : 0.5;
      }
      editRule(id, 'add override ' + k, (q) => { q.paint = { ...(q.paint || {}), [k]: v }; });
    }));

    addOv.title += '. Overrides are blended in by weight; stroke settings are picked where each stroke starts, so long strokes run a little past the edge; texel settings like cavity / grime / normalStrength follow the mask exactly. With no overrides a rule only tints.';
    const box = el('div', { class: 'rule' + (r.enabled === false ? ' off' : '') }, [
      head, driverRow, descEl, rangeRow, numRow, weightRow, tint.el, tintAmt.el,
      ovBox,
      el('div', { class: 'row' }, [addOv]),
    ]);
    box.dataset.rule = id;
    const refresh = () => {
      const q = R();
      const d = drv();
      box.classList.toggle('off', q.enabled === false);
      on.checked = q.enabled !== false;
      if (document.activeElement !== name) name.value = q.name || '';
      if (document.activeElement !== dsel) dsel.value = q.driver;
      dsel.title = 'what surface property drives this rule' + (d.desc ? ': ' + d.desc : '');
      for (const inp of [rmin, rmax]) { inp.min = String(d.min); inp.max = String(d.max); }
      if (document.activeElement !== rmin) rmin.value = String(q.min);
      if (document.activeElement !== rmax) rmax.value = String(q.max);
      if (document.activeElement !== minNum) minNum.value = String(round(q.min, 4));
      if (document.activeElement !== maxNum) maxNum.value = String(round(q.max, 4));
      weightTxt.textContent = weightText(q.min, q.max, d);
      eye.classList.toggle('on', !!(hooks.previewRuleId && hooks.previewRuleId() === id));
      histogram(hist, q.driver, d);
      tint.refresh(); tintAmt.refresh();
      for (const c of ovCtls) c.refresh();
    };
    return { el: box, refresh };
  }

  const structSig = () => JSON.stringify(rules().map((r) => [r.id, Object.keys(r.paint || {})]));
  const rebuild = () => {
    sig = structSig();
    list.innerHTML = '';
    controls = [];
    const rs = rules();
    list.title = rs.length ? '' : 'No rules. Example: driver "faces up", range 0.4 → 0.9, a pale tint and a higher valueJitter override = dusty tops.';
    rs.forEach((r, i) => { if (!r || !r.id) return; const c = buildRule(r, i, rs.length); controls.push(c); list.append(c.el); });
  };
  const refresh = () => {
    if (structSig() !== sig) rebuild();
    for (const c of controls) c.refresh();
  };
  rebuild();
  return { el: root, refresh };
}

// ---- per-part paint override -----------------------------------------------------------------

const NEW_OVERRIDE = () => ({ enabled: true, paint: {}, tint: null, tintAmount: 0.5 });
/** A part's paint override, or null. */
export const overrideOf = (p) => (p && p.paintOverride && typeof p.paintOverride === 'object' ? p.paintOverride : null);
/** True when the part's override is on and changes something. */
export function overrideActive(p) {
  const o = overrideOf(p);
  return !!o && o.enabled !== false && (Object.keys(o.paint || {}).length > 0 || (!!o.tint && (o.tintAmount ?? 0.5) > 0));
}

/**
 * Editor for the paint override of the selected part(s): part.paintOverride = { enabled, paint, tint,
 * tintAmount } (applied by src/surface/paintRules.js normalizePartOverrides). Edits go to every
 * selected part. ctx = { defaults, specs, directions } as for paintControl.
 */
export function partOverrideEditor(store, ctx) {
  const root = el('div', { class: 'rules part-override' });
  const body = el('div');
  root.append(body);
  let controls = [];
  let sig = null;

  const sel = () => store.selectedParts;
  const shared = (fn) => () => {
    const ps = sel();
    if (!ps.length) return undefined;
    const v0 = fn(ps[0]);
    const k0 = JSON.stringify(v0 ?? null);
    for (let i = 1; i < ps.length; i++) if (JSON.stringify(fn(ps[i]) ?? null) !== k0) return MIXED;
    return v0;
  };
  /** fn(override) -> new override, for every selected part */
  const edit = (label, fn) => {
    const ids = sel().map((p) => p.id);
    if (!ids.length) return;
    store.updateParts(ids, label, (p) => {
      const o = overrideOf(p) || NEW_OVERRIDE();
      p.paintOverride = fn({ ...NEW_OVERRIDE(), ...o, paint: { ...(o.paint && typeof o.paint === 'object' ? o.paint : {}) } });
    });
    store.endGesture();
  };
  const keysOf = () => { const k = new Set(); for (const p of sel()) for (const x of Object.keys((overrideOf(p) || {}).paint || {})) k.add(x); return [...k]; };

  function rebuild() {
    body.innerHTML = '';
    controls = [];
    const ps = sel();
    if (!ps.length) return;
    const keys = keysOf();
    const any = ps.some((p) => overrideOf(p));

    const on = checkInput('use override', shared((p) => { const o = overrideOf(p); return !!o && o.enabled !== false; }),
      (v) => edit(v ? 'paint override on' : 'paint override off', (o) => ({ ...o, enabled: !!v })),
      { title: 'Paint this part with its own settings instead of the Thing\'s. Shows in a Full build.' });
    const tint = colorInput('tint', shared((p) => (overrideOf(p) || {}).tint ?? null), (v) => edit('override tint', (o) => ({ ...o, tint: v })),
      { nullable: true, title: 'colour this part\'s paint is pulled toward' });
    const tintAmt = slider('tint amount', shared((p) => (overrideOf(p) || {}).tintAmount ?? 0.5), (v) => edit('override tint amount', (o) => ({ ...o, tintAmount: v })),
      { min: 0, max: 1, step: 0.01, title: 'how far toward the tint' });
    controls.push(on, tint, tintAmt);

    const ovBox = el('div', { class: 'overrides' });
    for (const k of keys) {
      const c = paintControl(k, ctx, shared((p) => { const q = (overrideOf(p) || {}).paint || {}; return k in q ? q[k] : undefined; }),
        (v) => edit('override ' + k, (o) => ({ ...o, paint: { ...o.paint, [k]: v } })));
      const rm = el('button', { class: 'danger ov-x', text: '×', title: `remove the ${k} override (back to the Thing's setting)`,
        onclick: guard(() => edit('remove override ' + k, (o) => { const q = { ...o.paint }; delete q[k]; return { ...o, paint: q }; })) });
      c.el.classList.add('override');
      const ctl = c.el.querySelector('.ctl');
      (ctl || c.el).append(rm);
      controls.push(c);
      ovBox.append(c.el);
    }

    const allKeys = paintKeys(ctx.defaults || {});
    if (!allKeys.includes('normalStrength')) allKeys.push('normalStrength');
    const addOv = el('select', { title: 'Pick a paint setting to change on this part only' }, [el('option', { value: '', text: '+ setting…' }),
      ...allKeys.filter((k) => !keys.includes(k)).map((k) => el('option', { value: k, text: paintLabel(k) }))]);
    addOv.addEventListener('change', guard(() => {
      const k = addOv.value;
      if (!k) return;
      const cur = store.thing.settings.paint || {};
      let v = cur[k] !== undefined ? cur[k] : ctx.defaults ? ctx.defaults[k] : undefined;
      if (v === undefined || v === null) {
        const spec = ctx.specs && ctx.specs[k];
        v = spec && Number.isFinite(spec.min) && Number.isFinite(spec.max) ? round((spec.min + spec.max) / 2, 3) : k === 'normalStrength' ? 0.6 : 0.5;
      }
      edit('add override ' + k, (o) => ({ ...o, enabled: true, paint: { ...o.paint, [k]: v } }));
    }));
    const clear = el('button', { text: 'clear', title: 'Remove this part\'s paint override', onclick: guard(() => {
      const ids = sel().map((p) => p.id);
      store.updateParts(ids, 'clear paint override', (p) => { delete p.paintOverride; });
      store.endGesture();
    }) });
    clear.disabled = !any;
    addOv.title += '. Settings added here replace the Thing\'s paint settings on this part; everything else stays as the Thing has it. Shows in a Full build.';

    body.append(
      on.el, tint.el, tintAmt.el, ovBox,
      el('div', { class: 'row buttons' }, [addOv, clear]),
    );
  }

  const structSig = () => JSON.stringify(sel().map((p) => [p.id, !!overrideOf(p), Object.keys((overrideOf(p) || {}).paint || {})]));
  const refresh = () => {
    const s2 = structSig();
    if (s2 !== sig) { sig = s2; rebuild(); }
    for (const c of controls) c.refresh();
  };
  refresh();
  return { el: root, refresh };
}

export { MIXED };
