// Spine deformers in the editor (src/deform/spine.js does the maths):
//   SpinesPanel     the "Spines" list in the left column: name, enabled, targets count, delete; click = show it
//   spineSection    the inspector's "Spine" group for the active spine: targets (chips), radius, fade,
//                   per-point twist / scale of the selected points, add / remove points, reset to rest
//   targetsFromSelection  which parts / groups the current part selection means as spine targets
//   moveSpinePoints the one function every spine point move goes through ([{ spineId, index, pos }])
//   loadSpineFalloff / saveSpineFalloff / cleanSpineFalloff  soft-selection settings (UI state in
//                   localStorage, never in the document): { on, radius (m), shape }
//
// A spine is never global: it bends only its targets (parts by id, or whole groups).

import { el, guard, round, setStatus } from './util.js';
import { slider, textInput, checkInput, section, MIXED } from './controls.js';
import { insertSpinePoint, removeSpinePoints, SPINE_FADE } from '../src/deform/spine.js';
import { FALLOFF_SHAPES, FALLOFF_LIMITS } from '../src/deform/softsel.js';

const LEN_CM = { k: 100, unit: 'cm' };
const groupOf = (p) => (p && typeof p.group === 'string' && p.group) || 'main';

const FALLOFF_KEY = 'meshcrusher.spineFalloff.v1';
export const DEFAULT_FALLOFF = Object.freeze({ on: false, radius: 0.2, shape: 'smooth' });

/** { on, radius, shape } with the radius clamped and an unknown shape replaced by 'smooth'. */
export function cleanSpineFalloff(f) {
  const o = f && typeof f === 'object' ? f : {};
  const r = Number(o.radius);
  return {
    on: !!o.on,
    radius: Number.isFinite(r) ? Math.min(FALLOFF_LIMITS.max, Math.max(FALLOFF_LIMITS.min, r)) : DEFAULT_FALLOFF.radius,
    shape: FALLOFF_SHAPES.includes(o.shape) ? o.shape : DEFAULT_FALLOFF.shape,
  };
}
export function loadSpineFalloff() {
  try { return cleanSpineFalloff({ ...DEFAULT_FALLOFF, ...JSON.parse(localStorage.getItem(FALLOFF_KEY) || '{}') }); } catch { return { ...DEFAULT_FALLOFF }; }
}
export function saveSpineFalloff(f) {
  try { localStorage.setItem(FALLOFF_KEY, JSON.stringify(cleanSpineFalloff(f))); } catch { /* ignore */ }
}

/**
 * Targets for the selected parts: a group whose parts are ALL selected is added as the group (so parts
 * added to it later follow), the rest as part ids. With groupsOnly: the groups of every selected part.
 */
export function targetsFromSelection(store, { groupsOnly = false } = {}) {
  const sel = store.selectedParts;
  const parts = store.thing.parts;
  const groups = [], ids = [];
  const selIds = new Set(sel.map((p) => p.id));
  for (const g of new Set(sel.map(groupOf))) {
    const all = parts.filter((p) => groupOf(p) === g);
    if (groupsOnly || all.every((p) => selIds.has(p.id))) groups.push(g);
  }
  if (!groupsOnly) for (const p of sel) if (!groups.includes(groupOf(p))) ids.push(p.id);
  return { groups, parts: ids };
}

/** "body + 2 parts" style summary of a spine's targets. */
export function describeTargets(thing, t) {
  const g = (t && t.groups) || [], p = (t && t.parts) || [];
  if (!g.length && !p.length) return 'nothing';
  const names = p.map((id) => { const q = thing.parts.find((x) => x.id === id); return q ? q.name : id; });
  return [...g.map((x) => `group '${x}'`), ...names.map((x) => `'${x}'`)].join(', ');
}

export function nextSpineId(thing) {
  const ids = new Set((thing.spines || []).map((s) => s.id));
  let n = 1;
  while (ids.has('s' + n)) n++;
  return 's' + n;
}

/**
 * Move spine control points: moves = [{ spineId, index, pos: [x,y,z] }] (any spines, one undo step per
 * coalesce key). The single entry point for point edits: the gizmo uses it, and so will a later
 * cross-spine soft-selection tool.
 */
