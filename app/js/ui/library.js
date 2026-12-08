/* Tileable Art: the texture library and the "from your image" technique picker, with thumbnails.
 *
 * Procedural presets show stored pictures from app/thumbs/ (made by `node app/dev/thumbs.mjs`), as plain <img>s
 * with their average colour as a placeholder, so they appear at once. A preset without an up-to-date stored
 * picture (new, edited since the last build, or failed to build), a picture that fails to load, and every image
 * technique (they depend on the visitor's own picture) is rendered live by the engine when it scrolls into view.
 */
import { el, delay } from './dom.js';
import { allPresets, CATEGORIES } from '../generators/index.js';
import { staticThumb, THUMB_SIZE } from './static-thumbs.js';

export const THUMB = (window.devicePixelRatio || 1) > 1.25 ? 224 : 160;

/** Renders thumbnails one at a time, visible ones first, and shares the result between canvases. */
export class Thumbs {
  constructor(engine) {
    this.engine = engine;
    this.records = new Map();       // key -> { entry, canvases:Set, painted, state, version }
    this.queue = [];
    this.running = false;
    this.lastDraft = 0;
    this.byCanvas = new WeakMap();
    this.io = new IntersectionObserver((items) => this._seen(items), { rootMargin: '160px' });
    engine.on('render', (r) => { if (r.quality === 'draft') this.lastDraft = performance.now(); });
  }

  /**
   * The entry's thumbnail: its stored picture as an <img> when there is an up-to-date one, otherwise a canvas
   * drawn live once it has scrolled into view. A stored picture that fails to load is swapped for a live canvas.
   */
  node(entry) {
    const st = entry.def.kind === 'image' ? null : staticThumb(entry);
    if (!st) return this.canvas(entry);
    const img = el('img', { src: st.url, alt: '', width: THUMB_SIZE, height: THUMB_SIZE, loading: 'lazy', decoding: 'async', draggable: 'false' });
    img.style.backgroundColor = st.color;
    img.addEventListener('error', () => {
      if (!img.isConnected) return;
      img.replaceWith(this.canvas(entry));
    }, { once: true });
    return img;
  }

  /** A canvas that shows the entry's thumbnail once it has scrolled into view (always drawn live). */
  canvas(entry) {
    const c = el('canvas', { width: THUMB, height: THUMB });
    let rec = this.records.get(entry.key);
    if (!rec) {
      rec = { entry, canvases: new Set(), painted: null, state: 'idle', version: 0 };
      this.records.set(entry.key, rec);
    }
    rec.canvases.add(c);
    this.byCanvas.set(c, rec);
    this.io.observe(c);
    return c;
  }

  clear() {
    this.io.disconnect();
    this.records.clear();
    this.queue.length = 0;
  }

  /** Forget the pictures of the matching entries (their input changed) and redraw the visible ones. */
  invalidate(match) {
    for (const rec of this.records.values()) {
      if (!match(rec.entry)) continue;
      rec.version++;
      rec.painted = null;
      if (rec.state !== 'rendering') rec.state = 'idle';
      for (const c of rec.canvases) { c._painted = false; c.classList.remove('ready'); }
      this._want(rec);
    }
    this._run();
  }

  _seen(items) {
    for (const it of items) {
      const c = it.target, rec = this.byCanvas.get(c);
      c._visible = it.isIntersecting;
      if (!rec || !it.isIntersecting || c._painted) continue;
      if (rec.painted) this._copy(rec, c); else this._want(rec);
    }
    this._run();
  }

  _visible(rec) {
    for (const c of rec.canvases) if (c._visible) return true;
    return false;
  }

  _want(rec) {
    if (rec.state === 'idle' && this._visible(rec)) {
      rec.state = 'queued';
      // image techniques first: someone just dropped a picture and is waiting for them
      if (rec.entry.def.kind === 'image') this.queue.unshift(rec); else this.queue.push(rec);
    }
  }

  _copy(rec, c) {
    const cx = c.getContext('2d');
    cx.drawImage(rec.painted, 0, 0, c.width, c.height);
    c._painted = true;
    c.classList.add('ready');
  }

