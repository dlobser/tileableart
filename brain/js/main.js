// App glue: dataset loading, state, progressive render loop, capture, UI.
import { Renderer } from './renderer.js';
import { OrbitCamera, attachOrbit, DEFAULT_CAMERA } from './camera.js';
import {
  ORBIT_AXES, ORBIT_PIVOTS, ORBIT_EASES, angleAt, degPerFrame, orbitCamera, rotatedLights, pivotWorld, ZipWriter, ZIP_LIMIT, readZip,
} from './orbit.js';
import { h, section, slider, select, color, checkbox, buttons } from './ui.js';
import {
  DEFAULT_GLOBAL, regionDefaults, loadStored, storeSoon, clearStored, mergeGlobal, mergeCamera,
  mergeRegion, downloadJSON, pickJSONFile, REGION_KEYS, LM_RESOLUTIONS,
} from './presets.js';
import { MAX_LIGHTS } from './lighting.js';
import { encodePNG } from './png.js';
import { SurfaceManager } from './surfaces.js';
import { pickSaveTarget, saveBlob, saveLinks, CANCELLED } from './save.js';
import { initUserScan } from './userscan.js';
import { initHelp } from './help.js';

const USER_DATASET = 'Your scan';   // the in-memory dataset loaded by the visitor (generic name only)
const escHTML = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dsSlug = () => String(app.dsName || 'none').replace(/[^\w.-]+/g, '_');

const canvas = document.getElementById('view');
const panel = document.getElementById('panel');
const statusEl = document.getElementById('status');
const msgEl = document.getElementById('msg');

const stored = loadStored();
// Default look for a first visit (nothing stored) and for "Reset all" on the built-in dataset it was made for
const DEFAULT_PRESET_FILE = 'presets/impressionist.json';
// phone-sized touch device: lighter GPU load (see deviceGlobal and resizeIfNeeded)
const IS_PHONE = window.matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) <= 600;
const app = {
  renderer: null,
  cam: new OrbitCamera(mergeCamera(stored.camera)),
  global: mergeGlobal(stored.global),
  datasets: [],
  dsName: null,
  vol: null,              // { dims, dirDims, regions:[{id,name,color,voxels,start,count,stats}], ... }
  rs: {},                 // region name -> settings
  selected: new Set(),    // region names
  targets: null,
  pass: 0,
  dirty: true,
  fps: 0,
  lastFrameT: 0,
  drawn: 0,
  capture: null,
  savePicker: true,       // use showSaveFilePicker when available (tests set false: no native dialogs)
  storedDatasets: stored.datasets || {},
  isPhone: IS_PHONE,
  pendingDefault: null,   // first visit: the default preset, applied when its dataset is selected
};
window.app = app; // handy for debugging from the console

// A preset's global settings adapted to this device. Progressive looks (many preview passes) draw fewer
// particles per pass on a phone: brightness is density-normalised, so this adds only noise, which the
// passes average away. Looks drawn in a few passes are left alone (fewer particles would change them).
function deviceGlobal(g) {
  const out = { ...g };
  if (IS_PHONE && (out.previewPasses || 0) >= 8 && out.countMul > 0) out.countMul *= 0.4;
  return out;
}
async function fetchDefaultPreset() {
  try {
    const r = await fetch(DEFAULT_PRESET_FILE);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const p = await r.json();
    return p && p.global ? p : null;
  } catch (e) { console.warn('Default preset not loaded:', e.message); return null; }
}
// the default look's settings: GPU cooldown off (a short one on phones, which run hot)
function defaultLook(p) {
  return { ...p, global: deviceGlobal({ ...p.global, cooldown: IS_PHONE ? 5 : 0 }) };
}

function showMsg(html) { msgEl.innerHTML = html ? `<div>${html}</div>` : ''; msgEl.style.display = html ? 'flex' : 'none'; }
const fmtN = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);

function persist() {
  if (app.dsName) app.storedDatasets[app.dsName] = { regions: app.rs };
  storeSoon({ global: app.global, camera: app.cam.get(), lastDataset: app.dsName, datasets: app.storedDatasets });
}
function markDirty() {
  app.dirty = true; persist();
  if (app.surf && app.vol) app.surf.update(app.vol.regions, app.rs);
}

// ---------------------------------------------------------------- data
async function fetchBin(url, expect) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const b = new Uint8Array(await r.arrayBuffer());
  if (expect && b.length !== expect) throw new Error(`${url}: expected ${expect} bytes, got ${b.length}`);
  return b;
}

async function loadIndex() {
  try {
    const r = await fetch('data/index.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return (j.datasets || []).filter((d) => d && d.name && d.path);
  } catch (e) {
    return [];
  }
}

// raw dataset files: fetched for index.json entries, already in memory for a loaded scan
async function fetchDataset(entry) {
  if (entry.mem) return entry.mem;
  const base = entry.path.replace(/\/$/, '') + '/';
  const meta = await (await fetch(base + 'volume.json', { cache: 'no-store' })).json();
  const [X, Y, Z] = meta.dims;
  const n = X * Y * Z;
  const dd = meta.dirs.dims;
  const nd = dd[0] * dd[1] * dd[2] * 3;
  const [intensity, labels, normal, tangent] = await Promise.all([
    fetchBin(base + meta.intensity, n), fetchBin(base + meta.labels, n),
    fetchBin(base + meta.dirs.normal, nd), fetchBin(base + meta.dirs.tangent, nd),
  ]);
  return { meta, intensity, labels, normal, tangent };
}

async function loadVolume(entry) { return buildVolume(await fetchDataset(entry)); }

// shared by fetched and in-memory datasets: {meta, intensity, labels, normal, tangent} -> volume for the renderer
function buildVolume({ meta, intensity, labels, normal, tangent }) {
  const [X, Y, Z] = meta.dims;
  const n = X * Y * Z;
  const dd = meta.dirs.dims;
  const nd = dd[0] * dd[1] * dd[2] * 3;
  if (intensity.length !== n || labels.length !== n) throw new Error(`volume files do not match dims ${meta.dims.join('×')}`);
  if (normal.length !== nd || tangent.length !== nd) throw new Error(`direction files do not match dirs.dims ${dd.join('×')}`);

  // histogram of intensity per label, voxel counts
  const hist = new Uint32Array(256 * 256);
  const cnt = new Uint32Array(256);
  for (let q = 0; q < n; q++) { const l = labels[q]; if (l) { cnt[l]++; hist[l * 256 + intensity[q]]++; } }

  const regions = [...meta.regions].sort((a, b) => a.id - b.id).map((r) => ({ ...r }));
  const known = new Uint8Array(256);
  let start = 0;
  const startOf = new Uint32Array(256);
  for (const r of regions) {
    r.start = start; r.count = cnt[r.id] || 0; r.voxels = r.count; start += r.count;
    startOf[r.id] = r.start; known[r.id] = 1;
    const pct = (p) => {
      const target = r.count * p; let acc = 0;
      for (let v = 0; v < 256; v++) { acc += hist[r.id * 256 + v]; if (acc >= target) return v; }
      return 255;
    };
    r.stats = r.count ? { p02: pct(0.02), p50: pct(0.5), p98: pct(0.98) } : { p02: 0, p50: 0, p98: 255 };
  }
  const voxCount = start;
  const rows = Math.max(1, Math.ceil(voxCount / 4096));
  const voxels = new Uint8Array(4096 * rows * 4);
  const fill = startOf.slice();
  let q = 0;
  for (let k = 0; k < Z; k++) for (let j = 0; j < Y; j++) for (let i = 0; i < X; i++, q++) {
    const l = labels[q];
    if (!l || !known[l]) continue;
    const o = fill[l]++ * 4;
    voxels[o] = i; voxels[o + 1] = j; voxels[o + 2] = k; voxels[o + 3] = l;
  }
  return { name: meta.name, dims: meta.dims, dirDims: dd, spacing: meta.spacing_mm || 1, intensity, labels, normal, tangent, voxels, voxCount, regions };
}

async function selectDataset(name) {
  const entry = app.datasets.find((d) => d.name === name);
  if (!entry) return;
  if (app.capture || app.seq) { ui.ds && ui.ds.refresh(); return; }   // never swap the volume under a running job
  stopPreview(); endScrub(false);
  showMsg(`Loading <b>${escHTML(name)}</b>…`);
  try {
    const vol = await loadVolume(entry);
    app.renderer.setVolume(vol);
    app.renderer.clearMeshes();
    app.surf.setVolume(vol, vol.labels);
    app.vol = vol;
    app.dsName = name;
    const [X, Y, Z] = vol.dims;
    app.cam.radius = 0.5 * Math.hypot(X, Y, Z);
    const sr = (app.storedDatasets[name] || {}).regions || {};
    app.rs = {};
    for (const r of vol.regions) app.rs[r.name] = mergeRegion(regionDefaults(r, vol.regions), sr[r.name]);
    // first visit: the default look, only on the dataset it was made for (other datasets keep the built-in defaults)
    const pd = app.pendingDefault;
    if (pd && pd.dataset === name) {
      app.pendingDefault = null;
      const p = defaultLook(pd);
      app.global = mergeGlobal(p.global);
      app.cam.set(mergeCamera(p.camera));
      for (const r of vol.regions) app.rs[r.name] = mergeRegion(app.rs[r.name], (p.regions || {})[r.name]);
    }
    app.selected = new Set(vol.regions.filter((r) => r.count).slice(0, 1).map((r) => r.name));
    for (const r of vol.regions) if (r.name.toLowerCase() === 'cortex' && r.count) app.selected = new Set([r.name]);
    showMsg('');
    buildRegionList();
    refreshAll();
    markDirty();
    userScan && userScan.refreshSave();
  } catch (e) {
    console.warn(e);
    showMsg(`Could not load dataset <b>${escHTML(name)}</b>: ${escHTML(e.message)}`);
    app.loadError = e;
    return false;
  }
  return true;
}

// add (or replace) the visitor's in-memory dataset and show it
async function addMemoryDataset(mem) {
  if (app.capture || app.seq) throw new Error('Wait for the running render to finish first.');
  const entry = { name: USER_DATASET, path: null, mem };
  const i = app.datasets.findIndex((d) => d.name === USER_DATASET);
  if (i >= 0) app.datasets[i] = entry; else app.datasets.push(entry);
  refreshDatasetOptions();
  if (!app.frameStarted) { app.frameStarted = true; requestAnimationFrame(frame); }
  if (!(await selectDataset(USER_DATASET))) throw app.loadError;
}
app.addMemoryDataset = addMemoryDataset;

function refreshDatasetOptions() {
  if (!ui.ds) return;
  const s = ui.ds.sel;
  s.innerHTML = '';
  for (const d of app.datasets) s.append(h('option', { value: d.name }, d.name));
  ui.ds.refresh();
}

// ---------------------------------------------------------------- scene / loop
function sceneFor(aspect) {
  app.cam.fovDeg = app.global.fovDeg;
  return {
    view: app.cam.view(), proj: app.cam.proj(aspect), fovDeg: app.global.fovDeg, radius: app.cam.radius,
    global: app.global,
    regions: app.vol.regions.map((r) => ({ rid: r.id, start: r.start, count: r.count, s: app.rs[r.name] })),
  };
}

function resizeIfNeeded() {
  const dpr = Math.min(window.devicePixelRatio || 1, IS_PHONE ? 1.5 : 2);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), hh = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== hh || !app.targets) {
    canvas.width = w; canvas.height = hh;
    app.renderer.deleteTargets(app.targets);
    app.targets = app.renderer.createTargets(w, hh);
    app.dirty = true;
    if (app.global.capLockAspect) lockCaptureAspect();
  }
}

