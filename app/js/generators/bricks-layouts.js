/* Tileable Art: layout algorithms for the "Bricks & Tiles" generator (bricks.js).
 *
 * Every layout fills a torus of gw x gh whole cells with rectangles. The tile is the unit square, a cell is
 * 1/gw wide and 1/gh tall, and whatever leaves on one side comes back on the other. Working on whole cells is
 * what makes the wrap-around exact: no gaps, no overlaps, nothing special about the tile border.
 *
 *   buildLayout(params) -> { gw, gh, unit, count, x, y, w, h, kind }
 *
 * x, y (lower-left cell, 0 <= x < gw, 0 <= y < gh), w, h are Int32Arrays measured in cells. `kind` is 1 for the
 * secondary bricks of a pattern (headers, small tiles, alternate bricks) so they can be given a second colour.
 * `unit` is the short side of the nominal smallest brick in tile units: mortar width, corner rounding, bevels
 * and the scale of the surface detail are all measured against it.
 *
 * This file has no DOM or WebGL dependencies, so it also runs under Node for testing.
 */
import { mulberry32, hash32 } from '../engine/util.js';

const clampInt = (v, a, b) => Math.max(a, Math.min(b, Math.round(+v || 0)));
const mod = (a, n) => ((a % n) + n) % n;

/** Round n to a multiple of m (at least one multiple). */
const snap = (n, m) => Math.max(m, Math.round(n / m) * m);

/** A set of rectangles on a W x H torus, optionally with a map of which rectangle owns each cell. */
class Tiling {
  constructor(W, H, track = false) {
    this.W = W;
    this.H = H;
    this.own = track ? new Int32Array(W * H).fill(-1) : null;
    this.x = []; this.y = []; this.w = []; this.h = []; this.kind = []; this.dead = [];
    this.unit = 0;
  }

  /** Owner of a cell (-1 = empty). Coordinates may be any integers. */
  at(x, y) {
    const W = this.W, H = this.H;
    x %= W; if (x < 0) x += W;
    y %= H; if (y < 0) y += H;
    return this.own[y * W + x];
  }

  isFree(x, y, w, h) {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (this.at(x + i, y + j) >= 0) return false;
    return true;
  }

  paint(x, y, w, h, id) {
    const W = this.W, H = this.H, own = this.own;
    for (let j = 0; j < h; j++) {
      const row = mod(y + j, H) * W;
      for (let i = 0; i < w; i++) own[row + mod(x + i, W)] = id;
    }
  }

  add(x, y, w, h, kind = 0) {
    x = mod(x, this.W);
    y = mod(y, this.H);
    const id = this.x.length;
    this.x.push(x); this.y.push(y); this.w.push(w); this.h.push(h); this.kind.push(kind); this.dead.push(0);
    if (this.own) this.paint(x, y, w, h, id);
    return id;
  }

  /** The rectangle that shares the whole of one side of `a` (0 right, 1 left, 2 up, 3 down), or -1. */
  flush(a, dir) {
    const W = this.W, H = this.H, x = this.x[a], y = this.y[a], w = this.w[a], h = this.h[a];
    let n;
    if (dir === 0) {
      n = this.at(x + w, y);
      return (n >= 0 && n !== a && this.x[n] === mod(x + w, W) && this.y[n] === y && this.h[n] === h && w + this.w[n] <= W) ? n : -1;
    }
    if (dir === 1) {
      n = this.at(x - 1, y);
      return (n >= 0 && n !== a && mod(this.x[n] + this.w[n], W) === x && this.y[n] === y && this.h[n] === h && w + this.w[n] <= W) ? n : -1;
    }
    if (dir === 2) {
      n = this.at(x, y + h);
      return (n >= 0 && n !== a && this.y[n] === mod(y + h, H) && this.x[n] === x && this.w[n] === w && h + this.h[n] <= H) ? n : -1;
    }
    n = this.at(x, y - 1);
    return (n >= 0 && n !== a && mod(this.y[n] + this.h[n], H) === y && this.x[n] === x && this.w[n] === w && h + this.h[n] <= H) ? n : -1;
  }

  /** Merge rectangle n (the flush neighbour of a on side dir) into a. */
  absorb(a, n, dir) {
    this.paint(this.x[n], this.y[n], this.w[n], this.h[n], a);
    if (dir === 0) this.w[a] += this.w[n];
    else if (dir === 1) { this.x[a] = this.x[n]; this.w[a] += this.w[n]; }
    else if (dir === 2) this.h[a] += this.h[n];
    else { this.y[a] = this.y[n]; this.h[a] += this.h[n]; }
    this.dead[n] = 1;
  }

  /** Short side (tile units) of the smallest rectangle. */
  shortSide() {
    let s = Infinity;
    for (let i = 0; i < this.x.length; i++) if (!this.dead[i]) s = Math.min(s, this.w[i] / this.W, this.h[i] / this.H);
    return s;
  }

