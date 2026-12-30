/* Tileable Art: the page. Connects the render engine to the studio, the library and everything around them. */
import { CONFIG, OTHER_TOOLS } from './config.js';
import { IMAGE_COPY, TOOL_CARDS, SAMPLE_PICKS } from './copy.js';
import { Engine, POST_DEFAULTS, BLUR_MODES } from './engine/engine.js';
import { loadGenerators } from './generators/index.js';
import { defaultParams, deepClone, clamp } from './engine/util.js';
import { $, $$, el, toast, debounce, slug } from './ui/dom.js';
import { ParamPanel, shuffledSeeds, mutatedValues } from './ui/controls.js';
import { Viewport } from './ui/viewport.js';
import { Library, Thumbs, THUMB } from './ui/library.js';
import { staticThumb } from './ui/static-thumbs.js';
import { ExportPanel } from './ui/export.js';
import { Unlock } from './ui/unlock.js';
import { CropEditor } from './ui/crop.js';

const DOC_KEY = 'ta-doc';
const HINT_KEY = 'ta-hint';
const CROP_KEY = 'ta-crop';
const KEEP_KEY = 'ta-keep-fx';

const POST_SCHEMA = [
  { type: 'group', label: 'Colour' },
  { id: 'brightness', label: 'Brightness', type: 'range', min: -0.5, max: 0.5, step: 0.01, default: 0 },
  { id: 'contrast', label: 'Contrast', type: 'range', min: 0.5, max: 1.6, step: 0.01, default: 1 },
  { id: 'saturation', label: 'Saturation', type: 'range', min: 0, max: 2, step: 0.01, default: 1 },
  { id: 'hue', label: 'Hue shift', type: 'range', min: -0.5, max: 0.5, step: 0.005, default: 0 },
  { type: 'group', label: 'Levels' },
  { id: 'levelsBlack', label: 'Black point', type: 'range', min: 0, max: 0.9, step: 0.005, default: 0, hint: 'Everything darker than this becomes black' },
  { id: 'levelsWhite', label: 'White point', type: 'range', min: 0.1, max: 1, step: 0.005, default: 1, hint: 'Everything lighter than this becomes white' },
  { id: 'levelsMid', label: 'Midtones', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Lightens (right) or darkens (left) the middle tones, leaving black and white where they are' },
  { type: 'group', label: 'Blur' },
  { id: 'blur', label: 'Blur', type: 'range', min: 0, max: 100, step: 0.5, default: 0, hint: 'Size of the blur. It wraps around the edges of the tile, so it never makes a seam' },
  { id: 'blurMix', label: 'Mix', type: 'range', min: 0, max: 1, step: 0.01, default: 1, hint: 'How much of the blurred layer goes over the sharp original: 0 is all original, 1 is all blurred layer' },
  {
    id: 'blurMode', label: 'Blend', type: 'select', default: 'normal', hint: 'How the blurred layer is combined with the sharp original',
    options: [
      { value: 'normal', label: 'Normal' },
      { value: 'screen', label: 'Glow (screen)' },
      { value: 'multiply', label: 'Darken (multiply)' },
      { value: 'overlay', label: 'Contrast (overlay)' },
      { value: 'sharpen', label: 'Sharpen' },
      { value: 'even', label: 'Even out (high pass)' },
    ],
  },
  { type: 'group', label: 'Depth' },
  { id: 'relief', label: 'Depth shading', type: 'range', min: 0, max: 1, step: 0.01, default: 0, hint: 'Bakes light and shadow from the height map into the colour' },
  { type: 'group', label: 'Normal and height maps' },
  { id: 'bump', label: 'Normal strength', type: 'range', min: 0, max: 5, step: 0.05, default: 1 },
  { id: 'invertHeight', label: 'Invert height', type: 'toggle', default: false },
  { id: 'flipGreen', label: 'DirectX normals', type: 'toggle', default: false, hint: 'Flip the green channel (DirectX and Unreal convention)' },
];

const SOURCE_SCHEMA = [
  { id: 'flatten', label: 'Even out light', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, hint: 'Removes shadows and gradients across the photo, so the repeat is harder to spot' },
  { id: 'flattenRadius', label: 'Light scale', type: 'range', min: 0.05, max: 0.5, step: 0.01, default: 0.25, hint: 'Size of the lighting changes to remove', show: v => v.flatten > 0 },
];

const state = {
  entry: null,          // library entry the texture came from (or null for a shared link)
  name: '',
  baseline: null,       // { params, post } that "Reset" goes back to
  lastImageKey: null,   // last technique used on an image
  render: null,
};

// ------------------------------------------------------------------ parts of the page that need no engine
function buildOtherTools() {
  const feat = $('#tools-featured'), more = $('#tools-more');
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  for (const t of OTHER_TOOLS) {
    if (t.featured) {
      feat.appendChild(el('a', { class: 'frame', href: t.url, target: '_blank', rel: 'noopener', style: t.grad ? `--grad:${t.grad}` : null },
        el('span', { class: 'k', text: t.tag }),
        el('h3', { text: t.name }),
        el('span', { class: 'sub', text: t.desc }),
        el('span', { class: 'tag' }, 'Open', el('i', { text: host(t.url) }))));
    } else {
      more.appendChild(el('a', { href: t.url, target: '_blank', rel: 'noopener' },
        el('b', { text: t.name }), el('small', { text: t.desc })));
    }
  }
}

function pageChrome() {
  $('#year').textContent = String(new Date().getFullYear());
  if (CONFIG.supportUrl) {
    const a = $('#support-link');
    a.href = CONFIG.supportUrl;
    a.textContent = CONFIG.supportLabel;
    a.hidden = false;
  }
  // highlight the section being read
  const links = $$('.site-nav a');
  const targets = links.map(a => document.getElementById(a.getAttribute('href').slice(1))).filter(Boolean);
  let ticking = false;
  const spy = () => {
    ticking = false;
    let current = targets[0];
    for (const t of targets) if (t.getBoundingClientRect().top <= 140) current = t;
    for (const a of links) a.classList.toggle('current', current && a.getAttribute('href') === '#' + current.id);
  };
  window.addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(spy); } }, { passive: true });
  spy();
}

