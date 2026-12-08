/* Tileable Art: the download panel (size, map, format) and the export itself. */
import { el, toast, slug, downloadBlob, formatBytes } from './dom.js';

const MAP_LABEL = { color: 'Colour', normal: 'Normal map', height: 'Height map' };
const FORMATS = [['png', 'PNG'], ['jpg', 'JPG'], ['webp', 'WebP']];
const SIZE_KEY = 'ta-export';

export class ExportPanel {
  /**
   * @param engine
   * @param {HTMLElement} root
   * @param {{ config: object, unlock: import('./unlock.js').Unlock, getName: () => string, onBusy?: (busy: boolean) => void }} opts
   */
  constructor(engine, root, opts) {
    this.engine = engine;
    this.cfg = opts.config;
    this.unlock = opts.unlock;
    this.getName = opts.getName;
    this.onBusy = opts.onBusy || (() => {});
    this.busy = false;
    this.abort = null;

    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(SIZE_KEY) || '{}') || {}; } catch { saved = {}; }
    this.wanted = this.cfg.exportSizes.includes(saved.size) ? saved.size : this.cfg.defaultExportSize;
    this.chosen = false;        // a size was picked by hand during this visit

    this.size = el('select', { 'aria-label': 'Output size' });
    this.map = el('select', { 'aria-label': 'Which map to download' },
      Object.entries(MAP_LABEL).map(([v, l]) => el('option', { value: v, text: l })));
    this.format = el('select', { 'aria-label': 'File format' }, FORMATS.map(([v, l]) => el('option', { value: v, text: l })));
    if (FORMATS.some(f => f[0] === saved.format)) this.format.value = saved.format;
    this.bit16 = el('input', { type: 'checkbox', id: 'ex-16' });
    this.bit16Row = el('div', { class: 'field wide toggle', hidden: true },
      el('label', { for: 'ex-16', text: '16-bit height', title: 'Smoother gradients for displacement. PNG only.' }),
      el('label', { class: 'switch' }, this.bit16, el('i')));
    this.button = el('button', { type: 'button', class: 'btn primary big' });
    this.bar = el('div');
    this.pbar = el('div', { class: 'pbar', hidden: true }, this.bar);
    this.note = el('div', { class: 'note', role: 'status' });
    this.plan = el('div', { class: 'note plan', hidden: true });

    root.textContent = '';
    root.append(
      el('div', { class: 'ph', text: 'Download' }),
      this.size,
      el('div', { class: 'row fill' }, this.map, this.format),
      this.bit16Row,
      this.button,
      this.pbar,
      this.note,
      this.plan);

    this.size.addEventListener('change', () => { this.wanted = +this.size.value; this.chosen = true; this._save(); this._label(); });
    this.map.addEventListener('change', () => this._label());
    this.format.addEventListener('change', () => { this._save(); this._label(); });
    this.button.addEventListener('click', () => this._go());
    this.unlock.onChange(() => this._sizes());
    this._sizes();
  }

  _save() {
    try { localStorage.setItem(SIZE_KEY, JSON.stringify({ size: this.wanted, format: this.format.value })); } catch { /* private mode */ }
  }

  /** Follow the map shown in the viewport. */
  setMap(map) {
    if (MAP_LABEL[map] && this.map.value !== map) { this.map.value = map; this._label(); }
  }

  /** (Re)build the size list. Sizes above the free limit stay selectable: choosing one leads to the unlock. */
  _sizes() {
    const u = this.unlock, max = u.maxSize, sizes = this.cfg.exportSizes;
    this.size.textContent = '';
    for (const s of sizes) {
      this.size.appendChild(el('option', {
        value: String(s),
        text: `${s} × ${s}${s === 4096 ? ' · 4K' : s === 8192 ? ' · 8K' : ''}${s > max ? ' · locked' : ''}`,
      }));
    }
    // Until someone picks a locked size on purpose, start them on the largest free one.
    let pick = this.wanted;
    if (pick > max && !this.chosen) pick = Math.max(...sizes.filter(s => s <= max), sizes[0]);
    this.size.value = String(pick);

    this.plan.textContent = '';
    this.plan.hidden = !u.active;
    if (u.active && u.unlocked) {
      this.plan.append('Every size is unlocked. ', el('button', { type: 'button', class: 'link', text: 'Show my key', onclick: () => u.showDialog() }));
    } else if (u.active) {
      this.plan.append(
        `Free up to ${u.freeMaxSize} px. `,
        el('button', { type: 'button', class: 'link', text: `Unlock 1K to 8K for ${u.price}`, onclick: () => u.showDialog() }),
        ' · ',
        el('button', { type: 'button', class: 'link', text: 'I have a key', onclick: () => u.showDialog() }));
    }
    this._label();
  }

  _label() {
    const size = +this.size.value, map = this.map.value, fmt = this.format.value;
    this.bit16Row.hidden = !(map === 'height' && fmt === 'png' && this.engine.caps.floatTargets);
    if (this.busy) return;
    if (size > this.unlock.maxSize) {
      this.button.textContent = `Unlock to download at ${size} px`;
      return;
    }
    const what = map === 'color' ? '' : map === 'normal' ? ' normal map' : ' height map';
    this.button.textContent = `Download${what} · ${size} px ${fmt.toUpperCase()}`;
  }

  async _go() {
    if (this.busy) { if (this.abort) this.abort.abort(); return; }
    const engine = this.engine;
    const size = +this.size.value, map = this.map.value, format = this.format.value;
    if (size > this.unlock.maxSize) { this.unlock.showDialog(); return; }
    if (!engine.active || !engine._display) { toast('There is nothing to download yet.'); return; }
    const bit16 = !this.bit16Row.hidden && this.bit16.checked;

    this.busy = true;
    this.abort = new AbortController();
    this.onBusy(true);
    this.button.textContent = 'Cancel';
    this.button.classList.remove('primary');
    this.pbar.hidden = false;
    this.bar.style.width = '0%';
    this.note.textContent = size >= 4096 ? 'Rendering. Large sizes can take a little while.' : 'Rendering…';
    const t0 = performance.now();
    try {
      const blob = await engine.exportBlob({
        size, map, format, bit16, signal: this.abort.signal,
        onProgress: (f) => { this.bar.style.width = (f * 100).toFixed(1) + '%'; },
      });
      const suffix = map === 'color' ? '' : '-' + map;
      const name = `${slug(this.getName())}-${size}${suffix}.${format}`;
      downloadBlob(blob, name);
      this.note.textContent = `${name} · ${formatBytes(blob.size)} · ${((performance.now() - t0) / 1000).toFixed(1)} s`;
    } catch (e) {
      if (e && e.name === 'AbortError') this.note.textContent = 'Cancelled.';
      else {
        console.error(e);
        this.note.textContent = (e && e.message) || 'The export failed. Try a smaller size.';
      }
    } finally {
      this.busy = false;
      this.abort = null;
      this.pbar.hidden = true;
      this.button.classList.add('primary');
      this._label();
      this.onBusy(false);
    }
  }
}
