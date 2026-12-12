// UI for "Load your own scan": buttons, drag-and-drop overlay, progress / cancel, series choice and
// "Save baked dataset". All paths (drop, folder picker, file inputs, console test hook) end in
// loadFromBuffers([{name, buffer}]).
import { h, select, checkbox } from './ui.js';
import { entriesFromDrop, filesFromDirectoryHandle, filesFromInput, readFiles, classify, ScanProcessor } from './scanload.js';
import { regionMeta } from './bakecore.js';
import { ZipWriter } from './orbit.js';
import { pickSaveTarget, saveBlob, saveLinks, CANCELLED } from './save.js';

export const RESOLUTIONS = [160, 224, 288];

// hooks: { addDataset(mem) -> Promise, isBusy() -> bool, currentMem() -> mem|null, savePicker() -> bool }
export function initUserScan(parent, hooks) {
  const st = { maxDim: 224, busy: false, series: null, lastKind: null, bands: false, stackParams: null };
  const proc = new ScanProcessor();

  // ---- controls
  const dirInput = h('input', { type: 'file', multiple: true, webkitdirectory: true, style: 'display:none' });
  const fileInput = h('input', { type: 'file', multiple: true, style: 'display:none' });
  const loadBtn = h('button', { class: 'primary', title: 'Choose the folder that holds one DICOM series, an image stack, or a baked dataset folder' }, 'Load your own scan…');
  const filesBtn = h('button', { title: 'Choose a .zip, or the DICOM / image files themselves' }, 'Files / .zip…');
  parent.append(h('div', { class: 'btns' }, loadBtn, filesBtn), dirInput, fileInput);
  const resSel = select(parent, 'Max resolution', RESOLUTIONS.map((r) => [String(r), `${r} voxels`]), () => String(st.maxDim), (v) => {
    st.maxDim = +v;
    reprocessHeld();
  });
  resSel.el.title = 'Largest dimension of the processed volume. 288 is sharper but slower and uses more memory.';
  const bandsCb = checkbox(parent, 'Skip labelling', () => st.bands, (b) => { st.bands = b; reprocessHeld(); });
  bandsCb.el.title = 'Skip anatomical labelling: split everything above a background threshold into five intensity bands instead of head regions. Use it for CT, microscopy or anything that is not a head MRI.';
  bandsCb.el.querySelector('.lbl').textContent = 'Skip anatomy';
  const progress = h('div', { class: 'progress' }, h('div', { class: 'bar' }));
  const bar = progress.firstChild;
  const label = h('div', { class: 'hint scanlabel', role: 'status' });
  const cancelBtn = h('button', { style: 'display:none' }, 'Cancel');
  const seriesRow = h('label', { class: 'row', style: 'display:none' }, h('span', { class: 'lbl' }, 'Series'));
  const seriesSel = h('select');
  seriesRow.append(seriesSel);
  const info = h('div', { class: 'hint' });
  const saveBtn = h('button', { title: 'Save the processed dataset (volume.json + .bin files) as a zip you can drop in again later' }, 'Save baked dataset');
  const saveLinksEl = h('div', { class: 'hint links' });
  const saveRow = h('div', { class: 'btns', style: 'display:none' }, saveBtn);
  parent.append(progress, h('div', { class: 'btns' }, cancelBtn), label, seriesRow, info, saveRow, saveLinksEl,
    h('div', { class: 'hint privacy' }, 'Your scan is processed on this computer and is not uploaded. ',
      'A DICOM folder (T1-weighted head scans work best), a folder of images (one slice each), a .zip of either, or a baked dataset folder. You can also drop it anywhere on the page.'));

  const setProgress = (text, frac) => {
    label.textContent = text;
    label.classList.remove('err');
    progress.style.display = frac == null ? 'none' : 'block';
    if (frac != null) bar.style.width = (100 * Math.max(0, Math.min(1, frac))).toFixed(1) + '%';
  };
  const setError = (text) => { label.textContent = text; label.classList.add('err'); progress.style.display = 'none'; };
  const setBusy = (b) => {
    st.busy = b;
    loadBtn.disabled = filesBtn.disabled = b; seriesSel.disabled = b; saveBtn.disabled = b; resSel.el.querySelector('select').disabled = b;
    bandsCb.el.querySelector('input').disabled = b;
    cancelBtn.style.display = b ? '' : 'none';
  };
  const refreshSave = () => { saveRow.style.display = hooks.currentMem() ? '' : 'none'; };

  cancelBtn.addEventListener('click', () => { proc.cancel(); });

  // ---- series list
  const showSeries = (m) => {
    st.series = m;
    seriesSel.innerHTML = '';
    for (const g of m.groups) {
      const sp = g.spacing ? ` · ${g.spacing.map((x) => (x == null ? '?' : (+x).toFixed(2))).join('×')} mm` : '';
      seriesSel.append(h('option', { value: g.index }, `${g.n} slices · ${g.rows}×${g.cols} · ${g.plane}${sp}${g.ok ? '' : ' (cannot use: ' + g.reason + ')'}`));
    }
    seriesSel.value = String(m.chosen);
    seriesRow.style.display = m.groups.length > 1 ? '' : 'none';
  };
  seriesSel.addEventListener('change', () => reprocess(+seriesSel.value));

  async function reprocess(group) {
    if (st.busy || hooks.isBusy()) return;
    try { await runDicom(null, { maxDim: st.maxDim, group }); } catch (e) { report(e); }
  }
  // settings changed: bake the files still held by the worker again
  function reprocessHeld() {
    if (st.busy || hooks.isBusy()) return;
    if (st.lastKind === 'dicom' && proc.hasFiles === 'dicom') reprocess(st.series ? st.series.chosen : 0);
    else if (st.lastKind === 'images' && proc.hasFiles === 'images' && st.stackParams) runStack(st.stackParams).catch(report);
  }

  function report(e) {
    if (e && e.cancelled) { setProgress('Cancelled.', null); return; }
    setError(e && e.message ? e.message : String(e));
  }

  async function finish(res, kind, t0) {
    setProgress('Preparing the view…', 1);
    const meta = {
      name: 'your-scan', dims: res.dims, spacing_mm: Math.round(res.spacing * 10000) / 10000, orientation: 'LPS',
      intensity: 'intensity.bin', labels: 'labels.bin',
      dirs: { dims: res.dirDims, normal: 'normal.bin', tangent: 'tangent.bin' },
      regions: res.regions || regionMeta(res.counts),
      labelling: res.labelMode === 'bands' ? 'intensity bands (in-browser)' : 'heuristic (in-browser)',
    };
    await hooks.addDataset({ meta, intensity: res.intensity, labels: res.labels, normal: res.normal, tangent: res.tangent });
    const s = res.source, groups = kind === 'dicom' && st.series ? st.series.groups : [];
    const ms = performance.now() - t0;
    info.textContent = (kind === 'images'
      ? `Using ${s.slices} images of ${s.cols}×${s.rows} as ${s.plane} slices (${s.spacing[0]} mm pixels, ${s.spacing[2]} mm apart).`
      : `Using ${s.slices} slices of ${s.rows}×${s.cols} (${s.plane})` +
        (groups.length > 1 ? `, the largest of ${groups.length} series found; pick another above.` : '.')) +
      ` Volume ${res.dims.join('×')} at ${res.spacing.toFixed(2)} mm, processed in ${(ms / 1000).toFixed(1)} s.` +
      (res.warnings.length ? ' Note: ' + res.warnings.join('; ') + '.' : '') +
      (res.labelMode === 'bands' ? ' Regions are intensity bands (anatomical labelling skipped).' : ' Regions are a quick rule-based approximation.');
    setProgress('Done: shown as "Your scan".', null);
    st.lastKind = kind;
    refreshSave();
    return {
      ok: true, kind, dims: res.dims, spacing: res.spacing, dirDims: res.dirDims, ms, workerMs: res.ms, decodeMs: res.decodeMs,
      warnings: res.warnings, log: res.log, debugIso: res.debugIso, affine: res.affine, counts: res.counts.slice(0, 32), source: s,
      regions: meta.regions, labelMode: res.labelMode,
      series: kind === 'dicom' && st.series ? st.series.groups : null, chosen: kind === 'dicom' && st.series ? st.series.chosen : null,
    };
  }
  const onProg = (stage, frac) => setProgress(`${stage}…`, frac);
  async function runDicom(buffers, opts) {
    setBusy(true);
    const t0 = performance.now();
    try {
      const res = await proc.run(buffers, { ...opts, labelMode: st.bands ? 'bands' : 'anatomy' }, onProg, showSeries);
      return await finish(res, 'dicom', t0);
    } finally { setBusy(false); }
  }
  async function runStack(params) {
    setBusy(true);
    const t0 = performance.now();
    try {
      st.stackParams = params;
      const res = await proc.runImages(params, { maxDim: st.maxDim, labelMode: st.bands ? 'bands' : 'anatomy' }, onProg);
      return await finish(res, 'images', t0);
    } finally { setBusy(false); }
  }

  // core entry: list of {name, buffer}; names only identify baked / zip files
  async function loadFromBuffers(list, opts = {}) {
    if (st.busy) throw new Error('Already loading a scan.');
    if (hooks.isBusy()) throw new Error('Wait for the running render to finish first.');
    if (opts.maxDim) { st.maxDim = opts.maxDim; resSel.refresh(); }
    info.textContent = ''; saveLinks(saveLinksEl, null);
    setProgress(`Checking ${list.length} file${list.length === 1 ? '' : 's'}…`, 0);
    let c;
    try { c = await classify(list); } catch (e) { setError(e.message); throw e; }
    if (c.kind === 'baked') {
      setBusy(true);
      try {
        await hooks.addDataset(c.mem);
        seriesRow.style.display = 'none'; st.series = null; st.lastKind = 'baked';
        proc.cancel();   // free files held for a previous DICOM series
        const d = c.mem.meta.dims;
        info.textContent = `Baked dataset ${d.join('×')} at ${c.mem.meta.spacing_mm} mm.`;
        setProgress('Done: shown as "Your scan".', null);
        refreshSave();
        return { ok: true, kind: 'baked', dims: d, spacing: c.mem.meta.spacing_mm };
      } catch (e) { setError(e.message); throw e; } finally { setBusy(false); }
    }
    proc.cancel();
    seriesRow.style.display = 'none'; st.series = null; st.stackParams = null;
    if (c.kind === 'images') {
      try {
        setBusy(true);
        let stack;
        try { stack = await proc.decodeImages(c.buffers, onProg); } finally { setBusy(false); }
        setProgress(`${stack.n} images, ${stack.w}×${stack.h}: set up the geometry.`, null);
        if ('bands' in (opts.stack || {})) { st.bands = !!opts.stack.bands; bandsCb.refresh(); }
        const params = opts.stack || await stackDialog(stack);
        if (!params) { proc.cancel(); setProgress('Cancelled.', null); throw Object.assign(new Error('Cancelled.'), { cancelled: true }); }
        return await runStack(params);
      } catch (e) { report(e); throw e; }
    }
    try {
      return await runDicom(c.buffers, { maxDim: st.maxDim, group: opts.group });
    } catch (e) { report(e); throw e; }
  }

  // ---- image-stack geometry dialog
  function stackDialog(stack) {
    return new Promise((resolve) => {
      const p = st.stackParams || { pixel: 1, spacing: 1, plane: 'axial', reverse: false, flipH: false, flipV: false, invert: false };
      const num = (val) => h('input', { type: 'number', min: '0.001', step: 'any', value: String(val) });
      const cb = (val) => { const e = h('input', { type: 'checkbox' }); e.checked = !!val; return e; };
      const f = {
        pixel: num(p.pixel), spacing: num(p.spacing),
        plane: h('select', {}, ['axial', 'coronal', 'sagittal'].map((x) => h('option', { value: x }, x))),
        reverse: cb(p.reverse), flipH: cb(p.flipH), flipV: cb(p.flipV), invert: cb(p.invert), bands: cb(st.bands),
      };
      f.plane.value = p.plane;
      const row = (lbl, el, title) => h('label', { class: 'row', title: title || '' }, h('span', { class: 'lbl' }, lbl), el);
      const summary = h('div', { class: 'hint' });
      const DIRS = {
        axial: ['patient left', 'the back of the head', 'from the feet towards the top of the head'],
        coronal: ['patient left', 'the feet', 'from the face towards the back of the head'],
        sagittal: ['the back of the head', 'the feet', 'from the left side towards the right side'],
      };
      const OPP = { 'patient left': 'patient right', 'the back of the head': 'the face', 'the feet': 'the top of the head' };
      const read = () => ({
        pixel: +f.pixel.value, spacing: +f.spacing.value, plane: f.plane.value, reverse: f.reverse.checked,
        flipH: f.flipH.checked, flipV: f.flipV.checked, invert: f.invert.checked, bands: f.bands.checked,
      });
      const ok = h('button', { class: 'primary' }, 'Process');
      const upd = () => {
        const q = read(), d = DIRS[q.plane], valid = q.pixel > 0 && q.spacing > 0;
        const right = q.flipH ? OPP[d[0]] : d[0], down = q.flipV ? OPP[d[1]] : d[1];
        const slices = q.reverse ? d[2].replace(/from (.*) towards (.*)/, 'from $2 towards $1') : d[2];
        summary.textContent = valid
          ? `${stack.n} images, ${stack.w}×${stack.h}${stack.bits > 8 ? ` (${stack.bits}-bit)` : ''}. Volume ${(stack.w * q.pixel).toFixed(0)} × ${(stack.h * q.pixel).toFixed(0)} × ${(stack.n * q.spacing).toFixed(0)} mm. ` +
            `Image right = ${right}, image down = ${down}; slices run ${slices}.` +
            (stack.warnings && stack.warnings.length ? ' Note: ' + stack.warnings.join('; ') + '.' : '')
          : 'Pixel size and slice spacing must be positive numbers.';
        ok.disabled = !valid;
      };
      for (const e of Object.values(f)) { e.addEventListener('input', upd); e.addEventListener('change', upd); }
      const done = (val) => { dlg.remove(); window.removeEventListener('keydown', onKey, true); resolve(val); };
      const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); } };
      ok.addEventListener('click', () => { const q = read(); st.bands = q.bands; bandsCb.refresh(); done(q); });
      const cancel = h('button', {}, 'Cancel');
      cancel.addEventListener('click', () => done(null));
      const dlg = h('div', { id: 'stackdlg', class: 'on' }, h('div', { class: 'help-card stack-card', role: 'dialog', 'aria-label': 'Image stack geometry' },
        h('h2', {}, 'Image stack'),
        h('p', { class: 'hint' }, 'Images carry no size or orientation, so tell the viewer how they were taken. The summary updates as you change things.'),
        row('Pixel size (mm)', f.pixel), row('Slice spacing (mm)', f.spacing),
        row('Plane', f.plane, 'Which way the slices were cut through the head'),
        row('Reverse order', f.reverse), row('Flip horizontal', f.flipH), row('Flip vertical', f.flipV),
        row('Invert intensity', f.invert, 'For images where the background is white'),
        row('Skip anatomy', f.bands, 'Use intensity bands instead of head regions. Recommended for anything that is not a head MRI (CT, microscopy, objects)'),
        summary, h('div', { class: 'btns' }, ok, cancel)));
      document.body.append(dlg);
      window.addEventListener('keydown', onKey, true);
      upd();
      ok.focus();
    });
  }

  async function loadFromList(getList) {
    if (st.busy || hooks.isBusy()) { if (hooks.isBusy()) setError('Wait for the running render to finish first.'); return; }
    try {
      setProgress('Reading files…', 0);
      const items = await getList();
      if (!items.length) { setProgress('', null); return; }
      const list = await readFiles(items, (f) => setProgress(`Reading ${items.length} files…`, f));
      await loadFromBuffers(list);
    } catch (e) { if (!label.classList.contains('err')) report(e); }
  }

  // ---- pickers
  loadBtn.addEventListener('click', async () => {
    if (typeof window.showDirectoryPicker === 'function') {
      let dir;
      try { dir = await window.showDirectoryPicker({ id: 'mri-scan', mode: 'read' }); } catch (e) {
        if (e && e.name === 'AbortError') return;
        dirInput.click(); return;
      }
      loadFromList(() => filesFromDirectoryHandle(dir));
    } else dirInput.click();
  });
  filesBtn.addEventListener('click', () => fileInput.click());
  dirInput.addEventListener('change', () => { const l = filesFromInput(dirInput); dirInput.value = ''; loadFromList(async () => l); });
  fileInput.addEventListener('change', () => { const l = filesFromInput(fileInput); fileInput.value = ''; loadFromList(async () => l); });

  // ---- drag and drop anywhere
  const overlay = h('div', { id: 'drop' }, h('div', {},
    h('div', { class: 'drop-title' }, 'Drop your scan'),
    h('div', {}, 'A DICOM folder, a folder of images, a .zip, or a baked dataset folder.'),
    h('div', { class: 'drop-sub' }, 'Processed on this computer; nothing is uploaded.')));
  document.body.append(overlay);
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; overlay.classList.add('on'); });
  window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) overlay.classList.remove('on'); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; overlay.classList.remove('on');
    const get = entriesFromDrop(e.dataTransfer);
    loadFromList(get);
  });

  // ---- save baked dataset
  saveBtn.addEventListener('click', () => saveBaked());
  async function saveBaked() {
    const mem = hooks.currentMem();
    if (!mem) return null;
    const name = 'your-scan-baked.zip';
    saveLinks(saveLinksEl, null);
    const handle = await pickSaveTarget(name, 'ZIP archive', 'application/zip', '.zip', hooks.savePicker());
    if (handle === CANCELLED) { setProgress('Save cancelled.', null); return null; }
    try {
      const m = mem.meta;
      const meta = {
        name: 'your-scan', dims: m.dims, spacing_mm: m.spacing_mm, orientation: 'LPS', intensity: 'intensity.bin', labels: 'labels.bin',
        dirs: { dims: m.dirs.dims, normal: 'normal.bin', tangent: 'tangent.bin' },
        regions: m.regions.map((r) => ({ id: r.id, name: r.name, color: r.color, voxels: r.voxels })),
      };
      const z = new ZipWriter();
      z.add('volume.json', new TextEncoder().encode(JSON.stringify(meta, null, 1)));
      z.add('intensity.bin', mem.intensity); z.add('labels.bin', mem.labels);
      z.add('normal.bin', mem.normal); z.add('tangent.bin', mem.tangent);
      const blob = z.finish();
      const res = await saveBlob(blob, name, 'baked', handle);
      window.__lastBaked = { blob, name, size: blob.size, how: res.how, meta };
      setProgress(res.how === 'file' ? `Saved ${res.name} (${(blob.size / 1048576).toFixed(1)} MB).` : `Download started: ${name} (${(blob.size / 1048576).toFixed(1)} MB).`, null);
      saveLinks(saveLinksEl, res);
      return window.__lastBaked;
    } catch (e) { setError('Saving failed: ' + e.message); return null; }
  }

  return { loadFromBuffers, saveBaked, refreshSave, cancel: () => proc.cancel(), processor: proc };
}