export function moveSpinePoints(store, moves, opts = {}) {
  if (!moves || !moves.length) return;
  store.update('move spine points', (d) => {
    for (const m of moves) {
      const s = (d.spines || []).find((x) => x.id === m.spineId);
      if (!s || !s.points[m.index]) continue;
      s.points[m.index] = m.pos.map((v) => round(v, 5));
    }
  }, opts);
}

/** Update one spine by id (one undo step). */
function updSpine(store, id, label, fn, opts = {}) {
  if (!store.getSpine(id)) return;
  store.update(label, (d) => { const s = (d.spines || []).find((x) => x.id === id); if (s) fn(s, d); }, opts);
  store.endGesture();
}

export class SpinesPanel {
  /**
   * hooks: { drawSpine(), remove(id), pointMode() -> bool, setPointMode(on), falloff() -> { on, radius, shape },
   *          setFalloff(patch), selectAllPoints() }
   */
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    this.hooks = hooks;
    this.list = el('div', { class: 'plane-list spine-list' });
    // "Spine points" mode bar: mode toggle, soft selection (falloff on, radius, shape), select all, count
    this.modeBtn = el('button', { class: 'sp-mode', text: 'Edit points', title: 'Spine points mode (K): every spine shows its points in the 3D view. Click a point (Shift / Ctrl toggles), drag a box on empty space to select points of several spines (Shift adds, Ctrl removes), Ctrl+A selects all, Esc clears. W / E / R move, rotate or scale them together; the part selection is left alone. Right-drag orbits.', onclick: () => hooks.setPointMode && hooks.setPointMode(!(hooks.pointMode && hooks.pointMode())) });
    this.foOn = el('input', { type: 'checkbox', title: 'Soft selection: unselected points of enabled spines near the selected ones follow a move / rotate / scale partly, fading to nothing at the radius (measured from the nearest selected point when the drag starts). Only in the Spine points mode.' });
    this.foOn.addEventListener('change', guard(() => hooks.setFalloff && hooks.setFalloff({ on: this.foOn.checked })));
    this.foR = el('input', { type: 'number', class: 'num sp-fo-r', min: FALLOFF_LIMITS.min * 100, max: FALLOFF_LIMITS.max * 100, step: 1, title: 'Falloff radius in cm: points this far from the nearest selected point no longer follow. Alt+wheel in the 3D view or [ ] change it, also while dragging.' });
    this.foR.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.foR.blur(); e.stopPropagation(); });
    this.foR.addEventListener('change', guard(() => { const v = Number(this.foR.value); if (Number.isFinite(v) && v > 0 && hooks.setFalloff) hooks.setFalloff({ radius: v / 100 }); }));
    this.foShape = el('select', { title: 'Falloff shape: smooth (soft at both ends), linear, sharp (drops quickly near the selection), dome (stays high, drops at the edge)' }, FALLOFF_SHAPES.map((s) => el('option', { value: s, text: s })));
    this.foShape.addEventListener('change', guard(() => hooks.setFalloff && hooks.setFalloff({ shape: this.foShape.value })));
    this.ptCount = el('span', { class: 'muted sp-ptcount' });
    this.allBtn = el('button', { text: 'all', title: 'Select every point of every spine (Ctrl+A in the Spine points mode)', onclick: () => hooks.selectAllPoints && hooks.selectAllPoints() });
    this.bar = el('div', { class: 'row sp-pointsbar' }, [
      this.modeBtn,
      el('label', { class: 'sp-fo', title: this.foOn.title }, [this.foOn, ' falloff']),
      this.foR, el('span', { class: 'muted', text: 'cm' }), this.foShape, this.allBtn, this.ptCount,
    ]);
    container.append(
      el('div', { class: 'row buttons' }, [
        el('button', { text: '+ Spine', title: 'Draw a spine: select the parts (or groups) it should bend, then drag ONE line down their middle in the sketch pad (it switches to Draw → new spine; any plane, including free 3D). Drag its points in the 3D view to bend them.', onclick: () => hooks.drawSpine && hooks.drawSpine() }),
      ]),
      this.bar,
      this.list,
    );
    this._sig = null;
    this.render();
  }

  /** The Spine points bar: mode, falloff settings, selected point count. */
  _renderBar() {
    const st = this.store, h = this.hooks;
    const mode = !!(h.pointMode && h.pointMode());
    const f = (h.falloff && h.falloff()) || DEFAULT_FALLOFF;
    this.modeBtn.classList.toggle('on', mode);
    this.bar.classList.toggle('active', mode);
    this.foOn.checked = !!f.on;
    if (document.activeElement !== this.foR) this.foR.value = String(round(f.radius * 100, 1));
    this.foShape.value = f.shape;
    this.foR.disabled = this.foShape.disabled = !f.on;
    const n = st.spinePts.size;
    const nS = new Set([...st.spinePts].map((k) => k.slice(0, k.lastIndexOf(':')))).size;
    this.ptCount.textContent = n ? `${n} pt${n === 1 ? '' : 's'}${nS > 1 ? ` / ${nS} spines` : ''}` : '';
    this.ptCount.title = n ? `${n} spine point${n === 1 ? '' : 's'} selected${nS > 1 ? ` on ${nS} spines` : ''}` : '';
    this.bar.hidden = !(st.thing.spines || []).length && !mode;
  }

  render() {
    const st = this.store;
    this._renderBar();
    const spines = st.thing.spines || [];
    const sig = JSON.stringify([spines.map((s) => [s.id, s.name, s.enabled, s.targets, s.points.length]), st.spineId, st.thing.parts.map((p) => p.name)]);
    if (sig === this._sig) return;
    const focusedKey = document.activeElement && this.list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    this._sig = sig;
    this.list.innerHTML = '';
    this.list.removeAttribute('title');
    if (!spines.length) { this.list.title = 'No spines. Select parts, press + Spine and draw a line down their middle.'; return; }
    for (const s of spines) {
      const active = s.id === st.spineId;
      const name = el('input', { type: 'text', value: s.name, class: 'pl-name', title: 'spine name' });
      name.dataset.key = s.id + ':name';
      name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); e.stopPropagation(); });
      name.addEventListener('change', guard(() => updSpine(st, s.id, 'rename spine', (q) => { q.name = name.value.trim() || q.id; })));
      const on = el('input', { type: 'checkbox', checked: s.enabled !== false, title: 'enabled: untick to see the model without this spine' });
      on.addEventListener('change', guard(() => updSpine(st, s.id, on.checked ? 'enable spine' : 'disable spine', (q) => { q.enabled = on.checked; })));
      const nT = s.targets.groups.length + s.targets.parts.length;
      const tgt = el('span', { class: 'muted sp-targets', text: nT ? `→ ${describeTargets(st.thing, s.targets)}` : '→ nothing', title: nT ? `bends ${describeTargets(st.thing, s.targets)}` : 'Assigned to nothing: it bends nothing until you add targets (Inspector → Spine → add selection)' });
      const row = el('div', { class: 'plane-item spine-item' + (active ? ' sel primary' : ''), title: `${s.id} · ${s.points.length} points — click to show / edit it` }, [
        el('div', { class: 'pl-top' }, [
          el('span', { class: 'pl-swatch sp-swatch' }),
          on, name,
          el('button', { class: 'danger', text: '×', title: 'Delete spine', onclick: (e) => { e.stopPropagation(); this.hooks.remove && this.hooks.remove(s.id); } }),
        ]),
        el('div', { class: 'pl-bottom' }, [tgt, el('span', { class: 'muted sp-npts', text: `${s.points.length} pts`, title: `${s.points.length} control points` })]),
      ]);
      row.addEventListener('click', (e) => {
        if (e.target.closest('input, button, label')) return;
        st.selectSpine(active ? null : s.id);
      });
      this.list.append(row);
    }
    if (focusedKey) {
      const f = this.list.querySelector(`[data-key="${CSS.escape(focusedKey)}"]`);
      if (f) f.focus();
    }
  }
}

