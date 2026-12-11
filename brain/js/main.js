// App glue: dataset loading, state, progressive render loop, capture, UI.
import { Renderer } from './renderer.js';
import { OrbitCamera, attachOrbit, DEFAULT_CAMERA } from './camera.js';
import { h, section, slider, select, color, checkbox, buttons } from './ui.js';
import {
  DEFAULT_GLOBAL, regionDefaults, loadStored, storeSoon, clearStored, mergeGlobal, mergeCamera,
  mergeRegion, downloadJSON, pickJSONFile, REGION_KEYS, LM_RESOLUTIONS,
} from './presets.js';
import { MAX_LIGHTS } from './lighting.js';
import { encodePNG } from './png.js';
import { SurfaceManager } from './surfaces.js';
import { pickSaveTarget, saveBlob, saveLinks, CANCELLED } from './save.js';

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
  savePicker: true,       // use showSaveFilePicker when available (tests set false: no native dialogs)
  storedDatasets: stored.datasets || {},
};
window.app = app; // handy for debugging from the console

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
  return { name: meta.name, dims: meta.dims, dirDims: dd, spacing: meta.spacing_mm || 1, intensity, labels, normal, tangent, voxels, voxCount, regions };
}

async function selectDataset(name) {
  const entry = app.datasets.find((d) => d.name === name);
  if (!entry) return;
  showMsg(`Loading <b>${name}</b>…`);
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
    updateLighting();
    app.drawn = app.renderer.renderPass(T, app.pass, sc);
    app.renderer.display(T, null, { exposure: app.global.exposure, background: app.global.background, transparent: false });
    if (app.global.lightOn) app.renderer.lighting.drawGizmos(sc.view, sc.proj, app.global, T.w, T.h);
    app.pass++;
    if (app.lastFrameT) {
      const dt = now - app.lastFrameT;
      if (dt > 0 && dt < 1000) app.fps = app.fps ? app.fps * 0.85 + (1000 / dt) * 0.15 : 1000 / dt;
    }
    app.lastFrameT = now;
  } else {
    app.lastFrameT = 0;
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
function updateLighting() {
  if (!app.global.lightOn || !app.vol) return;
  const ms = app.renderer.lighting.update(app.global, app.vol.regions, app.rs);
  if (ms && lightUI.info) {
    const st = app.renderer.lighting.stats;
    lightUI.info.textContent = `Light map ${st.dims.join('×')} · rebuilt in ${ms.toFixed(1)} ms (CPU submit)`;
  }
}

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

const captureName = (w, hh) => `mri-particles-${app.dsName}-${w}x${hh}-s${app.global.seed}.png`;

async function startCapture() {
  if (app.capture || app.capPicking || !app.vol) return;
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
  updateLighting();
  app.capture = { T, out, k: 0, N: g.capPasses, ppf: 1, last: 0, cancel: false, scene: { ...sceneFor(w / hh), isCapture: true }, transparent: g.capTransparent, handle, name: captureName(w, hh) };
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

// ---------------------------------------------------------------- OBJ export
// surfaces of every visible region (built if missing), one object per region, millimetres
async function exportOBJ() {
  if (!app.vol || app.exporting) return null;
  const regs = app.vol.regions.filter((r) => r.count && app.rs[r.name].visible);
  if (!regs.length) { objUI.label.textContent = 'No visible regions to export'; return null; }
  app.exporting = true; objUI.btn.disabled = true;
  const t0 = performance.now();
  const name = `${app.dsName}_surfaces.obj`;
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
  const objBtns = buttons(kSec, [['Export OBJ (visible regions)', () => exportOBJ(),
    'Surface mesh of every visible region (whatever its Display mode) as one .obj in millimetres']]);
  objUI.btn = objBtns.children[0];
  objUI.label = h('div', { class: 'hint' });
  objUI.links = h('div', { class: 'hint links' });
  kSec.append(objUI.label, objUI.links);

  const prSec = section(panel, 'Presets', false);
  buttons(prSec, [
    ['Save JSON', async () => {
      // same route as PNG / OBJ: native save dialog first (inside the click), download link as fallback
      const name = `mri-preset-${app.dsName || 'none'}.json`;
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
    ['Reset all', () => {
      if (!confirm('Reset all settings to defaults?')) return;
      clearStored(); app.storedDatasets = {};
      applyPreset({ global: DEFAULT_GLOBAL, camera: DEFAULT_CAMERA, regions: {} }, true);
    }],
  ]);
  prUI.label = h('div', { class: 'hint' });
  prUI.links = h('div', { class: 'hint links' });
  prSec.append(prUI.label, prUI.links);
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
  app.surf = new SurfaceManager((id, mesh) => { app.renderer.setMesh(id, mesh); app.dirty = true; setTimeout(refreshMeshInfo, 0); });
  app.datasets = await loadIndex();
  await initUI();
  attachLightDrag();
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
