// Hashed uniform grid over 3D points (counting-sort buckets, no Maps in hot loops).

export function hashCell(ix, iy, iz) {
  let h = Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return (h ^ (h >>> 12)) >>> 0;
}

/**
 * Grid of boxes: every item is inserted into each cell its AABB overlaps, so a query is a single
 * bucket lookup. Items inside a bucket stay in ascending index order.
 * boxes: flat [minx,miny,minz,maxx,maxy,maxz] * n
 */
export class BoxGrid {
  constructor(boxes, n, cell, maxCellsPerItem = 4096) {
    this.cell = cell > 0 && Number.isFinite(cell) ? cell : 1;
    const inv = 1 / this.cell;
    const range = (i) => {
      const r = [];
      for (let k = 0; k < 3; k++) {
        let a = Math.floor(boxes[i * 6 + k] * inv), b = Math.floor(boxes[i * 6 + 3 + k] * inv);
        if (!Number.isFinite(a) || !Number.isFinite(b)) { a = 0; b = 0; }
        r.push(a, b);
      }
      return r;
    };
    let total = 0;
    for (let i = 0; i < n; i++) {
      const [x0, x1, y0, y1, z0, z1] = range(i);
      total += Math.min(maxCellsPerItem, (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1));
    }
    let size = 1;
    while (size < total * 1.5 + 2) size <<= 1;
    this.mask = size - 1;
    const count = new Int32Array(size + 1);
    const last = new Int32Array(size).fill(-1);
    const visit = (i, fn) => {
      const [x0, x1, y0, y1, z0, z1] = range(i);
      let c = 0;
      for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        if (c++ >= maxCellsPerItem) return;
        fn(hashCell(x, y, z) & this.mask);
      }
    };
    for (let i = 0; i < n; i++) visit(i, (b) => { if (last[b] !== i) { last[b] = i; count[b + 1]++; } });
    for (let i = 0; i < size; i++) count[i + 1] += count[i];
    const fill = count.slice(0, size);
    const items = new Int32Array(count[size]);
    last.fill(-1);
    for (let i = 0; i < n; i++) visit(i, (b) => { if (last[b] !== i) { last[b] = i; items[fill[b]++] = i; } });
    this.start = count; this.items = items;
  }
  bucket(x, y, z) {
    const inv = 1 / this.cell;
    return hashCell(Math.floor(x * inv), Math.floor(y * inv), Math.floor(z * inv)) & this.mask;
  }
}

export class PointGrid {
  /** pts: flat xyz array, n points, cell size */
  constructor(pts, n, cell) {
    this.pts = pts; this.n = n; this.cell = cell > 0 && Number.isFinite(cell) ? cell : 1;
    let size = 1;
    while (size < n * 2) size <<= 1;
    this.mask = size - 1;
    const start = new Int32Array(size + 1);
    const bucketOf = new Int32Array(n);
    const inv = 1 / this.cell;
    for (let i = 0; i < n; i++) {
      const b = hashCell(Math.floor(pts[i * 3] * inv), Math.floor(pts[i * 3 + 1] * inv), Math.floor(pts[i * 3 + 2] * inv)) & this.mask;
      bucketOf[i] = b; start[b + 1]++;
    }
    for (let i = 0; i < size; i++) start[i + 1] += start[i];
    const fill = start.slice(0, size);
    const items = new Int32Array(n);
    for (let i = 0; i < n; i++) items[fill[bucketOf[i]]++] = i;
    this.start = start; this.items = items;
    this._seen = new Int32Array(27);
  }
  /** collect unique bucket ids of the 27 cells around (x,y,z) into this._seen; returns count */
  buckets(x, y, z) {
    const inv = 1 / this.cell;
    const ix = Math.floor(x * inv), iy = Math.floor(y * inv), iz = Math.floor(z * inv);
    const seen = this._seen;
    let ns = 0;
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const b = hashCell(ix + dx, iy + dy, iz + dz) & this.mask;
      let dup = false;
      for (let k = 0; k < ns; k++) if (seen[k] === b) { dup = true; break; }
      if (!dup) seen[ns++] = b;
    }
    return ns;
  }
  /** nearest point index within ~1 cell (or -1). filter(i) optional */
  nearest(x, y, z, filter) {
    const ns = this.buckets(x, y, z);
    let best = -1, bd = Infinity;
    const P = this.pts;
    for (let k = 0; k < ns; k++) {
      const b = this._seen[k];
      for (let j = this.start[b]; j < this.start[b + 1]; j++) {
        const i = this.items[j];
        if (filter && !filter(i)) continue;
        const dx = P[i * 3] - x, dy = P[i * 3 + 1] - y, dz = P[i * 3 + 2] - z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bd) { bd = d; best = i; }
      }
    }
    return best;
  }
}
