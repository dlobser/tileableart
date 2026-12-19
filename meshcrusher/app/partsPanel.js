// Left-hand part list, grouped by output group, with multi-selection:
//   click = select one · Ctrl/Cmd+click = toggle · Shift+click = range from the last plain/ctrl
//   click (replaces the selection)
//   click a group header = select the whole group (Ctrl/Shift+click adds it)
//
// Each group header shows whether the group is FUSED (its parts melt into one smooth surface in a
// Full build) or SEPARATE (raw parts put together), as a chip that toggles merge on all of the
// group's parts, plus the group's blend (fillet) radius and part count.
//
// Eye icons hide / show parts (part.hidden: left out of every build stage, not drawn or pickable in
// the viewport / sketch pad, but kept in the document and in this list, dimmed). A group's eye is
// derived from its parts (all visible / all hidden / mixed) and hides or shows them all.
//
// The ▸/▾ triangle on a group header collapses its rows in this list only (view state per document
// name in localStorage, never in the document or the undo stack); Alt+click does every group.

import { el, guard, setStatus, round } from './util.js';
import { fmtLen } from './controls.js';
import { groupBlend, groupColor, analyzeGroups, fuseOf, groupIsolated, fineDetailNote } from './blendInfo.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Small inline eye icon: 'on' (open eye), 'off' (eye with a slash), 'mixed' (open eye, dimmed by CSS). */
function eyeSvg(state) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => { const n = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); svg.append(n); };
  add('path', { d: 'M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z' });
  add('circle', { cx: 12, cy: 12, r: 3 });
  if (state === 'off') add('line', { x1: 4, y1: 20, x2: 20, y2: 4 });
  return svg;
}

/** The eye toggle button (a row control: never selects the row it sits on). */
function eyeButton(state, title, onClick) {
  const b = el('button', { class: 'eye eye-' + state, title, 'aria-label': state === 'off' ? 'show' : 'hide' });
  b.append(eyeSvg(state));
  b.addEventListener('click', guard((e) => { e.stopPropagation(); onClick(e); }, 'hide / show'));
  for (const ev of ['pointerdown', 'mousedown', 'dblclick']) b.addEventListener(ev, (e) => e.stopPropagation());
  return b;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// Collapsed groups in this list: a view state only (not in the document, no undo step), kept per
// document name in localStorage: { [thing name]: [group names] }.
export const COLLAPSE_KEY = 'meshcrusher.collapsedGroups.v1';
function readCollapsed() {
  try { const m = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '{}'); return m && typeof m === 'object' && !Array.isArray(m) ? m : {}; } catch { return {}; }
}
function writeCollapsed(m) {
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(m)); } catch { /* storage full / blocked: view state only */ }
}

export const CENTRE_PIVOT_TITLE ='Centre pivot (C): move each selected part\'s pivot to the centre of its outline\'s shape without moving the part in the world (one undo step). Centred in the part\'s plane only: the inflation depth always starts on the plane, so it can\'t be centred.';

export class PartsPanel {
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    // { addPart, duplicate, mirror, remove, centrePivot, groupSelected, fuseSelected, separateSelected, selectSameGroup,
    //   selectSameColor, previewErrors(), showGroups(on), groupsShown(), mode() }
    this.hooks = hooks;
    this.anchor = null;   // range-select anchor (part id)
    this.list = el('div', { class: 'part-list' });
    this.list.addEventListener('dblclick', guard((e) => this._startRename(e), 'rename'));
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
        el('button', { text: 'Parent', title: "Parent (Ctrl+P): move the selected parts into the group of the part selected last. Select the parts, Ctrl+click the group (or a part in it), then Parent.", onclick: guard(() => this.parentSelection(), 'parent') }),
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

  /** ◆ tooltip: what fine detail asks for and, after a Full build, the cell it got. */
  _detailTip(p) {
    const asked = p.detailVoxel > 0 ? fmtLen(p.detailVoxel) : "the Thing's voxel size";
    const tip = `Fine detail: fused at ${asked} even when its group's grid had to be coarsened (Full build)`;
    const gs = this.hooks.buildGroups ? this.hooks.buildGroups() : null;
    const built = (gs || []).find((g) => g && Array.isArray(g.detailParts) && g.detailParts.includes(p.id));
    const note = fineDetailNote(p, built, this.store.thing.settings);
    return note ? `${tip}. Last build: ${note}` : tip;
  }

  // ---- collapsed groups (view state, see COLLAPSE_KEY) ------------------------------------------

