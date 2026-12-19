// Reusable inspector controls. Each builder returns { el, refresh } where refresh() re-reads the
// value from the document (skipping the element that has keyboard focus, so typing is never
// clobbered).
//
// Sliders update IN PLACE while dragging (number box + readout only, plus an optional cheap
// `live` hook) and commit to the store once, on release ('change'). So a drag is one store
// update / one undo step / one rebuild, never one per mouse move.

import { el, guard, round } from './util.js';

let uid = 0;
export const nextCtlId = () => 'ctl' + ++uid;
export const focused = (e) => e && document.activeElement === e;
const fmt = (v) => (typeof v === 'number' ? String(round(v, 5)) : '');

/** Returned by shared getters when the selected items disagree. */
export const MIXED = Symbol('mixed');

/** Lengths in metres -> human units: 0.004 -> '4 mm', 0.02 -> '2.0 cm', 1.5 -> '1.50 m'. */
export function fmtLen(m) {
  if (typeof m !== 'number' || !Number.isFinite(m)) return '–';
  const a = Math.abs(m);
  if (a < 0.01) return `${round(m * 1000, a < 0.001 ? 2 : 1)} mm`;
  if (a < 1) return `${(m * 100).toFixed(a < 0.1 ? 1 : 0)} cm`;
  return `${m.toFixed(2)} m`;
}

export function row(label, ...controls) {
  return el('div', { class: 'row' }, [el('label', { class: 'lbl', text: label, title: label }), el('div', { class: 'ctl' }, controls)]);
}

/**
 * Number slider + number box.
 * opts: min, max, step, nullable (checkbox: unchecked = null / default), title,
 *       disp: { k, unit } (the number box shows value*k, e.g. metres shown as cm),
 *       readout: (v) => string (small text after the box, e.g. fmtLen),
 *       live: (v) => void (cheap in-place preview while dragging; never touches the store),
 *       nullLabel: tooltip of the nullable checkbox,
 *       autoBox: the nullable checkbox reads "auto" and is TICKED while the value is null (automatic);
 *                unticking it sets the slider's value.
 */
export function slider(label, get, set, opts = {}) {
  const { min = 0, max = 1, step = 0.01, nullable = false, title, disp = null, readout = null, live = null, autoBox = false } = opts;
  const k = disp && disp.k ? disp.k : 1;
  const range = el('input', { type: 'range', min, max, step });
  const num = el('input', { type: 'number', step: round(step * k, 6), class: 'num' });
  const ro = readout ? el('span', { class: 'readout muted' }) : null;
  const on = nullable ? el('input', { type: 'checkbox', title: opts.nullLabel || (autoBox ? 'ticked = automatic; untick to set your own value' : 'override (unchecked = default / auto)') }) : null;
  const onEl = on && autoBox ? el('label', { class: 'auto-box', title: on.title }, [on, el('span', { text: 'auto' })]) : on;
  const showNum = (v) => { if (!focused(num)) num.value = fmt(round(v * k, 6)); if (ro) ro.textContent = readout(v); };
  const commit = (v) => { if (Number.isFinite(v)) set(v, true); };
  range.addEventListener('input', guard(() => {
    const v = Number(range.value);
    showNum(v);
    if (live) live(v);
  }));
  range.addEventListener('change', guard(() => commit(Number(range.value))));
  num.addEventListener('change', guard(() => { if (num.value === '') return; commit(Number(num.value) / k); }));
  num.addEventListener('keydown', (e) => { if (e.key === 'Enter') num.blur(); e.stopPropagation(); });
  if (on) on.addEventListener('change', guard(() => {
    if (on.checked !== autoBox) commit(Number(range.value || min));
    else set(null, true);
  }));
  const refresh = () => {
    const v = get();
    const mixed = v === MIXED;
    const isNull = !mixed && (v === null || v === undefined);
    if (on) { on.indeterminate = mixed; on.checked = autoBox ? isNull && !mixed : !isNull && !mixed; range.disabled = isNull; num.disabled = isNull; }
    range.classList.toggle('mixed', mixed);
    num.placeholder = mixed ? 'mixed' : isNull ? (opts.nullText || 'auto') : '';
    if (mixed) { if (!focused(num)) num.value = ''; if (ro) ro.textContent = 'mixed'; return; }
    if (!isNull) {
      if (!focused(range)) range.value = String(v);
      showNum(v);
    } else {
      if (!focused(num)) num.value = '';
      if (ro) ro.textContent = opts.nullText || 'default';
    }
  };
  const lbl = label + (disp && disp.unit ? ` (${disp.unit})` : '');
  const r = row(lbl, ...(onEl ? [onEl] : []), range, num, ...(ro ? [ro] : []));
  if (title) r.title = title;
  return { el: r, refresh, range, num };
}

export function textInput(label, get, set, { list, title } = {}) {
  const inp = el('input', { type: 'text', list });
  inp.addEventListener('change', guard(() => set(inp.value)));
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); e.stopPropagation(); });
  const r = row(label, inp);
  if (title) r.title = title;
  return {
    el: r,
    input: inp,
    refresh: () => {
      const v = get();
      inp.placeholder = v === MIXED ? 'mixed' : '';
      if (!focused(inp)) inp.value = v === MIXED ? '' : v ?? '';
    },
  };
}