// GPU cooldown (global.cooldown, ms): after each pass wait until the GPU has really finished it
// (fence sync), then leave it idle for the cooldown before submitting more work.
const cool = { sync: null, until: 0 };
function gpuResting(now) {
  const gl = app.renderer.gl, ms = app.global.cooldown || 0;
  if (!ms) { if (cool.sync) { gl.deleteSync(cool.sync); cool.sync = null; } cool.until = 0; return false; }
  if (cool.sync) {
    if (gl.clientWaitSync(cool.sync, 0, 0) === gl.TIMEOUT_EXPIRED) return true;
    gl.deleteSync(cool.sync); cool.sync = null; cool.until = now + ms;
  }
  return now < cool.until;
}
function gpuWorked() {
  if (!(app.global.cooldown > 0)) return;
  const gl = app.renderer.gl;
  if (cool.sync) gl.deleteSync(cool.sync);
  cool.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
}

function frame(now) {
  requestAnimationFrame(frame);
  if (!app.vol) return;
  updatePivotMarker();
  if (app.seq) { if (app.seq.cancel || app.seq.busy || !gpuResting(now)) { seqStep(now); gpuWorked(); } return; }
  if (app.capture) { if (app.capture.cancel || !gpuResting(now)) { captureStep(now); gpuWorked(); } return; }
  resizeIfNeeded();
  if (app.preview) previewStep(now);
  // while the camera is being dragged/zoomed (or an orbit preview plays), draw fewer particles
  // (brightness is density-normalised, so this only adds noise); full quality restarts when idle
  const interacting = app.dragging || now < app.interactUntil || !!app.preview;
  if (interacting) app.wasInteracting = true;
  else if (app.wasInteracting) { app.wasInteracting = false; app.dirty = true; }
  if (app.dirty) { app.pass = 0; app.dirty = false; }
  const N = app.global.previewPasses;
  if (app.pass < N && (interacting || !gpuResting(now))) {
    const T = app.targets;
    const sc = sceneFor(T.w / T.h);
    sc.global = viewGlobal();
    if (interacting) sc.global = { ...sc.global, countMul: sc.global.countMul * sc.global.dragQuality };
    updateLighting(sc.global);
    app.drawn = app.renderer.renderPass(T, app.pass, sc);
    app.renderer.display(T, null, { exposure: app.global.exposure, background: app.global.background, transparent: false });
    const ga = gizmoAlpha(now);
    if (app.global.lightOn) app.renderer.lighting.drawGizmos(sc.view, sc.proj, sc.global, T.w, T.h, ga);
    app.shownGizmoAlpha = app.global.lightOn ? ga : 0;
    app.pass++;
    if (!interacting) gpuWorked();
    if (app.lastFrameT) {
      const dt = now - app.lastFrameT;
      if (dt > 0 && dt < 1000) app.fps = app.fps ? app.fps * 0.85 + (1000 / dt) * 0.15 : 1000 / dt;
    }
    app.lastFrameT = now;
  } else {
    app.lastFrameT = 0;
    // no pass this frame: if the light markers' opacity changed (idle fade / input), re-composite the
    // accumulated image (read only, the accumulation is untouched) and draw the markers over it
    const ga = app.global.lightOn ? gizmoAlpha(now) : 0;
    if (ga !== app.shownGizmoAlpha && app.pass > 0 && app.targets) {
      const T = app.targets, sc = sceneFor(T.w / T.h), g = viewGlobal();
      app.renderer.display(T, null, { exposure: app.global.exposure, background: app.global.background, transparent: false });
      if (ga > 0) app.renderer.lighting.drawGizmos(sc.view, sc.proj, g, T.w, T.h, ga);
      app.shownGizmoAlpha = ga;
    }
  }
  const busy = app.surf.busyNames();
  refreshMeshInfo();
  const tris = app.renderer.lastSurfTris || 0;
  statusEl.textContent = `pass ${app.pass}/${N} · ${fmtN(app.drawn)} particles/pass · ${app.pass < N ? app.fps.toFixed(0) : '–'} fps` +
    (tris ? ` · ${fmtN(tris)} surface tris` : '') +
    (busy.length ? ` · meshing ${busy.join(', ')}…` : '') +
    (app.renderer.floatBlend ? '' : ' · 16F accum');
}

// ---------------------------------------------------------------- lighting
// rebuild the extinction volume / light map if anything they depend on changed (at most once per frame)
function updateLighting(g = app.global, rs = app.rs) {
  if (!g.lightOn || !app.vol) return;
  const ms = app.renderer.lighting.update(g, app.vol.regions, rs);
  if (ms && lightUI.info) {
    const st = app.renderer.lighting.stats;
    lightUI.info.textContent = `Light map ${st.dims.join('×')} · rebuilt in ${ms.toFixed(1)} ms (CPU submit)`;
  }
}

// Light markers fade out when the page is idle: fully visible for GIZMO_IDLE ms after the last pointer
// movement / press / touch / wheel anywhere on the page, then fade to nothing over GIZMO_FADE ms. Any input
// shows them again at once; they stay visible while a light is dragged.
const GIZMO_IDLE = 2000, GIZMO_FADE = 1000;
app.lastInput = performance.now();
app.shownGizmoAlpha = 1;
function gizmoAlpha(now = performance.now()) {
  if (app.lightDragging && app.lightDragging()) return 1;
  const t = now - app.lastInput - GIZMO_IDLE;
  return t <= 0 ? 1 : t >= GIZMO_FADE ? 0 : 1 - t / GIZMO_FADE;
}
app.gizmoAlpha = gizmoAlpha;
const noteInput = () => { app.lastInput = performance.now(); };
for (const t of ['pointermove', 'pointerdown', 'pointerup', 'wheel', 'touchstart', 'touchmove'])
  window.addEventListener(t, noteInput, { capture: true, passive: true });

// screen position (CSS px) of a world point, or null if behind the camera
function toScreen(pw) {
  const v = app.cam.view(), p = app.cam.proj(canvas.clientWidth / canvas.clientHeight);
  const m = (M, x) => [0, 1, 2, 3].map((r) => M[r] * x[0] + M[4 + r] * x[1] + M[8 + r] * x[2] + M[12 + r] * x[3]);
  const c = m(p, m(v, [...pw, 1]));
  if (c[3] <= 0) return null;
  return [(c[0] / c[3] * 0.5 + 0.5) * canvas.clientWidth, (0.5 - c[1] / c[3] * 0.5) * canvas.clientHeight];
}

// drag light markers in the view plane; a drag that starts on a marker does not orbit the camera
function attachLightDrag() {
  let drag = null;
  canvas.parentElement.addEventListener('pointerdown', (e) => {
    if (e.target !== canvas || !app.global.lightOn || !app.vol || e.button !== 0) return;
    const r = canvas.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top, sp = app.vol.spacing;
    let best = -1, bd = 12;
    app.global.lights.forEach((l, i) => {
      if (!l.on) return;
      const s = toScreen([l.x / sp, l.y / sp, l.z / sp]);
      if (s) { const d = Math.hypot(s[0] - mx, s[1] - my); if (d < bd) { bd = d; best = i; } }
    });
    if (best < 0) return;
    e.stopPropagation(); e.preventDefault();
    const v = app.cam.view(), l = app.global.lights[best];
    // view-space depth of the light; moves happen in the plane at that depth
    const depth = -(v[2] * l.x / sp + v[6] * l.y / sp + v[10] * l.z / sp + v[14]);
    drag = { i: best, depth, lx: e.clientX, ly: e.clientY, id: e.pointerId };
    canvas.setPointerCapture(e.pointerId);
  }, true);
  const move = (e) => {
    if (!drag) return;
    const v = app.cam.view(), l = app.global.lights[drag.i], sp = app.vol.spacing;
    const upp = 2 * drag.depth * Math.tan(app.global.fovDeg * Math.PI / 360) / canvas.clientHeight * sp;   // mm per CSS px
    const dx = (e.clientX - drag.lx) * upp, dy = -(e.clientY - drag.ly) * upp;
    drag.lx = e.clientX; drag.ly = e.clientY;
    const right = [v[0], v[4], v[8]], up = [v[1], v[5], v[9]];
    const lim = 400;
    l.x = Math.max(-lim, Math.min(lim, l.x + dx * right[0] + dy * up[0]));
    l.y = Math.max(-lim, Math.min(lim, l.y + dx * right[1] + dy * up[1]));
    l.z = Math.max(-lim, Math.min(lim, l.z + dx * right[2] + dy * up[2]));
    for (const c of lightUI.ctl) c.refresh();
    markDirty();
  };
  const end = () => { if (drag) { try { canvas.releasePointerCapture(drag.id); } catch (_) { /* not captured */ } drag = null; } };
  // capture phase on window so the camera's own handlers never see a marker drag
  window.addEventListener('pointermove', (e) => { if (drag) { e.stopPropagation(); move(e); } }, true);
  window.addEventListener('pointerup', (e) => { if (drag) { e.stopPropagation(); end(); } }, true);
  window.addEventListener('pointercancel', end, true);
  app.lightDragging = () => !!drag;
}

