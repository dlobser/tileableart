// Region isosurfaces: drives the meshing worker (mesher.js), caches one mesh per region,
// debounces rebuilds, discards stale results, and builds OBJ text off the main thread.

export const surfKey = (s) => `${s.winLo}|${(+s.smooth).toFixed(2)}|${s.meshRes}`;   // offset needs no remesh

export class SurfaceManager {
  // onMesh(regionId, mesh) is called whenever a fresh mesh for the current dataset arrives
  constructor(onMesh) {
    this.worker = new Worker(new URL('./mesher.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._onMessage(e.data);
    this.worker.onerror = (e) => console.warn('mesher worker error:', e.message);
    this.onMesh = onMesh;
    this.gen = 0;
    this.seq = 0;
    this.cache = new Map();    // region id -> { key, mesh:{pos,nrm,quads,nv,nq,ms} }
    this.pending = new Map();  // region id -> { key, reqId, name, timer, sent, waiters:[{res,rej}] }
    this.objJobs = new Map();  // reqId -> {res, rej}
    this.lastMs = new Map();   // region name -> last meshing time (ms)
  }

  setVolume(vol, labels) {
    this.gen++;
    for (const p of this.pending.values()) { clearTimeout(p.timer); for (const w of p.waiters) w.rej(new Error('dataset changed')); }
    this.pending.clear();
    this.cache.clear();
    this.worker.postMessage({ type: 'volume', gen: this.gen, dims: vol.dims, labels, intensity: vol.intensity });
  }

  // regions whose display needs a surface get a (debounced) rebuild when their parameters changed
  update(regions, rs) {
    for (const r of regions) {
      const s = rs[r.name];
      if (r.count && s && s.visible && s.display && s.display !== 'particles') this._request(r, s, 250);
    }
  }

  // promise of the mesh for the region's current parameters (built immediately if needed)
  ensure(r, s) {
    const p = this._request(r, s, 0);
    if (!p.key) return Promise.resolve(this.cache.get(r.id).mesh);   // cached and current
    return new Promise((res, rej) => p.waiters.push({ res, rej }));
  }

  meshFor(id) { const c = this.cache.get(id); return c ? c.mesh : null; }
  busyNames() { return [...this.pending.values()].map((p) => p.name); }

  _request(r, s, delay) {
    const key = surfKey(s), id = r.id;
    let p = this.pending.get(id);
    const c = this.cache.get(id);
    if (c && c.key === key) {
      // back to the cached parameters: drop any newer in-flight request
      if (p) { clearTimeout(p.timer); this.pending.delete(id); for (const w of p.waiters) w.res(c.mesh); }
      return { waiters: [] };
    }
    if (p && p.key === key) {
      if (delay === 0 && !p.sent) { clearTimeout(p.timer); this._send(id, p); }
      return p;
    }
    if (p) clearTimeout(p.timer);
    p = { key, thr: s.winLo, smooth: +s.smooth, res: +s.meshRes || 100, reqId: 0, name: r.name, timer: 0, sent: false, waiters: p ? p.waiters : [] };
    this.pending.set(id, p);
    if (delay === 0) this._send(id, p);
    else p.timer = setTimeout(() => this._send(id, p), delay);
    return p;
  }

  _send(id, p) {
    p.timer = 0; p.sent = true; p.reqId = ++this.seq; p.t0 = performance.now();
    this.worker.postMessage({ type: 'mesh', gen: this.gen, reqId: p.reqId, id, thr: p.thr, smooth: p.smooth, res: p.res });
  }

  _onMessage(m) {
    if (m.type === 'mesh' || (m.type === 'error' && m.job === 'mesh')) {
      const p = this.pending.get(m.id);
      if (m.gen !== this.gen || !p || p.reqId !== m.reqId) return;   // stale: a newer request exists
      this.pending.delete(m.id);
      if (m.type === 'error') { console.warn('meshing failed:', m.message); for (const w of p.waiters) w.rej(new Error(m.message)); return; }
      const mesh = { pos: m.pos, nrm: m.nrm, quads: m.quads, nv: m.nv, nq: m.nq, ms: m.ms, msBlur: m.msBlur, grid: m.grid,
        wallMs: performance.now() - p.t0 };
      this.lastMs.set(p.name, m.ms);
      this.onMesh(m.id, { ...mesh, tris: m.tris });
      this.cache.set(m.id, { key: p.key, mesh });
      for (const w of p.waiters) w.res(mesh);
    } else if (m.type === 'obj' || (m.type === 'error' && m.job === 'obj')) {
      const j = this.objJobs.get(m.reqId);
      if (!j) return;
      this.objJobs.delete(m.reqId);
      if (m.type === 'error') j.rej(new Error(m.message)); else j.res({ chunks: m.chunks, ms: m.ms });
    }
  }

  // objects: [{name, mesh, offset (voxels along normals)}] -> {chunks:[Uint8Array], ms}; the worker gets copies so the cache stays intact
  buildOBJ(objects, spacing, header) {
    const reqId = ++this.seq, transfer = [];
    const objs = objects.map(({ name, mesh, offset }) => {
      const o = { name, offset: offset || 0, pos: mesh.pos.slice(), nrm: mesh.nrm.slice(), quads: mesh.quads.slice() };
      transfer.push(o.pos.buffer, o.nrm.buffer, o.quads.buffer);
      return o;
    });
    return new Promise((res, rej) => {
      this.objJobs.set(reqId, { res, rej });
      this.worker.postMessage({ type: 'obj', reqId, objects: objs, spacing, header }, transfer);
    });
  }
}
