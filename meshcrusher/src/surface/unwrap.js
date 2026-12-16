// Automatic texture atlas for globby iso-surface meshes.
//
//   unwrapMeshes(meshes, { textureSize = 1024, padding = 4, maxAngle = 55, maxChartFraction = 0.12 })
//     -> Array<Mesh> (same order) with `uvs`, vertices duplicated along chart seams. All meshes
//        share one atlas in [0,1]^2 (v up). normals / colors / partIds / name are carried through.
//
// Algorithm
//   1. weld vertices by position (for adjacency only) and build face adjacency
//   2. grow charts by priority flood fill (compact: cost = distance from seed + normal deviation),
//      constrained to a normal cone around the chart's running average normal and an area cap
//   3. merge adjacent charts greedily while the merged chart still satisfies the cone + cap, then
//      fold tiny leftover charts into a neighbour with a relaxed cone (avoids hundreds of specks)
//   4. project each chart orthographically onto the plane of its average normal; faces that would
//      flip are split out and re-charted (no fold-overs). Orient by the min-area bounding rectangle.
//   5. one uniform texel density for everything (world area -> texel area), skyline packing sorted by
//      height, binary search on the density so the whole set fits with `padding` texels between charts.

const EPS = 1e-12;

// ---------------------------------------------------------------- small helpers

class MinHeap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length; k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v;
    const top = v[0];
    const lk = k.pop(), lv = v.pop();
    const n = k.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

function convexHull(pts) {
  // pts: array of [x,y]; returns hull CCW (Andrew monotone chain)
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

// ---------------------------------------------------------------- per-mesh analysis

function analyseMesh(mesh) {
  const P = mesh.positions, I = mesh.indices;
  const V = (P.length / 3) | 0, F = (I.length / 3) | 0;
  const fn = new Float64Array(F * 3), fa = new Float64Array(F), fc = new Float64Array(F * 3);
  for (let f = 0; f < F; f++) {
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    const area = l * 0.5;
    if (l > EPS && Number.isFinite(l)) { nx /= l; ny /= l; nz /= l; } else { nx = ny = nz = 0; }
    fn[f * 3] = nx; fn[f * 3 + 1] = ny; fn[f * 3 + 2] = nz;
    fa[f] = Number.isFinite(area) ? area : 0;
    fc[f * 3] = (P[a] + P[b] + P[c]) / 3; fc[f * 3 + 1] = (P[a + 1] + P[b + 1] + P[c + 1]) / 3; fc[f * 3 + 2] = (P[a + 2] + P[b + 2] + P[c + 2]) / 3;
  }
  // weld by quantised position so split-vertex inputs still get adjacency
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < V; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1;
  const q = diag * 1e-6;
  const weld = new Int32Array(V);
  const map = new Map();
  let W = 0;
  for (let i = 0; i < V; i++) {
    const key = Math.round(P[i * 3] / q) + ',' + Math.round(P[i * 3 + 1] / q) + ',' + Math.round(P[i * 3 + 2] / q);
    let w = map.get(key);
    if (w === undefined) { w = W++; map.set(key, w); }
    weld[i] = w;
  }
  // face adjacency across edges
  const adj = new Int32Array(F * 3).fill(-1);
  const edgeMap = new Map();
  for (let f = 0; f < F; f++) {
    for (let e = 0; e < 3; e++) {
      const a = weld[I[f * 3 + e]], b = weld[I[f * 3 + (e + 1) % 3]];
      if (a === b) continue;
      const key = a < b ? a * W + b : b * W + a;
      const other = edgeMap.get(key);
      if (other === undefined) edgeMap.set(key, f * 3 + e);
      else if (other >= 0) {
        const of = (other / 3) | 0;
        if (of !== f) { adj[f * 3 + e] = of; adj[other] = f; }
        edgeMap.set(key, -1); // consumed (non-manifold extras stay unlinked)
      }
    }
  }
  // edge lengths (for boundary-length weighting when merging)
  const elen = new Float64Array(F * 3);
  for (let f = 0; f < F; f++) {
    for (let e = 0; e < 3; e++) {
      const a = I[f * 3 + e] * 3, b = I[f * 3 + (e + 1) % 3] * 3;
      elen[f * 3 + e] = Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2]) || 0;
    }
  }
  let totalArea = 0;
  for (let f = 0; f < F; f++) totalArea += fa[f];
  // smoothed face normals (area weighted, 2 rings) drive chart decisions: iso + decimation +
  // wobble gives sawtooth face normals that would otherwise shatter the atlas into specks.
  let sn = Float64Array.from(fn);
  for (let it = 0; it < 3; it++) {
    const nx = new Float64Array(F * 3);
    for (let f = 0; f < F; f++) {
      let x = sn[f * 3] * fa[f] * 2, y = sn[f * 3 + 1] * fa[f] * 2, z = sn[f * 3 + 2] * fa[f] * 2;
      for (let e = 0; e < 3; e++) {
        const g = adj[f * 3 + e];
        if (g < 0) continue;
        x += sn[g * 3] * fa[g]; y += sn[g * 3 + 1] * fa[g]; z += sn[g * 3 + 2] * fa[g];
      }
      const l = Math.hypot(x, y, z);
      if (l > EPS) { nx[f * 3] = x / l; nx[f * 3 + 1] = y / l; nx[f * 3 + 2] = z / l; }
      else { nx[f * 3] = sn[f * 3]; nx[f * 3 + 1] = sn[f * 3 + 1]; nx[f * 3 + 2] = sn[f * 3 + 2]; }
    }
    sn = nx;
  }
  return { V, F, fn: sn, tn: fn, fa, fc, adj, elen, totalArea, diag };
}

