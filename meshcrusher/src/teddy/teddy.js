// Teddy front-surface construction (Igarashi et al. '99), written from the paper:
//   1. CDT of the outline                      (cdt.js)
//   2. classify triangles terminal / sleeve / junction, prune insignificant branches with the
//      semicircle (fan) test, collect spine vertices (chord midpoints, junction centroids, fan centres)
//   3. re-triangulate the outline with the spine vertices inserted (every fan becomes a spine->boundary fan)
//   4. elevate spine vertices, smooth them along the spine
//   5. "sew": subdivide each spine->boundary edge along a quarter oval and fill each triangle with
//      Teddy's ring strips (generic CDT fill where the strip pattern does not apply).
// Heights come from the union of inscribed balls of the outline (medial-axis transform), sampled from
// the CDT circumcentres / chord midpoints. For an elongated shape that gives a round cross-section of
// diameter ~ the local width, which is what Teddy's "average distance to the boundary" elevation
// approximates. A robust fallback (Delaunay with a jittered interior grid) is used if anything fails.
import { CDT } from './cdt.js';
import { SegGrid, orient2, bounds2 } from './geom.js';

// ---------------------------------------------------------------- medial balls / height field

export class BallField {
  constructor(poly, cdt0, seg, eL) {
    this.seg = seg;
    const b = bounds2(poly);
    const W = Math.max(b.maxX - b.minX, b.maxY - b.minY, 1e-9);
    const cs = Math.max(eL * 2, W / 128);
    this.cs = cs; this.minX = b.minX; this.minY = b.minY;
    this.nx = Math.max(1, Math.ceil((b.maxX - b.minX) / cs) + 1);
    this.ny = Math.max(1, Math.ceil((b.maxY - b.minY) / cs) + 1);
    this.cells = new Array(this.nx * this.ny);
    this.bx = []; this.by = []; this.br = [];
    const cand = [];
    const { x, y, tv, tn } = cdt0;
    const T = tv.length / 3;
    const tryAdd = (px, py) => {
      if (!Number.isFinite(px) || !Number.isFinite(py)) return;
      if (!seg.inside(px, py)) return;
      const r = seg.dist(px, py);
      if (r > 0) cand.push([px, py, r]);
    };
    for (let t = 0; t < T; t++) {
      const a = tv[3 * t], bb = tv[3 * t + 1], c = tv[3 * t + 2];
      const ax = x[a], ay = y[a], bx = x[bb], by = y[bb], cx = x[c], cy = y[c];
      tryAdd((ax + bx + cx) / 3, (ay + by + cy) / 3);
      // circumcentre
      const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
      if (Math.abs(d) > 1e-30) {
        const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
        tryAdd((a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d, (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d);
      }
      for (let k = 0; k < 3; k++) {
        const u = tn[3 * t + k];
        if (u > t) {
          const p = tv[3 * t + k], q = tv[3 * t + (k + 1) % 3];
          tryAdd((x[p] + x[q]) / 2, (y[p] + y[q]) / 2);
        }
      }
    }
    // The triangulation's centres alone are sparse inside big junction triangles (where a
    // bump meets a bar, say), and a union of sparse balls has valleys between them that show
    // up as creases. Any interior point is the centre of an inscribed ball of radius
    // dist-to-boundary, so add a regular interior lattice to fill the union in properly.
    {
      const area = Math.max((b.maxX - b.minX) * (b.maxY - b.minY), 1e-12);
      const g = Math.max(eL * 0.75, Math.sqrt(area / 7000));
      const x0 = b.minX + g * 0.5, y0 = b.minY + g * 0.5;
      for (let gy = y0; gy < b.maxY; gy += g) {
        for (let gx = x0; gx < b.maxX; gx += g) tryAdd(gx, gy);
      }
    }
    cand.sort((p, q) => q[2] - p[2]);
    for (const [px, py, r] of cand) {
      // skip balls contained in an accepted ball
      const list = this.cells[this._cell(px, py)];
      let contained = false;
      if (list) for (const i of list) {
        const dc = Math.hypot(px - this.bx[i], py - this.by[i]);
        // contained in an accepted ball, or so close to an accepted (never smaller) ball's
        // centre that it would raise the union by under 1 %: skip, to keep the lists short
        if (dc + r <= this.br[i] * (1 + 1e-9) || dc < 0.16 * r) { contained = true; break; }
      }
      if (contained) continue;
      const i = this.bx.length;
      this.bx.push(px); this.by.push(py); this.br.push(r);
      const x0 = this._cx(px - r), x1 = this._cx(px + r), y0 = this._cy(py - r), y1 = this._cy(py + r);
      for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) {
        const k = gy * this.nx + gx;
        (this.cells[k] || (this.cells[k] = [])).push(i);
      }
    }
    this.maxR = this.br.length ? this.br[0] : 0;
  }
  _cx(v) { const c = Math.floor((v - this.minX) / this.cs); return c < 0 ? 0 : c >= this.nx ? this.nx - 1 : c; }
  _cy(v) { const c = Math.floor((v - this.minY) / this.cs); return c < 0 ? 0 : c >= this.ny ? this.ny - 1 : c; }
  _cell(px, py) { return this._cy(py) * this.nx + this._cx(px); }
  /** half-thickness of the union of inscribed balls at (px,py) */
  height(px, py) {
    let h2 = 0;
    const list = this.cells[this._cell(px, py)];
    if (list) for (const i of list) {
      const dx = px - this.bx[i], dy = py - this.by[i];
      const v = this.br[i] * this.br[i] - dx * dx - dy * dy;
      if (v > h2) h2 = v;
    }
    const d = this.seg.inside(px, py) ? this.seg.dist(px, py) : 0;
    return Math.max(Math.sqrt(h2), d);
  }
}

// ---------------------------------------------------------------- chordal axis + pruning

/** Returns spine points [[x,y],...] from the boundary-only CDT (paper section "Inflation"). */
export function spinePoints(cdt0, n, seg) {
  const { x, y, tv, tn } = cdt0;
  const T = tv.length / 3;
  const nb = (t) => (tn[3 * t] >= 0) + (tn[3 * t + 1] >= 0) + (tn[3 * t + 2] >= 0); // # internal edges
  const type = new Int8Array(T); // 1 terminal, 2 sleeve, 3 junction, 0 lone triangle
  for (let t = 0; t < T; t++) type[t] = nb(t);
  const pruned = new Uint8Array(T);
  const keepChord = new Set(), dropChord = new Set(), extra = [];
  const key = (a, b) => (a < b ? a * n + b : b * n + a);
  const mid = (a, b) => [(x[a] + x[b]) / 2, (y[a] + y[b]) / 2];

  if (T === 1) {
    const [a, b, c] = tv;
    return [[(x[a] + x[b] + x[c]) / 3, (y[a] + y[b] + y[c]) / 3]];
  }

  for (let t0 = 0; t0 < T; t0++) {
    if (type[t0] !== 1 || pruned[t0]) continue;
    const region = [t0];
    const pts = [tv[3 * t0], tv[3 * t0 + 1], tv[3 * t0 + 2]];
    let cur = t0;
    let k = tn[3 * cur] >= 0 ? 0 : tn[3 * cur + 1] >= 0 ? 1 : 2; // the internal edge
    let best = null, bestD = -1;
    for (let guard = 0; guard < T + 2; guard++) {
      const a = tv[3 * cur + k], b = tv[3 * cur + (k + 1) % 3];
      const [mx, my] = mid(a, b);
      const rad = Math.hypot(x[a] - x[b], y[a] - y[b]) / 2;
      const md = seg.dist(mx, my);
      if (md > bestD) { bestD = md; best = [mx, my]; }
      let inside = true;
      for (const p of pts) {
        if (p === a || p === b) continue;
        if (Math.hypot(x[p] - mx, y[p] - my) > rad * (1 + 1e-6)) { inside = false; break; }
      }
      const u = tn[3 * cur + k];
      if (!inside || u < 0) {
        // fan the region from the midpoint of this chord
        for (const r of region) pruned[r] = 1;
        keepChord.add(key(a, b));
        break;
      }
      if (pruned[u]) { // met another pruned region (chain of sleeves): join at this chord
        for (const r of region) pruned[r] = 1;
        keepChord.add(key(a, b));
        break;
      }
      if (type[u] === 3) { // reached a junction: merge region into the junction's fan
        for (const r of region) pruned[r] = 1;
        dropChord.add(key(a, b));
        break;
      }
      if (type[u] === 1) { // whole outline is one roundish chain
        region.push(u);
        for (const r of region) pruned[r] = 1;
        extra.push(best);
        break;
      }
      // sleeve: absorb it and continue through its other internal edge
      region.push(u);
      let j = 0;
      while (j < 3 && tn[3 * u + j] !== cur) j++;
      const apex = tv[3 * u + (j + 2) % 3];
      pts.push(apex);
      let nk = -1;
      for (let q = 0; q < 3; q++) if (q !== j && tn[3 * u + q] >= 0) nk = q;
      if (nk < 0) { for (const r of region) pruned[r] = 1; extra.push(best); break; }
      cur = u; k = nk;
    }
  }

  const out = [];
  for (let t = 0; t < T; t++) {
    if (type[t] === 3) {
      const a = tv[3 * t], b = tv[3 * t + 1], c = tv[3 * t + 2];
      out.push([(x[a] + x[b] + x[c]) / 3, (y[a] + y[b] + y[c]) / 3]);
    }
    for (let k = 0; k < 3; k++) {
      const u = tn[3 * t + k];
      if (u <= t) continue;
      const a = tv[3 * t + k], b = tv[3 * t + (k + 1) % 3];
      const kk = key(a, b);
      if (dropChord.has(kk)) continue;
      if (keepChord.has(kk) || !(pruned[t] && pruned[u])) out.push(mid(a, b));
    }
  }
  for (const p of extra) if (p) out.push(p);
  return out;
}

// ---------------------------------------------------------------- sewing helpers

/** inverse arc-length table for the quarter ellipse x = L sin(th), z = H cos(th) */
function ovalThetas(L, H, m, jit, rng) {
  const N = 48;
  const cum = new Float64Array(N + 1);
  for (let i = 0; i < N; i++) {
    const t = ((i + 0.5) / N) * (Math.PI / 2);
    cum[i + 1] = cum[i] + Math.hypot(L * Math.cos(t), H * Math.sin(t));
  }
  const total = cum[N] || 1;
  const out = [0];
  for (let i = 1; i < m; i++) {
    let s = (i + jit * 0.3 * (rng.next() * 2 - 1)) / m;
    s = Math.min(Math.max(s, (i - 0.45) / m), (i + 0.45) / m) * total;
    let lo = 0;
    while (lo < N - 1 && cum[lo + 1] < s) lo++;
    const f = (s - cum[lo]) / ((cum[lo + 1] - cum[lo]) || 1);
    out.push(((lo + f) / N) * (Math.PI / 2));
  }
  out.push(Math.PI / 2);
  return out;
}

function ellipseQuarterArc(a, b) {
  const h = ((a - b) / (a + b || 1)) ** 2;
  return (Math.PI * (a + b) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)))) / 4;
}

