// Right-hand inspector: Part fields (one or many selected), dummy-plane fields, Thing settings,
// output (vertex colours, LODs), ambient occlusion, painter options + presets, paint rules.
//
// Controls are built once per selection; on document changes each control re-reads its value
// (skipping the one that currently has focus so typing is never clobbered). Sliders commit on
// release (see controls.js). Every section is collapsible and remembers its state.
//
// Multi-selection: a field shows the shared value, or a "mixed" placeholder when the selected
// parts differ; editing a field writes that one field to every selected part (one undo step).
// Transform with several selected: position shows the centroid and editing it MOVES the whole
// selection by the difference; rotation / scale are done with the gizmo (rigid set about the
// selection centre).

import { rememberCurve } from './newPartDefaults.js';
import { el, guard, round, setStatus } from './util.js';
import { DEFAULT_SETTINGS, DEFAULT_INFLATE } from '../src/pipeline/defaults.js';
import { getAoDefaults } from './store.js';
import { MIXED, nextCtlId, slider, textInput, colorInput, selectInput, checkInput, vecInput, section, hintRow, fmtLen } from './controls.js';
import { explainPart, analyzeGroups, groupOf, fuseOf, builtVoxel } from './blendInfo.js';
import { paintControl, paintKeys, presetBar, rulesEditor, normalizeDrivers, normalizeExamples, partOverrideEditor, overrideActive } from './paintPanel.js';
import { CENTRE_PIVOT_TITLE } from './partsPanel.js';
import { effectiveDeform, principalAngle, pivotToEnd, deformWarnings, DEFORM_RANGES, DEFORM_LIMITS } from './deformEdit.js';
import { outlineCentre } from './pivot.js';
import { spineSection } from './spinePanel.js';

export { MIXED };

const LEN_CM = { k: 100, unit: 'cm' };
const LEN_MM = { k: 1000, unit: 'mm' };

export const VERTEX_COLOR_MODES = [
  { value: 'ao', label: 'Occlusion only', desc: 'COLOR_0 = occlusion (multiplies the texture in the shader). The default.' },
  { value: 'paint', label: 'Painted colour × occlusion', desc: 'COLOR_0 = the baked texture sampled per vertex × occlusion: the model looks painted even with NO texture (good for small / distant props and untextured LODs). The exported GLB material is then texture-less by design (the PNG is still written next to it).' },
  { value: 'none', label: 'None', desc: 'No vertex colours in the export.' },
];
export const MAX_LODS = 4;

/** The part's fine-detail voxel slider: disabled unless every selected part has fine detail on. */
function detailVoxelCtl(ctl, detailOn) {
  const refresh = ctl.refresh;
  ctl.refresh = () => {
    refresh();
    const on = detailOn() === true;
    for (const inp of ctl.el.querySelectorAll('input')) {
      if (inp.type === 'checkbox') inp.disabled = !on;
      else if (!on) inp.disabled = true;
    }
    ctl.el.classList.toggle('disabled', !on);
  };
  return ctl;
}

