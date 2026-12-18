// Library browser: pick a generator, tweak its params (null default = random unless pinned),
// choose a seed, then Generate (replace document) or Add to scene (append parts).

import { el, log, guard, clone } from './util.js';

export class LibraryPanel {
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    this.hooks = hooks; // { afterGenerate() }
    this.lib = null;
    this.gens = [];
    this.current = null;
    this.values = {};   // genId -> { key: value }
    this.pinned = {};   // genId -> { key: bool }
    this.seed = Math.floor(Math.random() * 100000);
    this.container.innerHTML = '';
    this.container.append(el('div', { class: 'hint', text: 'Loading library…' }));
  }

  setLibrary(lib) {
    this.lib = lib;
    this.container.innerHTML = '';
    if (!lib || typeof lib.listGenerators !== 'function') {
      this.container.append(el('div', { class: 'hint', text: 'Library (src/library/index.js) is not available. You can still draw parts by hand in the sketch pad.' }));
      return;
    }
    try {
      this.gens = lib.listGenerators() || [];
    } catch (e) {
      this.container.append(el('div', { class: 'hint error', text: 'listGenerators() failed: ' + e.message }));
      return;
    }
    if (!this.gens.length) {
      this.container.append(el('div', { class: 'hint', text: 'No generators registered.' }));
      return;
    }
    const byCat = new Map();
    for (const g of this.gens) {
      const c = g.category || 'misc';
      if (!byCat.has(c)) byCat.set(c, []);
      byCat.get(c).push(g);
    }
    this.genSel = el('select', { class: 'gen-select', onchange: (e) => this.pick(e.target.value) },
      [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([cat, gs]) =>
        el('optgroup', { label: cat }, gs.map((g) => el('option', { value: g.id, text: g.name || g.id })))));
    this.seedInput = el('input', { type: 'number', class: 'num', value: this.seed, step: 1, onchange: (e) => { this.seed = Math.floor(Number(e.target.value) || 0); } });
    this.seedInput.addEventListener('keydown', (e) => e.stopPropagation());
    this.paramBox = el('div', { class: 'params' });
    this.offsetInput = el('input', { type: 'number', class: 'num', value: 0, step: 0.1, title: 'X offset (m) for Add to scene' });
    this.sepGroups = el('input', { type: 'checkbox', checked: true, title: 'prefix the added groups so they become separate meshes' });
    this.container.append(
      this.genSel,
      this.paramBox,
      el('div', { class: 'row' }, [
        el('label', { class: 'lbl', text: 'seed' }),
        el('div', { class: 'ctl' }, [
          this.seedInput,
          el('button', { text: 'dice', title: 'random seed', onclick: () => this.dice() }),
          el('button', { text: 'dice+gen', title: 'random seed and generate', onclick: () => { this.dice(); this.generate(); } }),
          el('button', { text: 'link', title: 'copy a link that opens this generator with this seed', onclick: () => navigator.clipboard.writeText(this.link()).then(() => log('link copied: ' + this.link(), 'ok'), () => log(this.link(), 'ok')) }),
        ]),
      ]),
      el('div', { class: 'row buttons' }, [
        el('button', { class: 'primary', text: 'Generate', title: 'Replace the document with a new thing', onclick: () => this.generate() }),
        el('button', { text: 'Add to scene', title: 'Append the generated parts to the document', onclick: () => this.addToScene() }),
      ]),
      el('div', { class: 'row' }, [
        el('label', { class: 'lbl', text: 'add offset x' }),
        el('div', { class: 'ctl' }, [this.offsetInput, el('label', {}, [this.sepGroups, ' own groups'])]),
      ]),
    );
    this.pick(this.gens[0].id);
  }

  dice() {
    this.seed = Math.floor(Math.random() * 100000);
    if (this.seedInput) this.seedInput.value = this.seed;
  }

  pick(id) {
    const g = this.gens.find((x) => x.id === id);
    if (!g) return;
    this.current = g;
    if (this.genSel) this.genSel.value = id;
    const vals = (this.values[id] ||= {});
    const pins = (this.pinned[id] ||= {});
    const box = this.paramBox;
    box.innerHTML = '';
    const params = g.params || {};
    for (const [key, spec0] of Object.entries(params)) {
      const spec = spec0 || {};
      const isRandom = spec.default === null || spec.default === undefined;
      if (!(key in vals)) vals[key] = isRandom ? null : spec.default;
      if (!(key in pins)) pins[key] = !isRandom;
      const label = el('label', { class: 'lbl', text: spec.label || key, title: spec.description || key });
      let ctl;
      const pin = isRandom ? el('input', { type: 'checkbox', checked: pins[key], title: 'pin a value (unchecked = random from seed)' }) : null;
      if (spec.type === 'number') {
        const min = spec.min ?? 0, max = spec.max ?? Math.max(1, (spec.default ?? 1) * 2), step = spec.step ?? (max - min) / 100;
        const start = vals[key] ?? (min + max) / 2;
        const range = el('input', { type: 'range', min, max, step, value: start });
        const num = el('input', { type: 'number', class: 'num', min, max, step, value: start });
        num.addEventListener('keydown', (e) => e.stopPropagation());
        const setV = (v) => { if (Number.isFinite(v)) { vals[key] = v; if (pin) { pin.checked = true; pins[key] = true; sync(); } } };
        range.addEventListener('input', () => { num.value = range.value; setV(Number(range.value)); });
        num.addEventListener('change', () => { range.value = num.value; setV(Number(num.value)); });
        const sync = () => { const on = !pin || pin.checked; range.style.opacity = on ? 1 : 0.4; num.style.opacity = on ? 1 : 0.4; };
        if (pin) pin.addEventListener('change', () => { pins[key] = pin.checked; if (pin.checked && vals[key] == null) vals[key] = Number(range.value); sync(); });
        sync();
        ctl = [pin, range, num];
      } else if (spec.type === 'bool') {
        if (isRandom) {
          const s = el('select', {}, [el('option', { value: 'random', text: 'random' }), el('option', { value: 'true', text: 'yes' }), el('option', { value: 'false', text: 'no' })]);
          s.value = pins[key] ? String(!!vals[key]) : 'random';
          s.addEventListener('change', () => { pins[key] = s.value !== 'random'; vals[key] = s.value === 'true'; });
          ctl = [s];
        } else {
          const c = el('input', { type: 'checkbox', checked: !!vals[key] });
          c.addEventListener('change', () => { vals[key] = c.checked; pins[key] = true; });
          ctl = [c];
        }
      } else if (spec.type === 'choice') {
        const opts = Array.isArray(spec.options) ? spec.options : [];
        const s = el('select', {}, [
          ...(isRandom ? [el('option', { value: '__random', text: 'random' })] : []),
          ...opts.map((o) => el('option', { value: String(o), text: String(o) })),
        ]);
        s.value = isRandom && !pins[key] ? '__random' : String(vals[key]);
        s.addEventListener('change', () => {
          if (s.value === '__random') { pins[key] = false; return; }
          pins[key] = true;
          const o = opts.find((x) => String(x) === s.value);
          vals[key] = o !== undefined ? o : s.value;
        });
        ctl = [s];
      } else {
        const t = el('input', { type: 'text', value: vals[key] == null ? '' : String(vals[key]) });
        t.addEventListener('keydown', (e) => e.stopPropagation());
        t.addEventListener('change', () => { vals[key] = t.value; pins[key] = t.value !== ''; });
        ctl = [t];
      }
      box.append(el('div', { class: 'row' }, [label, el('div', { class: 'ctl' }, ctl.filter(Boolean))]));
    }
    if (!Object.keys(params).length) box.append(el('div', { class: 'hint', text: 'No parameters.' }));
  }

  currentParams() {
    const id = this.current && this.current.id;
    const vals = this.values[id] || {}, pins = this.pinned[id] || {};
    const out = {};
    for (const k of Object.keys(vals)) if (pins[k] && vals[k] !== null && vals[k] !== undefined) out[k] = vals[k];
    return out;
  }

  _run() {
    if (!this.lib || !this.current) throw new Error('no generator selected');
    if (typeof this.lib.generate !== 'function') throw new Error('library has no generate()');
    const params = this.currentParams();
    const t0 = performance.now();
    const thing = this.lib.generate(this.current.id, params, this.seed);
    if (!thing || !Array.isArray(thing.parts)) throw new Error(`generator ${this.current.id} returned no parts`);
    log(`generated ${this.current.id} seed ${this.seed}: ${thing.parts.length} parts in ${Math.round(performance.now() - t0)} ms`, 'ok');
    return thing;
  }

  generate = guard(() => {
    const thing = this._run();
    // <id>_<seed> so exports of different seeds land in different Exports/<name>/ folders
    thing.name = `${this.current.id}_${this.seed}`.replace(/[^A-Za-z0-9_-]/g, '_');
    this.store.replace(thing, 'generate ' + this.current.id);
    if (this.hooks.afterGenerate) this.hooks.afterGenerate(thing);
  }, 'generate');

  /** Generate generator `id` with `seed` (a link's #g=…&seed=…). -> false when there is no such generator. */
  openLink(id, seed = null) {
    if (!this.gens.some((g) => g.id === id)) return false;
    this.pick(id);
    if (Number.isFinite(seed)) { this.seed = Math.floor(seed); if (this.seedInput) this.seedInput.value = this.seed; }
    this.generate();
    return true;
  }

  /** The address that reopens the current generator and seed. */
  link() {
    const u = new URL(location.href);
    u.hash = `g=${encodeURIComponent(this.current.id)}&seed=${this.seed}`;
    return u.href;
  }

  addToScene = guard(() => {
    const thing = this._run();
    const dx = Number(this.offsetInput && this.offsetInput.value) || 0;
    const sep = this.sepGroups ? this.sepGroups.checked : true;
    const prefix = `${this.current.id}${this.seed}`.replace(/[^A-Za-z0-9_-]/g, '');
    const added = [];
    // the draft keeps the existing document whole: touch-ups, dummy planes and settings survive
    this.store.update('add ' + this.current.id, (d) => {
      for (const p0 of thing.parts) {
        const p = clone(p0);
        p.id = this.store.nextId(d);
        added.push(p.id);
        if (sep) p.group = `${prefix}_${p.group || 'main'}`;
        // a generator's groups are separate meshes by design: keep them isolated in this document
        if (p.group && p.group !== 'main' && !(d.settings.groups && p.group in d.settings.groups) && !d.parts.some((q) => q.group === p.group && !added.includes(q.id))) d.settings.groups = { ...(d.settings.groups || {}), [p.group]: { isolate: true } };
        p.transform = p.transform || {};
        const pos = Array.isArray(p.transform.position) ? p.transform.position.slice() : [0, 0, 0];
        pos[0] = (Number(pos[0]) || 0) + dx;
        p.transform.position = pos;
        d.parts.push(p);
      }
    }, { structural: true });
    if (added.length) this.store.setSelection(added); // select everything that was added
    if (this.hooks.afterGenerate) this.hooks.afterGenerate(thing);
  }, 'add to scene');
}
