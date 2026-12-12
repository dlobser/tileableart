// Defaults, persistence (localStorage + JSON file) for global / camera / region settings.
import { DEFAULT_CAMERA } from './camera.js';
import { saveBlob } from './save.js';
import { defaultLights, MAX_LIGHTS } from './lighting.js';

const LS_KEY = 'mriParticles.v1';
export const DEFAULT_TOTAL = 1.5e6;

export const DEFAULT_GLOBAL = {
  blend: 'add', background: '#000000', exposure: 1.8, sizeMul: 1.0, countMul: 1.0,
  seed: 1, fovDeg: 35, previewPasses: 32, dragQuality: 0.3, cooldown: 0,
  clipNear: 0, clipFar: 1, dofFocus: 0.5, dofRange: 0.3, dofBlur: 0, showFocus: false,
  capW: 3840, capH: 2160, capPasses: 128, capTransparent: false, capLockAspect: false,
  // point lights (off by default: with lightOn false the image is exactly the unlit one)
  lightOn: false, ambient: 0.12, headlight: 0.3, absScale: 1, scatter: 0.3, scatterWidth: 40, lmRes: 96, shadowHidden: false,
  lights: defaultLights(),
  // orbit image sequence (pivot X/Y/Z in mm, world axes as for the lights)
  orbPivot: 'target', orbPX: 0, orbPY: 0, orbPZ: 0, orbAxis: 'vertical', orbTotal: 360, orbFrames: 120, orbFps: 30,
  orbLoop: true, orbEase: 'linear', orbReseed: false, orbLightsFollow: false,
};
export const LM_RESOLUTIONS = [64, 96, 128, 160];

export const REGION_KEYS = ['visible', 'count', 'color', 'color2', 'colorMix', 'colorVar', 'opacity', 'winLo', 'winHi',
  'iDensity', 'iSize', 'iOpacity', 'sizeMin', 'sizeMax', 'stretch', 'orient', 'angleJitter', 'posJitter', 'softness', 'brush',
  'display', 'surfColor', 'smooth', 'meshRes', 'offset', 'absorb'];
export const DISPLAY_MODES = ['particles', 'surface', 'both'];

function lighten(hex, f) {
  const v = parseInt(hex.slice(1), 16);
  const c = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((x) => Math.round(x + (255 - x) * f));
  return '#' + c.map((x) => x.toString(16).padStart(2, '0')).join('');
}

// Per-name look tweaks applied on top of the generic defaults.
const NAMED = {
  // tuned on the ~1 mm real scan (longer paths in voxels than the 128^3 phantom)
  // absorb: light absorption for point-light shadows (1 = e^-3 through ~100 mm at full density)
  scalp: { opacity: 0.006, share: 0.6, iDensity: 0.3, absorb: 1.2 },
  skull: { visible: false, winLo: 0, iDensity: 0, iOpacity: 0, iSize: 0, opacity: 0.008, share: 0.4, absorb: 4 },
  face: { opacity: 0.007, share: 0.6, absorb: 1.2 },
  neck: { opacity: 0.004, share: 0.4, absorb: 1.2 },
  csf: { opacity: 0.004, share: 0.5, winLo: 0, iDensity: 0, iOpacity: 0, absorb: 0.15 },
  cortex: { opacity: 0.014, share: 1.4, absorb: 1 },
  'white matter': { opacity: 0.005, share: 1.0, absorb: 1 },
  ventricles: { opacity: 0.05, share: 3.0, winLo: 0, iDensity: 0, iOpacity: 0, absorb: 0.1 },
  'deep nuclei': { opacity: 0.03, share: 3.0, absorb: 1 },
  cerebellum: { opacity: 0.015, share: 1.6, absorb: 1 },
  brainstem: { opacity: 0.02, share: 2.0, absorb: 1 },
};

// region: {id,name,color,voxels,stats:{p02,p50,p98}} -> default settings
export function regionDefaults(region, allRegions) {
  const key = region.name.toLowerCase();
  const nm = NAMED[key] || {};
  const st = region.stats || { p02: 10, p50: 120, p98: 240 };
  const dark = st.p50 < 35;
  const d = {
    visible: true, count: 0, color: region.color || '#cccccc', color2: lighten(region.color || '#cccccc', 0.7),
    colorMix: 0.5, colorVar: 0.15, opacity: 0.01,
    winLo: dark ? 0 : Math.max(0, Math.round(st.p02 * 0.8)), winHi: Math.max(1, Math.min(255, Math.round(st.p98))),
    iDensity: dark ? 0 : 0.5, iSize: 0, iOpacity: dark ? 0 : 0.5,
    sizeMin: 0.6, sizeMax: 1.4, stretch: 1, orient: 'none', angleJitter: 0.1, posJitter: 1,
    softness: 0.6, brush: 0,
    // isosurface: Window low is the iso threshold, smooth = blur sigma (voxels), meshRes = cell size as % of
    // the voxel grid, offset = displacement along normals (voxels, + outward)
    display: 'particles', surfColor: region.color || '#cccccc', smooth: 1, meshRes: 100, offset: 0,
    absorb: 1,
  };
  for (const k of REGION_KEYS) if (k in nm) d[k] = nm[k];
  // counts split by voxel count with per-name weighting; small regions get a floor
  const w = (r) => (r.voxels || 0) * ((NAMED[r.name.toLowerCase()] || {}).share || 1);
  const tot = allRegions.reduce((a, r) => a + w(r), 0) || 1;
  d.count = Math.round(Math.max(20000, Math.min(4e6, DEFAULT_TOTAL * w(region) / tot)));
  if (!region.voxels) d.count = 0;
  return d;
}