/** Colour picker: 'input' is a live in-place preview only; the store is written on 'change'. */
export function colorInput(label, get, set, { nullable = false, title, live = null, nullLabel } = {}) {
  const inp = el('input', { type: 'color' });
  const on = nullable ? el('input', { type: 'checkbox', title: nullLabel || 'use a colour (unchecked = none / auto)' }) : null;
  const tag = el('span', { class: 'mixed-tag', text: 'mixed' });
  if (live) inp.addEventListener('input', guard(() => live(inp.value)));
  inp.addEventListener('change', guard(() => set(inp.value, true)));
  if (on) on.addEventListener('change', guard(() => set(on.checked ? inp.value : null, true)));
  const refresh = () => {
    const v = get();
    const mixed = v === MIXED;
    tag.style.display = mixed ? '' : 'none';
    inp.classList.toggle('mixed', mixed);
    if (on) { on.indeterminate = mixed; on.checked = !mixed && v != null; inp.disabled = !mixed && v == null; }
    if (mixed && !focused(inp)) inp.value = '#7f7f7f'; // neutral swatch + "mixed" tag (black would read as a value)
    else if (!mixed && v && !focused(inp)) inp.value = /^#[0-9a-f]{6}$/i.test(v) ? v : '#888888';
  };
  const r = row(label, ...(on ? [on] : []), inp, tag);
  if (title) r.title = title;
  return { el: r, refresh };
}

/** options: array of values, or of { value, label }. */
export function selectInput(label, options, get, set, { title } = {}) {
  const mixedOpt = el('option', { value: '__mixed', text: '(mixed)', disabled: true });
  const opts = options.map((o) => (o && typeof o === 'object' ? o : { value: o, label: String(o) }));
  const s = el('select', {}, [mixedOpt, ...opts.map((o) => el('option', { value: String(o.value), text: o.label }))]);
  s.addEventListener('change', guard(() => { if (s.value !== '__mixed') set(s.value); }));
  const r = row(label, s);
  if (title) r.title = title;
  return {
    el: r,
    select: s,
    refresh: () => {
      const v = get();
      mixedOpt.hidden = v !== MIXED;
      if (!focused(s)) s.value = v === MIXED ? '__mixed' : String(v);
    },
  };
}

export function checkInput(label, get, set, { title } = {}) {
  const c = el('input', { type: 'checkbox' });
  c.addEventListener('change', guard(() => set(c.checked)));
  const r = row(label, c);
  if (title) r.title = title;
  return { el: r, refresh: () => { const v = get(); c.indeterminate = v === MIXED; c.checked = v !== MIXED && !!v; } };
}

export function vecInput(label, get, set, step = 0.01, n = 3) {
  const inputs = Array.from({ length: n }, (_, i) => {
    const inp = el('input', { type: 'number', step, class: n === 3 ? 'num3' : 'num2' });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); e.stopPropagation(); });
    inp.addEventListener('change', guard(() => {
      const v = get().slice();
      const x = Number(inp.value);
      if (!Number.isFinite(x)) return;
      v[i] = x;
      set(v);
    }));
    return inp;
  });
  return {
    el: row(label, ...inputs),
    refresh: () => { const v = get(); inputs.forEach((inp, i) => { if (!focused(inp)) inp.value = fmt(v[i]); }); },
  };
}

// ---- collapsible sections with remembered open/closed state ---------------------------------

const SECTIONS_KEY = 'meshcrusher.sections.v2'; // v2: every group starts closed
let sectionState = null;
function loadSections() {
  if (sectionState) return sectionState;
  try { sectionState = JSON.parse(localStorage.getItem(SECTIONS_KEY) || '{}') || {}; } catch { sectionState = {}; }
  return sectionState;
}
export function sectionOpen(key, dflt) {
  const s = loadSections();
  return key && typeof s[key] === 'boolean' ? s[key] : dflt;
}
export function rememberSection(key, open) {
  if (!key) return;
  const s = loadSections();
  s[key] = !!open;
  try { localStorage.setItem(SECTIONS_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}

/**
 * <details> section. key: remembers open/closed across rebuilds and reloads. extra: nodes placed
 * in the summary line (e.g. a count). onToggle(open) is called after the user opens / closes it.
 */
export function section(title, children, { open = false, key = null, extra = null, onToggle = null, cls = '' } = {}) {
  // tips (hintRow) are not laid out: they become the hover tooltip of the section's title
  const tips = children.filter((c) => c && c.dataset && c.dataset.tip).map((c) => c.dataset.tip);
  const sum = el('summary', {}, [el('span', { class: 'sum-title', text: title }), ...(extra ? [].concat(extra) : [])]);
  if (tips.length) sum.title = tips.join('\n\n');
  const d = el('details', { class: 'section' + (cls ? ' ' + cls : ''), open: sectionOpen(key, false) }, [ // every group starts closed; a group the user opened stays open
    sum,
    ...children.filter((c) => !(c && c.dataset && c.dataset.tip)),
  ]);
  if (key) d.dataset.section = key;
  d.addEventListener('toggle', () => { rememberSection(key, d.open); if (onToggle) onToggle(d.open); });
  return d;
}

/** A tip. section() shows it as the tooltip of its title instead of laying it out. */
export function hintRow(text, cls = '') {
  const d = el('div', { class: 'row hint' + (cls ? ' ' + cls : ''), hidden: true }, [el('span', { text })]);
  d.dataset.tip = text;
  return d;
}
