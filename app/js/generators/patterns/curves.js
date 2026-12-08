/* Tileable Art: line networks on a wrapping grid (mazes, space-filling curves, circuit boards, pipes) and
 * topographic contour lines.
 *
 * The grid-based generators work out their structure in JavaScript (maze carving, curve walking, trace
 * routing) on a torus of N x N cells, so every corridor, trace or pipe that leaves one edge of the tile comes
 * back in on the opposite edge. The result is a tiny N x N RGBA8 data texture (connection bits per cell plus
 * a few bytes of extra data) read with texelFetch. The fragment shader draws every line analytically from its
 * distance to the segments of the nearest 2 x 2 block of cells, so edges stay sharp at any export size.
 *
 * Direction convention for the connection bits (bit k = direction k):
 *   0 E (1,0)  1 NE (1,1)  2 N (0,1)  3 NW (-1,1)  4 W (-1,0)  5 SW (-1,-1)  6 S (0,-1)  7 SE (1,-1)
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';
import { makeTexture } from '../../engine/gl.js';
import { mulberry32, hash32 } from '../../engine/util.js';

// ------------------------------------------------------------------------------------------------ helpers
const sel = (id, label, def, opts, extra = {}) => ({ id, label, type: 'select', default: def, options: opts.map(([value, l]) => ({ value, label: l })), ...extra });
const rng = (id, label, min, max, step, def, extra = {}) => ({ id, label, type: 'range', min, max, step, default: def, ...extra });
const clr = (id, label, def, extra = {}) => ({ id, label, type: 'color', default: def, ...extra });
const tog = (id, label, def, extra = {}) => ({ id, label, type: 'toggle', default: def, ...extra });
const SEED = { id: 'seed', label: 'Seed', type: 'seed', default: 1 };
const idx = (list, v) => Math.max(0, list.indexOf(v));

const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const dirOf = (dx, dy) => { for (let k = 0; k < 8; k++) if (DX[k] === dx && DY[k] === dy) return k; return -1; };
const popcount = b => { let n = 0; while (b) { n += b & 1; b >>= 1; } return n; };
const makeRng = (seed, salt) => mulberry32(hash32(((seed | 0) * 7919 + salt) >>> 0));

/** A torus of N x N cells with wrapped indexing. */
function torus(N) {
  const w = v => ((v % N) + N) % N;
  return { N, w, id: (x, y) => w(y) * N + w(x) };
}

/** Upload (or replace) an N x N RGBA8 data texture, nearest filtering. */
function uploadNet(gl, old, N, data) {
  if (old) gl.deleteTexture(old);
  const t = makeTexture(gl, { width: N, height: N, data, min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.REPEAT });
  gl.bindTexture(gl.TEXTURE_2D, null);
  return t;
}

const NET_LIB = /* glsl */`
#include <hash>
#include <sdf>
uniform sampler2D uNet;
uniform float uN;
// Unit step of direction k (0 = E, counter-clockwise in 45 degree steps). Arithmetic, not a const array:
// some drivers mis-index const arrays with a computed index.
vec2 dir8(int k) {
  int m = k & 7;
  return vec2(m <= 1 || m == 7 ? 1.0 : (m >= 3 && m <= 5 ? -1.0 : 0.0), m >= 1 && m <= 3 ? 1.0 : (m >= 5 ? -1.0 : 0.0));
}
// Coverage of the inside of a shape (d < 0); px = one render pixel in the units of d.
float cov(float d, float px) { return clamp(0.5 - d / px, 0.0, 1.0); }
// The bytes of cell c (wrapped onto the torus).
uvec4 netCell(sampler2D t, ivec2 c) {
  int n = int(uN + 0.5);
  return uvec4(texelFetch(t, cellWrap(c, ivec2(n)), 0) * 255.0 + 0.5);
}
bool hasBit(uint b, int k) { return ((b >> uint(k)) & 1u) == 1u; }
`;

// ================================================================================================ Maze
const MAZE_STYLES = ['blocks', 'walls'];

/** Perfect maze on a wrapping grid (depth-first carving with a straightness bias), optional loops. */
function buildMaze(p) {
  const N = Math.max(3, Math.round(p.cells));
  const T = torus(N), rnd = makeRng(p.seed, 101);
  const conn = new Uint8Array(N * N), seen = new Uint8Array(N * N);
  const D4 = [0, 2, 4, 6];
  const nb = (x, y, d) => T.id(x + DX[d], y + DY[d]);
  const bias = p.straight;
  const sx = (rnd() * N) | 0, sy = (rnd() * N) | 0;
  const stack = [[sx, sy, -1]];
  seen[T.id(sx, sy)] = 1;
  while (stack.length) {
    const [x, y, last] = stack[stack.length - 1];
    const opts = D4.filter(d => !seen[nb(x, y, d)]);
    if (!opts.length) { stack.pop(); continue; }
    let d;
    if (last >= 0 && opts.includes(last)) {
      const others = opts.filter(o => o !== last);
      d = (!others.length || rnd() < bias) ? last : others[(rnd() * others.length) | 0];
    } else d = opts[(rnd() * opts.length) | 0];
    const nx = T.w(x + DX[d]), ny = T.w(y + DY[d]);
    conn[T.id(x, y)] |= 1 << d;
    conn[T.id(nx, ny)] |= 1 << ((d + 4) & 7);
    seen[T.id(nx, ny)] = 1;
    stack.push([nx, ny, d]);
  }
  // Loops ("braiding"): open up some dead ends, preferably into another dead end.
  if (p.loops > 0) {
    const order = Array.from({ length: N * N }, (_, i) => i);
    for (let i = order.length - 1; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; [order[i], order[j]] = [order[j], order[i]]; }
    for (const i of order) {
      if (popcount(conn[i]) !== 1 || rnd() >= p.loops) continue;
      const x = i % N, y = (i / N) | 0;
      const free = D4.filter(d => !(conn[i] & (1 << d)));
      const dead = free.filter(d => popcount(conn[nb(x, y, d)]) === 1);
      const pick = dead.length ? dead : free;
      const d = pick[(rnd() * pick.length) | 0];
      conn[i] |= 1 << d;
      conn[nb(x, y, d)] |= 1 << ((d + 4) & 7);
    }
  }
  // Walls live on the cell corners: corner (i, j) sits between cells (i-1..i, j-1..j).
  const data = new Uint8Array(N * N * 4);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const k = j * N + i;
    let w = 0;
    if (!(conn[T.id(i, j - 1)] & 4)) w |= 1;          // E: wall between cells (i, j-1) and (i, j)
    if (!(conn[T.id(i - 1, j)] & 1)) w |= 4;          // N: wall between cells (i-1, j) and (i, j)
    if (!(conn[T.id(i - 1, j - 1)] & 4)) w |= 16;     // W: wall between cells (i-1, j-1) and (i-1, j)
    if (!(conn[T.id(i - 1, j - 1)] & 1)) w |= 64;     // S: wall between cells (i-1, j-1) and (i, j-1)
    data[k * 4] = conn[k];
    data[k * 4 + 1] = w;
  }
  return { N, data };
}