// ---------------------------------------------------------------- capture
function lockCaptureAspect() {
  const a = canvas.width / canvas.height;
  app.global.capH = Math.max(16, Math.min(app.renderer.maxCapture, Math.round(app.global.capW / a)));
  ui.capH && ui.capH.refresh();
}

const captureName = (w, hh) => `mri-particles-${dsSlug()}-${w}x${hh}-s${app.global.seed}.png`;

async function startCapture() {
  if (app.capture || app.seq || app.capPicking || !app.vol) return;
  stopPreview();
  const g = app.global, R = app.renderer;
  const w = Math.min(g.capW, R.maxCapture), hh = Math.min(g.capH, R.maxCapture);
  // ask where to save now, while the click's user activation is still valid
  app.capPicking = true; capUI.go.disabled = true;
  let handle;
  try { handle = await pickSaveTarget(captureName(w, hh), 'PNG image', 'image/png', '.png', app.savePicker); } finally { app.capPicking = false; capUI.go.disabled = false; }
  if (handle === CANCELLED) { capUI.label.textContent = 'Capture cancelled'; return; }
  saveLinks(capUI.links, null);
  let T, out;
  try { T = R.createTargets(w, hh); out = R.createOutputTarget(w, hh); } catch (e) { alert('Capture failed: ' + e.message); return; }
  const scene = { ...sceneFor(w / hh), isCapture: true };
  scene.global = viewGlobal();   // lights rotated with a scrubbed orbit view when they follow the camera
  updateLighting(scene.global);
  app.capture = { T, out, k: 0, N: g.capPasses, ppf: 1, last: 0, cancel: false, scene, transparent: g.capTransparent, handle, name: captureName(w, hh) };
  capUI.progress.style.display = 'block';
  capUI.go.disabled = true; capUI.cancel.disabled = false;
}

function captureStep(now) {
  const C = app.capture, R = app.renderer;
  if (C.cancel) { finishCapture(false); return; }
  if (C.last) { const dt = now - C.last; if (dt < 30) C.ppf = Math.min(8, C.ppf + 1); else if (dt > 70) C.ppf = Math.max(1, C.ppf - 1); }
  C.last = now;
  for (let i = 0; i < (app.global.cooldown > 0 ? 1 : C.ppf) && C.k < C.N; i++) R.renderPass(C.T, C.k++, C.scene);
  capUI.bar.style.width = (100 * C.k / C.N).toFixed(1) + '%';
  capUI.label.textContent = `Capturing ${C.T.w}×${C.T.h}: pass ${C.k}/${C.N}`;
  statusEl.textContent = capUI.label.textContent;
  if (C.k >= C.N) finishCapture(true);
}

async function finishCapture(ok) {
  const C = app.capture, R = app.renderer;
  app.capture = null;
  try {
    if (ok) {
      R.display(C.T, C.out, { exposure: app.global.exposure, background: app.global.background, transparent: C.transparent });
      const px = R.readPixels(C.out);
      capUI.label.textContent = 'Encoding PNG…';
      const blob = await encodePNG(px, C.out.w, C.out.h, true);
      const name = C.name;
      capUI.label.textContent = 'Saving…';
      const res = await saveBlob(blob, name, 'png', C.handle);
      window.__lastCapture = { blob, name, w: C.out.w, h: C.out.h, size: blob.size, how: res.how };
      const mb = (blob.size / 1048576).toFixed(1);
      capUI.label.textContent = res.how === 'file' ? `Saved ${res.name} (${mb} MB)` : `Download started: ${name} (${mb} MB)`;
      saveLinks(capUI.links, res, true);
    } else {
      capUI.label.textContent = 'Capture cancelled';
    }
  } catch (e) {
    capUI.label.textContent = 'Capture failed: ' + e.message;
  } finally {
    R.deleteTargets(C.T); R.deleteTargets(C.out);
    capUI.go.disabled = false; capUI.cancel.disabled = true;
    capUI.bar.style.width = '0%';
    app.dirty = true;
  }
}

// ---------------------------------------------------------------- orbit sequences
// Start framing = the camera when the render / preview starts (or when the current scrub began).
// Every frame is rendered from that start state; angle 0 is exactly the start camera, and the camera
// is restored to it when the job ends or is cancelled.
const orbUI = {};
const seqPrefix = () => `${dsSlug()}_orbit`;
const seqName = (i, n) => `${seqPrefix()}_${String(i + 1).padStart(Math.max(4, String(n).length), '0')}.png`;
const fmtT = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
};
const camBase = (g) => ({ radius: app.cam.radius, fovDeg: g.fovDeg });

// camera (OrbitCamera, possibly with a pose) and global (lights rotated if they follow) for an orbit angle
function orbitFrame(g, start, deg) {
  const o = orbitCamera(g, start, camBase(g), app.vol.spacing, deg);
  const cam = new OrbitCamera(o.state);
  cam.radius = app.cam.radius; cam.fovDeg = g.fovDeg; cam.pose = o.pose;
  const fg = g.orbLightsFollow && deg ? { ...g, lights: rotatedLights(g, g.lights, start, camBase(g), app.vol.spacing, deg) } : g;
  return { cam, g: fg };
}

// global for the viewport: lights rotated while a scrub / preview shows an orbit angle
function viewGlobal() {
  const v = app.orbView, g = app.global;
  if (!v || !v.deg || !g.orbLightsFollow || !app.vol) return g;
  return { ...g, lights: rotatedLights(g, g.lights, v.start, camBase(g), app.vol.spacing, v.deg) };
}

// put the viewport camera at an orbit angle relative to start
function applyViewOrbit(start, deg) {
  const o = orbitCamera(app.global, start, camBase(app.global), app.vol.spacing, deg);
  app.cam.set(o.state);
  app.cam.pose = o.pose;
  app.orbView = { start, deg };
  app.dirty = true;
}

// ---- scrub
function scrubTo(deg) {
  if (!app.vol || app.seq || app.capture) return;
  stopPreview();
  if (!app.scrub) { app.cam.bake(); app.scrub = app.cam.get(); }
  orbUI.scrubDeg = deg;
  applyViewOrbit(app.scrub, deg);
  orbUI.scrub && orbUI.scrub.refresh();
}
// leave the scrub: restore = back to the start framing, else keep the camera where it is
function endScrub(restore) {
  if (!app.scrub) return;
  if (restore) app.cam.set(app.scrub); else app.cam.bake();
  app.scrub = null; app.orbView = null; orbUI.scrubDeg = 0;
  orbUI.scrub && orbUI.scrub.refresh();
  markDirty();
}
function reapplyScrub() { if (app.scrub) applyViewOrbit(app.scrub, orbUI.scrubDeg || 0); }

// ---- preview (reduced quality, real-time at the chosen FPS, loops until stopped)
function startPreview() {
  if (app.preview) { stopPreview(); return; }
  if (!app.vol || app.seq || app.capture) return;
  if (!app.scrub) app.cam.bake();
  app.preview = { start: app.scrub ? { ...app.scrub, target: [...app.scrub.target] } : app.cam.get(), t0: performance.now(), last: -1 };
  orbUI.prev && (orbUI.prev.textContent = 'Stop preview');
}
function stopPreview() {
  const P = app.preview;
  if (!P) return;
  app.preview = null;
  if (app.scrub) reapplyScrub(); else { app.cam.set(P.start); app.orbView = null; }
  app.dirty = true;
  if (orbUI.prev) orbUI.prev.textContent = 'Preview';
  if (orbUI.label) orbUI.label.textContent = 'Preview stopped (back at the start framing)';
}
function previewStep(now) {
  const P = app.preview, g = app.global, N = Math.max(1, g.orbFrames);
  const i = Math.floor((now - P.t0) * g.orbFps / 1000) % N;
  if (i === P.last) return;
  P.last = i;
  const deg = angleAt(i, g);
  applyViewOrbit(P.start, deg);
  orbUI.label.textContent = `Preview: frame ${i + 1}/${N} · ${deg.toFixed(1)}° · ${g.orbFps} fps`;
}

