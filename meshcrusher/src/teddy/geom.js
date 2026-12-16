// Small 2D geometry helpers for the Teddy module (pure JS, no deps).

export const orient2 = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

/** > 0 when d lies inside the circumcircle of the CCW triangle abc. */
export function inCircle(ax, ay, bx, by, cx, cy, dx, dy) {
  const adx = ax - dx, ady = ay - dy, bdx = bx - dx, bdy = by - dy, cdx = cx - dx, cdy = cy - dy;
  const ad = adx * adx + ady * ady, bd = bdx * bdx + bdy * bdy, cd = cdx * cdx + cdy * cdy;
  return adx * (bdy * cd - bd * cdy) - ady * (bdx * cd - bd * cdx) + ad * (bdx * cdy - bdy * cdx);
}

export function segDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + t * dx - px, qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

export function polygonArea(pts) {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a * 0.5;
}

export function bounds2(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Uniform grid over the segments of a closed polygon: fast distance-to-boundary and
 * point-in-polygon queries.
 */
export class SegGrid {
  constructor(pts) {
    const n = pts.length;
    this.n = n;
    const x = (this.x = new Float64Array(n)), y = (this.y = new Float64Array(n));
    for (let i = 0; i < n; i++) { x[i] = pts[i][0]; y[i] = pts[i][1]; }
    const b = bounds2(pts);
    const w = Math.max(b.maxX - b.minX, 1e-9), h = Math.max(b.maxY - b.minY, 1e-9);
    let per = 0;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; per += Math.hypot(x[j] - x[i], y[j] - y[i]); }
    let cs = Math.max((per / Math.max(n, 1)) * 2, Math.max(w, h) / 256, 1e-9);
    this.cs = cs;
    this.minX = b.minX; this.minY = b.minY; this.maxX = b.maxX; this.maxY = b.maxY;
    const nx = (this.nx = Math.max(1, Math.ceil(w / cs) + 1));
    const ny = (this.ny = Math.max(1, Math.ceil(h / cs) + 1));
    const counts = new Int32Array(nx * ny + 1);
    const forCells = (i, fn) => {
      const j = (i + 1) % n;
      const x0 = this.cx(Math.min(x[i], x[j])), x1 = this.cx(Math.max(x[i], x[j]));
      const y0 = this.cy(Math.min(y[i], y[j])), y1 = this.cy(Math.max(y[i], y[j]));
      for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) fn(cy * nx + cx);
    };
    for (let i = 0; i < n; i++) forCells(i, (c) => counts[c + 1]++);
    for (let c = 0; c < nx * ny; c++) counts[c + 1] += counts[c];
    const fill = counts.slice();
    const items = new Int32Array(counts[nx * ny]);
    for (let i = 0; i < n; i++) forCells(i, (c) => { items[fill[c]++] = i; });
    this.start = counts; this.items = items;
    this.stamp = new Int32Array(n); this.stampId = 0;
  }
  cx(v) { const c = Math.floor((v - this.minX) / this.cs); return c < 0 ? 0 : c >= this.nx ? this.nx - 1 : c; }
  cy(v) { const c = Math.floor((v - this.minY) / this.cs); return c < 0 ? 0 : c >= this.ny ? this.ny - 1 : c; }

  /** distance from (px,py) to the polygon boundary */
  dist(px, py) {
    const { nx, ny, start, items, x, y, n } = this;
    const cx = this.cx(px), cy = this.cy(py);
    // extra distance if the point lies outside the grid
    const ox = Math.max(0, this.minX - px, px - this.maxX), oy = Math.max(0, this.minY - py, py - this.maxY);
    const outside = Math.hypot(ox, oy);
    let best = Infinity;
    const maxR = Math.max(nx, ny);
    const sid = ++this.stampId;
    const visit = (c) => {
      for (let k = start[c], e = start[c + 1]; k < e; k++) {
        const i = items[k];
        if (this.stamp[i] === sid) continue;
        this.stamp[i] = sid;
        const j = i + 1 === n ? 0 : i + 1;
        const d = segDist2(px, py, x[i], y[i], x[j], y[j]);
        if (d < best) best = d;
      }
    };
    for (let r = 0; r <= maxR; r++) {
      const y0 = cy - r, y1 = cy + r, x0 = cx - r, x1 = cx + r;
      for (let gx = x0; gx <= x1; gx++) {
        if (gx < 0 || gx >= nx) continue;
        if (y0 >= 0 && y0 < ny) visit(y0 * nx + gx);
        if (y1 !== y0 && y1 >= 0 && y1 < ny) visit(y1 * nx + gx);
      }
      for (let gy = y0 + 1; gy <= y1 - 1; gy++) {
        if (gy < 0 || gy >= ny) continue;
        if (x0 >= 0 && x0 < nx) visit(gy * nx + x0);
        if (x1 !== x0 && x1 >= 0 && x1 < nx) visit(gy * nx + x1);
      }
      if (best < Infinity) {
        const reach = r * this.cs + outside;
        if (best <= reach * reach) break;
      }
    }
    return Math.sqrt(best);
  }

  /** even-odd point in polygon */
  inside(px, py) {
    if (px < this.minX || px > this.maxX || py < this.minY || py > this.maxY) return false;
    const { nx, start, items, x, y, n } = this;
    const cy = this.cy(py), cx0 = this.cx(px);
    const sid = ++this.stampId;
    let c = false;
    for (let gx = cx0; gx < nx; gx++) {
      const cell = cy * nx + gx;
      for (let k = start[cell], e = start[cell + 1]; k < e; k++) {
        const i = items[k];
        if (this.stamp[i] === sid) continue;
        this.stamp[i] = sid;
        const j = i + 1 === n ? 0 : i + 1;
        const yi = y[i], yj = y[j];
        if ((yi > py) !== (yj > py)) {
          const xc = x[i] + ((py - yi) * (x[j] - x[i])) / (yj - yi);
          if (px < xc) c = !c;
        }
      }
    }
    return c;
  }
}
