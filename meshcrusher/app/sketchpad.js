// 2D sketch pad: shows the selected part's local XY plane (metric grid, pan/zoom), lets you
// edit outline control points or draw a new freehand outline, with a live smooth-curve
// preview and faint silhouettes of the other parts projected onto the plane for tracing.
//
// Edit mode point selection: click / Shift+click / box-drag on empty canvas (Shift adds,
// Ctrl/Alt removes), Ctrl+A, Esc. Two or more selected points get a transform box: drag inside
// it (or on a selected point) moves them, its 8 handles scale (corner = both axes about the
// opposite corner, edge = one axis; Shift uniform, Alt about the centre) and the handle above
// it rotates about the box centre (Shift snaps to 15°). Pan: middle / right-drag on empty canvas
// or Space+drag. One drag = one undo step; the store is written at most once per frame.
//
// Bend / twist / flare (part.deform): while the inspector's "Bend / twist / flare" section is open,
// or the part is deformed, the deformer axis is drawn in magenta through its pivot over the part's
// extent: drag the white diamond to move the pivot, the magenta knob past the axis end to turn the
// axis (Shift = 15° steps). The pad always shows the UNDEFORMED outline (the editing space).
// Outline points win clicks over these handles unless the part is actually deformed. Moving /
// rotating / scaling ALL the points carries the deformer along; editing some of them does not.

import { composeMatrix, multiplyMatrices } from '../src/core/transform.js';
import { RNG } from '../src/core/rng.js';
import { outlineCentre } from './pivot.js';
import { rememberCurve, newPartCurve, newPartColor, setNewPartColor, colorForNewPart } from './newPartDefaults.js';
import { el, log, guard, reportError, clamp, round } from './util.js';
import {
  dist, nearestEdge, insertPoint, removePoint, mirrorPartner, symmetrize,
  simplifyClosedStroke, bounds, presetRect, presetRoundedRect, presetEllipse, presetBlob,
  catmullRomClosed, invertAffine, simplifyClosedKeep, subdivideOutline, relaxOutline,
} from './shapes.js';
import { fmtLen } from './controls.js';
import { effectiveDeform, hasDeform, normalizeDeform, axisInfo, transformDeform } from './deformEdit.js';

const DEFORM_COLOR = '#ff5ad2';

const SIMPLIFY_KEY = 'meshcrusher.simplify.v1';
const TICKS_KEY = 'meshcrusher.sampleTicks.v1';
const diagOf = (pts) => { const b = bounds(pts); return Math.hypot(b.maxX - b.minX, b.maxY - b.minY) || 0.1; };

export const PLANES = {
  front: { label: 'front XY', rotation: [0, 0, 0] },
  side: { label: 'side ZY', rotation: [0, 90, 0] },
  top: { label: 'top XZ', rotation: [-90, 0, 0] },
  // free 3D: the plane faces a camera you turn (right-drag / Alt+drag in the pad); see freeFrame()
  free: { label: 'free 3D', rotation: null },
};
// yaw / pitch a fixed plane corresponds to (so switching to "free 3D" starts from the same view)
const PLANE_VIEW = { front: [0, 0], side: [90, 0], top: [0, -90] };
const D2R = Math.PI / 180;

/**
 * Orientation of the free drawing plane: turntable yaw about world Y, then pitch about the
 * plane's own X (R = Ry(yaw) · Rx(pitch)). -> { rotation: Euler XYZ degrees (what transforms store),
 * x, y, n: the plane's right / up / normal (towards the viewer) in world space }.
 */
export function freeFrame(yaw, pitch) {
  const cy = Math.cos(yaw * D2R), sy = Math.sin(yaw * D2R), cp = Math.cos(pitch * D2R), sp = Math.sin(pitch * D2R);
  const r00 = cy, r01 = sy * sp, r02 = sy * cp, r11 = cp, r12 = -sp, r21 = cy * sp, r22 = cy * cp;
  let rx, rz;
  const ry = Math.asin(Math.max(-1, Math.min(1, r02)));
  if (Math.abs(r02) < 0.9999999) { rx = Math.atan2(-r12, r22); rz = Math.atan2(-r01, r00); }
  else { rx = Math.atan2(r21, r11); rz = 0; }
  return {
    rotation: [rx, ry, rz].map((a) => round(a / D2R, 3) + 0),
    x: [cy, 0, -sy], y: [r01, r11, r21], n: [r02, r12, r22],
  };
}

const PALETTE = ['#b08050', '#8a9a5b', '#c2a878', '#7d8ca3', '#a0522d', '#c9b79c', '#6b8e7f', '#b5651d', '#9c7c5c', '#d2b48c'];

