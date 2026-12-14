// "?" help panel: static content, closable with Esc, the close button or a click outside.
import { h } from './ui.js';

export const PACKAGE_URL = 'download/mri-particle-viewer.zip';

const code = (txt) => `<div class="code"><button class="copy" title="Copy to clipboard">Copy</button><pre>${txt}</pre></div>`;

const HTML = `
<h2>MRI particles</h2>
<p>An interactive particle rendering of a head MRI. Each region (scalp, skull, face, neck, CSF, cortex, white matter,
ventricles, deep nuclei, cerebellum, brainstem) is drawn as many small particles whose colour, size, density and
lighting you can change. Regions can also be shown as smooth surfaces, rendered to large PNGs or orbit animations, and
exported as OBJ meshes.</p>

<h3>Controls</h3>
<ul>
<li><b>Drag</b> to orbit, <b>right-drag</b> or <b>Shift-drag</b> to pan, <b>wheel</b> to zoom, <b>double-click</b> to reset the camera.
On a touch screen: one finger orbits, <b>pinch</b> with two fingers to zoom, drag two fingers to pan.</li>
<li><b>Regions</b>: click a row to edit it, Ctrl / Shift-click to edit several at once, the eye toggles visibility.</li>
<li><b>Region properties</b> set particles or surfaces; <b>Lighting</b> adds point lights with shadows;
<b>Capture · export</b> renders PNGs, orbit sequences and OBJ files. Settings are remembered in this browser;
<b>Presets</b> saves them as a file.</li>
</ul>

<h3>Loading your own scan</h3>
<ul>
<li>Use <b>Load your own scan…</b> (in the Dataset section) or drop a folder anywhere on the page. It accepts a folder of
DICOM files for one MRI series (as copied from a CD or download; files often have no extension), a <code>.zip</code> of
that folder, or a <i>baked</i> dataset folder or zip (made by the local bake below or by <b>Save baked dataset</b>).</li>
<li><b>T1-weighted 3-D head scans work best</b> (for example MPRAGE, BRAVO, SPGR / TFE) with slices about 1 mm apart.
Other contrasts and thick slices load, but the regions will be poor. When a folder holds several series, the one with
the most slices is used and you can pick another.</li>
<li><b>Your scan stays on this device.</b> It is read and processed inside this browser tab; nothing is uploaded, and it
is gone when you close the tab (unless you save the baked dataset).</li>
<li>The in-browser region labelling is a <b>quick rule-based approximation</b> (intensity thresholds and geometry), not a
medical segmentation: boundaries of cortex, cerebellum, brainstem and deep nuclei are rough. Not for diagnosis.</li>
<li>Uncompressed, RLE and JPEG-lossless DICOM are read. JPEG 2000, JPEG-LS and lossy JPEG are not; convert them first
(<code>gdcmconv --raw</code>) or use the local bake.</li>
<li><b>Image stacks</b>: a folder (or multi-selection) of ordinary images, one slice per image, also works: PNG, JPEG,
WebP, BMP, or TIFF (greyscale or RGB, 8/16/32-bit, uncompressed, LZW, Deflate or PackBits; multi-page TIFF counts as
a stack). At least 20 images of the same size are needed; they are ordered by file name, numbers counted naturally
(2 before 10). Colour is turned into brightness. 16-bit PNG and TIFF keep their full precision. Images have no size
or orientation, so a small dialog asks for the pixel size, slice spacing, plane, flips, order and inversion, and shows
what goes where before anything is processed.</li>
<li><b>Skip anatomy</b> (a checkbox under Max resolution, also in the image-stack dialog) replaces the head labelling
with five intensity bands (Darkest … Brightest) of everything above an automatic background threshold. Use it for CT,
microscopy, objects, or any scan that is not a head MRI; each band is a separately controllable region.</li>
</ul>

<h3>Better regions with SynthSeg (on your computer)</h3>
<p>SynthSeg is a deep-learning brain segmentation that gives far better brain regions. It runs locally with Python
(CPU is fine, a few minutes per scan). The scan never leaves your computer.</p>
<ol>
<li><a href="${PACKAGE_URL}" download>Download the package</a> and unzip it. It holds the viewer, the Python bake
(<code>bake/</code>) and a README with more detail.</li>
<li>Install Python 3.10 or 3.11, then the bake requirements (from the unzipped folder):
${code('cd mri-particle-viewer\npython -m pip install -r bake/requirements.txt')}</li>
<li>Install SynthSeg in its own virtual environment (TensorFlow 2.15). The SynthSeg repository includes the 1.0 model,
which the bake uses with <code>--v1</code>:
${code('python -m venv synthseg-venv\nsynthseg-venv/Scripts/python -m pip install "tensorflow==2.15.*" nibabel scipy\ngit clone https://github.com/BBillot/SynthSeg')}
On macOS / Linux use <code>synthseg-venv/bin/python</code>.</li>
<li>Bake the DICOM folder once (rule-based labels), run SynthSeg on the result, and bake again with its labels:
${code('python -I bake/bake.py path/to/dicom_folder --name myscan\nsynthseg-venv/Scripts/python bake/run_synthseg.py --i work/myscan/intensity.nii.gz --o work/myscan/synthseg.nii.gz --v1 --cpu --threads 8\npython -I bake/bake.py path/to/dicom_folder --name myscan --labels work/myscan/synthseg.nii.gz --label-scheme freesurfer')}
<code>bake.py path/to/dicom_folder --list</code> shows the series in a folder; add <code>--series N</code> to choose one.</li>
<li>View it: either serve the bundled viewer and pick <i>myscan</i> in the Dataset list,
${code('cd viewer\npython -m http.server 8000')}
then open <code>http://localhost:8000</code>; or drag the folder <code>viewer/data/myscan</code> onto this page.</li>
</ol>

<h3>Download</h3>
<p><a href="${PACKAGE_URL}" download>mri-particle-viewer.zip</a>: viewer (with a synthetic phantom dataset), Python bake
scripts, SynthSeg wrapper and README.</p>
`;

export function initHelp(titleEl) {
  const btn = h('button', { class: 'helpbtn', title: 'Help', 'aria-label': 'Help', 'aria-haspopup': 'dialog' }, '?');
  titleEl.append(btn);
  const card = h('div', { class: 'help-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Help', tabindex: '-1' });
  const close = h('button', { class: 'help-close', title: 'Close (Esc)', 'aria-label': 'Close' }, '×');
  const body = h('div', { class: 'help-body' });
  body.innerHTML = HTML;
  card.append(close, body);
  const overlay = h('div', { id: 'help' }, card);
  document.body.append(overlay);
  const open = () => { overlay.classList.add('on'); card.focus(); };
  const hide = () => { overlay.classList.remove('on'); btn.focus(); };
  btn.addEventListener('click', () => (overlay.classList.contains('on') ? hide() : open()));
  close.addEventListener('click', hide);
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) hide(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && overlay.classList.contains('on')) { e.preventDefault(); hide(); } });
  body.addEventListener('click', async (e) => {
    const b = e.target.closest('button.copy');
    if (!b) return;
    const txt = b.parentElement.querySelector('pre').textContent;
    try { await navigator.clipboard.writeText(txt); b.textContent = 'Copied'; } catch (_) {
      const r = document.createRange(); r.selectNodeContents(b.parentElement.querySelector('pre'));
      const s = getSelection(); s.removeAllRanges(); s.addRange(r); b.textContent = 'Selected';
    }
    setTimeout(() => { b.textContent = 'Copy'; }, 1500);
  });
  return { open, hide, isOpen: () => overlay.classList.contains('on'), el: overlay };
}
