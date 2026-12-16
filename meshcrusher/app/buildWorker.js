// Module Web Worker: runs the pure-JS pipeline off the main thread.
//
// in:  { id, type: 'preview', seed, parts: [{ id, key, outline, inflate, deform? }] }
//      { id, type: 'full', thing, texture }
//      { id, type: 'drivers', thing }          paint-rule driver values on the meshes of the last
//                                              full build in THIS worker (evalPaintDrivers)
// out: { id, type: 'progress', stage, done, total }
//      { id, type: 'preview', results: [{ id, key, mesh?, info?: { zMin, zMax }, error? }] }
//      (info = depth range of the UNDEFORMED inflation, for the inspector's bend warnings)
//      { id, type: 'result', meshes, lods, image (+ image.normalMap), catchers, stats }
//      { id, type: 'drivers', meshes: [{ [driver]: Float32Array }], vertexCounts }
//      { id, type: 'error', message, stack }
//
// Full builds pass one persistent `cache` object to buildThing (Addendum 2): when only paint /
// touch-ups / AO / dummy planes changed, the pipeline reuses geometry + unwrap. Because the
// cache may hold the very meshes we return, typed arrays are COPIED before being transferred
// (transferring would detach the cached buffers).

let pipelinePromise = null;
function getPipeline() {
  if (!pipelinePromise) {
    pipelinePromise = import('../src/pipeline/index.js').catch((e) => {
      pipelinePromise = null; // allow a retry after the missing module appears
      throw new Error('could not load the pipeline (src/pipeline + teddy/iso/surface): ' + (e && e.message ? e.message : e));
    });
  }
  return pipelinePromise;
}

// Addendum 3 mesh attributes are carried along when the pipeline sets them.
const MESH_KEYS = ['positions', 'indices', 'normals', 'uvs', 'colors', 'partIds', 'ao', 'aoColor', 'tangents', 'vcolors'];
const cache = {}; // lives as long as this worker (a cancelled build terminates the worker -> fresh cache)
let lastMeshes = null; // meshes of the last full build (private to this worker), for 'drivers'

function packMesh(m, transfer, copy) {
  const out = { name: m.name || '' };
  for (const k of MESH_KEYS) {
    const a = m[k];
    if (a && ArrayBuffer.isView(a)) {
      const b = copy ? a.slice() : a;
      out[k] = b;
      transfer.add(b.buffer);
    }
  }
  return out;
}

function packImage(img, transfer) {
  if (!img || !img.data || !img.width || !img.height) return null;
  const src = img.data instanceof Uint8ClampedArray ? img.data : new Uint8ClampedArray(img.data);
  const data = src.slice();
  transfer.add(data.buffer);
  return { width: img.width, height: img.height, data };
}

// ---- preview: flat inflation cache -------------------------------------------------------------
// Dragging a bend / twist / flare slider changes only part.deform. The flat inflation (the slow
// part) is cached per (seed, id, outline, inflate) and the deform is re-applied to a copy, which is
// exactly what teddy.inflatePart does (inflateOutline, then applyDeform), so the result is
// identical to buildPreviewParts and a bend drag never re-inflates.
const flatCache = new Map(); // key -> { mesh, zMin, zMax }   (insertion order = LRU)
const FLAT_MAX = 48;
let teddyPromise = null;
const getTeddy = () => (teddyPromise || (teddyPromise = import('../src/teddy/index.js').catch((e) => { teddyPromise = null; throw e; })));

function previewParts(P, T, seed, parts) {
  return parts.map((p) => {
    const fkey = JSON.stringify([seed, p.id, p.outline, p.inflate]);
    let flat = flatCache.get(fkey);
    if (flat) { flatCache.delete(fkey); flatCache.set(fkey, flat); }
    else {
      const r = P.buildPreviewParts(seed, [{ id: p.id, outline: p.outline, inflate: p.inflate }])[0];
      if (!r || !r.mesh) return { id: p.id, error: (r && r.error) || 'inflation failed' };
      let zMin = Infinity, zMax = -Infinity;
      const Q = r.mesh.positions;
      for (let i = 2; i < Q.length; i += 3) { if (Q[i] < zMin) zMin = Q[i]; if (Q[i] > zMax) zMax = Q[i]; }
      flat = { mesh: r.mesh, zMin, zMax };
      flatCache.set(fkey, flat);
      while (flatCache.size > FLAT_MAX) flatCache.delete(flatCache.keys().next().value);
    }
    const info = { zMin: flat.zMin, zMax: flat.zMax };
    if (!T.hasDeform(p.deform)) return { id: p.id, mesh: flat.mesh, info, shared: true };
    try {
      const m = { positions: flat.mesh.positions.slice(), indices: flat.mesh.indices };
      T.applyDeform(m, p.deform);
      return { id: p.id, mesh: m, info, shared: true }; // indices are the cached ones: copy on send
    } catch (e) {
      return { id: p.id, error: 'deform failed: ' + (e && e.message ? e.message : e) };
    }
  });
}