const maze = defineShaderGenerator({
  id: 'maze',
  name: 'Maze',
  kind: 'procedural',
  description: 'Mazes whose corridors run on across the tile edges: hedge mazes, stone labyrinths, puzzle-book mazes and carved grooves.',
  post: { relief: 0.45 },
  params: [
    sel('style', 'Style', 'blocks', [['blocks', 'Solid blocks between corridors'], ['walls', 'Thin walls between cells']]),
    rng('cells', 'Cells across', 4, 64, 1, 14),
    rng('thickness', 'Wall thickness', 0.05, 0.85, 0.01, 0.45, { hint: 'Fraction of a cell taken up by the wall' }),
    rng('straight', 'Long corridors', 0, 1, 0.01, 0.5, { hint: 'Low: twisty passages. High: long straight corridors' }),
    rng('loops', 'Loops', 0, 1, 0.01, 0, { hint: 'Opens some dead ends so the maze has loops and several routes' }),
    rng('round', 'Rounded corners', 0, 1, 0.01, 0.3),
    sel('relief', 'Walls are', 'raised', [['raised', 'Raised (hedges, stone walls)'], ['carved', 'Carved in (grooves)']]),
    clr('wall', 'Wall colour', '#3f6b2a'),
    clr('path', 'Path colour', '#c8b48c'),
    rng('texture', 'Surface texture', 0, 1, 0.01, 0.5, { hint: 'Leafy or stony grain on the walls, gravel on the paths' }),
    rng('shadow', 'Shadow at wall foot', 0, 1, 0.01, 0.5),
    SEED,
  ],
  presets: [
    { name: 'Hedge maze', category: 'Patterns', params: { texture: 0.85, round: 0.55, shadow: 0.7 }, post: { relief: 0.5 } },
    { name: 'Stone labyrinth', category: 'Patterns', params: { style: 'walls', cells: 12, thickness: 0.42, round: 0.15, straight: 0.65, wall: '#8e8a82', path: '#b3a284', texture: 0.7, shadow: 0.8, seed: 3 }, post: { relief: 0.55 } },
    { name: 'Puzzle book', category: 'Patterns', params: { style: 'walls', cells: 24, thickness: 0.1, round: 0, straight: 0.4, wall: '#1d1d1f', path: '#f7f4ec', texture: 0, shadow: 0 }, post: { relief: 0 } },
    { name: 'Carved grooves', category: 'Patterns', params: { style: 'walls', cells: 16, thickness: 0.2, round: 1, relief: 'carved', wall: '#5a544b', path: '#bdb5a6', texture: 0.45, shadow: 0, seed: 7 }, post: { relief: 0.6 } },
    { name: 'Neon corridors', category: 'Patterns', params: { cells: 32, thickness: 0.55, straight: 0.92, loops: 0.35, round: 0, wall: '#121a2b', path: '#3de0c6', texture: 0, shadow: 0.6, seed: 5 }, post: { relief: 0.2 } },
    { name: 'Garden loops', category: 'Patterns', params: { cells: 10, thickness: 0.38, loops: 0.85, round: 1, straight: 0.3, wall: '#2f5e3a', path: '#e6d8b8', texture: 0.7, seed: 9 }, post: { relief: 0.5 } },
  ],
  defines: p => ({ STYLE: idx(MAZE_STYLES, p.style), CARVED: p.relief === 'carved' ? 1 : 0 }),
  prepare(p, ctx, state) {
    const key = [p.cells, p.straight, p.loops, p.seed].join('|');
    if (state.key === key) return;
    const m = buildMaze(p);
    state.tex = uploadNet(ctx.gl, state.tex, m.N, m.data);
    state.N = m.N;
    state.key = key;
  },
  uniforms(p, ctx, state) {
    const T = p.thickness;
    let w, r, k;
    if (p.style === 'walls') { w = 0.5 * T; r = p.round * w * 0.98; k = p.round * (0.5 - w) * 0.9; }
    else { w = 0.5 * (1 - T); r = p.round * w * 0.98; k = p.round * 0.5 * T * 0.9; }
    const bevel = Math.max(0.4 * T, 0.015);
    return { uNet: state.tex, uN: state.N, uMaze: [w, r, Math.max(k, 1e-4), bevel] };
  },
  dispose(state, engine) { if (state.tex) engine.gl.deleteTexture(state.tex); },
  glsl: NET_LIB + /* glsl */`
    #include <fbm>
    uniform vec4 uMaze;      // x: half width of the drawn network, y: corner radius, z: fillet, w: bevel width

    // Shape of one cell's network piece: a horizontal and a vertical bar, filleted where they meet.
    float mazeCell(vec2 p, uint b, float w, float r, float k) {
      bool e = hasBit(b, 0), n = hasBit(b, 2), wv = hasBit(b, 4), s = hasBit(b, 6);
      if (b == 0u) return sdRoundBox(p, vec2(w), r);
      float dh = 1e3, dv = 1e3;
      if (e || wv) {
        float lo = wv ? -0.5 - w : -w, hi = e ? 0.5 + w : w;
        dh = sdRoundBox(p - vec2(0.5 * (lo + hi), 0.0), vec2(0.5 * (hi - lo), w), r);
      }
      if (n || s) {
        float lo = s ? -0.5 - w : -w, hi = n ? 0.5 + w : w;
        dv = sdRoundBox(p - vec2(0.0, 0.5 * (lo + hi)), vec2(w, 0.5 * (hi - lo)), r);
      }
      if (dh > 999.0 || dv > 999.0) return min(dh, dv);
      return opSmoothUnion(dh, dv, k);
    }

    vec4 generate(vec2 uv) {
      vec2 G = uv * uN;
    #if STYLE == 1
      G += 0.5;                       // the walls live on the cell corners
    #endif
      ivec2 c = ivec2(floor(G));
      vec2 f = G - vec2(c) - 0.5;
      ivec2 o = ivec2(f.x < 0.0 ? -1 : 1, f.y < 0.0 ? -1 : 1);
      float d = 1e3;
      for (int j = 0; j < 4; j++) {
        ivec2 q = ivec2(j & 1, j >> 1) * o;
        uvec4 cell = netCell(uNet, c + q);
    #if STYLE == 1
        uint b = cell.g;
    #else
        uint b = cell.r;
    #endif
        d = min(d, mazeCell(f - vec2(q), b, uMaze.x, uMaze.y, uMaze.z));
      }
    #if STYLE == 1
      float wallD = -d;               // > 0 inside a wall, in cells
    #else
      float wallD = d;
    #endif
      float px = uPixel * uN;
      float wallCov = cov(-wallD, px);
      float top = smoothstep(0.0, uMaze.w, wallD);

      float F = uN * 3.0;
      float n1 = fbm(uv * F, vec2(F), u_seed, 4);
      float n2 = vnoise(uv * F * 4.0, vec2(F * 4.0), u_seed + 5.0);
      float tex = u_texture;

    #if CARVED == 1
      vec3 wallC = u_wall * (1.0 + tex * 0.3 * n1) * mix(0.75, 1.0, 1.0 - top);
      vec3 pathC = u_path * (1.0 + tex * 0.35 * n1 + tex * 0.12 * (n2 - 0.5));
      float h = 0.75 + tex * 0.06 * n1 - 0.55 * top;
      vec3 col = mix(pathC, wallC, wallCov);
    #else
      vec3 wallC = u_wall * (1.0 + tex * 0.45 * n1) * mix(0.78, 1.0, top);
      float foot = smoothstep(0.0, 0.35, -wallD);
      vec3 pathC = u_path * (1.0 + tex * 0.25 * (n2 - 0.5) * 2.0) * mix(1.0 - 0.5 * u_shadow, 1.0, foot);
      float h = 0.15 + tex * 0.03 * (n2 - 0.5) + top * (0.6 + tex * 0.15 * n1);
      vec3 col = mix(pathC, wallC, wallCov);
    #endif
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ================================================================================================ Space-filling curve
const CURVES = ['hilbert', 'moore', 'peano', 'random'];

function lsys(axiom, rules, iters) {
  let s = axiom;
  for (let i = 0; i < iters; i++) { let o = ''; for (const ch of s) o += rules[ch] ?? ch; s = o; }
  return s;
}
function turtle(str) {
  let x = 0, y = 0, dx = 1, dy = 0;
  const pts = [[0, 0]];
  for (const ch of str) {
    if (ch === 'F') { x += dx; y += dy; pts.push([x, y]); }
    else if (ch === '+') { const t = dx; dx = -dy; dy = t; }
    else if (ch === '-') { const t = dx; dx = dy; dy = -t; }
  }
  let mx = Infinity, my = Infinity;
  for (const p of pts) { mx = Math.min(mx, p[0]); my = Math.min(my, p[1]); }
  return pts.map(p => [p[0] - mx, p[1] - my]);
}

/** Hamiltonian cycle on an N x N torus (N even) that runs around a random spanning tree of 2 x 2 blocks. */
function randomLoop(N, rnd) {
  const M = N / 2, T = torus(N);
  const parent = Array.from({ length: M * M }, (_, i) => i);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const edges = [];
  for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) { edges.push([i, j, 0]); edges.push([i, j, 1]); }
  for (let i = edges.length - 1; i > 0; i--) { const k = (rnd() * (i + 1)) | 0; [edges[i], edges[k]] = [edges[k], edges[i]]; }
  const conn = new Uint8Array(N * N);
  const link = (ax, ay, bx, by, on) => {
    const d = dirOf(((bx - ax + N + 1) % N) - 1, ((by - ay + N + 1) % N) - 1);
    const a = T.id(ax, ay), b = T.id(bx, by);
    if (on) { conn[a] |= 1 << d; conn[b] |= 1 << ((d + 4) & 7); }
    else { conn[a] &= ~(1 << d); conn[b] &= ~(1 << ((d + 4) & 7)); }
  };
  for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) {
    const x = 2 * i, y = 2 * j;
    link(x, y, x + 1, y, true); link(x, y + 1, x + 1, y + 1, true);
    link(x, y, x, y + 1, true); link(x + 1, y, x + 1, y + 1, true);
  }
  for (const [i, j, dir] of edges) {
    const bi = dir === 0 ? (i + 1) % M : i, bj = dir === 1 ? (j + 1) % M : j;
    const ra = find(j * M + i), rb = find(bj * M + bi);
    if (ra === rb) continue;
    parent[ra] = rb;
    const x = 2 * i, y = 2 * j;
    if (dir === 0) {      // east: open the right side of A and the left side of B, bridge them
      link(x + 1, y, x + 1, y + 1, false); link(x + 2, y, x + 2, y + 1, false);
      link(x + 1, y, x + 2, y, true); link(x + 1, y + 1, x + 2, y + 1, true);
    } else {              // north
      link(x, y + 1, x + 1, y + 1, false); link(x, y + 2, x + 1, y + 2, false);
      link(x, y + 1, x, y + 2, true); link(x + 1, y + 1, x + 1, y + 2, true);
    }
  }
  const pts = [];
  let cx = 0, cy = 0, prev = -1;
  for (let s = 0; s < N * N; s++) {
    pts.push([cx, cy]);
    const b = conn[T.id(cx, cy)];
    let next = -1;
    for (let k = 0; k < 8; k++) if (b & (1 << k)) { const nid = T.id(cx + DX[k], cy + DY[k]); if (nid !== prev) { next = k; break; } }
    prev = T.id(cx, cy);
    cx = T.w(cx + DX[next]); cy = T.w(cy + DY[next]);
  }
  return pts;
}

function buildCurve(p) {
  const order = Math.round(p.order);
  let pts, N;
  if (p.curve === 'hilbert') { N = 1 << order; pts = turtle(lsys('A', { A: '+BF-AFA-FB+', B: '-AF+BFB+FA-' }, order)); }
  else if (p.curve === 'moore') { N = 1 << order; pts = turtle(lsys('LFL+F+LFL', { L: '-RF+LFL+FR-', R: '+LF-RFR-FL+' }, order - 1)); }
  else if (p.curve === 'peano') { const k = Math.min(4, Math.max(1, order - 1)); N = 3 ** k; pts = turtle(lsys('X', { X: 'XFYFX+F+YFXFY-F-XFYFX', Y: 'YFXFY-F-XFYFX+F+YFXFY' }, k)); }
  else { N = 1 << order; pts = randomLoop(N, makeRng(p.seed, 202)); }
  const L = pts.length;
  if (L !== N * N) throw new Error(`space-curve: expected ${N * N} cells, walked ${L}`);
  const T = torus(N);
  const data = new Uint8Array(N * N * 4);
  const step = (a, b) => {
    const dx = ((b[0] - a[0] + N + 1) % N) - 1, dy = ((b[1] - a[1] + N + 1) % N) - 1;
    return dirOf(dx, dy);
  };
  for (let i = 0; i < L; i++) {
    const a = pts[i], k = T.id(a[0], a[1]);
    const nxt = pts[(i + 1) % L], prv = pts[(i - 1 + L) % L];
    const dn = step(a, nxt), dp = step(a, prv);
    let bits = 0, aByte = 0;
    if (dn >= 0) { bits |= 1 << dn; aByte |= dn; }
    if (dp >= 0) { bits |= 1 << dp; aByte |= dp << 3; }
    data[k * 4] = bits;
    data[k * 4 + 1] = i >> 8;
    data[k * 4 + 2] = i & 255;
    data[k * 4 + 3] = aByte;
  }
  return { N, L, data };
}

const spaceCurve = defineShaderGenerator({
  id: 'space-curve',
  name: 'Space-Filling Curve',
  kind: 'procedural',
  description: 'One unbroken line that winds through every cell of the tile and joins up with itself across the edges: Hilbert, Moore, Peano or a random loop.',
  post: { relief: 0.3 },
  params: [
    sel('curve', 'Curve', 'hilbert', [['hilbert', 'Hilbert'], ['moore', 'Moore (closed loop)'], ['peano', 'Peano (3 x 3 steps)'], ['random', 'Random loop']]),
    rng('order', 'Detail', 2, 7, 1, 4, { hint: 'Each step doubles the number of turns (Peano: triples, up to 81 cells)' }),
    rng('width', 'Line width', 0.05, 0.95, 0.01, 0.5, { hint: 'Fraction of the spacing between neighbouring lines' }),
    rng('round', 'Rounded corners', 0, 1, 0.01, 1),
    { id: 'colors', label: 'Colour along the line', type: 'gradient', default: [[0, '#2b4c7e'], [0.5, '#5fb3a1'], [1, '#f2d16b']] },
    rng('repeats', 'Colour repeats', 1, 12, 1, 2, { hint: 'How many times the colours run up and down the gradient along the whole line' }),
    clr('background', 'Background', '#f4efe4'),
    rng('outline', 'Outline', 0, 1, 0.01, 0),
    clr('outlineColor', 'Outline colour', '#1d1d24', { show: p => p.outline > 0 }),
    rng('shadow', 'Shadow', 0, 1, 0.01, 0.35),
    rng('depth', 'Depth', 0, 1, 0.01, 0.7, { hint: 'How rounded the line is in the height and normal maps' }),
    { ...SEED, show: p => p.curve === 'random' },
  ],
  presets: [
    { name: 'Hilbert ribbon', category: 'Patterns', params: {} },
    { name: 'Neon Moore', category: 'Abstract', params: { curve: 'moore', order: 5, width: 0.32, background: '#0d0f1c', colors: [[0, '#00e5ff'], [0.5, '#7a5cff'], [1, '#ff3fa4']], repeats: 3, shadow: 0 }, post: { relief: 0.15 } },
    { name: 'Greek key', category: 'Patterns', params: { curve: 'hilbert', order: 3, width: 0.55, round: 0, background: '#efe3c8', colors: [[0, '#a0402a'], [1, '#a0402a']], shadow: 0.2 }, post: { relief: 0.2 } },
    { name: 'Golden Peano', category: 'Patterns', params: { curve: 'peano', order: 4, width: 0.6, round: 0.6, background: '#1b1a1f', colors: [[0, '#8a5a1c'], [0.5, '#e8c36a'], [1, '#fff1c2']], repeats: 4, shadow: 0.6 }, post: { relief: 0.4 } },
    { name: 'Candy loop', category: 'Abstract', params: { curve: 'random', order: 4, width: 0.62, background: '#fff6f0', colors: [[0, '#ff7a8a'], [0.33, '#ffc75f'], [0.66, '#7fd8be'], [1, '#6c8dfa']], repeats: 3, outline: 0.35, outlineColor: '#3a2e39', seed: 3 } },
    { name: 'Tube labyrinth', category: 'Patterns', params: { curve: 'random', order: 4, width: 0.78, background: '#20242c', colors: [[0, '#9aa3ad'], [1, '#e3e7ec']], repeats: 1, shadow: 0.8, depth: 1, seed: 8 }, post: { relief: 0.6 } },
  ],
  prepare(p, ctx, state) {
    const key = [p.curve, p.order, p.curve === 'random' ? p.seed : 0].join('|');
    if (state.key === key) return;
    const c = buildCurve(p);
    state.tex = uploadNet(ctx.gl, state.tex, c.N, c.data);
    state.N = c.N; state.L = c.L;
    state.key = key;
  },
  uniforms(p, ctx, state) {
    const w = 0.5 * p.width;
    return { uNet: state.tex, uN: state.N, uLen: state.L, uCurve: [w, p.round * w * 0.999] };
  },
  dispose(state, engine) { if (state.tex) engine.gl.deleteTexture(state.tex); },
  glsl: NET_LIB + /* glsl */`
    uniform float uLen;      // number of cells on the curve
    uniform vec2 uCurve;     // x: half width, y: corner radius

    vec4 generate(vec2 uv) {
      vec2 G = uv * uN;
      ivec2 c = ivec2(floor(G));
      vec2 f = G - vec2(c) - 0.5;
      ivec2 o = ivec2(f.x < 0.0 ? -1 : 1, f.y < 0.0 ? -1 : 1);
      float w = uCurve.x, r = uCurve.y;
      float d = 1e3, t = 0.0;
      for (int j = 0; j < 4; j++) {
        ivec2 q = ivec2(j & 1, j >> 1) * o;
        uvec4 cell = netCell(uNet, c + q);
        vec2 p = f - vec2(q);
        float id = float(cell.g * 256u + cell.b);
        int nx = int(cell.a & 7u);
        for (int k = 0; k < 8; k++) {
          if (!hasBit(cell.r, k)) continue;
          vec2 dv = dir8(k);
          float len = length(dv), L = 0.5 * len;
          vec2 a = dv / len;
          vec2 qq = vec2(dot(p, a), dot(p, vec2(-a.y, a.x)));
          float lo = -w, hi = L + w;
          float dd = sdRoundBox(qq - vec2(0.5 * (lo + hi), 0.0), vec2(0.5 * (hi - lo), w), r);
          if (dd < d) {
            d = dd;
            float s = 0.5 * clamp(qq.x / L, 0.0, 1.0);
            t = id + (k == nx ? s : -s);
          }
        }
      }
      float px = uPixel * uN;
      float x = fract(t / uLen * u_repeats);
      vec3 lineC = ramp(u_colors, 1.0 - abs(2.0 * x - 1.0));
      float ow = u_outline * w * 0.45;
      if (u_outline > 0.0) lineC = mix(lineC, u_outlineColor, cov(-(d + ow), px));
      float u = clamp(-d / w, 0.0, 1.0);
      float prof = sqrt(max(0.0, 1.0 - (1.0 - u) * (1.0 - u)));
      lineC *= mix(1.0, 0.75 + 0.25 * prof, u_depth);
      vec3 bg = u_background * (1.0 - 0.45 * u_shadow * (1.0 - smoothstep(0.0, 0.7 * w, d)));
      vec3 col = mix(bg, lineC, cov(d, px));
      float h = 0.1 + u_depth * 0.8 * prof + (1.0 - u_depth) * 0.5 * cov(d, px);
      return vec4(col, h);
    }`,
});

// ================================================================================================ Circuit board
/** Routes traces with 45 degree bends on a wrapping grid, with chip footprints, pads and vias. */
function buildCircuit(p) {
  const N = Math.max(8, Math.round(p.cells));
  const T = torus(N), rnd = makeRng(p.seed, 303);
  const conn = new Uint8Array(N * N), used = new Uint8Array(N * N);
  const G = new Uint8Array(N * N), B = new Uint8Array(N * N), A = new Uint8Array(N * N);
  const starts = [];
  // Chips: body w x h cells with a row of pins along two opposite sides.
  const nChips = Math.round(p.chips);
  for (let ci = 0; ci < nChips; ci++) {
    for (let tries = 0; tries < 40; tries++) {
      const long = 3 + ((rnd() * 4) | 0), short = 2 + ((rnd() * 2) | 0);
      const horiz = rnd() < 0.5;                     // pins on the left and right sides
      const bw = horiz ? short : long, bh = horiz ? long : short;
      if (bw + 6 > N || bh + 6 > N) continue;
      const x0 = (rnd() * N) | 0, y0 = (rnd() * N) | 0;
      let ok = true;
      for (let y = y0 - 2; y <= y0 + bh + 1 && ok; y++) for (let x = x0 - 2; x <= x0 + bw + 1; x++) if (used[T.id(x, y)]) { ok = false; break; }
      if (!ok) continue;
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        const k = T.id(x0 + x, y0 + y);
        used[k] = 1; G[k] = 4; A[k] = x | (y << 4); B[k] = (bw - 1) | ((bh - 1) << 4);
      }
      const pin = (x, y, side, out) => {
        const k = T.id(x, y);
        used[k] = 1; G[k] = 3 | (side << 3);
        if (rnd() < 0.8) starts.push([T.w(x), T.w(y), out]);
      };
      if (horiz) for (let y = 0; y < bh; y++) { pin(x0 - 1, y0 + y, 0, 4); pin(x0 + bw, y0 + y, 2, 0); }
      else for (let x = 0; x < bw; x++) { pin(x0 + x, y0 - 1, 1, 6); pin(x0 + x, y0 + bh, 3, 2); }
      break;
    }
  }
  const canStep = (x, y, d) => {
    if (used[T.id(x + DX[d], y + DY[d])]) return false;
    if (d & 1) {      // never cross another diagonal at a corner
      const a = T.id(x + DX[d], y), k = dirOf(-DX[d], DY[d]);
      if (conn[a] & (1 << k)) return false;
    }
    return true;
  };
  const endCap = k => { if (!G[k]) G[k] = rnd() < p.vias ? 2 : 1; };
  const walk = (sx, sy, d, maxLen, fromPin) => {
    const path = [[sx, sy]];
    let x = sx, y = sy;
    if (!fromPin) used[T.id(x, y)] = 1;
    for (let s = 0; s < maxLen; s++) {
      let want = d;
      if (s > 0) {
        if (d & 1) { if (rnd() < 0.45) want = (d + (rnd() < 0.5 ? 1 : 7)) & 7; }
        else if (rnd() < p.bends * 0.35) want = (d + (rnd() < 0.5 ? 1 : 7)) & 7;
      }
      const tries = s === 0 && fromPin ? [d] : [want, d, (d + 1) & 7, (d + 7) & 7];
      let moved = false;
      for (const t of tries) {
        if (!canStep(x, y, t)) continue;
        const nx = T.w(x + DX[t]), ny = T.w(y + DY[t]);
        conn[T.id(x, y)] |= 1 << t;
        conn[T.id(nx, ny)] |= 1 << ((t + 4) & 7);
        used[T.id(nx, ny)] = 1;
        x = nx; y = ny; d = t; path.push([x, y]); moved = true;
        break;
      }
      if (!moved) break;
    }
    const keep = fromPin ? path.length >= 2 : path.length >= 3;
    if (!keep) {
      for (let i = 0; i + 1 < path.length; i++) {
        const [ax, ay] = path[i], [bx, by] = path[i + 1];
        conn[T.id(ax, ay)] = 0; conn[T.id(bx, by)] = 0;
      }
      for (let i = fromPin ? 1 : 0; i < path.length; i++) used[T.id(path[i][0], path[i][1])] = 0;
      return;
    }
    endCap(T.id(x, y));
    if (!fromPin) endCap(T.id(sx, sy));
  };
  for (const [x, y, d] of starts) walk(x, y, d, 2 + ((rnd() * N * 0.5) | 0), true);
  const nWalk = Math.round(p.density * N * N / 7);
  for (let i = 0; i < nWalk; i++) {
    const x = (rnd() * N) | 0, y = (rnd() * N) | 0;
    if (used[T.id(x, y)]) continue;
    walk(x, y, (rnd() * 4 | 0) * 2, 3 + ((rnd() * N * 0.7) | 0), false);
  }
  // A few lone vias, like stitching between layers.
  for (let i = 0; i < N * N * 0.02 * p.density; i++) {
    const k = (rnd() * N * N) | 0;
    if (!used[k]) { used[k] = 1; G[k] = 2; }
  }
  const data = new Uint8Array(N * N * 4);
  for (let k = 0; k < N * N; k++) { data[k * 4] = conn[k]; data[k * 4 + 1] = G[k]; data[k * 4 + 2] = B[k]; data[k * 4 + 3] = A[k]; }
  return { N, data };
}

const circuit = defineShaderGenerator({
  id: 'circuit',
  name: 'Circuit Board',
  kind: 'procedural',
  description: 'A printed circuit board: copper traces with 45 degree bends, pads, vias and chips under green, blue or black solder mask.',
  post: { relief: 0.3 },
  params: [
    rng('cells', 'Grid size', 12, 64, 1, 32, { hint: 'Trace positions across the tile' }),
    rng('density', 'Trace density', 0.1, 1, 0.01, 0.7),
    rng('bends', 'Bends', 0, 1, 0.01, 0.5, { hint: 'How often traces turn by 45 degrees' }),
    rng('chips', 'Chips', 0, 8, 1, 2),
    rng('width', 'Trace width', 0.1, 0.6, 0.01, 0.3),
    rng('pad', 'Pad size', 0.2, 0.8, 0.01, 0.6),
    rng('vias', 'Vias vs pads', 0, 1, 0.01, 0.5, { hint: 'Share of trace ends that are drilled vias rather than solid pads' }),
    clr('mask', 'Solder mask', '#1f5e32'),
    clr('trace', 'Trace colour', '#3f8f4c', { hint: 'Copper seen through the mask' }),
    clr('metal', 'Pad metal', '#d8b25a', { hint: 'Gold, copper or tin' }),
    clr('chip', 'Chip colour', '#1b1c1e'),
    clr('silk', 'Silkscreen', '#e9ece6'),
    SEED,
  ],
  presets: [
    { name: 'Green PCB', category: 'Patterns', params: {} },
    { name: 'Blue board', category: 'Patterns', params: { mask: '#163d7a', trace: '#2f62ad', metal: '#cfd3d6', seed: 4 } },
    { name: 'Matte black', category: 'Patterns', params: { mask: '#151617', trace: '#3a3e42', metal: '#d9b45c', chip: '#0b0b0c', chips: 4, seed: 7 } },
    { name: 'Purple prototype', category: 'Patterns', params: { mask: '#4a2367', trace: '#6e3c93', metal: '#e0bf68', cells: 24, chips: 1, density: 0.55, seed: 11 } },
    { name: 'Dense logic board', category: 'Patterns', params: { cells: 56, density: 0.95, bends: 0.7, chips: 6, width: 0.35, pad: 0.55, mask: '#0f4a2a', trace: '#2b7a43', seed: 2 } },
    { name: 'Bare copper', category: 'Metal', params: { mask: '#3a2a1e', trace: '#c06a3a', metal: '#e8915a', silk: '#e8e0d0', chips: 0, density: 0.8, bends: 0.3, width: 0.45, seed: 6 }, post: { relief: 0.45 } },
  ],
  prepare(p, ctx, state) {
    const key = [p.cells, p.density, p.bends, p.chips, p.vias, p.seed].join('|');
    if (state.key === key) return;
    const c = buildCircuit(p);
    state.tex = uploadNet(ctx.gl, state.tex, c.N, c.data);
    state.N = c.N;
    state.key = key;
  },
  uniforms(p, ctx, state) {
    const tw = 0.5 * p.width * 0.55, pr = 0.42 * p.pad;
    return { uNet: state.tex, uN: state.N, uPcb: [tw, Math.max(pr, tw * 1.3), Math.max(pr * 0.72, tw * 1.25), pr * 0.32] };
  },
  dispose(state, engine) { if (state.tex) engine.gl.deleteTexture(state.tex); },
  glsl: NET_LIB + /* glsl */`
    #include <noise>
    uniform vec4 uPcb;      // x: trace half width, y: pad radius, z: via radius, w: drill radius

    vec4 generate(vec2 uv) {
      vec2 G = uv * uN;
      ivec2 c = ivec2(floor(G));
      vec2 f = G - vec2(c) - 0.5;
      ivec2 o = ivec2(f.x < 0.0 ? -1 : 1, f.y < 0.0 ? -1 : 1);
      float tw = uPcb.x, pr = uPcb.y, vr = uPcb.z, hr = uPcb.w;
      float dT = 1e3, dP = 1e3, dH = 1e3, dB = 1e3, dL = 1e3;
      for (int j = 0; j < 4; j++) {
        ivec2 q = ivec2(j & 1, j >> 1) * o;
        uvec4 cell = netCell(uNet, c + q);
        vec2 p = f - vec2(q);
        if (cell.r != 0u) for (int k = 0; k < 8; k++) {
          if (hasBit(cell.r, k)) dT = min(dT, sdSegment(p, vec2(0.0), dir8(k) * 0.5) - tw);
        }
        uint ty = cell.g & 7u;
        if (ty == 1u) dP = min(dP, length(p) - pr);
        else if (ty == 2u) { dP = min(dP, length(p) - vr); dH = min(dH, length(p) - hr); }
        else if (ty == 3u) {
          uint side = (cell.g >> 3u) & 3u;
          vec2 s = side == 0u ? vec2(1.0, 0.0) : side == 1u ? vec2(0.0, 1.0) : side == 2u ? vec2(-1.0, 0.0) : vec2(0.0, -1.0);
          vec2 qq = vec2(dot(p, s), dot(p, vec2(-s.y, s.x)));
          float pw = min(0.62 * pr, 0.3);
          dP = min(dP, sdRoundBox(qq - vec2(-0.04, 0.0), vec2(0.34, pw), 0.05));
          dL = min(dL, sdBox(qq - vec2(0.35, 0.0), vec2(0.33, pw * 0.5)));
        } else if (ty == 4u) {
          float bx = float(cell.a & 15u), by = float(cell.a >> 4);
          float bw = float((cell.b & 15u) + 1u), bh = float((cell.b >> 4) + 1u);
          vec2 ctr = vec2(-bx - 0.5 + 0.5 * bw, -by - 0.5 + 0.5 * bh);
          dB = min(dB, sdRoundBox(p - ctr, vec2(0.5 * bw, 0.5 * bh) - 0.1, 0.06));
        }
      }
      float px = uPixel * uN;
      float grain = vnoise(uv * uN * 6.0, vec2(uN * 6.0), u_seed) - 0.5;
      vec3 col = u_mask * (1.0 + 0.08 * grain);
      float h = 0.2 + 0.02 * grain;
      // traces under the mask
      float a = cov(dT, px);
      col = mix(col, u_trace * (1.0 + 0.05 * grain), a);
      h = mix(h, 0.3 + 0.12 * smoothstep(0.0, 0.6 * tw, -dT), a);
      // silkscreen outline around the chips
      float silk = cov(abs(dB - 0.16) - 0.022, px);
      col = mix(col, u_silk, silk * 0.9);
      h += 0.02 * silk;
      // exposed metal pads, drilled vias
      a = cov(dP, px);
      float shine = 0.9 + 0.2 * smoothstep(-pr, 0.0, -dP);
      col = mix(col, u_metal * shine, a);
      h = mix(h, 0.48, a);
      a = cov(dH, px);
      col = mix(col, u_mask * 0.12, a);
      h = mix(h, 0.02, a);
      // chip legs and body
      a = cov(dL, px);
      col = mix(col, mix(u_metal, vec3(0.85), 0.6), a);
      h = mix(h, 0.62, a);
      a = cov(dB, px);
      float bev = smoothstep(0.0, 0.18, -dB);
      col = mix(col, u_chip * (1.0 + 0.6 * (1.0 - bev)) + 0.02 * grain, a);
      h = mix(h, 0.7 + 0.25 * bev, a);
      return vec4(col, h);
    }`,
});

// ================================================================================================ Pipes
const PIPE_STYLES = ['plumbing', 'truchet', 'cables'];
const PIECE_EDGES = [null, [0, 2], [2, 4], [4, 6], [6, 0], [0, 4], [2, 6]];     // piece code -> its two directions

/** Elbow / straight piece code for two directions, or 0. */
function pieceCode(bits) {
  for (let c = 1; c <= 6; c++) { const [a, b] = PIECE_EDGES[c]; if (bits === ((1 << a) | (1 << b))) return c; }
  return 0;
}

/** One layer of pipes. R: hub mask, G: piece1 | piece2 << 3 | top << 6 | crossing << 7, B: colour ids. */
function buildPipeLayer(p, N, salt) {
  const T = torus(N), rnd = makeRng(p.seed, salt);
  const data = new Uint8Array(N * N * 4);
  if (p.style === 'plumbing') {
    const conn = new Uint8Array(N * N), owner = new Int32Array(N * N).fill(-1);
    const n = Math.max(1, Math.round(p.density * N * N / 5));
    for (let wi = 0; wi < n; wi++) {
      let sx = -1, sy = -1;
      for (let t = 0; t < 20; t++) { const x = (rnd() * N) | 0, y = (rnd() * N) | 0; if (owner[T.id(x, y)] < 0) { sx = x; sy = y; break; } }
      if (sx < 0) continue;
      let d = ((rnd() * 4) | 0) * 2, x = sx, y = sy, joined = false;
      const path = [T.id(x, y)];
      owner[path[0]] = wi;
      const len = 2 + ((rnd() * N * 1.2) | 0);
      for (let s = 0; s < len; s++) {
        if (rnd() < 0.3 * p.bends) d = (d + (rnd() < 0.5 ? 2 : 6)) & 7;
        let moved = false;
        for (const t of [d, (d + 2) & 7, (d + 6) & 7]) {
          const k = T.id(x + DX[t], y + DY[t]);
          if (owner[k] < 0) {
            conn[T.id(x, y)] |= 1 << t; conn[k] |= 1 << ((t + 4) & 7);
            owner[k] = wi; x = T.w(x + DX[t]); y = T.w(y + DY[t]); d = t; path.push(k); moved = true; break;
          }
          if (owner[k] !== wi && rnd() < 0.5 && popcount(conn[k]) < 3) {
            conn[T.id(x, y)] |= 1 << t; conn[k] |= 1 << ((t + 4) & 7); joined = true; break;
          }
        }
        if (!moved) break;
      }
      if (path.length < 2 && !joined) { owner[path[0]] = -1; conn[path[0]] = 0; }
    }
    for (let k = 0; k < N * N; k++) {
      const b = conn[k];
      if (!b) continue;
      const code = pieceCode(b);
      if (code) data[k * 4 + 1] = code; else data[k * 4] = b;
      data[k * 4 + 2] = hash32(owner[k] * 31 + salt) & 15;
    }
    return data;
  }
  // Truchet tiles (arcs) with some crossing tiles; colour per connected strand.
  const port = (x, y, d) => {       // edge midpoint id
    if (d === 0) return T.id(x + 1, y);
    if (d === 4) return T.id(x, y);
    if (d === 2) return N * N + T.id(x, y + 1);
    return N * N + T.id(x, y);
  };
  const parent = Array.from({ length: 2 * N * N }, (_, i) => i);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const unite = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
  const pieces = new Uint8Array(N * N * 2);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const k = y * N + x;
    let p1, p2, top, cross = 0;
    if (rnd() < p.crossings) { p1 = 5; p2 = 6; cross = 1; top = p.style === 'truchet' ? (x + y) & 1 : (rnd() < 0.5 ? 1 : 0); }
    else if (rnd() < 0.5) { p1 = 1; p2 = 3; top = 0; } else { p1 = 2; p2 = 4; top = 0; }
    pieces[k * 2] = p1; pieces[k * 2 + 1] = p2;
    data[k * 4 + 1] = p1 | (p2 << 3) | (top << 6) | (cross << 7);
    for (const pc of [p1, p2]) { const [a, b] = PIECE_EDGES[pc]; unite(port(x, y, a), port(x, y, b)); }
  }
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const k = y * N + x;
    const cid = pc => hash32(find(port(x, y, PIECE_EDGES[pc][0])) * 7 + salt) & 15;
    data[k * 4 + 2] = cid(pieces[k * 2]) | (cid(pieces[k * 2 + 1]) << 4);
  }
  return data;
}

const pipes = defineShaderGenerator({
  id: 'pipes',
  name: 'Pipes & Cables',
  kind: 'procedural',
  description: 'Round shaded pipes, tubes and cables with elbows and over-and-under crossings: plumbing runs, woven Truchet arcs or a tangle of cables.',
  post: { relief: 0.15 },
  params: [
    sel('style', 'Style', 'plumbing', [['plumbing', 'Plumbing (straight runs, elbows, tees)'], ['truchet', 'Woven arcs'], ['cables', 'Tangled cables']]),
    rng('cells', 'Cells across', 3, 32, 1, 10),
    rng('thickness', 'Pipe thickness', 0.1, 0.9, 0.01, 0.55),
    rng('density', 'Pipe count', 0.1, 1, 0.01, 0.6, { show: p => p.style === 'plumbing' }),
    rng('bends', 'Bends', 0, 1, 0.01, 0.5, { show: p => p.style === 'plumbing' }),
    rng('crossings', 'Crossings', 0, 1, 0.01, 0.3, { show: p => p.style !== 'plumbing', hint: 'Share of cells where two strands cross over and under' }),
    tog('layer2', 'Second layer underneath', true),
    tog('couplings', 'Couplings at joints', true, { show: p => p.style === 'plumbing' }),
    { id: 'colors', label: 'Pipe colours', type: 'gradient', default: [[0, '#b0603a'], [1, '#d88a55']], hint: 'Each pipe or cable picks a colour along this gradient' },
    clr('background', 'Background', '#2b2a2c'),
    rng('gloss', 'Gloss', 0, 1, 0.01, 0.5),
    rng('shadow', 'Shadow', 0, 1, 0.01, 0.6),
    SEED,
  ],
  presets: [
    { name: 'Copper plumbing', category: 'Metal', params: {} },
    { name: 'Factory pipework', category: 'Metal', params: { cells: 8, thickness: 0.7, density: 0.5, bends: 0.35, colors: [[0, '#6f7a82'], [0.5, '#9aa5ad'], [1, '#d9b23a']], background: '#3a3b3d', gloss: 0.35, seed: 4 } },
    { name: 'Woven arcs', category: 'Patterns', params: { style: 'truchet', cells: 8, thickness: 0.45, crossings: 0.35, layer2: false, colors: [[0, '#e6c06a'], [1, '#e6c06a']], background: '#1d2b36', gloss: 0.6 } },
    { name: 'Tangled cables', category: 'Abstract', params: { style: 'cables', cells: 7, thickness: 0.6, crossings: 0.55, colors: [[0, '#e8433b'], [0.25, '#f2b33d'], [0.5, '#2f9e6a'], [0.75, '#2c6fd1'], [1, '#2a2a2e']], background: '#18181a', gloss: 0.45, shadow: 0.8, seed: 3 } },
    { name: 'Garden hoses', category: 'Patterns', params: { style: 'cables', cells: 5, thickness: 0.75, crossings: 0.25, layer2: false, colors: [[0, '#3f9b3a'], [1, '#6cc04a']], background: '#7a6a55', gloss: 0.7, seed: 6 } },
    { name: 'Neon tubes', category: 'Abstract', params: { style: 'truchet', cells: 7, thickness: 0.32, crossings: 0.15, layer2: false, colors: [[0, '#ff3fa4'], [0.5, '#7a5cff'], [1, '#00e5ff']], background: '#0b0b14', gloss: 0.9, shadow: 0.3, seed: 2 } },
  ],
  defines: p => ({ LAYER2: p.layer2 ? 1 : 0, COUPLING: p.style === 'plumbing' && p.couplings ? 1 : 0 }),
  prepare(p, ctx, state) {
    const N = Math.max(2, Math.round(p.cells));
    const key = [p.style, N, p.density, p.bends, p.crossings, p.seed, p.layer2].join('|');
    if (state.key === key) return;
    state.tex = uploadNet(ctx.gl, state.tex, N, buildPipeLayer(p, N, 404));
    if (p.layer2) state.tex2 = uploadNet(ctx.gl, state.tex2, N, buildPipeLayer(p, N, 505));
    state.N = N;
    state.key = key;
  },
  uniforms(p, ctx, state) {
    const w = 0.25 * p.thickness;
    return { uNet: state.tex, uNet2: state.tex2 || state.tex, uN: state.N, uPipe: [w, w * 0.7, 0.07, p.gloss] };
  },
  dispose(state, engine) {
    if (state.tex) engine.gl.deleteTexture(state.tex);
    if (state.tex2) engine.gl.deleteTexture(state.tex2);
  },
  glsl: NET_LIB + /* glsl */`
    #include <noise>
    uniform sampler2D uNet2;
    uniform vec4 uPipe;     // x: half width, y: half width of the lower layer, z: coupling length, w: gloss
    const vec3 LIGHT = vec3(-0.4558, 0.5571, 0.6939);

    struct Tube { float off; vec2 n; float along; float rad; };

    // An elbow (codes 1-4, a quarter circle around a cell corner) or a straight run (5 = E-W, 6 = N-S).
    Tube pieceTube(int code, vec2 p) {
      Tube t; t.rad = 1.0;
      if (code <= 4) {
        vec2 C = code == 1 ? vec2(0.5, 0.5) : code == 2 ? vec2(-0.5, 0.5) : code == 3 ? vec2(-0.5, -0.5) : vec2(0.5, -0.5);
        vec2 v = p - C;
        float r = max(length(v), 1e-5);
        t.off = r - 0.5; t.n = v / r;
        vec2 a = abs(v);
        t.along = 0.5 * min(atan(a.x, a.y), atan(a.y, a.x));
      } else if (code == 5) { t.off = p.y; t.n = vec2(0.0, 1.0); t.along = 0.5 - abs(p.x); }
      else { t.off = p.x; t.n = vec2(1.0, 0.0); t.along = 0.5 - abs(p.y); }
      return t;
    }

    // Tees, crosses and dead ends: straight stubs from the centre plus a round fitting.
    Tube hubTube(uint m, vec2 p, float w) {
      Tube t; t.off = 1e3; t.n = vec2(0.0, 1.0); t.along = 1.0; t.rad = 1.0;
      for (int k = 0; k < 4; k++) {
        if (!hasBit(m, 2 * k)) continue;
        vec2 dv = dir8(2 * k);
        float pr = clamp(dot(p, dv), 0.0, 0.5);
        vec2 v = p - dv * pr;
        float o = length(v);
        if (o < t.off) { t.off = o; t.n = v / max(o, 1e-5); t.along = 0.5 - pr; }
      }
      float r = length(p);
      if (r - 1.3 * w < t.off - w) { t.off = r; t.n = p / max(r, 1e-5); t.along = 1.0; t.rad = 1.3; }
      return t;
    }

    void drawTube(Tube t, float w, vec3 base, float hBase, float hAmp, float lift, float px, inout vec3 col, inout float h) {
      float R = w * t.rad;
    #if COUPLING
      R *= 1.0 + 0.2 * cov(t.along - uPipe.z, px);
    #endif
      float d = abs(t.off) - R;
      col *= 1.0 - u_shadow * 0.6 * (1.0 - smoothstep(0.0, 0.8 * R, d));
      float a = cov(d, px);
      if (a <= 0.0) return;
      float s = clamp(t.off / R, -1.0, 1.0);
      vec3 Nn = vec3(t.n * s, sqrt(max(1.0 - s * s, 0.0)));
      float dif = max(dot(Nn, LIGHT), 0.0);
      float spec = pow(max(dot(reflect(-LIGHT, Nn), vec3(0.0, 0.0, 1.0)), 0.0), 24.0);
      vec3 c = base * (0.25 + 0.9 * dif) + uPipe.w * spec;
      col = mix(col, c, a);
      h = mix(h, hBase + hAmp * Nn.z * (R / w) + lift, a);
    }

    void drawLayer(sampler2D tex, vec2 G, float w, float shade, float hBase, float hAmp, float px, inout vec3 col, inout float h) {
      ivec2 c = ivec2(floor(G));
      vec2 p = G - vec2(c) - 0.5;
      uvec4 cell = netCell(tex, c);
      vec3 c1 = ramp(u_colors, float(cell.b & 15u) / 15.0) * shade;
      if (cell.r != 0u) { drawTube(hubTube(cell.r, p, w), w, c1, hBase, hAmp, 0.0, px, col, h); return; }
      uint g = cell.g;
      int p1 = int(g & 7u), p2 = int((g >> 3) & 7u);
      if (p1 == 0) return;
      bool top2 = ((g >> 6) & 1u) == 1u, cross = (g >> 7) == 1u;
      vec3 c2 = ramp(u_colors, float(cell.b >> 4) / 15.0) * shade;
      Tube t1 = pieceTube(p1, p);
      if (p2 == 0) { drawTube(t1, w, c1, hBase, hAmp, 0.0, px, col, h); return; }
      Tube t2 = pieceTube(p2, p);
      float l1 = 0.0, l2 = 0.0;
      if (cross) { l1 = 0.1 * smoothstep(0.0, 0.5, t1.along); l2 = 0.1 * smoothstep(0.0, 0.5, t2.along); }
      if (top2) { drawTube(t1, w, c1, hBase, hAmp, -l1, px, col, h); drawTube(t2, w, c2, hBase, hAmp, l2, px, col, h); }
      else { drawTube(t2, w, c2, hBase, hAmp, -l2, px, col, h); drawTube(t1, w, c1, hBase, hAmp, l1, px, col, h); }
    }

    vec4 generate(vec2 uv) {
      vec2 G = uv * uN;
      float px = uPixel * uN;
      float F = uN * 8.0;
      vec3 col = u_background * (0.92 + 0.16 * vnoise(uv * F, vec2(F), u_seed));
      float h = 0.0;
    #if LAYER2
      drawLayer(uNet2, G + 0.5, uPipe.y, 0.72, 0.05, 0.3, px, col, h);
      drawLayer(uNet, G, uPipe.x, 1.0, 0.3, 0.55, px, col, h);
    #else
      drawLayer(uNet, G, uPipe.x, 1.0, 0.05, 0.8, px, col, h);
    #endif
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ================================================================================================ Contours
const contours = defineShaderGenerator({
  id: 'contours',
  name: 'Contour Lines',
  kind: 'procedural',
  description: 'Topographic map lines traced around imaginary hills, with heavier index lines, elevation tints or stacked cardboard layers.',
  params: [
    sel('style', 'Style', 'map', [['map', 'Lines on a map'], ['terraced', 'Stacked layers (model)']]),
    sel('terrain', 'Terrain', 'hills', [['hills', 'Rolling hills'], ['mountains', 'Sharp ridges']]),
    rng('scale', 'Hills across', 1, 8, 1, 2),
    rng('rough', 'Roughness', 0.25, 0.65, 0.01, 0.4),
    rng('warp', 'Swirl', 0, 1, 0.01, 0.4, { hint: 'Twists the terrain into flowing shapes' }),
    { type: 'group', label: 'Lines' },
    rng('lines', 'Number of levels', 4, 60, 1, 24),
    rng('index', 'Heavy line every', 0, 10, 1, 5, { hint: '0 turns the heavier index lines off' }),
    rng('weight', 'Line weight', 0.2, 4, 0.05, 1),
    clr('ink', 'Line colour', '#7a4a2a'),
    { type: 'group', label: 'Colour' },
    clr('paper', 'Paper colour', '#f3ecdc'),
    rng('tint', 'Elevation tint', 0, 1, 0.01, 0),
    { id: 'elev', label: 'Elevation colours', type: 'gradient', default: [[0, '#5d8a5a'], [0.4, '#a9c07e'], [0.7, '#d8b97c'], [1, '#f4efe6']], show: p => p.tint > 0 },
    rng('hill', 'Hill shading', 0, 1, 0.01, 0.2),
    SEED,
  ],
  presets: [
    { name: 'Survey map', category: 'Patterns', params: {} },
    { name: 'Hypsometric tint', category: 'Patterns', params: { tint: 0.85, hill: 0.45, ink: '#4a3a2a', weight: 0.8, lines: 20, seed: 3 } },
    { name: 'Blueprint topo', category: 'Abstract', params: { paper: '#173a6b', ink: '#dce8f5', lines: 30, index: 5, weight: 0.8, hill: 0, warp: 0.6, seed: 5 } },
    { name: 'Neon terrain', category: 'Abstract', params: { terrain: 'mountains', paper: '#08080f', ink: '#38f2c4', lines: 22, index: 0, weight: 1.1, hill: 0, rough: 0.4, seed: 2 } },
    { name: 'Cardboard model', category: 'Paper & Leather', params: { style: 'terraced', lines: 10, index: 0, weight: 0.6, ink: '#6b4a2c', paper: '#c9a273', tint: 1, elev: [[0, '#8c5f35'], [1, '#efd7ae']], hill: 0.8, rough: 0.35, seed: 4 }, post: { relief: 0.4 } },
    { name: 'Alpine chart', category: 'Patterns', params: { terrain: 'mountains', scale: 3, lines: 28, index: 4, weight: 0.7, ink: '#5a4636', tint: 0.7, elev: [[0, '#7fa36a'], [0.45, '#c9b98a'], [0.75, '#a89a8c'], [1, '#ffffff']], hill: 0.35, seed: 9 } },
  ],
  defines: p => ({ STYLE: p.style === 'terraced' ? 1 : 0, TERRAIN: p.terrain === 'mountains' ? 1 : 0 }),
  glsl: /* glsl */`
    #include <fbm>
    float cov(float d, float px) { return clamp(0.5 - d / px, 0.0, 1.0); }

    float terrain(vec2 uv) {
      vec2 per = vec2(u_scale);
      vec2 q = uv * u_scale;
      q += u_warp * 0.9 * fbm2(q, per, u_seed + 17.0, 2, 2.0, 0.5);
    #if TERRAIN == 1
      float n = ridged(q, per, u_seed, 4, 2.0, u_rough * 0.8);
      float b = fbm(q, per, u_seed + 3.0, 3, 2.0, 0.45);
      return clamp(0.75 * n + 0.45 * b + 0.1, 0.0, 1.0);
    #else
      float n = fbm(q, per, u_seed, 4, 2.0, u_rough);
      return clamp(0.5 + 0.95 * n, 0.0, 1.0);
    #endif
    }

    vec4 generate(vec2 uv) {
      const float e = 1.0 / 2048.0;
      float h0 = terrain(uv);
      vec2 grad = vec2(terrain(uv + vec2(e, 0.0)) - h0, terrain(uv + vec2(0.0, e)) - h0) / e;
      float L = u_lines;
      float f = h0 * L;
      float gl = max(length(grad) * L, 1e-3);
      float k = floor(f + 0.5);
      float dist = abs(f - k) / gl;                        // tile units to the nearest contour
      bool major = u_index > 0.5 && mod(k, u_index) < 0.5;
      float hw = u_weight * 0.0006 * (major ? 2.2 : 1.0);
      float ink = cov(dist - hw, uPixel) - cov(dist + hw, uPixel);

      vec3 lightDir = normalize(vec3(-0.6, 0.6, 0.55));
      vec3 nrm = normalize(vec3(-grad * 0.02, 1.0));
      float shade = dot(nrm, lightDir) / lightDir.z;
    #if STYLE == 1
      float lev = floor(f);
      vec3 base = mix(u_paper, ramp(u_elev, (lev + 0.5) / L), u_tint);
      float hs = terrain(uv + vec2(-0.006, 0.006)) * L;
      float sh = cov(-(hs - (lev + 1.0)) / gl, uPixel);       // the layer above casts a shadow
      base *= 1.0 - 0.4 * u_hill * sh;
      base *= 1.0 + 0.06 * (fract(f) - 0.5);
      vec3 col = mix(base, u_ink, ink * 0.85);
      float h = (lev + smoothstep(1.0 - gl * uPixel * 1.5, 1.0, fract(f))) / L;
    #else
      vec3 base = mix(u_paper, ramp(u_elev, h0), u_tint);
      base *= mix(1.0, clamp(shade, 0.4, 1.4), u_hill);
      vec3 col = mix(base, u_ink, ink);
      float h = h0;
    #endif
      return vec4(col, h);
    }`,
});

export default [maze, spaceCurve, circuit, pipes, contours];
