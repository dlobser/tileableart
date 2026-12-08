/* Tileable Art: parameter controls, built from a generator's parameter schema (see app/dev/GENERATORS.md). */
import { el } from './dom.js';
import { normalizeStops, sampleStops } from '../engine/ramp.js';
import { rgbToHex, clamp } from '../engine/util.js';

let uid = 0;

const DICE = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="5" cy="5" r="1.2" fill="currentColor"/><circle cx="11" cy="5" r="1.2" fill="currentColor"/><circle cx="8" cy="8" r="1.2" fill="currentColor"/><circle cx="5" cy="11" r="1.2" fill="currentColor"/><circle cx="11" cy="11" r="1.2" fill="currentColor"/></svg>';
const SWAP = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2 5h11M10 2l3 3-3 3M14 11H3M6 8l-3 3 3 3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function decimalsOf(n) {
  const s = String(n);
  if (s.includes('e-')) return Math.min(6, +s.split('e-')[1]);
  const i = s.indexOf('.');
  return i < 0 ? 0 : Math.min(6, s.length - i - 1);
}

const randomSeed = () => 1 + Math.floor(Math.random() * 9998);

/** New values for every seed parameter. */
export function shuffledSeeds(schema) {
  const out = {};
  for (const p of schema || []) if (p.type === 'seed') out[p.id] = randomSeed();
  return out;
}

/** A nudge of every numeric / choice parameter around its current value (colours are left alone). */
export function mutatedValues(schema, current) {
  const out = {};
  for (const p of schema || []) {
    if (!p.id) continue;
    const cur = current[p.id];
    if (p.type === 'seed') out[p.id] = randomSeed();
    else if (p.type === 'range') {
      const span = p.max - p.min;
      let v = clamp((typeof cur === 'number' ? cur : p.default) + (Math.random() - 0.5) * span * 0.7, p.min, p.max);
      if (p.step) v = p.min + Math.round((v - p.min) / p.step) * p.step;
      out[p.id] = +clamp(v, p.min, p.max).toFixed(6);
    } else if (p.type === 'toggle') {
      if (Math.random() < 0.25) out[p.id] = !cur;
    } else if (p.type === 'select') {
      if (Math.random() < 0.25 && p.options && p.options.length) {
        const o = p.options[Math.floor(Math.random() * p.options.length)];
        out[p.id] = (o && typeof o === 'object') ? o.value : o;
      }
    }
  }
  return out;
}

export class ParamPanel {
  /**
   * @param {HTMLElement} root
   * @param {{ onChange: (id: string, value: any, opts: { interactive: boolean }) => void,
   *           getValues: () => object, getDefault?: (id: string) => any }} opts
   */
  constructor(root, opts) {
    this.root = root;
    this.onChange = opts.onChange;
    this.getValues = opts.getValues;
    this.getDefault = opts.getDefault || (() => undefined);
    this.schema = [];
    this.rows = [];
  }

  build(schema) {
    this.schema = schema || [];
    this.rows = [];
    this.root.textContent = '';
    for (const p of this.schema) {
      const row = this._row(p);
      if (!row) continue;
      row.param = p;
      this.rows.push(row);
      this.root.appendChild(row.node);
    }
    this.sync();
  }

  /** Push the current values into the controls (after a preset, reset or shuffle). */
  sync() {
    const vals = this.getValues() || {};
    for (const r of this.rows) if (r.set && r.param.id in vals) r.set(vals[r.param.id]);
    this.refresh();
  }

  /** Apply `show` predicates. A hidden group hides its parameters; an empty group hides its heading. */
  refresh() {
    const vals = this.getValues() || {};
    let group = null, groupOff = false, any = false;
    const close = () => { if (group) group.node.hidden = groupOff || !any; };
    for (const r of this.rows) {
      let visible = true;
      if (typeof r.param.show === 'function') { try { visible = !!r.param.show(vals); } catch { visible = true; } }
      if (r.param.type === 'group') {
        close();
        group = r; groupOff = !visible; any = false;
      } else {
        const on = visible && !groupOff;
        r.node.hidden = !on;
        if (on) any = true;
      }
    }
    close();
  }

