// Left-hand part list, grouped by output group, with multi-selection:
//   click = select one · Ctrl/Cmd+click = toggle · Shift+click = range from the last plain/ctrl
//   click (replaces the selection)
//   click a group header = select the whole group (Ctrl/Shift+click adds it)
//
// Each group header shows whether the group is FUSED (its parts melt into one smooth surface in a
// Full build) or SEPARATE (raw parts put together), as a chip that toggles merge on all of the
// group's parts, plus the group's blend (fillet) radius and part count.

import { el, guard, setStatus, round } from './util.js';
import { fmtLen } from './controls.js';
import { groupBlend, groupColor, analyzeGroups, fuseOf, groupIsolated } from './blendInfo.js';

export const CENTRE_PIVOT_TITLE = 'Centre pivot (C): move each selected part\'s pivot to the centre of its outline\'s shape without moving the part in the world (one undo step). Centred in the part\'s plane only: the inflation depth always starts on the plane, so it can\'t be centred.';

export class PartsPanel {
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    // { addPart, duplicate, mirror, remove, centrePivot, groupSelected, fuseSelected, separateSelected, selectSameGroup,
    //   selectSameColor, previewErrors(), showGroups(on), groupsShown(), mode() }
    this.hooks = hooks;
    this.anchor = null;   // range-select anchor (part id)
    this.list = el('div', { class: 'part-list' });
    this.count = el('span', { class: 'muted sel-count' });
    const H = (k) => () => hooks[k] && hooks[k]();
    this.groupsBox = el('input', { type: 'checkbox', title: 'Colour the viewport by group: fused groups solid, separate groups striped' });
    this.groupsBox.addEventListener('change', () => hooks.showGroups && hooks.showGroups(this.groupsBox.checked));
    this.container.append(
      el('div', { class: 'row buttons' }, [
        el('button', { text: '+ Part', title: 'new part (ellipse on the front plane)', onclick: H('addPart') }),
        el('button', { text: 'Dup', title: 'Duplicate the selection (Ctrl+D)', onclick: H('duplicate') }),
        el('button', { text: 'Mirror', title: 'Mirrored copies of the selection across X (M)', onclick: H('mirror') }),
        el('button', { class: 'danger', text: 'Del', title: 'Delete the selection (Del)', onclick: H('remove') }),
        el('button', { text: 'All', title: 'Select all parts (Ctrl+A)', onclick: () => this.store.setSelection(this.store.thing.parts.map((p) => p.id)) }),
        el('button', { text: '⌖ Pivot', title: CENTRE_PIVOT_TITLE, onclick: H('centrePivot') }),
      ]),
      el('div', { class: 'row buttons' }, [
        el('button', { text: 'Fuse', title: 'Fuse selected: put the selected parts into one group with merge on, so they melt together (Full build)', onclick: H('fuseSelected') }),
        el('button', { text: 'Separate', title: 'Separate selected: each selected part gets its own un-fused group (no blending)', onclick: H('separateSelected') }),
        el('button', { text: 'Group', title: 'Group selected: put the selected parts into one new group (merge unchanged)', onclick: H('groupSelected') }),
        el('button', { text: '≡ grp', title: 'Select every part in the selected parts\' groups', onclick: H('selectSameGroup') }),
        el('button', { text: '≡ col', title: 'Select every part with the same colour as a selected part', onclick: H('selectSameColor') }),
      ]),
      el('div', { class: 'row' }, [el('label', { title: this.groupsBox.title }, [this.groupsBox, ' show groups in viewport']), this.count]),
      this.list,
    );
    this.render();
  }

  /** Parts in display order (grouped). */
  _order() {
    const groups = new Map();
    for (const p of this.store.thing.parts) {
      const g = p.group || 'main';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(p);
    }
    return groups;
  }

  _clickPart(e, id) {
    const st = this.store;
    if (e.shiftKey) {
      const flat = [...this._order().values()].flat().map((p) => p.id);
      const a = flat.indexOf(this.anchor && st.getPart(this.anchor) ? this.anchor : st.selectedId);
      const b = flat.indexOf(id);
      if (a < 0 || b < 0) { st.select(id); this.anchor = id; return; }
      const range = a <= b ? flat.slice(a, b + 1) : flat.slice(b, a + 1).reverse();
      // the range replaces the selection (like a file list); the clicked item becomes primary
      st.setSelection(range.filter((x) => x !== id).concat([id]));
      return;
    }
    if (e.ctrlKey || e.metaKey) { st.toggleSelect(id); this.anchor = id; return; }
    st.select(id);
    this.anchor = id;
  }

  _clickGroup(e, parts) {
    const ids = parts.map((p) => p.id);
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      const all = ids.every((id) => this.store.isSelected(id));
      if (all && (e.ctrlKey || e.metaKey)) this.store.setSelection(this.store.selectedIds.filter((x) => !ids.includes(x)));
      else this.store.addToSelection(ids);
    } else this.store.setSelection(ids);
    this.anchor = ids[ids.length - 1];
  }

  _toggleFuse(g, parts, fused) {
    const ids = parts.map((p) => p.id);
    this.store.updateParts(ids, fused ? `separate group ${g}` : `fuse group ${g}`, (p) => { p.merge = !fused; });
    this.store.endGesture();
    const preview = this.hooks.mode && this.hooks.mode() !== 'full';
    setStatus(fused
      ? `'${g}' is now separate: its ${ids.length} part${ids.length > 1 ? 's are' : ' is'} put together raw, blend is ignored`
      : `'${g}' is now fused: its ${ids.length} part${ids.length > 1 ? 's' : ''} melt together${preview ? ' — visible in a Full build (B)' : ''}`, 'ok');
  }

  _setGroupBlend(g, parts, v) {
    this.store.updateParts(parts.map((p) => p.id), `group ${g} blend`, (p) => { p.blend = v; });
    this.store.endGesture();
  }

  _setIsolate(g, on) {
    this.store.update(on ? `isolate group ${g}` : `un-isolate group ${g}`, (d) => {
      const m = { ...(d.settings.groups || {}) };
      if (on) m[g] = { isolate: true }; else delete m[g];
      d.settings.groups = m;
    }, { structural: true });
    this.store.endGesture();
    const preview = this.hooks.mode && this.hooks.mode() !== 'full';
    setStatus(on
      ? `'${g}' is isolated: it gets its own skin and no longer fuses with the rest${preview ? ' — visible in a Full build (B)' : ''}`
      : `'${g}' fuses with everything that is not isolated${preview ? ' — visible in a Full build (B)' : ''}`, 'ok');
  }

  _groupHeader(g, parts, gi, sel) {
    // fusing is decided per fuse set: the group itself when isolated, otherwise everything not isolated ('main')
    const thing = this.store.thing;
    const isolated = groupIsolated(thing, g);
    const joins = g !== 'main' && !isolated; // an organising group: its parts fuse with 'main'
    const sets = analyzeGroups(thing);
    const setInfo = sets.get(fuseOf(parts[0], thing));
    // swatch colour = the viewport's group overlay colour, which is per fuse set (output mesh)
    const ci = [...sets.keys()].indexOf(fuseOf(parts[0], thing));
    if (ci >= 0) gi = ci;
    const setParts = setInfo ? setInfo.parts : parts;
    const merged = setInfo ? setInfo.merged : parts.some((p) => p.merge !== false);
    const allSel = parts.every((p) => sel.has(p.id));
    // the chip switches merge for the whole fuse set (a set is fused if ANY of its parts merges,
    // so switching only this group's parts could do nothing). For a group that is not isolated
    // that set is everything not isolated; it says so, which also covers a 'main' with no parts.
    const n = setParts.length;
    const chip = el('button', {
      class: 'chip ' + (merged ? 'fused' : 'separate'),
      text: joins ? (merged ? 'fuses with all' : 'with main (raw)') : merged ? 'fused' : 'separate',
      title: joins
        ? `'${g}' is not isolated: its parts are built together with every other part that is not isolated (${n} in all). ${merged ? 'They melt into one smooth surface (Full build only). Click to make them all separate (merge off for' : 'They are put together raw, no blending. Click to fuse them all (merge on for'} all ${n}).`
        : merged
          ? `FUSED: the parts of '${g}' melt into one smooth surface (Full build only). Click to make them separate (merge off for all ${n}).`
          : `SEPARATE: the parts of '${g}' are put together raw, no blending. Click to fuse them (merge on for all ${n}).`,
    });
    chip.addEventListener('click', guard((e) => { e.stopPropagation(); this._toggleFuse(fuseOf(parts[0], thing), setParts, merged); }));
    const iso = el('input', { type: 'checkbox' });
    iso.checked = isolated;
    iso.addEventListener('change', guard(() => this._setIsolate(g, iso.checked)));
    const isoLbl = el('label', { class: 'gh-iso', title: `Isolate: '${g}' gets its own skin (and its own output mesh) and stops fusing with other parts. Off: the group only keeps parts together in this list and they fuse with everything else that is not isolated.` }, [iso, ' isolate']);
    for (const x of [iso, isoLbl]) { x.addEventListener('click', (e) => e.stopPropagation()); x.addEventListener('pointerdown', (e) => e.stopPropagation()); }
    const sw = el('span', { class: 'grp-sw' + (merged ? '' : ' hatch'), style: { background: groupColor(gi) } });
    const hdr = el('div', {
      class: 'group-hdr' + (allSel ? ' sel' : '') + (merged ? ' fused' : ' separate'),
      title: 'click to select the group (Ctrl/Shift+click adds)',
      onclick: (e) => this._clickGroup(e, parts),
    }, [
      el('div', { class: 'gh-top' }, [sw, el('span', { class: 'gh-name', text: g }), el('span', { class: 'muted', text: ` ${parts.length} part${parts.length > 1 ? 's' : ''}` }), ...(g !== 'main' ? [isoLbl] : []), chip]),
    ]);
    if (merged) {
      const gb = groupBlend(parts);
      const dflt = this.store.thing.settings.blend;
      const range = el('input', { type: 'range', min: 0, max: 0.2, step: 0.001, title: `fillet radius for every part of '${g}'` });
      const val = el('span', { class: 'gh-val' });
      const def = el('input', { type: 'checkbox', title: `use the Thing's default blend (${fmtLen(dflt)})` });
      const show = (v) => { val.textContent = fmtLen(v); };
      range.value = String(gb === 'mixed' || gb == null ? dflt : gb);
      def.checked = gb == null;
      range.classList.toggle('mixed', gb === 'mixed');
      val.textContent = gb === 'mixed' ? 'mixed' : fmtLen(gb == null ? dflt : gb);
      range.addEventListener('input', () => show(Number(range.value)));
      range.addEventListener('change', guard(() => { range.blur(); this._setGroupBlend(g, parts, round(Number(range.value), 4)); }));
      range.addEventListener('blur', () => { if (this._pending) { this._pending = false; setTimeout(() => this.render(), 0); } });
      def.addEventListener('change', guard(() => this._setGroupBlend(g, parts, def.checked ? null : round(Number(range.value), 4))));
      for (const x of [range, def]) { x.addEventListener('click', (e) => e.stopPropagation()); x.addEventListener('pointerdown', (e) => e.stopPropagation()); }
      const defLbl = el('label', { class: 'gh-def', title: def.title }, [def, ' default']);
      defLbl.addEventListener('click', (e) => e.stopPropagation());
      hdr.append(el('div', { class: 'gh-blend' }, [el('span', { class: 'muted', text: 'blend' }), range, val, defLbl]));
      if (setParts.length === 1) hdr.title = 'This part is alone: nothing to blend with';
    }
    return hdr;
  }

  render() {
    const doc = this.store.thing;
    const sel = new Set(this.store.selectedIds);
    const primary = this.store.primaryId;
    const errs = new Set((this.hooks.previewErrors ? this.hooks.previewErrors() : []).map((e) => e.id));
    const nParts = this.store.selectedParts.length, nPlanes = this.store.selectedDummies.length;
    this.count.textContent = nParts + nPlanes > 1 ? `${nParts} sel${nPlanes ? ` + ${nPlanes} plane${nPlanes > 1 ? 's' : ''}` : ''}` : '';
    if (this.hooks.groupsShown) this.groupsBox.checked = !!this.hooks.groupsShown();
    // keep focus / an in-progress drag: never rebuild under an active control
    const ae = document.activeElement;
    if (ae && this.list.contains(ae) && ae.type === 'range') { this._pending = true; return; }
    const scroll = this.list.scrollTop;
    this.list.innerHTML = '';
    this.list.removeAttribute('title');
    if (!doc.parts.length) {
      this.list.title = 'No parts. Generate something from the library, or draw one in the sketch pad (Draw mode).';
      return;
    }
    let gi = 0;
    for (const [g, parts] of this._order()) {
      this.list.append(this._groupHeader(g, parts, gi++, sel));
      for (const p of parts) {
        const item = el('div', {
          class: 'part-item' + (sel.has(p.id) ? ' sel' : '') + (p.id === primary ? ' primary' : '') + (errs.has(p.id) ? ' err' : ''),
          title: `${p.id}${errs.has(p.id) ? ' — inflation failed (see log)' : ''}${p.merge === false ? ' — merge off' : ''}${p.blend != null ? ` — own blend ${fmtLen(p.blend)}` : ''} — Ctrl+click toggles, Shift+click selects a range`,
          onclick: (e) => this._clickPart(e, p.id),
        }, [
          el('span', { class: 'swatch', style: { background: p.op === 'subtract' ? 'transparent' : p.color, borderColor: p.op === 'subtract' ? '#f54' : '#0006' } }),
          el('span', { class: 'pname', text: p.name }),
          p.op === 'subtract' ? el('span', { class: 'tag sub', text: '−' }) : null,
          p.blend != null ? el('span', { class: 'tag muted', text: fmtLen(p.blend) }) : null,
        ]);
        item.addEventListener('mousedown', (e) => { if (e.shiftKey) e.preventDefault(); }); // no text selection on shift-click
        this.list.append(item);
      }
    }
    this.list.scrollTop = scroll;
    const selEl = this.list.querySelector('.part-item.primary') || this.list.querySelector('.part-item.sel');
    if (selEl && selEl.scrollIntoView && this._lastPrimary !== primary) selEl.scrollIntoView({ block: 'nearest' });
    this._lastPrimary = primary;
  }
}
