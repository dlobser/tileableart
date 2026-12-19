// MeshCrusher editor entry point: wires store, viewport, sketch pad, inspector, panels,
// build worker, touch-up paint, dummy planes, save/load and export.

import { $, el, log, setStatus, guard, reportError, initStatus, debounce, isTyping, clone, downloadBlob, sanitizeName, loadOptional, round } from './util.js';
import { Store, emptyThing, setAoDefaults, nextDummyId, nextTouchupId } from './store.js';
import { BuildClient } from './buildClient.js';
import { Viewport } from './viewport.js';
import { SketchPad, PLANES } from './sketchpad.js';
import { Inspector } from './inspector.js';
import { PartsPanel } from './partsPanel.js';
import { PlanesPanel } from './planesPanel.js';
import { LibraryPanel } from './libraryPanel.js';
import { PaintTool } from './paintTool.js';
import { presetEllipse, mirrorPartData } from './shapes.js';
import { newPartCurve, colorForNewPart } from './newPartDefaults.js';
import { centrePivotData } from './pivot.js';
import { blendKey, partFromNote, uniqueGroupName, groupOf, fuseOf } from './blendInfo.js';
import { RNG } from '../src/core/rng.js';
import * as api from './api.js';
import * as exporter from './exporter.js';
import { sectionOpen } from './controls.js';
import { SpinesPanel, targetsFromSelection, moveSpinePoints, nextSpineId, describeTargets, loadSpineFalloff, saveSpineFalloff, cleanSpineFalloff } from './spinePanel.js';
import { spinesKey, resampleStroke, removeSpinePoints, SPINE_FADE } from '../src/deform/spine.js';

const AUTOSAVE_KEY = 'meshcrusher.autosave.v1';

initStatus();

// AO defaults come from src/surface/ao.js when it exists; load it before the first document is
// normalised so settings.ao gets the right defaults (quiet: the module may not exist yet)
const aoMod = await loadOptional('../src/surface/ao.js', 'src/surface/ao.js (ambient occlusion)', { quiet: true });
if (aoMod && aoMod.DEFAULT_AO) setAoDefaults(aoMod.DEFAULT_AO);

// ---- store (restore autosave) ----------------------------------------------------------------
let initial = null;
try {
  const raw = localStorage.getItem(AUTOSAVE_KEY);
  if (raw) { initial = JSON.parse(raw); }
} catch (e) { log('could not read autosave: ' + e.message, 'warn'); }
let store;
try { store = new Store(initial || emptyThing()); } catch (e) { reportError(e, 'autosave was unreadable, starting empty'); store = new Store(emptyThing()); initial = null; }
if (initial) log(`restored autosaved document "${store.thing.name}" (${store.thing.parts.length} parts)`);

const client = new BuildClient();
const state = {
  mode: 'preview',
  texture: true,
  fullBuilding: false,
  teddy: null,
  outlines: null,
  focusPending: false,
  paint: false,
  paintMod: null,
  touchupCommit: null,   // set while a paint stroke is being committed (fast texture path)
  rerun: false,
  lastGeomKey: null,
  blendKey: null,        // blending-related key, to hint "Build now" when it changes in Preview
  driverRule: null,      // id of the paint rule whose weight is previewed in the viewport
  driverData: null,      // { key, meshes: [{driver: Float32Array}] } from the worker for the current full build
  showGroups: false,
  spineMode: false,                   // "Spine points" mode (K)
  spineFalloff: loadSpineFalloff(),   // soft selection { on, radius, shape } (localStorage, not the document)
};

let lastFull = null; // { key, geomKey, result }
let inflight = null; // { key, geomKey } of the build running in the 'full' lane

// ---- modules ---------------------------------------------------------------------------------
let viewport = null;
try {
  viewport = new Viewport($('#viewport'), store, {
    requestPreview: (seed, parts) => client.run('preview', { type: 'preview', seed, parts }, { cancelPrevious: true }),
    onHint: (msg) => setStatus(msg),
    moveSpinePoints: (moves, opts) => moveSpinePoints(store, moves, opts),
    onFalloffWheel: (k) => setSpineFalloff({ radius: state.spineFalloff.radius * k }),
    onLod: (i) => {
      if (!viewport) return;
      const tris = viewport.lodTriangles(i);
      setStatus(i ? `LOD${i}: ${tris} triangles${viewport.shownMeshes.some((m) => !m.geometry.getAttribute('uv')) ? ' — untextured, shown with its vertex colours' : ''}` : `LOD0 (full detail): ${tris} triangles`);
    },
    onPreviewUpdated: () => {
      parts.render();
      sketch.redraw();
      inspector.refreshDeformInfo();
      if (state.focusPending && viewport) { state.focusPending = false; viewport.focus(null); }
    },
  });
} catch (e) {
  reportError(e, 'viewport (WebGL) failed to start');
}
if (viewport) viewport.setSpineFalloff(state.spineFalloff);

const ops = {
  addPart: guard(() => addPart(), 'add part'),
  duplicate: guard(() => duplicateSelection(), 'duplicate'),
  mirror: guard(() => mirrorSelection(), 'mirror'),
  remove: guard(() => removeSelection(), 'delete'),
  focus: guard(() => viewport && viewport.focus(), 'focus'),
  groupSelected: guard(() => groupSelected(), 'group selected'),
  fuseSelected: guard(() => fuseSelected(), 'fuse selected'),
  separateSelected: guard(() => separateSelected(), 'separate selected'),
  centrePivot: guard(() => centrePivotSelected(), 'centre pivot'),
  pivotMode: () => (viewport ? viewport.pivotMode : 'center'),
  mode: () => state.mode,
  buildGroups: () => (lastFull && lastFull.result.stats && Array.isArray(lastFull.result.stats.groups) ? lastFull.result.stats.groups : null),
  lastBuild: () => (lastFull ? lastFull.result : null),
  resimplify: guard(() => sketch.resimplifySelected(), 're-simplify'),
  addPoints: guard(() => sketch.addPointsSelected(), 'add points'),
  smoothPoints: guard(() => sketch.smoothPointsSelected(), 'smooth points'),
  previewDriver: guard((id) => previewDriver(id), 'preview driver'),
  previewRuleId: () => state.driverRule,
  driverData: () => (state.driverData && lastFull && state.driverData.key === lastFull.key ? mergeDriverData(state.driverData.meshes) : null),
  rulesOpen: (open) => { state.rulesOpen = !!open; if (open) fetchDrivers(); },
  showGroups: (on) => setShowGroups(on),
  groupsShown: () => state.showGroups,
  selectSameGroup: guard(() => selectSame('group'), 'select same group'),
  selectSameColor: guard(() => selectSame('color'), 'select same colour'),
  clearTouchups: guard(() => clearTouchups(), 'clear touch-ups'),
  previewErrors: () => (viewport ? viewport.previewErrors() : []),
  teddy: () => state.teddy,
  previewInfo: (id) => { const d = viewport ? viewport.getPreviewData(id) : null; return d && d.info ? d.info : null; },
  deformOpen: (open) => setDeformOpen(open),
  removeSpine: guard((id) => removeSpine(id), 'delete spine'),
};

/** Inspector "Bend / twist / flare" section open: the pad and the viewport show the deformer axis. */
function setDeformOpen(open) {
  if (viewport) viewport.setDeformOpen(open);
  sketch.setDeformOpen(open); // only called once the sketch pad exists (after the inspector is built)
}

const parts = new PartsPanel($('#parts-panel'), store, ops);
const planes = new PlanesPanel($('#planes-panel'), store, {
  addFloor: guard(() => addDummy('floor'), 'add floor'),
  addWall: guard(() => addDummy('wall'), 'add wall'),
  addPlane: guard(() => addDummy('plane'), 'add plane'),
  remove: guard((id) => store.update('delete plane', (d) => { d.dummies = (d.dummies || []).filter((q) => q.id !== id); }), 'delete plane'),
});
const spinesPanel = new SpinesPanel($('#spines-panel'), store, {
  drawSpine: guard(() => startSpineDraw(), 'draw spine'),
  remove: guard((id) => removeSpine(id), 'delete spine'),
  pointMode: () => state.spineMode,
  setPointMode: guard((on) => setSpineMode(on), 'spine points mode'),
  falloff: () => state.spineFalloff,
  setFalloff: guard((patch) => setSpineFalloff(patch), 'spine falloff'),
  selectAllPoints: guard(() => selectAllSpinePoints(), 'select all spine points'),
});
const sketch = new SketchPad($('#sketch'), store, {
  createSpine: guard((pts) => createSpine(pts), 'new spine'),
  getPreviewData: (id) => (viewport ? viewport.getPreviewData(id) : null),
  teddy: () => state.teddy,
  outlines: () => loadOptional('../src/library/outlines.js', 'src/library/outlines.js'),
  isInteracting: () => !!(viewport && (viewport.gizmoDragging || viewport.stroke)),
  renderSilhouettes: viewport ? (...a) => viewport.renderSilhouettes(...a) : null,
});
if (viewport) viewport.onGestureEnd = () => flushDragDeferred();
const inspector = new Inspector($('#inspector'), store, ops);
setDeformOpen(sectionOpen('deform', false));
inspector.setAoAvailable(!!(aoMod && typeof aoMod.computeAO === 'function'));
const library = new LibraryPanel($('#library-panel'), store, {
  afterGenerate: () => { state.focusPending = true; },
});
const paintTool = new PaintTool($('#viewport'), store, {
  onToggle: (on) => setPaint(on),
  undoStroke: guard(() => undoStroke(), 'undo stroke'),
  clearAll: guard(() => clearTouchups(), 'clear touch-ups'),
  onChange: () => viewport && viewport.refreshBrush(),
});

