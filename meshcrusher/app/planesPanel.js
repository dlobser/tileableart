// "Planes" panel: dummy helper planes (Thing.dummies). They occlude ambient-occlusion rays and
// can carry a shadow catcher; they are never exported as geometry themselves.

import { el, guard, round } from './util.js';

export class PlanesPanel {
  /**
   * @param {HTMLElement} container
   * @param {import('./store.js').Store} store
   * @param {{ addFloor(), addWall(), addPlane(), remove(id) }} hooks
   */
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    this.hooks = hooks;
    this.list = el('div', { class: 'plane-list' });
    container.append(
      el('div', { class: 'row buttons' }, [
        el('button', { text: '+ Floor', title: 'Floor at y = 0, facing up, twice the object footprint (catches the contact shadow)', onclick: () => hooks.addFloor && hooks.addFloor() }),
        el('button', { text: '+ Wall', title: 'Vertical plane behind the object (-Z), facing it', onclick: () => hooks.addWall && hooks.addWall() }),
        el('button', { text: '+ Plane', title: 'Generic 1 x 1 m plane', onclick: () => hooks.addPlane && hooks.addPlane() }),
      ]),
      this.list,
    );
    this._sig = null;
    this.render();
  }

  /** Rebuild the list only when the set of planes / their values / the selection changed (keeps focus while typing). */
  render() {
    const ds = this.store.thing.dummies || [];
    const sel = new Set(this.store.selectedIds);
    const sig = JSON.stringify([ds, [...sel]]);
    if (sig === this._sig) return;
    const focusedKey = document.activeElement && this.list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    this._sig = sig;
    this.list.innerHTML = '';
    this.list.removeAttribute('title');
    if (!ds.length) {
      this.list.title = 'No planes. Add a floor for contact shadows / AO under the object.';
      return;
    }
    const upd = (id, label, fn, coalesce) => this.store.updateDummy(id, label, fn, coalesce ? { coalesce: label + ':' + id } : {});
    for (const d of ds) {
      const isSel = sel.has(d.id);
      const name = el('input', { type: 'text', value: d.name, class: 'pl-name', title: 'name (the shadow catcher is exported as shadow_<name>)' });
      name.dataset.key = d.id + ':name';
      name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); e.stopPropagation(); });
      name.addEventListener('change', guard(() => upd(d.id, 'rename plane', (q) => { q.name = name.value.trim() || 'plane'; })));
      const occ = el('input', { type: 'checkbox', checked: d.occlude, title: 'occlude: blocks ambient-occlusion rays (darkens what is near it)' });
      occ.addEventListener('change', guard(() => upd(d.id, 'plane occlude', (q) => { q.occlude = occ.checked; })));
      const cat = el('input', { type: 'checkbox', checked: d.catchShadow, title: 'catch shadow: export a black, alpha-blended contact-shadow mesh on this plane' });
      cat.addEventListener('change', guard(() => upd(d.id, 'plane catch shadow', (q) => { q.catchShadow = cat.checked; })));
      const col = el('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(d.color || '') ? d.color : '#808080', class: 'pl-color', title: 'bounce colour: what this plane reflects onto nearby surfaces when Ambient occlusion → bounce is above 0' });
      col.dataset.key = d.id + ':color';
      col.addEventListener('change', guard(() => upd(d.id, 'plane colour', (q) => { q.color = col.value; })));
      const size = [0, 1].map((i) => {
        const n = el('input', { type: 'number', class: 'num pl-size', step: 0.05, min: 0.01, value: String(round(d.size[i], 4)), title: i ? 'size Y (m)' : 'size X (m)' });
        n.dataset.key = d.id + ':size' + i;
        n.addEventListener('keydown', (e) => { if (e.key === 'Enter') n.blur(); e.stopPropagation(); });
        n.addEventListener('change', guard(() => {
          const v = Number(n.value);
          if (!Number.isFinite(v) || v <= 0) return;
          upd(d.id, 'plane size', (q) => { q.size = q.size.slice(); q.size[i] = v; });
        }));
        return n;
      });
      const row = el('div', { class: 'plane-item' + (isSel ? ' sel' : '') + (this.store.primaryId === d.id ? ' primary' : ''), title: d.id }, [
        el('div', { class: 'pl-top' }, [
          el('span', { class: 'pl-swatch', title: 'click to select (Ctrl/Shift+click toggles)' }),
          name,
          el('button', { class: 'danger', text: '×', title: 'Delete plane', onclick: (e) => { e.stopPropagation(); this.hooks.remove && this.hooks.remove(d.id); } }),
        ]),
        el('div', { class: 'pl-bottom' }, [
          el('label', { title: occ.title }, [occ, ' occlude']),
          el('label', { title: cat.title }, [cat, ' shadow']),
          el('label', { title: col.title }, [col, ' bounce']),
          el('span', { class: 'pl-sizes' }, [el('span', { class: 'muted', text: 'size m ' }), size[0], ' × ', size[1]]),
        ]),
      ]);
      row.addEventListener('click', (e) => {
        if (e.target.closest('input, button, label')) return;
        if (e.ctrlKey || e.metaKey || e.shiftKey) this.store.toggleSelect(d.id);
        else this.store.select(d.id);
      });
      this.list.append(row);
    }
    if (focusedKey) {
      const f = this.list.querySelector(`[data-key="${CSS.escape(focusedKey)}"]`);
      if (f) f.focus();
    }
  }
}