// ---------------------------------------------------------------- chart growing

function growCharts(A, chartOf, firstChart, { cosMax, cosSeed, maxArea, onlyUnassigned = true }) {
  const { F, fn, fa, fc, adj } = A;
  const R = Math.sqrt(Math.max(maxArea, EPS));
  let next = firstChart;
  const seedStack = [];
  let scan = 0;
  const heap = new MinHeap();
  const charts = [];
  for (let guard = 0; guard < F + 5; guard++) {
    let seed = -1;
    while (seedStack.length) { const s = seedStack.pop(); if (chartOf[s] === -1) { seed = s; break; } }
    if (seed < 0) {
      while (scan < F && chartOf[scan] !== -1) scan++;
      if (scan >= F) break;
      seed = scan;
    }
    const id = next++;
    // seed with a non-degenerate face if possible
    let sx = fn[seed * 3], sy = fn[seed * 3 + 1], sz = fn[seed * 3 + 2];
    const seedC = [fc[seed * 3], fc[seed * 3 + 1], fc[seed * 3 + 2]];
    let nx = sx * fa[seed], ny = sy * fa[seed], nz = sz * fa[seed];
    let area = 0;
    const faces = [];
    heap.k.length = 0; heap.v.length = 0;
    heap.push(0, seed);
    let ax = sx, ay = sy, az = sz; // current average normal (unit)
    const degenerateSeed = sx === 0 && sy === 0 && sz === 0;
    while (heap.size) {
      const f = heap.pop();
      if (chartOf[f] !== -1) continue;
      const fx = fn[f * 3], fy = fn[f * 3 + 1], fz = fn[f * 3 + 2];
      const degenerate = fx === 0 && fy === 0 && fz === 0;
      if (!degenerate && faces.length > 0) {
        const dAvg = fx * ax + fy * ay + fz * az;
        const dSeed = degenerateSeed ? 1 : fx * sx + fy * sy + fz * sz;
        if (dAvg < cosMax || dSeed < cosSeed || area + fa[f] > maxArea) { seedStack.push(f); continue; }
      }
      chartOf[f] = id;
      faces.push(f);
      area += fa[f];
      nx += fx * fa[f]; ny += fy * fa[f]; nz += fz * fa[f];
      const nl = Math.hypot(nx, ny, nz);
      if (nl > EPS) { ax = nx / nl; ay = ny / nl; az = nz / nl; }
      if (degenerateSeed && !degenerate && faces.length === 1) { sx = fx; sy = fy; sz = fz; }
      for (let e = 0; e < 3; e++) {
        const g = adj[f * 3 + e];
        if (g < 0 || chartOf[g] !== -1) continue;
        const dx = fc[g * 3] - seedC[0], dy = fc[g * 3 + 1] - seedC[1], dz = fc[g * 3 + 2] - seedC[2];
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) / R;
        const dev = 1 - (fn[g * 3] * ax + fn[g * 3 + 1] * ay + fn[g * 3 + 2] * az);
        heap.push(dist + dev * 1.5, g);
      }
    }
    charts.push({ id, faces, area, n: [nx, ny, nz] });
  }
  return charts;
}