  _emit(p, value, interactive) {
    this.onChange(p.id, value, { interactive });
    this.refresh();
  }

  _default(p) {
    const d = this.getDefault(p.id);
    return d === undefined ? p.default : d;
  }

  _row(p) {
    switch (p.type) {
      case 'group': return { node: el('div', { class: 'ph', text: p.label || '' }) };
      case 'range': return this._range(p);
      case 'select': return this._select(p);
      case 'toggle': return this._toggle(p);
      case 'color': return this._color(p);
      case 'gradient': return this._gradient(p);
      case 'seed': return this._seed(p);
      default: return null;
    }
  }

  _label(p, id, onReset) {
    const label = el('label', { for: id, text: p.label || p.id, title: p.hint ? p.hint + ' (double-click to reset)' : 'Double-click to reset' });
    if (onReset) label.addEventListener('dblclick', (e) => { e.preventDefault(); onReset(); });
    return label;
  }

  _range(p) {
    const id = 'c' + (++uid);
    const min = +p.min, max = +p.max;
    const step = p.step ? +p.step : 0;
    const dec = step ? Math.max(decimalsOf(step), decimalsOf(min)) : (max - min > 20 ? 1 : 2);
    const snap = (v) => {
      v = clamp(v, min, max);
      if (step) v = min + Math.round((v - min) / step) * step;
      return +clamp(v, min, max).toFixed(6);
    };
    const slider = el('input', { type: 'range', id, min, max, step: step || 'any' });
    const num = el('input', { class: 'num', type: 'text', inputmode: 'decimal', spellcheck: 'false', autocomplete: 'off', 'aria-label': (p.label || p.id) + ' value' });
    const show = (v) => { slider.value = v; num.value = Number(v).toFixed(dec); };
    const commit = (v, interactive) => { v = snap(v); show(v); this._emit(p, v, interactive); };
    slider.addEventListener('input', () => { const v = snap(+slider.value); num.value = v.toFixed(dec); this._emit(p, v, true); });
    num.addEventListener('change', () => {
      const v = parseFloat(num.value.replace(',', '.'));
      if (Number.isFinite(v)) commit(v, false); else show(this.getValues()[p.id]);
    });
    num.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const d = (step || (max - min) / 100) * (e.shiftKey ? 10 : 1) * (e.key === 'ArrowUp' ? 1 : -1);
      commit((parseFloat(num.value) || 0) + d, true);
    });
    num.addEventListener('focus', () => num.select());
    const node = el('div', { class: 'field' }, this._label(p, id, () => commit(this._default(p), false)), slider, num);
    return { node, set: (v) => show(typeof v === 'number' ? v : +v || 0) };
  }

  _select(p) {
    const id = 'c' + (++uid);
    const opts = (p.options || []).map(o => (o && typeof o === 'object') ? o : { value: o, label: String(o) });
    const sel = el('select', { id }, opts.map((o, i) => el('option', { value: String(i), text: o.label ?? String(o.value) })));
    sel.addEventListener('change', () => this._emit(p, opts[+sel.value].value, false));
    const set = (v) => { sel.value = String(Math.max(0, opts.findIndex(o => o.value === v))); };
    const node = el('div', { class: 'field wide' }, this._label(p, id, () => { const d = this._default(p); set(d); this._emit(p, d, false); }), sel);
    return { node, set };
  }

  _toggle(p) {
    const id = 'c' + (++uid);
    const input = el('input', { type: 'checkbox', id });
    input.addEventListener('change', () => this._emit(p, input.checked, false));
    const node = el('div', { class: 'field wide toggle' },
      el('label', { for: id, text: p.label || p.id, title: p.hint || null }),
      el('label', { class: 'switch' }, input, el('i')));
    return { node, set: (v) => { input.checked = !!v; } };
  }

  _color(p) {
    const id = 'c' + (++uid);
    const pick = el('input', { type: 'color', id });
    const hex = el('input', { class: 'hex', type: 'text', maxlength: '7', spellcheck: 'false', autocomplete: 'off', 'aria-label': (p.label || p.id) + ' hex value' });
    const norm = (v) => {
      let s = String(v || '').trim().replace('#', '');
      if (/^[0-9a-f]{3}$/i.test(s)) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
      return /^[0-9a-f]{6}$/i.test(s) ? '#' + s.toLowerCase() : null;
    };
    const show = (v) => { const n = norm(Array.isArray(v) ? rgbToHex(v) : v) || '#000000'; pick.value = n; hex.value = n; };
    pick.addEventListener('input', () => { hex.value = pick.value; this._emit(p, pick.value, true); });
    pick.addEventListener('change', () => this._emit(p, pick.value, false));
    hex.addEventListener('change', () => {
      const n = norm(hex.value);
      if (n) { show(n); this._emit(p, n, false); } else show(this.getValues()[p.id]);
    });
    const node = el('div', { class: 'field wide' },
      this._label(p, id, () => { const d = this._default(p); show(d); this._emit(p, d, false); }),
      el('div', { class: 'color' }, pick, hex));
    return { node, set: show };
  }

  _seed(p) {
    const id = 'c' + (++uid);
    const num = el('input', { class: 'num seed', id, type: 'text', inputmode: 'numeric', spellcheck: 'false', autocomplete: 'off' });
    const dice = el('button', { type: 'button', class: 'btn icon', title: 'New random variation', 'aria-label': 'New random ' + (p.label || 'seed'), html: DICE });
    const show = (v) => { num.value = String(Math.round(+v || 0)); };
    num.addEventListener('change', () => {
      const v = parseInt(num.value, 10);
      if (Number.isFinite(v)) { show(v); this._emit(p, v, false); } else show(this.getValues()[p.id]);
    });
    num.addEventListener('focus', () => num.select());
    dice.addEventListener('click', () => { const v = randomSeed(); show(v); this._emit(p, v, false); });
    const node = el('div', { class: 'field seed' }, this._label(p, id, null), num, dice);
    return { node, set: show };
  }

  _gradient(p) {
    const editor = new GradientEditor(p, (value, interactive) => this._emit(p, value, interactive));
    const reset = () => { const d = this._default(p); editor.set(d); this._emit(p, editor.value(), false); };
    const label = el('label', { text: p.label || p.id, title: (p.hint ? p.hint + '. ' : '') + 'Click the bar to add a colour, click a stop to change it, drag it away to remove it. Double-click here to reset.' });
    label.addEventListener('dblclick', reset);
    const reverse = el('button', { type: 'button', class: 'btn icon ghost', title: 'Reverse the gradient', 'aria-label': 'Reverse the gradient', html: SWAP });
    reverse.addEventListener('click', () => editor.reverse());
    const node = el('div', { class: 'field-block' }, el('div', { class: 'field-head' }, label, reverse), editor.node);
    return { node, set: (v) => editor.set(v) };
  }
}