// ---- pivot marker (HTML overlay over the canvas: never in captures; draggable in the view plane)
function pivotStart() { return app.preview ? app.preview.start : app.scrub || app.cam.get(); }
function updatePivotMarker() {
  const el = orbUI.marker;
  if (!el) return;
  const show = app.vol && !app.seq && !app.capture && (app.preview || (orbUI.body && orbUI.body.offsetParent !== null));
  const s = show && toScreen(pivotWorld(app.global, pivotStart(), app.vol.spacing));
  if (!s) { el.style.display = 'none'; return; }
  el.style.display = 'block';
  el.style.left = s[0] + 'px'; el.style.top = s[1] + 'px';
}
function attachPivotDrag() {
  const el = orbUI.marker = h('div', { id: 'pivot', title: 'Orbit pivot: drag to move it in the view plane (switches the pivot to Custom)' });
  canvas.parentElement.append(el);
  let drag = null;
  el.addEventListener('pointerdown', (e) => {
    if (!app.vol || e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    // the pivot is defined relative to the start framing: drag it there (a scrubbed view would move
    // with the pivot and run away from the pointer)
    stopPreview();
    if (app.scrub) { endScrub(true); orbUI.label.textContent = 'Back at the start framing to move the pivot'; }
    const g = app.global, sp = app.vol.spacing;
    const p = pivotWorld(g, pivotStart(), sp);
    if (g.orbPivot !== 'custom') { g.orbPivot = 'custom'; g.orbPX = p[0] * sp; g.orbPY = p[1] * sp; g.orbPZ = p[2] * sp; }
    const v = app.cam.view();
    drag = { depth: -(v[2] * p[0] + v[6] * p[1] + v[10] * p[2] + v[14]), lx: e.clientX, ly: e.clientY, id: e.pointerId };
    el.setPointerCapture(e.pointerId);
    refreshOrbitUI(); persist();
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const g = app.global, v = app.cam.view(), sp = app.vol.spacing;
    const upp = 2 * drag.depth * Math.tan(g.fovDeg * Math.PI / 360) / canvas.clientHeight * sp;   // mm per CSS px
    const dx = (e.clientX - drag.lx) * upp, dy = -(e.clientY - drag.ly) * upp;
    drag.lx = e.clientX; drag.ly = e.clientY;
    const lim = 1000, cl = (x) => Math.max(-lim, Math.min(lim, x));
    g.orbPX = cl(g.orbPX + dx * v[0] + dy * v[1]);
    g.orbPY = cl(g.orbPY + dx * v[4] + dy * v[5]);
    g.orbPZ = cl(g.orbPZ + dx * v[8] + dy * v[9]);
    refreshOrbitUI(); persist();
  });
  const end = (e) => { if (drag) { try { el.releasePointerCapture(drag.id); } catch (_) { /* not captured */ } drag = null; } };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  // manual camera interaction ends a preview (back to start) or a scrub (camera stays where it is)
  const interrupt = (e) => { if (e.target !== canvas) return; if (app.preview) stopPreview(); if (app.scrub) endScrub(false); };
  canvas.parentElement.addEventListener('pointerdown', interrupt, true);
  canvas.parentElement.addEventListener('wheel', interrupt, { capture: true, passive: true });
}

// ---- sequence job
async function startSequence() {
  if (app.seq || app.capture || app.capPicking || !app.vol) return;
  const g = app.global, R = app.renderer;
  const w = Math.min(g.capW, R.maxCapture), hh = Math.min(g.capH, R.maxCapture), N = Math.max(1, Math.round(g.orbFrames));
  const zipName = `${seqPrefix()}_${N}f_${w}x${hh}.zip`;
  let dir = null, zipHandle = null;
  // ask where to save now, while the click's user activation is still valid
  app.capPicking = true; setSeqButtons();
  try {
    saveLinks(orbUI.links, null);
    if (app.savePicker && typeof window.showDirectoryPicker === 'function') {
      try {
        dir = await window.showDirectoryPicker({ id: 'mri-orbit', mode: 'readwrite' });
      } catch (e) {
        if (e && e.name === 'AbortError') { orbUI.label.textContent = 'Orbit render cancelled'; return; }
        console.warn('showDirectoryPicker failed, falling back to a ZIP:', e && e.message);
        dir = null;
      }
    }
    if (dir) {
      let n = 0;
      for await (const k of dir.keys()) if (k.startsWith(seqPrefix() + '_') && /\.png$/i.test(k)) n++;
      if (n && !confirm(`The folder "${dir.name}" already contains ${n} file(s) named ${seqPrefix()}_….png.\nOverwrite frames with the same names?`)) {
        orbUI.label.textContent = 'Orbit render cancelled (folder not changed)'; return;
      }
    } else {
      if (w * hh * 4 * N > ZIP_LIMIT && !confirm(`Without folder saving the frames are collected in one ZIP in memory, which is limited to 3.5 GB.\n${N} frames at ${w}×${hh} may exceed that (the render then stops and saves the frames done so far). Continue?`)) {
        orbUI.label.textContent = 'Orbit render cancelled'; return;
      }
      zipHandle = await pickSaveTarget(zipName, 'ZIP archive', 'application/zip', '.zip', app.savePicker);
      if (zipHandle === CANCELLED) { orbUI.label.textContent = 'Orbit render cancelled'; return; }
    }
  } finally { app.capPicking = false; setSeqButtons(); }
  stopPreview();
  if (!app.scrub) app.cam.bake();
  const start = app.scrub ? { ...app.scrub, target: [...app.scrub.target] } : app.cam.get();
  let T, out;
  try { T = R.createTargets(w, hh); out = R.createOutputTarget(w, hh); } catch (e) { orbUI.label.textContent = 'Orbit render failed: ' + e.message; return; }
  // settings are snapshotted: edits during the job do not affect it
  const gs = structuredClone(g), rs = structuredClone(app.rs);
  app.seq = {
    T, out, w, h: hh, N, P: gs.capPasses, i: 0, k: 0, ppf: 1, last: 0, cancel: false, busy: false, scene: null,
    start, g: gs, rs, dir, zip: dir ? null : new ZipWriter(), zipHandle, zipName, written: [], bytes: 0,
    t0: performance.now(), tFrame: 0, frameMs: [], angles: [],
  };
  orbUI.progress.style.display = 'block';
  setSeqButtons();
}

function setSeqButtons() {
  const busy = !!(app.seq || app.capPicking);
  if (orbUI.go) { orbUI.go.disabled = busy || !!app.capture; orbUI.cancel.disabled = !app.seq; orbUI.prev.disabled = busy; }
  if (capUI.go) capUI.go.disabled = busy || !!app.capture;
}

function seqScene(J, i) {
  const deg = angleAt(i, J.g);
  const f = orbitFrame(J.g, J.start, deg);
  const g = J.g.orbReseed ? { ...f.g, seed: (J.g.seed + i * J.P) >>> 0 } : f.g;   // pass k of frame i uses seed + i*P + k
  return {
    view: f.cam.view(), proj: f.cam.proj(J.w / J.h), fovDeg: g.fovDeg, radius: app.cam.radius, global: g, isCapture: true, deg,
    regions: app.vol.regions.map((r) => ({ rid: r.id, start: r.start, count: r.count, s: J.rs[r.name] })),
  };
}

function seqStep(now) {
  const J = app.seq, R = app.renderer;
  if (J.busy) return;
  if (J.cancel) { finishSequence('cancelled'); return; }
  if (!J.scene) {
    J.scene = seqScene(J, J.i); J.k = 0; J.tFrame = performance.now(); J.angles.push(J.scene.deg);
    updateLighting(J.scene.global, J.rs);
  }
  if (J.last) { const dt = now - J.last; if (dt < 30) J.ppf = Math.min(8, J.ppf + 1); else if (dt > 70) J.ppf = Math.max(1, J.ppf - 1); }
  J.last = now;
  for (let n = 0; n < (app.global.cooldown > 0 ? 1 : J.ppf) && J.k < J.P; n++) R.renderPass(J.T, J.k++, J.scene);
  const done = J.i + J.k / J.P, el = performance.now() - J.t0;
  orbUI.bar.style.width = (100 * done / J.N).toFixed(1) + '%';
  orbUI.label.textContent = `Frame ${J.i + 1}/${J.N} · pass ${J.k}/${J.P} · ${J.scene.deg.toFixed(1)}° · elapsed ${fmtT(el)}` +
    (done > 0.05 ? ` · ~${fmtT(el / done * (J.N - done))} left` : '');
  statusEl.textContent = `Orbit ${J.T.w}×${J.T.h}: ` + orbUI.label.textContent;
  if (J.k >= J.P) { J.busy = true; seqWriteFrame(J); }
}

async function seqWriteFrame(J) {
  const R = app.renderer;
  try {
    R.display(J.T, J.out, { exposure: J.g.exposure, background: J.g.background, transparent: J.g.capTransparent });
    const px = R.readPixels(J.out);
    const blob = await encodePNG(px, J.w, J.h, true);
    const name = seqName(J.i, J.N);
    if (J.dir) {
      const fh = await J.dir.getFileHandle(name, { create: true });
      const wr = await fh.createWritable();
      await wr.write(blob);
      await wr.close();
    } else {
      J.zip.add(name, new Uint8Array(await blob.arrayBuffer()));
    }
    J.written.push(name); J.bytes += blob.size;
    J.frameMs.push(performance.now() - J.tFrame);
    J.i++; J.scene = null; J.last = 0;
    J.busy = false;
    if (J.i >= J.N) finishSequence('done');
  } catch (e) {
    console.warn(e);
    J.busy = false;
    finishSequence('failed', e);
  }
}

async function finishSequence(state, err) {
  const J = app.seq, R = app.renderer;
  if (!J || J.finishing) return;
  J.finishing = true; J.busy = true;
  R.deleteTargets(J.T); R.deleteTargets(J.out);
  app.seq = null;
  app.seqSaving = !J.dir && J.written.length > 0;
  setSeqButtons();
  // back to the start framing
  app.cam.set(J.start); app.scrub = null; app.orbView = null; orbUI.scrubDeg = 0; orbUI.scrub.refresh();
  markDirty();
  const n = J.written.length, mb = (J.bytes / 1048576).toFixed(1);
  const head = state === 'cancelled' ? `Cancelled after ${n}/${J.N} frames. ` : state === 'failed' ? `Stopped at frame ${J.i + 1}/${J.N}: ${err && err.message}. ` : '';
  let msg, res = null, zipBlob = null, how = J.dir ? 'folder' : 'zip';
  try {
    if (J.dir) {
      msg = n ? `Saved ${n} frame${n > 1 ? 's' : ''} to ${J.dir.name} (${mb} MB)` : 'No frames were saved';
    } else if (n) {
      orbUI.label.textContent = head + 'Writing ZIP…';
      zipBlob = J.zip.finish();
      res = await saveBlob(zipBlob, J.zipName, 'zip', J.zipHandle);
      how = res.how === 'file' ? 'zip-file' : 'zip-download';
      const zmb = (zipBlob.size / 1048576).toFixed(1);
      msg = res.how === 'file' ? `Saved ${n} frames in ${res.name} (${zmb} MB)` : `Download started: ${J.zipName} (${n} frames, ${zmb} MB)`;
      saveLinks(orbUI.links, res);
    } else {
      msg = 'No frames were rendered';
    }
  } catch (e) {
    msg = 'Saving failed: ' + e.message;
  } finally {
    app.seqSaving = false;
    setSeqButtons();
  }
  orbUI.label.textContent = head + msg;
  orbUI.bar.style.width = '0%'; orbUI.progress.style.display = 'none';
  const totalMs = performance.now() - J.t0;
  window.__lastSequence = {
    state, frames: n, requested: J.N, how, names: J.written, totalMs, msPerFrame: n ? J.frameMs.reduce((a, b) => a + b, 0) / n : 0,
    frameMs: J.frameMs, angles: J.angles.slice(0, n), w: J.w, h: J.h, passes: J.P, bytes: J.bytes, folder: J.dir ? J.dir.name : null,
    zipName: J.dir ? null : J.zipName, zipBlob, status: orbUI.label.textContent,
  };
}

// geometry of the planned sequence (tests): per frame angle, view, proj, eye
function orbitPlan(aspect, start = app.scrub || app.cam.get()) {
  const g = app.global, out = [];
  for (let i = 0; i < g.orbFrames; i++) {
    const deg = angleAt(i, g), f = orbitFrame(g, start, deg);
    out.push({ i, deg, view: f.cam.view(), proj: f.cam.proj(aspect), eye: f.cam.eye(), state: f.cam.get(), pose: f.cam.pose, lights: f.g.lights });
  }
  return { start, pivot: pivotWorld(g, start, app.vol.spacing), frames: out };
}
app.orbit = { angleAt, degPerFrame, orbitPlan, orbitFrame, scrubTo, endScrub, startPreview, stopPreview, startSequence, readZip, seqName };
// ---------------------------------------------------------------- OBJ export
// surfaces of every visible region (built if missing), one object per region, millimetres
async function exportOBJ() {
  if (!app.vol || app.exporting) return null;
  const regs = app.vol.regions.filter((r) => r.count && app.rs[r.name].visible);
  if (!regs.length) { objUI.label.textContent = 'No visible regions to export'; return null; }
  app.exporting = true; objUI.btn.disabled = true;
  const t0 = performance.now();
  const name = `${dsSlug()}_surfaces.obj`;
  try {
    // ask where to save first, while the click's user activation is still valid
    const handle = await pickSaveTarget(name, 'Wavefront OBJ', 'model/obj', '.obj', app.savePicker);
    if (handle === CANCELLED) { objUI.label.textContent = 'OBJ export cancelled'; return null; }
    saveLinks(objUI.links, null);
    const objs = [];
    for (let i = 0; i < regs.length; i++) {
      const r = regs[i], s = app.rs[r.name];
      objUI.label.textContent = `Meshing ${r.name} (${i + 1}/${regs.length})…`;
      const mesh = await app.surf.ensure(r, s);
      if (mesh.nq) objs.push({ name: r.name.trim().replace(/\s+/g, '_'), mesh, r, s });
    }
    if (!objs.length) { objUI.label.textContent = 'Visible regions have empty surfaces'; return null; }
    objUI.label.textContent = 'Writing OBJ…';
    const sp = app.vol.spacing;
    const header = '# MRI region isosurfaces (naive Surface Nets), exported by the MRI particle viewer\n' +
      `# dataset: ${app.dsName}; units: millimetres (voxel spacing ${sp} mm); origin at the volume centre\n` +
      '# axes: +Y up (superior), the face looks toward +Z; faces wind counter-clockwise seen from outside\n' +
      `# regions (${objs.length}): ${objs.map((o) => o.name).join(', ')}\n` +
      objs.map((o) => `#   ${o.name}: label ${o.r.id}, intensity >= ${o.s.winLo}, smoothing ${(+o.s.smooth).toFixed(2)} vox, ` +
        `resolution ${o.s.meshRes}%, offset ${(+o.s.offset).toFixed(2)} vox, ${o.mesh.nv} v, ${o.mesh.nq} quads\n`).join('');
    for (const o of objs) o.offset = +o.s.offset || 0;
    const { chunks, ms } = await app.surf.buildOBJ(objs, sp, header);
    const blob = new Blob(chunks, { type: 'text/plain' });
    const faces = objs.reduce((a, o) => a + o.mesh.nq, 0);
    objUI.label.textContent = 'Saving…';
    const res = await saveBlob(blob, name, 'obj', handle);
    window.__lastObj = { blob, name, size: blob.size, faces, writeMs: ms, totalMs: performance.now() - t0, how: res.how,
      objects: objs.map((o) => ({ name: o.name, v: o.mesh.nv, f: o.mesh.nq })) };
    const info = `${(blob.size / 1048576).toFixed(1)} MB, ${fmtN(faces)} quads`;
    objUI.label.textContent = res.how === 'file' ? `Saved ${res.name} (${info})` : `Download started: ${name} (${info})`;
    saveLinks(objUI.links, res);
    return window.__lastObj;
  } catch (e) {
    console.warn(e);
    objUI.label.textContent = 'OBJ export failed: ' + e.message;
    return null;
  } finally {
    app.exporting = false; objUI.btn.disabled = false;
  }
}
app.exportOBJ = exportOBJ;

// ---------------------------------------------------------------- UI
const ui = {};        // global controls
const rctl = [];      // region property controls
const capUI = {};
const objUI = {};
const prUI = {};
const lightUI = { ctl: [] };
const groups = {};    // region property groups shown per Display mode
let userScan = null;  // "Load your own scan" controls (userscan.js)
let regionListEl, regionTitleEl, meshInfoEl;

function refreshAll() {
  for (const c of Object.values(ui)) c.refresh && c.refresh();
  refreshRegionPanel();
}

function sel() { return [...app.selected].filter((n) => app.rs[n]); }

function refreshRegionPanel() {
  const names = sel();
  regionTitleEl.textContent = names.length ? (names.length === 1 ? names[0] : `${names.length} regions selected`) : 'No region selected';
  // show every group that applies to at least one selected region
  const modes = new Set(names.map((n) => app.rs[n].display || 'particles'));
  groups.particles.style.display = modes.has('particles') || modes.has('both') ? '' : 'none';
  groups.surface.style.display = modes.has('surface') || modes.has('both') ? '' : 'none';
  for (const c of rctl) c.refresh();
  refreshMeshInfo();
  renderRegionRows();
}

function refreshMeshInfo() {
  if (!meshInfoEl || !app.vol) return;
  const names = sel().filter((n) => (app.rs[n].display || 'particles') !== 'particles');
  let nv = 0, nq = 0, built = 0, ms = 0;
  for (const n of names) {
    const r = app.vol.regions.find((x) => x.name === n), m = r && app.surf.meshFor(r.id);
    if (m) { nv += m.nv; nq += m.nq; ms += m.ms; built++; }
  }
  const busy = names.some((n) => app.surf.busyNames().includes(n));
  const txt = !names.length ? '' : built
    ? `Mesh: ${fmtN(nv)} vertices · ${fmtN(nq)} quads${names.length > 1 ? ` (${built}/${names.length} regions)` : ''} · ${ms.toFixed(0)} ms${busy ? ' · meshing…' : ''}`
    : (busy ? 'Mesh: meshing…' : 'Mesh: not built');
  if (meshInfoEl.textContent !== txt) meshInfoEl.textContent = txt;
}

function renderRegionRows() {
  if (!app.vol) return;
  for (const row of regionListEl.children) {
    const name = row.dataset.name, s = app.rs[name];
    row.classList.toggle('sel', app.selected.has(name));
    row.classList.toggle('hidden', !s.visible);
    row.querySelector('.eye').textContent = s.visible ? '◉' : '○';
    row.querySelector('.sw').style.background = s.display === 'surface' ? s.surfColor : s.color;
  }
}

let lastClicked = null;
function buildRegionList() {
  regionListEl.innerHTML = '';
  const regs = app.vol.regions;
  regs.forEach((r, idx) => {
    const eye = h('span', { class: 'eye', title: 'Show / hide' });
    eye.addEventListener('click', (e) => { e.stopPropagation(); app.rs[r.name].visible = !app.rs[r.name].visible; markDirty(); refreshRegionPanel(); });
    const row = h('div', { class: 'reg' + (r.count ? '' : ' empty'), 'data-name': r.name },
      eye, h('span', { class: 'sw' }), h('span', { class: 'nm' }, r.name), h('span', { class: 'vc' }, fmtN(r.count)));
    row.addEventListener('click', (e) => {
      if (e.shiftKey && lastClicked != null) {
        const [a, b] = [Math.min(lastClicked, idx), Math.max(lastClicked, idx)];
        if (!e.ctrlKey && !e.metaKey) app.selected.clear();
        for (let i = a; i <= b; i++) app.selected.add(regs[i].name);
      } else if (e.ctrlKey || e.metaKey) {
        if (app.selected.has(r.name)) app.selected.delete(r.name); else app.selected.add(r.name);
        lastClicked = idx;
      } else {
        app.selected = new Set([r.name]); lastClicked = idx;
      }
      refreshRegionPanel();
    });
    regionListEl.append(row);
  });
  renderRegionRows();
}

const ABS_TITLE = 'Light absorption for point-light shadows. Extinction = Absorption x 0.03/mm x density (density as for the particles: 0 below Window low, else mix(1, windowed intensity, -> density)); Absorption 1 through 100 mm of full-density tissue leaves e^-3 (5%). Shared by particles and surface.';

// bind a region control to the current selection
function rget(k) { const n = sel(); return n.length ? app.rs[n[0]][k] : undefined; }
function rset(k) {
  return (v) => {
    for (const n of sel()) app.rs[n][k] = v;
    markDirty(); renderRegionRows(); refreshMeshInfo();
    for (const c of rctl) {
      if (c.mixed) c.el.classList.toggle('mixed', c.mixed());
      if (c.key === k && c.twin) c.refresh();   // keep twin controls (Window low / Iso threshold) in step
    }
  };
}
function rmixed(k) { return () => { const n = sel(); return n.some((x) => app.rs[x][k] !== app.rs[n[0]][k]); }; }
function rslider(parent, label, k, opts) {
  const c = slider(parent, label, opts, () => rget(k), rset(k)); c.mixed = rmixed(k); c.key = k; c.refresh();
  for (const o of rctl) if (o.key === k) { o.twin = true; c.twin = true; }
  rctl.push(c);
}

function gslider(parent, label, k, opts, after) {
  ui[k] = slider(parent, label, opts, () => app.global[k], (v) => { app.global[k] = v; after && after(v); markDirty(); });
}

async function initUI() {
  // dataset
  const dsSec = section(panel, 'Dataset');
  ui.ds = select(dsSec, 'Dataset', app.datasets.length ? app.datasets.map((d) => d.name) : [['', '(none)']],
    () => app.dsName || '', (v) => selectDataset(v));
  userScan = initUserScan(dsSec, {
    addDataset: addMemoryDataset,
    isBusy: () => !!(app.capture || app.seq || app.capPicking || app.exporting),
    currentMem: () => { const e = app.datasets.find((d) => d.name === app.dsName); return e && e.mem ? e.mem : null; },
    savePicker: () => app.savePicker,
  });
  // test hook / console entry: [{name, buffer: ArrayBuffer}] -> summary (same path as drop / pickers)
  app.loadScanFromBuffers = (list, opts) => userScan.loadFromBuffers(list, opts);
  app.saveBakedDataset = () => userScan.saveBaked();
  app.scanProcessor = userScan.processor;   // tests: cancel(), debugIso

  // preset gallery: presets/index.json lists ready-made looks shipped with the site
  const galSec = section(panel, 'Gallery');
  galSec.parentElement.id = 'gallery';   // shown first in the panel on narrow screens (style.css)
  const galBox = h('div', { class: 'gallery' });
  const galHint = h('div', { class: 'hint' }, 'Loading…');
  galSec.append(galBox, galHint);
  fetch('presets/index.json').then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))).then((idx) => {
    const list = (idx && idx.presets) || [];
    buttons(galBox, list.map((it) => [it.name, async () => {
      try {
        const r = await fetch(it.file);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const p = await r.json();
        // a look, not a machine setting: keep this browser's GPU cooldown
        p.global = deviceGlobal({ ...p.global, cooldown: app.global.cooldown });
        applyPreset(p);
        galHint.textContent = it.name + (it.hint ? ' · ' + it.hint : '');
      } catch (e) { galHint.textContent = 'Could not load ' + it.name + ': ' + e.message; }
    }, it.hint]));
    galHint.textContent = list.length ? 'Ready-made looks. Clicking one replaces the current settings and camera (made for the head regions).' : 'No presets found.';
  }).catch(() => { galSec.style.display = 'none'; });

  // regions
  const rSec = section(panel, 'Regions');
  buttons(rSec, [
    ['Show all', () => { for (const s of Object.values(app.rs)) s.visible = true; markDirty(); refreshRegionPanel(); }],
    ['Hide all', () => { for (const s of Object.values(app.rs)) s.visible = false; markDirty(); refreshRegionPanel(); }],
    ['Solo', () => { for (const [n, s] of Object.entries(app.rs)) s.visible = app.selected.has(n); markDirty(); refreshRegionPanel(); }, 'Show only the selected regions'],
  ]);
  regionListEl = h('div', { class: 'reglist' });
  rSec.append(regionListEl, h('div', { class: 'hint' }, 'Click selects · Ctrl/Shift-click multi-selects'));

  // region properties
  const pSec = section(panel, 'Region properties');
  regionTitleEl = h('div', { class: 'regtitle' });
  pSec.append(regionTitleEl);
  const cb = (parent, label, k) => { const c = checkbox(parent, label, () => rget(k), rset(k)); c.key = k; rctl.push(c); };
  const cc = (parent, label, k) => { const c = color(parent, label, () => rget(k) || '#000000', rset(k)); c.key = k; rctl.push(c); };
  cb(pSec, 'Visible', 'visible');
  const setDisplay = rset('display');
  const dc = select(pSec, 'Display', [['particles', 'Particles'], ['surface', 'Surface'], ['both', 'Both']], () => rget('display') || 'particles',
    (v) => { setDisplay(v); refreshRegionPanel(); });
  dc.mixed = rmixed('display'); dc.refresh = ((f) => () => { f(); dc.el.classList.toggle('mixed', dc.mixed()); })(dc.refresh);
  rctl.push(dc);

  // ---- particle controls (Display = Particles / Both)
  const ptS = section(pSec, 'Particles', true);
  groups.particles = ptS.parentElement;
  rslider(ptS, 'Particles', 'count', { min: 1000, max: 4e6, log: true, int: true, hardMax: 16e6 });
  rslider(ptS, 'Opacity', 'opacity', { min: 0.0005, max: 1, log: true, step: 0.0001, hardMax: 1,
    title: 'Per-voxel opacity: normalised by particles-per-voxel, so the particle count changes noise, not brightness' });
  const colS = section(ptS, 'Colour', true);
  cc(colS, 'Colour', 'color');
  cc(colS, 'Colour 2', 'color2');
  rslider(colS, 'Intensity → colour', 'colorMix', { min: 0, max: 1, step: 0.01 });
  rslider(colS, 'Variation', 'colorVar', { min: 0, max: 1, step: 0.01 });
  const intS = section(ptS, 'Intensity', true);
  rslider(intS, 'Window low', 'winLo', { min: 0, max: 255, int: true, title: 'Intensities below this are culled (shared with the surface Iso threshold)' });
  rslider(intS, 'Window high', 'winHi', { min: 0, max: 255, int: true });
  rslider(intS, '→ density', 'iDensity', { min: 0, max: 1, step: 0.01 });
  rslider(intS, '→ size', 'iSize', { min: 0, max: 1, step: 0.01 });
  rslider(intS, '→ opacity', 'iOpacity', { min: 0, max: 1, step: 0.01 });
  rslider(intS, 'Absorption', 'absorb', { min: 0, max: 5, step: 0.01, title: ABS_TITLE });
  const shS = section(ptS, 'Shape', true);
  rslider(shS, 'Min size', 'sizeMin', { min: 0.05, max: 10, log: true, step: 0.01, title: 'voxel units' });
  rslider(shS, 'Max size', 'sizeMax', { min: 0.05, max: 10, log: true, step: 0.01, title: 'voxel units' });
  rslider(shS, 'Stretch', 'stretch', { min: 1, max: 30, log: true, step: 0.01 });
  const oc = select(shS, 'Orientation', ['none', 'tangent', 'normal'], () => rget('orient') || 'none', rset('orient'));
  rctl.push(oc);
  rslider(shS, 'Angle jitter', 'angleJitter', { min: 0, max: 1, step: 0.01 });
  rslider(shS, 'Position jitter', 'posJitter', { min: 0, max: 4, step: 0.01, title: 'voxel units; 1 = fill exactly one voxel' });
  rslider(shS, 'Edge softness', 'softness', { min: 0, max: 1, step: 0.01 });
  rslider(shS, 'Brush', 'brush', { min: 0, max: 1, step: 0.01 });

  // ---- surface controls (Display = Surface / Both); the surface uses only these
  const sfS = section(pSec, 'Surface', true);
  groups.surface = sfS.parentElement;
  cc(sfS, 'Colour', 'surfColor');
  rslider(sfS, 'Iso threshold', 'winLo', { min: 0, max: 255, int: true,
    title: 'Surface = region voxels with intensity ≥ this value. Shared with the particles\' Window low.' });
  rslider(sfS, 'Resolution %', 'meshRes', { min: 20, max: 200, int: true,
    title: 'Mesh cell size relative to the voxel grid: 100% = one cell per voxel; lower = coarser mesh with fewer, larger quads; above 100% = finer, smoother mesh (up to 8x the quads and meshing time at 200%), with no extra detail beyond the scan' });
  rslider(sfS, 'Smoothing', 'smooth', { min: 0, max: 5, step: 0.05,
    title: 'Gaussian blur (sigma, voxels) of the region mask before meshing at 0.5; thin structures thin out and vanish at high values' });
  rslider(sfS, 'Absorption', 'absorb', { min: 0, max: 5, step: 0.01, title: ABS_TITLE });
  rslider(sfS, 'Offset', 'offset', { min: -3, max: 3, step: 0.05,
    title: 'Move the surface along its normals (voxels, + = outward). Instant; also applied to OBJ export' });
  meshInfoEl = h('div', { class: 'hint' });
  sfS.append(meshInfoEl);
  buttons(pSec, [['Reset selected', () => {
    for (const n of sel()) { const r = app.vol.regions.find((x) => x.name === n); app.rs[n] = regionDefaults(r, app.vol.regions); }
    markDirty(); refreshRegionPanel();
  }]]);

  // global
  const gSec = section(panel, 'Render');
  ui.blend = select(gSec, 'Blend', [['add', 'Add'], ['screen', 'Screen'], ['over', 'Over (stochastic)']], () => app.global.blend, (v) => { app.global.blend = v; markDirty(); });
  ui.background = color(gSec, 'Background', () => app.global.background, (v) => { app.global.background = v; markDirty(); });
  gslider(gSec, 'Exposure', 'exposure', { min: 0.05, max: 20, log: true, step: 0.01 });
  gslider(gSec, 'Size ×', 'sizeMul', { min: 0.1, max: 10, log: true, step: 0.01 });
  gslider(gSec, 'Count ×', 'countMul', { min: 0.01, max: 4, log: true, step: 0.01 });
  const seedRow = h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Seed'));
  const seedIn = h('input', { type: 'number', class: 'num wide', step: 1, min: 0 });
  seedIn.addEventListener('change', () => { app.global.seed = Math.max(0, Math.floor(+seedIn.value) || 0) >>> 0; markDirty(); });
  const seedBtn = h('button', { title: 'Randomise seed' }, '⟳');
  seedBtn.addEventListener('click', () => { app.global.seed = Math.floor(Math.random() * 1e9); ui.seed.refresh(); markDirty(); });
  seedRow.append(seedIn, seedBtn);
  gSec.append(seedRow);
  ui.seed = { refresh() { seedIn.value = app.global.seed; } };
  gslider(gSec, 'Preview passes', 'previewPasses', { min: 1, max: 512, log: true, int: true });
  gslider(gSec, 'GPU cooldown ms', 'cooldown', { min: 0, max: 2000, step: 10, int: true, title: 'Pause after every render pass (preview, PNG capture and orbit sequences). The viewer waits for the GPU to finish the pass, then leaves it idle this long. 0 = off. Renders take longer but the GPU runs cooler.' });
  gslider(gSec, 'Drag quality', 'dragQuality', { min: 0.02, max: 1, log: true, step: 0.01, title: 'Particle count multiplier while orbiting / zooming' });

  const cSec = section(panel, 'Camera · clip · focus');
  gslider(cSec, 'FOV', 'fovDeg', { min: 10, max: 90, step: 1 });
  gslider(cSec, 'Clip near', 'clipNear', { min: 0, max: 1, step: 0.005 });
  gslider(cSec, 'Clip far', 'clipFar', { min: 0, max: 1, step: 0.005 });
  gslider(cSec, 'Focus depth', 'dofFocus', { min: 0, max: 1, step: 0.005 });
  gslider(cSec, 'In-focus range', 'dofRange', { min: 0, max: 1, step: 0.005 });
  gslider(cSec, 'Blur', 'dofBlur', { min: 0, max: 0.5, step: 0.001 });
  ui.showFocus = checkbox(cSec, 'Show focus slab', () => app.global.showFocus, (v) => { app.global.showFocus = v; markDirty(); });
  buttons(cSec, [['Reset camera', resetCamera], ['Front', () => setView(0, 0)], ['Side', () => setView(Math.PI / 2, 0)], ['Top', () => setView(0, 1.55)]]);

  // point lights
  const lSec = section(panel, 'Lighting', false);
  const lset = (k) => (v) => { app.global[k] = v; markDirty(); };
  ui.lightOn = checkbox(lSec, 'Enable', () => app.global.lightOn, (v) => { app.global.lightOn = v; markDirty(); });
  gslider(lSec, 'Ambient', 'ambient', { min: 0, max: 1, step: 0.01 });
  gslider(lSec, 'Headlight', 'headlight', { min: 0, max: 1, step: 0.01, title: 'Share of the camera headlight on surfaces while lighting is enabled (with lighting off surfaces use the full headlight)' });
  gslider(lSec, 'Absorption ×', 'absScale', { min: 0.01, max: 10, log: true, step: 0.01, title: 'Multiplies every region\'s Absorption' });
  gslider(lSec, 'Scatter', 'scatter', { min: 0, max: 1, step: 0.01, title: 'Blend toward the scattered light (tissue-weighted blur of the light map) so shadows fill in softly; 0 = straight-line single scattering' });
  gslider(lSec, 'Scatter width', 'scatterWidth', { min: 5, max: 80, log: true, step: 0.1, title: 'Reach of the scattered light: gaussian sigma in mm of the tissue-weighted average of nearby irradiance (light outside the tissue does not scatter in)' });
  ui.lmRes = select(lSec, 'Light map', LM_RESOLUTIONS.map((r) => [String(r), r + ' max']), () => String(app.global.lmRes), (v) => { app.global.lmRes = +v; markDirty(); });
  ui.shadowHidden = checkbox(lSec, 'Hidden regions cast shadows', () => app.global.shadowHidden, lset('shadowHidden'));
  for (let i = 0; i < MAX_LIGHTS; i++) {
    const ls = section(lSec, 'Light ' + (i + 1), i === 0);
    const L = () => app.global.lights[i];
    const lk = (k) => (v) => { L()[k] = v; markDirty(); };
    const add = (c) => { lightUI.ctl.push(c); ui['light' + i + '_' + lightUI.ctl.length] = c; };
    add(checkbox(ls, 'Enabled', () => L().on, lk('on')));
    add(color(ls, 'Colour', () => L().color, lk('color')));
    add(slider(ls, 'Intensity', { min: 0.01, max: 1000, log: true, step: 0.01, title: 'Intensity 1 gives irradiance 1 at 50 mm (inverse-square falloff)' }, () => L().intensity, lk('intensity')));
    for (const [k, lbl] of [['x', 'X mm (left)'], ['y', 'Y mm (up)'], ['z', 'Z mm (face)']]) {
      add(slider(ls, lbl, { min: -400, max: 400, step: 1, title: 'World axes in mm, origin at the volume centre: X right (patient left), Y up, Z toward the face. Markers can also be dragged in the view.' }, () => L()[k], lk(k)));
    }
    add(slider(ls, 'Source radius', { min: 1, max: 100, log: true, step: 0.1, title: 'mm; softens the falloff near the light: ref^2 / (r^2 + radius^2)' }, () => L().radius, lk('radius')));
  }
  lightUI.info = h('div', { class: 'hint' }, 'Drag a light marker in the view to move it in the view plane.');
  lSec.append(lightUI.info);

  const kSec = section(panel, 'Capture · export', false);
  gslider(kSec, 'Width', 'capW', { min: 16, max: app.renderer.maxCapture, int: true, step: 1 }, () => { if (app.global.capLockAspect) lockCaptureAspect(); });
  ui.capH = slider(kSec, 'Height', { min: 16, max: app.renderer.maxCapture, int: true }, () => app.global.capH,
    (v) => { app.global.capH = v; if (app.global.capLockAspect) { app.global.capW = Math.round(v * canvas.width / canvas.height); ui.capW.refresh(); } persist(); });
  ui.capLockAspect = checkbox(kSec, 'Lock to view aspect', () => app.global.capLockAspect, (v) => { app.global.capLockAspect = v; if (v) lockCaptureAspect(); persist(); });
  buttons(kSec, [
    ['2× view', () => { app.global.capW = Math.min(app.renderer.maxCapture, canvas.width * 2); app.global.capH = Math.min(app.renderer.maxCapture, canvas.height * 2); ui.capW.refresh(); ui.capH.refresh(); persist(); }],
    ['4K', () => { app.global.capLockAspect = false; app.global.capW = 3840; app.global.capH = 2160; refreshAll(); persist(); }],
  ]);
  ui.capPasses = slider(kSec, 'Passes', { min: 1, max: 2048, log: true, int: true }, () => app.global.capPasses, (v) => { app.global.capPasses = v; persist(); });
  ui.capTransparent = checkbox(kSec, 'Transparent bg', () => app.global.capTransparent, (v) => { app.global.capTransparent = v; persist(); });
  const capBtns = buttons(kSec, [['Render PNG', startCapture], ['Cancel', () => { if (app.capture) app.capture.cancel = true; }]]);
  capUI.go = capBtns.children[0]; capUI.cancel = capBtns.children[1]; capUI.cancel.disabled = true;
  capUI.bar = h('div', { class: 'bar' });
  capUI.progress = h('div', { class: 'progress' }, capUI.bar);
  capUI.label = h('div', { class: 'hint' }, `Max ${app.renderer.maxCapture}px`);
  capUI.links = h('div', { class: 'hint links' });
  kSec.append(capUI.progress, capUI.label, capUI.links);

  // orbit image sequence (uses Width / Height / Passes / Transparent above for every frame)
  const oS = section(kSec, 'Orbit sequence', false);
  orbUI.body = oS;
  const oset = (k, after) => (v) => { app.global[k] = v; after && after(v); refreshOrbitUI(); persist(); reapplyScrub(); };
  ui.orbPivot = select(oS, 'Pivot', ORBIT_PIVOTS, () => app.global.orbPivot, oset('orbPivot'));
  for (const [k, lbl] of [['orbPX', 'Pivot X mm'], ['orbPY', 'Pivot Y mm'], ['orbPZ', 'Pivot Z mm']]) {
    ui[k] = slider(oS, lbl, { min: -400, max: 400, step: 1, hardMin: -1000, hardMax: 1000,
      title: 'Custom pivot, world axes in mm as for the lights: X right (patient left), Y up, Z toward the face, origin at the volume centre. Editing switches the pivot to Custom; the yellow marker can also be dragged.' },
    () => app.global[k], oset(k, () => { app.global.orbPivot = 'custom'; }));
  }
  ui.orbAxis = select(oS, 'Axis', ORBIT_AXES, () => app.global.orbAxis, oset('orbAxis'));
  ui.orbAxis.el.title = 'Vertical: world up through the pivot (turntable). Camera up / right: the start view\'s up / right direction through the pivot (tumbles over the top; the camera rolls with it).';
  ui.orbTotal = slider(oS, 'Total angle °', { min: -720, max: 720, step: 1, hardMin: -36000, hardMax: 36000 }, () => app.global.orbTotal, oset('orbTotal'));
  ui.orbFrames = slider(oS, 'Frames', { min: 1, max: 3600, log: true, int: true, hardMax: 100000 }, () => app.global.orbFrames, oset('orbFrames'));
  const dpfIn = h('input', { type: 'number', class: 'num', step: 'any', title: 'Degrees per frame: sets Frames from the total angle' });
  dpfIn.addEventListener('change', () => {
    const d = Math.abs(+dpfIn.value), T = Math.abs(app.global.orbTotal);
    if (!(d > 0) || !Number.isFinite(d)) { refreshOrbitUI(); return; }
    app.global.orbFrames = Math.max(1, Math.min(100000, Math.round(T / d) + (app.global.orbLoop ? 0 : 1)));
    refreshOrbitUI(); persist(); reapplyScrub();
  });
  oS.append(h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Degrees / frame'), dpfIn));
  ui.orbFps = slider(oS, 'FPS', { min: 1, max: 120, int: true, hardMax: 240, title: 'Playback rate for Preview and the readouts (the files themselves have no rate)' }, () => app.global.orbFps, oset('orbFps'));
  orbUI.readout = h('div', { class: 'readout' });
  oS.append(orbUI.readout);
  ui.orbLoop = checkbox(oS, 'Seamless loop', () => app.global.orbLoop, oset('orbLoop'));
  ui.orbLoop.el.title = 'On: frame i at total·i/N, so the last frame does not repeat the first (loops when the total is a multiple of 360°). Off: total·i/(N−1), the last frame lands on the total angle.';
  ui.orbEase = select(oS, 'Easing', ORBIT_EASES, () => app.global.orbEase, oset('orbEase'));
  ui.orbReseed = checkbox(oS, 'Reseed each frame', () => app.global.orbReseed, oset('orbReseed'));
  ui.orbReseed.el.title = 'Off: every frame uses the same seeds, so particles stay fixed in the volume and only the camera moves. On: new particles every frame (shimmer).';
  ui.orbLightsFollow = checkbox(oS, 'Lights follow camera', () => app.global.orbLightsFollow, oset('orbLightsFollow'));
  ui.orbLightsFollow.el.title = 'Off: lights stay fixed in the volume. On: light positions rotate with the camera about the same pivot and axis (the stored positions do not change).';
  // scrub
  const scR = h('input', { type: 'range', step: 0.1 }), scN = h('input', { type: 'number', class: 'num', step: 'any' });
  const scRange = () => [Math.min(0, app.global.orbTotal), Math.max(0, app.global.orbTotal)];
  const scSet = (v) => { const [lo, hi] = scRange(); scrubTo(Math.max(lo, Math.min(hi, v))); };
  scR.addEventListener('input', () => scSet(+scR.value));
  scN.addEventListener('change', () => { if (Number.isFinite(+scN.value)) scSet(+scN.value); });
  oS.append(h('div', { class: 'row', title: 'Moves the view along the orbit path (relative to the framing when scrubbing began)' }, h('span', { class: 'lbl' }, 'Angle'), scR, scN));
  orbUI.scrubDeg = 0;
  orbUI.scrub = { refresh() { const [lo, hi] = scRange(); scR.min = lo; scR.max = hi; scR.value = orbUI.scrubDeg || 0; scN.value = (orbUI.scrubDeg || 0).toFixed(1); } };
  orbUI.scrub.refresh();
  const pB = buttons(oS, [['Preview', startPreview, 'Play the orbit in the view at the chosen FPS with reduced quality'],
    ['Return to start', () => { stopPreview(); endScrub(true); }, 'Back to the framing from before scrubbing']]);
  orbUI.prev = pB.children[0];
  const sB = buttons(oS, [['Render sequence', startSequence, 'Choose a folder and write one PNG per frame (or one ZIP where folder saving is unavailable)'],
    ['Cancel', () => { if (app.seq) app.seq.cancel = true; }]]);
  orbUI.go = sB.children[0]; orbUI.cancel = sB.children[1]; orbUI.cancel.disabled = true;
  orbUI.bar = h('div', { class: 'bar' });
  orbUI.progress = h('div', { class: 'progress' }, orbUI.bar);
  orbUI.label = h('div', { class: 'hint' }, 'Uses Width, Height, Passes and Transparent bg above for every frame.');
  orbUI.links = h('div', { class: 'hint links' });
  oS.append(orbUI.progress, orbUI.label, orbUI.links);
  ui.orbReadout = { refresh: () => refreshOrbitUI() };
  orbUI.dpfIn = dpfIn;
  refreshOrbitUI();  const objBtns = buttons(kSec, [['Export OBJ (visible regions)', () => exportOBJ(),
    'Surface mesh of every visible region (whatever its Display mode) as one .obj in millimetres']]);
  objUI.btn = objBtns.children[0];
  objUI.label = h('div', { class: 'hint' });
  objUI.links = h('div', { class: 'hint links' });
  kSec.append(objUI.label, objUI.links);

  const prSec = section(panel, 'Presets', false);
  buttons(prSec, [
    ['Save JSON', async () => {
      // same route as PNG / OBJ: native save dialog first (inside the click), download link as fallback
      const name = `mri-preset-${dsSlug()}.json`;
      saveLinks(prUI.links, null);
      try {
        const handle = await pickSaveTarget(name, 'Preset JSON', 'application/json', '.json', app.savePicker);
        if (handle === CANCELLED) { prUI.label.textContent = 'Save cancelled'; return; }
        const preset = { format: 'mri-particles-preset', version: 1, dataset: app.dsName, global: app.global, camera: app.cam.get(), regions: app.rs };
        const blob = new Blob([JSON.stringify(preset, null, 1)], { type: 'application/json' });
        const res = await saveBlob(blob, name, 'json', handle);
        window.__lastPreset = { blob, name, how: res.how };
        prUI.label.textContent = res.how === 'file' ? `Saved ${res.name}` : `Download started: ${name}`;
        saveLinks(prUI.links, res);
      } catch (e) { prUI.label.textContent = 'Save failed: ' + e.message; }
    }],
    ['Load JSON', async () => {
      try {
        const p = await pickJSONFile();
        if (p) applyPreset(p);
      } catch (e) { alert('Could not read preset: ' + e.message); }
    }],
    ['Reset all', async () => {
      if (!confirm('Reset all settings to defaults?')) return;
      clearStored(); app.storedDatasets = {};
      // the built-in dataset goes back to the default look; any other dataset to the built-in defaults
      const p = app.dsName && app.dsName !== USER_DATASET ? await fetchDefaultPreset() : null;
      if (p && p.dataset === app.dsName) applyPreset(defaultLook(p), true);
      else applyPreset({ global: DEFAULT_GLOBAL, camera: DEFAULT_CAMERA, regions: {} }, true);
    }],
  ]);
  prUI.label = h('div', { class: 'hint' });
  prUI.links = h('div', { class: 'hint links' });
  prSec.append(prUI.label, prUI.links);
  prSec.append(h('div', { class: 'hint' }, 'Settings auto-save in this browser. Region settings are keyed by region name.'));
}