  /** Names of the collapsed groups of the current document. */
  collapsedGroups() {
    const list = readCollapsed()[this.store.thing.name || 'thing'];
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []);
  }

  /** Store the collapsed set for the current document, pruned to groups that exist. */
  _saveCollapsed(set) {
    const m = readCollapsed();
    const key = this.store.thing.name || 'thing';
    const live = new Set(this._order().keys());
    const list = [...set].filter((g) => live.has(g));
    if (list.length) m[key] = list; else delete m[key];
    writeCollapsed(m);
  }

  /** Collapse / expand one group (collapse = undefined toggles). Alt: all groups follow. */
  setCollapsed(g, collapse, all = false) {
    const set = this.collapsedGroups();
    const on = collapse === undefined ? !set.has(g) : !!collapse;
    const names = all ? [...this._order().keys()] : [g];
    for (const n of names) { if (on) set.add(n); else set.delete(n); }
    this._saveCollapsed(set);
    this.render();
  }

  _clickPart(e, id) {
    const st = this.store;
    if (e.shiftKey) {
      // range over the rows that are shown: parts of collapsed groups are skipped
      const shut = this.collapsedGroups();
      const flat = [...this._order()].filter(([g]) => !shut.has(g)).flatMap(([, ps]) => ps).map((p) => p.id);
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

  // ---- hide / show (part.hidden; absent = visible) ---------------------------------------------

  /** Hide (hide = true) or show the parts with these ids: one undo step. */
  setHidden(ids, hide, label) {
    const st = this.store;
    const want = new Set(ids.filter((id) => { const p = st.getPart(id); return p && !!p.hidden !== hide; }));
    if (!want.size) return 0;
    st.updateParts([...want], label || (hide ? 'hide' : 'show'), (p) => { if (hide) p.hidden = true; else delete p.hidden; });
    st.endGesture();
    return want.size;
  }

  _togglePartHidden(e, part) {
    const p = this.store.getPart(part.id);
    if (!p) return;
    if (e && e.altKey) { this.solo(p.id); return; }
    const hide = !p.hidden;
    this.setHidden([p.id], hide, `${hide ? 'hide' : 'show'} ${p.name}`);
    setStatus(hide ? `'${p.name}' hidden: left out of the build (click the eye again to show it)` : `'${p.name}' shown`, 'ok');
  }

  /** Alt+click on a part's eye: show only this part; if it already is the only one shown, show all. */
  solo(id) {
    const st = this.store;
    const p = st.getPart(id);
    if (!p) return;
    const others = st.thing.parts.filter((q) => q.id !== id);
    const isSolo = !p.hidden && others.length > 0 && others.every((q) => q.hidden);
    if (isSolo || !others.length) {
      if (!st.thing.parts.some((q) => q.hidden)) return;
      st.update(`show all (un-solo ${p.name})`, (d) => { for (const q of d.parts) delete q.hidden; }, { partIds: st.thing.parts.map((q) => q.id) });
      st.endGesture();
      setStatus('All parts shown', 'ok');
      return;
    }
    st.update(`solo ${p.name}`, (d) => { for (const q of d.parts) { if (q.id === id) delete q.hidden; else q.hidden = true; } }, { partIds: st.thing.parts.map((q) => q.id) });
    st.endGesture();
    setStatus(`Only '${p.name}' shown (Alt+click its eye again to show all)`, 'ok');
  }

  _toggleGroupHidden(g, partsThen) {
    const parts = partsThen.map((p) => this.store.getPart(p.id)).filter(Boolean);
    const hide = parts.some((p) => !p.hidden); // any visible: hide them all; all hidden: show them all
    const n = this.setHidden(parts.map((p) => p.id), hide, `${hide ? 'hide' : 'show'} group ${g}`);
    if (n) setStatus(`'${g}': ${plural(parts.length, 'part')} ${hide ? 'hidden' : 'shown'}`, 'ok');
  }

  /** H: hide the selected parts (if any of them is visible), else show them. */
  /** Ctrl+P / Parent: every selected part joins the group of the part selected last. */
  parentSelection() {
    const st = this.store;
    const grp = (p) => (typeof p.group === 'string' && p.group) || 'main';
    const target = st.thing.parts.find((p) => p.id === st.primaryId);
    if (!target) { setStatus('Parent: select the parts to move, then Ctrl+click the group (or a part in it) they should join'); return; }
    const g = grp(target);
    const ids = st.selectedParts.filter((p) => grp(p) !== g).map((p) => p.id);
    if (!ids.length) { setStatus(`Parent: everything selected is already in '${g}'. Select the parts to move first, then Ctrl+click the group they should join`); return; }
    st.updateParts(ids, `move to group ${g}`, (p) => { p.group = g; }, { structural: true });
    st.endGesture();
    setStatus(`moved ${ids.length} part${ids.length > 1 ? 's' : ''} into '${g}'`);
  }

  toggleSelectedHidden() {
    const sel = this.store.selectedParts;
    if (!sel.length) { setStatus('Select parts to hide or show (H), or use the eye icons in the list'); return; }
    const hide = sel.some((p) => !p.hidden);
    const n = this.setHidden(sel.map((p) => p.id), hide, hide ? 'hide selected' : 'show selected');
    if (n) setStatus(`${plural(n, 'part')} ${hide ? 'hidden (H again shows them, Alt+H shows all)' : 'shown'}`, 'ok');
  }

  /** Alt+H: show every hidden part (one undo step). */
  showAll() {
    const ids = this.store.thing.parts.filter((p) => p.hidden).map((p) => p.id);
    if (!ids.length) { setStatus('No hidden parts'); return; }
    this.setHidden(ids, false, 'show all');
    setStatus(`${plural(ids.length, 'hidden part')} shown`, 'ok');
  }

  _setGroupBlend(g, parts, v) {
    this.store.updateParts(parts.map((p) => p.id), `group ${g} blend`, (p) => { p.blend = v; });
    this.store.endGesture();
  }

  /** Double-click a part or group name: edit it in place (Enter / click away = keep, Esc = cancel). */
  _startRename(e) {
    const t = e.target && e.target.closest ? e.target.closest('.pname, .gh-name') : null;
    if (!t || t.querySelector('input')) return;
    const isGroup = t.classList.contains('gh-name');
    const row = t.closest(isGroup ? '[data-group]' : '.part-item');
    const key = row && row.getAttribute(isGroup ? 'data-group' : 'data-id');
    if (key == null) return;
    e.preventDefault(); e.stopPropagation();
    const old = t.textContent;
    const inp = el('input', { type: 'text', class: 'rename-input' });
    inp.value = old;
    t.textContent = '';
    t.append(inp);
    let done = false;
    const finish = (keep) => {
      if (done) return;
      done = true;
      const v = inp.value.trim();
      inp.remove(); // out of the list before the store re-renders it
      t.textContent = old;
      if (keep && v && v !== old) { if (isGroup) this._renameGroup(key, v); else this._renamePart(key, v); }
      setTimeout(() => this.render(), 0);
    };
    for (const ev of ['click', 'dblclick', 'pointerdown', 'mousedown']) inp.addEventListener(ev, (x) => x.stopPropagation());
    inp.addEventListener('keydown', (x) => {
      x.stopPropagation();
      if (x.key === 'Enter') { x.preventDefault(); finish(true); } else if (x.key === 'Escape') { x.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(true));
    inp.focus(); inp.select();
  }

  _renamePart(id, name) {
    this.store.updateParts([id], 'rename part', (p) => { p.name = name; });
    this.store.endGesture();
  }

  /** Rename a group: its parts move to the new name and its isolate setting goes with it. */
  _renameGroup(g, name) {
    this.store.update(`rename group ${g}`, (d) => {
      for (const p of d.parts) if (((typeof p.group === 'string' && p.group) || 'main') === g) p.group = name;
      const m = { ...(d.settings.groups || {}) };
      if (g in m) { if (name !== 'main' && !(name in m)) m[name] = m[g]; delete m[g]; d.settings.groups = m; }
    }, { structural: true });
    this.store.endGesture();
    // the list's collapsed state follows the name (view state, not part of the undo step)
    const shut = this.collapsedGroups();
    if (shut.has(g)) { shut.delete(g); shut.add(name); this._saveCollapsed(shut); }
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

  _groupHeader(g, parts, gi, sel, collapsed = false) {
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
    const nHidden = parts.filter((p) => p.hidden).length;
    const eyeState = !nHidden ? 'on' : nHidden === parts.length ? 'off' : 'mixed';
    const eye = eyeButton(eyeState, nHidden === parts.length
      ? `All ${plural(parts.length, 'part')} of '${g}' are hidden (left out of the build). Click to show them all.`
      : `${nHidden ? `${nHidden} of ${parts.length} parts of '${g}' are hidden. ` : ''}Click to hide every part of '${g}' (hidden parts are left out of the build but stay in this list).`,
    () => this._toggleGroupHidden(g, parts));
    // disclosure triangle: collapses / expands this group's rows in the list only (Alt: all groups)
    const tw = el('button', {
      class: 'gh-tw', text: collapsed ? '▸' : '▾', 'aria-expanded': String(!collapsed),
      title: `${collapsed ? 'Expand' : 'Collapse'} '${g}' in this list (Alt+click: ${collapsed ? 'expand' : 'collapse'} every group). Only changes the list, not the model.`,
    });
    tw.addEventListener('click', guard((e) => { e.stopPropagation(); this.setCollapsed(g, !collapsed, e.altKey); }, 'collapse group'));
    for (const ev of ['pointerdown', 'mousedown', 'dblclick']) tw.addEventListener(ev, (e) => e.stopPropagation());
    // a collapsed group still says that some of its parts are selected
    const nSel = parts.filter((p) => sel.has(p.id)).length;
    const selTag = collapsed && nSel ? el('span', { class: 'gh-selcount', text: `${nSel} sel`, title: `${plural(nSel, 'part')} of '${g}' selected (the group is collapsed)` }) : null;
    const hdr = el('div', {
      class: 'group-hdr' + (allSel ? ' sel' : '') + (collapsed ? ' collapsed' : '') + (collapsed && nSel ? ' has-sel' : '') + (merged ? ' fused' : ' separate') + (eyeState === 'off' ? ' is-hidden' : ''),
      'data-group': g,
      title: 'click to select the group (Ctrl/Shift+click adds)',
      onclick: (e) => this._clickGroup(e, parts),
    }, [
      el('div', { class: 'gh-top' }, [tw, eye, sw, el('span', { class: 'gh-name', text: g, title: 'double-click to rename the group' }), el('span', { class: 'muted', text: ` ${parts.length} part${parts.length > 1 ? 's' : ''}` }), selTag, ...(g !== 'main' ? [isoLbl] : []), chip]),
    ]);
    if (merged && !collapsed) {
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
    if (ae && this.list.contains(ae) && ae.classList.contains('rename-input')) return; // re-rendered when the edit ends
    const scroll = this.list.scrollTop;
    this.list.innerHTML = '';
    this.list.removeAttribute('title');
    if (!doc.parts.length) {
      this.list.title = 'No parts. Generate something from the library, or draw one in the sketch pad (Draw mode).';
      return;
    }
    let gi = 0;
    const shut = this.collapsedGroups();
    for (const [g, parts] of this._order()) {
      const collapsed = shut.has(g);
      this.list.append(this._groupHeader(g, parts, gi++, sel, collapsed));
      if (collapsed) continue;
      for (const p of parts) {
        const item = el('div', {
          class: 'part-item' + (sel.has(p.id) ? ' sel' : '') + (p.id === primary ? ' primary' : '') + (errs.has(p.id) ? ' err' : '') + (p.hidden ? ' is-hidden' : ''),
          'data-id': p.id,
          title: `${p.id}${p.hidden ? ' — hidden: left out of the build' : ''}${errs.has(p.id) ? ' — inflation failed (see log)' : ''}${p.merge === false ? ' — merge off' : ''}${p.blend != null ? ` — own blend ${fmtLen(p.blend)}` : ''} — Ctrl+click toggles, Shift+click selects a range`,
          onclick: (e) => this._clickPart(e, p.id),
        }, [
          eyeButton(p.hidden ? 'off' : 'on', `${p.hidden ? `'${p.name}' is hidden: left out of the build. Click to show it.` : `Hide '${p.name}': left out of the build until shown again.`} Alt+click: show only this part (Alt+click again shows all). H hides / shows the selection, Alt+H shows all.`,
            (e) => this._togglePartHidden(e, p)),
          el('span', { class: 'swatch', style: { background: p.op === 'subtract' ? 'transparent' : p.color, borderColor: p.op === 'subtract' ? '#f54' : '#0006' } }),
          el('span', { class: 'pname', text: p.name, title: 'double-click to rename' }),
          p.op === 'subtract' ? el('span', { class: 'tag sub', text: '−' }) : null,
          p.blend != null ? el('span', { class: 'tag muted', text: fmtLen(p.blend) }) : null,
          p.detail === true ? el('span', { class: 'tag detail', text: '◆', title: this._detailTip(p) }) : null,
        ]);
        item.addEventListener('mousedown', (e) => { if (e.shiftKey) e.preventDefault(); }); // no text selection on shift-click
        this.list.append(item);
      }
    }
    this.list.scrollTop = scroll;
    // the primary part's row, or its group's header when that group is collapsed
    const pp = primary != null && doc.parts.find((p) => p.id === primary);
    const ppHdr = pp && shut.has(pp.group || 'main') ? [...this.list.querySelectorAll('.group-hdr')].find((h) => h.getAttribute('data-group') === (pp.group || 'main')) : null;
    const selEl = ppHdr || this.list.querySelector('.part-item.primary') || this.list.querySelector('.part-item.sel') || this.list.querySelector('.group-hdr.has-sel');
    if (selEl && selEl.scrollIntoView && this._lastPrimary !== primary) selEl.scrollIntoView({ block: 'nearest' });
    this._lastPrimary = primary;
  }
}