/** Gradient editor: a colour bar with draggable stops. Value format: [[t, '#rrggbb'], ...]. */
class GradientEditor {
  constructor(p, onChange) {
    this.onChange = onChange;
    this.stops = [];
    this.handles = new Map();     // stop -> element
    this.byHandle = new WeakMap();
    this.pickTarget = null;
    this.bar = el('div', { class: 'grad-bar' });
    this.track = el('div', { class: 'grad-track' });
    this.picker = el('input', { type: 'color', class: 'grad-picker', tabIndex: -1, 'aria-hidden': 'true' });
    this.node = el('div', { class: 'grad' }, this.bar, this.track, this.picker);

    this.picker.addEventListener('input', () => {
      if (!this.pickTarget) return;
      this.pickTarget.c = this.picker.value;
      this._paint();
      this._changed(true);
    });
    this.picker.addEventListener('change', () => this._changed(false));
    this.node.addEventListener('pointerdown', (e) => this._down(e));
    this.track.addEventListener('keydown', (e) => this._key(e));
    this.track.addEventListener('click', (e) => {
      const stop = this.byHandle.get(e.target);
      if (stop && e.detail === 0) this._openPicker(stop);       // keyboard activation only
    });
  }

  set(value) {
    this.stops = normalizeStops(value).map(s => ({ t: clamp(s.t, 0, 1), c: rgbToHex(s.c) }));
    this.track.textContent = '';
    this.handles.clear();
    for (const s of this.stops) this._addHandle(s);
    this._paint();
  }