// ---- outline.tension workaround ---------------------------------------------------------------
// The contract's resolveOutline honours outline.tension, but a pipeline whose normalizeThing drops
// unknown outline fields would build every outline fully rounded. Detect that once; if so, bake
// the tension into the outline (dense resolved points, then a plain smooth outline through them).
let tensionCheck = null;
async function fixTension(P, thing) {
  if (tensionCheck === null) {
    try {
      const t = P.normalizeThing({ parts: [{ outline: { points: [[0, 0], [1, 0], [0, 1]], tension: 0.5 } }] });
      tensionCheck = t.parts[0].outline.tension === 0.5 ? 'kept' : 'dropped';
    } catch { tensionCheck = 'kept'; }
  }
  if (tensionCheck === 'kept' || !thing || !Array.isArray(thing.parts)) return thing;
  if (!thing.parts.some((p) => p && p.outline && typeof p.outline.tension === 'number' && p.outline.tension !== 1)) return thing;
  let teddy = null;
  try { teddy = await import('../src/teddy/index.js'); } catch { return thing; }
  if (typeof teddy.resolveOutline !== 'function') return thing;
  return {
    ...thing,
    parts: thing.parts.map((p) => {
      const o = p && p.outline;
      if (!o || typeof o.tension !== 'number' || o.tension === 1 || o.smooth === false) return p;
      const eL = Math.max(0.002, ((p.inflate && p.inflate.edgeLen) || 0.03) * 0.5);
      const pts = teddy.resolveOutline(o, { edgeLen: eL, jitter: 0 });
      return { ...p, outline: { points: pts, smooth: true, sharp: [] } };
    }),
  };
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  const id = msg.id;
  try {
    const P = await getPipeline();
    if (msg.type === 'preview') {
      let T = null;
      try { T = await getTeddy(); } catch { T = null; }
      const results = T && typeof T.applyDeform === 'function'
        ? previewParts(P, T, msg.seed, msg.parts || [])
        : P.buildPreviewParts(msg.seed, msg.parts || []);
      const transfer = new Set();
      const keyOf = new Map((msg.parts || []).map((p) => [p.id, p.key]));
      // cached meshes (shared) are copied before their buffers are transferred
      const out = results.map((r) => (r.mesh
        ? { id: r.id, key: keyOf.get(r.id), mesh: packMesh(r.mesh, transfer, !!r.shared), info: r.info || null }
        : { id: r.id, key: keyOf.get(r.id), error: r.error }));
      self.postMessage({ id, type: 'preview', results: out }, [...transfer]);
    } else if (msg.type === 'full') {
      const thing = await fixTension(P, msg.thing);
      const r = P.buildThing(thing, {
        texture: msg.texture !== false,
        cache,
        onProgress: (p) => self.postMessage({ id, type: 'progress', ...p }),
      });
      lastMeshes = r.meshes || null;
      const transfer = new Set();
      const meshes = (r.meshes || []).map((m) => packMesh(m, transfer, true));
      const catchers = (Array.isArray(r.catchers) ? r.catchers : []).map((m) => packMesh(m, transfer, true));
      const lods = Array.isArray(r.lods) ? r.lods.map((set) => (Array.isArray(set) ? set.filter(Boolean).map((m) => packMesh(m, transfer, true)) : [])) : null;
      let image = null;
      if (r.image) {
        image = packImage(r.image, transfer);
        if (image && r.image.paintMeta) image.paintMeta = r.image.paintMeta; // read by paintTouchups (fast touch-up path)
        const nm = packImage(r.image.normalMap, transfer);
        if (image && nm) image.normalMap = nm;
      }
      self.postMessage({ id, type: 'result', meshes, lods, image, catchers, stats: r.stats }, [...transfer]);
    } else if (msg.type === 'drivers') {
      const paint = await import('../src/surface/paint.js');
      if (typeof paint.evalPaintDrivers !== 'function') throw new Error('the painter has no evalPaintDrivers() yet');
      if (!lastMeshes || !lastMeshes.length) throw new Error('no full build in this worker yet — build first (B)');
      const thing = P.normalizeThing(msg.thing);
      const res = paint.evalPaintDrivers(lastMeshes, thing) || [];
      const transfer = new Set();
      const meshes = (Array.isArray(res) ? res : []).map((o) => {
        const out = {};
        for (const [k, a] of Object.entries(o || {})) {
          if (a && ArrayBuffer.isView(a)) { const b = Float32Array.from(a); out[k] = b; transfer.add(b.buffer); }
        }
        return out;
      });
      self.postMessage({ id, type: 'drivers', meshes, vertexCounts: lastMeshes.map((m) => m.positions.length / 3) }, [...transfer]);
    } else {
      throw new Error('unknown message type ' + msg.type);
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: err && err.message ? err.message : String(err), stack: err && err.stack ? String(err.stack) : '' });
  }
};