export function loadStored() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (_) { return {}; }
}

let saveTimer = 0;
export function storeSoon(state) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (_) { /* quota */ }
  }, 300);
}

export function clearStored() { localStorage.removeItem(LS_KEY); }

export function mergeGlobal(src) {
  const g = { ...DEFAULT_GLOBAL };
  if (src) for (const k of Object.keys(DEFAULT_GLOBAL)) if (k in src && typeof src[k] === typeof g[k]) g[k] = src[k];
  if (!LM_RESOLUTIONS.includes(g.lmRes)) g.lmRes = DEFAULT_GLOBAL.lmRes;
  const lim = { ambient: [0, 1], headlight: [0, 1], absScale: [0.01, 10], scatter: [0, 1], scatterWidth: [5, 80],
    orbPX: [-1000, 1000], orbPY: [-1000, 1000], orbPZ: [-1000, 1000], orbTotal: [-36000, 36000], orbFrames: [1, 100000], orbFps: [1, 240] };
  for (const [k, [lo, hi]] of Object.entries(lim)) g[k] = Number.isFinite(g[k]) ? Math.min(hi, Math.max(lo, g[k])) : DEFAULT_GLOBAL[k];
  g.orbFrames = Math.round(g.orbFrames);
  if (!['target', 'centre', 'custom'].includes(g.orbPivot)) g.orbPivot = DEFAULT_GLOBAL.orbPivot;
  if (!['vertical', 'up', 'right'].includes(g.orbAxis)) g.orbAxis = DEFAULT_GLOBAL.orbAxis;
  if (!['linear', 'inout'].includes(g.orbEase)) g.orbEase = DEFAULT_GLOBAL.orbEase;
  g.lights = mergeLights(src && src.lights);   // always a fresh copy (never share DEFAULT_GLOBAL.lights)
  return g;
}

export function mergeLights(src) {
  const def = defaultLights();
  return def.map((d, i) => {
    const s = Array.isArray(src) ? src[i] : null, l = { ...d };
    if (s && typeof s === 'object') for (const k of Object.keys(d)) if (k in s && typeof s[k] === typeof d[k]) l[k] = s[k];
    if (!/^#[0-9a-f]{6}$/i.test(l.color)) l.color = d.color;
    // same ranges as the Lighting panel sliders
    const lim = { intensity: [0.01, 1000], x: [-400, 400], y: [-400, 400], z: [-400, 400], radius: [1, 100] };
    for (const [k, [lo, hi]] of Object.entries(lim)) l[k] = Number.isFinite(l[k]) ? Math.min(hi, Math.max(lo, l[k])) : d[k];
    return l;
  }).slice(0, MAX_LIGHTS);
}

export function mergeCamera(src) {
  const c = { ...DEFAULT_CAMERA, target: [...DEFAULT_CAMERA.target] };
  if (src && typeof src.yaw === 'number') Object.assign(c, src, { target: [...(src.target || [0, 0, 0])] });
  return c;
}

export function mergeRegion(defaults, src) {
  const r = { ...defaults };
  if (src) for (const k of REGION_KEYS) if (k in src && typeof src[k] === typeof r[k]) r[k] = src[k];
  // presets from before surfColor existed: the surface took the particle colour
  if (src && !('surfColor' in src) && typeof src.color === 'string') r.surfColor = src.color;
  if (!DISPLAY_MODES.includes(r.display)) r.display = 'particles';
  if (!/^#[0-9a-f]{6}$/i.test(r.surfColor)) r.surfColor = defaults.color || '#cccccc';
  const num = (k, def, lo, hi) => { r[k] = Number.isFinite(r[k]) ? Math.max(lo, Math.min(hi, r[k])) : def; };
  num('smooth', 1, 0, 5);
  num('meshRes', 100, 20, 200);
  num('offset', 0, -3, 3);
  num('absorb', defaults.absorb ?? 1, 0, 5);
  return r;
}

export function downloadJSON(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' });
  return saveBlob(blob, filename, 'json');
}

export function pickJSONFile() {
  return new Promise((resolve, reject) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = () => {
      const f = inp.files[0];
      if (!f) return resolve(null);
      f.text().then((t) => resolve(JSON.parse(t))).catch(reject);
    };
    inp.click();
  });
}