const revealer = 'IntersectionObserver' in window
  ? new IntersectionObserver((items) => { for (const it of items) if (it.isIntersecting) { it.target.classList.add('in'); revealer.unobserve(it.target); } }, { rootMargin: '0px 0px -8% 0px' })
  : null;
function watchReveals() {
  for (const n of $$('.block .intro, .shelf, .frames > *, .tool-cards > *, .faq, .tool-list')) {
    if (n.classList.contains('reveal')) continue;
    n.classList.add('reveal');
    if (revealer) revealer.observe(n); else n.classList.add('in');
  }
}

function fatal(title, message) {
  $('#stage-load').hidden = true;
  $('#stage-need').hidden = true;
  const box = $('#stage-error');
  box.querySelector('h3').textContent = title;
  $('#error-text').textContent = message;
  box.hidden = false;
}

// ------------------------------------------------------------------ shared-link encoding
function encodeState(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodeState(str) {
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))));
}

const HEX = /^#[0-9a-f]{6}$/i;
/** Keep only values that fit the generator's own parameter list (links and saved state are untrusted). */
function cleanParams(def, raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const p of def.params) {
    if (!p.id || !(p.id in raw)) continue;
    const v = raw[p.id];
    if (p.type === 'range' && Number.isFinite(v)) out[p.id] = clamp(v, p.min, p.max);
    else if (p.type === 'seed' && Number.isFinite(v)) out[p.id] = Math.round(clamp(v, -1e9, 1e9));
    else if (p.type === 'toggle' && typeof v === 'boolean') out[p.id] = v;
    else if (p.type === 'color' && typeof v === 'string' && HEX.test(v)) out[p.id] = v;
    else if (p.type === 'select') {
      const ok = (p.options || []).some(o => ((o && typeof o === 'object') ? o.value : o) === v);
      if (ok) out[p.id] = v;
    } else if (p.type === 'gradient' && Array.isArray(v) && v.length >= 1 && v.length <= 24) {
      const stops = v.filter(s => Array.isArray(s) && Number.isFinite(s[0]) && typeof s[1] === 'string' && HEX.test(s[1])).map(s => [clamp(s[0], 0, 1), s[1]]);
      if (stops.length === v.length) out[p.id] = stops;
    }
  }
  return out;
}
function cleanPost(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  const lim = {
    brightness: [-1, 1], contrast: [0, 2], saturation: [0, 2], hue: [-0.5, 0.5], bump: [0, 10], relief: [0, 1],
    levelsBlack: [0, 0.98], levelsWhite: [0.02, 1], levelsMid: [-1, 1], blur: [0, 100], blurMix: [0, 1],
  };
  for (const k in lim) if (Number.isFinite(raw[k])) out[k] = clamp(raw[k], lim[k][0], lim[k][1]);
  for (const k of ['invertHeight', 'flipGreen']) if (typeof raw[k] === 'boolean') out[k] = raw[k];
  if (BLUR_MODES.includes(raw.blurMode)) out.blurMode = raw.blurMode;
  return out;
}