/**
 * Build the Teddy front surface.
 * returns { X, Y, H, nB, tris:Array<number> (flat, CCW), mode }
 */
export function buildFront(poly, { eL, jitter, rng, shapeZ }) {
  let res;
  try {
    res = teddyFront(poly, { eL, jitter, rng, shapeZ });
  } catch (e) {
    res = fallbackFront(poly, { eL, jitter, rng });
  }
  splitBoundaryChords(res, poly);
  return res;
}

/**
 * An interior edge whose two ends are both outline vertices would be shared by the front AND the
 * back (they share the outline ring) -> non-manifold. Split every such chord at an elevated midpoint.
 */
export function splitBoundaryChords(res, poly) {
  const n = res.nB;
  const { X, Y, H, tris } = res;
  let seg = null;
  const heightAt = (px, py) => {
    if (!seg) seg = new SegGrid(poly);
    return Math.max(seg.dist(px, py), 0);
  };
  const isBoundaryEdge = (a, b) => b === (a + 1) % n || a === (b + 1) % n;
  for (let pass = 0; pass < 8; pass++) {
    const touched = new Set();
    const owners = new Map();
    for (let t = 0; t < tris.length; t += 3) for (let k = 0; k < 3; k++) {
      const a = tris[t + k], b = tris[t + (k + 1) % 3];
      if (a < n && b < n && !isBoundaryEdge(a, b)) {
        const key = Math.min(a, b) * n + Math.max(a, b);
        (owners.get(key) || owners.set(key, []).get(key)).push(t, k);
      }
    }
    if (!owners.size) return;
    for (const [key, list] of owners) {
      let busy = false;
      for (let q = 0; q < list.length; q += 2) if (touched.has(list[q])) busy = true;
      if (busy) continue;
      for (let q = 0; q < list.length; q += 2) touched.add(list[q]);
      const a = Math.floor(key / n), b = key % n;
      const mx = (X[a] + X[b]) / 2, my = (Y[a] + Y[b]) / 2;
      const m = X.length;
      X.push(mx); Y.push(my); H.push(res.heightFn ? res.heightFn(mx, my) : heightAt(mx, my));
      for (let q = 0; q < list.length; q += 2) {
        const t = list[q], k = list[q + 1];
        const v0 = tris[t + k], v1 = tris[t + (k + 1) % 3], v2 = tris[t + (k + 2) % 3];
        // (v0,v1,v2) -> (v0,m,v2) + (m,v1,v2)
        tris[t] = v0; tris[t + 1] = m; tris[t + 2] = v2;
        tris.push(m, v1, v2);
      }
    }
  }
}

