// Small triangle BVH for ray casting (ambient occlusion, shadow catchers).
//
//   const bvh = buildBVH(tris, twoSided?)  tris: Float32Array(9 * T), three xyz corners per triangle (CCW
//                                          = front); twoSided: optional Uint8Array(T), 1 = no back side
//   bvh.intersect(ox,oy,oz, dx,dy,dz, tmin, tmax) -> nearest hit distance in (tmin, tmax), or Infinity;
//                                          afterwards bvh.backHit() tells whether that hit was on the back
//                                          side of a one-sided triangle (i.e. the ray started inside a solid),
//                                          bvh.hitTriangle() the index (into `tris`) of the triangle hit and
//                                          bvh.hitU() / hitV() its barycentrics: point = (1-u-v) c0 + u c1 + v c2
//
// Binned-SAH build (16 bins, leaves <= 4 triangles), flat typed-array nodes, near-child-first stack
// traversal, Moller-Trumbore, two-sided (no backface culling). Pure JS, no allocation per ray.

const BINS = 16;
const LEAF = 4;

export function buildBVH(tris, twoSided = null) {
  const T = (tris.length / 9) | 0;
  // per-triangle bounds + centroids
  const cmin = new Float32Array(T * 3), cmax = new Float32Array(T * 3), cen = new Float32Array(T * 3);
  for (let t = 0; t < T; t++) {
    const o = t * 9;
    for (let k = 0; k < 3; k++) {
      const a = tris[o + k], b = tris[o + 3 + k], c = tris[o + 6 + k];
      const lo = Math.min(a, b, c), hi = Math.max(a, b, c);
      cmin[t * 3 + k] = lo; cmax[t * 3 + k] = hi; cen[t * 3 + k] = (lo + hi) * 0.5;
    }
  }
  const order = new Uint32Array(T);
  for (let i = 0; i < T; i++) order[i] = i;

  const maxNodes = Math.max(1, 2 * T);
  const bmin = new Float32Array(maxNodes * 3), bmax = new Float32Array(maxNodes * 3);
  const right = new Int32Array(maxNodes), start = new Int32Array(maxNodes), count = new Int32Array(maxNodes);
  let nodes = 0;

  const binCnt = new Int32Array(BINS);
  const binMin = new Float32Array(BINS * 3), binMax = new Float32Array(BINS * 3);
  const leftArea = new Float64Array(BINS), leftCnt = new Int32Array(BINS);
  const area = (x0, y0, z0, x1, y1, z1) => {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    return dx < 0 ? 0 : dx * dy + dy * dz + dz * dx;
  };

  // explicit stack of [node, begin, end]
  const stack = [];
  const makeNode = (s, e) => {
    const n = nodes++;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = s; i < e; i++) {
      const t = order[i] * 3;
      if (cmin[t] < x0) x0 = cmin[t]; if (cmin[t + 1] < y0) y0 = cmin[t + 1]; if (cmin[t + 2] < z0) z0 = cmin[t + 2];
      if (cmax[t] > x1) x1 = cmax[t]; if (cmax[t + 1] > y1) y1 = cmax[t + 1]; if (cmax[t + 2] > z1) z1 = cmax[t + 2];
    }
    bmin[n * 3] = x0; bmin[n * 3 + 1] = y0; bmin[n * 3 + 2] = z0;
    bmax[n * 3] = x1; bmax[n * 3 + 1] = y1; bmax[n * 3 + 2] = z1;
    start[n] = s; count[n] = e - s; right[n] = -1;
    stack.push(n, s, e);
    return n;
  };
  if (T > 0) makeNode(0, T);

  while (stack.length) {
    const e = stack.pop(), s = stack.pop(), n = stack.pop();
    const N = e - s;
    if (N <= LEAF) continue;
    // centroid bounds
    let c0 = [Infinity, Infinity, Infinity], c1 = [-Infinity, -Infinity, -Infinity];
    for (let i = s; i < e; i++) {
      const t = order[i] * 3;
      for (let k = 0; k < 3; k++) { const v = cen[t + k]; if (v < c0[k]) c0[k] = v; if (v > c1[k]) c1[k] = v; }
    }
    let bestAxis = -1, bestBin = -1, bestCost = Infinity;
    for (let axis = 0; axis < 3; axis++) {
      const ext = c1[axis] - c0[axis];
      if (!(ext > 1e-9)) continue;
      const scale = BINS / ext;
      binCnt.fill(0); binMin.fill(Infinity); binMax.fill(-Infinity);
      for (let i = s; i < e; i++) {
        const t = order[i];
        let b = ((cen[t * 3 + axis] - c0[axis]) * scale) | 0;
        if (b >= BINS) b = BINS - 1;
        binCnt[b]++;
        for (let k = 0; k < 3; k++) {
          if (cmin[t * 3 + k] < binMin[b * 3 + k]) binMin[b * 3 + k] = cmin[t * 3 + k];
          if (cmax[t * 3 + k] > binMax[b * 3 + k]) binMax[b * 3 + k] = cmax[t * 3 + k];
        }
      }
      // sweep left
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, cnt = 0;
      for (let b = 0; b < BINS - 1; b++) {
        if (binCnt[b]) {
          cnt += binCnt[b];
          x0 = Math.min(x0, binMin[b * 3]); y0 = Math.min(y0, binMin[b * 3 + 1]); z0 = Math.min(z0, binMin[b * 3 + 2]);
          x1 = Math.max(x1, binMax[b * 3]); y1 = Math.max(y1, binMax[b * 3 + 1]); z1 = Math.max(z1, binMax[b * 3 + 2]);
        }
        leftCnt[b] = cnt; leftArea[b] = cnt ? area(x0, y0, z0, x1, y1, z1) : 0;
      }
      x0 = y0 = z0 = Infinity; x1 = y1 = z1 = -Infinity; cnt = 0;
      for (let b = BINS - 1; b > 0; b--) {
        if (binCnt[b]) {
          cnt += binCnt[b];
          x0 = Math.min(x0, binMin[b * 3]); y0 = Math.min(y0, binMin[b * 3 + 1]); z0 = Math.min(z0, binMin[b * 3 + 2]);
          x1 = Math.max(x1, binMax[b * 3]); y1 = Math.max(y1, binMax[b * 3 + 1]); z1 = Math.max(z1, binMax[b * 3 + 2]);
        }
        const lc = leftCnt[b - 1];
        if (!lc || !cnt) continue;
        const cost = lc * leftArea[b - 1] + cnt * area(x0, y0, z0, x1, y1, z1);
        if (cost < bestCost) { bestCost = cost; bestAxis = axis; bestBin = b; }
      }
    }
    let mid;
    if (bestAxis < 0) {
      mid = s + (N >> 1); // all centroids coincide: split by count
    } else {
      const ext = c1[bestAxis] - c0[bestAxis], scale = BINS / ext;
      let i = s, j = e - 1;
      while (i <= j) {
        let b = ((cen[order[i] * 3 + bestAxis] - c0[bestAxis]) * scale) | 0;
        if (b >= BINS) b = BINS - 1;
        if (b < bestBin) i++;
        else { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; j--; }
      }
      mid = i;
      if (mid <= s || mid >= e) mid = s + (N >> 1);
    }
    count[n] = 0; // interior
    const L = makeNode(s, mid);
    right[n] = makeNode(mid, e);
    start[n] = L; // interior nodes keep their left child in start[]
  }

  // packed triangle data in leaf order: v0, e1, e2
  const tri = new Float32Array(T * 9);
  const two = new Uint8Array(T);
  for (let i = 0; i < T; i++) {
    if (twoSided && twoSided[order[i]]) two[i] = 1;
    const o = order[i] * 9, d = i * 9;
    const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
    tri[d] = ax; tri[d + 1] = ay; tri[d + 2] = az;
    tri[d + 3] = tris[o + 3] - ax; tri[d + 4] = tris[o + 4] - ay; tri[d + 5] = tris[o + 5] - az;
    tri[d + 6] = tris[o + 6] - ax; tri[d + 7] = tris[o + 7] - ay; tri[d + 8] = tris[o + 8] - az;
  }

  // interleaved node bounds (minx,maxx,miny,maxy,minz,maxz) for cache locality in traversal
  const bb = new Float32Array(Math.max(1, nodes) * 6);
  for (let n = 0; n < nodes; n++) {
    bb[n * 6] = bmin[n * 3]; bb[n * 6 + 1] = bmax[n * 3];
    bb[n * 6 + 2] = bmin[n * 3 + 1]; bb[n * 6 + 3] = bmax[n * 3 + 1];
    bb[n * 6 + 4] = bmin[n * 3 + 2]; bb[n * 6 + 5] = bmax[n * 3 + 2];
  }
  const stk = new Int32Array(Math.max(64, nodes + 2)); // never overflows, however unbalanced the tree
  let ox = 0, oy = 0, oz = 0, ix = 0, iy = 0, iz = 0, tmin = 0;
  const inv0 = (d) => 1 / (d > 1e-12 || d < -1e-12 ? d : 1e-12);
  function slab(c) {
    const b = c * 6;
    let t0 = (bb[b] - ox) * ix, t1 = (bb[b + 1] - ox) * ix;
    let lo = t0 < t1 ? t0 : t1, hi = t0 < t1 ? t1 : t0;
    t0 = (bb[b + 2] - oy) * iy; t1 = (bb[b + 3] - oy) * iy;
    if (t0 > t1) { const q = t0; t0 = t1; t1 = q; }
    if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
    if (hi < lo) return Infinity;
    t0 = (bb[b + 4] - oz) * iz; t1 = (bb[b + 5] - oz) * iz;
    if (t0 > t1) { const q = t0; t0 = t1; t1 = q; }
    if (t0 > lo) lo = t0; if (t1 < hi) hi = t1;
    if (hi < lo || hi < tmin) return Infinity;
    return lo > tmin ? lo : tmin;
  }
  function intersect(rox, roy, roz, dx, dy, dz, rtmin, tmax) {
    if (nodes === 0) return Infinity;
    ox = rox; oy = roy; oz = roz; tmin = rtmin;
    ix = inv0(dx); iy = inv0(dy); iz = inv0(dz);
    let best = tmax, sp = 0, bestDet = 0, bestTwo = 0, bestI = -1, bestU = 0, bestV = 0;
    stk[sp++] = 0;
    while (sp > 0) {
      const n = stk[--sp];
      const cnt = count[n];
      if (cnt > 0) {
        const s = start[n];
        for (let i = s; i < s + cnt; i++) {
          const d = i * 9;
          const e1x = tri[d + 3], e1y = tri[d + 4], e1z = tri[d + 5];
          const e2x = tri[d + 6], e2y = tri[d + 7], e2z = tri[d + 8];
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (det > -1e-12 && det < 1e-12) continue;
          const inv = 1 / det;
          const tx = ox - tri[d], ty = oy - tri[d + 1], tz = oz - tri[d + 2];
          const u = (tx * px + ty * py + tz * pz) * inv;
          if (u < 0 || u > 1) continue;
          const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < 0 || u + v > 1) continue;
          const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (t > tmin && t < best) { best = t; bestDet = det; bestTwo = two[i]; bestI = i; bestU = u; bestV = v; }
        }
        continue;
      }
      // interior: test both children, push far first
      const l = start[n], r = right[n];
      const tl = slab(l), tr = slab(r);
      if (tl < tr) {
        if (tr < best) stk[sp++] = r;
        if (tl < best) stk[sp++] = l;
      } else {
        if (tl < best) stk[sp++] = l;
        if (tr < best) stk[sp++] = r;
      }
    }
    back = best < tmax && bestDet < 0 && !bestTwo;
    if (best < tmax) { hitI = order[bestI]; hitU = bestU; hitV = bestV; } else hitI = -1;
    return best < tmax ? best : Infinity;
  }
  let back = false, hitI = -1, hitU = 0, hitV = 0;

  return { intersect, backHit: () => back, hitTriangle: () => hitI, hitU: () => hitU, hitV: () => hitV, triangleCount: T, nodeCount: nodes };
}