  _next() {
    while (this.queue.length) {
      const rec = this.queue.shift();
      if (rec.state !== 'queued') continue;
      if (!this._visible(rec)) { rec.state = 'idle'; continue; }
      return rec;
    }
    return null;
  }

  /** The next few in line start compiling their shaders now, side by side, while the current one is drawn. */
  _warmAhead(count = 4) {
    if (!this.engine.warmThumb) return;
    let n = 0;
    for (const r of this.queue) {
      if (n >= count) break;
      if (r.state !== 'queued' || !this._visible(r)) continue;
      n++;
      if (r.warmed === r.version) continue;
      r.warmed = r.version;
      this.engine.warmThumb(r.entry.def.id, r.entry.preset.params || {});
    }
  }

  async _run() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        // stay out of the way of exports and of someone dragging a slider
        while (this.engine.exporting || performance.now() - this.lastDraft < 320) await delay(140);
        const rec = this._next();
        if (!rec) break;
        this._warmAhead();
        rec.state = 'rendering';
        const version = rec.version;
        const { def, preset } = rec.entry;
        let img = null, failed = false;
        try {
          img = await this.engine.renderThumb(def.id, preset.params || {}, preset.post || {}, THUMB);
        } catch (e) {
          failed = true;
          console.warn(`Thumbnail failed: ${rec.entry.key}`, e);
        }
        if (rec.version !== version) { rec.state = 'idle'; this._want(rec); continue; }
        if (failed) { rec.state = 'error'; for (const c of rec.canvases) c.classList.add('failed'); continue; }
        if (!img) { rec.state = 'idle'; continue; }          // needs an image and there is none
        let first = null;
        for (const c of rec.canvases) {
          if (!first) {
            c.getContext('2d').putImageData(img, 0, 0);
            c._painted = true;
            c.classList.add('ready');
            first = c;
          } else if (c._visible) {
            rec.painted = first;
            this._copy(rec, c);
          }
        }
        rec.painted = first;
        rec.state = 'done';
        await delay(0);
      }
    } finally {
      this.running = false;
    }
  }
}

export class Library {
  /**
   * @param engine
   * @param {Thumbs} thumbs
   * @param {{ techniques: HTMLElement, rail: HTMLElement, chips: HTMLElement, search: HTMLInputElement,
   *           showcase: HTMLElement, onPick: (entry, from: 'rail'|'showcase'|'technique') => void }} ui
   */
  constructor(engine, thumbs, ui) {
    this.engine = engine;
    this.thumbs = thumbs;
    this.ui = ui;
    this.entries = [];
    this.category = 'all';
    this.query = '';
    this.currentKey = null;
    this.buttons = new Map();      // key -> [button, ...]
    if (ui.search) ui.search.addEventListener('input', () => { this.query = ui.search.value.trim().toLowerCase(); this._filter(); });
  }

  /** Every entry: presets of every generator; a generator without presets gets one default entry. */
  _collect() {
    const out = allPresets(this.engine);
    for (const def of this.engine.defs.values()) {
      if (def.presets.length) continue;
      out.push({ key: def.id + ':default', def, preset: { name: def.name, params: {} }, name: def.name, category: def.kind === 'image' ? 'Image' : (def.category || 'Abstract') });
    }
    return out;
  }