/**
 * Inspector group for the active spine. add(ctl) registers a { el, refresh } control with the inspector.
 * Returns the <details> element.
 */
export function spineSection(store, add, hooks = {}) {
  const S = () => store.activeSpine;
  const id = S().id;
  const upd = (label, fn) => updSpine(store, id, label, fn);
  const selIdx = () => store.spinePointList.filter((q) => q.spineId === id).map((q) => q.index);
  const perPoint = (field) => () => {
    const s = S(), ii = selIdx();
    if (!s || !ii.length) return undefined;
    const v0 = s[field][ii[0]];
    return ii.every((i) => s[field][i] === v0) ? v0 : MIXED;
  };
  const setPerPoint = (field, label) => (v) => {
    const ii = selIdx();
    if (!ii.length) { setStatus('Select spine points first (click them in the 3D view)', 'warn'); return; }
    upd(label, (s) => { for (const i of ii) s[field][i] = v; });
  };

  // targets: chips with ×, and buttons that use the part selection
  const chips = el('div', { class: 'sp-chips' });
  const targetsRow = el('div', { class: 'row' }, [el('label', { class: 'lbl', text: 'targets', title: 'What this spine bends: parts, or whole groups (parts added to a group later follow). Nothing = it does nothing.' }), el('div', { class: 'ctl' }, [chips])]);
  const renderChips = () => {
    const s = S();
    if (!s) return;
    const sig = JSON.stringify([s.targets, store.thing.parts.map((p) => [p.id, p.name])]);
    if (chips.dataset.sig === sig) return;
    chips.dataset.sig = sig;
    chips.innerHTML = '';
    const chip = (text, title, rm) => el('span', { class: 'sp-chip', title }, [text, el('button', { class: 'sp-x', text: '×', title: 'remove this target', onclick: rm })]);
    for (const g of s.targets.groups) chips.append(chip(`▦ ${g}`, `group '${g}': every part in it`, () => upd('remove spine target', (q) => { q.targets.groups = q.targets.groups.filter((x) => x !== g); })));
    for (const pid of s.targets.parts) {
      const p = store.getPart(pid);
      chips.append(chip(p ? p.name : pid, `part ${pid}`, () => upd('remove spine target', (q) => { q.targets.parts = q.targets.parts.filter((x) => x !== pid); })));
    }
    if (!s.targets.groups.length && !s.targets.parts.length) chips.append(el('span', { class: 'muted', text: 'nothing (it bends nothing)' }));
  };
  const setTargets = (label, mode) => () => {
    const sel = targetsFromSelection(store, { groupsOnly: mode === 'groups' });
    if (!sel.groups.length && !sel.parts.length) { setStatus('Select the parts (or a whole group) the spine should bend first', 'warn'); return; }
    upd(label, (q) => {
      if (mode === 'set') q.targets = { groups: sel.groups, parts: sel.parts };
      else q.targets = { groups: [...new Set([...q.targets.groups, ...sel.groups])], parts: [...new Set([...q.targets.parts, ...sel.parts])] };
    });
  };
  const targetBtns = el('div', { class: 'row buttons' }, [
    el('button', { text: 'add selection', title: 'Add the selected parts. A group whose parts are all selected is added as the group.', onclick: setTargets('spine targets: add selection', 'add') }),
    el('button', { text: 'set to selection', title: 'Replace the targets with the selected parts (whole groups as groups).', onclick: setTargets('spine targets: set to selection', 'set') }),
    el('button', { text: '+ their groups', title: 'Add the groups of the selected parts (every part in them, now and later).', onclick: setTargets('spine targets: add groups', 'groups') }),
  ]);

  const info = el('span', { class: 'muted' });
  const pointsRow = el('div', { class: 'row sp-points' }, [el('label', { class: 'lbl', text: 'points' }), el('div', { class: 'ctl' }, [info,
    el('button', { text: '+ point', title: 'Insert a control point after the selected point (else in the longest stretch), on the rest curve and the bent curve at the same place.', onclick: () => {
      const ii = selIdx();
      const at = ii.length ? Math.max(...ii) : -1;
      upd('add spine point', (q) => { Object.assign(q, insertSpinePoint(q, at === q.points.length - 1 ? at - 1 : at)); });
      store.setSpinePoints([]); // indices moved
    } }),
    el('button', { text: '− point', title: 'Remove the selected control points (a spine keeps at least 2).', onclick: () => {
      const ii = selIdx();
      if (!ii.length) { setStatus('Select the spine points to remove (click them in the 3D view)', 'warn'); return; }
      if (S().points.length - ii.length < 2) { setStatus('A spine needs at least 2 points', 'warn'); return; }
      upd('remove spine points', (q) => { Object.assign(q, removeSpinePoints(q, ii)); });
      store.setSpinePoints([]);
    } }),
    el('button', { text: 'all', title: 'Select every control point of this spine', onclick: () => store.setSpinePoints(S().points.map((_, i) => id + ':' + i)) }),
  ])]);

  const ctls = [
    add(textInput('name', () => (S() || {}).name, (v) => upd('rename spine', (q) => { q.name = (v || '').trim() || q.id; }))),
    add(checkInput('enabled', () => (S() || {}).enabled !== false, (v) => upd(v ? 'enable spine' : 'disable spine', (q) => { q.enabled = !!v; }), { title: 'Untick to see the model without this spine' })),
    add({ el: targetsRow, refresh: renderChips }),
    targetBtns,
    add(slider('radius', () => (S() || {}).radius ?? null, (v) => upd('spine radius', (q) => { q.radius = v; }), {
      min: 0.01, max: 2, step: 0.005, nullable: true, disp: LEN_CM, nullText: 'unlimited',
      nullLabel: 'limit the reach: tick to bend only what is within this distance of the drawn (rest) curve (fades out by 1.5 × the radius); unticked = unlimited',
      title: 'How far from the drawn curve the spine reaches. Unlimited by default.',
    })),
    add(slider('fade', () => (S() || {}).fade ?? SPINE_FADE, (v) => upd('spine fade', (q) => { q.fade = v; }), {
      min: 0, max: 0.3, step: 0.005, disp: LEN_CM,
      title: 'Where a target part is fused with parts the spine does not bend, vertices of those parts this close to a target part follow partly, so the skin does not tear at the join. 0 = hard cut.',
    })),
    add({ el: pointsRow, refresh: () => {
      const s = S(); if (!s) return;
      const n = selIdx().length, other = store.spinePts.size - n;
      info.textContent = `${s.points.length}${n ? ` · ${n} selected` : ''}${other > 0 ? ` (+${other} on other spines)` : ''} `;
      info.title = other > 0 ? 'Twist, scale and − point act on this spine\'s selected points only; the gizmo moves all of them.' : '';
    } }),
    add(slider('twist°', perPoint('twist'), setPerPoint('twist', 'spine twist'), { min: -360, max: 360, step: 1, title: 'Turn of the cross-section about the curve at the selected points of THIS spine (blends smoothly between points). Selected points of other spines are not changed: click one of their points to inspect that spine. Select points in the 3D view first.' })),
    add(slider('scale', perPoint('scale'), setPerPoint('scale', 'spine scale'), { min: 0.1, max: 3, step: 0.01, title: 'Thickness around the curve at the selected points of THIS spine (scales the offset from the curve, not the length). Selected points of other spines are not changed.' })),
    el('div', { class: 'row buttons' }, [
      el('button', { text: 'reset to rest', title: 'Put the points back on the drawn curve (the model goes back to unbent; twist and scale stay)', onclick: () => upd('reset spine to rest', (q) => { q.points = q.rest.map((p) => p.slice()); }) }),
      el('button', { text: 'reset twist / scale', title: 'Twist 0 and scale 1 at every point', onclick: () => upd('reset spine twist / scale', (q) => { q.twist = q.twist.map(() => 0); q.scale = q.scale.map(() => 1); }) }),
      el('button', { class: 'danger', text: 'Delete', title: 'Delete this spine', onclick: () => hooks.remove && hooks.remove(id) }),
    ]),
  ];
  const s = S();
  return section(`Spine · ${s.name}`, ctls, { key: 'spine' });
}