function checkFront(res, n) {
  const { tris } = res;
  const V = res.X.length;
  if (!tris.length) return false;
  // CSR of directed edges p -> q
  const start = new Int32Array(V + 1);
  for (let i = 0; i < tris.length; i += 3) {
    const a = tris[i], b = tris[i + 1], c = tris[i + 2];
    if (a === b || b === c || a === c || a >= V || b >= V || c >= V) return false;
    start[a + 1]++; start[b + 1]++; start[c + 1]++;
  }
  for (let v = 0; v < V; v++) start[v + 1] += start[v];
  const fill = start.slice(0, V), dst = new Int32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    for (let k = 0; k < 3; k++) { const p = tris[i + k], q = tris[i + (k + 1) % 3]; dst[fill[p]++] = q; }
  }
  const has = (p, q) => { for (let k = start[p], e = start[p + 1]; k < e; k++) if (dst[k] === q) return true; return false; };
  for (let p = 0; p < V; p++) {
    for (let k = start[p], e = start[p + 1]; k < e; k++) {
      const q = dst[k];
      for (let k2 = k + 1; k2 < e; k2++) if (dst[k2] === q) return false;
      if (!has(q, p) && !(p < n && q < n && q === (p + 1) % n)) return false;
    }
  }
  for (let i = 0; i < n; i++) if (!has(i, (i + 1) % n)) return false;
  if (!res.H.every((h) => Number.isFinite(h))) return false;
  return true;
}