function refreshOrbitUI() {
  if (!orbUI.readout) return;
  const g = app.global, dpf = degPerFrame(g);
  for (const k of ['orbPivot', 'orbPX', 'orbPY', 'orbPZ', 'orbAxis', 'orbTotal', 'orbFrames', 'orbFps', 'orbLoop', 'orbEase', 'orbReseed', 'orbLightsFollow']) ui[k] && ui[k].refresh();
  if (document.activeElement !== orbUI.dpfIn) orbUI.dpfIn.value = +dpf.toFixed(4);
  orbUI.readout.textContent = `${+dpf.toFixed(3)}°/frame · ${(g.orbFrames / g.orbFps).toFixed(2)} s at ${g.orbFps} fps · ${+(dpf * g.orbFps).toFixed(2)}°/s`;
  orbUI.scrub.refresh();
}

function applyPreset(p, resetRegions = false) {
  stopPreview(); endScrub(false);
  app.global = mergeGlobal(p.global);
  app.cam.set(mergeCamera(p.camera));
  if (app.vol) {
    for (const r of app.vol.regions) {
      const base = resetRegions ? regionDefaults(r, app.vol.regions) : app.rs[r.name];
      app.rs[r.name] = mergeRegion(base, (p.regions || {})[r.name]);
    }
  }
  refreshAll();
  markDirty();
}