  /** Width / height of a w x h block in real proportions, as a number >= 1. */
  aspect(w, h) {
    const a = (w * this.H) / (h * this.W);
    return a >= 1 ? a : 1 / a;
  }
}

// ====================================================================================== classic bonds

/** Courses of equal bricks, each course shifted against the one below. */
function running(p, rnd, twoTone) {
  const cols = clampInt(p.columns, 1, 64);
  const mode = p.offset;
  const L = mode === 'third' ? 3 : mode === 'quarter' ? 4 : mode === 'random' ? 12 : 2;   // cells per brick
  const period = mode === 'third' ? 3 : mode === 'quarter' ? 4 : 2;                       // courses per stagger cycle
  const rows = snap(clampInt(p.rows, 1, 96), period);
  const T = new Tiling(cols * L, rows);
  const shift = new Int32Array(rows);
  if (mode === 'random') {
    // Any shift, but never closer than a quarter brick to the joints of the courses above and below.
    const far = (a, b) => { const d = mod(a - b, L); return Math.min(d, L - d) >= 3; };
    for (let r = 1; r < rows; r++) {
      const ok = [];
      for (let s = 0; s < L; s++) if (far(s, shift[r - 1]) && (r < rows - 1 || far(s, shift[0]))) ok.push(s);
      shift[r] = ok[(rnd() * ok.length) | 0];
    }
  } else {
    for (let r = 0; r < rows; r++) shift[r] = r % period;
  }
  for (let r = 0; r < rows; r++) {
    const kind = mode === 'third' ? (r % 3 === 0 ? 1 : 0) : (r & 1);
    for (let c = 0; c < cols; c++) T.add(c * L + shift[r], r, L, 1, kind);
  }
  return T;
}

/** A plain grid. */
function stack(p, rnd, twoTone) {
  let cols = clampInt(p.columns, 1, 64), rows = clampInt(p.rows, 1, 96);
  if (twoTone) { cols = snap(cols, 2); rows = snap(rows, 2); }      // a chequerboard needs even counts to wrap
  const T = new Tiling(cols, rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) T.add(c, r, 1, 1, (c + r) & 1);
  return T;
}

/** Flemish bond: stretcher, header, stretcher, header in every course, headers centred over stretchers. */
function flemish(p) {
  const k = Math.max(1, Math.round(clampInt(p.columns, 1, 64) / 1.5));
  const rows = snap(clampInt(p.rows, 1, 96), 2);
  const T = new Tiling(6 * k, rows);                                // one cell = a quarter brick
  for (let r = 0; r < rows; r++) {
    const s = (r & 1) * 3;
    for (let i = 0; i < k; i++) { T.add(6 * i + s, r, 4, 1, 0); T.add(6 * i + 4 + s, r, 2, 1, 1); }
  }
  return T;
}

/** English bond: a course of stretchers, then a course of headers. */
function english(p) {
  const k = clampInt(p.columns, 1, 64);
  const rows = snap(clampInt(p.rows, 1, 96), 2);
  const T = new Tiling(4 * k, rows);
  for (let r = 0; r < rows; r++) {
    if (r & 1) for (let i = 0; i < 2 * k; i++) T.add(2 * i + 1, r, 2, 1, 1);
    else for (let i = 0; i < k; i++) T.add(4 * i, r, 4, 1, 0);
  }
  return T;
}

// ====================================================================================== modular patterns

/** 90 degree herringbone of L x 1 bricks. Cells on the same diagonal band belong to the same kind of brick. */
function herringbone(p) {
  const L = clampInt(p.ratio, 2, 8), n = 2 * L * clampInt(p.repeats, 1, 16);
  const T = new Tiling(n, n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const m = mod(x - y, 2 * L);
    if (m === 0) T.add(x, y, L, 1, 0);
    else if (m === 2 * L - 1) T.add(x, y, 1, L, 1);
  }
  return T;
}

/** Basket weave: squares of L bricks side by side, turned a quarter turn from square to square. */
function basket(p) {
  const L = clampInt(p.ratio, 2, 8), k = clampInt(p.repeats, 1, 16), n = 2 * L * k;
  const T = new Tiling(n, n);
  for (let by = 0; by < 2 * k; by++) for (let bx = 0; bx < 2 * k; bx++) {
    for (let i = 0; i < L; i++) {
      if ((bx + by) & 1) T.add(bx * L + i, by * L, 1, L, 1);
      else T.add(bx * L, by * L + i, L, 1, 0);
    }
  }
  return T;
}