export function teddyFront(poly, { eL, jitter, rng, shapeZ }) {
  const n = poly.length;
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  const seg = new SegGrid(poly);
  const cdt0 = new CDT(xs.slice(), ys.slice(), n);
  const field = new BallField(poly, cdt0, seg, eL);

  // ---- spine
  let spine = spinePoints(cdt0, n, seg);
  const cdt = new CDT(xs.slice(), ys.slice(), n);
  const minSep = eL * 0.3;
  const hash = new Map();
  const hk = (gx, gy) => gx * 73856093 ^ gy * 19349663;
  const near = (px, py) => {
    const gx = Math.floor(px / minSep), gy = Math.floor(py / minSep);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const l = hash.get(hk(gx + dx, gy + dy));
      if (l) for (const [qx, qy] of l) if ((qx - px) ** 2 + (qy - py) ** 2 < minSep * minSep) return true;
    }
    return false;
  };
  const addHash = (px, py) => {
    const k = hk(Math.floor(px / minSep), Math.floor(py / minSep));
    (hash.get(k) || hash.set(k, []).get(k)).push([px, py]);
  };
  for (const [px, py] of spine) {
    if (!seg.inside(px, py)) continue;
    if (seg.dist(px, py) < eL * 0.02) continue;
    if (near(px, py)) continue;
    if (cdt.insert(px, py) >= 0) addHash(px, py);
  }
  if (cdt.x.length === n) {
    // nothing inserted: use the biggest inscribed ball centre
    if (field.bx.length) cdt.insert(field.bx[0], field.by[0]);
  }
  const X = cdt.x, Y = cdt.y;
  const V0 = X.length;
  const H = new Array(V0).fill(0);
  for (let i = n; i < V0; i++) H[i] = field.height(X[i], Y[i]);

  // ---- smooth spine heights along spine edges (Teddy's elevation is an average too)
  const T0 = cdt.tv.length / 3;
  const adj = Array.from({ length: V0 }, () => new Set());
  for (let t = 0; t < T0; t++) for (let k = 0; k < 3; k++) {
    const a = cdt.tv[3 * t + k], b = cdt.tv[3 * t + (k + 1) % 3];
    adj[a].add(b); adj[b].add(a);
  }
  // (Smoothing disabled: averaging a tall spine vertex with low neighbours dents the surface
  // where a bump meets a thin bar. The inscribed-ball field is already smooth.)
  for (let it = 0; it < 0; it++) {
    const nh = H.slice();
    for (let i = n; i < V0; i++) {
      let s = 0, c = 0;
      for (const j of adj[i]) if (j >= n) { s += H[j]; c++; }
      if (c) nh[i] = 0.6 * H[i] + 0.4 * (s / c);
    }
    for (let i = n; i < V0; i++) H[i] = nh[i];
  }

  // ---- per spine vertex ring count (Teddy uses a fixed number; we size it to the quarter oval)
  const ringsOf = new Int32Array(V0);
  for (let i = n; i < V0; i++) {
    let L = 0, c = 0;
    for (const j of adj[i]) if (j < n) { L += Math.hypot(X[j] - X[i], Y[j] - Y[i]); c++; }
    L = c ? L / c : eL;
    const arc = ellipseQuarterArc(L, Math.max(shapeZ(H[i]), 1e-9));
    ringsOf[i] = Math.max(1, Math.min(40, Math.round(arc / eL)));
  }

  // ---- sew: subdivide edges
  const edgePts = new Map(); // key(min,max) -> array of vertex ids from min to max
  const isBoundaryEdge = (a, b) => a < n && b < n && (b === (a + 1) % n || a === (b + 1) % n);
  const newVert = (px, py, h) => { X.push(px); Y.push(py); H.push(h); return X.length - 1; };
  const edgeCount = (a, b) => {
    if (isBoundaryEdge(a, b)) return 1;
    const ia = a >= n, ib = b >= n;
    if (ia !== ib) return ringsOf[ia ? a : b];
    const len = Math.hypot(X[b] - X[a], Y[b] - Y[a]);
    if (ia && ib) return Math.max(1, Math.min(64, Math.round(Math.hypot(len, shapeZ(H[a]) - shapeZ(H[b])) / eL)));
    // boundary-boundary chord: bulges in the middle
    const hm = shapeZ(field.height((X[a] + X[b]) / 2, (Y[a] + Y[b]) / 2));
    return Math.max(1, Math.min(64, Math.round(Math.max(len, ellipseQuarterArc(len / 2, hm) * 2) / eL)));
  };
  const getEdge = (a, b) => {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const k = lo * 1e7 + hi;
    let pts = edgePts.get(k);
    if (!pts) {
      const m = edgeCount(lo, hi);
      pts = [lo];
      const ilo = lo >= n, ihi = hi >= n;
      if (m > 1) {
        if (ilo !== ihi) {
          // spine -> boundary quarter oval (sin/cos ellipse, arc-length spaced)
          const s = ilo ? lo : hi, bnd = ilo ? hi : lo;
          const L = Math.hypot(X[bnd] - X[s], Y[bnd] - Y[s]);
          const th = ovalThetas(L, Math.max(shapeZ(H[s]), 1e-9), m, jitter, rng);
          const seq = [];
          for (let i = 1; i < m; i++) {
            const f = Math.sin(th[i]);
            // Height comes from the inscribed-ball field at the point itself, not from this edge's
            // own oval: spine->boundary edges are often diagonal, and per-edge ovals then disagree
            // between neighbouring fans, which shows up as shingle-like ridges on tapered shapes.
            const px = X[s] + (X[bnd] - X[s]) * f, py = Y[s] + (Y[bnd] - Y[s]) * f;
            const hf = field.height(px, py);
            seq.push(newVert(px, py, hf > 0 ? hf : H[s] * Math.cos(th[i])));
          }
          if (s === lo) pts.push(...seq); else pts.push(...seq.reverse());
        } else if (ilo && ihi) {
          for (let i = 1; i < m; i++) {
            const f = i / m;
            const px = X[lo] + (X[hi] - X[lo]) * f, py = Y[lo] + (Y[hi] - Y[lo]) * f;
            const hf = field.height(px, py);
            pts.push(newVert(px, py, hf > 0 ? hf : H[lo] + (H[hi] - H[lo]) * f));
          }
        } else {
          for (let i = 1; i < m; i++) {
            const f = i / m;
            const px = X[lo] + (X[hi] - X[lo]) * f, py = Y[lo] + (Y[hi] - Y[lo]) * f;
            pts.push(newVert(px, py, field.height(px, py)));
          }
        }
      }
      pts.push(hi);
      edgePts.set(k, pts);
    }
    return a <= b ? pts : pts.slice().reverse();
  };

  const tris = [];
  for (let t = 0; t < T0; t++) {
    const v = [cdt.tv[3 * t], cdt.tv[3 * t + 1], cdt.tv[3 * t + 2]];
    const e = [getEdge(v[0], v[1]), getEdge(v[1], v[2]), getEdge(v[2], v[0])];
    const m = e.map((p) => p.length - 1);
    // Teddy ring strips: apex A=v[i], edges A->B (e[i]) and C->A (e[i+2]) equal, B->C single
    let apex = -1;
    for (let i = 0; i < 3; i++) if (m[(i + 1) % 3] === 1 && m[i] === m[(i + 2) % 3]) { apex = i; break; }
    if (apex >= 0) {
      const lp = e[apex];                         // A ... B
      const rp = e[(apex + 2) % 3].slice().reverse(); // A ... C
      const M = m[apex];
      tris.push(lp[0], lp[1], rp[1]);
      for (let i = 1; i < M; i++) {
        if (rng.next() < 0.5 + 0.3 * (1 - jitter)) tris.push(lp[i], lp[i + 1], rp[i + 1], lp[i], rp[i + 1], rp[i]);
        else tris.push(lp[i], lp[i + 1], rp[i], rp[i], lp[i + 1], rp[i + 1]);
      }
    } else {
      // Same fan shape but the two sides carry different ring counts (constant on tapered
      // shapes): zip the two polylines together instead of collapsing to one centroid fan,
      // whose long flat triangles cut across the curve and read as ridges.
      let zip = -1;
      for (let i = 0; i < 3; i++) if (m[(i + 1) % 3] === 1 && m[i] > 1 && m[(i + 2) % 3] > 1) { zip = i; break; }
      if (zip >= 0) {
        const lp = e[zip];
        const rp = e[(zip + 2) % 3].slice().reverse();
        const M1 = lp.length - 1, M2 = rp.length - 1;
        tris.push(lp[0], lp[1], rp[1]);
        let i = 1, j = 1;
        while (i < M1 || j < M2) {
          if (j >= M2 || (i < M1 && (i + 1) / M1 <= (j + 1) / M2)) { tris.push(lp[i], lp[i + 1], rp[j]); i++; }
          else { tris.push(lp[i], rp[j + 1], rp[j]); j++; }
        }
      } else {
        fillGeneric(v, e, { X, Y, H, field, eL, jitter, rng, tris, newVert });
      }
    }
  }
  if (!globalThis.__NOREFINE) refineLongEdges({ X, Y, H, tris, n, eL, shapeZ, field });
  const res = { X, Y, H, nB: n, tris, mode: 'chordal-axis', heightFn: (px, py) => field.height(px, py) };
  if (!checkFront(res, n)) throw new Error('teddy: invalid front surface');
  return res;
}