// union-find merge of adjacent charts
function mergeCharts(A, chartOf, charts, { cosMax, maxArea, tinyArea, cosTiny }) {
  const { F, fn, fa, adj, elen } = A;
  const byId = new Map();
  for (const c of charts) byId.set(c.id, c);
  const parent = new Map();
  for (const c of charts) parent.set(c.id, c.id);
  const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r); while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n; } return r; };

  const canMerge = (ca, cb, cosLimit, areaLimit) => {
    if (ca.area + cb.area > areaLimit) return false;
    const nx = ca.n[0] + cb.n[0], ny = ca.n[1] + cb.n[1], nz = ca.n[2] + cb.n[2];
    const l = Math.hypot(nx, ny, nz);
    if (l < EPS) return false;
    const ux = nx / l, uy = ny / l, uz = nz / l;
    for (const c of [ca, cb]) {
      for (const f of c.faces) {
        if (fa[f] <= EPS) continue;
        if (fn[f * 3] * ux + fn[f * 3 + 1] * uy + fn[f * 3 + 2] * uz < cosLimit) return false;
      }
    }
    return true;
  };
  const doMerge = (ca, cb) => {
    // merge cb into ca
    for (const f of cb.faces) ca.faces.push(f);
    ca.area += cb.area;
    ca.n[0] += cb.n[0]; ca.n[1] += cb.n[1]; ca.n[2] += cb.n[2];
    cb.faces = []; cb.area = 0; cb.dead = true;
    parent.set(cb.id, ca.id);
  };
  const boundaries = () => {
    const m = new Map();
    for (let f = 0; f < F; f++) {
      const a = find(chartOf[f]);
      for (let e = 0; e < 3; e++) {
        const g = adj[f * 3 + e];
        if (g < 0 || g < f) continue;
        const b = find(chartOf[g]);
        if (a === b) continue;
        const key = a < b ? a + ':' + b : b + ':' + a;
        m.set(key, (m.get(key) || 0) + elen[f * 3 + e]);
      }
    }
    return [...m.entries()].map(([k, len]) => { const [a, b] = k.split(':').map(Number); return { a, b, len }; });
  };

  // pass 1: greedy merge along longest shared boundaries, strict cone
  for (let pass = 0; pass < 3; pass++) {
    const bs = boundaries().sort((x, y) => y.len - x.len);
    let merged = 0;
    for (const { a, b } of bs) {
      const ra = find(a), rb = find(b);
      if (ra === rb) continue;
      const ca = byId.get(ra), cb = byId.get(rb);
      if (canMerge(ca, cb, cosMax, maxArea)) { if (ca.area >= cb.area) doMerge(ca, cb); else doMerge(cb, ca); merged++; }
    }
    if (!merged) break;
  }
  // pass 2: tiny charts fold into a neighbour with a relaxed cone
  for (let pass = 0; pass < 3; pass++) {
    const bs = boundaries();
    const nb = new Map();
    for (const { a, b, len } of bs) {
      if (!nb.has(a)) nb.set(a, []); if (!nb.has(b)) nb.set(b, []);
      nb.get(a).push([b, len]); nb.get(b).push([a, len]);
    }
    const tiny = charts.filter((c) => !c.dead && c.area < tinyArea).sort((x, y) => x.area - y.area);
    let merged = 0;
    for (const c of tiny) {
      if (c.dead) continue;
      const list = (nb.get(c.id) || []).slice().sort((x, y) => y[1] - x[1]);
      for (const [other] of list) {
        const ro = find(other);
        if (ro === c.id) continue;
        const co = byId.get(ro);
        if (!co || co.dead) continue;
        if (canMerge(co, c, cosTiny, maxArea * 1.25)) { doMerge(co, c); merged++; break; }
      }
    }
    if (!merged) break;
  }
  for (let f = 0; f < F; f++) chartOf[f] = find(chartOf[f]);
  return charts.filter((c) => !c.dead);
}

