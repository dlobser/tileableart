// Touch-up paint tool: brush settings + the floating panel in the viewport. The viewport does
// the raycasting / live dabs; main.js commits strokes into thing.touchups and refreshes the
// texture (fast path: paintTouchups on the last build; fallback: a cached rebuild).

import { el, guard, round, clamp } from './util.js';

export const MIN_RADIUS = 0.002, MAX_RADIUS = 1;

export class PaintTool {
  /**
   * @param {HTMLElement} container  element to put the floating panel in (the viewport)
   * @param {import('./store.js').Store} store
   * @param {{ onToggle(on), undoStroke(), clearAll(), onChange() }} hooks
   */
  constructor(container, store, hooks = {}) {
    this.store = store;
    this.hooks = hooks;
    this.active = false;
    this.settings = { color: '#aa3322', radius: 0.03, opacity: 0.9, restrict: false };
    this._build(container);
  }

  _build(container) {
    const S = this.settings;
    this.colorInp = el('input', { type: 'color', value: S.color, title: 'Brush colour (Alt+click the model to pick a colour from the texture)' });
    this.colorInp.addEventListener('input', guard(() => this.setColor(this.colorInp.value)));
    this.radiusRange = el('input', { type: 'range', min: Math.log(MIN_RADIUS), max: Math.log(MAX_RADIUS), step: 0.01, title: 'Brush radius ([ and ] keys)' });
    this.radiusNum = el('input', { type: 'number', class: 'num', step: 0.001, min: MIN_RADIUS, max: MAX_RADIUS, title: 'Brush radius (m)' });
    this.radiusRange.addEventListener('input', guard(() => this.setRadius(Math.exp(Number(this.radiusRange.value)))));
    this.radiusNum.addEventListener('change', guard(() => { const v = Number(this.radiusNum.value); if (Number.isFinite(v) && v > 0) this.setRadius(v); }));
    this.opRange = el('input', { type: 'range', min: 0.05, max: 1, step: 0.01, title: 'Opacity' });
    this.opNum = el('span', { class: 'muted pt-op' });
    this.opRange.addEventListener('input', guard(() => { S.opacity = Number(this.opRange.value); this._sync(); }));
    this.restrictBox = el('input', { type: 'checkbox', title: 'Only paint on the mesh (output group) where the stroke starts' });
    this.restrictBox.addEventListener('change', guard(() => { S.restrict = this.restrictBox.checked; this._sync(); }));
    for (const inp of [this.radiusNum]) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); e.stopPropagation(); });
    this.countEl = el('span', { class: 'pt-count' });
    this.panel = el('div', { class: 'paint-panel', hidden: true }, [
      el('div', { class: 'pt-title' }, [el('b', { text: 'Paint touch-up' }), el('button', { text: 'Done', title: 'Leave paint mode (P / Esc)', onclick: () => this.hooks.onToggle && this.hooks.onToggle(false) })]),
      el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'colour' }), el('div', { class: 'ctl' }, [this.colorInp, el('span', { class: 'muted', text: 'Alt+click = pick' })])]),
      el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'radius m' }), el('div', { class: 'ctl' }, [this.radiusRange, this.radiusNum])]),
      el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'opacity' }), el('div', { class: 'ctl' }, [this.opRange, this.opNum])]),
      el('div', { class: 'row' }, [el('label', {}, [this.restrictBox, ' restrict to clicked mesh'])]),
      el('div', { class: 'row buttons' }, [
        this.countEl,
        el('button', { text: 'Undo stroke', title: 'Remove the last touch-up stroke', onclick: () => this.hooks.undoStroke && this.hooks.undoStroke() }),
        el('button', { class: 'danger', text: 'Clear all', title: 'Remove every touch-up', onclick: () => this.hooks.clearAll && this.hooks.clearAll() }),
      ]),
      el('div', { class: 'hint pt-hint', text: 'Left-drag on the model paints · left-drag off the model orbits · right-drag pans · wheel zooms · [ ] radius' }),
    ]);
    container.append(this.panel);
    this._sync();
  }

  _sync() {
    const S = this.settings;
    if (document.activeElement !== this.colorInp) this.colorInp.value = S.color;
    this.radiusRange.value = String(Math.log(S.radius));
    if (document.activeElement !== this.radiusNum) this.radiusNum.value = String(round(S.radius, 4));
    this.opRange.value = String(S.opacity);
    this.opNum.textContent = Math.round(S.opacity * 100) + '%';
    this.restrictBox.checked = !!S.restrict;
    this.refreshCount();
    if (this.hooks.onChange) this.hooks.onChange();
  }

  refreshCount() {
    const n = (this.store.thing.touchups || []).length;
    this.countEl.textContent = `${n} touch-up${n === 1 ? '' : 's'}`;
  }

  setColor(hex) {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
    this.settings.color = hex.toLowerCase();
    this._sync();
  }

  setRadius(r) {
    this.settings.radius = clamp(round(r, 5), MIN_RADIUS, MAX_RADIUS);
    this._sync();
  }

  scaleRadius(k) { this.setRadius(this.settings.radius * k); }

  setActive(on) {
    this.active = !!on;
    this.panel.hidden = !this.active;
    this._sync();
  }
}