// optional modules (each may be missing or broken while other modules are being written)
loadOptional('../src/teddy/index.js', 'src/teddy (inflation)').then((m) => {
  state.teddy = m;
  if (viewport && m) { viewport.teddy = m; for (const o of viewport.partObjs.values()) o.outlineKey = null; viewport.sync(); }
  sketch.redraw();
});
loadOptional('../src/library/index.js', 'src/library (generators)').then((m) => { library.setLibrary(m); openLinkedThing(); });
loadOptional('../src/surface/paint.js', 'src/surface/paint.js (painter options)').then((m) => {
  state.paintMod = m;
  if (m && m.DEFAULT_PAINT) {
    inspector.setPaintDefaults(m.DEFAULT_PAINT, m.PAINT_CONTROLS, m.STROKE_DIRECTIONS, {
      drivers: m.PAINT_RULE_DRIVERS || null,
      defaultRule: m.DEFAULT_PAINT_RULE || null,
      examples: m.PAINT_RULE_EXAMPLES || null,
      evalDrivers: typeof m.evalPaintDrivers === 'function',
    });
  }
});

// ---- keys ------------------------------------------------------------------------------------

/** Everything a full build depends on. */
const buildKey = () => {
  const t = store.thing;
  const sk = spinesKey(t); // only spines that change something (a document without them keeps its key)
  return JSON.stringify([t.seed, t.settings, t.parts, t.touchups || [], t.dummies || [], state.texture, ...(sk ? [sk] : [])]);
};
/** Only what changes geometry / UVs (paint, AO, touch-ups and planes excluded). */
const geomKey = () => {
  const t = store.thing;
  const { paint, ao, paintRules, vertexColors, lods, ...geo } = t.settings || {};
  const sk = spinesKey(t);
  return JSON.stringify([t.seed, geo, t.parts.map(({ paintOverride, ...p }) => p), ...(sk ? [sk] : [])]);
};

// autosave: ≥ 1 s idle, never while a gizmo drag / paint stroke is in progress
const isGesturing = () => !!(viewport && (viewport.gizmoDragging || viewport.stroke));
const autosave = debounce(function save() {
  if (isGesturing()) { autosave(); return; }
  try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(store.thing)); } catch { /* quota: ignore */ }
}, 1200);

// ---- store events ----------------------------------------------------------------------------

// While the gizmo is dragged every frame is a store update. Only the viewport + inspector fields
// follow live; lists, build keys, autosave and the full-build scheduling run once on release.
let dragDeferred = false;
function onDocDuringDrag() {
  if (viewport) viewport.sync();
  inspector.onDoc();
  sketch.onDoc();
  if (!dragDeferred && viewport && state.mode === 'full') viewport.setCurrentBuildKey(buildKey(), geomKey()); // once: shows previews
  dragDeferred = true;
}
function flushDragDeferred() {
  if (!dragDeferred) return;
  dragDeferred = false;
  onDoc({ label: 'transform', gestureEnd: true });
}

store.subscribe((kind, info) => {
  if (kind === 'doc') {
    if (viewport && viewport.gizmoDragging && info && (info.label === 'transform' || info.label === 'move spine points')) { onDocDuringDrag(); return; }
    onDoc(info);
  } else if (kind === 'select') {
    if (viewport) viewport.onSelect();
    parts.render();
    planes.render();
    inspector.onSelect();
    sketch.onSelect();
  } else if (kind === 'spine') {
    if (viewport) viewport.onSpine();
    spinesPanel.render();
    inspector.onSpine();
  } else if (kind === 'saved') {
    syncTopbar();
  }
});

function onDoc(info) {
  {
    let fastAdopted = false;
    if (info && info.touchup && state.touchupCommit && state.touchupCommit.fast && lastFull && viewport) {
      // the displayed build already shows the stroke (live dabs); the fast path finishes it
      const key = buildKey(), gk = geomKey();
      lastFull.key = key;
      lastFull.geomKey = gk;
      viewport.adoptBuildKey(key, gk);
      fastAdopted = true;
    }
    if (viewport) {
      const inTex = !!(store.thing.settings.ao && store.thing.settings.ao.intoTexture);
      if (viewport.opts.aoInTexture !== inTex) viewport.setOptions({ aoInTexture: inTex });
      viewport.sync();
      if (!fastAdopted) viewport.setCurrentBuildKey(buildKey(), geomKey());
    }
    parts.render();
    planes.render();
    spinesPanel.render();
    inspector.onDoc();
    sketch.onDoc();
    paintTool.refreshCount();
    syncTopbar();
    autosave();
    checkGeometryChange(info);
    checkBlendEdit(info);
    if (state.driverRule && !(store.thing.settings.paintRules || []).some((r) => r.id === state.driverRule)) previewDriver(null);
    if (state.mode === 'full' && !fastAdopted) {
      // stale build: kill it now if geometry changed (else let it finish so the worker keeps its cache)
      if (client.busy('full') && (!inflight || inflight.geomKey !== geomKey())) client.cancel('full');
      scheduleFull();
    }
    if (info && info.replaced) state.focusPending = true; // frame the new document once its previews arrive
  }
}

const clearBtn = $('#btn-clear-touchups');
function checkGeometryChange(info) {
  const gk = geomKey();
  const n = (store.thing.touchups || []).length;
  if (state.lastGeomKey !== null && gk !== state.lastGeomKey && n && !(info && info.replaced)) {
    setStatus(`Geometry changed: the ${n} touch-up stroke${n > 1 ? 's' : ''} stay where they were painted (world space). Clear them if they no longer fit.`, 'warn');
    if (clearBtn) clearBtn.hidden = false;
  }
  if (!n && clearBtn) clearBtn.hidden = true;
  state.lastGeomKey = gk;
}

// ---- blending hint + build notes -------------------------------------------------------------

const blendHint = $('#blend-hint');
function showBlendHint(on) { if (blendHint) blendHint.hidden = !on; }
function checkBlendEdit(info) {
  const k = blendKey(store.thing);
  const changed = state.blendKey !== null && k !== state.blendKey && !(info && info.replaced);
  state.blendKey = k;
  if (changed && state.mode !== 'full') showBlendHint(true);
}
$('#blend-hint-build')?.addEventListener('click', guard(() => { showBlendHint(false); setMode('full'); }, 'build now'));
$('#blend-hint-x')?.addEventListener('click', () => showBlendHint(false));

const NOTES_OPEN_KEY = 'meshcrusher.buildNotesOpen.v1';
{
  const box = $('#build-notes');
  if (box) {
    let open = false;
    try { open = localStorage.getItem(NOTES_OPEN_KEY) === '1'; } catch { /* ignore */ }
    box.open = open;
    box.addEventListener('toggle', () => { try { localStorage.setItem(NOTES_OPEN_KEY, box.open ? '1' : '0'); } catch { /* ignore */ } });
  }
}