  value() {
    return this.stops.filter(s => !s.removing).sort((a, b) => a.t - b.t).map(s => [Math.round(s.t * 1000) / 1000, s.c]);
  }

  reverse() {
    for (const s of this.stops) s.t = 1 - s.t;
    this._paint();
    this._changed(false);
  }

  _changed(interactive) { this.onChange(this.value(), interactive); }

  _addHandle(stop) {
    const h = el('button', { type: 'button', class: 'grad-stop', 'aria-label': 'Colour stop. Enter to change the colour, Delete to remove, arrows to move.' });
    this.handles.set(stop, h);
    this.byHandle.set(h, stop);
    this.track.appendChild(h);
    return h;
  }

  _paint() {
    const live = normalizeStops(this.value());
    const parts = [];
    const n = 24;
    for (let i = 0; i <= n; i++) {
      const c = sampleStops(live, i / n);
      parts.push(`rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)}) calc(9px + (100% - 18px) * ${(i / n).toFixed(4)})`);
    }
    this.bar.style.background = `linear-gradient(to right, ${parts.join(', ')})`;
    for (const [stop, h] of this.handles) {
      h.style.left = (stop.t * 100) + '%';
      h.style.background = stop.c;
      h.classList.toggle('removing', !!stop.removing);
    }
  }

  _remove(stop) {
    const h = this.handles.get(stop);
    if (h) h.remove();
    this.handles.delete(stop);
    this.stops = this.stops.filter(s => s !== stop);
    if (this.pickTarget === stop) this.pickTarget = null;
    this._paint();
  }

  _openPicker(stop) {
    this.pickTarget = stop;
    this.picker.value = stop.c;
    this.picker.style.left = `calc(9px + (100% - 18px) * ${stop.t.toFixed(4)})`;
    try {
      if (this.picker.showPicker) { this.picker.showPicker(); return; }
    } catch { /* fall through */ }
    this.picker.click();
  }

  _down(e) {
    if (e.button !== 0 || e.target === this.picker) return;
    const rect = this.track.getBoundingClientRect();
    const tAt = x => clamp((x - rect.left) / rect.width, 0, 1);
    let stop = this.byHandle.get(e.target);
    let added = false;
    if (!stop) {
      const t = tAt(e.clientX);
      stop = { t, c: rgbToHex(sampleStops(normalizeStops(this.value()), t)) };
      this.stops.push(stop);
      this._addHandle(stop);
      this._paint();
      this._changed(true);
      added = true;
    }
    const handle = this.handles.get(stop);
    handle.focus({ preventScroll: true });
    e.preventDefault();
    const node = this.node;
    try { node.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    const sx = e.clientX, sy = e.clientY;
    let moved = false;
    const move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
      moved = true;
      stop.t = tAt(ev.clientX);
      stop.removing = this.stops.length > 2 && Math.abs(ev.clientY - (rect.top + rect.height / 2)) > 36;
      this._paint();
      this._changed(true);
    };
    const up = () => {
      try { node.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', up);
      node.removeEventListener('pointercancel', up);
      if (stop.removing) { this._remove(stop); this._changed(false); }
      else if (!moved && !added) this._openPicker(stop);
      else this._changed(false);
    };
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', up);
    node.addEventListener('pointercancel', up);
  }

  _key(e) {
    const stop = this.byHandle.get(e.target);
    if (!stop) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.stops.length > 2) {
      e.preventDefault();
      this._remove(stop);
      this._changed(false);
      const next = this.track.querySelector('.grad-stop');
      if (next) next.focus();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      stop.t = clamp(stop.t + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.05 : 0.01), 0, 1);
      this._paint();
      this._changed(true);
    }
  }
}