  build() {
    this.thumbs.clear();
    this.buttons.clear();
    this.entries = this._collect();
    const procedural = this.entries.filter(e => e.def.kind !== 'image');
    const cats = [...CATEGORIES];
    for (const e of procedural) if (!cats.includes(e.category)) cats.push(e.category);
    this.groups = cats.map(name => ({ name, entries: procedural.filter(e => e.category === name) })).filter(g => g.entries.length);

    // --- rail: category chips + compact swatches
    const { chips, rail, techniques, showcase } = this.ui;
    chips.textContent = '';
    const chip = (id, label) => el('button', { type: 'button', class: 'chip' + (this.category === id ? ' on' : ''), dataset: { cat: id }, text: label, onclick: () => this.setCategory(id) });
    chips.appendChild(chip('all', 'All'));
    for (const g of this.groups) chips.appendChild(chip(g.name, g.name));

    rail.textContent = '';
    for (const g of this.groups) {
      rail.appendChild(el('div', { class: 'lib-group', dataset: { cat: g.name } },
        el('div', { class: 'ph' }, g.name, el('span', { text: String(g.entries.length) })),
        el('div', { class: 'swatches' }, g.entries.map(e => this._swatch(e, 'rail')))));
    }
    this.empty = el('div', { class: 'note', hidden: true, text: 'Nothing matches. Try a different word.' });
    rail.appendChild(this.empty);

    // --- techniques: one group per image generator
    techniques.textContent = '';
    const imageDefs = [...this.engine.defs.values()].filter(d => d.kind === 'image');
    for (const def of imageDefs) {
      const list = this.entries.filter(e => e.def === def);
      techniques.appendChild(el('div', { class: 'lib-group' },
        el('div', { class: 'ph', title: def.description || null }, def.name),
        el('div', { class: 'swatches' }, list.map(e => this._swatch(e, 'technique')))));
    }

    // --- showcase below the studio: bigger tiles, grouped by category
    if (showcase) {
      showcase.textContent = '';
      for (const g of this.groups) {
        showcase.appendChild(el('div', { class: 'shelf' },
          el('h3', { class: 'shelf-title' }, g.name, el('span', { text: `${g.entries.length} preset${g.entries.length === 1 ? '' : 's'}` })),
          el('div', { class: 'shelf-grid' }, g.entries.map(e => this._tile(e)))));
      }
    }
    this._filter();
    this.setCurrent(this.currentKey);
  }

  get imageEntries() { return this.entries.filter(e => e.def.kind === 'image'); }
  get proceduralEntries() { return this.entries.filter(e => e.def.kind !== 'image'); }

  find(key) { return this.entries.find(e => e.key === key) || null; }

  /** Entry for a generator id and an optional preset name (case-insensitive, partial). */
  lookup(genId, presetName) {
    const list = this.entries.filter(e => e.def.id === genId);
    if (!list.length) return null;
    if (!presetName) return list[0];
    const q = String(presetName).toLowerCase();
    return list.find(e => e.name.toLowerCase() === q) || list.find(e => e.name.toLowerCase().includes(q)) || null;
  }

  _register(key, node) {
    if (!this.buttons.has(key)) this.buttons.set(key, []);
    this.buttons.get(key).push(node);
    return node;
  }

  _swatch(entry, from) {
    return this._register(entry.key, el('button', {
      type: 'button', class: 'swatch', title: entry.name + (entry.def.kind === 'image' ? '' : ' · ' + entry.def.name),
      dataset: { key: entry.key }, onclick: () => this.ui.onPick(entry, from),
    }, this.thumbs.node(entry), el('div', { text: entry.name })));
  }

  _tile(entry) {
    return this._register(entry.key, el('button', {
      type: 'button', class: 'tile', dataset: { key: entry.key }, onclick: () => this.ui.onPick(entry, 'showcase'),
    }, this.thumbs.node(entry), el('span', { text: entry.name })));
  }

  setCategory(id) {
    this.category = id;
    for (const c of this.ui.chips.children) c.classList.toggle('on', c.dataset.cat === id);
    this._filter();
    this.ui.rail.scrollTop = 0;
  }

  setCurrent(key) {
    if (this.currentKey && this.buttons.has(this.currentKey)) for (const b of this.buttons.get(this.currentKey)) b.classList.remove('sel');
    this.currentKey = key;
    if (key && this.buttons.has(key)) for (const b of this.buttons.get(key)) b.classList.add('sel');
  }

  _filter() {
    const q = this.query;
    let shown = 0;
    for (const group of this.ui.rail.querySelectorAll('.lib-group')) {
      const catOk = this.category === 'all' || group.dataset.cat === this.category;
      let any = false;
      for (const b of group.querySelectorAll('.swatch')) {
        const e = this.find(b.dataset.key);
        const ok = catOk && (!q || e.name.toLowerCase().includes(q) || e.category.toLowerCase().includes(q) || e.def.name.toLowerCase().includes(q));
        b.hidden = !ok;
        if (ok) { any = true; shown++; }
      }
      group.hidden = !any;
    }
    if (this.empty) this.empty.hidden = shown > 0;
  }

  /** The source image (or its settings) changed: redraw the technique thumbnails. */
  sourceChanged() {
    this.thumbs.invalidate(e => e.def.kind === 'image');
  }
}