function renderBuildNotes(stats) {
  const box = $('#build-notes'), list = $('#build-notes-list'), cnt = $('#build-notes-count');
  if (!box || !list) return;
  const notes = [];
  const known = new Set(store.thing.parts.map((p) => p.id));
  for (const w of (stats && stats.warnings) || []) {
    if (w && typeof w === 'object') {
      // pipeline shape: { code, level: 'warn'|'info', group, parts: [ids], message }
      // parts may be given as ids or as part names
      const byName = new Map(store.thing.parts.map((p) => [p.name, p.id]));
      const ids = Array.isArray(w.parts) ? [...new Set(w.parts.map((x) => (known.has(x) ? x : byName.get(x))).filter(Boolean))] : [];
      const gIds = !ids.length && w.group ? store.thing.parts.filter((p) => fuseOf(p, store.thing) === w.group).map((p) => p.id) : [];
      const target = ids.length === 1 ? { kind: 'part', id: ids[0] } : ids.length ? { kind: 'group', ids, name: ids.map((id) => `"${store.getPart(id).name}"`).join(' + ') }
        : gIds.length ? { kind: 'group', ids: gIds, name: `group '${w.group}'` } : null;
      notes.push({ text: String(w.message || w.code || ''), level: w.level === 'info' ? 'info' : 'warn', target, group: w.group || null });
    } else notes.push({ text: String(w), level: 'warn' });
  }
  for (const e of (stats && stats.errors) || []) {
    notes.push({ text: `${e.stage || 'build'}${e.partName ? ` "${e.partName}"` : ''}${e.group ? ` ['${e.group}']` : ''}: ${e.message}`, level: 'error' });
  }
  const order = { error: 0, warn: 1, info: 2 };
  notes.sort((a, b) => order[a.level] - order[b.level]);
  list.innerHTML = '';
  // collapsed by default at the bottom of the left column; the open state is a remembered pref
  const nWarn = notes.filter((n) => n.level !== 'info').length;
  if (cnt) cnt.textContent = notes.length ? `(${nWarn ? nWarn + ' warning' + (nWarn > 1 ? 's' : '') : ''}${nWarn && notes.length > nWarn ? ', ' : ''}${notes.length > nWarn ? notes.length - nWarn + ' info' : ''})` : '(none)';
  if (!notes.length) list.append(el('div', { class: 'note info', text: 'No warnings from the last build.' }));
  for (const n of notes) {
    const target = n.target !== undefined ? n.target : partFromNote(n.text, store.thing);
    list.append(el('div', {
      class: 'note ' + n.level + (target ? ' link' : ''),
      text: n.text,
      title: target ? (target.kind === 'part' ? 'click to select this part' : `click to select ${target.name}`) : '',
      onclick: () => {
        if (!target) return;
        if (target.kind === 'part') store.select(target.id); else store.setSelection(target.ids);
      },
    }));
  }
}

function setShowGroups(on) {
  state.showGroups = !!on;
  const cb = $('#opt-groups');
  if (cb) cb.checked = state.showGroups;
  if (viewport) viewport.setOptions({ showGroups: state.showGroups });
  parts.render();
}

// ---- paint-rule driver preview ---------------------------------------------------------------

/** [{driver: Float32Array}] per mesh -> {driver: Float32Array} over all meshes (for histograms). */
function mergeDriverData(meshes) {
  if (!Array.isArray(meshes) || !meshes.length) return null;
  const out = {};
  for (const k of Object.keys(meshes[0] || {})) {
    const total = meshes.reduce((a, m) => a + (m[k] ? m[k].length : 0), 0);
    const arr = new Float32Array(total);
    let o = 0;
    for (const m of meshes) if (m[k]) { arr.set(m[k], o); o += m[k].length; }
    out[k] = arr;
  }
  return out;
}

let driverReq = null;
/** Ask the worker for the driver values of the current full build (cached per build key). */
async function fetchDrivers() {
  const pm = state.paintMod;
  if (!pm || typeof pm.evalPaintDrivers !== 'function' || !lastFull) return null;
  const key = lastFull.key;
  if (state.driverData && state.driverData.key === key) return state.driverData;
  if (driverReq && driverReq.key === key) return driverReq.promise;
  if (client.busy('full')) return null; // a build is running: asked again when it finishes
  const promise = client.run('full', { type: 'drivers', thing: clone(store.thing) }, { cancelPrevious: false })
    .then((res) => {
      if (!lastFull || lastFull.key !== key) return null;
      state.driverData = { key, meshes: res.meshes || [] };
      inspector.refresh();
      return state.driverData;
    })
    .catch((e) => { if (!(e && e.cancelled)) log('driver preview: ' + (e && e.message), 'warn'); return null; })
    .finally(() => { if (driverReq && driverReq.key === key) driverReq = null; });
  driverReq = { key, promise };
  return promise;
}

function ruleWeights(rule, data) {
  // weight per vertex for one rule, as the painter computes it: smoothstep(min, max, driver);
  // min > max inverts, min == max is a hard step at min
  const d = data && data[rule.driver];
  if (!d) return null;
  const a = Number(rule.min), b = Number(rule.max);
  const w = new Float32Array(d.length);
  for (let i = 0; i < d.length; i++) {
    if (a === b) { w[i] = d[i] >= a ? 1 : 0; continue; }
    let t = Math.min(1, Math.max(0, (d[i] - a) / (b - a)));
    w[i] = t * t * (3 - 2 * t);
  }
  return w;
}

async function previewDriver(ruleId) {
  if (!viewport) return;
  if (!ruleId || ruleId === state.driverRule) {
    state.driverRule = null;
    viewport.setDriverPreview(null);
    inspector.refresh();
    return;
  }
  state.driverRule = ruleId;
  inspector.refresh();
  if (state.mode !== 'full') setMode('full');
  if (!lastFull || lastFull.key !== buildKey()) await runFull();
  const data = await fetchDrivers();
  if (state.driverRule !== ruleId) return;
  const rule = (store.thing.settings.paintRules || []).find((r) => r.id === ruleId);
  if (!data || !rule) { setStatus('Driver preview needs a full build and the painter\'s evalPaintDrivers()', 'warn'); state.driverRule = null; inspector.refresh(); return; }
  viewport.setDriverPreview(data.meshes.map((m) => ruleWeights(rule, m)));
  setStatus(`Showing where rule "${rule.name || rule.id}" applies (white = full effect). Click the eye again to go back.`, 'ok');
}
function refreshDriverPreview() {
  if (!state.driverRule || !viewport) return;
  const rule = (store.thing.settings.paintRules || []).find((r) => r.id === state.driverRule);
  const dd = state.driverData && lastFull && state.driverData.key === lastFull.key ? state.driverData : null;
  if (!rule || !dd) { viewport.setDriverPreview(null); return; }
  viewport.setDriverPreview(dd.meshes.map((m) => ruleWeights(rule, m)));
}

// ---- full build ------------------------------------------------------------------------------

const progressEl = $('#progress'), progressLabel = $('#progress-label'), progressFill = $('#progress-fill');
function showProgress(p) {
  if (!progressEl) return;
  if (!p) { progressEl.hidden = true; return; }
  progressEl.hidden = false;
  if (progressLabel) progressLabel.textContent = p.stage + (p.total > 1 ? ` ${p.done}/${p.total}` : '');
  const stages = { parts: [0, 0.3], merge: [0.3, 0.65], unwrap: [0.65, 0.75], ao: [0.75, 0.85], paint: [0.85, 1], done: [1, 1] };
  const [a, b] = stages[p.stage] || [0, 1];
  const f = a + (b - a) * (p.total ? p.done / p.total : 0);
  if (progressFill) progressFill.style.width = Math.round(f * 100) + '%';
}

const toResult = (res) => ({ meshes: res.meshes || [], lods: Array.isArray(res.lods) ? res.lods : null, image: res.image || null, catchers: Array.isArray(res.catchers) ? res.catchers : [], stats: res.stats });

async function runFull({ force = false } = {}) {
  const key = buildKey(), gk = geomKey();
  if (!force && lastFull && lastFull.key === key) {
    if (viewport && !viewport.fullIsCurrent) viewport.setFullResult(lastFull.result, key, lastFull.geomKey);
    return lastFull.result;
  }
  if (!store.thing.parts.length) { setStatus('Nothing to build: the document has no parts'); return null; }
  if (client.busy('full') && inflight) {
    if (inflight.key === key) return null;                         // already building exactly this
    if (inflight.geomKey === gk) { state.rerun = true; return null; } // same geometry: let it finish (warm cache), then rebuild
  }
  if (driverReq) { try { await driverReq.promise; } catch { /* ignore */ } } // never kill the worker (and its cache) for a driver query
  if (client.busy('full') && inflight && inflight.key === buildKey()) return null;
  const thing = clone(store.thing);
  inflight = { key, geomKey: gk };
  state.fullBuilding = true;
  setStatus('Building…');
  showProgress({ stage: 'parts', done: 0, total: 1 });
  const t0 = performance.now();
  try {
    const res = await client.run('full', { type: 'full', thing, texture: state.texture }, { cancelPrevious: true, onProgress: showProgress });
    const result = toResult(res);
    lastFull = { key, geomKey: gk, result };
    if (viewport) viewport.setFullResult(result, key, gk);
    const s = res.stats || {};
    const ms = Math.round(performance.now() - t0);
    const tm = s.timings || {};
    const statsEl = $('#stats');
    if (statsEl) statsEl.textContent = `${s.triangles ?? '?'} tris · ${s.meshes ?? '?'} meshes · parts ${tm.parts ?? '?'} / merge ${tm.merge ?? '?'} / uv ${tm.unwrap ?? '?'}${tm.ao != null ? ' / ao ' + tm.ao : ''} / paint ${tm.paint ?? '?'} ms`;
    for (const e of s.errors || []) log(`build ${e.stage}${e.partName ? ' "' + e.partName + '"' : ''}${e.group ? ' [' + e.group + ']' : ''}: ${e.message}`, 'warn');
    for (const w of s.warnings || []) log('build note: ' + w, 'info');
    renderBuildNotes(s);
    showBlendHint(false);
    inspector.refresh(); // blend explanations (built voxel sizes), LOD triangle counts
    parts.render(); // fine-detail tooltips name the built cell
    if (state.driverRule || state.rulesOpen) fetchDrivers().then(() => refreshDriverPreview());
    const extra = [result.meshes.some((m) => m.ao || m.aoColor) ? 'AO' : '', result.catchers.length ? `${result.catchers.length} shadow catcher(s)` : '',
      result.lods && result.lods.length ? `${result.lods.length} LOD${result.lods.length > 1 ? 's' : ''}` : '',
      result.image && result.image.normalMap ? 'normal map' : ''].filter(Boolean).join(', ');
    log(`full build: ${s.triangles} triangles in ${ms} ms${extra ? ' (' + extra + ')' : ''}${(s.errors || []).length ? `, ${s.errors.length} problem(s)` : ''}`, (s.errors || []).length ? 'warn' : 'ok');
    if (!(s.errors || []).length && !state.paint) setStatus(`Built in ${ms} ms${extra ? ' · ' + extra : ''}`, 'ok');
    if (state.paint) setStatus(`Built in ${ms} ms — paint: left-drag on the model`, 'ok');
    return result;
  } catch (e) {
    if (e && e.cancelled) return null;
    reportError(e, 'full build');
    if (e && e.workerStack) console.error(e.workerStack);
    return null;
  } finally {
    if (!client.busy('full')) {
      state.fullBuilding = false;
      inflight = null;
      showProgress(null);
      if (state.rerun) { state.rerun = false; if (state.mode === 'full') scheduleFull(); }
    }
  }
}
const scheduleFull = debounce(() => runFull(), 400);