app.applyPreset = applyPreset;

function resetCamera() { app.cam.set(mergeCamera(DEFAULT_CAMERA)); markDirty(); }
function setView(yaw, pitch) { app.cam.yaw = yaw; app.cam.pitch = pitch; markDirty(); }

// ---------------------------------------------------------------- boot
async function boot() {
  try {
    app.renderer = new Renderer(canvas);
  } catch (e) {
    showMsg('WebGL2 initialisation failed: ' + e.message);
    console.warn(e);
    return;
  }
  app.surf = new SurfaceManager((id, mesh) => { app.renderer.setMesh(id, mesh); app.dirty = true; setTimeout(refreshMeshInfo, 0); });
  app.datasets = await loadIndex();
  app.help = initHelp(panel.querySelector('.title'));
  await initUI();
  attachLightDrag();
  attachPivotDrag();
  attachOrbit(canvas, app.cam, markDirty, resetCamera);
  app.interactUntil = 0;
  // "dragging" while any pointer that went down on the canvas (orbit, pan, pinch) is still down
  const down = new Set();
  canvas.addEventListener('pointerdown', (e) => { down.add(e.pointerId); app.dragging = true; });
  const up = (e) => {
    if (!down.delete(e.pointerId) || down.size) return;
    app.dragging = false; app.interactUntil = performance.now() + 120;
  };
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', () => { app.interactUntil = performance.now() + 250; }, { passive: true });
  new ResizeObserver(() => { app.dirty = true; }).observe(canvas);
  if (!app.datasets.length) {
    showMsg('No baked datasets found.<br>Load your own scan (left panel), or run <code>python tools/make_phantom.py</code> or bake a scan into <code>data/&lt;name&gt;/</code> and list it in <code>data/index.json</code>.');
    return;
  }
  if (!stored.global) app.pendingDefault = await fetchDefaultPreset();   // first visit
  const want = app.datasets.find((d) => d.name === stored.lastDataset) ? stored.lastDataset
    : (app.datasets.find((d) => d.name !== 'phantom') || app.datasets[0]).name;
  app.frameStarted = true;
  requestAnimationFrame(frame);
  await selectDataset(want);
}

boot();