/**
 * Fill a coarse triangle whose edges were subdivided unevenly. Big triangles: local CDT with a few
 * interior lattice points. Small or degenerate ones (and any CDT trouble): fan from an inserted
 * centroid vertex, which is always topologically valid for a triangle with points on its edges.
 */
function fillGeneric(v, e, { X, Y, H, field, eL, jitter, rng, tris, newVert }) {
  const ring = [];
  for (let i = 0; i < 3; i++) { const p = e[i]; for (let k = 0; k < p.length - 1; k++) ring.push(p[k]); }
  const k = ring.length;
  if (k === 3) { tris.push(ring[0], ring[1], ring[2]); return; }
  const area = orient2(X[v[0]], Y[v[0]], X[v[1]], Y[v[1]], X[v[2]], Y[v[2]]) / 2;
  const centroidFan = () => {
    const gx = (X[v[0]] + X[v[1]] + X[v[2]]) / 3, gy = (Y[v[0]] + Y[v[1]] + Y[v[2]]) / 3;
    let gh = field.height(gx, gy);
    if (!(gh > 0)) gh = (H[v[0]] + H[v[1]] + H[v[2]]) / 3;
    const g = newVert(gx, gy, gh);
    for (let i = 0; i < k; i++) tris.push(g, ring[i], ring[(i + 1) % k]);
  };
  const N = Math.max(...e.map((p) => p.length - 1));
  const perim = Math.hypot(X[v[1]] - X[v[0]], Y[v[1]] - Y[v[0]]) + Math.hypot(X[v[2]] - X[v[1]], Y[v[2]] - Y[v[1]]) + Math.hypot(X[v[0]] - X[v[2]], Y[v[0]] - Y[v[2]]);
  const inr = perim > 0 ? (2 * area) / perim : 0;
  if (!(N >= 3 && inr > eL * 0.6)) { centroidFan(); return; }
  try {
    const lx = ring.map((i) => X[i]), ly = ring.map((i) => Y[i]);
    const cdt = new CDT(lx, ly, k);
    for (let i = 1; i < N; i++) for (let j = 1; i + j < N; j++) {
      let a = i / N, b = j / N;
      a += jitter * 0.15 / N * (rng.next() * 2 - 1); b += jitter * 0.15 / N * (rng.next() * 2 - 1);
      const c = 1 - a - b;
      cdt.insert(a * X[v[0]] + b * X[v[1]] + c * X[v[2]], a * Y[v[0]] + b * Y[v[1]] + c * Y[v[2]], 1e-4);
    }
    const T = cdt.tv.length / 3;
    const extraPts = cdt.x.length - k;
    if (T !== k - 2 + 2 * extraPts) { centroidFan(); return; }
    // every triangle positive and areas summing to the triangle -> a proper tiling
    let sum = 0;
    for (let t = 0; t < T; t++) {
      const p = cdt.tv[3 * t], q = cdt.tv[3 * t + 1], r = cdt.tv[3 * t + 2];
      const s = orient2(cdt.x[p], cdt.y[p], cdt.x[q], cdt.y[q], cdt.x[r], cdt.y[r]) / 2;
      if (!(s > 0)) { centroidFan(); return; }
      sum += s;
    }
    if (Math.abs(sum - area) > 1e-7 * area) { centroidFan(); return; }
    const map = new Array(cdt.x.length);
    for (let i = 0; i < k; i++) map[i] = ring[i];
    for (let i = k; i < cdt.x.length; i++) map[i] = newVert(cdt.x[i], cdt.y[i], field.height(cdt.x[i], cdt.y[i]));
    for (let t = 0; t < T; t++) tris.push(map[cdt.tv[3 * t]], map[cdt.tv[3 * t + 1]], map[cdt.tv[3 * t + 2]]);
  } catch (err) {
    centroidFan();
  }
}

