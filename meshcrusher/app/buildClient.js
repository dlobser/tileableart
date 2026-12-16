// Talks to buildWorker.js. Two independent lanes ('preview' and 'full'), each with its own
// worker so a slow full build never blocks the fast per-part preview.
//
//   client.run('full', { type:'full', thing, texture }, { cancelPrevious: true, onProgress })
//     -> Promise<result>; rejects with err.cancelled = true when superseded.

export class BuildClient {
  constructor() {
    this.lanes = {};
    this.seq = 0;
  }

  _lane(kind) {
    let lane = this.lanes[kind];
    if (!lane || !lane.worker) {
      const worker = new Worker(new URL('./buildWorker.js', import.meta.url), { type: 'module' });
      lane = { worker, pending: null };
      worker.onmessage = (e) => this._onMessage(kind, e.data);
      worker.onerror = (e) => {
        e.preventDefault?.();
        const p = lane.pending;
        lane.pending = null;
        this._kill(kind);
        if (p) p.reject(new Error('build worker crashed: ' + (e.message || 'unknown error (see console)')));
      };
      this.lanes[kind] = lane;
    }
    return lane;
  }

  _kill(kind) {
    const lane = this.lanes[kind];
    if (lane && lane.worker) { try { lane.worker.terminate(); } catch { /* ignore */ } }
    if (lane) lane.worker = null;
  }

  _onMessage(kind, msg) {
    const lane = this.lanes[kind];
    const p = lane && lane.pending;
    if (!p || !msg || msg.id !== p.id) return; // stale
    if (msg.type === 'progress') { try { p.onProgress && p.onProgress(msg); } catch { /* ignore */ } return; }
    lane.pending = null;
    if (msg.type === 'error') {
      const err = new Error(msg.message);
      err.workerStack = msg.stack;
      p.reject(err);
    } else p.resolve(msg);
  }

  busy(kind) { return !!(this.lanes[kind] && this.lanes[kind].pending); }

  /** Cancel whatever is running in a lane (terminates the worker; it is re-spawned on demand). */
  cancel(kind) {
    const lane = this.lanes[kind];
    if (!lane || !lane.pending) return;
    const p = lane.pending;
    lane.pending = null;
    this._kill(kind);
    const err = new Error('cancelled');
    err.cancelled = true;
    p.reject(err);
  }

  run(kind, msg, { cancelPrevious = true, onProgress } = {}) {
    const existing = this.lanes[kind] && this.lanes[kind].pending;
    if (existing) {
      if (!cancelPrevious) return Promise.reject(Object.assign(new Error('busy'), { busy: true }));
      this.cancel(kind);
    }
    const lane = this._lane(kind);
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      lane.pending = { id, resolve, reject, onProgress };
      try {
        lane.worker.postMessage({ ...msg, id });
      } catch (e) {
        lane.pending = null;
        reject(e);
      }
    });
  }

  dispose() { for (const k of Object.keys(this.lanes)) { this.cancel(k); this._kill(k); } }
}