export class Inspector {
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    // { duplicate, mirror, remove, focus, groupSelected, fuseSelected, separateSelected, selectSameGroup,
    //   selectSameColor, clearTouchups, buildGroups(), lastBuild(), resimplify(), addPoints(), smoothPoints(),
    //   previewDriver(id), previewRuleId(), driverData(), rulesOpen(open),
    //   teddy() (src/teddy module or null), previewInfo(id) ({ zMin, zMax } of the flat inflation), deformOpen(open) }
    this.hooks = hooks;
    this.controls = [];
    this.paintDefaults = null;
    this.paintMeta = {};
    this.aoAvailable = null; // null = unknown, true/false once src/surface/ao.js was probed
    this.groupList = el('datalist', { id: 'groups-' + nextCtlId() });
    this._sig = null;
    this.rebuild();
  }

  /**
   * defaults = DEFAULT_PAINT; controls = PAINT_CONTROLS (slider ranges), directions = STROKE_DIRECTIONS,
   * meta = { drivers: PAINT_RULE_DRIVERS, defaultRule: DEFAULT_PAINT_RULE, examples: PAINT_RULE_EXAMPLES, evalDrivers: bool } (all optional).
   */
  setPaintDefaults(defaults, controls = null, directions = null, meta = {}) {
    this.paintDefaults = defaults && typeof defaults === 'object' ? defaults : null;
    this.paintControls = controls && typeof controls === 'object' ? controls : null;
    this.strokeDirections = Array.isArray(directions) ? directions : null;
    this.paintMeta = meta || {};
    this.rebuild();
  }

  setAoAvailable(on) { this.aoAvailable = !!on; this.rebuild(); }

  _selSig() { return JSON.stringify(this.store.selectedIds); }

  /** (fn) => (value, final) => writes fn(part, value) to every selected part (one undo step). */
  _partSetter(field) {
    return (fn) => (v) => {
      const ids = this.store.selectedParts.map((p) => p.id);
      if (!ids.length) return;
      this.store.updateParts(ids, field, (p) => fn(p, v));
      this.store.endGesture();
    };
  }

  /** Getter for a value shared by all selected parts, MIXED if they differ. */
  _shared(fn) {
    return () => {
      const ps = this.store.selectedParts;
      if (!ps.length) return undefined;
      const v0 = fn(ps[0]);
      const k0 = JSON.stringify(v0 ?? null);
      for (let i = 1; i < ps.length; i++) if (JSON.stringify(fn(ps[i]) ?? null) !== k0) return MIXED;
      return v0;
    };
  }

  _actions() {
    const h = this.hooks;
    const call = (k) => () => h[k] && h[k]();
    return el('div', { class: 'row buttons' }, [
      el('button', { text: 'Duplicate', title: 'Ctrl+D', onclick: call('duplicate') }),
      el('button', { text: 'Mirror X', title: 'M — mirrored copy across the YZ plane', onclick: call('mirror') }),
      el('button', { text: 'Focus', title: 'F', onclick: call('focus') }),
      el('button', { class: 'danger', text: 'Delete', title: 'Del', onclick: call('remove') }),
    ]);
  }

  rebuild() {
    const c = this.container;
    const scroll = c.parentElement ? c.parentElement.scrollTop : 0;
    c.innerHTML = '';
    this.controls = [];
    this._sig = this._selSig();
    const add = (ctl) => { this.controls.push(ctl); return ctl.el; };
    const parts = this.store.selectedParts;
    const dummies = this.store.selectedDummies;
    c.append(this.groupList);
    this._spineSig = this.store.spineId;
    if (this.store.activeSpine) c.append(spineSection(this.store, add, { remove: this.hooks.removeSpine }));

    if (parts.length) this._buildParts(c, add, parts, dummies);
    else if (dummies.length) this._buildDummies(c, add, dummies);
    else c.title = 'Nothing selected. Click a part in the viewport or the list (Ctrl/Shift+click adds). Box-select: the Select tool (Q), or Shift+drag on empty space.';
    if (parts.length || dummies.length) c.removeAttribute('title');

    this._buildThing(c, add, !parts.length && !dummies.length);
    if (parts.length) {
      // per-part paint override: the last group, right under the Thing's paint groups
      const multi = parts.length > 1;
      const ovTag = el('span', { class: 'muted sum-count' });
      this.controls.push({ el: ovTag, refresh: () => { const n = this.store.selectedParts.filter(overrideActive).length; ovTag.textContent = n ? (multi ? ` (${n} on)` : ' (on)') : ''; } });
      c.append(section(multi ? `Paint override · ${parts.length} parts` : `Paint override · ${parts[0].name || parts[0].id}`,
        [add(partOverrideEditor(this.store, { defaults: this.paintDefaults || {}, specs: this.paintControls || {}, directions: this.strokeDirections }))],
        { key: 'paintOverride', extra: ovTag }));
    }
    this.refresh();
    if (c.parentElement) c.parentElement.scrollTop = scroll;
  }

  // ---- blending explanation (part section) -----------------------------------------------

  _blendExplain(parts) {
    const box = el('div', { class: 'blend-explain' });
    const txt = el('div', { class: 'be-text' });
    const fixes = el('div', { class: 'row buttons be-fixes' });
    box.append(txt, fixes);
    let lastKey = null;
    const refresh = () => {
      const ps = this.store.selectedParts;
      const p = this.store.selected || ps[0];
      if (!p) return;
      const info = explainPart(p, this.store.thing, { buildGroups: this.hooks.buildGroups ? this.hooks.buildGroups() : null });
      const groups = new Set(ps.map(groupOf));
      const multi = ps.length > 1 ? ` (${ps.length} selected in ${groups.size} group${groups.size > 1 ? 's' : ''}; showing the primary part "${p.name}")` : '';
      const key = info.text + multi + info.fixes.map((f) => f.id).join();
      const preview = this.hooks.mode && this.hooks.mode() !== 'full';
      box.title = preview ? 'Preview mode shows the raw, un-fused parts — blending only shows in a Full build (B).' : '';
      if (key === lastKey) return;
      lastKey = key;
      box.className = 'blend-explain be-' + info.state;
      txt.textContent = info.text + multi;
      fixes.innerHTML = '';
      for (const f of info.fixes) fixes.append(el('button', { text: f.label, title: f.title, onclick: guard(() => this._applyFix(f.id, p.id), 'fix') }));
      fixes.hidden = !info.fixes.length;
    };
    return { el: box, refresh };
  }

  _applyFix(id, partId) {
    const st = this.store;
    const part = st.getPart(partId);
    if (!part) return;
    const s = st.thing.settings;
    const g = fuseOf(part, st.thing);
    if (id === 'fuseGroup') {
      const ids = st.thing.parts.filter((p) => fuseOf(p, st.thing) === g).map((p) => p.id);
      st.updateParts(ids, `fuse group ${g}`, (p) => { p.merge = true; });
      setStatus(`'${g}' is now fused (merge on for ${ids.length} part${ids.length > 1 ? 's' : ''}) — visible in a Full build`, 'ok');
    } else if (id === 'fineDetail') {
      st.updatePart(partId, 'fine detail', (p) => { p.detail = true; });
      setStatus(`Fine detail on for "${part.name}" — visible in a Full build (B)`, 'ok');
    } else if (id === 'raiseBlend') {
      const built = this.hooks.buildGroups ? (this.hooks.buildGroups() || []).find((x) => x && x.name === g) : null;
      const voxel = builtVoxel(part, built, s);
      const v = round(voxel * 2, 4);
      st.updatePart(partId, 'blend', (p) => { p.blend = v; });
      setStatus(`Blend of "${part.name}" set to ${fmtLen(v)}`, 'ok');
    } else if (id === 'lowerVoxel') {
      const blend = part.blend != null ? part.blend : s.blend;
      const v = Math.max(0.004, round(blend / 2, 4));
      st.update('settings.voxelSize', (d) => { d.settings.voxelSize = v; });
      setStatus(`Voxel size set to ${fmtLen(v)} (finer, slower builds)`, 'ok');
    }
    st.endGesture();
  }

  _buildParts(c, add, parts, dummies) {
    const multi = parts.length > 1;
    const S = this._partSetter.bind(this);
    const G = this._shared.bind(this);
    const one = () => this.store.selected || parts[0];
    const h = this.hooks;
    const partCtls = [];
    if (!multi) partCtls.push(add(textInput('name', () => one().name, S('name')((p, v) => { p.name = v || p.id; }))));
    partCtls.push(
      add(colorInput('colour', G((p) => p.color), S('color')((p, v) => { p.color = v; }))),
      add(colorInput('colour 2', G((p) => p.color2), S('color2')((p, v) => { p.color2 = v; }), { nullable: true, nullLabel: 'use a secondary colour the painter mixes in' })),
      add(selectInput('op', ['add', 'subtract'], G((p) => p.op), S('op')((p, v) => { p.op = v; }), { title: 'subtract carves this part out of its (fused) group' })),
    );
    const blendCtls = [
      add(textInput('group', G((p) => p.group), S('group')((p, v) => { p.group = (v || 'main').trim() || 'main'; }), { list: this.groupList.id, title: 'A group keeps parts together in the list. Parts fuse across groups unless a group is isolated (tick isolate on the group in the Parts list); an isolated group becomes its own output mesh.' })),
      add(checkInput('merge', G((p) => p.merge !== false), S('merge')((p, v) => { p.merge = !!v; }), { title: 'A group is fused (smooth-union + re-mesh) if ANY of its parts has merge on' })),
      add(checkInput('fine detail', G((p) => p.detail === true), S('detail')((p, v) => { if (v) p.detail = true; else { delete p.detail; delete p.detailVoxel; } }), { title: 'Keep small details of this part when it is fused into something big. A big fused group gets a coarser voxel than the one you set (the grid has a size cap, see Thing settings), which melts fingers, faces and knobs away. With fine detail on, the area around this part, including where it joins its neighbours, is fused at the voxel size you set in a finer nested grid, so the details and their blended joins survive. Costs build time and memory; does nothing when the voxel was not raised or the part is not fused. Full build only.' })),
      add(detailVoxelCtl(slider('detail voxel', G((p) => (p.detailVoxel > 0 ? p.detailVoxel : null)), S('detailVoxel')((p, v) => { if (v > 0) p.detailVoxel = v; else delete p.detailVoxel; }), {
        min: 0.001, max: 0.05, step: 0.0005, nullable: true, disp: LEN_MM, nullText: "Thing's voxel size",
        nullLabel: "own fine-detail voxel size (unchecked = the Thing's voxel size)",
        title: "Voxel size for this part's fine detail area (needs fine detail ticked). Smaller than the Thing's voxel size for extra-fine parts (works even when the group's voxel was not raised); larger for cheaper detail on a big raised group. At most 8 x finer than the group's voxel. Parts sharing one fine area use the smallest of their sizes. At or above the group's voxel it does nothing.",
      }), G((p) => p.detail === true))),
      add(slider('blend', G((p) => p.blend), S('blend')((p, v) => { p.blend = v; }), {
        min: 0, max: 0.2, step: 0.001, nullable: true, disp: LEN_CM, nullText: 'Thing default',
        nullLabel: 'own fillet radius (unchecked = the Thing\'s default blend)',
        title: 'Fillet radius where this part melts into the others of its fused group (touching parts join with the larger of their two blends). Needs about 2 x the voxel size to read clearly; large blends make full builds 3-5x slower.',
      })),
      hintRow('Blend reads clearly from about 2 × the voxel size; very large blends make full builds 3–5× slower.'),
      add(this._blendExplain(parts)),
      el('div', { class: 'row buttons' }, [
        el('button', { text: 'Fuse selected', title: 'Put the selected parts into one group and turn merge on, so they melt together (Full build)', onclick: () => h.fuseSelected && h.fuseSelected() }),
        el('button', { text: 'Separate selected', title: 'Give each selected part its own un-fused group (merge off): no blending', onclick: () => h.separateSelected && h.separateSelected() }),
        el('button', { text: 'Group selected', title: 'Put the selected parts into one NEW group (merge unchanged)', onclick: () => h.groupSelected && h.groupSelected() }),
      ]),
      el('div', { class: 'row buttons' }, [
        el('button', { text: 'Same group', title: 'Select every part in these groups', onclick: () => h.selectSameGroup && h.selectSameGroup() }),
        el('button', { text: 'Same colour', title: 'Select every part with these colours', onclick: () => h.selectSameColor && h.selectSameColor() }),
      ]),
    ];
    const outlineCtls = [
      add(checkInput('smooth', G((p) => p.outline.smooth !== false), S('smooth')((p, v) => { p.outline.smooth = !!v; }), { title: 'smooth curve through the points (unchecked = straight polygon)' })),
      add(slider('roundness', G((p) => (typeof p.outline.tension === 'number' ? p.outline.tension : 1)), S('tension')((p, v) => { p.outline.tension = v; rememberCurve('tension', v); }), {
        min: 0, max: 1.5, step: 0.01, title: 'outline.tension: 0 = straight lines between the points, 1 = rounded (default), 1.5 = loopier',
      })),
      add(slider('resample spacing', G((p) => p.inflate.edgeLen), S('edgeLen')((p, v) => { p.inflate.edgeLen = Math.max(0.002, v); rememberCurve('edgeLen', v); }), {
        min: 0.003, max: 0.15, step: 0.001, disp: LEN_CM, title: 'inflate.edgeLen: distance between the points the curve is resampled to (= mesh density). The sketch pad shows them as ticks.',
      })),
      add(slider('unevenness', G((p) => p.inflate.jitter), S('jitter')((p, v) => { p.inflate.jitter = v; rememberCurve('jitter', v); }), {
        min: 0, max: 1, step: 0.01, title: 'inflate.jitter: 0 = evenly spaced samples, 1 = very uneven spacing and interior wobble',
      })),
      el('div', { class: 'row buttons' }, [
        el('button', { text: 'Re-simplify', title: 'Reduce the control points with the sketch pad\'s simplify amount (the original points are kept while you edit, so it can go back up)', onclick: () => h.resimplify && h.resimplify() }),
        el('button', { text: 'Add points', title: 'Insert a point in the middle of every edge', onclick: () => h.addPoints && h.addPoints() }),
        el('button', { text: 'Smooth points', title: 'Relax the control points (sharp points stay)', onclick: () => h.smoothPoints && h.smoothPoints() }),
      ]),
      hintRow(multi ? 'Roundness / spacing / unevenness apply to all selected parts. The sketch pad edits the primary (last clicked) part.' : 'Edit points in the sketch pad below; its toolbar has the same curve controls.'),
    ];
    const I = (k) => G((p) => (p.inflate || {})[k]);
    const inflateCtls = [
      add(slider('puff', I('puff'), S('puff')((p, v) => { p.inflate.puff = v; }), { min: 0, max: 3, step: 0.01, title: 'height of the pillow (0 = flat sheet)' })),
      add(slider('max thick', I('maxThickness'), S('maxThickness')((p, v) => { p.inflate.maxThickness = v; }), { min: 0.002, max: 0.5, step: 0.001, nullable: true, disp: LEN_CM, nullText: 'none', title: 'clamp half-thickness -> rounded slab' })),
      add(selectInput('back', ['mirror', 'flat'], I('back'), S('back')((p, v) => { p.inflate.back = v; }))),
      add(slider('extrude', I('extrude'), S('extrude')((p, v) => { p.inflate.extrude = Math.max(0, v); }), { min: 0, max: 1, step: 0.001, disp: LEN_CM, title: 'push the back surface to -Z, adds side walls' })),
      el('div', { class: 'row' }, [el('button', { text: 'reset inflate', onclick: () => S('inflate')((p) => { p.inflate = { ...DEFAULT_INFLATE }; })(null) })]),
    ];
    const deformCtls = this._buildDeform(add, multi);
    let transformCtls;
    const pivotBtn = el('div', { class: 'row buttons' }, [
      el('button', { text: multi ? 'Centre pivots' : 'Centre pivot', title: CENTRE_PIVOT_TITLE, onclick: () => h.centrePivot && h.centrePivot() }),
    ]);
    if (!multi && !dummies.length) {
      const T = (k) => () => one().transform[k];
      transformCtls = [
        add(vecInput('position', T('position'), S('position')((p, v) => { p.transform.position = v; }), 0.01)),
        add(vecInput('rotation°', T('rotation'), S('rotation')((p, v) => { p.transform.rotation = v; }), 1)),
        add(vecInput('scale', T('scale'), S('scale')((p, v) => { p.transform.scale = v; }), 0.01)),
        pivotBtn,
        hintRow('The position is the pivot: the gizmo rotates / scales about it. Centre pivot (C) puts it in the middle of the shape.'),
      ];
    } else {
      // centroid of the selected items' positions; editing it moves everything by the difference
      const centroid = () => {
        const all = [...this.store.selectedParts.map((p) => p.transform.position), ...this.store.selectedDummies.map((d) => d.position)];
        const s = [0, 0, 0];
        for (const p of all) for (let i = 0; i < 3; i++) s[i] += p[i];
        return all.length ? s.map((x) => round(x / all.length, 5)) : s;
      };
      const moveTo = (v) => {
        const c0 = centroid();
        const d = v.map((x, i) => x - c0[i]);
        const ids = new Set(this.store.selectedIds);
        const sh = (p) => p.map((x, i) => round(x + d[i], 5));
        this.store.update('move selection', (doc) => {
          for (const p of doc.parts) if (ids.has(p.id)) p.transform.position = sh(p.transform.position);
          for (const q of doc.dummies || []) if (ids.has(q.id)) q.position = sh(q.position);
        });
      };
      const pm = h.pivotMode ? h.pivotMode() : 'center';
      transformCtls = [
        add(vecInput('centre', centroid, moveTo, 0.01)),
        ...(parts.length ? [pivotBtn] : []),
        hintRow(`Editing the centre moves the whole selection. Rotate / scale it with the gizmo (E / R): ${pm === 'own' ? 'each part turns / scales about its own pivot' : pm === 'average' ? 'it pivots about the average of the parts\' centres' : 'it pivots about the centre of the selection\'s bounding box'} (toolbar "pivot:" menu).`),
      ];
    }
    const title = multi || dummies.length
      ? `${parts.length} part${parts.length > 1 ? 's' : ''}${dummies.length ? ` + ${dummies.length} plane${dummies.length > 1 ? 's' : ''}` : ''} selected`
      : `Part · ${parts[0].id}`;
    c.append(
      section(title, [...partCtls, this._actions()], { key: 'part' }),
      section('Grouping & blending', blendCtls, { key: 'blending' }),
      section('Outline (curve)', outlineCtls, { key: 'outline' }),
      section('Inflate', inflateCtls, { key: 'inflate' }),
      section('Bend / twist / flare', deformCtls, { key: 'deform', open: false, onToggle: (open) => h.deformOpen && h.deformOpen(open) }),
      section('Transform', transformCtls, { key: 'transform' }),
    );
  }

  // ---- bend / twist / flare (part.deform, see app/deformEdit.js and src/teddy/deform.js) ------

  /** Resolved (smooth) outline of a part in its local plane, for extents and centres. */
  _curveOf(p) {
    const teddy = this.hooks.teddy ? this.hooks.teddy() : null;
    if (teddy && typeof teddy.resolveOutline === 'function' && p.outline.points.length >= 3) {
      try {
        const c = teddy.resolveOutline(p.outline, { edgeLen: Math.max(0.002, Math.min((p.inflate && p.inflate.edgeLen) || 0.03, 0.01)), jitter: 0 });
        if (Array.isArray(c) && c.length >= 3) return c;
      } catch { /* control points */ }
    }
    return p.outline.points;
  }

  /**
   * (label, apply(d, v, part)) -> { set, live }: writes deform fields to every selected part. A part
   * without a deform starts from effectiveDeform (axis along its length, pivot in the middle), so
   * nothing is written until the user changes something. Slider drags write live, at most once a
   * frame, coalesced into ONE undo step that the release ('change') closes.
   */
  _deformWriter(label, apply) {
    let key = null, raf = 0, pending = null;
    const write = (v, coalesce) => {
      const ids = this.store.selectedParts.map((p) => p.id);
      if (!ids.length) return;
      this.store.updateParts(ids, label, (p) => { const d = effectiveDeform(p); apply(d, v, p); p.deform = d; }, coalesce ? { coalesce, gesture: true } : {});
    };
    const live = (v) => {
      if (!key) key = 'deform:' + label + ':' + nextCtlId();
      pending = v;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (key && pending != null) write(pending, key); });
    };
    const set = (v) => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      write(v, key);
      key = null; pending = null;
      this.store.endGesture();
    };
    return { set, live };
  }

  /** Apply fn(part) -> new deform | null (= remove) to each selected part, one undo step. */
  _deformEach(label, fn) {
    const ids = this.store.selectedParts.map((p) => p.id);
    if (!ids.length) return;
    this.store.updateParts(ids, label, (p) => {
      const d = fn(p);
      if (d === null) delete p.deform;
      else if (d) p.deform = d;
    });
    this.store.endGesture();
  }

  _buildDeform(add, multi) {
    const G = this._shared.bind(this);
    const E = (k) => G((p) => effectiveDeform(p)[k]);
    const r5 = (v) => Math.round(v * 1e5) / 1e5;
    const field = (label, k, opts) => {
      const w = this._deformWriter(label, (d, v) => { d[k] = v; });
      return add(slider(label, E(k), w.set, { ...opts, live: w.live }));
    };
    // pivot slider ranges: the selected outlines' extent plus a margin (the number box takes any value)
    const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
    for (const p of this.store.selectedParts) for (const q of p.outline.points) for (let i = 0; i < 2; i++) { lo[i] = Math.min(lo[i], q[i]); hi[i] = Math.max(hi[i], q[i]); }
    const pivotField = (label, i) => {
      const pad = Number.isFinite(lo[i]) ? Math.max(0.02, (hi[i] - lo[i]) * 0.25) : 0.5;
      const min = Number.isFinite(lo[i]) ? Math.floor((lo[i] - pad) * 1000) / 1000 : -0.5, max = Number.isFinite(hi[i]) ? Math.ceil((hi[i] + pad) * 1000) / 1000 : 0.5;
      const w = this._deformWriter(label, (d, v) => { d.pivot = d.pivot.slice(); d.pivot[i] = r5(v); });
      return add(slider(label, G((p) => effectiveDeform(p).pivot[i]), w.set, { min, max, step: 0.001, disp: LEN_CM, live: w.live, title: 'deform.pivot: the point (in the outline\'s plane, the sketch pad\'s coordinates) that stays put. Drag the white diamond in the sketch pad.' }));
    };
    const ctls = [
      field('bend°', 'bend', { min: DEFORM_RANGES.bend[0], max: DEFORM_RANGES.bend[1], step: 1, title: `deform.bend: degrees the part curls over its WHOLE length along the axis (90 = a quarter turn end to end, wherever the pivot is). + curls the ends towards the front (+Z), − towards the back. The number box takes up to ±${DEFORM_LIMITS.bend}.` }),
      field('twist°', 'twist', { min: DEFORM_RANGES.twist[0], max: DEFORM_RANGES.twist[1], step: 1, title: `deform.twist: degrees the cross-section turns about the axis over the whole length (zero turn at the pivot). The number box takes up to ±${DEFORM_LIMITS.twist}.` }),
      field('flare', 'flare', { min: DEFORM_RANGES.flare[0], max: DEFORM_RANGES.flare[1], step: 0.01, title: `deform.flare: the cross-section is scaled by 1 + flare at the far (+axis) end and by 1 − flare as far the other way (1 at the pivot). Negative = tapers towards the +axis end. The number box takes up to ±${DEFORM_LIMITS.flare}.` }),
      field('axis angle°', 'angle', { min: DEFORM_RANGES.angle[0], max: DEFORM_RANGES.angle[1], step: 1, title: 'deform.angle: direction of the deformer axis in the outline\'s plane, degrees from local +X (the sketch pad\'s red axis). Drag the magenta knob in the sketch pad (Shift = 15° steps).' }),
      pivotField('pivot x', 0),
      pivotField('pivot y', 1),
      field('pivot z', 'depth', { min: -0.3, max: 0.3, step: 0.001, disp: LEN_CM, title: 'deform.depth: the pivot\'s depth, in front of (+) or behind (−) the outline\'s plane. The bend keeps its length at this depth (0 = at the outline plane: the front skin of a part with a flat back, the middle of a mirrored one), the twist turns about it and the flare scales about it. Move it behind the part to bend like a sheet wrapped round a pipe; the number box takes any value.' }),
      el('div', { class: 'row buttons' }, [
        el('button', { text: 'Pivot to centre', title: 'Put the deform pivot in the middle of the outline (the middle of the part stays put, both ends move)', onclick: guard(() => this._deformEach('bend pivot to centre', (p) => {
          const c = outlineCentre(p.outline, (o, opt) => { const t = this.hooks.teddy && this.hooks.teddy(); return t && t.resolveOutline ? t.resolveOutline(o, opt) : null; });
          return c ? { ...effectiveDeform(p), pivot: c } : undefined;
        }), 'pivot to centre') }),
        el('button', { text: 'Pivot to start', title: 'Move the deform pivot along the axis to the part\'s start (the −axis end): that end stays put and the other end curls', onclick: guard(() => this._deformEach('bend pivot to start', (p) => pivotToEnd(effectiveDeform(p), this._curveOf(p), 'start')), 'pivot to start') }),
        el('button', { text: 'Pivot to end', title: 'Move the deform pivot along the axis to the part\'s end (the +axis end, where the knob is)', onclick: guard(() => this._deformEach('bend pivot to end', (p) => pivotToEnd(effectiveDeform(p), this._curveOf(p), 'end')), 'pivot to end') }),
      ]),
      el('div', { class: 'row buttons' }, [
        el('button', { text: 'Axis: along length', title: 'Turn the deform axis to the outline\'s longest direction', onclick: guard(() => this._deformEach('bend axis along length', (p) => ({ ...effectiveDeform(p), angle: principalAngle(this._curveOf(p)) })), 'axis along length') }),
        el('button', { class: 'danger', text: 'Reset', title: 'Remove the bend / twist / flare from the selected part(s)', onclick: guard(() => { if (this.store.selectedParts.some((p) => p.deform)) this._deformEach('reset bend', (p) => (p.deform ? null : undefined)); }, 'reset bend') }),
      ]),
    ];
    // live warnings for the primary part (fold-through, facets) and the always-true notes
    const warn = el('div', { class: 'row hint deform-warn' });
    this.controls.push({ el: warn, refresh: () => {
      const p = this.store.selected || this.store.selectedParts[0];
      const info = p && this.hooks.previewInfo ? this.hooks.previewInfo(p.id) : null;
      const ws = p ? deformWarnings(p, { flat: info, points: this._curveOf(p) }) : [];
      const txt = ws.map((w) => '⚠ ' + w.text).join('\n');
      if (warn.textContent !== txt) warn.textContent = txt;
      warn.hidden = !ws.length;
    } });
    this._deformWarn = warn;
    ctls.push(
      warn,
      hintRow('In the sketch pad: the magenta line is the axis, drag the white diamond to move the pivot (the point that stays put) and the magenta knob to turn the axis (Shift = 15° steps). The pad always shows the flat outline you edit; the 3D view shows it bent.'),
      hintRow(`Order: flare, then twist, then bend. One deformer per part (for an S-bend, split the part). A tight bend on a thick part folds through itself on the inside; coarse parts bend in facets (lower "resample spacing").${multi ? ' Edits apply to every selected part (pivot values are each part\'s own local coordinates).' : ''}`),
    );
    return ctls;
  }

  /** Re-evaluate the bend warnings (called when new preview meshes arrive). */
  refreshDeformInfo() {
    const c = this.controls.find((x) => x.el === this._deformWarn);
    if (c) { try { c.refresh(); } catch (e) { console.error(e); } }
  }

  _buildDummies(c, add, dummies) {
    const ids = () => this.store.selectedDummies.map((d) => d.id);
    const G = (fn) => () => {
      const ds = this.store.selectedDummies;
      if (!ds.length) return undefined;
      const k0 = JSON.stringify(fn(ds[0]));
      return ds.every((d) => JSON.stringify(fn(d)) === k0) ? fn(ds[0]) : MIXED;
    };
    const setAll = (label, fn) => (v) => {
      const set = new Set(ids());
      this.store.update(label, (doc) => { for (const q of doc.dummies || []) if (set.has(q.id)) fn(q, v); });
      this.store.endGesture();
    };
    const ctls = [];
    if (dummies.length === 1) {
      const D = () => this.store.selectedDummies[0] || dummies[0];
      ctls.push(
        add(textInput('name', () => D().name, setAll('rename plane', (q, v) => { q.name = (v || '').trim() || 'plane'; }))),
        add(vecInput('position', () => D().position, setAll('plane position', (q, v) => { q.position = v; }), 0.01)),
        add(vecInput('rotation°', () => D().rotation, setAll('plane rotation', (q, v) => { q.rotation = v; }), 1)),
        add(vecInput('size m', () => D().size, setAll('plane size', (q, v) => { q.size = v.map((x) => Math.max(0.001, Math.abs(x))); }), 0.05, 2)),
      );
    }
    ctls.push(
      add(checkInput('occlude', G((d) => d.occlude), setAll('plane occlude', (q, v) => { q.occlude = !!v; }))),
      add(checkInput('catch shadow', G((d) => d.catchShadow), setAll('plane catch shadow', (q, v) => { q.catchShadow = !!v; }))),
      add(colorInput('bounce colour', G((d) => d.color || '#808080'), setAll('plane colour', (q, v) => { q.color = v; }), { title: 'colour this plane reflects onto nearby surfaces when the occlusion "bounce" is above 0' })),
      hintRow('Planes are helpers: occlude darkens nearby surfaces through AO (tinted by their bounce colour when AO bounce > 0), catch shadow exports a black alpha-blended contact-shadow mesh. The planes themselves are never exported. The gizmo\'s scale handles change the size.'),
      this._actions(),
    );
    const title = dummies.length === 1 ? `Plane · ${dummies[0].id}` : `${dummies.length} planes selected`;
    c.append(section(title, ctls, { key: 'plane' }));
  }

  _buildThing(c, add, openThing) {
    const st = (k) => () => this.store.thing.settings[k];
    const setS = (k) => (v) => {
      this.store.update('settings.' + k, (d) => { d.settings[k] = v; });
      this.store.endGesture();
    };
    const nTouch = () => (this.store.thing.touchups || []).length;
    const touchInfo = el('span', { class: 'muted' });
    const touchRow = el('div', { class: 'row' }, [
      el('label', { class: 'lbl', text: 'touch-ups' }),
      el('div', { class: 'ctl' }, [touchInfo, el('button', { text: 'clear', title: 'Remove every hand-painted touch-up', onclick: () => this.hooks.clearTouchups && this.hooks.clearTouchups() })]),
    ]);
    this.controls.push({ el: touchRow, refresh: () => { touchInfo.textContent = `${nTouch()} stroke${nTouch() === 1 ? '' : 's'} (Paint tool: P)`; } });
    const voxelNote = el('span', { class: 'muted' });
    this.controls.push({ el: voxelNote, refresh: () => {
      const gs = this.hooks.buildGroups ? this.hooks.buildGroups() : null;
      const v = this.store.thing.settings.voxelSize;
      const raised = (gs || []).filter((g) => g && g.merged && Number.isFinite(g.voxelSize) && g.voxelSize > v * 1.01);
      voxelNote.textContent = raised.length ? `last build raised it for ${raised.map((g) => `'${g.name}' → ${fmtLen(g.voxelSize)}${Number.isFinite(g.detailVoxelSize) ? ` (fine detail parts ${fmtLen(g.detailVoxelSize)})` : ''}`).join(', ')} (too big for the grid)` : '';
    } });
    const thingCtls = [
      add(textInput('name', () => this.store.thing.name, (v) => this.store.update('name', (d) => { d.name = v || 'thing'; }))),
      add(slider('voxel size', st('voxelSize'), setS('voxelSize'), { min: 0.004, max: 0.08, step: 0.001, disp: LEN_MM, title: 'iso grid cell for fused groups; smaller = finer detail and smaller possible fillets, but slower. A blend below one voxel has no visible effect.' })),
      el('div', { class: 'row hint' }, [el('span', { class: 'lbl' }), voxelNote]),
      add(slider('blend', st('blend'), setS('blend'), { min: 0, max: 0.2, step: 0.001, disp: LEN_CM, title: 'default fillet radius where parts of a FUSED group melt together (a part\'s own blend overrides it). Needs about 2 x the voxel size to read clearly; large blends make full builds 3-5x slower.' })),
      hintRow('Blend reads clearly from about 2 × the voxel size; very large blends make full builds slower.'),
      add(slider('jank', st('jank'), setS('jank'), { min: 0, max: 1, step: 0.01, title: 'tessellation unevenness / wobble' })),
      add(slider('decimate', st('decimate'), setS('decimate'), { min: 0, max: 0.95, step: 0.01, title: 'fraction of triangles removed after re-meshing' })),
      add(slider('keep detail', st('decimateDetail'), setS('decimateDetail'), { min: 0, max: 1, step: 0.01, title: 'where the remaining triangles go: 0 = spread evenly, 1 = flat areas get big triangles and curved or creased areas keep small ones' })),
      add(selectInput('texture', [256, 512, 1024, 2048, 4096], st('textureSize'), (v) => setS('textureSize')(Number(v)))),
      touchRow,
      el('div', { class: 'row' }, [el('button', { text: 'reset settings', onclick: () => this.store.update('reset settings', (d) => { d.settings = { ...DEFAULT_SETTINGS, paint: d.settings.paint || {}, ao: d.settings.ao, paintRules: d.settings.paintRules, vertexColors: d.settings.vertexColors, lods: d.settings.lods }; }) })]),
    ];
    c.append(section('Thing settings', thingCtls, { open: openThing, key: 'thing' }));

    c.append(section('Output (vertex colours, LODs)', this._buildOutput(add), { open: false, key: 'output' }));

    // ---- ambient occlusion ----
    const aoGet = (k, fb) => () => {
      const a = this.store.thing.settings.ao || {};
      const d = getAoDefaults();
      return a[k] !== undefined ? a[k] : d[k] !== undefined ? d[k] : fb;
    };
    const aoSet = (k) => (v) => {
      this.store.update('ao.' + k, (d) => { d.settings.ao = { ...(d.settings.ao || getAoDefaults()), [k]: v }; });
      this.store.endGesture();
    };
    const aoCtls = [
      add(checkInput('enabled', aoGet('enabled'), (v) => aoSet('enabled')(!!v))),
      add(slider('strength', aoGet('strength'), aoSet('strength'), { min: 0, max: 2, step: 0.01, title: 'how dark full occlusion gets' })),
      add(slider('radius', aoGet('radius'), aoSet('radius'), { min: 0.02, max: 2, step: 0.01, disp: LEN_CM, title: 'max occluder distance' })),
      add(slider('samples', aoGet('samples'), (v) => aoSet('samples')(Math.round(v)), { min: 4, max: 256, step: 1, title: 'hemisphere rays per vertex (more = smoother, slower)' })),
      add(colorInput('colour', aoGet('color', '#000000'), aoSet('color'), { title: 'the colour full occlusion multiplies toward (black = classic AO; e.g. a deep purple for coloured shadows)' })),
      add(slider('bounce', aoGet('bounce', 0), aoSet('bounce'), { min: 0, max: 1, step: 0.01, title: 'how much an occluded point picks up the colour of the surfaces occluding it (colour bleeding); planes use their bounce colour' })),
      add(checkInput('into texture', aoGet('intoTexture'), (v) => aoSet('intoTexture')(!!v), { title: 'multiply the occlusion into the baked texture instead of the vertex colours' })),
      hintRow(this.aoAvailable === false
        ? 'src/surface/ao.js is not available yet: settings are saved, AO appears once the pipeline computes it.'
        : 'Occlusion is baked into the vertex colours (COLOR_0) and multiplies the texture. Colour tints full occlusion; bounce picks up the colour of the occluding surface (planes: their bounce colour). Add planes (left) to darken under / behind the object. Toolbar "AO" toggles it; shading "AO only" shows it alone.'),
    ];
    c.append(section('Ambient occlusion', aoCtls, { open: false, key: 'ao' }));

    // ---- paint ----
    const paintCtls = [];
    const pd = this.paintDefaults;
    paintCtls.push(add(presetBar(this.store)));
    if (pd) {
      const ctx = { defaults: pd, specs: this.paintControls || {}, directions: this.strokeDirections };
      const getP = (k) => () => { const p = this.store.thing.settings.paint || {}; return p[k]; };
      const setP = (k) => (v) => {
        this.store.update('paint.' + k, (d) => { d.settings.paint = { ...(d.settings.paint || {}), [k]: v }; });
        this.store.endGesture();
      };
      for (const k of paintKeys(pd)) paintCtls.push(add(paintControl(k, ctx, getP(k), setP(k))));
      if (!('normalStrength' in pd)) paintCtls.push(hintRow('Normal map: the painter does not have normalStrength yet (Addendum 3) — no brush-stroke normal map until it does.'));
      paintCtls.push(el('div', { class: 'row' }, [el('button', { text: 'reset paint', onclick: () => this.store.update('reset paint', (d) => { d.settings.paint = {}; }) })]));
    } else {
      paintCtls.push(hintRow('Painter options appear here once src/surface/paint.js (DEFAULT_PAINT) loads.'));
    }
    c.append(section('Paint', paintCtls, { open: false, key: 'paint' }));

    // ---- paint rules ----
    const meta = this.paintMeta || {};
    const nRules = el('span', { class: 'muted sum-count' });
    this.controls.push({ el: nRules, refresh: () => { const n = (this.store.thing.settings.paintRules || []).length; nRules.textContent = n ? ` (${n})` : ''; } });
    const rules = rulesEditor(this.store, {
      defaults: pd || {}, specs: this.paintControls || {}, directions: this.strokeDirections,
      drivers: normalizeDrivers(meta.drivers), defaultRule: meta.defaultRule, examples: normalizeExamples(meta.examples),
      hooks: meta.evalDrivers ? {
        previewDriver: (id) => this.hooks.previewDriver && this.hooks.previewDriver(id),
        previewRuleId: () => (this.hooks.previewRuleId ? this.hooks.previewRuleId() : null),
        driverData: () => (this.hooks.driverData ? this.hooks.driverData() : null),
      } : { driverData: () => (this.hooks.driverData ? this.hooks.driverData() : null) },
    });
    const rulesSec = section('Paint rules', [
      ...(meta.drivers ? [] : [hintRow('The painter does not apply paint rules yet (no PAINT_RULE_DRIVERS): rules are saved and take effect once it does.')]),
      add(rules),
    ], { open: false, key: 'rules', extra: nRules, onToggle: (open) => this.hooks.rulesOpen && this.hooks.rulesOpen(open) });
    c.append(rulesSec);
  }

  _buildOutput(add) {
    const s = () => this.store.thing.settings;
    const vcDesc = el('div', { hidden: true });
    const vc = selectInput('vertex colours', VERTEX_COLOR_MODES.map((m) => ({ value: m.value, label: m.label })),
      () => s().vertexColors || 'ao',
      (v) => { this.store.update('settings.vertexColors', (d) => { d.settings.vertexColors = v; }); this.store.endGesture(); },
      { title: 'What goes into the exported COLOR_0 vertex colours' });
    this.controls.push({ el: vcDesc, refresh: () => { const m = VERTEX_COLOR_MODES.find((x) => x.value === (s().vertexColors || 'ao')); vc.el.title = m ? m.desc : ''; } });

    // LOD list
    const lodBox = el('div', { class: 'lod-list' });
    let lodSig = null;
    let lodCtls = [];
    const lods = () => (Array.isArray(s().lods) ? s().lods : []);
    const editLods = (label, fn) => {
      this.store.update(label, (d) => { d.settings.lods = Array.isArray(d.settings.lods) ? d.settings.lods : []; fn(d.settings.lods); });
      this.store.endGesture();
    };
    const triCount = (i) => {
      const b = this.hooks.lastBuild ? this.hooks.lastBuild() : null;
      if (!b) return null;
      const lodSets = b.lods;
      const sumTris = (ms) => (ms || []).reduce((a, m) => a + (m && m.indices ? m.indices.length / 3 : 0), 0);
      if (i === 0) return sumTris(b.meshes);
      if (Array.isArray(lodSets) && lodSets[i - 1]) return sumTris(lodSets[i - 1]);
      const sl = b.stats && b.stats.lods;
      if (Array.isArray(sl) && sl[i - 1] != null) return typeof sl[i - 1] === 'number' ? sl[i - 1] : sl[i - 1].triangles ?? null;
      return null;
    };
    const fmtTris = (n) => (n == null ? '–' : n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
    const rebuildLods = () => {
      lodSig = JSON.stringify(lods().length);
      lodBox.innerHTML = '';
      lodCtls = [];
      const lod0 = el('span', { class: 'muted' });
      lodBox.append(el('div', { class: 'row lod-row' }, [el('label', { class: 'lbl', text: 'LOD0' }), el('div', { class: 'ctl' }, [el('span', { text: '100 % · textured · ' }), lod0])]));
      lodCtls.push({ refresh: () => { lod0.textContent = fmtTris(triCount(0)) + ' tris'; } });
      lods().forEach((l, i) => {
        const range = el('input', { type: 'range', min: 0.02, max: 0.95, step: 0.01, title: 'keep this share of LOD0\'s triangles' });
        const pct = el('span', { class: 'lod-pct' });
        const tris = el('span', { class: 'muted lod-tris' });
        const tex = el('input', { type: 'checkbox', title: 'textured: keeps UVs and shares LOD0\'s texture. Unchecked: no UVs, vertex colours only (painted colour × occlusion)' });
        range.addEventListener('input', () => { pct.textContent = Math.round(Number(range.value) * 100) + ' %'; });
        range.addEventListener('change', guard(() => editLods('LOD ratio', (L) => { if (L[i]) L[i] = { ...L[i], ratio: Number(range.value) }; })));
        tex.addEventListener('change', guard(() => editLods('LOD textured', (L) => { if (L[i]) L[i] = { ...L[i], textured: tex.checked }; })));
        const rm = el('button', { class: 'danger', text: '×', title: 'remove this LOD', onclick: guard(() => editLods('remove LOD', (L) => { L.splice(i, 1); })) });
        lodBox.append(el('div', { class: 'row lod-row' }, [el('label', { class: 'lbl', text: 'LOD' + (i + 1) }), el('div', { class: 'ctl' }, [range, pct, el('label', { title: tex.title }, [tex, ' tex']), tris, rm])]));
        lodCtls.push({ refresh: () => {
          const L = lods()[i];
          if (!L) return;
          const r = Number.isFinite(L.ratio) ? L.ratio : 0.5;
          if (document.activeElement !== range) range.value = String(r);
          pct.textContent = Math.round(r * 100) + ' %';
          tex.checked = L.textured !== false;
          const n = triCount(i + 1);
          tris.textContent = n == null ? '' : fmtTris(n) + ' tris';
        } });
      });
      const addBtn = el('button', { text: '+ LOD', title: `add a level of detail (max ${MAX_LODS}); each keeps a share of LOD0's triangles`, onclick: guard(() => editLods('add LOD', (L) => {
        if (L.length >= MAX_LODS) return;
        const prev = L.length ? L[L.length - 1].ratio || 0.5 : 1;
        L.push({ ratio: round(Math.max(0.03, prev * 0.4), 2), textured: L.length < 1 });
      })) });
      addBtn.disabled = lods().length >= MAX_LODS;
      addBtn.title += '. LODs are generated on every Full build and exported as <group>_LOD1, _LOD2 … nodes.';
      lodBox.append(el('div', { class: 'row buttons' }, [addBtn]));
    };
    rebuildLods();
    this.controls.push({ el: lodBox, refresh: () => { if (JSON.stringify(lods().length) !== lodSig) rebuildLods(); for (const c of lodCtls) c.refresh(); } });
    return [add(vc), vcDesc, el('div', { class: 'sub-h', text: 'Levels of detail' }), lodBox];
  }

  refresh() {
    // datalist of groups
    const groups = this.store.groups();
    const cur = [...this.groupList.children].map((o) => o.value).join('\n');
    if (cur !== groups.join('\n')) {
      this.groupList.innerHTML = '';
      for (const g of groups) this.groupList.append(el('option', { value: g }));
    }
    for (const c of this.controls) {
      try { c.refresh(); } catch (e) { console.error(e); }
    }
  }

  onSelect() { this.rebuild(); }
  /** Spine selection changed: rebuild when another spine is shown, else just re-read the values. */
  onSpine() {
    if (this._spineSig !== this.store.spineId) this.rebuild();
    else this.refresh();
  }
  onDoc() {
    // the selection may have lost parts (undo / delete): rebuild if it no longer matches
    if (this._selSig() !== this._sig || this._spineSig !== this.store.spineId) this.rebuild();
    else this.refresh();
  }
}

export { analyzeGroups };
