// Constrained Delaunay triangulation of a simple polygon: robust ear clipping, then Lawson
// edge flips of interior edges, then optional incremental insertion of interior (Steiner)
// points with Delaunay legalisation. Polygon boundary edges are never flipped (they have no
// neighbour), so the result is a CDT of the polygon.
import { orient2, inCircle } from './geom.js';

/** Ear clipping of the CCW simple polygon formed by vertices 0..n-1. Returns flat [a,b,c,...]. */
function earClip(x, y, n) {
  const tris = [];
  if (n < 3) return tris;
  if (n === 3) return [0, 1, 2];
  const prev = new Int32Array(n), next = new Int32Array(n), removed = new Uint8Array(n);
  for (let i = 0; i < n; i++) { prev[i] = (i - 1 + n) % n; next[i] = (i + 1) % n; }
  // point grid
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    if (x[i] < minX) minX = x[i]; if (x[i] > maxX) maxX = x[i];
    if (y[i] < minY) minY = y[i]; if (y[i] > maxY) maxY = y[i];
  }
  const res = Math.max(1, Math.min(512, Math.ceil(Math.sqrt(n) * 1.5)));
  const cw = Math.max(maxX - minX, 1e-12) / res, ch = Math.max(maxY - minY, 1e-12) / res;
  const cxOf = (v) => Math.min(res - 1, Math.max(0, Math.floor((v - minX) / cw)));
  const cyOf = (v) => Math.min(res - 1, Math.max(0, Math.floor((v - minY) / ch)));
  const cstart = new Int32Array(res * res + 1);
  for (let i = 0; i < n; i++) cstart[cyOf(y[i]) * res + cxOf(x[i]) + 1]++;
  for (let c = 0; c < res * res; c++) cstart[c + 1] += cstart[c];
  const fill = cstart.slice(), citems = new Int32Array(n);
  for (let i = 0; i < n; i++) citems[fill[cyOf(y[i]) * res + cxOf(x[i])]++] = i;

  const isEar = (a, b, c) => {
    const ax = x[a], ay = y[a], bx = x[b], by = y[b], cx = x[c], cy = y[c];
    if (orient2(ax, ay, bx, by, cx, cy) <= 0) return false;
    const x0 = cxOf(Math.min(ax, bx, cx)), x1 = cxOf(Math.max(ax, bx, cx));
    const y0 = cyOf(Math.min(ay, by, cy)), y1 = cyOf(Math.max(ay, by, cy));
    for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) {
      const cell = gy * res + gx;
      for (let k = cstart[cell], e = cstart[cell + 1]; k < e; k++) {
        const p = citems[k];
        if (removed[p] || p === a || p === b || p === c) continue;
        const px = x[p], py = y[p];
        if (orient2(ax, ay, bx, by, px, py) >= 0 && orient2(bx, by, cx, cy, px, py) >= 0 && orient2(cx, cy, ax, ay, px, py) >= 0) {
          // a coincident duplicate of a/c sitting on the corner should not block forever
          return false;
        }
      }
    }
    return true;
  };

  let remaining = n, cur = 0, stall = 0, guard = 0;
  const guardMax = n * n + 100;
  while (remaining > 3 && guard++ < guardMax) {
    const a = prev[cur], b = cur, c = next[cur];
    if (isEar(a, b, c)) {
      tris.push(a, b, c);
      removed[b] = 1; next[a] = c; prev[c] = a; remaining--;
      cur = c; stall = 0;
    } else {
      cur = c; stall++;
      if (stall > remaining) {
        // numerical trouble: clip the most convex vertex anyway
        let best = cur, bestO = -Infinity, v = cur;
        for (let k = 0; k < remaining; k++) {
          const o = orient2(x[prev[v]], y[prev[v]], x[v], y[v], x[next[v]], y[next[v]]);
          const l = Math.hypot(x[next[v]] - x[prev[v]], y[next[v]] - y[prev[v]]) || 1;
          if (o / l > bestO) { bestO = o / l; best = v; }
          v = next[v];
        }
        const pa = prev[best], pc = next[best];
        tris.push(pa, best, pc);
        removed[best] = 1; next[pa] = pc; prev[pc] = pa; remaining--;
        cur = pc; stall = 0;
      }
    }
  }
  if (remaining === 3) tris.push(prev[cur], cur, next[cur]);
  return tris;
}

