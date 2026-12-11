// App glue: dataset loading, state, progressive render loop, capture, UI.
import { Renderer } from './renderer.js';
import { OrbitCamera, attachOrbit, DEFAULT_CAMERA } from './camera.js';
import { h, section, slider, select, color, checkbox, buttons } from './ui.js';
import {
  DEFAULT_GLOBAL, regionDefaults, loadStored, storeSoon, clearStored, mergeGlobal, mergeCamera,
  mergeRegion, downloadJSON, pickJSONFile, REGION_KEYS,
} from './presets.js';
import { encodePNG } from './png.js';

const canvas = document.getElementById('view');
const panel = document.getElementById('panel');
const statusEl = document.getElementById('status');
const msgEl = document.getElementById('msg');

const stored = loadStored();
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
  storedDatasets: stored.datasets || {},
};
window.app = app; // handy for debugging from the console

function showMsg(html) { msgEl.innerHTML = html ? `<div>${html}</div>` : ''; msgEl.style.display = html ? 'flex' : 'none'; }
const fmtN = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);

function persist() {
  if (app.dsName) app.storedDatasets[app.dsName] = { regions: app.rs };
  storeSoon({ global: app.global, camera: app.cam.get(), lastDataset: app.dsName, datasets: app.storedDatasets });
}
function markDirty() { app.dirty = true; persist(); }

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

async function loadVolume(entry) {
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
  return { name: meta.name, dims: meta.dims, dirDims: dd, spacing: meta.spacing_mm, intensity, normal, tangent, voxels, voxCount, regions };
}

async function selectDataset(name) {
  const entry = app.datasets.find((d) => d.name === name);
  if (!entry) return;
  showMsg(`Loading <b>${name}</b>…`);
  try {
    const vol = await loadVolume(entry);
    app.renderer.setVolume(vol);
    app.vol = vol;
    app.dsName = name;
    const [X, Y, Z] = vol.dims;
    app.cam.radius = 0.5 * Math.hypot(X, Y, Z);
    const sr = (app.storedDatasets[name] || {}).regions || {};
    app.rs = {};
    for (const r of vol.regions) app.rs[r.name] = mergeRegion(regionDefaults(r, vol.regions), sr[r.name]);
    app.selected = new Set(vol.regions.filter((r) => r.count).slice(0, 1).map((r) => r.name));
    for (const r of vol.regions) if (r.name.toLowerCase() === 'cortex' && r.count) app.selected = new Set([r.name]);
    showMsg('');
    buildRegionList();
    refreshAll();
    markDirty();
  } catch (e) {
    console.warn(e);
    showMsg(`Could not load dataset <b>${name}</b>: ${e.message}`);
  }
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
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), hh = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== hh || !app.targets) {
    canvas.width = w; canvas.height = hh;
    app.renderer.deleteTargets(app.targets);
    app.targets = app.renderer.createTargets(w, hh);
    app.dirty = true;
    if (app.global.capLockAspect) lockCaptureAspect();
  }
}

function frame(now) {
  requestAnimationFrame(frame);
  if (!app.vol) return;
  if (app.capture) { captureStep(now); return; }
  resizeIfNeeded();
  // while the camera is being dragged/zoomed, draw fewer particles (brightness is
  // density-normalised, so this only adds noise); full quality restarts when idle
  const interacting = app.dragging || now < app.interactUntil;
  if (interacting) app.wasInteracting = true;
  else if (app.wasInteracting) { app.wasInteracting = false; app.dirty = true; }
  if (app.dirty) { app.pass = 0; app.dirty = false; }
  const N = app.global.previewPasses;
  if (app.pass < N) {
    const T = app.targets;
    const sc = sceneFor(T.w / T.h);
    if (interacting) sc.global = { ...sc.global, countMul: sc.global.countMul * sc.global.dragQuality };
    app.drawn = app.renderer.renderPass(T, app.pass, sc);
    app.renderer.display(T, null, { exposure: app.global.exposure, background: app.global.background, transparent: false });
    app.pass++;
    if (app.lastFrameT) {
      const dt = now - app.lastFrameT;
      if (dt > 0 && dt < 1000) app.fps = app.fps ? app.fps * 0.85 + (1000 / dt) * 0.15 : 1000 / dt;
    }
    app.lastFrameT = now;
  } else {
    app.lastFrameT = 0;
  }
  statusEl.textContent = `pass ${app.pass}/${N} · ${fmtN(app.drawn)} particles/pass · ${app.pass < N ? app.fps.toFixed(0) : '–'} fps` +
    (app.renderer.floatBlend ? '' : ' · 16F accum');
}