// ---------------------------------------------------------------- fallback

/** Delaunay of outline + jittered hex grid; heights from the ball field (or distance). */
export function fallbackFront(poly, { eL, jitter, rng }) {
  const n = poly.length;
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  const seg = new SegGrid(poly);
  let field = null;
  const cdt = new CDT(xs.slice(), ys.slice(), n);
  try { field = new BallField(poly, cdt, seg, eL); } catch (e) { field = null; }
  const b = bounds2(poly);
  const area = Math.abs(poly.reduce((s, p, i) => { const q = poly[(i + 1) % n]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
  const s = Math.max(eL * 1.1, Math.sqrt(area / (0.866 * 60000)));
  const dy = s * 0.866;
  let row = 0, inserted = 0;
  for (let yy = b.minY + dy * 0.5; yy < b.maxY; yy += dy, row++) {
    const rowPts = [];
    for (let xx = b.minX + (row & 1 ? s * 0.5 : 0) + s * 0.25; xx < b.maxX; xx += s) {
      const px = xx + jitter * 0.3 * s * (rng.next() * 2 - 1), py = yy + jitter * 0.3 * s * (rng.next() * 2 - 1);
      if (!seg.inside(px, py) || seg.dist(px, py) < s * 0.5) continue;
      rowPts.push([px, py]);
    }
    if (row & 1) rowPts.reverse();
    for (const [px, py] of rowPts) if (cdt.insert(px, py) >= 0) inserted++;
  }
  if (!inserted) {
    // at least one interior vertex so the solid has volume
    let best = null, bd = -1;
    for (let t = 0; t < cdt.tv.length / 3; t++) {
      const a = cdt.tv[3 * t], bb = cdt.tv[3 * t + 1], c = cdt.tv[3 * t + 2];
      const px = (cdt.x[a] + cdt.x[bb] + cdt.x[c]) / 3, py = (cdt.y[a] + cdt.y[bb] + cdt.y[c]) / 3;
      const d = seg.dist(px, py);
      if (d > bd) { bd = d; best = [px, py]; }
    }
    if (best) cdt.insert(best[0], best[1], 0);
  }
  const X = cdt.x, Y = cdt.y;
  const H = X.map((px, i) => (i < n ? 0 : field ? field.height(px, Y[i]) : seg.dist(px, Y[i])));
  return { X, Y, H, nB: n, tris: cdt.tv.slice(), mode: 'fallback', heightFn: field ? (px, py) => field.height(px, py) : null };
}

/** Sparse triangulation for flat backs: outline + coarse jittered interior points. */
export function flatTriangulation(poly, { eL, jitter, rng }) {
  const n = poly.length;
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  const seg = new SegGrid(poly);
  const cdt = new CDT(xs.slice(), ys.slice(), n);
  const b = bounds2(poly);
  const area = Math.abs(poly.reduce((s, p, i) => { const q = poly[(i + 1) % n]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
  const s = Math.max(eL * 2.5, Math.sqrt(area / (0.866 * 20000)));
  const dy = s * 0.866;
  let row = 0;
  for (let yy = b.minY + dy * 0.5; yy < b.maxY; yy += dy, row++) {
    const rowPts = [];
    for (let xx = b.minX + (row & 1 ? s * 0.5 : 0) + s * 0.3; xx < b.maxX; xx += s) {
      const px = xx + (0.15 + jitter * 0.3) * s * (rng.next() * 2 - 1), py = yy + (0.15 + jitter * 0.3) * s * (rng.next() * 2 - 1);
      if (!seg.inside(px, py) || seg.dist(px, py) < s * 0.45) continue;
      rowPts.push([px, py]);
    }
    if (row & 1) rowPts.reverse();
    for (const [px, py] of rowPts) cdt.insert(px, py);
  }
  return { X: cdt.x, Y: cdt.y, tris: cdt.tv.slice() };
}

/**
 * Split interior edges that are much longer (in 3D) than the target edge length, putting the
 * new vertex on the height field. The sewing above leaves a few long, flat triangles where
 * spine branches meet (a bump joining a bar); on a curved surface those read as flat bands or
 * creases. Longest-edge bisection keeps the mesh conforming; boundary edges are never split,
 * so the outline ring shared with the back surface is untouched.
 */
function refineLongEdges({ X, Y, H, tris, n, eL, shapeZ, field }) {
  const limit = eL * 2.2, limit2 = limit * limit;
  const maxVerts = Math.max(60000, X.length * 2);
  const len2 = (a, b) => {
    const dx = X[a] - X[b], dy = Y[a] - Y[b], dz = shapeZ(H[a]) - shapeZ(H[b]);
    return dx * dx + dy * dy + dz * dz;
  };
  for (let round = 0; round < 6; round++) {
    const T = tris.length / 3;
    // only the (few) long edges are indexed: measuring an edge is far cheaper than hashing it
    const edges = new Map(); // key -> [a, b, t0, t1, len2]
    for (let t = 0; t < T; t++) {
      for (let k = 0; k < 3; k++) {
        const a = tris[3 * t + k], b = tris[3 * t + (k + 1) % 3];
        const l2 = len2(a, b);
        if (!(l2 > limit2)) continue;
        const key = a < b ? a * 4194304 + b : b * 4194304 + a;
        const e = edges.get(key);
        if (e) e[3] = t; else edges.set(key, [a, b, t, -1, l2]);
      }
    }
    const long = [];
    for (const e of edges.values()) {
      if (e[3] < 0) continue;              // open edge (outline): never split
      if (e[0] < n && e[1] < n) { const d = Math.abs(e[0] - e[1]); if (d === 1 || d === n - 1) continue; }
      long.push([e[4], e]);
    }
    if (!long.length) break;
    long.sort((p, q) => q[0] - p[0]);
    const used = new Uint8Array(T);
    let split = 0;
    for (const [, e] of long) {
      const [a, b, t0, t1] = e;
      if (used[t0] || used[t1]) continue;
      if (X.length >= maxVerts) break;
      used[t0] = used[t1] = 1;
      const mx = (X[a] + X[b]) / 2, my = (Y[a] + Y[b]) / 2;
      let h = field.height(mx, my);
      if (!(h > 0)) h = (H[a] + H[b]) / 2;
      X.push(mx); Y.push(my); H.push(h);
      const m = X.length - 1;
      for (const t of [t0, t1]) {
        const v = [tris[3 * t], tris[3 * t + 1], tris[3 * t + 2]];
        let k = 0;
        for (; k < 3; k++) { const p = v[k], q = v[(k + 1) % 3]; if ((p === a && q === b) || (p === b && q === a)) break; }
        if (k === 3) continue;
        const p = v[k], q = v[(k + 1) % 3], r = v[(k + 2) % 3];
        tris[3 * t] = p; tris[3 * t + 1] = m; tris[3 * t + 2] = r;
        tris.push(m, q, r);
      }
      split++;
    }
    if (!split) break;
  }
}