// move faces that are mostly surrounded by another chart into it (de-jag chart borders)
function smoothBoundaries(A, chartOf, charts, cosMax) {
  const { F, fn, adj } = A;
  const byId = new Map();
  for (const c of charts) byId.set(c.id, c);
  const axis = new Map();
  for (const c of charts) { const l = Math.hypot(...c.n) || 1; axis.set(c.id, [c.n[0] / l, c.n[1] / l, c.n[2] / l]); }
  let moved = 0;
  for (let it = 0; it < 4; it++) {
    let m = 0;
    for (let f = 0; f < F; f++) {
      const own = chartOf[f];
      const a = adj[f * 3] >= 0 ? chartOf[adj[f * 3]] : -2;
      const b = adj[f * 3 + 1] >= 0 ? chartOf[adj[f * 3 + 1]] : -3;
      const c = adj[f * 3 + 2] >= 0 ? chartOf[adj[f * 3 + 2]] : -4;
      let target = -1;
      if (a === b && a !== own && a >= 0) target = a;
      else if (a === c && a !== own && a >= 0) target = a;
      else if (b === c && b !== own && b >= 0) target = b;
      if (target < 0) continue;
      const ax = axis.get(target);
      if (fn[f * 3] * ax[0] + fn[f * 3 + 1] * ax[1] + fn[f * 3 + 2] * ax[2] < cosMax) continue;
      chartOf[f] = target; m++;
    }
    moved += m;
    if (!m) break;
  }
  if (!moved) return;
  // rebuild chart face lists / sums
  for (const c of charts) { c.faces = []; c.area = 0; c.n = [0, 0, 0]; }
  for (let f = 0; f < F; f++) {
    const c = byId.get(chartOf[f]);
    c.faces.push(f); c.area += A.fa[f];
    c.n[0] += fn[f * 3] * A.fa[f]; c.n[1] += fn[f * 3 + 1] * A.fa[f]; c.n[2] += fn[f * 3 + 2] * A.fa[f];
  }
  for (const c of charts) if (!c.faces.length) c.dead = true;
  for (let k = charts.length - 1; k >= 0; k--) if (charts[k].dead) charts.splice(k, 1);
}

// after projection axes are fixed: fold tiny charts into the neighbour sharing the longest border,
// as long as none of the tiny chart's faces would flip under the neighbour's projection axis
function absorbSpecks(A, finalCharts, tinyArea) {
  const { F, tn, fa, adj, elen } = A;
  const owner = new Int32Array(F).fill(-1);
  finalCharts.forEach((c, i) => { for (const f of c.faces) owner[f] = i; c.area = 0; for (const f of c.faces) c.area += fa[f]; });
  const order = finalCharts.map((c, i) => i).filter((i) => finalCharts[i].area < tinyArea).sort((a, b) => finalCharts[a].area - finalCharts[b].area);
  for (const i of order) {
    const c = finalCharts[i];
    if (!c.faces.length || c.area >= tinyArea) continue;
    const border = new Map();
    for (const f of c.faces) {
      for (let e = 0; e < 3; e++) {
        const g = adj[f * 3 + e];
        if (g < 0 || owner[g] === i) continue;
        border.set(owner[g], (border.get(owner[g]) || 0) + elen[f * 3 + e]);
      }
    }
    const cands = [...border.entries()].sort((x, y) => y[1] - x[1]);
    for (const [j] of cands) {
      const n = finalCharts[j].n;
      let ok = true;
      for (const f of c.faces) {
        if (fa[f] <= EPS) continue;
        if (tn[f * 3] * n[0] + tn[f * 3 + 1] * n[1] + tn[f * 3 + 2] * n[2] < 0.12) { ok = false; break; }
      }
      if (!ok) continue;
      for (const f of c.faces) { finalCharts[j].faces.push(f); owner[f] = j; }
      finalCharts[j].area += c.area;
      c.faces = []; c.area = 0;
      break;
    }
  }
}

// ---------------------------------------------------------------- projection