/** Build (if needed) and return a current, textured full result, for export. */
async function currentFullResult() {
  const key = buildKey();
  if (lastFull && lastFull.key === key && lastFull.result.image) return lastFull.result;
  if (!store.thing.parts.length) throw new Error('nothing to export: the document has no parts');
  // separate 'export' lane: editing (which cancels the 'full' lane) never kills an export build
  setStatus('Building for export…');
  const t0 = performance.now();
  try {
    const res = await client.run('export', { type: 'full', thing: clone(store.thing), texture: true }, { cancelPrevious: true, onProgress: showProgress });
    const result = toResult(res);
    for (const e of (res.stats && res.stats.errors) || []) log(`build ${e.stage}${e.partName ? ' "' + e.partName + '"' : ''}: ${e.message}`, 'warn');
    if (!result.image) log('export build produced no texture (painter failed?) — exporting with a flat grey texture', 'warn');
    log(`export build: ${res.stats && res.stats.triangles} triangles in ${Math.round(performance.now() - t0)} ms`);
    if (state.texture && buildKey() === key) {
      lastFull = { key, geomKey: geomKey(), result };
      if (viewport) viewport.setFullResult(result, key, lastFull.geomKey);
    }
    return result;
  } finally {
    if (!client.busy('full')) showProgress(null);
  }
}

function setMode(mode) {
  state.mode = mode === 'full' ? 'full' : 'preview';
  $('#mode-preview')?.classList.toggle('on', state.mode === 'preview');
  $('#mode-full')?.classList.toggle('on', state.mode === 'full');
  if (viewport) viewport.setOptions({ mode: state.mode });
  if (state.mode === 'full') runFull();
  else {
    scheduleFull.cancel(); client.cancel('full'); showProgress(null);
    if (state.paint) setPaint(false);
  }
}

// ---- part / plane operations -----------------------------------------------------------------

function addPart() {
  const sel = store.selected;
  let id = null;
  store.update('add part', (d) => {
    id = store.nextId(d);
    d.parts.push({
      id,
      name: 'part ' + (d.parts.length + 1),
      outline: presetEllipse(0.4, 0.3),
      transform: { position: [0, 0.3, 0], rotation: PLANES.front.rotation.slice(), scale: [1, 1, 1] },
      inflate: { ...newPartCurve().inflate },
      color: colorForNewPart('#b08050'),
      group: sel ? sel.group : 'main',
    });
  }, { structural: true });
  store.select(id);
  sketch.setMode('edit'); // the new ellipse is there to be reshaped
}

const swapSide = (name, fallback) => (/\bleft\b/i.test(name) ? name.replace(/\bleft\b/i, 'right')
  : /\bright\b/i.test(name) ? name.replace(/\bright\b/i, 'left') : fallback);

function nothingSelected(what) {
  if (store.selectedIds.length) return false;
  log(`Select something to ${what}`, 'warn');
  return true;
}

function duplicateSelection() {
  if (nothingSelected('duplicate')) return;
  const pids = store.selectedParts.map((p) => p.id), dids = store.selectedDummies.map((d) => d.id);
  const fresh = [];
  store.update(pids.length + dids.length > 1 ? 'duplicate selection' : 'duplicate', (d) => {
    for (const id of pids) {
      const src = d.parts.find((p) => p.id === id);
      if (!src) continue;
      const copy = clone(src);
      copy.id = store.nextId(d);
      copy.name = src.name + ' copy';
      copy.transform.position = [src.transform.position[0] + 0.05, src.transform.position[1], src.transform.position[2]];
      d.parts.splice(d.parts.indexOf(src) + 1, 0, copy);
      fresh.push(copy.id);
    }
    d.dummies = d.dummies || [];
    for (const id of dids) {
      const src = d.dummies.find((q) => q.id === id);
      if (!src) continue;
      const copy = clone(src);
      copy.id = nextDummyId(d);
      copy.name = src.name + ' copy';
      copy.position = [src.position[0] + 0.05, src.position[1], src.position[2]];
      d.dummies.push(copy);
      fresh.push(copy.id);
    }
  }, { structural: true });
  store.setSelection(fresh);
}

function mirrorSelection() {
  if (nothingSelected('mirror')) return;
  const pids = store.selectedParts.map((p) => p.id), dids = store.selectedDummies.map((d) => d.id);
  const fresh = [];
  store.update(pids.length + dids.length > 1 ? 'mirror selection' : 'mirror', (d) => {
    for (const id of pids) {
      const src = d.parts.find((p) => p.id === id);
      if (!src) continue;
      const copy = mirrorPartData(src);
      copy.id = store.nextId(d);
      copy.name = swapSide(src.name, src.name + ' (mirror)');
      d.parts.splice(d.parts.indexOf(src) + 1, 0, copy);
      fresh.push(copy.id);
    }
    d.dummies = d.dummies || [];
    for (const id of dids) {
      const src = d.dummies.find((q) => q.id === id);
      if (!src) continue;
      const copy = clone(src);
      copy.id = nextDummyId(d);
      copy.name = swapSide(src.name, src.name + ' (mirror)');
      copy.position = [-src.position[0], src.position[1], src.position[2]];
      copy.rotation = [src.rotation[0], src.rotation[1] ? -src.rotation[1] : 0, src.rotation[2] ? -src.rotation[2] : 0];
      d.dummies.push(copy);
      fresh.push(copy.id);
    }
  }, { structural: true });
  store.setSelection(fresh);
}

function removeSelection() {
  const ids = new Set(store.selectedIds);
  if (!ids.size) return;
  const sp = store.selectedParts;
  const single = sp.length === 1 && ids.size === 1 ? sp[0] : null;
  const idx = single ? store.partIndex(single.id) : -1;
  const label = ids.size === 1 ? 'delete ' + ((single && single.name) || (store.selectedDummies[0] || {}).name || 'item') : `delete ${ids.size} items`;
  store.update(label, (d) => {
    d.parts = d.parts.filter((p) => !ids.has(p.id));
    d.dummies = (d.dummies || []).filter((q) => !ids.has(q.id));
  }, { structural: true, select: null });
  if (single) {
    const next = store.thing.parts[Math.min(idx, store.thing.parts.length - 1)];
    if (next) store.select(next.id);
  }
}

function groupSelected() {
  const ids = store.selectedParts.map((p) => p.id);
  if (!ids.length) { log('Select parts to group', 'warn'); return; }
  const existing = new Set(store.groups());
  let n = 1;
  while (existing.has('group' + n)) n++;
  const name = 'group' + n;
  store.updateParts(ids, 'group selected', (p) => { p.group = name; }, { structural: true });
  log(`put ${ids.length} part${ids.length > 1 ? 's' : ''} into group "${name}": it still fuses with everything else (tick isolate on the group to give it its own skin)`, 'ok');
}