/** Pinwheel / windmill: four L x 1 bricks chasing each other around a small square. */
function pinwheel(p) {
  const L = clampInt(p.ratio, 2, 8), k = clampInt(p.repeats, 1, 16), B = L + 1, n = B * k;
  const T = new Tiling(n, n);
  for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) {
    const X = i * B, Y = j * B;
    T.add(X, Y, L, 1, 0);
    T.add(X + L, Y, 1, L, 0);
    T.add(X + 1, Y + L, L, 1, 0);
    T.add(X, Y + 1, 1, L, 0);
    T.add(X + 1, Y + 1, L - 1, L - 1, 1);
  }
  return T;
}

/** Hopscotch: a large square and a small one (the Pythagorean tiling). No joint runs on for long. */
function hopscotch(p) {
  const a = clampInt(p.ratio, 2, 8), q = a * a + 1, n = q * clampInt(p.repeats, 1, 16);
  const T = new Tiling(n, n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if ((a * x + y) % q !== 0) continue;                           // lattice generated by (a, 1) and (-1, a)
    T.add(x, y, a, a, 0);
    T.add(x + a, y, 1, 1, 1);
  }
  return T;
}

// ====================================================================================== space-filling layouts

function randomSizes(p) {
  const W = clampInt(p.gridX, 1, 96), H = clampInt(p.gridY, 1, 96);
  const minS = clampInt(p.minSize, 1, 32);
  const maxS = Math.max(minS, clampInt(p.maxSize, 1, 64));
  const elong = Math.max(1, +p.elongation || 1);
  return { W, H, minS, maxS, elong };
}

/** Split `total` cells into n runs of at least m cells, of moderately different lengths. */
function unevenParts(total, n, m, rnd) {
  const extra = total - n * m, g = [];
  let sum = 0;
  for (let i = 0; i < n; i++) { g.push(0.5 + rnd()); sum += g[i]; }
  const out = [];
  let used = 0;
  for (let i = 0; i < n; i++) { const e = Math.floor(extra * g[i] / sum); out.push(m + e); used += e; }
  for (let left = extra - used; left > 0; left--) out[(rnd() * n) | 0]++;
  return out;
}

/**
 * Random-length courses. Each course is cut into bricks of random length; joints keep their distance from the
 * joints of the course below (and the last course from the first one, since the tile wraps), the way a mason
 * or a floor layer staggers them.
 */
function courses(p, rnd, twoTone) {
  let { W, H, minS, maxS } = randomSizes(p);
  const vary = !!p.varyRows && H > 1;
  if (twoTone && !vary) H = snap(H, 2);
  const T = new Tiling(W, H);

  const heights = [];
  if (vary) {
    for (let left = H; left > 0;) {
      const r = rnd();
      const h = Math.min(left, r < 0.5 ? 1 : r < 0.86 ? 2 : 3);
      heights.push(h);
      left -= h;
    }
    if (twoTone && (heights.length & 1)) {
      const i = heights.findIndex(h => h > 1);
      if (i >= 0) heights.splice(i, 1, 1, heights[i] - 1);          // split a tall course
      else if (heights.length > 1) heights.splice(0, 2, 2);         // or join two low ones
    }
  } else {
    for (let i = 0; i < H; i++) heights.push(1);
  }

  const minLen = Math.min(minS, W), spacing = Math.max(1, Math.floor(minLen / 2));
  // What a joint costs in each cell: a lot right on top of a joint of a neighbouring course, less and less
  // out to `spacing` cells away, nothing beyond.
  const cost = new Float64Array(W);
  const addCost = (joints) => {
    for (const j of joints) for (let k = -(spacing - 1); k <= spacing - 1; k++) {
      cost[mod(j + k, W)] += k === 0 ? 1000 : 100 * (spacing - Math.abs(k)) / spacing;
    }
  };
  // One course: bricks of a..b cells with the cheapest joints there are. Returns [start, length] pairs.
  const best = new Float64Array(W + 1);
  const fillRow = (a, b) => {
    let low = Infinity;
    for (let i = 0; i < W; i++) low = Math.min(low, cost[i]);
    const starts = [];
    for (let i = 0; i < W; i++) if (cost[i] <= low) starts.push(i);
    let out = null, outCost = Infinity;
    for (let attempt = 0; attempt < 6; attempt++) {
      const s = starts[(rnd() * starts.length) | 0];
      best[W] = 0;
      for (let t = W - 1; t >= 0; t--) {
        let m = Infinity;
        for (let len = a; len <= b && t + len <= W; len++) if (best[t + len] < m) m = best[t + len];
        best[t] = m + cost[(s + t) % W];
      }
      if (!(best[0] < outCost)) continue;
      outCost = best[0];
      out = [];
      for (let t = 0; t < W;) {
        let m = Infinity;
        for (let len = a; len <= b && t + len <= W; len++) if (best[t + len] < m) m = best[t + len];
        const lens = [];
        for (let len = a; len <= b && t + len <= W; len++) if (best[t + len] <= m + 1e-9) lens.push(len);
        const len = lens[(rnd() * lens.length) | 0];
        out.push([(s + t) % W, len]);
        t += len;
      }
      if (outCost <= low) break;
    }
    return out;
  };

  let y = 0, prev = [], first = [];
  for (let r = 0; r < heights.length; r++) {
    const hr = heights[r], f = Math.pow(hr, 0.7);                   // taller courses get longer bricks
    const a = Math.min(W, Math.max(1, Math.round(minLen * f)));
    const b = Math.min(W, Math.max(a, Math.round(maxS * f)));
    cost.fill(0);
    addCost(prev);
    if (r === heights.length - 1 && r > 0) addCost(first);          // the last course also sits under the first
    const bricks = fillRow(a, b) || fillRow(1, b) || [[0, W]];
    const kind = twoTone ? (r & 1) : 0;
    for (const [s, len] of bricks) T.add(s, y, len, hr, kind);
    prev = bricks.map(b2 => b2[0]);
    if (r === 0) first = prev;
    y += hr;
  }
  T.unit = Math.min(minLen / W, 1 / H);
  return T;
}