function basisFor(n) {
  const [nx, ny, nz] = n;
  // helper axis least aligned with n
  let hx = 0, hy = 1, hz = 0;
  if (Math.abs(ny) > 0.8) { hx = 1; hy = 0; hz = 0; }
  let tx = hy * nz - hz * ny, ty = hz * nx - hx * nz, tz = hx * ny - hy * nx;
  const tl = Math.hypot(tx, ty, tz) || 1;
  tx /= tl; ty /= tl; tz /= tl;
  const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
  return [[tx, ty, tz], [bx, by, bz]];
}

// ---------------------------------------------------------------- packing

function packSkyline(rects, S) {
  // rects: [{w,h}] sorted; returns positions array or null
  const nodes = [{ x: 0, y: 0, w: S }];
  const pos = new Array(rects.length);
  for (let r = 0; r < rects.length; r++) {
    const { w, h } = rects[r];
    if (w > S || h > S) return null;
    let bestY = Infinity, bestX = 0, bestI = -1, bestWaste = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const x = nodes[i].x;
      if (x + w > S) break;
      let y = 0, rem = w, j = i;
      while (rem > 0 && j < nodes.length) { if (nodes[j].y > y) y = nodes[j].y; rem -= nodes[j].w; j++; }
      if (y + h > S) continue;
      // waste under the rect
      let waste = 0; rem = w; j = i;
      while (rem > 0 && j < nodes.length) { const ww = Math.min(rem, nodes[j].w); waste += (y - nodes[j].y) * ww; rem -= nodes[j].w; j++; }
      if (y < bestY || (y === bestY && waste < bestWaste)) { bestY = y; bestX = x; bestI = i; bestWaste = waste; }
    }
    if (bestI < 0) return null;
    pos[r] = [bestX, bestY];
    // update skyline
    const nn = { x: bestX, y: bestY + h, w };
    nodes.splice(bestI, 0, nn);
    let i = bestI + 1;
    while (i < nodes.length) {
      const prevEnd = nodes[i - 1].x + nodes[i - 1].w;
      if (nodes[i].x < prevEnd) {
        const shrink = prevEnd - nodes[i].x;
        nodes[i].x += shrink; nodes[i].w -= shrink;
        if (nodes[i].w <= 0) { nodes.splice(i, 1); continue; }
        break;
      }
      break;
    }
    for (let k = 0; k < nodes.length - 1; k++) {
      if (nodes[k].y === nodes[k + 1].y) { nodes[k].w += nodes[k + 1].w; nodes.splice(k + 1, 1); k--; }
    }
  }
  return pos;
}

// ---------------------------------------------------------------- main