/** Selected parts -> one group with merge on, so they melt together (Full build). */
function fuseSelected() {
  const sel = store.selectedParts;
  if (sel.length < 2) {
    if (sel.length === 1) {
      const g = fuseOf(sel[0], store.thing);
      const ids = store.thing.parts.filter((p) => fuseOf(p, store.thing) === g).map((p) => p.id);
      store.updateParts(ids, `fuse group ${g}`, (p) => { p.merge = true; });
      setStatus(ids.length > 1 ? `'${g}' is fused (merge on for all ${ids.length} parts)${state.mode !== 'full' ? ' — blending shows in a Full build' : ''}` : `"${sel[0].name}" is alone in '${g}': select the parts it should melt into and Fuse again`, ids.length > 1 ? 'ok' : 'warn');
      return;
    }
    log('Select the parts to fuse', 'warn');
    return;
  }
  // keep the primary part's group when it is shared by nobody else outside the selection, else the most common one
  const counts = new Map();
  for (const p of sel) counts.set(groupOf(p), (counts.get(groupOf(p)) || 0) + 1);
  const name = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const ids = sel.map((p) => p.id);
  store.updateParts(ids, 'fuse selected', (p) => { p.group = name; p.merge = true; }, { structural: true });
  const n = store.thing.parts.filter((p) => groupOf(p) === name).length;
  setStatus(`Fused ${ids.length} parts into '${name}'${n > ids.length ? ` (with ${n - ids.length} other part${n - ids.length > 1 ? 's' : ''} already in it)` : ''}${state.mode !== 'full' ? ' — blending shows in a Full build (B)' : ''}`, 'ok');
}

/** Each selected part -> its own un-fused group (no blending). */
function separateSelected() {
  const sel = store.selectedParts;
  if (!sel.length) { log('Select the parts to separate', 'warn'); return; }
  const names = new Map();
  let probe = clone(store.thing);
  for (const p of sel) {
    const n = uniqueGroupName(probe, (p.name || p.id).replace(/\s+/g, '_'));
    names.set(p.id, n);
    const q = probe.parts.find((x) => x.id === p.id);
    if (q) q.group = n;
  }
  store.updateParts(sel.map((p) => p.id), 'separate selected', (p, d) => {
    p.group = names.get(p.id) || p.group; p.merge = false;
    d.settings.groups = { ...(d.settings.groups || {}), [p.group]: { isolate: true } }; // separate = its own mesh
  }, { structural: true });
  setStatus(`Separated ${sel.length} part${sel.length > 1 ? 's' : ''}: each is its own raw mesh now (no blending)`, 'ok');
}

function selectSame(field) {
  const sel = store.selectedParts;
  if (!sel.length) { log('Select a part first', 'warn'); return; }
  const vals = new Set(sel.map((p) => (field === 'group' ? p.group || 'main' : p.color)));
  const ids = store.thing.parts.filter((p) => vals.has(field === 'group' ? p.group || 'main' : p.color)).map((p) => p.id);
  // keep the current primary as primary
  const prim = store.selectedId;
  store.setSelection(ids.filter((x) => x !== prim).concat(prim && ids.includes(prim) ? [prim] : []));
  setStatus(`${ids.length} part${ids.length > 1 ? 's' : ''} selected (same ${field === 'group' ? 'group' : 'colour'})`);
}

function uniqueDummyName(base) {
  const names = new Set((store.thing.dummies || []).map((d) => d.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(base + n)) n++;
  return base + n;
}

function addDummy(kind) {
  const b = (viewport && viewport.contentBounds()) || { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] };
  const [x0, y0, z0] = b.min, [x1, y1, z1] = b.max;
  const cx = round((x0 + x1) / 2, 4), cz = round((z0 + z1) / 2, 4);
  const w = round(Math.max(0.5, (x1 - x0) * 2), 3), dp = round(Math.max(0.5, (z1 - z0) * 2), 3);
  const h = Math.max(0.3, y1 - Math.min(0, y0));
  let dm;
  if (kind === 'floor') {
    dm = { name: uniqueDummyName('floor'), position: [cx, 0, cz], rotation: [-90, 0, 0], size: [w, dp], occlude: true, catchShadow: true };
  } else if (kind === 'wall') {
    const hh = round(h * 1.5, 3);
    dm = { name: uniqueDummyName('wall'), position: [cx, round(hh / 2, 4), round(z0 - 0.02, 4)], rotation: [0, 0, 0], size: [w, hh], occlude: true, catchShadow: false };
  } else {
    dm = { name: uniqueDummyName('plane'), position: [cx, round((y0 + y1) / 2, 4), round(z0 - 0.3, 4)], rotation: [0, 0, 0], size: [1, 1], occlude: true, catchShadow: false };
  }
  const id = nextDummyId(store.thing);
  store.update('add ' + kind, (d) => { d.dummies = d.dummies || []; d.dummies.push({ id, ...dm }); }, { select: id });
  setStatus(`Added ${dm.name}${dm.catchShadow ? ' (catches a contact shadow)' : ''} — move it with the gizmo; the scale handles change its size`);
}

// ---- spine deformers ---------------------------------------------------------------------------

const SPINE_POINTS = 6; // control points a drawn spine line is resampled to

/** "+ Spine": the sketch pad draws the next line as a spine for the current selection. */
function startSpineDraw() {
  sketch.setMode('draw');
  sketch.target = 'spine';
  if (sketch.targetSel) sketch.targetSel.value = 'spine';
  sketch._syncDepthUi();
  sketch._updateHint();
  sketch.redraw(true);
  const n = store.selectedParts.length;
  setStatus(n
    ? `Spine: drag one line down the middle of the ${n} selected part${n > 1 ? 's' : ''} in the sketch pad (any plane, free 3D too)`
    : 'Spine: select the parts (or a group) it should bend first, then drag one line down their middle in the sketch pad', n ? 'info' : 'warn');
}

/** A drawn line (world points) -> a new spine assigned to the selected parts / whole groups. */
function createSpine(world) {
  const pts = resampleStroke(world, SPINE_POINTS).map((p) => p.map((v) => round(v, 5)));
  if (pts.length < 2) { setStatus('That line is too short for a spine', 'warn'); return null; }
  const targets = targetsFromSelection(store);
  const id = nextSpineId(store.thing);
  const name = 'spine ' + id.replace(/^s/, '');
  store.update('new spine', (d) => {
    d.spines = Array.isArray(d.spines) ? d.spines : [];
    d.spines.push({
      id, name, enabled: true,
      rest: pts.map((p) => p.slice()), points: pts.map((p) => p.slice()),
      twist: pts.map(() => 0), scale: pts.map(() => 1),
      targets, radius: null, fade: SPINE_FADE,
    });
  }, { spine: { spineId: id, points: [] } });
  const nT = targets.groups.length + targets.parts.length;
  if (nT) setStatus(`${name}: bends ${describeTargets(store.thing, targets)} — click its points in the 3D view and move them (W / E / R)`, 'ok');
  else setStatus(`${name} affects nothing until targets are added (select parts, then Inspector → Spine → add selection)`, 'warn');
  return id;
}

function removeSpine(id) {
  const s = store.getSpine(id);
  if (!s) return;
  store.update('delete spine', (d) => { d.spines = (d.spines || []).filter((q) => q.id !== id); });
  setStatus(`Deleted ${s.name} (Ctrl+Z brings it back)`);
}

/** Del with spine points selected: remove them (each spine keeps at least 2). */
function removeSelectedSpinePoints() {
  const by = new Map();
  for (const q of store.spinePointList) { if (!by.has(q.spineId)) by.set(q.spineId, []); by.get(q.spineId).push(q.index); }
  let n = 0, kept = 0;
  store.update('remove spine points', (d) => {
    for (const s of d.spines || []) {
      const ii = by.get(s.id);
      if (!ii) continue;
      if (s.points.length - ii.length < 2) { kept += ii.length; continue; }
      Object.assign(s, removeSpinePoints(s, ii));
      n += ii.length;
    }
  }, { spine: { points: [] } });
  setStatus(kept ? `Removed ${n} spine point${n === 1 ? '' : 's'}; a spine keeps at least 2 points` : `Removed ${n} spine point${n === 1 ? '' : 's'}`, kept ? 'warn' : 'ok');
}

/**
 * "Spine points" mode (K / toolbar "Spine pts"): every spine's points are shown and selectable across
 * spines; the part selection is left alone. Leaving it keeps only the inspected spine's points selected.
 */
function setSpineMode(on) {
  on = !!on && !!viewport;
  if (state.spineMode === on) return;
  state.spineMode = on;
  if (viewport) viewport.setSpineMode(on);
  $('#gz-spine')?.classList.toggle('on', on);
  if (!on) store.selectSpine(store.spineId); // drop the other spines' (now hidden) points
  spinesPanel.render();
  const n = (store.thing.spines || []).length;
  if (on) setStatus(n ? 'Spine points: click a point (Shift / Ctrl toggles), drag a box to select across spines (Shift adds, Ctrl removes), Ctrl+A all, Esc clears · W / E / R move them · right-drag orbits · K leaves' : 'Spine points: there are no spines yet (+ Spine in the Spines list) · K leaves', n ? 'info' : 'warn');
  else setStatus('Spine points mode off');
}