// ------------------------------------------------------------------ the studio
async function start() {
  buildOtherTools();
  pageChrome();
  watchReveals();

  const unlock = new Unlock(CONFIG);
  unlock.init();                             // someone coming back from the checkout hears about it straight away
  const unlockLink = $('#unlock-link');
  unlockLink.hidden = !unlock.active;
  unlockLink.addEventListener('click', (e) => { e.preventDefault(); unlock.showDialog(); });
  const stage = $('#stage'), wb = $('#wb');
  let engine;
  try {
    engine = new Engine($('#view'), { previewSize: CONFIG.previewSize });
  } catch (e) {
    console.error(e);
    fatal('This browser cannot run the studio', 'Tileable Art draws textures with WebGL 2, which this browser or device does not provide. A current version of Chrome, Edge, Firefox or Safari will work.');
    return;
  }
  window.tileable = { engine, state };       // handy in the console

  // -------- panels
  const viewport = new Viewport(engine, stage, { onChange: hud, onInteract: hideHint });

  // On a phone the preview stays under the header while the controls scroll (the 760px rules in style.css). When the
  // screen cannot hold both, as with the on-screen keyboard up or the phone on its side, it scrolls away as it used to.
  if (window.visualViewport) {
    const header = $('.site-header');
    const fit = () => wb.classList.toggle('cramped', visualViewport.height - header.offsetHeight - stage.offsetHeight < 130);
    visualViewport.addEventListener('resize', fit);
    fit();
  }
  const thumbs = new Thumbs(engine);
  const library = new Library(engine, thumbs, {
    techniques: $('#techniques'), rail: $('#lib-rail'), chips: $('#lib-chips'), search: $('#lib-search'), showcase: $('#showcase'),
    onPick: (entry, from) => open(entry, { scroll: from === 'showcase' }),
  });
  const params = new ParamPanel($('#params'), {
    getValues: () => engine.doc.params,
    getDefault: (id) => (state.baseline ? state.baseline.params[id] : undefined),
    onChange: (id, value, opts) => { engine.setParams({ [id]: value }, opts); remember(); },
  });
  const post = new ParamPanel($('#post'), {
    getValues: () => engine.doc.post,
    getDefault: (id) => (state.baseline ? state.baseline.post[id] : undefined),
    onChange: (id, value, opts) => { engine.setPost({ [id]: value }, opts); effectsChanged(); remember(); },
  });
  post.build(POST_SCHEMA);

  // -------- the two tabs over the controls
  const tabs = [[$('#tabbtn-texture'), $('#tab-texture')], [$('#tabbtn-effects'), $('#tab-effects')]];
  function showTab(i, focus = false) {
    tabs.forEach(([btn, panel], k) => {
      btn.setAttribute('aria-selected', String(k === i));
      btn.tabIndex = k === i ? 0 : -1;
      panel.hidden = k !== i;
    });
    $('#controls-scroll').scrollTop = 0;
    if (focus) tabs[i][0].focus();
  }
  tabs.forEach(([btn], i) => btn.addEventListener('click', () => showTab(i)));
  $('#tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const now = tabs.findIndex(([btn]) => btn.getAttribute('aria-selected') === 'true');
    showTab((now + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length, true);
  });

  /** The effects that differ from the ones this texture started with. */
  function changedEffects() {
    const out = {};
    if (!state.baseline || !engine.activeDef) return out;
    const base = state.baseline.post, cur = engine.doc.post;
    for (const k in POST_DEFAULTS) if (cur[k] !== base[k]) out[k] = cur[k];
    return out;
  }
  /** Mark the tab and enable its reset while any effect has been changed. */
  function effectsChanged() {
    const any = Object.keys(changedEffects()).length > 0;
    $('#fx-dot').hidden = !any;
    $('#btn-fx-reset').disabled = !any;
  }
  const keepEffects = $('#fx-keep');
  try { keepEffects.checked = !!localStorage.getItem(KEEP_KEY); } catch { /* private mode */ }
  keepEffects.addEventListener('change', () => {
    try { localStorage.setItem(KEEP_KEY, keepEffects.checked ? '1' : ''); } catch { /* private mode */ }
  });

  const sourcePanel = new ParamPanel($('#src-settings'), {
    getValues: () => engine.source.settings,
    onChange: (id, value, opts) => engine.setSourceSettings({ [id]: value }, opts),
  });
  sourcePanel.build(SOURCE_SCHEMA);
  const exporter = new ExportPanel(engine, $('#export'), {
    config: CONFIG, unlock, getName: exportName,
    onBusy: (busy) => {
      wb.classList.toggle('exporting', busy);
      if (!busy) engine.setParams({}, { interactive: false });      // anything changed meanwhile shows up now
    },
  });

  function exportName() {
    const def = engine.activeDef;
    if (def && def.kind === 'image' && engine.source.has) {
      const base = String(engine.source.name || 'image').replace(/\.[a-z0-9]+$/i, '');
      return `tileableart-${slug(base)}-${slug(def.name)}`;
    }
    return 'tileableart-' + slug(state.name || (def && def.name));
  }

  // -------- header of the controls, HUD and overlays
  function header() {
    const def = engine.activeDef;
    if (!def) return;
    const image = def.kind === 'image';
    const preset = state.entry && state.entry.name !== def.name ? state.entry.name : '';
    $('#gen-name').textContent = image ? def.name : (state.name || def.name);
    $('#gen-kind').textContent = image ? 'From your image' : (state.name && state.name !== def.name ? def.name : (state.entry ? state.entry.category : 'Procedural'));
    $('#gen-desc').textContent = def.description || '';
    $('#bar-name').textContent = image ? def.name + (preset ? ' · ' + preset : '') : (state.name || def.name);
    $('#btn-shuffle').hidden = !def.params.some(p => p.type === 'seed');
    $('#btn-mutate').hidden = !def.params.some(p => p.type === 'range');
  }

  function hud() {
    const r = state.render;
    $('#hud-info').innerHTML = r && engine._display ? `preview <b>${r.size}</b> px${r.quality === 'draft' ? ' · draft' : ''}` : '';
    $('#hud-zoom').innerHTML = engine._display ? `zoom <b>${Math.round(viewport.zoom * 100)}%</b>` : '';
  }

  function hideHint() {
    const h = $('#hud-hint');
    if (h.classList.contains('gone')) return;
    h.classList.add('gone');
    try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private mode */ }
  }
  try { if (localStorage.getItem(HINT_KEY)) $('#hud-hint').classList.add('gone'); } catch { /* private mode */ }

  let busyTimer = 0;
  const progressBox = $('#progress');
  function progress(fraction, label) {
    const done = !(fraction < 1);
    progressBox.hidden = done;
    progressBox.firstElementChild.style.width = (clamp(fraction || 0, 0, 1) * 100).toFixed(1) + '%';
    progressBox.lastElementChild.textContent = done ? '' : (label || '');
  }

  engine.on('doc', () => {
    params.build(engine.activeDef.params);
    post.sync();
    effectsChanged();
    header();
    $('#stage-need').hidden = true;
    $('#stage-error').hidden = true;
  });
  engine.on('needsource', (def) => {
    $('#need-title').textContent = `Drop an image to use ${def.name}`;
    $('#stage-need').hidden = false;
    $('#stage-error').hidden = true;
    hud();
  });
  engine.on('error', (e) => {
    if (!e) { $('#stage-error').hidden = true; return; }
    const box = $('#stage-error');
    box.querySelector('h3').textContent = 'That did not work';
    $('#error-text').textContent = /shader|compile|link/i.test(String(e.message)) ? 'This texture could not be drawn on your graphics card. Try another one.' : String(e.message || e);
    box.hidden = false;
  });
  engine.on('busy', (b) => {
    clearTimeout(busyTimer);
    if (b) busyTimer = setTimeout(() => stage.classList.add('busy'), 220);
    else { stage.classList.remove('busy'); progress(1); }
  });
  engine.on('progress', ({ fraction, label }) => progress(fraction, label));
  engine.on('render', (r) => { state.render = r; hud(); });

  // -------- opening textures
  const baselineOf = (def, p, q) => ({
    params: { ...defaultParams(def), ...deepClone(p || {}) },
    post: { ...POST_DEFAULTS, ...(def.post || {}), ...deepClone(q || {}) },
  });

  async function open(entry, { scroll = false } = {}) {
    const def = entry.def;
    const kept = keepEffects.checked ? changedEffects() : {};      // read before the starting point moves on
    state.entry = entry;
    state.name = entry.name;
    state.baseline = baselineOf(def, entry.preset.params, entry.preset.post);
    if (def.kind === 'image') state.lastImageKey = entry.key;
    library.setCurrent(entry.key);
    if (scroll) $('#studio').scrollIntoView({ behavior: 'smooth', block: 'start' });
    const done = engine.setGenerator(def.id, entry.preset.params || {}, { ...(entry.preset.post || {}), ...kept });
    remember();
    try { await done; } catch (e) { console.error(e); }
  }

  function snapshot() {
    const def = engine.activeDef;
    if (!def) return null;
    const d = engine.doc, base = defaultParams(def), basePost = { ...POST_DEFAULTS, ...(def.post || {}) };
    const p = {}, q = {};
    for (const k in d.params) if (JSON.stringify(d.params[k]) !== JSON.stringify(base[k])) p[k] = d.params[k];
    for (const k in d.post) if (d.post[k] !== basePost[k]) q[k] = d.post[k];
    return { g: d.gen, p, q, n: state.name, k: state.entry ? state.entry.key : undefined };
  }

  const remember = debounce(() => {
    const s = snapshot();
    if (!s) return;
    try { localStorage.setItem(DOC_KEY, JSON.stringify(s)); } catch { /* private mode */ }
  }, 400);

  async function applySnapshot(s) {
    if (!s || typeof s !== 'object') return false;
    const def = engine.def(String(s.g));
    if (!def) return false;
    const p = cleanParams(def, s.p), q = cleanPost(s.q);
    const entry = typeof s.k === 'string' ? library.find(s.k) : null;
    state.entry = entry && entry.def === def && entry.name === s.n ? entry : null;
    state.name = typeof s.n === 'string' && s.n ? s.n.slice(0, 80) : def.name;
    state.baseline = state.entry ? baselineOf(def, state.entry.preset.params, state.entry.preset.post) : baselineOf(def, p, q);
    if (def.kind === 'image' && state.entry) state.lastImageKey = state.entry.key;
    library.setCurrent(state.entry ? state.entry.key : null);
    try { await engine.setGenerator(def.id, p, q); } catch (e) { console.error(e); return false; }
    return true;
  }

  function fromHash() {
    const m = location.hash.match(/^#t=([\w-]+)$/);
    if (!m) return null;
    try { return decodeState(m[1]); } catch { return null; }
  }

  async function firstTexture() {
    const shared = fromHash();
    if (shared && await applySnapshot(shared)) return;
    try {
      const saved = JSON.parse(localStorage.getItem(DOC_KEY) || 'null');
      const def = saved && engine.def(String(saved.g));
      if (def && def.kind !== 'image' && await applySnapshot(saved)) return;
    } catch { /* corrupt or unavailable: start fresh */ }
    for (const [gen, preset] of CONFIG.startWith) {
      const entry = library.lookup(gen, preset);
      if (entry) { await open(entry); return; }
    }
    const any = library.proceduralEntries[0] || library.entries[0];
    if (any) await open(any);
    else fatal('Nothing to show yet', 'No texture generators could be loaded. Reload the page to try again.');
  }

  // -------- buttons in the controls
  $('#btn-shuffle').addEventListener('click', () => {
    engine.setParams(shuffledSeeds(engine.activeDef.params), { interactive: false });
    params.sync();
    remember();
  });
  $('#btn-mutate').addEventListener('click', () => {
    engine.setParams(mutatedValues(engine.activeDef.params, engine.doc.params), { interactive: false });
    params.sync();
    remember();
  });
  $('#btn-reset').addEventListener('click', () => {
    if (!engine.activeDef || !state.baseline) return;
    engine.setParams(deepClone(state.baseline.params), { interactive: false });
    params.sync();
    remember();
  });
  $('#btn-fx-reset').addEventListener('click', () => {
    if (!engine.activeDef || !state.baseline) return;
    engine.setPost(deepClone(state.baseline.post), { interactive: false });
    post.sync();
    effectsChanged();
    remember();
  });

  // -------- view controls
  const segOn = (root, btn) => { for (const b of root.children) b.classList.toggle('on', b === btn); };
  $('#seg-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (!b) return;
    viewport.setMode(b.dataset.mode);
    segOn($('#seg-mode'), b);
  });
  $('#btn-seams').addEventListener('click', (e) => {
    const on = !engine.view.outline;
    engine.setView({ outline: on });
    e.currentTarget.setAttribute('aria-pressed', String(on));
  });
  $('#seg-map').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-map]');
    if (!b) return;
    engine.setView({ map: b.dataset.map });
    segOn($('#seg-map'), b);
    exporter.setMap(b.dataset.map);
  });
  $('#seg-zoom').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-zoom]');
    if (!b) return;
    if (b.dataset.zoom === 'in') viewport.zoomBy(1.35);
    else if (b.dataset.zoom === 'out') viewport.zoomBy(1 / 1.35);
    else viewport.reset();
    hideHint();
  });
  $('#btn-link').addEventListener('click', async () => {
    const s = snapshot();
    if (!s) return;
    const url = location.origin + location.pathname + '#t=' + encodeState(s);
    try { history.replaceState(null, '', url); } catch { /* file: pages */ }
    const image = engine.activeDef.kind === 'image';
    try {
      await navigator.clipboard.writeText(url);
      toast(image ? 'Link copied. It reopens these settings; your image is not part of it.' : 'Link copied. It reopens this exact texture.');
    } catch {
      toast('The link is in the address bar now. Copy it from there.');
    }
  });
  window.addEventListener('hashchange', async () => {
    const shared = fromHash();
    if (shared) await applySnapshot(shared);
  });

  // -------- the image
  const samples = [];       // [{ label, entry }]

  // the crop box: shown on request, and it stays live so the crop can be changed at any time
  const crop = new CropEditor($('#crop-editor'), { onChange: (rect, opts) => engine.setSourceCrop(rect, opts) });
  const cropToggle = $('#crop-toggle');
  const showCrop = (on) => {
    $('#crop-editor').hidden = !on;
    cropToggle.setAttribute('aria-expanded', String(on));
    try { localStorage.setItem(CROP_KEY, on ? '1' : ''); } catch { /* private mode */ }
  };
  cropToggle.addEventListener('click', () => showCrop($('#crop-editor').hidden));
  try { if (localStorage.getItem(CROP_KEY)) showCrop(true); } catch { /* private mode */ }

  function sourceBox() {
    const src = engine.source;
    $('#dropzone').hidden = src.has;
    $('#source').hidden = !src.has;
    $('#src-crop').hidden = !src.has;
    $('#src-settings').hidden = !src.has;
    $('#techniques-wrap').hidden = !src.has || !library.imageEntries.length;
    $('#samples').hidden = src.has || !samples.length;
    if (!src.has) return;
    const c = $('#src-thumb'), cx = c.getContext('2d'), t = src.thumb;
    const s = Math.min(t.width, t.height);
    cx.clearRect(0, 0, c.width, c.height);
    cx.drawImage(t, (t.width - s) / 2, (t.height - s) / 2, s, s, 0, 0, c.width, c.height);
    $('#src-name').textContent = src.name || 'Your image';
    $('#src-info').textContent = `${src.usedWidth} × ${src.usedHeight}`;
    $('#crop-info').textContent = src.cropped ? `of ${src.fullWidth} × ${src.fullHeight}` : '';
    crop.sync(src);
    sourcePanel.sync();
  }

  const refreshTechniques = debounce(() => library.sourceChanged(), 350);
  engine.on('source', (src) => {
    sourceBox();
    if (src.has) { $('#stage-need').hidden = true; refreshTechniques(); }
  });

  function imageEntry() {
    return (state.lastImageKey && library.find(state.lastImageKey))
      || (CONFIG.imageStart && library.lookup(CONFIG.imageStart))
      || library.imageEntries[0] || null;
  }

  async function loadImage(input, name) {
    if (!library.imageEntries.length) { toast('The image tools did not load. Reload the page and try again.'); return false; }
    try {
      await engine.setSourceImage(input, name);
    } catch (e) {
      console.warn(e);
      toast('That file could not be read as an image. Try a JPG, PNG or WebP.');
      return false;
    }
    if (!engine.activeDef || engine.activeDef.kind !== 'image') {
      const entry = imageEntry();
      if (entry) await open(entry);
    }
    $('#rail-scroll').scrollTop = 0;
    return true;
  }

  async function useSample({ label, entry }) {
    const N = 1024, w = 800, h = 600;
    toast(`Making a sample photo of ${label.toLowerCase()}…`, 1500);
    let img = null;
    try { img = await engine.renderThumb(entry.def.id, entry.preset.params || {}, entry.preset.post || {}, N); } catch (e) { console.warn(e); }
    if (!img) return;
    const full = el('canvas', { width: N, height: N });
    full.getContext('2d').putImageData(img, 0, 0);
    const cv = el('canvas', { width: w, height: h }), cx = cv.getContext('2d');
    cx.drawImage(full, 110, 210, w, h, 0, 0, w, h);
    // uneven light, the way a real photo has it
    const g = cx.createRadialGradient(w * 0.28, h * 0.22, 30, w * 0.5, h * 0.5, w * 0.85);
    g.addColorStop(0, 'rgba(255,250,235,0.20)');
    g.addColorStop(0.45, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,10,0.42)');
    cx.fillStyle = g;
    cx.fillRect(0, 0, w, h);
    await loadImage(cv, `Sample ${label.toLowerCase()}`);
  }

  function buildSamples() {
    samples.length = 0;
    const pool = library.proceduralEntries;
    for (const [label, re] of SAMPLE_PICKS) {
      const entry = pool.find(e => re.test(e.name));
      if (entry && !samples.some(s => s.entry === entry)) samples.push({ label, entry });
      if (samples.length >= 3) break;
    }
    for (const box of [$('#samples'), $('#need-samples')]) {
      box.textContent = '';
      if (!samples.length || !library.imageEntries.length) { box.hidden = true; continue; }
      box.append('No image handy? Try a sample: ');
      samples.forEach((s, i) => {
        if (i) box.append(' · ');
        box.append(el('button', { type: 'button', class: 'link', text: s.label.toLowerCase(), onclick: () => useSample(s) }));
      });
      box.hidden = false;
    }
  }

  $('#file').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) await loadImage(f, f.name);
  });
  $('#src-remove').addEventListener('click', () => engine.clearSource());

  // drop anywhere on the page
  const veil = $('#drop-veil');
  let depth = 0;
  const carriesImage = (e) => !!e.dataTransfer && [...e.dataTransfer.types].some(t => t === 'Files' || t === 'text/uri-list');
  window.addEventListener('dragenter', (e) => { if (carriesImage(e)) { depth++; veil.hidden = false; e.preventDefault(); } });
  window.addEventListener('dragover', (e) => { if (carriesImage(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  window.addEventListener('dragleave', (e) => { if (carriesImage(e)) { depth = Math.max(0, depth - 1); if (!depth) veil.hidden = true; } });
  window.addEventListener('drop', async (e) => {
    if (!carriesImage(e)) return;
    e.preventDefault();
    depth = 0;
    veil.hidden = true;
    const dt = e.dataTransfer;
    const file = [...dt.files].find(f => f.type.startsWith('image/')) || dt.files[0];
    if (file) { await loadImage(file, file.name); return; }
    const url = (dt.getData('text/uri-list') || '').split('\n').find(u => u && !u.startsWith('#'));
    if (!url) return;
    try {
      const res = await fetch(url.trim());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      await loadImage(await res.blob(), url.split('/').pop().split('?')[0] || 'image');
    } catch {
      toast('That site does not allow its images to be read directly. Save the image first, then drop the file here.', 4200);
    }
  });
  window.addEventListener('paste', async (e) => {
    const item = e.clipboardData && [...e.clipboardData.items].find(i => i.kind === 'file' && i.type.startsWith('image/'));
    if (!item) return;
    e.preventDefault();
    await loadImage(item.getAsFile(), 'Pasted image');
  });

  // -------- the cards under the studio
  function openDef(def) {
    const entry = library.entries.find(e => e.def === def);
    if (entry) open(entry, { scroll: true });
  }

  function buildCards() {
    const techniques = $('#how-image'), tools = $('#how-tools');
    techniques.textContent = '';
    tools.textContent = '';
    for (const def of engine.defs.values()) {
      if (def.kind !== 'image') continue;
      const copy = IMAGE_COPY[def.id] || {};
      techniques.appendChild(el('button', { type: 'button', class: 'frame', style: copy.grad ? `--grad:${copy.grad}` : null, onclick: () => openDef(def) },
        el('span', { html: copy.icon || IMAGE_COPY.default.icon }),
        el('span', { class: 'k', text: copy.k || 'Technique' }),
        el('h3', { text: def.name }),
        el('span', { class: 'sub', text: copy.text || def.description || '' }),
        el('span', { class: 'tag' }, 'Try it', el('i', { text: copy.best || '' }))));
    }
    $('#how').hidden = !techniques.children.length;

    const pending = [];
    for (const card of TOOL_CARDS) {
      const entry = library.lookup(card.gen, card.preset);
      if (!entry) continue;
      const tex = el('span', { class: 'tool-tex' });
      tools.appendChild(el('button', { type: 'button', class: 'tool-card', onclick: () => open(entry, { scroll: true }) },
        tex,
        el('span', { class: 'body' },
          el('span', { class: 'k', text: card.k || 'Procedural' }),
          el('h3', { text: card.title || entry.def.name }),
          el('p', { text: card.text || entry.def.description || '' }),
          el('span', { class: 'tag', text: 'Open in the studio' }))));
      // the stored thumbnail when there is one; otherwise the strip is drawn live, further down
      const stored = staticThumb(entry);
      if (stored) {
        tex.style.backgroundColor = stored.color;
        tex.style.backgroundImage = `url("${stored.url}")`;
      } else pending.push({ tex, entry });
    }
    $('#scratch').hidden = !tools.children.length;

    // paint the remaining texture strips once the cards come into view
    if (pending.length && 'IntersectionObserver' in window) {
      const io = new IntersectionObserver(async (items) => {
        if (!items.some(i => i.isIntersecting)) return;
        io.disconnect();
        const cv = el('canvas', { width: THUMB, height: THUMB });
        for (const { tex, entry } of pending) {
          try {
            const img = await engine.renderThumb(entry.def.id, entry.preset.params || {}, entry.preset.post || {}, THUMB);
            if (!img) continue;
            cv.getContext('2d').putImageData(img, 0, 0);
            tex.style.backgroundImage = `url(${cv.toDataURL('image/jpeg', 0.9)})`;
          } catch (e) { console.warn(e); }
        }
      }, { rootMargin: '300px' });
      io.observe(tools);
    }
  }

  // -------- go
  const { failed } = await loadGenerators(engine);
  if (failed.length && !engine.defs.size) {
    fatal('The studio did not load', 'The texture generators could not be loaded. Check your connection and reload the page.');
    return;
  }
  library.build();
  buildSamples();
  buildCards();
  watchReveals();
  sourceBox();
  $('#stage-load').hidden = true;
  await firstTexture();
}

start().catch((e) => {
  console.error(e);
  fatal('Something went wrong', 'The studio could not start. Reload the page to try again.');
});