export function unwrapMeshes(meshes, options = {}) {
  const S = Math.max(16, Math.round(options.textureSize ?? 1024));
  const padding = Math.max(0, Math.round(options.padding ?? 4));
  const maxAngle = options.maxAngle ?? 55;
  const cosMax = Math.cos((maxAngle * Math.PI) / 180);
  const cosSeed = Math.cos((Math.min(85, maxAngle * 1.2) * Math.PI) / 180);
  const cosTiny = Math.cos((Math.min(80, maxAngle + 22) * Math.PI) / 180);
  const maxChartFraction = options.maxChartFraction ?? 0.2;
  const list = Array.isArray(meshes) ? meshes : [];

  const analyses = list.map((m) => (m && m.positions && m.indices ? analyseMesh(m) : null));
  let grandArea = 0;
  for (const A of analyses) if (A) grandArea += A.totalArea;
  const maxArea = Math.max(grandArea * maxChartFraction, EPS);
  const tinyArea = maxArea * 0.06;

  // charts per mesh, each with 2D points
  const allCharts = []; // { mesh, faces, verts(orig idx), pts2d Float64Array, w, h }
  const perMesh = [];
  for (let mi = 0; mi < list.length; mi++) {
    const mesh = list[mi], A = analyses[mi];
    if (!A || A.F === 0) { perMesh.push(null); continue; }
    const chartOf = new Int32Array(A.F).fill(-1);
    let charts = growCharts(A, chartOf, 0, { cosMax, cosSeed, maxArea });
    smoothBoundaries(A, chartOf, charts, cosMax);
    charts = mergeCharts(A, chartOf, charts, { cosMax, maxArea, tinyArea, cosTiny });
    let nextId = charts.reduce((m, c) => Math.max(m, c.id), -1) + 1;

    // projection axis = true area-weighted normal; faces that would flip (or nearly) are split out
    const axisOf = (faces) => {
      let x = 0, y = 0, z = 0, sx = 0, sy = 0, sz = 0;
      for (const f of faces) {
        x += A.tn[f * 3] * A.fa[f]; y += A.tn[f * 3 + 1] * A.fa[f]; z += A.tn[f * 3 + 2] * A.fa[f];
        sx += A.fn[f * 3]; sy += A.fn[f * 3 + 1]; sz += A.fn[f * 3 + 2];
      }
      let l = Math.hypot(x, y, z);
      if (l > EPS) return [x / l, y / l, z / l];
      l = Math.hypot(sx, sy, sz);
      return l > EPS ? [sx / l, sy / l, sz / l] : [0, 1, 0];
    };
    const finalCharts = [];
    let queue = charts;
    for (let round = 0; round < 6 && queue.length; round++) {
      const redo = [];
      for (const c of queue) {
        const n = axisOf(c.faces);
        const keep = [], bad = [];
        for (const f of c.faces) {
          const d = A.tn[f * 3] * n[0] + A.tn[f * 3 + 1] * n[1] + A.tn[f * 3 + 2] * n[2];
          // folded sawtooth faces (true normal disagrees with the smoothed surface) are kept: they
          // are slivers of self-folded geometry and only overlap their own chart in UV
          const folded = A.tn[f * 3] * A.fn[f * 3] + A.tn[f * 3 + 1] * A.fn[f * 3 + 1] + A.tn[f * 3 + 2] * A.fn[f * 3 + 2] < 0.2;
          if (A.fa[f] > EPS && d < 0.05 && !folded && round < 5) bad.push(f); else keep.push(f);
        }
        for (const f of bad) chartOf[f] = -1;
        if (bad.length) redo.push(...bad);
        if (keep.length) finalCharts.push({ faces: keep, n: keep.length === c.faces.length ? n : axisOf(keep) });
      }
      if (!redo.length) break;
      // regrow charts on the leftover faces only (true normals: these are the sawtooth bits)
      const B = { ...A, fn: A.tn };
      const sub = growCharts(B, chartOf, nextId, { cosMax, cosSeed, maxArea });
      nextId += sub.length + 1;
      queue = sub;
    }
    // anything still unassigned becomes a single-face chart
    for (let f = 0; f < A.F; f++) {
      if (chartOf[f] === -1) {
        chartOf[f] = nextId++;
        const n = [A.tn[f * 3], A.tn[f * 3 + 1], A.tn[f * 3 + 2]];
        finalCharts.push({ faces: [f], n: Math.hypot(...n) > 0.5 ? n : [0, 1, 0] });
      }
    }
    absorbSpecks(A, finalCharts, tinyArea);
    for (let k = finalCharts.length - 1; k >= 0; k--) if (!finalCharts[k].faces.length) finalCharts.splice(k, 1);

    const P = mesh.positions, I = mesh.indices;
    const stamp = new Int32Array(A.V).fill(-1);
    const local = new Int32Array(A.V);
    let ci = 0;
    for (const c of finalCharts) {
      const [T, B] = basisFor(c.n);
      const verts = [];
      for (const f of c.faces) {
        for (let k = 0; k < 3; k++) {
          const v = I[f * 3 + k];
          if (stamp[v] !== ci) { stamp[v] = ci; local[v] = verts.length; verts.push(v); }
        }
      }
      const pts = new Float64Array(verts.length * 2);
      const hullIn = [];
      for (let i = 0; i < verts.length; i++) {
        const v = verts[i] * 3;
        const x = P[v] * T[0] + P[v + 1] * T[1] + P[v + 2] * T[2];
        const y = P[v] * B[0] + P[v + 1] * B[1] + P[v + 2] * B[2];
        pts[i * 2] = Number.isFinite(x) ? x : 0; pts[i * 2 + 1] = Number.isFinite(y) ? y : 0;
        hullIn.push([pts[i * 2], pts[i * 2 + 1]]);
      }
      // min-area bounding rectangle orientation from hull edges
      const hull = convexHull(hullIn);
      let bestA = Infinity, bestAng = 0;
      const angles = [0];
      for (let i = 0; i < hull.length; i++) {
        const a = hull[i], b = hull[(i + 1) % hull.length];
        angles.push(Math.atan2(b[1] - a[1], b[0] - a[0]));
      }
      for (const ang of angles) {
        const cs = Math.cos(-ang), sn = Math.sin(-ang);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [x, y] of hull) {
          const rx = x * cs - y * sn, ry = x * sn + y * cs;
          if (rx < x0) x0 = rx; if (rx > x1) x1 = rx; if (ry < y0) y0 = ry; if (ry > y1) y1 = ry;
        }
        const ar = (x1 - x0) * (y1 - y0);
        if (ar < bestA - 1e-15) { bestA = ar; bestAng = ang; }
      }
      const cs = Math.cos(-bestAng), sn = Math.sin(-bestAng);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < verts.length; i++) {
        const x = pts[i * 2], y = pts[i * 2 + 1];
        const rx = x * cs - y * sn, ry = x * sn + y * cs;
        pts[i * 2] = rx; pts[i * 2 + 1] = ry;
        if (rx < x0) x0 = rx; if (rx > x1) x1 = rx; if (ry < y0) y0 = ry; if (ry > y1) y1 = ry;
      }
      let w = x1 - x0, h = y1 - y0;
      for (let i = 0; i < verts.length; i++) { pts[i * 2] -= x0; pts[i * 2 + 1] -= y0; }
      if (h > w) { // rotate 90deg so charts are wide (better shelf packing); keeps winding (rotation)
        for (let i = 0; i < verts.length; i++) {
          const x = pts[i * 2], y = pts[i * 2 + 1];
          pts[i * 2] = h - y; pts[i * 2 + 1] = x;
        }
        [w, h] = [h, w];
      }
      let area2d = 0;
      for (const f of c.faces) area2d += A.fa[f];
      const chart = { mesh: mi, faces: c.faces, verts, pts, w: Math.max(w, 0), h: Math.max(h, 0), area: area2d, localOf: null };
      // local index lookup for faces (store per-face corners)
      const corners = new Int32Array(c.faces.length * 3);
      for (let i = 0; i < c.faces.length; i++) for (let k = 0; k < 3; k++) corners[i * 3 + k] = local[I[c.faces[i] * 3 + k]];
      chart.corners = corners;
      allCharts.push(chart);
      ci++;
    }
    perMesh.push({ A });
  }

  // ---- packing with uniform texel density, binary search on scale
  const placement = packAll(allCharts, S, padding);

  // ---- build output meshes
  const out = [];
  const chartsByMesh = list.map(() => []);
  allCharts.forEach((c, i) => chartsByMesh[c.mesh].push(i));
  for (let mi = 0; mi < list.length; mi++) {
    const mesh = list[mi];
    if (!perMesh[mi]) {
      const empty = { ...(mesh || {}) };
      empty.positions = mesh && mesh.positions ? mesh.positions.slice() : new Float32Array(0);
      empty.indices = mesh && mesh.indices ? mesh.indices.slice() : new Uint32Array(0);
      empty.uvs = new Float32Array((empty.positions.length / 3) * 2);
      out.push(empty);
      continue;
    }
    const ids = chartsByMesh[mi];
    let NV = 0, NT = 0;
    for (const id of ids) { NV += allCharts[id].verts.length; NT += allCharts[id].faces.length; }
    const P = mesh.positions;
    const pos = new Float32Array(NV * 3), uvs = new Float32Array(NV * 2), idx = new Uint32Array(NT * 3);
    const nrm = mesh.normals && mesh.normals.length === P.length ? new Float32Array(NV * 3) : null;
    const col = mesh.colors && mesh.colors.length === P.length ? new Float32Array(NV * 3) : null;
    const pid = mesh.partIds && mesh.partIds.length === P.length / 3 ? new Uint16Array(NV) : null;
    // keep original triangle order: record per original face its new corners
    const faceNew = new Uint32Array(perMesh[mi].A.F * 3);
    let vo = 0;
    for (const id of ids) {
      const c = allCharts[id], pl = placement[id];
      for (let i = 0; i < c.verts.length; i++) {
        const v = c.verts[i], o = vo + i;
        pos[o * 3] = P[v * 3]; pos[o * 3 + 1] = P[v * 3 + 1]; pos[o * 3 + 2] = P[v * 3 + 2];
        if (nrm) { nrm[o * 3] = mesh.normals[v * 3]; nrm[o * 3 + 1] = mesh.normals[v * 3 + 1]; nrm[o * 3 + 2] = mesh.normals[v * 3 + 2]; }
        if (col) { col[o * 3] = mesh.colors[v * 3]; col[o * 3 + 1] = mesh.colors[v * 3 + 1]; col[o * 3 + 2] = mesh.colors[v * 3 + 2]; }
        if (pid) pid[o] = mesh.partIds[v];
        const u = (pl.x + c.pts[i * 2] * pl.s) / S, vv = (pl.y + c.pts[i * 2 + 1] * pl.s) / S;
        uvs[o * 2] = Math.min(1, Math.max(0, Number.isFinite(u) ? u : 0));
        uvs[o * 2 + 1] = Math.min(1, Math.max(0, Number.isFinite(vv) ? vv : 0));
      }
      for (let i = 0; i < c.faces.length; i++) {
        const f = c.faces[i];
        faceNew[f * 3] = vo + c.corners[i * 3]; faceNew[f * 3 + 1] = vo + c.corners[i * 3 + 1]; faceNew[f * 3 + 2] = vo + c.corners[i * 3 + 2];
      }
      vo += c.verts.length;
    }
    idx.set(faceNew);
    const res = { ...mesh, positions: pos, indices: idx, uvs };
    if (nrm) res.normals = nrm; else delete res.normals;
    if (col) res.colors = col; else delete res.colors;
    if (pid) res.partIds = pid; else delete res.partIds;
    out.push(res);
  }
  return out;
}