export class SketchPad {
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    this.hooks = hooks; // { getPreviewData(id), teddy(), outlines() }
    this.view = { cx: 0, cy: 0.3, scale: 300 };
    this.mode = 'draw'; // start ready to draw: a newcomer's first move is a stroke
    this.target = 'new';         // draw target: 'replace' | 'new' | 'spine' (an open stroke -> spine deformer)
    this.plane = 'front';        // plane for new parts
    this.anchor = 'origin';      // 'origin' | 'selection'
    this.free = { yaw: 0, pitch: 0, target: [0, 0, 0] }; // plane 'free': camera angles (degrees) and the point it turns about
    this.depth = 0;              // new parts: how far the plane is pushed along its normal (m, + = towards you)
    this._liveRef = false;       // while the free view is being turned: re-render the reference every frame
    this._sec = null;            // cached cut lines { key, parts: [{ color, segs }] }
    this.symmetry = false;
    this.selPoint = null;        // primary (last clicked) selected point index
    this.selPts = new Set();     // selected point indices of the edited part's outline
    this._selPartId = null;      // part the point selection belongs to
    this._live = null;           // { id, points } outline being transformed (drawn before it is committed)
    this._gestureN = 0;
    this.spaceHeld = false;
    this.hovered = false;
    this.hover = null;
    this.drag = null;
    this.stroke = null;
    this._ref = null;       // reference raster in local plane space {key, x0..y1, res, plain, strong}
    this._refSharp = null;  // sharper raster of the visible rect (made after the view settles)
    this._sz = null;        // canvas CSS size cached per frame (avoids layout reads in toScreen)
    this._fitFor = undefined;
    // freehand simplification tolerance as a fraction of the outline's size (RDP epsilon)
    this.simplifyTol = clamp(Number(localStorage.getItem(SIMPLIFY_KEY)) || 0.012, 0.001, 0.1);
    this.showTicks = localStorage.getItem(TICKS_KEY) !== '0';
    // original dense strokes / control points per part, kept while you edit, so re-simplifying can go both ways
    this.rawOutlines = new Map(); // partId -> { points, sharp, sig }
    this._tickCache = null;
    this.deformOpen = false;     // inspector bend section open: show the deformer axis even when unbent
    this._deformCurveCache = null;
    this._buildDom();
    this._bindEvents();
    this._updateHint();
    this.redraw();
  }

  // ---- DOM -------------------------------------------------------------------------------

  _buildDom() {
    const c = this.container;
    c.innerHTML = '';
    const sel = (opts, value, onchange, title) => {
      const s = el('select', { title, onchange: (e) => onchange(e.target.value) },
        Object.entries(opts).map(([v, l]) => el('option', { value: v, text: l })));
      s.value = value;
      return s;
    };
    this.modeEdit = el('button', { class: 'seg', text: 'Edit', title: 'Click another part to select it. Edit points: drag a point, click an edge to insert, drag on empty canvas to box-select (Shift adds, Ctrl/Alt removes, Ctrl+A all); 2+ selected points get a move / scale / rotate box. Del / right-click removes, double-click or S toggles sharp', onclick: () => this.setMode('edit') });
    this.modeDraw = el('button', { class: 'seg on', text: 'Draw', title: 'Draw a closed freehand outline. A click without dragging selects the part under it (Shift / Ctrl adds or removes)', onclick: () => this.setMode('draw') });
    this.targetSel = sel({ new: 'new part', replace: 'replace outline', spine: 'new spine' }, this.target, (v) => { this.target = v; this._fitFor = undefined; this._syncDepthUi(); this._updateHint(); this.redraw(true); }, 'What a drawn stroke does. "new spine": draw one open line down the middle of the selected parts; it becomes a spine deformer assigned to them (drag its points in the 3D view to bend them)');
    this.planeSel = sel(Object.fromEntries(Object.entries(PLANES).map(([k, v]) => [k, v.label])), this.plane, (v) => this.setPlane(v), 'Plane for new parts. "free 3D": turn the view with right-drag (or Alt+drag) and draw on the plane facing you.');
    this.depthR = el('input', { type: 'range', min: -1, max: 1, step: 0.005, value: 0, class: 'sk-depth', title: 'Depth of the drawing plane: how far it is pushed along its normal (towards you = +). The bright lines show where it cuts the existing parts. Shift+wheel in the pad also moves it.' });
    this.depthN = el('input', { type: 'number', class: 'num', step: 1, value: 0, title: 'Plane depth in cm (any value)' });
    this.depthN.addEventListener('keydown', (e) => e.stopPropagation());
    this.depthR.addEventListener('input', () => this.setDepth(Number(this.depthR.value)));
    this.depthN.addEventListener('change', () => this.setDepth((Number(this.depthN.value) || 0) / 100));
    this.depthWrap = el('span', { class: 'sk-depthwrap' }, [
      el('span', { class: 'sk-lab', text: 'depth', title: this.depthR.title }), this.depthR, this.depthN, el('span', { class: 'sk-lab', text: 'cm' }),
      el('button', { text: '0', title: 'Plane depth back to 0', onclick: () => this.setDepth(0) }),
    ]);
    this.anchorSel = sel({ origin: 'at origin', selection: 'on selection plane' }, this.anchor, (v) => { this.anchor = this.plane === 'free' ? 'origin' : v; this.anchorSel.value = this.anchor; this._fitFor = undefined; this._syncDepthUi(); this._updateHint(); this.redraw(true); }, 'Where new parts are placed (a free 3D plane is always placed by its own view and depth)');
    this.symBox = el('input', { type: 'checkbox', onchange: (e) => { this.symmetry = e.target.checked; this.redraw(); } });
    this.smoothBox = el('input', { type: 'checkbox', checked: true, onchange: (e) => this._setSmooth(e.target.checked) });
    this.presetSel = sel({ rect: 'rect', roundedRect: 'rounded rect', ellipse: 'ellipse', blob: 'blob' }, 'roundedRect', () => {}, 'Shape preset');
    this.info = el('span', { class: 'sk-info' });
    const bar = el('div', { class: 'sk-bar' }, [
      el('span', { class: 'segs' }, [this.modeEdit, this.modeDraw]),
      el('label', { title: 'Draw target' }, ['→ ', this.targetSel]),
      this.planeSel, this.anchorSel, this.depthWrap,
      el('label', { title: 'Mirror edits about the local Y axis' }, [this.symBox, ' sym']),
      el('label', { title: 'Smooth (Catmull-Rom) vs straight polygon' }, [this.smoothBox, ' smooth']),
      el('button', { text: 'Symmetrize', title: 'Rebuild the outline from its +X half', onclick: () => this.symmetrizeSelected() }),
      this.presetSel,
      el('button', { text: 'Preset', title: 'Replace the outline (or create a new part, per draw target) with the preset shape', onclick: () => this.applyPreset(this.presetSel.value) }),
      el('button', { text: 'Fit', title: 'Fit view (F)', onclick: () => this.fit() }),
      this.info,
    ]);
    // ---- curve controls (second row) ----
    const mkRange = (min, max, step, title) => el('input', { type: 'range', min, max, step, title });
    this.tensionR = mkRange(0, 1.5, 0.01, 'Roundness (outline.tension): 0 = straight lines between the points, 1 = rounded (default), 1.5 = loopier');
    this.tensionV = el('span', { class: 'sk-val' });
    this.spacingR = mkRange(0.003, 0.15, 0.001, 'Resample spacing (inflate.edgeLen): the curve is resampled to points this far apart — the ticks on the curve. Smaller = denser mesh.');
    this.spacingV = el('span', { class: 'sk-val' });
    this.jitterR = mkRange(0, 1, 0.01, 'Unevenness (inflate.jitter): 0 = evenly spaced samples, 1 = very uneven');
    this.jitterV = el('span', { class: 'sk-val' });
    this.simpR = mkRange(-3, -1, 0.01, 'Simplify: how much a freehand stroke is reduced to control points (Ramer–Douglas–Peucker). Left = more points, right = fewer. Also used by Re-simplify.');
    this.simpR.classList.add('sk-simp');
    this.simpV = el('span', { class: 'sk-val' });
    this.ticksBox = el('input', { type: 'checkbox', checked: this.showTicks, title: 'Show the resampled points along the curve as ticks', onchange: (e) => { this.showTicks = e.target.checked; try { localStorage.setItem(TICKS_KEY, this.showTicks ? '1' : '0'); } catch { /* ignore */ } this.redraw(); } });
    const forSel = (label, fn) => {
      const ids = this.store.selectedParts.map((p) => p.id);
      if (!ids.length) { log('Select a part first', 'warn'); return; }
      this.store.updateParts(ids, label, fn);
      this.store.endGesture();
    };
    const live = (r, v, f) => r.addEventListener('input', () => { v.textContent = f(Number(r.value)); });
    live(this.tensionR, this.tensionV, (x) => x.toFixed(2));
    live(this.spacingR, this.spacingV, fmtLen);
    live(this.jitterR, this.jitterV, (x) => x.toFixed(2));
    live(this.simpR, this.simpV, (x) => this._simplifyLabel(Math.pow(10, x)));
    this.tensionR.addEventListener('change', guard(() => { forSel('roundness', (p) => { p.outline.tension = Number(this.tensionR.value); }); rememberCurve('tension', this.tensionR.value); }));
    this.spacingR.addEventListener('change', guard(() => { forSel('resample spacing', (p) => { p.inflate.edgeLen = Number(this.spacingR.value); }); rememberCurve('edgeLen', this.spacingR.value); }));
    this.jitterR.addEventListener('change', guard(() => { forSel('unevenness', (p) => { p.inflate.jitter = Number(this.jitterR.value); }); rememberCurve('jitter', this.jitterR.value); }));
    this.simpR.addEventListener('change', guard(() => {
      this.simplifyTol = Math.pow(10, Number(this.simpR.value));
      try { localStorage.setItem(SIMPLIFY_KEY, String(this.simplifyTol)); } catch { /* ignore */ }
      // live re-simplify while the part still has its original points (drawn or re-simplified this session)
      if (this.store.selectedParts.some((p) => this._rawFor(p))) this.resimplifySelected({ onlyWithRaw: true });
      this._syncCurveBar();
    }));
    const lab = (t, title) => el('span', { class: 'sk-lab', text: t, title });
    // colour of newly drawn parts: a fixed colour when ticked, else the cycling palette
    const nc = newPartColor();
    this.newColorIn = el('input', { type: 'color', value: nc.color, class: 'sk-color', title: 'Colour for new parts (used when "new colour" is ticked)', oninput: (e) => { setNewPartColor({ color: e.target.value, fixed: true }); this.newColorBox.checked = true; } });
    this.newColorBox = el('input', { type: 'checkbox', checked: nc.fixed, title: 'Ticked: every new part gets the colour in the swatch. Unticked: new parts cycle through the built-in palette (random-looking).', onchange: (e) => setNewPartColor({ fixed: e.target.checked }) });
    const bar2 = el('div', { class: 'sk-bar sk-bar2' }, [
      lab('round', this.tensionR.title), this.tensionR, this.tensionV,
      lab('spacing', this.spacingR.title), this.spacingR, this.spacingV,
      lab('uneven', this.jitterR.title), this.jitterR, this.jitterV,
      el('label', { title: this.ticksBox.title }, [this.ticksBox, ' ticks']),
      el('span', { class: 'sk-sep' }),
      el('label', { title: this.newColorBox.title }, [this.newColorBox, ' new colour']), this.newColorIn,
      el('span', { class: 'sk-sep' }),
      lab('simplify', this.simpR.title), this.simpR, this.simpV,
      el('button', { text: 'Re-simplify', title: 'Reduce the current outline\'s control points with the simplify amount. The original points are kept while you edit, so moving the slider afterwards goes both ways.', onclick: () => this.resimplifySelected() }),
      el('button', { text: '+pts', title: 'Add points: insert a point in the middle of every edge', onclick: () => this.addPointsSelected() }),
      el('button', { text: 'relax', title: 'Smooth points: relax the control points (sharp points stay put)', onclick: () => this.smoothPointsSelected() }),
    ]);
    this.curveBar = bar2;
    this.canvas = el('canvas', { class: 'sk-canvas', tabindex: 0 });
    // the controls reminder lives in the tooltip of a small '?' at the end of the toolbar
    this.hint = el('span', { class: 'sk-help', text: '?' });
    bar.append(this.hint);
    this.wrap = el('div', { class: 'sk-wrap' }, [this.canvas]);
    c.append(bar, bar2, this.wrap);
    this.ctx = this.canvas.getContext('2d');
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.redraw()).observe(this.wrap);
    else window.addEventListener('resize', () => this.redraw());
  }

  setMode(m) {
    this.mode = m === 'draw' ? 'draw' : 'edit';
    this.modeEdit.classList.toggle('on', this.mode === 'edit');
    this.modeDraw.classList.toggle('on', this.mode === 'draw');
    this.canvas.style.cursor = this.mode === 'draw' ? 'crosshair' : 'default';
    this._fitFor = undefined;
    this._syncDepthUi();
    this._updateHint();
    this._holdView(); // the view stays put; F frames the part
    this.redraw(true);
  }

  _updateHint() {
    if (!this.hint) return;
    const free = this.freeActive();
    const pan = free
      ? 'turn the view: right-drag or Alt+drag (Shift 15°) · plane depth: Shift+wheel · pan: middle-drag or Space+drag · wheel zoom · F fit'
      : (this.depthActive() ? 'plane depth: Shift+wheel · ' : '') + 'pan: middle / right-drag or Space+drag · wheel zoom · F fit';
    const ed = this.mode === 'edit' ? this.editing() : null;
    const bend = ed && this._deformShown(ed) ? 'bend axis (magenta): drag ◇ = pivot, ● = axis angle (Shift 15°) · ' : '';
    const t = this.mode === 'draw'
      ? (this.target === 'spine' ? `Draw: drag one open line down the middle of the selected parts (it becomes a spine) · ${pan}` : `Draw: drag a closed loop · ${pan}`)
      : `Edit: ${bend}drag point · click edge = insert · drag empty = box-select (Shift +, Ctrl/Alt −) · Ctrl+A all · 2+ points: drag box = move (Shift: one axis), handles = scale (Shift uniform, Alt about centre), knob = rotate (Shift 15°) · Del · S sharp · ${pan}`;
    if (this.hint.title === t) return;
    this.hint.title = t;
  }

  // ---- frames ----------------------------------------------------------------------------

  /** Transform of the plane being shown. */
  frameTransform() {
    const sel = this.store.selected;
    if (this.drawsNew()) return this.newPartTransform();
    if (sel) return sel.transform;
    return this.newPartTransform();
  }

  newPartTransform() {
    const sel = this.store.selected;
    if (this.anchor === 'selection' && sel && this.plane !== 'free') return JSON.parse(JSON.stringify(sel.transform));
    const f = this.plane === 'free' ? freeFrame(this.free.yaw, this.free.pitch) : null;
    const t = { position: f ? this.free.target.slice() : [0, 0, 0], rotation: f ? f.rotation : PLANES[this.plane].rotation.slice(), scale: [1, 1, 1] };
    if (this.depth) {
      const M = composeMatrix(t);
      t.position = [0, 1, 2].map((k) => round(t.position[k] + M[8 + k] * this.depth, 5));
    }
    return t;
  }

  /** The pad shows the free 3D plane (drawing new parts on a plane you can turn). */
  freeActive() { return this.plane === 'free' && this.drawsNew(); }
  /** Draw mode making something new on a plane (a part, or a spine line). */
  drawsNew() { return this.mode === 'draw' && (this.target === 'new' || this.target === 'spine'); }
  /** The depth control applies (new parts on a fixed or free plane, not on the selection's plane). */
  depthActive() { return this.drawsNew() && !(this.anchor === 'selection' && this.plane !== 'free' && this.store.selected); }

  setPlane(v) {
    if (!PLANES[v]) return;
    if (v === 'free' && this.plane !== 'free') {
      // start from the view you were looking at; a free plane is never "on the selection's plane"
      const [yaw, pitch] = PLANE_VIEW[this.plane] || [0, 0];
      this.free = { yaw, pitch, target: [0, 0, 0] };
      this.anchor = 'origin';
      if (this.anchorSel) this.anchorSel.value = 'origin';
    }
    this.plane = v;
    if (this.planeSel) this.planeSel.value = v;
    this._fitFor = undefined;
    this._syncDepthUi();
    this._updateHint();
    this.redraw(true);
  }

  /** Free 3D view angles in degrees (yaw about the world's up axis, pitch −90 = from above). */
  setFreeView(yaw, pitch) {
    this.free.yaw = round(((yaw % 360) + 540) % 360 - 180, 2);
    this.free.pitch = round(clamp(pitch, -90, 90), 2);
    this.redraw(true);
  }

  setDepth(d) {
    this.depth = round(clamp(Number(d) || 0, -100, 100), 4);
    this._syncDepthUi();
    this.redraw(true);
  }

  _syncDepthUi() {
    if (!this.depthR) return;
    this.depthR.value = this.depth;
    if (document.activeElement !== this.depthN) this.depthN.value = round(this.depth * 100, 1);
    const on = this.depthActive();
    this.depthWrap.style.opacity = on ? 1 : 0.4;
    this.depthWrap.title = on ? '' : 'The plane depth is used when drawing new parts on a front / side / top / free plane';
  }

  editing() {
    // the part whose outline is edited / replaced (null when drawing new parts)
    if (this.drawsNew()) return null;
    return this.store.selected;
  }

  // ---- coordinates -----------------------------------------------------------------------

  _size() { return this._sz || { w: this.canvas.clientWidth || 1, h: this.canvas.clientHeight || 1 }; }
  toLocal(px, py) {
    const { w, h } = this._size();
    return [(px - w / 2) / this.view.scale + this.view.cx, -(py - h / 2) / this.view.scale + this.view.cy];
  }
  toScreen(p) {
    const { w, h } = this._size();
    return [(p[0] - this.view.cx) * this.view.scale + w / 2, -(p[1] - this.view.cy) * this.view.scale + h / 2];
  }
  _evtPos(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  /**
   * The pad's plane changed (another part selected, Edit / Draw switched): keep looking at the same
   * spot at the same size. The point in the middle of the view stays in the middle and the zoom is
   * corrected for the new plane's scale. Only F / Fit re-frames.
   */
  _holdView() {
    const M = composeMatrix(this.frameTransform());
    const O = this._frameM;
    this._frameM = M;
    if (!O || O.every((v, i) => Math.abs(v - M[i]) < 1e-9)) return;
    const { cx, cy } = this.view;
    const W = [0, 1, 2].map((k) => O[k] * cx + O[4 + k] * cy + O[12 + k]);
    const inv = invertAffine(M);
    const nx = inv[0] * W[0] + inv[4] * W[1] + inv[8] * W[2] + inv[12];
    const ny = inv[1] * W[0] + inv[5] * W[1] + inv[9] * W[2] + inv[13];
    const len = (A) => Math.hypot(A[0], A[1], A[2]) || 1;
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      this.view.cx = nx; this.view.cy = ny;
      this.view.scale = clamp(this.view.scale * len(M) / len(O), 10, 50000);
    }
  }

  fit() {
    const part = this.editing();
    let b;
    if (part && part.outline.points.length >= 3) b = bounds(part.outline.points);
    else b = { minX: -0.5, maxX: 0.5, minY: -0.1, maxY: 0.9 };
    const { w, h } = this._size();
    const bw = Math.max(0.05, b.maxX - b.minX), bh = Math.max(0.05, b.maxY - b.minY);
    this.view.cx = (b.minX + b.maxX) / 2;
    this.view.cy = (b.minY + b.maxY) / 2;
    this.view.scale = clamp(Math.min(w / (bw * 1.6), h / (bh * 1.6)), 20, 20000);
    this.redraw(true);
  }

  // ---- events ----------------------------------------------------------------------------

  _bindEvents() {
    const c = this.canvas;
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', guard((e) => this._down(e), 'sketch'));
    c.addEventListener('pointermove', guard((e) => this._move(e), 'sketch'));
    c.addEventListener('pointerup', guard((e) => this._up(e), 'sketch'));
    c.addEventListener('pointercancel', () => { this._endXform(); this.drag = null; this.stroke = null; this._liveRef = false; this.redraw(); });
    c.addEventListener('dblclick', guard((e) => this._dbl(e), 'sketch'));
    c.addEventListener('wheel', guard((e) => {
      e.preventDefault();
      const [px, py] = this._evtPos(e);
      if (e.shiftKey && this.depthActive()) {
        // Shift+wheel: push / pull the drawing plane (about 4 px of plane travel per notch at this zoom)
        const dy = e.deltaY || e.deltaX;
        this.setDepth(this.depth - Math.sign(dy) * Math.max(0.001, round(4 / this.view.scale, 3)));
        return;
      }
      const before = this.toLocal(px, py);
      const k = Math.exp(-e.deltaY * 0.0015);
      this.view.scale = clamp(this.view.scale * k, 10, 50000);
      const after = this.toLocal(px, py);
      this.view.cx += before[0] - after[0];
      this.view.cy += before[1] - after[1];
      this.redraw(true);
    }, 'sketch zoom'), { passive: false });
    c.addEventListener('keydown', guard((e) => this._key(e), 'sketch key'));
    c.addEventListener('pointerenter', () => { this.hovered = true; if (!document.activeElement || document.activeElement === document.body) c.focus({ preventScroll: true }); });
    c.addEventListener('pointerleave', () => { this.hovered = false; if (this.hover !== -1 && this.hover != null && !this.drag) { this.hover = -1; this.redraw(); } });
    // hold Space: left-drag pans (while the pad has focus or the pointer is over it)
    const typing = (e) => { const t = e.target; return t && t !== c && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable); };
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' || typing(e) || !(this.hovered || this.hasFocus())) return;
      e.preventDefault(); // no page scroll / button activation
      if (!this.spaceHeld) { this.spaceHeld = true; if (!this.drag) c.style.cursor = 'grab'; }
    });
    const release = () => { if (!this.spaceHeld) return; this.spaceHeld = false; if (!this.drag) c.style.cursor = this.mode === 'draw' ? 'crosshair' : 'default'; };
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') release(); });
    window.addEventListener('blur', release);
  }

  _hitPoint(px, py) {
    const part = this.editing();
    if (!part) return -1;
    let best = -1, bd = 9;
    part.outline.points.forEach((p, i) => {
      const s = this.toScreen(p);
      const d = Math.hypot(s[0] - px, s[1] - py);
      if (d < bd) { bd = d; best = i; }
    });
    return best;
  }

  /**
   * The part under a point of the pad (pad-plane coordinates): the one nearest the viewer whose
   * surface covers the point, preferring solid parts over carving ones. null over empty space.
   */
  pickPartAt(local) {
    const getData = this.hooks.getPreviewData || (() => null);
    const inv = invertAffine(composeMatrix(this.frameTransform()));
    const [x, y] = local;
    let best = null;
    for (const p of this.store.thing.parts) {
      if (p.hidden) continue; // hidden parts are not pickable (select them in the outliner)
      const data = getData(p.id);
      if (!data || !data.positions || !data.indices) continue;
      const M = multiplyMatrices(inv, composeMatrix(p.transform));
      const P = data.positions, I = data.indices;
      const tx = (i) => M[0] * P[i] + M[4] * P[i + 1] + M[8] * P[i + 2] + M[12];
      const ty = (i) => M[1] * P[i] + M[5] * P[i + 1] + M[9] * P[i + 2] + M[13];
      const tz = (i) => M[2] * P[i] + M[6] * P[i + 1] + M[10] * P[i + 2] + M[14];
      let top = -Infinity;
      for (let t = 0; t + 2 < I.length; t += 3) {
        const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
        const ax = tx(a), ay = ty(a), bx = tx(b), by = ty(b), cx = tx(c), cy = ty(c);
        const d = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        if (Math.abs(d) < 1e-14) continue;
        const u = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / d;
        const v = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / d;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const z = tz(a) * (1 - u - v) + tz(b) * u + tz(c) * v;
        if (z > top) top = z;
      }
      if (top === -Infinity) continue;
      const solid = p.op !== 'subtract';
      if (!best || (solid && !best.solid) || (solid === best.solid && top > best.z)) best = { id: p.id, z: top, solid };
    }
    return best ? best.id : null;
  }

  /** A click (no drag) in the pad: select the part under it. Shift / Ctrl adds or removes. -> handled */
  _pickClick(e, px, py) {
    let id = null;
    try { id = this.pickPartAt(this.toLocal(px, py)); } catch (err) { reportError(err, 'sketch pick'); return false; }
    if (e.shiftKey || e.ctrlKey || e.metaKey) { if (id) this.store.toggleSelect(id); return !!id; }
    if (!id || id === this.store.selectedId) return false;
    this.store.select(id);
    return true;
  }

  _down(e) {
    this.canvas.focus({ preventScroll: true });
    const [px, py] = this._evtPos(e);
    const local = this.toLocal(px, py);
    this.canvas.setPointerCapture?.(e.pointerId);
    const pan = () => {
      this.drag = { type: 'pan', sx: px, sy: py, cx: this.view.cx, cy: this.view.cy, moved: false, button: e.button };
      this.canvas.style.cursor = 'grabbing';
    };

    if (e.button === 1 || (e.button === 0 && this.spaceHeld)) return pan();

    if (this.freeActive() && (e.button === 2 || (e.button === 0 && e.altKey))) {
      // turn the free view about the point in the middle of the pad: move the turning point there
      // (keeping the plane where it is) so nothing jumps when the drag starts
      const f = freeFrame(this.free.yaw, this.free.pitch);
      const { cx, cy } = this.view;
      this.free.target = [0, 1, 2].map((k) => round(this.free.target[k] + f.x[k] * cx + f.y[k] * cy, 5));
      this.view.cx = 0; this.view.cy = 0;
      this.drag = { type: 'orbit', sx: px, sy: py, yaw: this.free.yaw, pitch: this.free.pitch };
      this._liveRef = true;
      this.canvas.style.cursor = 'grabbing';
      this.redraw(true);
      return;
    }

    if (this.mode === 'draw' && e.button === 0) {
      if (this.target === 'replace' && !this.store.selected) { log('Select a part first (or set the draw target to "new part")', 'warn'); return; }
      this.stroke = [local];
      return;
    }

    const part = this.editing();
    this._syncSelPart(part);
    const hit = this._hitPoint(px, py);
    if (e.button === 2) {
      if (hit >= 0) { this.drag = { type: 'rclick', index: hit, sx: px, sy: py }; return; }
      return pan();
    }
    if (e.button !== 0) return;
    if (!part) { pan(); this.drag.pick = true; return; }
    const remove = e.ctrlKey || e.metaKey || e.altKey;
    const add = e.shiftKey;

    // deformer handles (pivot / angle knob): they win over outline points only when the part is
    // actually deformed, so an unbent part's points are never stolen
    const dh = this._deformHandleAt(part, px, py);
    if (dh && !remove && (hit < 0 || hasDeform(part.deform))) {
      this.drag = { type: 'deform', which: dh, id: part.id, base: effectiveDeform(part), hadDeform: !!part.deform, flip: this._deformScreen(part).flip, moved: false, sx: px, sy: py, key: 'sketch-deform:' + part.id + ':' + ++this._gestureN };
      this.canvas.style.cursor = dh === 'pivot' ? 'move' : 'grabbing';
      this.redraw();
      return;
    }

    // transform box handles (2+ selected points). Alt on a handle = scale about the centre, so
    // only Ctrl turns a press on a handle into a removing box-select.
    const box = this._selBox(part);
    if (box && !(e.ctrlKey || e.metaKey)) {
      const h = this._handleAt(box, px, py);
      if (h) { this._startXform(part, h.k === 'rot' ? 'rotate' : 'scale', local, h); this.redraw(); return; }
    }

    if (hit >= 0) {
      if (remove) { this.selPts.delete(hit); this._setSel([...this.selPts], this.selPoint === hit ? null : this.selPoint); this.redraw(); return; }
      if (add) {
        if (this.selPts.has(hit)) this.selPts.delete(hit); else this.selPts.add(hit);
        this._setSel([...this.selPts], this.selPts.has(hit) ? hit : null);
        this.redraw();
        return;
      }
      if (this.selPts.has(hit) && this.selPts.size >= 2) {
        // drag a selected point: move the whole selection (a click without moving selects just it)
        this._startXform(part, 'move', local, null, hit);
        this.redraw();
        return;
      }
      this._setSel([hit], hit);
      this._startPointDrag(part, hit);
      this.redraw();
      return;
    }
    if (box && !add && !remove && this._inBox(box, px, py)) {
      this._startXform(part, 'move', local, null);
      this.redraw();
      return;
    }
    // click near an edge -> insert a point and drag it
    const edge = nearestEdge(part.outline.points, local);
    if (!add && !remove && edge.i >= 0 && edge.d * this.view.scale < 7) {
      let outline = insertPoint(part.outline, edge.i + 1, edge.q);
      let idx = edge.i + 1;
      if (this.symmetry) {
        const m = [-edge.q[0], edge.q[1]];
        if (Math.abs(edge.q[0]) * this.view.scale > 4) {
          const e2 = nearestEdge(outline.points, m);
          if (e2.i >= 0 && e2.d * this.view.scale < 12 && e2.i !== idx && (e2.i + 1) % outline.points.length !== idx) {
            outline = insertPoint(outline, e2.i + 1, m);
            if (e2.i + 1 <= idx) idx++;
          }
        }
      }
      this._commitOutline(part.id, outline, 'insert point', null);
      this.store.endGesture();
      this._setSel([idx], idx);
      const fresh = this.store.getPart(part.id);
      if (fresh) this._startPointDrag(fresh, idx);
      this.redraw();
      return;
    }
    // empty canvas: box-select points (a click clears)
    this.drag = { type: 'marquee', sx: px, sy: py, x: px, y: py, op: remove ? 'remove' : add ? 'add' : 'replace' };
    this.redraw();
  }

  _startPointDrag(part, index) {
    const tol = Math.max(1e-4, 8 / this.view.scale);
    const p = part.outline.points[index];
    const onAxis = this.symmetry && Math.abs(p[0]) < tol;
    const partner = this.symmetry && !onAxis ? mirrorPartner(part.outline.points, index, tol) : -1;
    this.drag = { type: 'point', id: part.id, index, partner, onAxis, moved: false, key: 'sketch-drag:' + part.id + ':' + ++this._gestureN };
  }

  _move(e) {
    const [px, py] = this._evtPos(e);
    const local = this.toLocal(px, py);
    this.cursor = local;
    if (this.stroke) {
      const last = this.stroke[this.stroke.length - 1];
      if (dist(last, local) * this.view.scale > 2) this.stroke.push(local);
      this.redraw();
      return;
    }
    const d = this.drag;
    if (!d) {
      const h = this.mode === 'edit' ? this._hitPoint(px, py) : -1;
      this._hoverCursor(px, py, h);
      if (h !== this.hover) { this.hover = h; this.redraw(); }
      else this._drawCursorInfo();
      return;
    }
    if (d.type === 'orbit') {
      let yaw = d.yaw - (px - d.sx) * 0.4, pitch = d.pitch - (py - d.sy) * 0.4;
      if (e.shiftKey) { yaw = Math.round(yaw / 15) * 15; pitch = Math.round(pitch / 15) * 15; }
      this.setFreeView(yaw, pitch);
    } else if (d.type === 'pan') {
      if (Math.hypot(px - d.sx, py - d.sy) > 3) d.moved = true;
      this.view.cx = d.cx - (px - d.sx) / this.view.scale;
      this.view.cy = d.cy + (py - d.sy) / this.view.scale;
      this.redraw(true);
    } else if (d.type === 'point') {
      const part = this.store.getPart(d.id);
      if (!part) { this.drag = null; return; }
      let q = local;
      if (e.shiftKey) { const g = this._gridStep() / 10 || 0.01; q = [Math.round(q[0] / g) * g, Math.round(q[1] / g) * g]; }
      if (d.onAxis) q = [0, q[1]];
      const points = part.outline.points.map((p) => p.slice());
      points[d.index] = [round(q[0], 5), round(q[1], 5)];
      if (d.partner >= 0 && d.partner < points.length) points[d.partner] = [round(-q[0], 5), round(q[1], 5)];
      d.moved = true;
      this._commitOutline(part.id, { ...part.outline, points }, 'move point', d.key);
    } else if (d.type === 'xform') {
      if (!d.moved && Math.hypot(px - d.sx, py - d.sy) < 3) return;
      d.moved = true;
      this._xformMove(d, local, e);
    } else if (d.type === 'deform') {
      if (!d.moved && Math.hypot(px - d.sx, py - d.sy) < 2) return;
      d.moved = true;
      this._deformDragMove(d, local, e);
    } else if (d.type === 'marquee') {
      d.x = px; d.y = py;
      d.op = e.ctrlKey || e.metaKey || e.altKey ? 'remove' : e.shiftKey ? 'add' : 'replace';
      this.redraw();
    } else if (d.type === 'rclick') {
      if (Math.hypot(px - d.sx, py - d.sy) > 4) d.cancel = true;
    }
  }

  _up(e) {
    this.canvas.releasePointerCapture?.(e.pointerId);
    if (this.stroke) {
      const s = this.stroke;
      this.stroke = null;
      // a click without a drag is not a stroke: it selects the part under it
      let ext = 0;
      for (const q of s) ext = Math.max(ext, Math.hypot(q[0] - s[0][0], q[1] - s[0][1]) * this.view.scale);
      if (ext < 4) { const [px, py] = this._evtPos(e); this._pickClick(e, px, py); this.redraw(true); return; }
      if (this.target === 'spine') { this._finishSpineStroke(s); this.redraw(); return; }
      this._finishStroke(s);
      this.redraw();
      return;
    }
    const d = this.drag;
    this.drag = null;
    this.canvas.style.cursor = this.spaceHeld ? 'grab' : this.mode === 'draw' ? 'crosshair' : 'default';
    if (d && d.type === 'rclick' && !d.cancel) {
      // right-click a point: delete it (or the whole selection when it is part of one)
      if (this.selPts.has(d.index) && this.selPts.size >= 2) this.deleteSelectedPoints();
      else { this._setSel([d.index], d.index); this.deleteSelectedPoints(); }
    }
    if (d && d.type === 'pan' && d.pick) { const [px, py] = this._evtPos(e); if (Math.hypot(px - d.sx, py - d.sy) < 4) this._pickClick(e, px, py); }
    if (d && d.type === 'orbit') this._liveRef = false; // the next draw re-renders the reference at full sharpness
    if (d && (d.type === 'point' || d.type === 'deform')) this.store.endGesture();
    if (d && d.type === 'xform') {
      this._endXform();
      if (!d.moved && d.solo != null) this._setSel([d.solo], d.solo); // click on a selected point: just it
    }
    if (d && d.type === 'marquee') {
      const op = e.ctrlKey || e.metaKey || e.altKey ? 'remove' : e.shiftKey ? 'add' : 'replace';
      if (Math.hypot(d.x - d.sx, d.y - d.sy) < 4) { if (!this._pickClick(e, d.sx, d.sy) && op === 'replace') this._clearSel(); } // click: pick the part under it
      else this._marqueeSelect(d, op);
    }
    this.redraw();
  }

  _dbl(e) {
    if (this.mode !== 'edit') return;
    const [px, py] = this._evtPos(e);
    const hit = this._hitPoint(px, py);
    if (hit >= 0) { if (!this.selPts.has(hit)) this._setSel([hit], hit); this.toggleSharpSelected(); }
  }

  _key(e) {
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'a' || k === 'A')) {
      if (this.selectAllPoints()) { e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return; // let global shortcuts through
    if (k === 'Delete' || k === 'Backspace') {
      if (this.selPts.size) { e.preventDefault(); e.stopPropagation(); this.deleteSelectedPoints(); }
    } else if (k === 's' || k === 'S') {
      if (this.selPts.size) { e.preventDefault(); e.stopPropagation(); this.toggleSharpSelected(); }
    } else if (k === 'f' || k === 'F') { e.preventDefault(); e.stopPropagation(); this.fit(); }
    else if (k === 'Escape') {
      if (this.drag && this.drag.type === 'xform') this._cancelXform();
      if (this.drag && this.drag.type === 'deform' && this.drag.moved) this._cancelDeformDrag(this.drag);
      this.drag = null;
      this._clearSel(); this.stroke = null; this.redraw(); e.stopPropagation();
    }
    else if (k === 'd' || k === 'D') { e.stopPropagation(); this.setMode(this.mode === 'draw' ? 'edit' : 'draw'); }
    else if (k === 'Tab') return;
    else return;
  }

  /** True when the sketch pad wants keyboard events (so the global handler should skip them). */
  hasFocus() { return document.activeElement === this.canvas; }
  /** Pointer is over the pad (Ctrl+A selects points there even without focus). */
  isHovered() { return !!this.hovered; }

  // ---- point selection ---------------------------------------------------------------------

  _setSel(indices, primary = null) {
    this.selPts = new Set(indices.filter((i) => Number.isInteger(i) && i >= 0));
    const list = [...this.selPts];
    this.selPoint = primary != null && this.selPts.has(primary) ? primary : list.length ? list[list.length - 1] : null;
    this._selPartId = this.editing() ? this.editing().id : null;
  }

  _clearSel() { this.selPts = new Set(); this.selPoint = null; }

  /** The point selection belongs to one part: switching the edited part clears it. */
  _syncSelPart(part) {
    const id = part ? part.id : null;
    if (id !== this._selPartId) { this._clearSel(); this._selPartId = id; }
  }

  /** Selected indices that exist in the part's outline, ascending. */
  _selList(part) {
    const n = part ? part.outline.points.length : 0;
    return [...this.selPts].filter((i) => i < n).sort((a, b) => a - b);
  }

  /** Select every control point of the edited part (Ctrl+A over the pad). */
  selectAllPoints() {
    const part = this.mode === 'edit' ? this.editing() : null;
    if (!part) return false;
    this._syncSelPart(part);
    this._setSel(part.outline.points.map((_, i) => i), this.selPoint);
    this.redraw();
    return true;
  }

  _marqueeSelect(d, op) {
    const part = this.editing();
    if (!part) return;
    const x0 = Math.min(d.sx, d.x), x1 = Math.max(d.sx, d.x), y0 = Math.min(d.sy, d.y), y1 = Math.max(d.sy, d.y);
    const inside = [];
    part.outline.points.forEach((p, i) => { const s = this.toScreen(p); if (s[0] >= x0 && s[0] <= x1 && s[1] >= y0 && s[1] <= y1) inside.push(i); });
    let next;
    if (op === 'remove') next = [...this.selPts].filter((i) => !inside.includes(i));
    else if (op === 'add') next = [...this.selPts, ...inside];
    else next = inside;
    this._setSel(next, op === 'remove' ? this.selPoint : inside.length ? inside[inside.length - 1] : this.selPoint);
  }

  /** Current points of a part, including an uncommitted transform in progress. */
  _livePoints(part) {
    return this._live && part && this._live.id === part.id ? this._live.points : part.outline.points;
  }

  // ---- transform box (2+ selected points) ------------------------------------------------

  /** Local bounding box of the selected points, or null with fewer than 2 selected (edit mode). */
  _selBox(part) {
    if (this.mode !== 'edit' || !part) return null;
    const idx = this._selList(part);
    if (idx.length < 2) return null;
    const pts = this._livePoints(part);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const i of idx) { const p = pts[i]; if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
    return { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, idx };
  }

  /**
   * Screen geometry of the transform box: the selected points' bounds padded by a few pixels (so
   * the handles never sit on a point), 8 scale handles and a rotate knob above the top edge.
   * hx / hy: which side of the bounds a handle drags (-1 = min, 1 = max, 0 = none; y up).
   */
  _boxScreen(box) {
    const PAD = 9;
    const a = this.toScreen([box.x0, box.y1]), b = this.toScreen([box.x1, box.y0]);
    const l = a[0] - PAD, t = a[1] - PAD, r = b[0] + PAD, bt = b[1] + PAD;
    const mx = (l + r) / 2, my = (t + bt) / 2;
    // rotate knob above the box; below / beside it when that would leave the canvas (short pad)
    const { w = 1e9, h = 1e9 } = this._sz || {};
    const KN = 24, M = 8;
    const [rot, stem] = t - KN >= M ? [[mx, t - KN], [mx, t]] : bt + KN <= h - M ? [[mx, bt + KN], [mx, bt]]
      : r + KN <= w - M ? [[r + KN, my], [r, my]] : [[l - KN, my], [l, my]];
    return {
      l, t, r, b: bt, rot, stem,
      handles: [
        { k: 'nw', x: l, y: t, hx: -1, hy: 1 }, { k: 'n', x: mx, y: t, hx: 0, hy: 1 }, { k: 'ne', x: r, y: t, hx: 1, hy: 1 },
        { k: 'e', x: r, y: my, hx: 1, hy: 0 }, { k: 'se', x: r, y: bt, hx: 1, hy: -1 }, { k: 's', x: mx, y: bt, hx: 0, hy: -1 },
        { k: 'sw', x: l, y: bt, hx: -1, hy: -1 }, { k: 'w', x: l, y: my, hx: -1, hy: 0 },
      ],
    };
  }

  _handleAt(box, px, py) {
    const S = this._boxScreen(box);
    if (Math.hypot(px - S.rot[0], py - S.rot[1]) <= 7) return { k: 'rot' };
    for (const h of S.handles) if (Math.abs(px - h.x) <= 6 && Math.abs(py - h.y) <= 6) return h;
    return null;
  }

  _inBox(box, px, py) {
    const S = this._boxScreen(box);
    return px >= S.l && px <= S.r && py >= S.t && py <= S.b;
  }

  _hoverCursor(px, py, hit) {
    if (this.drag || this.mode !== 'edit') return;
    let cur = this.spaceHeld ? 'grab' : 'default';
    if (!this.spaceHeld) {
      const part = this.editing();
      const box = part && this.selPts.size >= 2 ? this._selBox(part) : null;
      const h = box ? this._handleAt(box, px, py) : null;
      const dh = part ? this._deformHandleAt(part, px, py) : null;
      if (dh && (hit < 0 || hasDeform(part.deform))) cur = dh === 'pivot' ? 'move' : 'grab';
      else if (h) cur = h.k === 'rot' ? 'alias' : { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' }[h.k];
      else if (hit >= 0) cur = 'pointer';
      else if (box && this._inBox(box, px, py)) cur = 'move';
    }
    if (this.canvas.style.cursor !== cur) this.canvas.style.cursor = cur;
  }

  /**
   * Start a move / scale / rotate of the selected points. The original points are kept, so every
   * pointer move recomputes from them (no drift); with sym on, the mirror partners of selected
   * points follow and selected points on the axis stay on it.
   */
  _startXform(part, kind, local, handle = null, solo = null) {
    const box = this._selBox(part);
    if (!box) return;
    const orig = part.outline.points.map((p) => p.slice());
    const tol = Math.max(1e-4, 8 / this.view.scale);
    const sel = new Set(box.idx);
    const onAxis = new Set(), mirrorOf = new Map(); // partner j (not selected) -> selected i
    if (this.symmetry) {
      for (const i of box.idx) {
        if (Math.abs(orig[i][0]) < tol) { onAxis.add(i); continue; }
        const j = mirrorPartner(orig, i, tol);
        if (j >= 0 && !sel.has(j) && !mirrorOf.has(j)) mirrorOf.set(j, i);
      }
    }
    const [sx, sy] = this.toScreen(local);
    const d = {
      type: 'xform', kind, id: part.id, orig, idx: box.idx, onAxis, mirrorOf, box, start: local, sx, sy, moved: false, solo,
      key: 'sketch-xform:' + part.id + ':' + ++this._gestureN, angle: 0,
      // every point moves: the deformer (pivot + axis) follows, so the bent shape moves rigidly
      deform0: box.idx.length === orig.length && part.deform ? normalizeDeform(part.deform) : null,
    };
    if (kind === 'scale') {
      const { hx, hy } = handle;
      d.hx = hx; d.hy = hy;
      d.corner = [hx < 0 ? box.x0 : hx > 0 ? box.x1 : box.cx, hy > 0 ? box.y1 : hy < 0 ? box.y0 : box.cy];
      d.opp = [hx < 0 ? box.x1 : hx > 0 ? box.x0 : box.cx, hy > 0 ? box.y0 : hy < 0 ? box.y1 : box.cy];
    }
    this.drag = d;
    this.canvas.style.cursor = kind === 'move' ? 'move' : kind === 'rotate' ? 'alias' : this.canvas.style.cursor;
  }

  _xformMove(d, local, e) {
    const c = [d.box.cx, d.box.cy];
    let xf, M; // M: the same map as a 2D affine { a, b, c, d, e, f } (x' = a x + c y + e, y' = b x + d y + f)
    if (d.kind === 'move') {
      let dx = local[0] - d.start[0], dy = local[1] - d.start[1];
      if (e.shiftKey) { if (Math.abs(dx) >= Math.abs(dy)) dy = 0; else dx = 0; } // one axis
      xf = (p) => [p[0] + dx, p[1] + dy];
      M = { a: 1, b: 0, c: 0, d: 1, e: dx, f: dy };
    } else if (d.kind === 'rotate') {
      let ang = Math.atan2(local[1] - c[1], local[0] - c[0]) - Math.atan2(d.start[1] - c[1], d.start[0] - c[0]);
      if (e.shiftKey) { const st = Math.PI / 12; ang = Math.round(ang / st) * st; }
      d.angle = ang;
      const co = Math.cos(ang), si = Math.sin(ang);
      xf = (p) => { const x = p[0] - c[0], y = p[1] - c[1]; return [c[0] + co * x - si * y, c[1] + si * x + co * y]; };
      M = { a: co, b: si, c: -si, d: co, e: c[0] - co * c[0] + si * c[1], f: c[1] - si * c[0] - co * c[1] };
    } else {
      const a = e.altKey ? c : d.opp;
      d.alt = e.altKey;
      // the dragged handle's corner follows the pointer
      const tgt = [d.corner[0] + local[0] - d.start[0], d.corner[1] + local[1] - d.start[1]];
      const f = (k) => { const den = d.corner[k] - a[k]; return Math.abs(den) > 1e-9 ? (tgt[k] - a[k]) / den : 1; };
      let sx = d.hx ? f(0) : 1, sy = d.hy ? f(1) : 1;
      if (e.shiftKey) {
        if (d.hx && d.hy) {
          // uniform: project the pointer onto the anchor -> corner diagonal
          const vx = d.corner[0] - a[0], vy = d.corner[1] - a[1], L = vx * vx + vy * vy;
          const s = L > 1e-18 ? ((tgt[0] - a[0]) * vx + (tgt[1] - a[1]) * vy) / L : 1;
          sx = sy = s;
        } else { const s = d.hx ? sx : sy; sx = sy = s; }
      }
      d.scale = [sx, sy];
      xf = (p) => [a[0] + (p[0] - a[0]) * sx, a[1] + (p[1] - a[1]) * sy];
      M = { a: sx, b: 0, c: 0, d: sy, e: a[0] - a[0] * sx, f: a[1] - a[1] * sy };
    }
    const pts = d.orig.map((p) => p.slice());
    for (const i of d.idx) {
      let q = xf(d.orig[i]);
      if (d.onAxis.has(i)) q = [0, q[1]];
      pts[i] = [round(q[0], 5), round(q[1], 5)];
    }
    for (const [j, i] of d.mirrorOf) pts[j] = [round(-pts[i][0], 5), pts[i][1]];
    this._queueLive(d, pts, d.deform0 ? transformDeform(d.deform0, M) : null);
  }

  /** Show the transformed points now; write them to the store at most once per frame (one undo step per drag). */
  _queueLive(d, points, deform = null) {
    this._live = { id: d.id, points, key: d.key, dirty: true, deform };
    if (!this._liveRaf) this._liveRaf = requestAnimationFrame(() => { this._liveRaf = null; this._flushLive(); });
    this.redraw();
  }

  _flushLive() {
    const L = this._live;
    if (!L || !L.dirty) return;
    L.dirty = false;
    const part = this.store.getPart(L.id);
    if (!part || part.outline.points.length !== L.points.length) { this._live = null; return; }
    this.store.updatePart(L.id, 'transform points', (p) => {
      p.outline = { ...p.outline, points: L.points.map((q) => [q[0], q[1]]) };
      if (L.deform) p.deform = { ...L.deform, pivot: L.deform.pivot.slice() };
    }, { coalesce: L.key, gesture: true });
    this._committedKey = L.key;
  }

  _endXform() {
    if (this._liveRaf) { cancelAnimationFrame(this._liveRaf); this._liveRaf = null; }
    const had = !!this._live;
    this._flushLive();
    this._live = null;
    if (had) this.store.endGesture();
  }

  /** Esc during a transform drag: put the points back (the drag's commits are undone). */
  _cancelXform() {
    const d = this.drag;
    if (!d || d.type !== 'xform') return;
    if (this._liveRaf) { cancelAnimationFrame(this._liveRaf); this._liveRaf = null; }
    if (this._committedKey === d.key) {
      this.store.updatePart(d.id, 'transform points', (p) => {
        p.outline = { ...p.outline, points: d.orig.map((q) => q.slice()) };
        if (d.deform0) p.deform = { ...d.deform0, pivot: d.deform0.pivot.slice() };
      }, { coalesce: d.key, gesture: true });
    }
    this._live = null;
    this.store.endGesture();
  }

  // ---- bend / twist / flare handles -------------------------------------------------------

  /** Inspector's bend section opened / closed. */
  setDeformOpen(open) {
    this.deformOpen = !!open;
    this._updateHint();
    this.redraw();
  }

  /** Draw (and hit-test) the deformer of this part? Edit mode, and the section open or a real deform. */
  _deformShown(part) {
    return this.mode === 'edit' && !!part && part.outline.points.length >= 3 && (this.deformOpen || hasDeform(part.deform));
  }

  /** Resolved outline (fine, no jitter) for the deformer's extent, cached per outline. */
  _deformCurve(part) {
    const o = part.outline;
    const key = JSON.stringify([o.points, o.smooth, o.sharp, o.tension]);
    if (this._deformCurveCache && this._deformCurveCache.key === key) return this._deformCurveCache.pts;
    let pts = null;
    const teddy = this.hooks.teddy ? this.hooks.teddy() : null;
    if (teddy && typeof teddy.resolveOutline === 'function') {
      try { pts = teddy.resolveOutline(o, { edgeLen: Math.max(1e-4, diagOf(o.points) / 300), jitter: 0 }); } catch { pts = null; }
    }
    if (!pts || pts.length < 3) pts = o.points;
    this._deformCurveCache = { key, pts };
    return pts;
  }

  /**
   * Screen geometry of the deformer: pivot P, axis ends A (start) / B (end), knob K a little past B
   * on the axis ray. The knob is kept inside the canvas (pulled in along the ray; when even that
   * is impossible it goes on the opposite ray and flip = true: the axis then points away from it).
   */
  _deformScreen(part) {
    const d = effectiveDeform(part);
    const info = axisInfo(d, this._deformCurve(part));
    const P = this.toScreen(d.pivot), A = this.toScreen(info.start), B = this.toScreen(info.end);
    const ux = info.dir[0], uy = -info.dir[1]; // screen y points down
    const { w, h } = this._size();
    const M = 10;
    // farthest distance along ±u from P that stays inside the canvas (minus a margin)
    const room = (sx, sy) => {
      let t = Infinity;
      if (sx > 1e-9) t = Math.min(t, (w - M - P[0]) / sx); else if (sx < -1e-9) t = Math.min(t, (M - P[0]) / sx);
      if (sy > 1e-9) t = Math.min(t, (h - M - P[1]) / sy); else if (sy < -1e-9) t = Math.min(t, (M - P[1]) / sy);
      return t;
    };
    const want = Math.max(28, Math.hypot(B[0] - P[0], B[1] - P[1]) + 26);
    let flip = false, dist = Math.min(want, room(ux, uy));
    if (!(dist >= 24)) {
      const back = Math.min(Math.max(28, Math.hypot(A[0] - P[0], A[1] - P[1]) + 26), room(-ux, -uy));
      if (back > dist) { flip = true; dist = back; }
    }
    if (!Number.isFinite(dist)) dist = want;
    const k = flip ? -1 : 1;
    const K = [P[0] + k * ux * dist, P[1] + k * uy * dist];
    return { d, info, P, A: [A[0] - ux * 10, A[1] - uy * 10], B: [B[0] + ux * 10, B[1] + uy * 10], K, ux, uy, flip, stemFrom: flip ? [A[0] - ux * 10, A[1] - uy * 10] : [B[0] + ux * 10, B[1] + uy * 10] };
  }

  /** 'pivot' | 'knob' | null under the pointer (only where the deformer is shown). */
  _deformHandleAt(part, px, py) {
    if (!part || !this._deformShown(part)) return null;
    const S = this._deformScreen(part);
    if (Math.hypot(px - S.K[0], py - S.K[1]) <= 8) return 'knob';
    if (Math.hypot(px - S.P[0], py - S.P[1]) <= 8) return 'pivot';
    return null;
  }

  _deformDragMove(d, local, e) {
    const base = d.base;
    let next;
    if (d.which === 'pivot') {
      let q = local;
      if (e.shiftKey) { const g = this._gridStep() / 10 || 0.01; q = [Math.round(q[0] / g) * g, Math.round(q[1] / g) * g]; }
      next = { ...base, pivot: [round(q[0], 5), round(q[1], 5)] };
    } else {
      let a = Math.atan2(local[1] - base.pivot[1], local[0] - base.pivot[0]) * 180 / Math.PI + (d.flip ? 180 : 0);
      if (a > 180) a -= 360;
      if (e.shiftKey) a = Math.round(a / 15) * 15;
      a = round(a, 2);
      if (a <= -180) a += 360;
      next = { ...base, angle: a === 0 ? 0 : a };
    }
    this.store.updatePart(d.id, d.which === 'pivot' ? 'move bend pivot' : 'turn bend axis', (p) => { p.deform = next; }, { coalesce: d.key, gesture: true });
  }

  /** Esc during a pivot / knob drag: put the deform back as it was (or remove it if it was new). */
  _cancelDeformDrag(d) {
    const had = this.store.getPart(d.id);
    if (!had) return;
    this.store.updatePart(d.id, 'bend (cancel)', (p) => { if (d.hadDeform === false) delete p.deform; else p.deform = d.base; }, { coalesce: d.key, gesture: true });
    this.store.endGesture();
  }

  _drawDeform(ctx, part) {
    const S = this._deformScreen(part);
    const bent = hasDeform(S.d);
    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = DEFORM_COLOR;
    ctx.globalAlpha = bent ? 1 : 0.75;
    // axis over the part's extent (dashed), ticks at the two ends of the part
    ctx.setLineDash([7, 4]);
    ctx.beginPath(); ctx.moveTo(S.A[0], S.A[1]); ctx.lineTo(S.B[0], S.B[1]); ctx.stroke();
    ctx.setLineDash([]);
    const tick = (q) => { const s = this.toScreen(q); ctx.beginPath(); ctx.moveTo(s[0] + S.uy * 7, s[1] - S.ux * 7); ctx.lineTo(s[0] - S.uy * 7, s[1] + S.ux * 7); ctx.stroke(); };
    tick(S.info.start); tick(S.info.end);
    // stem + angle knob on the axis ray, past the +axis end (pulled inside the canvas when needed)
    ctx.beginPath(); ctx.moveTo(S.stemFrom[0], S.stemFrom[1]); ctx.lineTo(S.K[0], S.K[1]); ctx.stroke();
    ctx.fillStyle = DEFORM_COLOR;
    ctx.strokeStyle = '#17191c';
    ctx.beginPath(); ctx.arc(S.K[0], S.K[1], 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    // pivot: a white diamond with a magenta rim (outline points are yellow circles / squares)
    const [x, y] = S.P;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = DEFORM_COLOR;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x, y - 7); ctx.lineTo(x + 7, y); ctx.lineTo(x, y + 7); ctx.lineTo(x - 7, y); ctx.closePath(); ctx.fill(); ctx.stroke();
    // label
    const dd = S.d;
    const parts = [];
    if (dd.bend) parts.push(`bend ${round(dd.bend, 1)}°`);
    if (dd.twist) parts.push(`twist ${round(dd.twist, 1)}°`);
    if (dd.flare) parts.push(`flare ${round(dd.flare, 2)}`);
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = DEFORM_COLOR;
    ctx.globalAlpha = 1;
    ctx.fillText(parts.length ? parts.join(' · ') : 'bend axis', S.K[0] + 9, S.K[1] + 3);
    ctx.restore();
  }

  // ---- edits -----------------------------------------------------------------------------

  _commitOutline(id, outline, label, coalesce) {
    this.store.updatePart(id, label, (p) => {
      const tension = typeof outline.tension === 'number' ? outline.tension : p.outline && typeof p.outline.tension === 'number' ? p.outline.tension : undefined;
      p.outline = { points: outline.points.map((q) => [q[0], q[1]]), smooth: outline.smooth !== false, sharp: (outline.sharp || []).slice() };
      if (tension !== undefined) p.outline.tension = tension;
    }, coalesce ? { coalesce, gesture: true } : {});
  }

  // ---- curve controls --------------------------------------------------------------------

  _simplifyLabel(tol) {
    // approximate resulting control-point count for the part being edited (or "% of size")
    const part = this.store.selected;
    const raw = part ? this._rawFor(part) || { points: part.outline.points, sharp: part.outline.sharp || [] } : null;
    if (!raw || raw.points.length < 4) return (tol * 100).toFixed(1) + ' %';
    const n = simplifyClosedKeep(raw.points, diagOf(raw.points) * tol, raw.sharp || []).points.length;
    return `≈${n} pts`;
  }

  /** The original (denser) points of a part, if its outline has not been edited since they were simplified. */
  _rawFor(part) {
    const r = part && this.rawOutlines.get(part.id);
    if (!r) return null;
    return r.sig === JSON.stringify(part.outline.points) ? r : null;
  }

  _rememberRaw(id, points, sharp, result) {
    this.rawOutlines.set(id, { points: points.map((p) => p.slice()), sharp: (sharp || []).slice(), sig: JSON.stringify(result) });
  }

  /** Re-simplify the selected parts' outlines with the current simplify amount (from their raw points when kept). */
  resimplifySelected({ onlyWithRaw = false } = {}) {
    const parts = this.store.selectedParts;
    if (!parts.length) { log('Select a part to re-simplify', 'warn'); return; }
    const jobs = [];
    for (const p of parts) {
      let raw = this._rawFor(p);
      if (!raw) {
        if (onlyWithRaw) continue;
        raw = { points: p.outline.points, sharp: p.outline.sharp || [] };
      }
      if (raw.points.length < 4) continue;
      const r = simplifyClosedKeep(raw.points, diagOf(raw.points) * this.simplifyTol, raw.sharp);
      if (r.points.length < 3) continue;
      const pts = r.points.map((q) => [round(q[0], 5), round(q[1], 5)]);
      jobs.push({ id: p.id, raw, pts, sharp: r.sharp });
    }
    if (!jobs.length) return;
    const byId = new Map(jobs.map((j) => [j.id, j]));
    this.store.updateParts(jobs.map((j) => j.id), 're-simplify outline', (p) => {
      const j = byId.get(p.id);
      p.outline = { ...p.outline, points: j.pts, sharp: j.sharp };
    });
    this.store.endGesture();
    for (const j of jobs) this._rememberRaw(j.id, j.raw.points, j.raw.sharp, j.pts);
    this._clearSel();
    log(jobs.map((j) => `${j.raw.points.length} → ${j.pts.length} points`).join(', '), 'ok');
  }

  addPointsSelected() { this._outlineOp('add points', (o) => subdivideOutline(o)); }
  smoothPointsSelected() { this._outlineOp('smooth points', (o) => relaxOutline(o, 0.5, 2)); }

  _outlineOp(label, fn) {
    const parts = this.store.selectedParts;
    if (!parts.length) { log('Select a part first', 'warn'); return; }
    this.store.updateParts(parts.map((p) => p.id), label, (p) => {
      const o = fn(p.outline);
      p.outline = { ...p.outline, points: o.points.map((q) => [round(q[0], 5), round(q[1], 5)]), sharp: (o.sharp || []).slice() };
    });
    this.store.endGesture();
    this._clearSel();
  }

  _syncCurveBar() {
    if (!this.curveBar) return;
    const ps = this.store.selectedParts;
    const p = this.store.selected || ps[0];
    const on = !!p;
    for (const x of this.curveBar.querySelectorAll('input[type=range]:not(.sk-simp), button')) x.disabled = !on;
    const shared = (fn) => { if (!ps.length) return null; const v = fn(ps[0]); return ps.every((q) => fn(q) === v) ? v : null; };
    const setR = (r, v, txt, val, fmt) => {
      if (document.activeElement === r) return;
      if (val == null) { r.classList.add('mixed'); txt.textContent = ps.length ? 'mixed' : '–'; return; }
      r.classList.remove('mixed');
      r.value = String(val);
      txt.textContent = fmt(val);
    };
    setR(this.tensionR, null, this.tensionV, shared((q) => (typeof q.outline.tension === 'number' ? q.outline.tension : 1)), (x) => x.toFixed(2));
    setR(this.spacingR, null, this.spacingV, shared((q) => (q.inflate || {}).edgeLen), fmtLen);
    setR(this.jitterR, null, this.jitterV, shared((q) => (q.inflate || {}).jitter), (x) => Number(x).toFixed(2));
    if (document.activeElement !== this.simpR) {
      this.simpR.value = String(Math.log10(this.simplifyTol));
      this.simpV.textContent = this._simplifyLabel(this.simplifyTol);
    }
  }

  /** Resampled outline points of a part (what the mesher uses), cached by outline + spacing + jitter. */
  _ticksFor(part) {
    if (!this.showTicks || !part || part.outline.points.length < 3) return null;
    const inf = part.inflate || {};
    const key = JSON.stringify([part.id, part.outline, inf.edgeLen, inf.jitter]);
    if (this._tickCache && this._tickCache.key === key) return this._tickCache.pts;
    let pts = null;
    const teddy = this.hooks.teddy ? this.hooks.teddy() : null;
    const fn = teddy && typeof teddy.resolveOutline === 'function' ? teddy.resolveOutline : null;
    if (fn) {
      try {
        // same seeded jitter as the mesher would use is not reproducible here (seed per part); a fixed seed shows the density + unevenness
        pts = fn(part.outline, { edgeLen: Math.max(0.002, inf.edgeLen || 0.03), jitter: inf.jitter || 0, rng: new RNG(12345) });
      } catch { pts = null; }
    }
    this._tickCache = { key, pts };
    return pts;
  }

  /** Indices of the selected points plus (with sym on) their mirror partners. */
  _withPartners(part, idx) {
    const out = new Set(idx);
    if (this.symmetry) {
      const tol = Math.max(1e-4, 8 / this.view.scale);
      for (const i of idx) { const j = mirrorPartner(part.outline.points, i, tol); if (j >= 0) out.add(j); }
    }
    return [...out].sort((x, y) => x - y);
  }

  /** Delete the selected points (and their mirror partners with sym on); never below 3 points. */
  deleteSelectedPoints() {
    const part = this.editing();
    if (!part) return;
    const idx = this._withPartners(part, this._selList(part));
    if (!idx.length) return;
    const n = part.outline.points.length;
    if (n <= 3) { log('An outline needs at least 3 points', 'warn'); return; }
    let outline = part.outline;
    let removed = 0;
    for (let k = idx.length - 1; k >= 0 && outline.points.length > 3; k--) { outline = removePoint(outline, idx[k]); removed++; }
    if (removed < idx.length) log(`Deleted ${removed} of ${idx.length} points: an outline needs at least 3`, 'warn');
    this._commitOutline(part.id, outline, removed > 1 ? `delete ${removed} points` : 'delete point', null);
    this._clearSel();
    this.redraw();
  }

  /** Back-compat name (single point = the selection). */
  deleteSelectedPoint() { this.deleteSelectedPoints(); }

  /** S / double-click: make the selected points sharp, or smooth again if they all are already. */
  toggleSharpSelected() {
    const part = this.editing();
    if (!part) return;
    const sel = this._selList(part);
    if (!sel.length) return;
    const idx = this._withPartners(part, sel);
    const cur = new Set(part.outline.sharp || []);
    const makeSharp = !sel.every((i) => cur.has(i));
    for (const i of idx) { if (makeSharp) cur.add(i); else cur.delete(i); }
    this._commitOutline(part.id, { ...part.outline, sharp: [...cur].sort((a, b) => a - b) }, makeSharp ? 'make sharp' : 'make smooth', null);
    this.redraw();
  }

  _setSmooth(on) {
    const part = this.store.selected;
    if (!part) return;
    this.store.updatePart(part.id, 'smooth', (p) => { p.outline.smooth = !!on; });
  }

  symmetrizeSelected() {
    const part = this.store.selected;
    if (!part) { log('Select a part to symmetrize', 'warn'); return; }
    const points = symmetrize(part.outline.points, Math.max(1e-4, 2 / this.view.scale));
    this._commitOutline(part.id, { points, smooth: part.outline.smooth, sharp: [] }, 'symmetrize', null);
    this._clearSel();
  }

  /** target 'spine': the open stroke, mapped into the world through the pad's plane, becomes a spine. */
  _finishSpineStroke(raw) {
    if (raw.length < 2) return;
    const b = bounds(raw);
    if (Math.hypot(b.maxX - b.minX, b.maxY - b.minY) * this.view.scale < 12) { log('Stroke too small for a spine', 'warn'); return; }
    const M = composeMatrix(this.frameTransform());
    const world = raw.map((p) => [0, 1, 2].map((k) => M[k] * p[0] + M[4 + k] * p[1] + M[12 + k]));
    const id = this.hooks.createSpine ? this.hooks.createSpine(world) : null;
    if (id) {
      // one line = one spine: the next stroke makes a part again (no second spine by accident)
      this.target = 'new';
      if (this.targetSel) this.targetSel.value = 'new';
      this._fitFor = undefined;
      this._syncDepthUi();
      this._updateHint();
    }
  }

  _finishStroke(raw) {
    if (raw.length < 4) return;
    const b = bounds(raw);
    const diag = Math.hypot(b.maxX - b.minX, b.maxY - b.minY);
    if (diag * this.view.scale < 12) { log('Stroke too small', 'warn'); return; }
    const eps = Math.max(1.5 / this.view.scale, diag * this.simplifyTol);
    // dense copy of the stroke (de-duplicated at ~1 px) kept for re-simplifying both ways
    let dense = simplifyClosedStroke(raw, Math.max(1 / this.view.scale, diag * 0.001));
    let pts = simplifyClosedStroke(raw, eps);
    if (this.symmetry) { pts = symmetrize(pts, 3 / this.view.scale); dense = null; }
    pts = pts.map((p) => [round(p[0], 4), round(p[1], 4)]);
    if (pts.length < 3) { log('Stroke too simple; draw a closed loop', 'warn'); return; }
    const id = this._applyOutline({ points: pts, smooth: true, sharp: [] }, 'draw');
    if (id && dense && dense.length > pts.length) {
      // the new part's outline was re-centred on its pivot: keep the raw stroke in the same coordinates
      const [sx, sy] = this._lastShift || [0, 0];
      const part = this.store.thing.parts.find((p) => p.id === id);
      this._rememberRaw(id, dense.map((p) => [p[0] - sx, p[1] - sy]), [], part ? part.outline.points : pts);
    }
  }

  /** Replace the selected part's outline, or create a new part, according to the draw target. */
  _applyOutline(outline, label) {
    const sel = this.store.selected;
    if (this.target === 'replace' && sel) {
      this._commitOutline(sel.id, outline, label + ' (replace outline)', null);
      this._clearSel();
      return sel.id;
    }
    const transform = this.newPartTransform();
    // Put the new part's pivot at the centre of the drawn shape (not at the plane's origin), so the
    // move / rotate / scale gizmo sits on the shape and turns it about its own middle.
    // (A new part has no bend yet, so there is no deform.pivot to shift with it. 'replace outline'
    // above keeps the part's deform as it is: the new outline is a new shape, not a moved one.)
    this._lastShift = [0, 0];
    const c = outlineCentre(outline);
    if (c && (c[0] || c[1])) {
      const M = composeMatrix(transform);
      transform.position = [0, 1, 2].map((k) => round(M[k] * c[0] + M[4 + k] * c[1] + M[12 + k], 5));
      outline = { ...outline, points: outline.points.map((p) => [round(p[0] - c[0], 5), round(p[1] - c[1], 5)]) };
      this._lastShift = c;
      // 'on selection plane' draws in the selected part's frame, and the new part becomes the
      // selection: shift the view by the same amount so nothing moves on screen
      if (this.anchor === 'selection' && sel) { this.view.cx -= c[0]; this.view.cy -= c[1]; }
    }
    let newId = null;
    const curve0 = newPartCurve();
    this.store.update(label + ' (new part)', (d) => {
      newId = this.store.nextId(d);
      const n = d.parts.length;
      d.parts.push({
        id: newId,
        name: 'part ' + (n + 1),
        outline: { points: outline.points, smooth: outline.smooth !== false, sharp: outline.sharp || [], ...(curve0.tension !== undefined ? { tension: curve0.tension } : {}) },
        transform,
        inflate: { ...curve0.inflate },   // the spacing / unevenness last set by hand stick for new lines
        color: colorForNewPart(PALETTE[n % PALETTE.length]),
        group: sel ? sel.group : 'main',
      });
    }, { structural: true, select: null });
    this.store.select(newId);
    this._clearSel();
    return newId;
  }

  async applyPreset(name) {
    const sel = this.editing() || this.store.selected;
    const b = sel && sel.outline.points.length >= 3 ? bounds(sel.outline.points) : { minX: -0.25, maxX: 0.25, minY: -0.15, maxY: 0.15 };
    const w = Math.max(0.02, b.maxX - b.minX), h = Math.max(0.02, b.maxY - b.minY);
    const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
    let outline = null;
    const lib = this.hooks.outlines ? await this.hooks.outlines() : null;
    if (lib) outline = tryLibraryPreset(lib, name, w, h);
    if (!outline) {
      outline = name === 'rect' ? presetRect(w, h)
        : name === 'ellipse' ? presetEllipse(w, h)
        : name === 'blob' ? presetBlob(Math.max(w, h), Math.floor(Math.random() * 1e6))
        : presetRoundedRect(w, h);
    }
    outline = { ...outline, points: outline.points.map((p) => [round(p[0] + cx, 4), round(p[1] + cy, 4)]) };
    this._applyOutline(outline, 'preset ' + name);
  }

  // ---- drawing ---------------------------------------------------------------------------

  _gridStep() {
    const s = this.view.scale;
    const steps = [0.001, 0.01, 0.1, 1, 10];
    for (const st of steps) if (st * s >= 7) return st;
    return 10;
  }

  onSelect() {
    this._syncSelPart(this.editing()); // the point selection survives selection events that keep the edited part
    // Fit the view to a part only when that part's outline is what the pad is editing. While
    // drawing new parts the view must stay exactly where the user left it (a finished stroke
    // selects the new part, which used to re-frame the pad on the origin).
    this._holdView(); // selecting never moves the view; F frames the part
    const part = this.store.selected;
    if (this.smoothBox) this.smoothBox.checked = part ? part.outline.smooth !== false : true;
    this._syncCurveBar();
    this._updateHint();
    this.redraw(true);
  }

  onDoc() {
    const part = this.store.selected;
    if (this.smoothBox) this.smoothBox.checked = part ? part.outline.smooth !== false : true;
    this._syncCurveBar();
    const ed = this.editing();
    this._syncSelPart(ed);
    if (ed && this.selPts.size) {
      const n = ed.outline.points.length;
      if ([...this.selPts].some((i) => i >= n)) this._setSel([...this.selPts].filter((i) => i < n), this.selPoint != null && this.selPoint < n ? this.selPoint : null);
    }
    this._updateHint();
    this.redraw();
  }

  /**
   * After "Centre pivot" moved a part's outline by −shift in its local plane: keep the kept raw
   * stroke (Re-simplify) valid and, if the pad shows that part, shift the view with it so nothing
   * jumps on screen.
   */
  outlineShifted(id, shift) {
    const [cx, cy] = shift || [0, 0];
    const raw = this.rawOutlines.get(id);
    if (raw) {
      const part = this.store.getPart(id);
      raw.points = raw.points.map((p) => [p[0] - cx, p[1] - cy]);
      if (part) raw.sig = JSON.stringify(part.outline.points);
    }
    const ed = this.editing();
    if (ed && ed.id === id) { this.view.cx -= cx; this.view.cy -= cy; this.redraw(true); }
  }

  redraw(viewChanged = false) {
    if (this._raf) { if (viewChanged) this._viewChanged = true; return; }
    this._viewChanged = this._viewChanged || viewChanged;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      try { this._draw(); } catch (e) { reportError(e, 'sketch draw'); }
      this._viewChanged = false;
    });
  }

  _draw() {
    try { this._frameM = composeMatrix(this.frameTransform()); } catch { /* keep the last one */ }
    const cv = this.canvas, ctx = this.ctx;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = this.wrap.clientWidth || 1, h = this.wrap.clientHeight || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      cv.style.width = w + 'px'; cv.style.height = h + 'px';
    }
    this._sz = { w, h };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#17191c';
    ctx.fillRect(0, 0, w, h);
    this._drawGrid(ctx, w, h);
    this._drawReference(ctx, w, h, dpr);
    this._drawSection(ctx);
    if (this.freeActive()) this._drawTriad(ctx, w, h);

    let part = this.editing();
    if (part && this._live && this._live.id === part.id) part = { ...part, outline: { ...part.outline, points: this._live.points }, ...(this._live.deform ? { deform: this._live.deform } : {}) };
    if (part && part.outline.points.length) this._drawOutline(ctx, part);
    if (part && this.mode === 'edit') this._drawSelectionBox(ctx, part);
    if (part && this._deformShown(part)) this._drawDeform(ctx, part);
    const d = this.drag;
    if (d && d.type === 'marquee' && Math.hypot(d.x - d.sx, d.y - d.sy) >= 4) {
      const col = d.op === 'remove' ? '255,102,85' : d.op === 'add' ? '127,212,255' : '255,204,68';
      ctx.fillStyle = `rgba(${col},0.08)`;
      ctx.strokeStyle = `rgba(${col},0.95)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      const x = Math.min(d.sx, d.x) + 0.5, y = Math.min(d.sy, d.y) + 0.5, ww = Math.abs(d.x - d.sx), hh = Math.abs(d.y - d.sy);
      ctx.fillRect(x, y, ww, hh);
      ctx.strokeRect(x, y, ww, hh);
      ctx.setLineDash([]);
    }

    if (this.stroke && this.stroke.length > 1) {
      ctx.strokeStyle = '#7fd4ff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      this.stroke.forEach((p, i) => { const s = this.toScreen(p); if (i) ctx.lineTo(s[0], s[1]); else ctx.moveTo(s[0], s[1]); });
      if (this.target !== 'spine') ctx.closePath(); // a spine is an open line
      ctx.strokeStyle = this.target === 'spine' ? '#3fe0c5' : '#7fd4ff';
      ctx.stroke();
    }
    if (this.symmetry) {
      const a = this.toScreen([0, 0]);
      ctx.strokeStyle = 'rgba(255,120,200,0.5)';
      ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(a[0], 0); ctx.lineTo(a[0], h); ctx.stroke();
      ctx.setLineDash([]);
    }
    this._drawCursorInfo();
  }

  _drawCursorInfo() {
    if (!this.info) return;
    const part = this.editing();
    const sel = this.store.selected;
    let txt;
    if (this.mode === 'draw') {
      const nSel = this.store.selectedParts.length;
      txt = this.target === 'spine'
        ? `Draw: one line down the middle → spine for ${nSel ? `${nSel} selected part${nSel > 1 ? 's' : ''}` : 'nothing (select parts first, or add targets later)'}`
        : this.target === 'new'
        ? `Draw: new part on ${this.plane === 'free' ? `free 3D · turn ${round(this.free.yaw, 0)}° tilt ${round(-this.free.pitch, 0)}°` : this.anchor === 'selection' && sel ? 'selection plane' : PLANES[this.plane].label}${this.depthActive() && this.depth ? ` · depth ${round(this.depth * 100, 1)} cm` : ''}`
        : sel ? `Draw: replace outline of ${sel.name}` : 'Draw: select a part first';
    } else {
      const more = this.store.selectedParts.length - 1;
      const ns = this.selPts.size;
      txt = part ? `${part.name}${more > 0 ? ` (+${more} selected)` : ''} · ${part.outline.points.length} pts${ns > 1 ? ` · ${ns} selected` : this.selPoint != null ? ' · point ' + this.selPoint : ''}` : 'Select a part, or switch to Draw';
      const d = this.drag;
      if (d && d.type === 'deform' && d.moved && part) {
        const df = effectiveDeform(part);
        txt += d.which === 'pivot' ? ` · bend pivot (${df.pivot[0].toFixed(3)}, ${df.pivot[1].toFixed(3)}) m` : ` · bend axis ${round(df.angle, 1)}°`;
      } else if (d && d.type === 'xform' && d.moved) {
        if (d.kind === 'rotate') txt += ` · rotate ${round(d.angle * 180 / Math.PI, 1)}°`;
        else if (d.kind === 'scale' && d.scale) txt += ` · scale ${round(d.scale[0], 3)} × ${round(d.scale[1], 3)}`;
      }
    }
    if (this.cursor) txt += `  (${this.cursor[0].toFixed(3)}, ${this.cursor[1].toFixed(3)}) m`;
    this.info.textContent = txt;
  }

  _drawGrid(ctx, w, h) {
    const step = this._gridStep();
    const major = step * 10;
    const [x0, y1] = this.toLocal(0, 0);
    const [x1, y0] = this.toLocal(w, h);
    const lines = (st, color) => {
      const n = (x1 - x0) / st + (y1 - y0) / st;
      if (n > 600) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = Math.ceil(x0 / st) * st; x <= x1; x += st) { const sx = Math.round(this.toScreen([x, 0])[0]) + 0.5; ctx.moveTo(sx, 0); ctx.lineTo(sx, h); }
      for (let y = Math.ceil(y0 / st) * st; y <= y1; y += st) { const sy = Math.round(this.toScreen([0, y])[1]) + 0.5; ctx.moveTo(0, sy); ctx.lineTo(w, sy); }
      ctx.stroke();
    };
    lines(step, '#202328');
    lines(major, '#2f343b');
    // axes
    const o = this.toScreen([0, 0]);
    ctx.strokeStyle = 'rgba(220,80,80,0.6)';
    ctx.beginPath(); ctx.moveTo(0, Math.round(o[1]) + 0.5); ctx.lineTo(w, Math.round(o[1]) + 0.5); ctx.stroke();
    ctx.strokeStyle = 'rgba(80,200,80,0.6)';
    ctx.beginPath(); ctx.moveTo(Math.round(o[0]) + 0.5, 0); ctx.lineTo(Math.round(o[0]) + 0.5, h); ctx.stroke();
    // labels on major lines
    ctx.fillStyle = '#6b727c';
    ctx.font = '10px system-ui, sans-serif';
    const fmt = (v) => (major >= 1 ? v.toFixed(0) + ' m' : major >= 0.1 ? (v * 100).toFixed(0) + ' cm' : (v * 1000).toFixed(0) + ' mm');
    if ((x1 - x0) / major < 60) for (let x = Math.ceil(x0 / major) * major; x <= x1; x += major) ctx.fillText(fmt(round(x, 6)), this.toScreen([x, 0])[0] + 2, h - 4);
    if ((y1 - y0) / major < 60) for (let y = Math.ceil(y0 / major) * major; y <= y1; y += major) ctx.fillText(fmt(round(y, 6)), 3, this.toScreen([0, y])[1] - 2);
  }

  // ---- reference silhouettes ---------------------------------------------------------------
  //
  // The other parts are rasterised into offscreen canvases defined in the sketch plane's LOCAL
  // metric space (a fixed rect around all of them), keyed on content only. View changes (pan,
  // zoom, splitter / window resize) just drawImage that raster with the current transform, so
  // they never re-project a triangle. Content changes re-rasterise off the interaction path
  // (debounced; postponed while a gizmo drag runs). Once the view settles while zoomed in, a
  // sharper raster of the visible rect is made on a debounce and drawn over the base one.

  _refLayers() {
    const doc = this.store.thing;
    const editing = this.editing();
    const sel = new Set(this.store.selectedIds);
    const others = doc.parts.filter((p) => !p.hidden && (!editing || p.id !== editing.id)); // hidden parts: not drawn
    return {
      plain: others.filter((p) => !sel.has(p.id) || !editing),
      strong: editing ? others.filter((p) => sel.has(p.id)) : [],
    };
  }

  /** Cheap content key (no geometry): frame, editing id, and per part transform / colour / data serial. */
  _refContentKey(layers) {
    const stamp = [this.store.version, this.store.selectedIds.join(','), this.mode, this.target, this.plane, this.anchor, this.depth, this.free.yaw, this.free.pitch, this.free.target.join(',')];
    const getData = this.hooks.getPreviewData || (() => null);
    let serialSum = 0;
    for (const p of this.store.thing.parts) { const d = getData(p.id); serialSum = (serialSum * 31 + (d ? dataSerial(d) : 0)) | 0; }
    stamp.push(serialSum);
    const s = stamp.join('|');
    if (this._refStamp === s) return this._refKey;
    const part = (p) => { const d = getData(p.id); return [p.id, p.transform, p.color, p.op, d ? dataSerial(d) : p.outline]; };
    const editing = this.editing();
    this._refStamp = s;
    this._refKey = JSON.stringify([this.frameTransform(), editing && editing.id, layers.plain.map(part), layers.strong.map(part)]);
    return this._refKey;
  }

  /** Identifies the plane the pad is showing (position, orientation and scale). */
  _frameKey() { return composeMatrix(this.frameTransform()).map((v) => Math.round(v * 1e6)).join(); }

  _drawReference(ctx, w, h, dpr) {
    const layers = this._refLayers();
    if (!layers.plain.length && !layers.strong.length) return;
    const key = this._refContentKey(layers);
    let ref = this._ref;
    const fk = this._frameKey();
    // The picture of the other shapes is drawn in the plane it was made for. When the plane has changed
    // (another part selected in Edit, Edit / Draw switched) the old picture would sit in the wrong place
    // for a moment, so it is redrawn at once; the same while the free view is being turned.
    if ((this._liveRef || (ref && ref.fk !== fk)) && (!ref || ref.key !== key || ref.fk !== fk)) {
      try { const r = this._rasterRef(layers, key, null, 768); if (r) { r.low = true; r.fk = fk; ref = this._ref = r; this._refSharp = null; if (!this._liveRef) this._scheduleRefRaster(150); } else if (ref && ref.fk !== fk) ref = this._ref = null; } catch (e) { reportError(e, 'sketch reference'); }
    } else if (!ref || ref.key !== key || ref.low) this._scheduleRefRaster(!ref ? 0 : 150);
    if (ref) {
      const sharp = this._refSharp && this._refSharp.key === ref.key ? this._refSharp : null;
      if (!this._sharpWanted(w, h, dpr, ref)) this._scheduleSharpen();
      this._blitRef(ctx, ref, sharp, dpr);
    }
  }

  _blitRef(ctx, ref, sharp, dpr) {
    const S = this.view.scale, cx = this.view.cx, cy = this.view.cy;
    const { w, h } = this._sz || this._size();
    const blit = (r, canvas, alpha, clipOut) => {
      ctx.save();
      if (clipOut) {
        // draw the base layer everywhere except where the sharp raster covers
        const a = this.toScreen([clipOut.x0, clipOut.y1]), b = this.toScreen([clipOut.x1, clipOut.y0]);
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.rect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
        ctx.clip('evenodd');
      }
      const k = S / r.res;
      ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * ((r.x0 - cx) * S + w / 2), dpr * (-(r.y1 - cy) * S + h / 2));
      ctx.imageSmoothingEnabled = true;
      ctx.globalAlpha = alpha;
      ctx.drawImage(canvas, 0, 0);
      ctx.restore();
    };
    // the rasters are already see-through (each part is drawn as a faint shaded shell, none hides another)
    for (const [layer, alpha] of [['plain', 0.8], ['strong', 1]]) {
      if (!ref[layer]) continue;
      blit(ref, ref[layer], alpha, sharp ? sharp : null);
      if (sharp && sharp[layer]) blit(sharp, sharp[layer], alpha, null);
    }
  }

  /** True when the current zoom is fine with the base raster (or the sharp one already covers the view). */
  _sharpWanted(w, h, dpr, ref) {
    const sharp = this._refSharp;
    if (!sharp || sharp.key !== ref.key) return dpr * this.view.scale / ref.res <= 1.6;
    const [x0, y1] = this.toLocal(0, 0), [x1, y0] = this.toLocal(w, h);
    const covers = x0 >= sharp.vx0 - 1e-6 && x1 <= sharp.vx1 + 1e-6 && y0 >= sharp.vy0 - 1e-6 && y1 <= sharp.vy1 + 1e-6;
    return covers && Math.abs(Math.log((dpr * this.view.scale) / sharp.res)) < 0.4;
  }

  _scheduleRefRaster(delay) {
    if (this._refTimer) return;
    const run = () => {
      this._refTimer = null;
      if (this.hooks.isInteracting && this.hooks.isInteracting()) { this._refTimer = setTimeout(run, 120); return; }
      try {
        const layers = this._refLayers();
        const key = this._refContentKey(layers);
        if (this._ref && this._ref.key === key && !this._ref.low) return;
        this._ref = this._rasterRef(layers, key, null);
        if (this._ref) this._ref.fk = this._frameKey();
        this._refSharp = null;
        this.redraw();
      } catch (e) { reportError(e, 'sketch reference'); }
    };
    this._refTimer = setTimeout(run, delay);
  }

  _scheduleSharpen() {
    clearTimeout(this._sharpTimer);
    this._sharpTimer = setTimeout(() => {
      if (this.drag || (this.hooks.isInteracting && this.hooks.isInteracting())) { this._scheduleSharpen(); return; }
      const ref = this._ref;
      if (!ref) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const { w, h } = this._size();
      if (dpr * this.view.scale / ref.res <= 1.6) { if (this._refSharp) { this._refSharp = null; this.redraw(); } return; }
      if (this._refSharp && this._refSharp.key === ref.key && this._sharpWanted(w, h, dpr, ref)) return;
      try {
        // visible rect (+25 % margin) ∩ content, at screen resolution
        const [vx0, vy1] = this.toLocal(-w * 0.25, -h * 0.25), [vx1, vy0] = this.toLocal(w * 1.25, h * 1.25);
        const rect = { x0: Math.max(vx0, ref.x0), x1: Math.min(vx1, ref.x1), y0: Math.max(vy0, ref.y0), y1: Math.min(vy1, ref.y1) };
        if (rect.x1 <= rect.x0 || rect.y1 <= rect.y0) return;
        const sharp = this._rasterRef(this._refLayers(), ref.key, { rect, res: dpr * this.view.scale });
        if (!sharp) return;
        // the "covers" test in _sharpWanted uses the rasterised rect (visible view + margin)
        Object.assign(sharp, { vx0, vx1, vy0, vy1 }); // unclamped, so views past the content still count as covered
        this._refSharp = sharp;
        this.redraw();
      } catch (e) { reportError(e, 'sketch reference'); }
    }, 250);
  }

  /**
   * Rasterise the reference layers in local plane space. opts null = whole content at a fixed
   * resolution (longest side ≤ 1536 px); opts {rect, res} = that local rect at res px / m.
   * Triangles are capped at ~150k across all parts by striding.
   */
  _rasterRef(layers, key, opts, maxSide = 1536) {
    const getData = this.hooks.getPreviewData || (() => null);
    const inv = invertAffine(composeMatrix(this.frameTransform()));
    const all = [...layers.plain.map((p) => [p, 'plain']), ...layers.strong.map((p) => [p, 'strong'])];
    const items = [];
    let totalTris = 0;
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const [p, layer] of all) {
      const M = multiplyMatrices(inv, composeMatrix(p.transform));
      const data = getData(p.id);
      const mesh = data && data.positions && data.indices ? data : null;
      // local-space bounds from the mesh's object-space bbox corners (cached per data object)
      const bb = mesh ? meshBox(mesh) : outlineBox(p.outline.points);
      if (!bb) continue;
      for (let i = 0; i < 8; i++) {
        const x = i & 1 ? bb[3] : bb[0], y = i & 2 ? bb[4] : bb[1], z = i & 4 ? bb[5] : bb[2];
        const lx = M[0] * x + M[4] * y + M[8] * z + M[12], ly = M[1] * x + M[5] * y + M[9] * z + M[13];
        if (lx < bx0) bx0 = lx; if (lx > bx1) bx1 = lx; if (ly < by0) by0 = ly; if (ly > by1) by1 = ly;
      }
      if (mesh) totalTris += mesh.indices.length / 3;
      items.push({ p, layer, M, mesh });
    }
    if (!items.length || !Number.isFinite(bx0)) return null;
    let x0, x1, y0, y1, res;
    if (opts) ({ x0, x1, y0, y1 } = opts.rect), res = opts.res;
    else {
      const m = Math.max(bx1 - bx0, by1 - by0) * 0.04 + 0.01;
      x0 = bx0 - m; x1 = bx1 + m; y0 = by0 - m; y1 = by1 + m;
      res = maxSide / Math.max(x1 - x0, y1 - y0);
    }
    res = Math.min(res, 4096 / Math.max(x1 - x0, y1 - y0));
    const W = Math.max(1, Math.ceil((x1 - x0) * res)), H = Math.max(1, Math.ceil((y1 - y0) * res));
    const stride = Math.max(1, Math.ceil(totalTris / 150000));
    const out = { key, x0, x1, y0, y1, res, plain: null, strong: null };
    const minArea = 0.01; // px²
    const lineScale = Math.max(1, res / 300); // dashed outline width in raster px, ≈1.5 screen px at typical zoom
    const gpu = this.hooks.renderSilhouettes;
    for (const layer of ['plain', 'strong']) {
      let its = items.filter((i) => i.layer === layer);
      if (!its.length) continue;
      const off = document.createElement('canvas');
      off.width = W; off.height = H;
      const oc = off.getContext('2d');
      if (gpu) {
        // GPU path: an orthographic flat-colour render of the preview meshes (a few ms)
        try {
          const res2 = gpu(composeMatrix(this.frameTransform()), { x0, x1, y0, y1 }, W, H,
            its.map((i) => ({ id: i.p.id, color: i.p.op === 'subtract' ? '#ff5544' : i.p.color || '#888888' })));
          if (res2 && res2.canvas) {
            oc.drawImage(res2.canvas, 0, 0);
            const missing = new Set(res2.missing || []);
            its = its.filter((i) => missing.has(i.p.id) || i.layer === 'strong');
            its = its.map((i) => (missing.has(i.p.id) ? { ...i, mesh: null } : { ...i, fillDone: true }));
          }
        } catch (e) { reportError(e, 'sketch reference (GPU)'); }
      }
      for (const { p, M, mesh, fillDone } of its) {
        oc.fillStyle = p.op === 'subtract' ? '#ff5544' : p.color || '#888';
        oc.globalAlpha = 0.4; // see-through, like the GPU path
        const proj = (x, y, z, o) => {
          o[0] = (M[0] * x + M[4] * y + M[8] * z + M[12] - x0) * res;
          o[1] = (y1 - (M[1] * x + M[5] * y + M[9] * z + M[13])) * res;
          return o;
        };
        const tmp = [0, 0];
        if (fillDone) { /* filled by the GPU render; only the outline below */ } else if (mesh) {
          const P = mesh.positions, I = mesh.indices;
          const V = P.length / 3;
          const sx = new Float32Array(V), sy = new Float32Array(V);
          for (let i = 0; i < V; i++) { proj(P[i * 3], P[i * 3 + 1], P[i * 3 + 2], tmp); sx[i] = tmp[0]; sy[i] = tmp[1]; }
          oc.beginPath();
          for (let t = 0; t + 2 < I.length; t += 3 * stride) {
            const a = I[t], b = I[t + 1], c = I[t + 2];
            // normalise winding so overlapping triangles never cancel under nonzero fill
            const area = (sx[b] - sx[a]) * (sy[c] - sy[a]) - (sx[c] - sx[a]) * (sy[b] - sy[a]);
            if (Math.abs(area) < minArea) continue;
            if (area > 0) { oc.moveTo(sx[a], sy[a]); oc.lineTo(sx[b], sy[b]); oc.lineTo(sx[c], sy[c]); }
            else { oc.moveTo(sx[a], sy[a]); oc.lineTo(sx[c], sy[c]); oc.lineTo(sx[b], sy[b]); }
            oc.closePath();
          }
          oc.fill('nonzero');
        } else if (p.outline.points.length >= 3) {
          oc.beginPath();
          p.outline.points.forEach((q, i) => { proj(q[0], q[1], 0, tmp); if (i) oc.lineTo(tmp[0], tmp[1]); else oc.moveTo(tmp[0], tmp[1]); });
          oc.closePath();
          oc.fill();
        }
        if (layer === 'strong' && p.outline.points.length >= 3) {
          // the part's own outline (on its plane), projected: shows where it sits relative to this plane
          oc.save();
          oc.globalAlpha = 1;
          oc.strokeStyle = '#ff9f1c';
          oc.lineWidth = 1.5 * lineScale;
          oc.setLineDash([5 * lineScale, 3 * lineScale]);
          oc.beginPath();
          p.outline.points.forEach((q, i) => { proj(q[0], q[1], 0, tmp); if (i) oc.lineTo(tmp[0], tmp[1]); else oc.moveTo(tmp[0], tmp[1]); });
          oc.closePath();
          oc.stroke();
          oc.restore();
        }
      }
      out[layer] = off;
    }
    return out;
  }

  // ---- cut lines -------------------------------------------------------------------------------
  //
  // Where the plane shown in the pad (local z = 0) slices the other parts' preview meshes: every
  // triangle that straddles the plane contributes one segment. Recomputed only when the frame or
  // the content changes (same key as the reference raster).

  _sectionParts() {
    const layers = this._refLayers();
    const key = this._refContentKey(layers);
    if (this._sec && this._sec.key === key) return this._sec.parts;
    const getData = this.hooks.getPreviewData || (() => null);
    const inv = invertAffine(composeMatrix(this.frameTransform()));
    const parts = [];
    for (const p of [...layers.plain, ...layers.strong]) {
      const data = getData(p.id);
      if (!data || !data.positions || !data.indices) continue;
      const M = multiplyMatrices(inv, composeMatrix(p.transform));
      const P = data.positions, I = data.indices, V = P.length / 3;
      const L = new Float32Array(V * 3);
      let zMin = Infinity, zMax = -Infinity;
      for (let i = 0; i < V; i++) {
        const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
        L[i * 3] = M[0] * x + M[4] * y + M[8] * z + M[12];
        L[i * 3 + 1] = M[1] * x + M[5] * y + M[9] * z + M[13];
        const lz = L[i * 3 + 2] = M[2] * x + M[6] * y + M[10] * z + M[14];
        if (lz < zMin) zMin = lz; if (lz > zMax) zMax = lz;
      }
      if (zMin > 0 || zMax < 0) continue; // the plane misses this part
      const segs = [];
      const q = [0, 0, 0, 0];
      for (let t = 0; t + 2 < I.length; t += 3) {
        const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
        const za = L[a + 2], zb = L[b + 2], zc = L[c + 2];
        if ((za > 0 && zb > 0 && zc > 0) || (za < 0 && zb < 0 && zc < 0)) continue;
        let n = 0;
        const cut = (i, j, zi, zj) => {
          if ((zi > 0) === (zj > 0) || n > 2) return;
          const k = zi / (zi - zj);
          q[n++] = L[i] + (L[j] - L[i]) * k; q[n++] = L[i + 1] + (L[j + 1] - L[i + 1]) * k;
        };
        cut(a, b, za, zb); cut(b, c, zb, zc); cut(c, a, zc, za);
        if (n === 4) segs.push(q[0], q[1], q[2], q[3]);
      }
      if (segs.length) parts.push({ color: p.op === 'subtract' ? '#ff5544' : p.color || '#888888', segs: Float32Array.from(segs) });
    }
    this._sec = { key, parts };
    return parts;
  }

  _drawSection(ctx) {
    let parts;
    try { parts = this._sectionParts(); } catch (e) { reportError(e, 'sketch cut lines'); return; }
    if (!parts.length) return;
    const S = this.view.scale, { w, h } = this._sz || this._size();
    const ox = w / 2 - this.view.cx * S, oy = h / 2 + this.view.cy * S;
    ctx.save();
    ctx.lineCap = 'round';
    // a dark under-stroke, then the part's colour lightened: readable on any silhouette
    for (const pass of [0, 1]) {
      for (const { color, segs } of parts) {
        ctx.strokeStyle = pass ? lighten(color, 0.6) : 'rgba(0,0,0,0.75)';
        ctx.lineWidth = pass ? 1.6 : 3.4;
        ctx.beginPath();
        for (let i = 0; i < segs.length; i += 4) { ctx.moveTo(ox + segs[i] * S, oy - segs[i + 1] * S); ctx.lineTo(ox + segs[i + 2] * S, oy - segs[i + 3] * S); }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /** Free 3D: which way the world's axes point in this view (X red, Y green = up, Z blue). */
  _drawTriad(ctx, w, h) {
    const f = freeFrame(this.free.yaw, this.free.pitch);
    const cx = w - 34, cy = h - 34, len = 22;
    const axes = [['X', '#e05a5a', 0], ['Y', '#5ac85a', 1], ['Z', '#5a8cf0', 2]]
      .map(([name, color, k]) => ({ name, color, x: f.x[k], y: f.y[k], z: f.n[k] }))
      .sort((a, b) => a.z - b.z); // far first
    ctx.save();
    ctx.fillStyle = 'rgba(23,25,28,0.7)';
    ctx.beginPath(); ctx.arc(cx, cy, 30, 0, Math.PI * 2); ctx.fill();
    ctx.font = '10px system-ui, sans-serif';
    ctx.lineWidth = 2;
    for (const a of axes) {
      ctx.globalAlpha = a.z < -0.05 ? 0.55 : 1;
      ctx.strokeStyle = ctx.fillStyle = a.color;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + a.x * len, cy - a.y * len); ctx.stroke();
      ctx.fillText(a.name, cx + a.x * (len + 6) - 3, cy - a.y * (len + 6) + 3);
    }
    ctx.restore();
  }

  /** Transform box around 2+ selected points (rotated with the points while a rotate drag runs). */
  _drawSelectionBox(ctx, part) {
    const d = this.drag && this.drag.type === 'xform' ? this.drag : null;
    if (d && d.kind === 'rotate' && d.moved) {
      const b = d.box, c = [b.cx, b.cy], co = Math.cos(d.angle), si = Math.sin(d.angle);
      const pts = [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]].map(([x, y]) => this.toScreen([c[0] + co * (x - c[0]) - si * (y - c[1]), c[1] + si * (x - c[0]) + co * (y - c[1])]));
      ctx.strokeStyle = 'rgba(90,160,255,0.9)';
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
      ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);
      const cs = this.toScreen(c);
      ctx.fillStyle = '#5aa0ff';
      ctx.beginPath(); ctx.arc(cs[0], cs[1], 3, 0, Math.PI * 2); ctx.fill();
      return;
    }
    const box = this._selBox(part);
    if (!box) return;
    const S = this._boxScreen(box);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(90,160,255,0.9)';
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(Math.round(S.l) + 0.5, Math.round(S.t) + 0.5, Math.round(S.r - S.l), Math.round(S.b - S.t));
    ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(S.stem[0], S.stem[1]); ctx.lineTo(S.rot[0], S.rot[1]); ctx.stroke();
    ctx.fillStyle = '#17191c';
    ctx.strokeStyle = '#5aa0ff';
    for (const h of S.handles) { ctx.fillRect(h.x - 4, h.y - 4, 8, 8); ctx.strokeRect(h.x - 3.5, h.y - 3.5, 7, 7); }
    ctx.beginPath(); ctx.arc(S.rot[0], S.rot[1], 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    if (d && d.kind === 'scale' && d.moved) {
      // anchor of the running scale
      const a = this.toScreen(d.alt ? [d.box.cx, d.box.cy] : d.opp);
      ctx.fillStyle = '#5aa0ff';
      ctx.beginPath(); ctx.arc(a[0], a[1], 3, 0, Math.PI * 2); ctx.fill();
    }
  }

  _drawOutline(ctx, part) {
    const o = part.outline;
    const pts = o.points;
    // smooth / resolved curve
    let curve = null;
    const teddy = this.hooks.teddy ? this.hooks.teddy() : null;
    if (teddy && typeof teddy.resolveOutline === 'function' && pts.length >= 3) {
      try { curve = teddy.resolveOutline(o, { edgeLen: Math.max(2 / this.view.scale, Math.min(part.inflate.edgeLen, 0.05)), jitter: 0 }); } catch { curve = null; }
    }
    if (!curve || curve.length < 3) curve = catmullRomClosed(o, 10);
    if (curve.length >= 2) {
      ctx.beginPath();
      curve.forEach((p, i) => { const s = this.toScreen(p); if (i) ctx.lineTo(s[0], s[1]); else ctx.moveTo(s[0], s[1]); });
      ctx.closePath();
      ctx.fillStyle = hexA(part.color, 0.18);
      ctx.fill();
      ctx.strokeStyle = '#ffcc44';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    // resampled points (inflate.edgeLen spacing + jitter) as short ticks across the curve
    const ticks = this._ticksFor(part);
    if (ticks && ticks.length >= 3 && ticks.length < 5000) {
      ctx.strokeStyle = 'rgba(120,220,255,0.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      const n = ticks.length;
      for (let i = 0; i < n; i++) {
        const a = this.toScreen(ticks[(i - 1 + n) % n]), b = this.toScreen(ticks[(i + 1) % n]), s = this.toScreen(ticks[i]);
        let tx = b[0] - a[0], ty = b[1] - a[1];
        const L = Math.hypot(tx, ty) || 1;
        tx /= L; ty /= L;
        ctx.moveTo(s[0] - ty * 5, s[1] + tx * 5);
        ctx.lineTo(s[0] + ty * 5, s[1] - tx * 5);
      }
      ctx.stroke();
    }
    // control polygon
    if (pts.length >= 2) {
      ctx.beginPath();
      pts.forEach((p, i) => { const s = this.toScreen(p); if (i) ctx.lineTo(s[0], s[1]); else ctx.moveTo(s[0], s[1]); });
      ctx.closePath();
      ctx.strokeStyle = 'rgba(255,255,255,0.25)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.mode !== 'edit') return;
    const sharp = new Set(o.sharp || []);
    pts.forEach((p, i) => {
      const [x, y] = this.toScreen(p);
      const selected = this.selPts.has(i), hover = i === this.hover;
      ctx.fillStyle = selected ? '#ffffff' : hover ? '#ffe08a' : '#ffcc44';
      ctx.strokeStyle = selected ? '#2f7fff' : '#000';
      ctx.lineWidth = selected ? 2 : 1;
      const r = selected || hover ? 5 : 4;
      ctx.beginPath();
      if (sharp.has(i) || o.smooth === false) ctx.rect(x - r, y - r, r * 2, r * 2);
      else ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });
    // first point marker
    if (pts.length) {
      const [x, y] = this.toScreen(pts[0]);
      ctx.fillStyle = '#9aa';
      ctx.font = '9px system-ui, sans-serif';
      ctx.fillText('0', x + 6, y - 6);
    }
  }
}

const boxes = new WeakMap();
/** object-space AABB [x0,y0,z0,x1,y1,z1] of a preview mesh (cached per data object) */
function meshBox(data) {
  let b = boxes.get(data);
  if (b) return b;
  const P = data.positions;
  if (!P.length) return null;
  b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) {
    for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < b[k]) b[k] = v; if (v > b[k + 3]) b[k + 3] = v; }
  }
  boxes.set(data, b);
  return b;
}
function outlineBox(points) {
  if (!points || points.length < 3) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of points) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
  return [x0, y0, 0, x1, y1, 0];
}

const serials = new WeakMap();
let serialN = 0;
function dataSerial(obj) {
  if (!serials.has(obj)) serials.set(obj, ++serialN);
  return serials.get(obj);
}

/** '#rrggbb' mixed towards white by t (0..1). */
function lighten(hex, t) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  const n = m ? parseInt(m[1], 16) : 0x888888;
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function hexA(hex, a) {
  const h = String(hex || '#888888').replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16) || 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/**
 * Try to build a preset with src/library/outlines.js. Signatures there are not fixed by the
 * contract, so this tries the common (w, h[, r]) / object forms and validates the result.
 */
function tryLibraryPreset(lib, name, w, h) {
  const valid = (o) => o && Array.isArray(o.points) && o.points.length >= 3 && o.points.every((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const center = (o) => {
    const b = bounds(o.points);
    const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
    return { points: o.points.map((p) => [p[0] - cx, p[1] - cy]), smooth: o.smooth !== false, sharp: Array.isArray(o.sharp) ? o.sharp.slice() : [] };
  };
  // signatures from src/library/outlines.js: rect(w,h), roundedRect(w,h,r,seg), ellipse(rx,ry,n), blob(radius,lobes,irregularity,rng,n)
  // (few points on purpose: these become editable control points)
  const rng = new RNG(Math.floor(Math.random() * 1e9));
  const attempts = {
    rect: [() => lib.rect(w, h)],
    roundedRect: [() => lib.roundedRect(w, h, Math.min(w, h) * 0.2, 2)],
    ellipse: [() => lib.ellipse(w / 2, h / 2, 12)],
    blob: [() => lib.blob(Math.max(w, h) / 2, 3, 0.3, rng, 12)],
  }[name] || [];
  for (const a of attempts) {
    try {
      const o = a();
      if (valid(o)) {
        const c = center(o);
        const b = bounds(c.points);
        // reject results that ignored our size (e.g. a radius-vs-diameter mismatch is fine, wild scale is not)
        const ww = b.maxX - b.minX, hh = b.maxY - b.minY;
        if (ww > 0 && hh > 0 && ww < w * 2.5 && hh < h * 2.5) return c;
      }
    } catch { /* try next form */ }
  }
  return null;
}