/** Give undersized leftovers to a neighbour that shares a whole side with them, when the result is still sensible. */
function mergeSmall(T, minW, minH, maxW, maxH, elong, rnd) {
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    const n = T.x.length;
    for (let a = 0; a < n; a++) {
      if (T.dead[a] || (T.w[a] >= minW && T.h[a] >= minH)) continue;
      const first = (rnd() * 4) | 0;
      for (let k = 0; k < 4; k++) {
        const dir = (first + k) & 3, b = T.flush(a, dir);
        if (b < 0) continue;
        const w = dir < 2 ? T.w[a] + T.w[b] : T.w[a], h = dir < 2 ? T.h[a] : T.h[a] + T.h[b];
        if (w > maxW || h > maxH || T.aspect(w, h) > elong * 1.5 + 0.01) continue;
        T.absorb(a, b, dir);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
}

/**
 * Random packing ("random ashlar"): blocks drawn from a set of sizes are laid course by course into whatever
 * space the blocks below have left, until no cell is empty. Each choice looks one step ahead so that it does
 * not leave slivers nobody can fill, avoids four corners meeting, and avoids lengthening an existing joint.
 */
function ashlar(p, rnd) {
  const { W, H, minS, maxS, elong } = randomSizes(p);
  const T = new Tiling(W, H, true);
  const maxW = Math.min(maxS, W), maxH = Math.min(maxS, H);
  const minW = Math.min(minS, maxW), minH = Math.min(minS, maxH);
  let sizes = [];
  for (let w = minW; w <= maxW; w++) for (let h = minH; h <= maxH; h++) if (T.aspect(w, h) <= elong + 1e-6) sizes.push([w, h]);
  if (!sizes.length) {
    let best = null, ba = Infinity;
    for (let w = minW; w <= maxW; w++) for (let h = minH; h <= maxH; h++) { const a = T.aspect(w, h); if (a < ba) { ba = a; best = [w, h]; } }
    sizes = [best];
  }

  // A first band of blocks that straddles the starting line, so that line is not a joint across the whole tile.
  const x0 = (rnd() * W) | 0, y0 = (rnd() * H) | 0;
  const tall = sizes.filter(s => s[1] >= 2);
  for (let sx = 0; sx < W && tall.length;) {
    const left = W - sx;
    let opts = tall.filter(s => s[0] <= left && (left - s[0] === 0 || left - s[0] >= minW));
    if (!opts.length) opts = tall.filter(s => s[0] <= left);
    if (!opts.length) break;
    const [w, h] = opts[(rnd() * opts.length) | 0];
    T.add(x0 + sx, y0 - 1 - ((rnd() * (h - 1)) | 0), w, h);
    sx += w;
  }

  const capW = Math.min(W, maxW + minW), capH = Math.min(H, maxH + minH);
  const fh = new Int32Array(capW + 1);
  const pick = [], pens = new Float64Array(sizes.length);
  const weight = sizes.map(([w, h]) => Math.pow(w * h, 0.6));
  for (let row = 0; row < H; row++) {
    const y = (y0 + row) % H;
    let empty = 0;
    for (let x = 0; x < W; x++) if (T.own[y * W + x] < 0) empty++;
    if (!empty) continue;
    // Start at the left end of a free run (anywhere if the whole course is free), then walk around the course.
    let x = (rnd() * W) | 0;
    if (empty < W) while (!(T.at(x, y) < 0 && T.at(x - 1, y) >= 0)) x = (x + 1) % W;
    while (empty > 0) {
      if (T.at(x, y) >= 0) { x = (x + 1) % W; continue; }
      let R = 0;
      while (R < capW && T.at(x + R, y) < 0) R++;
      const open = R === capW && R < W && T.at(x + R, y) < 0;          // the run goes on beyond what we looked at
      for (let c = 0; c < R; c++) { let f = 1; while (f < capH && T.at(x + c, y + f) < 0) f++; fh[c] = f; }
      // How long the joints on the left and right of this run already are (below this course plus the part of
      // the neighbour that is still to come), and how far up those neighbours reach.
      const side = (xe, nb) => {
        let below = 0, up = 0;
        if (nb >= 0) {
          while (below < 8 && T.at(xe - 1, y - 1 - below) !== T.at(xe, y - 1 - below)) below++;
          while (up < capH && T.at(nb === T.at(xe - 1, y) ? xe - 1 : xe, y + up) === nb) up++;
        }
        return [below + up, up];
      };
      const [zipL, topL] = side(x, T.at(x - 1, y));
      const [zipR, topR] = side(x + R, open ? -1 : T.at(x + R, y));
      let bestPen = Infinity;
      pick.length = 0;
      for (let s = 0; s < sizes.length; s++) {
        const w = sizes[s][0], h = sizes[s][1];
        pens[s] = Infinity;
        if (w > R) continue;
        let pen = 0, fits = true;
        for (let c = 0; c < w; c++) {
          if (fh[c] < h) { fits = false; break; }
          const over = fh[c] - h;
          if (over > 0 && fh[c] < capH) {
            if (over < minH) pen += 3;                                 // would leave a sliver above
            else if (over === 1 && maxH > 2) pen += 0.75 / w;          // or a very low gap
          }
        }
        if (!fits) continue;
        const lw = R - w;
        if (lw > 0 && lw < minW && !open) pen += 8;                    // would leave a sliver beside
        else if (lw === 1 && maxW > 2 && !open) pen += 1.5;            // or a very narrow gap
        if (lw > 0) {
          // The right-hand side would continue a joint coming up from below: four corners meet, and the
          // longer that joint already is, the worse.
          let k = 0;
          while (k < 6 && T.at(x + w - 1, y - 1 - k) !== T.at(x + w, y - 1 - k)) k++;
          if (k) pen += 1.5 + k;
        }
        // The top would continue the joint along the top of the blocks to the left.
        let k = 0;
        while (k < 6) {
          const below = T.at(x - 1 - k, y + h - 1);
          if (below < 0 || below === T.at(x - 1 - k, y + h)) break;
          k++;
        }
        if (k) pen += 0.5 + 0.5 * k;
        const l1 = T.at(x - 1, y + h - 1);
        if (l1 >= 0 && T.h[l1] === h && T.w[l1] === w && T.y[l1] === y) pen += 0.5;     // twin of the left neighbour
        // A joint that is already long keeps growing while the blocks on its two sides end at different
        // heights. Ending level with the neighbour gives the next course the chance to bridge it.
        if (zipL >= 4 && h !== topL) pen += 2;
        if (lw === 0 && zipR >= 4 && h !== topR) pen += 2;
        pens[s] = pen;
        if (pen < bestPen) bestPen = pen;
      }
      let w, h;
      if (bestPen < Infinity) {
        // Choose among the least-penalised sizes, larger blocks a little more often.
        let total = 0;
        for (let s = 0; s < sizes.length; s++) if (pens[s] <= bestPen + 0.25) { total += weight[s]; pick.push(s); }
        let r = rnd() * total, s = pick[pick.length - 1];
        for (const c of pick) { r -= weight[c]; if (r <= 0) { s = c; break; } }
        [w, h] = sizes[s];
      } else {
        // Nothing from the set fits here: plug the hole with the largest block that does.
        let area = 0, low = capH;
        for (let c = 0; c < Math.min(R, maxW); c++) {
          low = Math.min(low, fh[c], maxH);
          if ((c + 1) * low > area) { area = (c + 1) * low; w = c + 1; h = low; }
        }
      }
      T.add(x, y, w, h);
      empty -= w;
      x = (x + w) % W;
    }
  }
  mergeSmall(T, minW, minH, maxW, maxH, elong, rnd);
  T.unit = Math.min(Math.min(minS, W) / W, Math.min(minS, H) / H);
  return T;
}

/**
 * Recursive subdivision (Mondrian-like). The torus is first cut into ten regions arranged like a hopscotch
 * pavement, which has no joint running across the whole tile; each region is then cut again and again with
 * random straight cuts until the pieces are within the size range.
 */
function subdivide(p, rnd) {
  const { W, H, minS, maxS, elong } = randomSizes(p);
  const T = new Tiling(W, H);
  const maxW = Math.min(maxS, W), maxH = Math.min(maxS, H);
  const regions = [];
  const ox = (rnd() * W) | 0, oy = (rnd() * H) | 0;
  if (W >= 5 && H >= 5) {
    // Squares of a x a and b x b coarse cells on a q x q coarse grid, q = a*a + b*b (lines are a + b long at most).
    const roomy = W >= 13 * minS && H >= 13 * minS;
    const a = roomy ? 3 : 2, b = roomy ? 2 : 1, q = a * a + b * b;
    const m = (W >= q * minS && H >= q * minS) ? minS : 1;
    const cw = unevenParts(W, q, m, rnd), ch = unevenParts(H, q, m, rnd);
    const px = [ox], py = [oy];
    for (let i = 0; i < q; i++) { px.push(px[i] + cw[i]); py.push(py[i] + ch[i]); }
    const span = (parts, i, n) => { let s = 0; for (let k = 0; k < n; k++) s += parts[(i + k) % q]; return s; };
    const mirror = rnd() < 0.5;
    for (let Y = 0; Y < q; Y++) for (let X = 0; X < q; X++) {
      if ((a * X + b * Y) % q !== 0) continue;
      for (const [cx, n] of [[X, a], [(X + a) % q, b]]) {            // the big square, then the small one beside it
        const c0 = mirror ? mod(q - cx - n, q) : cx;
        regions.push([px[c0], py[Y], span(cw, c0, n), span(ch, Y, n)]);
      }
    }
  } else {
    regions.push([ox, oy, W, H]);
  }

  // Joints so far: hj = along the bottom of a cell, vj = along its left side. A cut that would run straight on
  // into a joint outside its own region (four corners meeting) is avoided, so no joint is longer than the
  // region it was cut in.
  const hj = new Uint8Array(W * H), vj = new Uint8Array(W * H);
  const cell = (x, y) => mod(y, H) * W + mod(x, W);
  const markH = (x, y, w) => { for (let i = 0; i < w; i++) hj[cell(x + i, y)] = 1; };
  const markV = (x, y, h) => { for (let j = 0; j < h; j++) vj[cell(x, y + j)] = 1; };
  for (const [x, y, w, h] of regions) { markH(x, y, w); markH(x, y + h, w); markV(x, y, h); markV(x + w, y, h); }
  const cleanX = (x, y, w, h, c) => !vj[cell(x + c, y - 1)] && !vj[cell(x + c, y + h)];
  const cleanY = (x, y, w, h, c) => !hj[cell(x - 1, y + c)] && !hj[cell(x + w, y + c)];

  const good = (w, h) => T.aspect(w, h) <= elong + 1e-6;
  const mid = Math.max(minS, Math.round((minS + maxS) / 2));
  const cuts = [];
  while (regions.length) {
    const [x, y, w, h] = regions.pop();
    const canX = w >= 2 * minS, canY = h >= 2 * minS;
    const bigX = w > maxW && canX, bigY = h > maxH && canY;
    let cut = 0;                                                       // > 0: cut the width there, < 0: cut the height
    cuts.length = 0;
    if (bigX || bigY) {
      // Too large: cut across the longer side as a rule, and not too close to an end.
      const alongX = bigX && bigY ? rnd() < (w * H >= h * W ? 0.8 : 0.2) : bigX;
      const len = alongX ? w : h;
      const lo = Math.max(minS, Math.min(mid, Math.floor(len / 3)));
      for (let c = lo; c <= len - lo; c++) if (alongX ? cleanX(x, y, w, h, c) : cleanY(x, y, w, h, c)) cuts.push(c);
      const c = cuts.length ? cuts[(rnd() * cuts.length) | 0] : lo + ((rnd() * (len - 2 * lo + 1)) | 0);
      cut = alongX ? c : -c;
    } else {
      // Small enough: maybe stop here. Otherwise use a cut that leaves two well-shaped pieces.
      const tooLong = !good(w, h);
      const fill = Math.max(w / maxW, h / maxH);                       // 1 = as large as allowed
      if (tooLong || rnd() < 0.55 * Math.pow(Math.min(1, fill), 1.5)) {
        for (let pass = 0; pass < 2 && !cuts.length; pass++) {         // second pass (only if needed): allow crossings
          if (pass === 1 && !tooLong) break;
          if (canX) for (let c = minS; c <= w - minS; c++) if (good(c, h) && good(w - c, h) && (pass || cleanX(x, y, w, h, c))) cuts.push(c);
          if (canY) for (let c = minS; c <= h - minS; c++) if (good(w, c) && good(w, h - c) && (pass || cleanY(x, y, w, h, c))) cuts.push(-c);
        }
        if (cuts.length) {
          // Cuts near the middle are more likely than cuts that shave off a sliver.
          let total = 0;
          for (const c of cuts) total += c > 0 ? Math.min(c, w - c) : Math.min(-c, h + c);
          let r = rnd() * total;
          cut = cuts[cuts.length - 1];
          for (const c of cuts) { r -= c > 0 ? Math.min(c, w - c) : Math.min(-c, h + c); if (r <= 0) { cut = c; break; } }
        } else if (tooLong) {
          if (w * H >= h * W) { if (canX) cut = w >> 1; } else if (canY) cut = -(h >> 1);
        }
      }
    }
    if (cut === 0) T.add(x, y, w, h);
    else if (cut > 0) { markV(x + cut, y, h); regions.push([x, y, cut, h], [x + cut, y, w - cut, h]); }
    else { markH(x, y - cut, w); regions.push([x, y, w, -cut], [x, y - cut, w, h + cut]); }
  }
  T.unit = Math.min(Math.min(minS, W) / W, Math.min(minS, H) / H);
  return T;
}

/**
 * Growth: seeds scattered over the grid grow one row or column of cells at a time, in a random direction,
 * until they run into each other. The holes that are left are seeded and grown the same way.
 */
function growth(p, rnd) {
  const { W, H, minS, maxS, elong } = randomSizes(p);
  const T = new Tiling(W, H, true);
  const maxW = Math.min(maxS, W), maxH = Math.min(maxS, H);
  const sw = Math.min(minS, maxW), sh = Math.min(minS, maxH);          // seeds start at the smallest size

  // 1 grew, 0 can never grow that way again, 2 too elongated for now
  const tryGrow = (id, dir, limit) => {
    const x = T.x[id], y = T.y[id], w = T.w[id], h = T.h[id];
    if (dir < 2) {
      if (w >= maxW) return 0;
      const na = T.aspect(w + 1, h);
      if (limit && na > elong + 1e-6 && na > T.aspect(w, h)) return 2;
      const nx = dir === 0 ? x + w : x - 1;
      for (let j = 0; j < h; j++) if (T.at(nx, y + j) >= 0) return 0;
      T.paint(nx, y, 1, h, id);
      if (dir === 1) T.x[id] = mod(x - 1, W);
      T.w[id] = w + 1;
    } else {
      if (h >= maxH) return 0;
      const na = T.aspect(w, h + 1);
      if (limit && na > elong + 1e-6 && na > T.aspect(w, h)) return 2;
      const ny = dir === 2 ? y + h : y - 1;
      for (let i = 0; i < w; i++) if (T.at(x + i, ny) >= 0) return 0;
      T.paint(x, ny, w, 1, id);
      if (dir === 3) T.y[id] = mod(y - 1, H);
      T.h[id] = h + 1;
    }
    return 1;
  };

  // Scatter the seeds, keeping them apart (best of a few random candidates).
  const mean = (minS + maxS) / 2;
  const target = Math.max(1, Math.round((W * H) / Math.max(sw * sh, mean * mean * 0.85)));
  const sx = [], sy = [];
  const tries = target > 500 ? 1 : 5;
  for (let i = 0; i < target; i++) {
    let bx = -1, by = -1, bd = -1;
    for (let k = 0; k < tries; k++) {
      const x = (rnd() * W) | 0, y = (rnd() * H) | 0;
      if (!T.isFree(x, y, sw, sh)) continue;
      let d = 1e9;
      if (tries > 1) {
        for (let j = 0; j < sx.length; j++) {
          let dx = Math.abs(sx[j] - x), dy = Math.abs(sy[j] - y);
          dx = Math.min(dx, W - dx) / W; dy = Math.min(dy, H - dy) / H;
          const dd = dx * dx + dy * dy;
          if (dd < d) d = dd;
        }
      }
      if (d > bd) { bd = d; bx = x; by = y; }
    }
    if (bx < 0) continue;
    T.add(bx, by, sw, sh);
    sx.push(bx); sy.push(by);
  }

  // Grow: pick a random (seed, direction) that may still grow.
  const act = [];
  const asleep = new Uint8Array(T.x.length * 4);
  for (let id = 0; id < T.x.length; id++) for (let d = 0; d < 4; d++) act.push(id * 4 + d);
  while (act.length) {
    const k = (rnd() * act.length) | 0, code = act[k], id = code >> 2, dir = code & 3;
    const res = tryGrow(id, dir, true);
    if (res === 1) {
      for (const d of dir < 2 ? [2, 3] : [0, 1]) {                    // growing one way may allow the other way again
        const c = id * 4 + d;
        if (asleep[c]) { asleep[c] = 0; act.push(c); }
      }
    } else {
      act[k] = act[act.length - 1];
      act.pop();
      if (res === 2) asleep[code] = 1;
    }
  }

  // Fill the holes: every empty cell becomes a new seed that grows as far as it can.
  const start = (rnd() * W * H) | 0;
  for (let i = 0; i < W * H; i++) {
    const c = (start + i) % (W * H);
    if (T.own[c] >= 0) continue;
    const id = T.add(c % W, (c / W) | 0, 1, 1);
    let alive = 15, d = (rnd() * 4) | 0;
    while (alive) {
      if (alive & (1 << d)) {
        const res = tryGrow(id, d, true);
        if (res !== 1) alive &= ~(1 << d);
        else alive |= d < 2 ? 12 : 3;
      }
      d = (d + 1) & 3;
    }
  }
  mergeSmall(T, sw, sh, maxW, maxH, elong, rnd);
  T.unit = Math.min(Math.min(minS, W) / W, Math.min(minS, H) / H);
  return T;
}

/**
 * Merge: start from a grid of unit blocks and keep joining random neighbours that share a whole side, up to
 * the largest size. Pieces that end up too elongated are cut back into shorter ones.
 */
function merge(p, rnd) {
  const s = randomSizes(p);
  const W = Math.max(1, Math.round(s.W / s.minS)), H = Math.max(1, Math.round(s.H / s.minS));   // unit block = smallest piece
  const maxS = Math.max(1, Math.floor(s.maxS / s.minS)), elong = s.elong;
  const T = new Tiling(W, H, true);
  const maxW = Math.min(maxS, W), maxH = Math.min(maxS, H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) T.add(x, y, 1, 1);
  const live = [], where = new Int32Array(W * H);
  for (let i = 0; i < W * H; i++) { live.push(i); where[i] = i; }
  const attempts = (maxW > 1 || maxH > 1) ? 16 * W * H : 0;
  for (let t = 0; t < attempts; t++) {
    const a = live[(rnd() * live.length) | 0], dir = (rnd() * 4) | 0;
    const b = T.flush(a, dir);
    if (b < 0) continue;
    const w = dir < 2 ? T.w[a] + T.w[b] : T.w[a], h = dir < 2 ? T.h[a] : T.h[a] + T.h[b];
    if (w > maxW || h > maxH) continue;
    const na = T.aspect(w, h);
    if (na > elong + 1e-6 && rnd() > 0.3) continue;                    // elongated pieces are stepping stones only
    T.absorb(a, b, dir);
    const k = where[b], lastId = live[live.length - 1];
    live[k] = lastId; where[lastId] = k; live.pop();
  }
  // Cut over-long pieces into equal parts that respect the limit.
  for (const a of live.slice()) {
    const w = T.w[a], h = T.h[a], asp = T.aspect(w, h);
    if (asp <= elong + 1e-6) continue;
    const alongX = w * H >= h * W, len = alongX ? w : h;
    const parts = Math.min(len, Math.ceil(asp / elong - 1e-6));
    if (parts < 2) continue;
    const x = T.x[a], y = T.y[a];
    T.dead[a] = 1;
    for (let i = 0, at = 0; i < parts; i++) {
      const l = Math.floor(len * (i + 1) / parts) - at;
      if (alongX) T.add(x + at, y, l, h); else T.add(x, y + at, w, l);
      at += l;
    }
  }
  T.unit = Math.min(1 / W, 1 / H);
  return T;
}

// ====================================================================================== entry point

export const BOND_LAYOUTS = ['running', 'stack', 'flemish', 'english'];
export const MODULAR_LAYOUTS = ['herringbone', 'basket', 'pinwheel', 'hopscotch'];
export const RANDOM_LAYOUTS = ['courses', 'ashlar', 'subdivide', 'growth', 'merge'];

const BUILDERS = { running, stack, flemish, english, herringbone, basket, pinwheel, hopscotch, courses, ashlar, subdivide, growth, merge };

/** Build the layout for a set of generator parameters. See the top of this file for the result. */
export function buildLayout(p) {
  const build = BUILDERS[p.layout] || running;
  const rnd = mulberry32(hash32(((p.seed | 0) ^ 0x2545f491) >>> 0) || 1);
  const twoTone = p.accent === 'pattern';
  const T = build(p, rnd, twoTone);

  let count = 0;
  for (let i = 0; i < T.x.length; i++) if (!T.dead[i]) count++;
  const out = {
    gw: T.W, gh: T.H, count,
    unit: T.unit || T.shortSide(),
    x: new Int32Array(count), y: new Int32Array(count), w: new Int32Array(count), h: new Int32Array(count),
    kind: new Uint8Array(count),
  };
  let minArea = Infinity;
  for (let i = 0, k = 0; i < T.x.length; i++) {
    if (T.dead[i]) continue;
    out.x[k] = T.x[i]; out.y[k] = T.y[i]; out.w[k] = T.w[i]; out.h[k] = T.h[i]; out.kind[k] = T.kind[i];
    minArea = Math.min(minArea, T.w[i] * T.h[i]);
    k++;
  }
  // Random layouts have no pattern of their own: their smallest pieces stand in as the "second kind".
  if (RANDOM_LAYOUTS.includes(p.layout) && p.layout !== 'courses') {
    for (let k = 0; k < count; k++) out.kind[k] = out.w[k] * out.h[k] <= minArea ? 1 : 0;
  }
  return out;
}