/** Soft-selection settings (UI state, remembered in this browser). */
function setSpineFalloff(patch) {
  const prev = state.spineFalloff;
  state.spineFalloff = cleanSpineFalloff({ ...prev, ...patch });
  saveSpineFalloff(state.spineFalloff);
  if (viewport) viewport.setSpineFalloff(state.spineFalloff);
  spinesPanel.render();
  const f = state.spineFalloff;
  if (patch && 'radius' in patch) setStatus(`Falloff radius ${round(f.radius * 100, 1)} cm`);
  else if (patch && 'on' in patch) setStatus(f.on ? `Soft selection on: points within ${round(f.radius * 100, 1)} cm of the selected ones follow (${f.shape})${state.spineMode ? '' : ' — in the Spine points mode (K)'}` : 'Soft selection off');
}

function selectAllSpinePoints() {
  if (!viewport) return;
  if (!state.spineMode) setSpineMode(true);
  const n = viewport.selectAllSpinePoints();
  if (!n) setStatus('No spine points to select', 'warn');
}

// ---- touch-up paint --------------------------------------------------------------------------

const paintBtn = $('#btn-paint');

function setPaint(on) {
  on = !!on;
  if (on === state.paint) return;
  if (on && !viewport) { log('Paint needs the 3D viewport (WebGL)', 'warn'); return; }
  state.paint = on;
  paintBtn?.classList.toggle('on', on);
  paintTool.setActive(on);
  if (!viewport) return;
  if (on) {
    viewport.setPaintTool({
      settings: paintTool.settings,
      onStroke: guard((segs) => commitStroke(segs), 'paint'),
      onEyedrop: (hex) => { paintTool.setColor(hex); setStatus(`Picked ${hex}`); },
      onUnavailable: (msg) => setStatus(msg, 'warn'),
    });
    viewport.refreshBrush();
    if (!state.texture) { state.texture = true; const t = $('#opt-texture'); if (t) t.checked = true; }
    if (state.mode !== 'full') setMode('full');
    else runFull();
    setStatus(viewport.fullShown && viewport.full && viewport.full.texture
      ? 'Paint: left-drag on the model paints, off the model orbits; Alt+click picks a colour; [ ] radius; P / Esc to leave'
      : 'Paint: building the textured model first…');
  } else {
    viewport.setPaintTool(null);
    setStatus('Paint mode off');
  }
}

function touchupRng() {
  return new RNG(store.thing.seed).fork('touchups');
}

function commitStroke(segs) {
  const S = paintTool.settings;
  const before = buildKey();
  const fast = !!(lastFull && lastFull.key === before && viewport && viewport.fullIsCurrent && lastFull.result.image);
  const added = [];
  state.touchupCommit = { fast };
  try {
    store.update('paint touch-up', (d) => {
      d.touchups = Array.isArray(d.touchups) ? d.touchups : [];
      for (const s of segs) {
        const t = { id: nextTouchupId(d), group: S.restrict ? s.group || null : null, color: S.color, radius: S.radius, opacity: S.opacity, points: s.points };
        d.touchups.push(t);
        added.push(t);
      }
    }, { info: { touchup: true } });
  } finally { state.touchupCommit = null; }
  const n = (store.thing.touchups || []).length;
  if (!fast) { setStatus(`Touch-up added (${n} total) — rebuilding the texture…`); return; }
  // fast path: paint only the new strokes onto the last baked image
  setTimeout(guard(() => {
    const key = buildKey();
    if (!lastFull || lastFull.key !== key) return; // superseded by another edit (that rebuild includes the stroke)
    const pm = state.paintMod;
    const r = lastFull.result;
    let ok = false;
    if (pm && typeof pm.paintTouchups === 'function' && r.image) {
      try {
        const t0 = performance.now();
        const ids = new Set(added.map((t) => t.id));
        const stored = (store.thing.touchups || []).filter((t) => ids.has(t.id)); // normalised copies
        const st = store.thing.settings;
        // same meshes + size + AO/paint options as the bake -> same pixels as a full rebuild
        pm.paintTouchups(r.image, r.meshes, stored, { size: r.image.width, rng: touchupRng(), ao: st.ao, paint: st.paint });
        ok = viewport.updateTextureImage(r.image);
        if (ok) setStatus(`Touch-up painted (${n} total, ${Math.round(performance.now() - t0)} ms)`, 'ok');
      } catch (e) { reportError(e, 'paintTouchups (falling back to a rebuild)'); ok = false; }
    }
    if (!ok) {
      if (!pm || typeof pm.paintTouchups !== 'function') {
        if (!state.warnedNoTouchups) { state.warnedNoTouchups = true; log('src/surface/paint.js has no paintTouchups() yet: touch-ups are saved, the rebuilt texture shows them once the painter applies thing.touchups', 'warn'); }
      }
      setStatus(`Touch-up added (${n} total) — rebuilding the texture…`);
      runFull({ force: true });
    }
  }, 'touch-up'), 0);
}

function undoStroke() {
  const list = store.thing.touchups || [];
  if (!list.length) { setStatus('No touch-ups to undo'); return; }
  store.update('undo touch-up stroke', (d) => { d.touchups = (d.touchups || []).slice(0, -1); });
  setStatus(`Removed the last touch-up (${list.length - 1} left)`);
}

function clearTouchups() {
  const n = (store.thing.touchups || []).length;
  if (!n) { setStatus('No touch-ups to clear'); if (clearBtn) clearBtn.hidden = true; return; }
  store.update('clear touch-ups', (d) => { d.touchups = []; });
  if (clearBtn) clearBtn.hidden = true;
  log(`cleared ${n} touch-up stroke${n > 1 ? 's' : ''} (Ctrl+Z brings them back)`, 'ok');
}

// ---- topbar ----------------------------------------------------------------------------------

const nameInput = $('#thing-name'), seedInput = $('#thing-seed');
function syncTopbar() {
  const t = store.thing;
  if (nameInput && document.activeElement !== nameInput) nameInput.value = t.name;
  if (seedInput && document.activeElement !== seedInput) seedInput.value = t.seed;
  document.title = `${store.dirty ? '• ' : ''}${t.name} — MeshCrusher`;
  const u = $('#btn-undo'), r = $('#btn-redo');
  if (u) u.disabled = !store.undoStack.length;
  if (r) r.disabled = !store.redoStack.length;
}

const on = (sel, ev, fn, label) => { const e = $(sel); if (e) e.addEventListener(ev, guard(fn, label || sel)); else log('missing element ' + sel, 'warn'); };

on('#thing-name', 'change', (e) => store.update('rename', (d) => { d.name = e.target.value.trim() || 'thing'; }));
on('#thing-seed', 'change', (e) => { const v = Math.floor(Number(e.target.value)); if (Number.isFinite(v)) store.update('seed', (d) => { d.seed = v; }); });
on('#btn-seed-dice', 'click', () => store.update('seed', (d) => { d.seed = Math.floor(Math.random() * 1e6); }));
for (const id of ['#thing-name', '#thing-seed']) $(id)?.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

on('#btn-new', 'click', () => {
  if (store.dirty && store.thing.parts.length && !confirm('Discard unsaved changes? (Undo can still bring them back)')) return;
  store.replace(emptyThing(), 'new');
});
on('#btn-undo', 'click', () => store.undo());
on('#btn-redo', 'click', () => store.redo());

async function save() {
  const name = sanitizeName(store.thing.name);
  if (name !== store.thing.name) store.update('rename', (d) => { d.name = name; });
  await api.saveThing(name, store.thing);
  store.markSaved();
  log(`saved things/${name}.json`, 'ok');
}
on('#btn-save', 'click', save);

on('#btn-open', 'click', async () => {
  const dlg = $('#open-dialog'), list = $('#open-list');
  if (!dlg || !list) return;
  list.innerHTML = '';
  list.append(el('div', { class: 'hint', text: 'Loading…' }));
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  let things = [];
  try { things = await api.listThings(); } catch (e) { list.innerHTML = ''; list.append(el('div', { class: 'error', text: e.message })); return; }
  list.innerHTML = '';
  if (!things.length) list.append(el('div', { class: 'hint', text: 'No saved things yet (things/ is empty).' }));
  for (const t of things) {
    list.append(el('div', { class: 'open-item' }, [
      el('span', {
        class: 'nm', text: t.name, title: `${t.size} bytes, ${t.mtime}`,
        onclick: async () => {
          const thing = await api.loadThing(t.name);
          store.replace(thing, 'open ' + t.name, { saved: true });
          dlg.close();
          log(`opened things/${t.name}.json`, 'ok');
        },
      }),
      el('span', { class: 'muted', text: new Date(t.mtime).toLocaleString() }),
      el('button', {
        class: 'danger', text: 'delete',
        onclick: async (ev) => {
          ev.preventDefault();
          if (!confirm(`Delete things/${t.name}.json? This cannot be undone.`)) return;
          await api.deleteThing(t.name);
          ev.target.closest('.open-item')?.remove();
          log(`deleted things/${t.name}.json`);
        },
      }),
    ]));
  }
});