function packAll(charts, S, padding) {
  const n = charts.length;
  const placement = new Array(n);
  if (!n) return placement;
  const order = charts.map((c, i) => i);
  let total2d = 0;
  for (const c of charts) total2d += Math.max(c.w * c.h, c.area);
  const margin = padding + 1; // +1 texel so conservative rasterisation never touches a neighbour
  const tryPack = (s, pad) => {
    const rects = order.map((i) => ({ i, w: Math.ceil(charts[i].w * s) + pad + 1, h: Math.ceil(charts[i].h * s) + pad + 1 }));
    rects.sort((a, b) => b.h - a.h || b.w - a.w);
    const pos = packSkyline(rects, S);
    if (!pos) return null;
    return rects.map((r, k) => ({ i: r.i, x: pos[k][0], y: pos[k][1], w: r.w, h: r.h }));
  };
  let pad = margin;
  let hi = Math.sqrt((S * S) / Math.max(total2d, EPS)) * 1.05;
  if (!Number.isFinite(hi) || hi <= 0) hi = 1;
  let lo = 0, best = null, bestS = 0;
  for (let attempt = 0; attempt < 4 && !best; attempt++) {
    lo = 0;
    for (let it = 0; it < 26; it++) {
      const mid = it === 0 ? hi * 0.5 : (lo + hi) / 2;
      const r = tryPack(mid, pad);
      if (r) { best = r; bestS = mid; lo = mid; } else hi = mid;
      if (hi - lo < hi * 0.004) break;
    }
    if (!best) {
      const r = tryPack(1e-9, pad);
      if (r) { best = r; bestS = 1e-9; } else { pad = Math.max(0, Math.floor(pad / 2)); hi = Math.sqrt((S * S) / Math.max(total2d, EPS)); }
    }
  }
  if (!best) {
    // hopeless (way too many charts for the texture): grid them in tiny cells; may touch but stays in range
    const g = Math.ceil(Math.sqrt(n));
    const cell = S / g;
    let maxDim = 0;
    for (const c of charts) maxDim = Math.max(maxDim, c.w, c.h);
    const s = (cell * 0.8) / Math.max(maxDim, EPS);
    for (let i = 0; i < n; i++) placement[i] = { x: (i % g) * cell + cell * 0.1, y: Math.floor(i / g) * cell + cell * 0.1, s };
    return placement;
  }
  const off = (pad + 1) / 2;
  for (const r of best) placement[r.i] = { x: r.x + off, y: r.y + off, s: bestS };
  return placement;
}