// ---------------------------------------------------------------- capture
function lockCaptureAspect() {
  const a = canvas.width / canvas.height;
  app.global.capH = Math.max(16, Math.min(app.renderer.maxCapture, Math.round(app.global.capW / a)));
  ui.capH && ui.capH.refresh();
}

function startCapture() {
  if (app.capture || !app.vol) return;
  const g = app.global, R = app.renderer;
  const w = Math.min(g.capW, R.maxCapture), hh = Math.min(g.capH, R.maxCapture);
  let T, out;
  try { T = R.createTargets(w, hh); out = R.createOutputTarget(w, hh); } catch (e) { alert('Capture failed: ' + e.message); return; }
  app.capture = { T, out, k: 0, N: g.capPasses, ppf: 1, last: 0, cancel: false, scene: { ...sceneFor(w / hh), isCapture: true }, transparent: g.capTransparent };
  capUI.progress.style.display = 'block';
  capUI.go.disabled = true; capUI.cancel.disabled = false;
}

function captureStep(now) {
  const C = app.capture, R = app.renderer;
  if (C.cancel) { finishCapture(false); return; }
  if (C.last) { const dt = now - C.last; if (dt < 30) C.ppf = Math.min(8, C.ppf + 1); else if (dt > 70) C.ppf = Math.max(1, C.ppf - 1); }
  C.last = now;
  for (let i = 0; i < C.ppf && C.k < C.N; i++) R.renderPass(C.T, C.k++, C.scene);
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
      const name = `mri-particles-${app.dsName}-${C.out.w}x${C.out.h}-s${app.global.seed}.png`;
      window.__lastCapture = { blob, name, w: C.out.w, h: C.out.h, size: blob.size };
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      capUI.label.textContent = `Saved ${name} (${(blob.size / 1048576).toFixed(1)} MB)`;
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

// ---------------------------------------------------------------- UI
const ui = {};        // global controls
const rctl = [];      // region property controls
const capUI = {};
let regionListEl, regionTitleEl;

function refreshAll() {
  for (const c of Object.values(ui)) c.refresh && c.refresh();
  refreshRegionPanel();
}

function sel() { return [...app.selected].filter((n) => app.rs[n]); }

function refreshRegionPanel() {
  const names = sel();
  regionTitleEl.textContent = names.length ? (names.length === 1 ? names[0] : `${names.length} regions selected`) : 'No region selected';
  for (const c of rctl) c.refresh();
  renderRegionRows();
}

function renderRegionRows() {
  if (!app.vol) return;
  for (const row of regionListEl.children) {
    const name = row.dataset.name, s = app.rs[name];
    row.classList.toggle('sel', app.selected.has(name));
    row.classList.toggle('hidden', !s.visible);
    row.querySelector('.eye').textContent = s.visible ? '◉' : '○';
    row.querySelector('.sw').style.background = s.color;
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

// bind a region control to the current selection
function rget(k) { const n = sel(); return n.length ? app.rs[n[0]][k] : undefined; }
function rset(k) {
  return (v) => {
    for (const n of sel()) app.rs[n][k] = v;
    markDirty(); renderRegionRows();
    for (const c of rctl) if (c.mixed) c.el.classList.toggle('mixed', c.mixed());
  };
}
function rmixed(k) { return () => { const n = sel(); return n.some((x) => app.rs[x][k] !== app.rs[n[0]][k]); }; }
function rslider(parent, label, k, opts) { const c = slider(parent, label, opts, () => rget(k), rset(k)); c.mixed = rmixed(k); c.refresh(); rctl.push(c); }

function gslider(parent, label, k, opts, after) {
  ui[k] = slider(parent, label, opts, () => app.global[k], (v) => { app.global[k] = v; after && after(v); markDirty(); });
}

async function initUI() {
  // dataset
  const dsSec = section(panel, 'Dataset');
  ui.ds = select(dsSec, 'Dataset', app.datasets.length ? app.datasets.map((d) => d.name) : [['', '(none)']],
    () => app.dsName || '', (v) => selectDataset(v));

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
  const cb = (parent, label, k) => { const c = checkbox(parent, label, () => rget(k), rset(k)); rctl.push(c); };
  const cc = (parent, label, k) => { const c = color(parent, label, () => rget(k) || '#000000', rset(k)); rctl.push(c); };
  cb(pSec, 'Visible', 'visible');
  rslider(pSec, 'Particles', 'count', { min: 1000, max: 4e6, log: true, int: true, hardMax: 16e6 });
  rslider(pSec, 'Opacity', 'opacity', { min: 0.0005, max: 1, log: true, step: 0.0001, hardMax: 1,
    title: 'Per-voxel opacity: normalised by particles-per-voxel, so the particle count changes noise, not brightness' });
  const colS = section(pSec, 'Colour', true);
  cc(colS, 'Colour', 'color');
  cc(colS, 'Colour 2', 'color2');
  rslider(colS, 'Intensity → colour', 'colorMix', { min: 0, max: 1, step: 0.01 });
  rslider(colS, 'Variation', 'colorVar', { min: 0, max: 1, step: 0.01 });
  const intS = section(pSec, 'Intensity', true);
  rslider(intS, 'Window low', 'winLo', { min: 0, max: 255, int: true, title: 'Intensities below this are culled' });
  rslider(intS, 'Window high', 'winHi', { min: 0, max: 255, int: true });
  rslider(intS, '→ density', 'iDensity', { min: 0, max: 1, step: 0.01 });
  rslider(intS, '→ size', 'iSize', { min: 0, max: 1, step: 0.01 });
  rslider(intS, '→ opacity', 'iOpacity', { min: 0, max: 1, step: 0.01 });
  const shS = section(pSec, 'Shape', true);
  rslider(shS, 'Min size', 'sizeMin', { min: 0.05, max: 10, log: true, step: 0.01, title: 'voxel units' });
  rslider(shS, 'Max size', 'sizeMax', { min: 0.05, max: 10, log: true, step: 0.01, title: 'voxel units' });
  rslider(shS, 'Stretch', 'stretch', { min: 1, max: 30, log: true, step: 0.01 });
  const oc = select(shS, 'Orientation', ['none', 'tangent', 'normal'], () => rget('orient') || 'none', rset('orient'));
  rctl.push(oc);
  rslider(shS, 'Angle jitter', 'angleJitter', { min: 0, max: 1, step: 0.01 });
  rslider(shS, 'Position jitter', 'posJitter', { min: 0, max: 4, step: 0.01, title: 'voxel units; 1 = fill exactly one voxel' });
  rslider(shS, 'Edge softness', 'softness', { min: 0, max: 1, step: 0.01 });
  rslider(shS, 'Brush', 'brush', { min: 0, max: 1, step: 0.01 });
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

  const kSec = section(panel, 'Capture', false);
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
  kSec.append(capUI.progress, capUI.label);

  const prSec = section(panel, 'Presets', false);
  buttons(prSec, [
    ['Save JSON', () => downloadJSON({ format: 'mri-particles-preset', version: 1, dataset: app.dsName, global: app.global, camera: app.cam.get(), regions: app.rs }, `mri-preset-${app.dsName || 'none'}.json`)],
    ['Load JSON', async () => {
      try {
        const p = await pickJSONFile();
        if (p) applyPreset(p);
      } catch (e) { alert('Could not read preset: ' + e.message); }
    }],
    ['Reset all', () => {
      if (!confirm('Reset all settings to defaults?')) return;
      clearStored(); app.storedDatasets = {};
      applyPreset({ global: DEFAULT_GLOBAL, camera: DEFAULT_CAMERA, regions: {} }, true);
    }],
  ]);
  prSec.append(h('div', { class: 'hint' }, 'Settings auto-save in this browser. Region settings are keyed by region name.'));
}

function applyPreset(p, resetRegions = false) {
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
  app.datasets = await loadIndex();
  await initUI();
  attachOrbit(canvas, app.cam, markDirty, resetCamera);
  app.interactUntil = 0;
  canvas.addEventListener('pointerdown', () => { app.dragging = true; });
  window.addEventListener('pointerup', () => { if (app.dragging) { app.dragging = false; app.interactUntil = performance.now() + 120; } });
  canvas.addEventListener('wheel', () => { app.interactUntil = performance.now() + 250; }, { passive: true });
  new ResizeObserver(() => { app.dirty = true; }).observe(canvas);
  if (!app.datasets.length) {
    showMsg('No baked datasets found.<br>Run <code>python tools/make_phantom.py</code> or bake a scan into <code>data/&lt;name&gt;/</code> and list it in <code>data/index.json</code>.');
    return;
  }
  const want = app.datasets.find((d) => d.name === stored.lastDataset) ? stored.lastDataset
    : (app.datasets.find((d) => d.name !== 'phantom') || app.datasets[0]).name;
  requestAnimationFrame(frame);
  await selectDataset(want);
}

boot();