on('#btn-download-json', 'click', () => downloadBlob(JSON.stringify(store.thing, null, 2), sanitizeName(store.thing.name) + '.json', 'application/json'));
on('#btn-upload-json', 'click', () => $('#file-json')?.click());
on('#file-json', 'change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const text = await f.text();
  let thing;
  try { thing = JSON.parse(text); } catch { throw new Error(f.name + ' is not valid JSON'); }
  if (!thing || !Array.isArray(thing.parts)) throw new Error(f.name + ' does not look like a Thing (no parts array)');
  store.replace(thing, 'upload ' + f.name);
  log(`loaded ${f.name}`, 'ok');
});

on('#mode-preview', 'click', () => setMode('preview'));
on('#mode-full', 'click', () => setMode('full'));
on('#btn-build', 'click', () => { if (state.mode !== 'full') setMode('full'); else runFull({ force: true }); });
on('#opt-texture', 'change', (e) => {
  state.texture = e.target.checked;
  if (!state.texture && state.paint) setPaint(false);
  if (viewport) viewport.setCurrentBuildKey(buildKey(), geomKey());
  if (state.mode === 'full') scheduleFull();
});
const viewOpt = (sel, key, prop = 'checked') => on(sel, 'change', (e) => viewport && viewport.setOptions({ [key]: e.target[prop] }));
viewOpt('#opt-shading', 'shading', 'value');
viewOpt('#opt-ao', 'ao');
viewOpt('#opt-wire', 'wireframe');
viewOpt('#opt-planes', 'planes');
viewOpt('#opt-grid', 'grid');
viewOpt('#opt-turntable', 'turntable');
on('#opt-shading', 'change', (e) => {
  if (e.target.value === 'ao' && viewport && viewport.full && !viewport.hasAO) setStatus('No AO in this build (AO disabled, or src/surface/ao.js not available yet) — showing clay', 'warn');
  if (e.target.value === 'vcolors') {
    if (state.mode !== 'full') setMode('full');
    const mode = store.thing.settings.vertexColors || 'ao';
    setStatus(viewport && viewport.full && !viewport.hasVcolors
      ? `This build has no separate export vertex colours (pipeline without settings.vertexColors yet) — showing occlusion / part colours instead`
      : `Showing only the exported vertex colours (${mode === 'paint' ? 'painted colour × occlusion' : mode === 'none' ? 'none' : 'occlusion'}) — what the model looks like without its texture`, 'info');
  }
});
viewOpt('#opt-normal', 'normalMap');
on('#opt-normal', 'change', (e) => {
  if (e.target.checked && viewport && viewport.full && !viewport.hasNormalMap) setStatus('No normal map in this build: raise Paint → normal strength above 0 (needs the painter\'s normal-map support)', 'warn');
});
on('#opt-groups', 'change', (e) => setShowGroups(e.target.checked));
on('#btn-paint', 'click', () => setPaint(!state.paint));
on('#btn-clear-touchups', 'click', () => clearTouchups());

function setGizmo(mode) {
  if (viewport) viewport.setGizmoMode(mode);
  for (const m of ['select', 'translate', 'rotate', 'scale']) $('#gz-' + m)?.classList.toggle('on', m === mode);
  if (mode === 'select' && !state.paint) setStatus('Select: drag a box (Shift adds, Ctrl/Alt removes), click picks, click empty clears · right-drag orbits, middle / Shift+right-drag pans, wheel zooms · W/E/R for the gizmo');
}
on('#gz-select', 'click', () => setGizmo('select'));
on('#gz-translate', 'click', () => setGizmo('translate'));
on('#gz-rotate', 'click', () => setGizmo('rotate'));
on('#gz-scale', 'click', () => setGizmo('scale'));
on('#gz-spine', 'click', () => setSpineMode(!state.spineMode));

// multi-selection rotate / scale pivot (remembered)
const PIVOT_KEY = 'meshcrusher.pivotMode.v1';
function setPivotMode(mode) {
  const m = ['center', 'average', 'own'].includes(mode) ? mode : 'center';
  if (viewport) viewport.setPivotMode(m);
  const s = $('#opt-pivot');
  if (s) s.value = m;
  try { localStorage.setItem(PIVOT_KEY, m); } catch { /* ignore */ }
  if (store.selectedIds.length > 1) inspector.rebuild(); // its transform hint names the pivot
}
on('#opt-pivot', 'change', (e) => setPivotMode(e.target.value));
setPivotMode(localStorage.getItem(PIVOT_KEY) || 'center');

/**
 * Centre pivot: every selected part's pivot moves to the centre of its outline's shape (in its
 * plane) and the outline moves the other way, so nothing moves in the world. One undo step.
 * Each result is verified by inflating the part before / after (see app/pivot.js).
 */
async function centrePivotSelected() {
  const sel = store.selectedParts;
  if (!sel.length) { log('Select the parts whose pivots should be centred', 'warn'); return; }
  const teddy = state.teddy;
  const pipe = await loadOptional('../src/pipeline/index.js', 'src/pipeline (pivot check)', { quiet: true });
  const rngFor = (id) => (pipe && typeof pipe.partRng === 'function' ? () => pipe.partRng(store.thing.seed, id) : null);
  const deadline = performance.now() + 2500;
  const jobs = new Map();
  for (const p of store.selectedParts) {
    const j = centrePivotData(p, {
      resolve: teddy && teddy.resolveOutline,
      inflate: teddy && teddy.inflateOutline,
      deform: teddy && teddy.applyDeform, // bent parts: verify the bent mesh (deform.pivot shifts with the outline)
      rng: rngFor(p.id),
      deadline,
    });
    if (j) jobs.set(p.id, j);
  }
  if (!jobs.size) { setStatus(sel.length > 1 ? `All ${sel.length} pivots are already centred` : 'The pivot is already centred', 'ok'); return; }
  store.updateParts([...jobs.keys()], jobs.size > 1 ? `centre ${jobs.size} pivots` : 'centre pivot', (p) => {
    const j = jobs.get(p.id);
    p.outline = { ...p.outline, points: j.points.map((q) => q.slice()) };
    p.transform = { ...p.transform, position: j.position.slice() };
    if (j.deform) p.deform = j.deform;
  });
  store.endGesture();
  for (const [id, j] of jobs) sketch.outlineShifted(id, j.shift);
  const retess = [...jobs.values()].filter((j) => j.exact === false).length;
  const unchecked = [...jobs.values()].filter((j) => j.exact === null).length;
  const same = sel.length - jobs.size;
  setStatus(`Centred ${jobs.size} pivot${jobs.size > 1 ? 's' : ''}${same ? ` (${same} already centred)` : ''}${retess ? ` — ${retess} part${retess > 1 ? 's' : ''} re-tessellated slightly (same outline, Teddy's triangulation is sensitive to exact coordinates; Ctrl+Z undoes)` : ''}${unchecked ? ` — ${unchecked} not verified` : ''}`, retess ? 'warn' : 'ok');
}

/**
 * A link can name a library thing: …/app/#g=<generator id>&seed=<n> generates it on arrival
 * (what the "copy link" button in the library writes). Ctrl+Z brings the previous document back.
 */
function openLinkedThing() {
  const q = new URLSearchParams(location.hash.replace(/^#/, ''));
  const id = q.get('g');
  if (!id) return;
  const seed = q.get('seed');
  if (!library.openLink(id, seed === null ? null : Number(seed))) log('this link names a library thing that does not exist: ' + id, 'warn');
  // drop the link from the address so a reload keeps your edits instead of generating again
  history.replaceState(null, '', location.pathname + location.search);
}
window.addEventListener('hashchange', guard(() => openLinkedThing(), 'open link'));

/** Build if needed and write the export files to the server ('unity' or 'out'). */
async function exportTo(target) {
  setStatus('Exporting: building…');
  const result = await currentFullResult();
  setStatus('Exporting: writing files…');
  const { name, written } = await exporter.exportToServer(result, store.thing, target);
  const extras = exporter.exportExtras(result, store.thing);
  const where = api.isStatic() ? 'your downloads' : target === 'unity' ? `Assets/MeshCrusher/Exports/${name}/` : `out/${name}/`;
  log(`exported "${name}" to ${where}: ${written.join(', ')}${extras ? ' — ' + extras : ''}`, 'ok');
  setStatus(`Exported to ${where}${extras ? ' — ' + extras : ''}`, 'ok');
  return { name, written, extras };
}

on('#btn-export-unity', 'click', async () => {
  const btn = $('#btn-export-unity');
  if (btn) btn.disabled = true;
  try { await exportTo('unity'); } finally { if (btn) btn.disabled = false; }
});
on('#btn-download-glb', 'click', async () => {
  const r = await currentFullResult();
  await exporter.downloadGLB(r, store.thing);
  const extras = exporter.exportExtras(r, store.thing);
  setStatus(`Downloaded ${sanitizeName(store.thing.name)}.glb${extras ? ' — ' + extras : ''}`, 'ok');
});
on('#btn-download-obj', 'click', async () => { const r = await currentFullResult(); await exporter.downloadOBJ(r, store.thing); });

// splitter between viewport and sketch pad
(() => {
  const sp = $('#splitter'), sk = $('#sketch'), center = $('#center');
  if (!sp || !sk || !center) return;
  let drag = null;
  sp.addEventListener('pointerdown', (e) => { drag = { y: e.clientY, h: sk.getBoundingClientRect().height }; sp.setPointerCapture(e.pointerId); });
  sp.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const total = center.getBoundingClientRect().height;
    const h = Math.max(60, Math.min(total - 120, drag.h - (e.clientY - drag.y)));
    sk.style.height = h + 'px';
  });
  sp.addEventListener('pointerup', () => { drag = null; });
})();

// resizable left / right panels (widths remembered between sessions)
(() => {
  const layout = $('#layout');
  if (!layout) return;
  const KEY = 'meshcrusher.panelWidths.v1';
  const DEF = { left: 250, right: 290 }, MIN = 180, MIN_CENTER = 260;
  let w = { ...DEF };
  try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s && s.left > 0 && s.right > 0) w = { left: s.left, right: s.right }; } catch { /* defaults */ }
  const apply = () => {
    const total = layout.getBoundingClientRect().width || window.innerWidth;
    const room = Math.max(MIN * 2, total - 10 - MIN_CENTER);
    w.left = Math.round(Math.max(MIN, Math.min(w.left, room - MIN)));
    w.right = Math.round(Math.max(MIN, Math.min(w.right, room - w.left)));
    layout.style.setProperty('--left-w', w.left + 'px');
    layout.style.setProperty('--right-w', w.right + 'px');
  };
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(w)); } catch { /* ignore */ } };
  const hook = (sel, side) => {
    const sp = $(sel);
    if (!sp) return;
    let drag = null;
    sp.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, w: w[side] }; sp.setPointerCapture(e.pointerId); sp.classList.add('dragging'); document.body.classList.add('col-resizing'); e.preventDefault(); });
    sp.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      w[side] = drag.w + (side === 'left' ? dx : -dx);
      apply();
    });
    const end = () => { if (!drag) return; drag = null; sp.classList.remove('dragging'); document.body.classList.remove('col-resizing'); save(); };
    sp.addEventListener('pointerup', end);
    sp.addEventListener('pointercancel', end);
    sp.addEventListener('dblclick', () => { w[side] = DEF[side]; apply(); save(); });
  };
  hook('#split-left', 'left');
  hook('#split-right', 'right');
  apply();
  window.addEventListener('resize', apply);
})();