export class CDT {
  /** xs, ys: plain arrays (will be appended to); first n vertices form a CCW simple polygon */
  constructor(xs, ys, n) {
    this.x = xs; this.y = ys; this.nb = n;
    const t = earClip(xs, ys, n);
    this.tv = t; // 3 per triangle
    this.tn = new Array(t.length).fill(-1);
    this.last = 0;
    const map = new Map();
    const V = Math.max(n, 1);
    for (let f = 0; f < t.length / 3; f++) {
      for (let k = 0; k < 3; k++) {
        const a = t[3 * f + k], b = t[3 * f + (k + 1) % 3];
        map.set(a * V + b, 3 * f + k);
      }
    }
    for (let f = 0; f < t.length / 3; f++) {
      for (let k = 0; k < 3; k++) {
        const a = t[3 * f + k], b = t[3 * f + (k + 1) % 3];
        const o = map.get(b * V + a);
        if (o !== undefined) this.tn[3 * f + k] = (o / 3) | 0;
      }
    }
    this.scale = 1;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      if (xs[i] < minX) minX = xs[i]; if (xs[i] > maxX) maxX = xs[i];
      if (ys[i] < minY) minY = ys[i]; if (ys[i] > maxY) maxY = ys[i];
    }
    this.scale = Math.max(maxX - minX, maxY - minY, 1e-9);
    // Lawson flips to Delaunay
    const stack = [];
    for (let f = 0; f < t.length / 3; f++) for (let k = 0; k < 3; k++) if (this.tn[3 * f + k] > f) stack.push(f, k);
    this._legalize(stack, true, 40 * t.length + 1000);
  }

  get triCount() { return this.tv.length / 3; }

  _replaceNeighbor(n, oldT, newT) {
    if (n < 0) return;
    const tn = this.tn;
    for (let k = 0; k < 3; k++) if (tn[3 * n + k] === oldT) { tn[3 * n + k] = newT; return; }
  }

  /** flip edge k of triangle t; returns false if not flippable */
  _flip(t, k) {
    const tv = this.tv, tn = this.tn, x = this.x, y = this.y;
    const t3 = 3 * t;
    const u = tn[t3 + k];
    if (u < 0) return false;
    const a = tv[t3 + k], b = tv[t3 + (k + 1) % 3], c = tv[t3 + (k + 2) % 3];
    const u3 = 3 * u;
    let j = 0;
    while (j < 3 && tn[u3 + j] !== t) j++;
    if (j === 3) return false;
    const d = tv[u3 + (j + 2) % 3];
    // new triangles (c,a,d) and (d,b,c) must be CCW
    if (orient2(x[c], y[c], x[a], y[a], x[d], y[d]) <= 0) return false;
    if (orient2(x[d], y[d], x[b], y[b], x[c], y[c]) <= 0) return false;
    const n_bc = tn[t3 + (k + 1) % 3], n_ca = tn[t3 + (k + 2) % 3];
    const n_ad = tn[u3 + (j + 1) % 3], n_db = tn[u3 + (j + 2) % 3];
    tv[t3] = c; tv[t3 + 1] = a; tv[t3 + 2] = d;
    tn[t3] = n_ca; tn[t3 + 1] = n_ad; tn[t3 + 2] = u;
    tv[u3] = d; tv[u3 + 1] = b; tv[u3 + 2] = c;
    tn[u3] = n_db; tn[u3 + 1] = n_bc; tn[u3 + 2] = t;
    this._replaceNeighbor(n_ad, u, t);
    this._replaceNeighbor(n_bc, t, u);
    return true;
  }

  _needsFlip(t, k) {
    const tv = this.tv, tn = this.tn, x = this.x, y = this.y;
    const u = tn[3 * t + k];
    if (u < 0) return false;
    const a = tv[3 * t + k], b = tv[3 * t + (k + 1) % 3], c = tv[3 * t + (k + 2) % 3];
    let j = 0;
    while (j < 3 && tn[3 * u + j] !== t) j++;
    if (j === 3) return false;
    const d = tv[3 * u + (j + 2) % 3];
    const s = this.scale;
    return inCircle(x[a], y[a], x[b], y[b], x[c], y[c], x[d], y[d]) > 1e-13 * s * s * s * s;
  }

  _legalize(stack, full, cap) {
    let it = 0;
    while (stack.length && it++ < cap) {
      const k = stack.pop(), t = stack.pop();
      if (!this._needsFlip(t, k)) continue;
      const u = this.tn[3 * t + k];
      if (!this._flip(t, k)) continue;
      // t = (c,a,d), u = (d,b,c)
      if (full) stack.push(t, 0, t, 1, u, 0, u, 1);
      else stack.push(t, 1, u, 0);
    }
  }

  _locate(px, py) {
    const tv = this.tv, tn = this.tn, x = this.x, y = this.y;
    const T = this.triCount;
    if (!T) return -1;
    let t = this.last < T ? this.last : 0;
    const cap = 4 * Math.sqrt(T) + 200;
    let start = 0;
    for (let step = 0; step < cap; step++) {
      let moved = false;
      for (let q = 0; q < 3; q++) {
        const k = (q + start) % 3;
        const a = tv[3 * t + k], b = tv[3 * t + (k + 1) % 3];
        if (orient2(x[a], y[a], x[b], y[b], px, py) < 0) {
          const u = tn[3 * t + k];
          if (u >= 0) { t = u; moved = true; break; }
        }
      }
      start = (start + 1) % 3;
      if (!moved) {
        if (this._contains(t, px, py)) return t;
        break;
      }
    }
    for (let f = 0; f < T; f++) if (this._contains(f, px, py)) return f;
    return -1;
  }

  _contains(t, px, py) {
    const tv = this.tv, x = this.x, y = this.y;
    const a = tv[3 * t], b = tv[3 * t + 1], c = tv[3 * t + 2];
    return orient2(x[a], y[a], x[b], y[b], px, py) >= 0 && orient2(x[b], y[b], x[c], y[c], px, py) >= 0 && orient2(x[c], y[c], x[a], y[a], px, py) >= 0;
  }

  /** Insert an interior point. Returns its vertex index, or -1 if rejected (outside / on an edge). */
  insert(px, py, minRel = 1e-7) {
    const t = this._locate(px, py);
    if (t < 0) return -1;
    const tv = this.tv, tn = this.tn, x = this.x, y = this.y;
    const a = tv[3 * t], b = tv[3 * t + 1], c = tv[3 * t + 2];
    // reject points (nearly) on an edge
    const eps = minRel * this.scale;
    const dEdge = (i, j) => orient2(x[i], y[i], x[j], y[j], px, py) / (Math.hypot(x[j] - x[i], y[j] - y[i]) || 1);
    if (dEdge(a, b) <= eps || dEdge(b, c) <= eps || dEdge(c, a) <= eps) return -1;
    const p = x.length;
    x.push(px); y.push(py);
    const n0 = tn[3 * t], n1 = tn[3 * t + 1], n2 = tn[3 * t + 2];
    const t1 = this.triCount, t2 = t1 + 1;
    tv[3 * t] = a; tv[3 * t + 1] = b; tv[3 * t + 2] = p;
    tn[3 * t] = n0; tn[3 * t + 1] = t1; tn[3 * t + 2] = t2;
    tv.push(b, c, p); tn.push(n1, t2, t);
    tv.push(c, a, p); tn.push(n2, t, t1);
    this._replaceNeighbor(n1, t, t1);
    this._replaceNeighbor(n2, t, t2);
    // legalise the three edges opposite p (edge 0 of each)
    const stack = [t, 0, t1, 0, t2, 0];
    this._legalizeInsert(stack, p);
    this.last = t;
    return p;
  }

  _legalizeInsert(stack, p) {
    let it = 0;
    while (stack.length && it++ < 10000) {
      const k = stack.pop(), t = stack.pop();
      if (!this._needsFlip(t, k)) continue;
      const u = this.tn[3 * t + k];
      if (!this._flip(t, k)) continue;
      // t = (p,a,d): edge 1 = (a,d); u = (d,b,p): edge 0 = (d,b)
      stack.push(t, 1, u, 0);
    }
  }

  /** Array<[a,b,c]> */
  triangles() {
    const out = [];
    for (let i = 0; i < this.tv.length; i += 3) out.push([this.tv[i], this.tv[i + 1], this.tv[i + 2]]);
    return out;
  }
}
