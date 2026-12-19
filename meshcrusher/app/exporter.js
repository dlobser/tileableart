// Export a full-build result: GLB / OBJ+MTL / PNG (+ <name>_normal.png) / Thing JSON, either
// downloaded or sent to the server (Unity project or out/). Uses src/surface/export.js + png.js
// (loaded on demand).
//
// Addendum 3: exportGLB(meshes, image, { name, catchers, lods, vertexColors }) — the levels of
// detail become <group>_LOD1, _LOD2 … nodes and settings.vertexColors chooses COLOR_0.

import { loadOptional, downloadBlob, sanitizeName, log } from './util.js';
import * as api from './api.js';

async function surface() {
  const [exp, png] = await Promise.all([
    loadOptional('../src/surface/export.js', 'src/surface/export.js'),
    loadOptional('../src/surface/png.js', 'src/surface/png.js'),
  ]);
  if (!exp || typeof exp.exportGLB !== 'function') throw new Error('src/surface/export.js (exportGLB) is not available');
  return { exp, png };
}

const FALLBACK_IMAGE = () => ({ width: 4, height: 4, data: new Uint8ClampedArray(64).fill(200) });

const aoInTexture = (thing) => !!(thing && thing.settings && thing.settings.ao && thing.settings.ao.intoTexture);
const vcMode = (thing) => {
  const v = thing && thing.settings && thing.settings.vertexColors;
  return v === 'paint' || v === 'none' ? v : 'ao';
};
const VC_LABEL = { ao: 'occlusion', paint: 'painted colour × occlusion', none: 'none' };
const tris = (list) => (list || []).reduce((a, m) => a + (m && m.indices ? m.indices.length / 3 : 0), 0);
const kTris = (n) => (n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
/** Parts hidden with the outliner's eye (the build leaves them out, so the export does too). */
const hiddenCount = (thing) => ((thing && thing.parts) || []).filter((p) => p && p.hidden).length;

/** What an export contains beyond the textured meshes (for the status line). */
export function exportExtras(result, thing = null) {
  const meshes = (result && result.meshes) || [];
  const catchers = (result && result.catchers) || [];
  const lods = (result && Array.isArray(result.lods) ? result.lods : []).filter((s) => Array.isArray(s) && s.length);
  const ao = meshes.some((m) => m && ((m.ao && m.ao.length) || (m.aoColor && m.aoColor.length)));
  const parts = [];
  parts.push(lods.length
    ? `${lods.length + 1} LODs (${[tris(meshes), ...lods.map(tris)].map(kTris).join(' / ')} tris)`
    : `${kTris(tris(meshes))} tris, no LODs`);
  const mode = vcMode(thing);
  if (mode === 'none') parts.push('vertex colours: none');
  else if (mode === 'ao' && aoInTexture(thing)) parts.push('AO baked into the texture (no COLOR_0)');
  else parts.push(`vertex colours: ${VC_LABEL[mode]}${mode === 'paint' ? ' (GLB material is texture-less by design; the PNG is still written)' : ao ? '' : ' (no AO in this build)'}`);
  parts.push(result && result.image && result.image.normalMap ? 'normal map: yes' : 'normal map: no');
  if (catchers.length) parts.push(`${catchers.length} shadow catcher${catchers.length > 1 ? 's' : ''} (${catchers.map((c) => c.name).join(', ')})`);
  const nHidden = hiddenCount(thing);
  if (nHidden) parts.push(`${nHidden} hidden part${nHidden > 1 ? 's' : ''} left out`);
  return parts.join(' · ');
}

/** result: { meshes, lods?, image, catchers? } from the build worker. Dummy planes are never exported; shadow catchers are. */
export async function makeFiles(result, thing, { obj = false } = {}) {
  const { exp, png } = await surface();
  const name = sanitizeName(thing.name);
  const meshes = result.meshes || [];
  if (!meshes.length) {
    const n = hiddenCount(thing);
    throw new Error(n && n === (thing.parts || []).length ? 'nothing to export: every part is hidden (Alt+H shows all)' : 'the build produced no meshes');
  }
  const image = result.image || null;
  const catchers = Array.isArray(result.catchers) ? result.catchers : [];
  const lods = Array.isArray(result.lods) ? result.lods.filter((s) => Array.isArray(s) && s.length) : [];
  const files = {};
  // ao:false when the AO is already multiplied into the texture (else Unity would darken twice; older exporters)
  files[name + '.glb'] = exp.exportGLB(meshes, image || FALLBACK_IMAGE(), {
    name, catchers, ao: !aoInTexture(thing), lods, vertexColors: vcMode(thing),
  });
  if (image) {
    if (!png || typeof png.encodePNG !== 'function') log('src/surface/png.js unavailable: PNG not written', 'warn');
    else {
      files[name + '.png'] = png.encodePNG(image);
      const nm = image.normalMap;
      if (nm && nm.data && nm.width && nm.height) files[name + '_normal.png'] = png.encodePNG(nm);
    }
  }
  if (obj) {
    if (typeof exp.exportOBJ !== 'function') throw new Error('exportOBJ is not available');
    const o = exp.exportOBJ(meshes, { name });
    files[name + '.obj'] = o.obj;
    files[name + '.mtl'] = o.mtl;
  }
  files[name + '.json'] = JSON.stringify(thing, null, 2);
  return { name, files };
}

export async function exportToServer(result, thing, target = 'unity') {
  const { name, files } = await makeFiles(result, thing);
  const written = [];
  for (const [file, bytes] of Object.entries(files)) {
    const r = await api.exportFile(name, file, bytes, target);
    written.push(r && r.path ? r.path : file);
  }
  return { name, written };
}

export async function downloadGLB(result, thing) {
  const { name, files } = await makeFiles(result, thing);
  downloadBlob(files[name + '.glb'], name + '.glb', 'model/gltf-binary');
  if (files[name + '_normal.png']) downloadBlob(files[name + '_normal.png'], name + '_normal.png', 'image/png');
}

export async function downloadOBJ(result, thing) {
  const { name, files } = await makeFiles(result, thing, { obj: true });
  downloadBlob(files[name + '.obj'], name + '.obj', 'text/plain');
  downloadBlob(files[name + '.mtl'], name + '.mtl', 'text/plain');
  if (files[name + '.png']) downloadBlob(files[name + '.png'], name + '.png', 'image/png');
  if (files[name + '_normal.png']) downloadBlob(files[name + '_normal.png'], name + '_normal.png', 'image/png');
}