// ---- maximise the panel under the mouse (` key) ----------------------------------------------

const MAX_PANELS = { viewport: "#viewport", sketch: "#sketch", left: "#left", right: "#right" };
let hoverPanel = null;
window.addEventListener("pointermove", (e) => {
  const t = e.target instanceof Element ? e.target : null;
  hoverPanel = null;
  if (t) for (const [k, selr] of Object.entries(MAX_PANELS)) if (t.closest(selr)) { hoverPanel = k; break; }
}, { passive: true });
function toggleMaximise() {
  const b = document.body;
  const cur = Object.keys(MAX_PANELS).find((k) => b.classList.contains("max-" + k));
  for (const k of Object.keys(MAX_PANELS)) b.classList.remove("max-" + k);
  if (!cur && hoverPanel) b.classList.add("max-" + hoverPanel);
  if (cur || hoverPanel) setStatus(cur ? "Panels restored" : "Maximised (press ` again to restore)");
  window.dispatchEvent(new Event("resize"));
}

// ---- help ------------------------------------------------------------------------------------

function toggleHelp() {
  const d = $('#help-dialog');
  if (!d) return;
  if (d.open) d.close(); else d.showModal();
}
on('#btn-help', 'click', toggleHelp);
// click on the dimmed backdrop closes it
$('#help-dialog')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

// ---- keyboard --------------------------------------------------------------------------------

window.addEventListener('keydown', guard((e) => {
  if (e.key === 'F1') { e.preventDefault(); toggleHelp(); return; }
  if (isTyping(e)) return;
  if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); toggleHelp(); return; }
  if ($('#help-dialog')?.open) return; // shortcuts are off while help is up
  if ((e.key === '`' || e.key === '~' || e.code === 'Backquote') && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); toggleMaximise(); return; }
  const k = e.key;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && (k === 'z' || k === 'Z')) { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); return; }
  if (ctrl && (k === 'y' || k === 'Y')) { e.preventDefault(); store.redo(); return; }
  if (ctrl && (k === 's' || k === 'S')) { e.preventDefault(); save().catch((err) => reportError(err, 'save')); return; }
  if (ctrl && (k === 'd' || k === 'D')) { e.preventDefault(); duplicateSelection(); return; }
  if (ctrl && !e.shiftKey && !e.altKey && (k === 'p' || k === 'P')) { e.preventDefault(); parts.parentSelection(); return; } // Ctrl+P: parent to the last-selected part's group
  if (ctrl && (k === 'a' || k === 'A')) {
    if (e.defaultPrevented) return; // the focused sketch pad already selected all its points
    e.preventDefault();
    if (sketch.isHovered() && sketch.selectAllPoints()) return;
    if (state.spineMode) { selectAllSpinePoints(); return; } // Spine points mode: every point, never parts
    store.setSelection(store.thing.parts.map((p) => p.id));
    return;
  }
  if (e.altKey && !ctrl && !e.shiftKey && (e.code === 'KeyH' || k === 'h' || k === 'H')) { e.preventDefault(); parts.showAll(); return; } // Alt+H: show all
  if (ctrl || e.altKey) return;
  const sketchFocused = sketch.hasFocus();
  switch (k) {
    case 'Delete': case 'Backspace': if (!sketchFocused) { e.preventDefault(); if (store.spinePts.size) removeSelectedSpinePoints(); else if (!state.spineMode) removeSelection(); } break;
    case 'w': case 'W': setGizmo('translate'); break;
    case 'e': case 'E': setGizmo('rotate'); break;
    case 'r': case 'R': setGizmo('scale'); break;
    case 'q': case 'Q': setGizmo('select'); break;
    case 'c': case 'C': centrePivotSelected().catch((err) => reportError(err, 'centre pivot')); break;
    case 'f': case 'F': if (viewport) viewport.focus(); break;
    case 'm': case 'M': mirrorSelection(); break;
    case 'p': case 'P': setPaint(!state.paint); break;
    case 'k': case 'K': setSpineMode(!state.spineMode); break;
    case 'h': case 'H': parts.toggleSelectedHidden(); break;
    case '[':
      if (state.paint) paintTool.scaleRadius(1 / 1.25);
      else if (state.spineMode && state.spineFalloff.on) setSpineFalloff({ radius: state.spineFalloff.radius / 1.25 });
      break;
    case ']':
      if (state.paint) paintTool.scaleRadius(1.25);
      else if (state.spineMode && state.spineFalloff.on) setSpineFalloff({ radius: state.spineFalloff.radius * 1.25 });
      break;
    case 'b': case 'B': if (state.mode !== 'full') setMode('full'); else runFull({ force: true }); break;
    case 'Escape':
      if (state.paint) setPaint(false);
      else if (store.spinePts.size) store.setSpinePoints([]);
      else if (state.spineMode) setSpineMode(false); // nothing left to clear: leave the Spine points mode
      else if (store.spineId) store.selectSpine(null);
      else store.select(null);
      break;
    default: break;
  }
}, 'shortcut'));

window.addEventListener('beforeunload', (e) => {
  autosave.flush();
  if (store.dirty && store.thing.parts.length) { e.preventDefault(); e.returnValue = ''; }
});

// ---- start -----------------------------------------------------------------------------------

state.focusPending = store.thing.parts.length > 0;
state.lastGeomKey = geomKey();
state.blendKey = blendKey(store.thing);
if (viewport) { viewport.sync(); viewport.setCurrentBuildKey(buildKey(), geomKey()); }
parts.render();
planes.render();
inspector.rebuild();
sketch.onSelect();
syncTopbar();
setStatus('Ready. Generate something from the library, or draw a part in the sketch pad (Draw mode).');
if (api.isStatic()) {
  const b = $('#btn-export-unity');
  if (b) { b.textContent = 'Download all'; b.title = 'Build, then download the GLB, the texture PNGs and the JSON (your browser may ask once to allow several downloads)'; }
}
api.serverInfo().then((i) => { if (i && !i.unityFound) log('Unity project not found at ' + i.unityRoot + ' — Export to Unity will fail', 'warn'); })
  .catch((e) => log(e.message, 'warn'));

// handy for debugging from the console
window.meshcrusher = { store, viewport, sketch, spinesPanel, createSpine, removeSpine, startSpineDraw, setSpineMode, setSpineFalloff, setGizmo, setPivotMode, centrePivotSelected, inspector, parts, library, client, runFull, paintTool, setPaint, setMode, exportTo, state, lastFull: () => lastFull, buildKey, geomKey, ops, previewDriver, fetchDrivers };
