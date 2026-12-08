/* Tileable Art: Symmetry.
 *
 * Builds the tile from one piece of the image, repeated by mirror images, turns and glides: the "wallpaper
 * groups" of classical ornament. Fourteen of them are offered.
 *
 * How it works. Each symmetry is written down as data: its lattice, one to three generating moves and the
 * piece of the plane those moves copy everywhere (the fundamental region). From that the module works out
 * every copy of the piece that can touch one lattice cell. For each pixel the shader visits those copies,
 * finds where the pixel lies inside each copy's piece and reads the image there.
 *
 *   - An edge of the piece that lies on a mirror line needs no care: the image runs on into its own mirror
 *     image. The piece is simply cut off there.
 *   - Any other edge meets a turned or shifted part of the image, which does not match. There the copies are
 *     cross-faded over a band ("Seam softness"), and the contrast that mixing loses is put back.
 *
 * Six-sided symmetries repeat on a 1 : sqrt(3) rectangle, which never fits a square exactly. Only whole
 * numbers of cells are offered (7 x 4 is 1% off, 2 x 1 is 15% off) and the pattern is stretched by the rest.
 */
import { defineShaderGenerator } from '../engine/shadergen.js';

const S3 = Math.sqrt(3);
const MAX_COPIES = 40;        // copies of the piece that can touch one lattice cell
const AA_MAX = 0.06;          // widest anti-aliasing band of a cut seam, in cell units
const SOFT_MAX = 0.6;         // widest cross-fade (half width), as a fraction of the piece's inner radius
const EPS = 1e-6;

// ---- moves of the plane: [a, b, c, d, tx, ty] sends (x, y) to (a x + b y + tx, c x + d y + ty)
const compose = (p, q) => [                                         // p after q
  p[0] * q[0] + p[1] * q[2], p[0] * q[1] + p[1] * q[3],
  p[2] * q[0] + p[3] * q[2], p[2] * q[1] + p[3] * q[3],
  p[0] * q[4] + p[1] * q[5] + p[4], p[2] * q[4] + p[3] * q[5] + p[5]];
const invert = p => [p[0], p[2], p[1], p[3], -(p[0] * p[4] + p[2] * p[5]), -(p[1] * p[4] + p[3] * p[5])];
const apply = (p, x, y) => [p[0] * x + p[1] * y + p[4], p[2] * x + p[3] * y + p[5]];
const same = (p, q) => p.every((v, i) => Math.abs(v - q[i]) < EPS);
const turn = deg => { const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r); return [c, -s, s, c, 0, 0]; };
const twiceArea = poly => poly.reduce((a, v, i) => { const w = poly[(i + 1) % poly.length]; return a + v[0] * w[1] - v[1] * w[0]; }, 0);

/** Keep the part of a convex polygon where nx x + ny y + c >= 0. */
function clip(poly, nx, ny, c) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const da = nx * a[0] + ny * a[1] + c, db = nx * b[0] + ny * b[1] + c;
    if (da >= 0) out.push(a);
    if ((da >= 0) !== (db >= 0)) { const t = da / (da - db); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
  }
  return out;
}

const FLIP_X = [-1, 0, 0, 1, 0, 0];     // left becomes right
const FLIP_Y = [1, 0, 0, -1, 0, 0];     // up becomes down
const UNIT = [1, 0, 0, 1];              // lattice: two shifts (x1, y1, x2, y2)
const HEX = [1, 0, 0.5, S3 / 2];
const SQUARE = [[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]];

/* The symmetries. `piece` is the region copied by the moves; `gens` generate the moves (lattice shifts
 * are implied). Everything else (all moves, which edges are mirrors) is derived, see symmetryOf(). */
const GROUPS = {
  pmm:  { label: 'Mirror both ways (pmm)',          lattice: UNIT, gens: [FLIP_X, FLIP_Y], piece: SQUARE },
  pmx:  { label: 'Mirror left-right (pm)',          lattice: [1, 0, 0, 0.5], gens: [FLIP_X], piece: SQUARE },
  pmy:  { label: 'Mirror up-down (pm)',             lattice: [0.5, 0, 0, 1], gens: [FLIP_Y], piece: SQUARE },
  p4m:  { label: 'Kaleidoscope 4-fold (p4m)',       lattice: UNIT, gens: [FLIP_X, FLIP_Y, [0, 1, 1, 0, 0, 0]], piece: [[0, 0], [0.5, 0], [0.5, 0.5]] },
  p4:   { label: 'Pinwheel (p4)',                   lattice: UNIT, gens: [turn(90)], piece: SQUARE },
  p4g:  { label: 'Pinwheel with mirrors (p4g)',     lattice: UNIT, gens: [turn(90), [0, -1, -1, 0, 0.5, 0.5]], piece: [[0, 0], [0.5, 0], [0, 0.5]] },
  pgg:  { label: 'Glide (pgg)',                     lattice: UNIT, gens: [turn(180), [1, 0, 0, -1, 0.5, 0.5]], piece: SQUARE },
  pmg:  { label: 'Mirror and glide (pmg)',          lattice: UNIT, gens: [FLIP_X, [-1, 0, 0, -1, 0.5, 0]], piece: SQUARE },
  cmm:  { label: 'Staggered mirror (cmm)',          lattice: [1, 0, 0.5, 0.5], gens: [FLIP_X, FLIP_Y], piece: [[0, 0], [0.5, 0], [0, 0.5]] },
  p6m:  { label: 'Kaleidoscope 6-fold (p6m)',       hex: true, lattice: HEX, gens: [turn(60), FLIP_Y], piece: [[0, 0], [0.5, 0], [0.5, S3 / 6]] },
  p6:   { label: 'Hexagon pinwheel (p6)',           hex: true, lattice: HEX, gens: [turn(60)], piece: [[0, 0], [0.5, -S3 / 6], [0.5, S3 / 6]] },
  p3:   { label: 'Three-way pinwheel (p3)',         hex: true, lattice: HEX, gens: [turn(120)], piece: [[0, 0], [0.5, S3 / 6], [0, S3 / 3], [-0.5, S3 / 6]] },
  p3m1: { label: 'Triangles (p3m1)',                hex: true, lattice: HEX, gens: [turn(120), [0.5, S3 / 2, S3 / 2, -0.5, 0, 0]], piece: [[0, 0], [0.5, -S3 / 6], [0.5, S3 / 6]] },
  p31m: { label: 'Triangles with pinwheels (p31m)', hex: true, lattice: HEX, gens: [turn(120), FLIP_Y], piece: [[0, 0], [1, 0], [0.5, S3 / 6]] },
};

/* Whole cells of the six-sided lattice that fit a square tile: [across, up] in cells of 1 x sqrt(3). */
const HEX_FITS = { '2x1': [2, 1], '3x2': [3, 2], '5x3': [5, 3], '7x4': [7, 4], '12x7': [12, 7] };

const built = new Map();

/** Everything derived from a symmetry's definition. */
export function symmetryOf(id) {
  if (built.has(id)) return built.get(id);
  const def = GROUPS[id] || GROUPS.pmm;
  const [ax, ay, bx, by] = def.lattice, det = ax * by - ay * bx;
  const reduce = g => {                                             // remove whole lattice shifts
    const u = (g[4] * by - g[5] * bx) / det, v = (g[5] * ax - g[4] * ay) / det;
    const fu = u - Math.floor(u + 1e-7), fv = v - Math.floor(v + 1e-7);
    return [g[0], g[1], g[2], g[3], fu * ax + fv * bx, fu * ay + fv * by];
  };
  // every move of the group, up to lattice shifts
  const moves = [[1, 0, 0, 1, 0, 0]];
  for (let i = 0; i < moves.length && moves.length < 64; i++) {
    for (const gen of def.gens) {
      const h = reduce(compose(gen, moves[i]));
      if (!moves.some(m => same(m, h))) moves.push(h);
    }
  }
  // the piece, counter-clockwise, and its edges. An edge is a mirror if flipping across it is a move.
  const piece = def.piece.map(v => v.slice());
  if (twiceArea(piece) < 0) piece.reverse();
  let perimeter = 0;
  const edges = piece.map((v, i) => {
    const w = piece[(i + 1) % piece.length];
    const len = Math.hypot(w[0] - v[0], w[1] - v[1]), ux = (w[0] - v[0]) / len, uy = (w[1] - v[1]) / len;
    const flip = [2 * ux * ux - 1, 2 * ux * uy, 2 * ux * uy, 2 * uy * uy - 1, 0, 0];
    flip[4] = v[0] - (flip[0] * v[0] + flip[1] * v[1]);
    flip[5] = v[1] - (flip[2] * v[0] + flip[3] * v[1]);
    const reduced = reduce(flip);
    perimeter += len;
    return { nx: -uy, ny: ux, c: uy * v[0] - ux * v[1], flip, mirror: moves.some(m => same(m, reduced)) };
  });
  const sym = {
    id, hex: !!def.hex, lattice: def.lattice, det, gens: def.gens, moves, piece, edges,
    inradius: twiceArea(piece) / perimeter,
    seams: edges.some(e => !e.mirror),
  };
  built.set(id, sym);
  return sym;
}

/**
 * The copies of the piece whose (softened) outline reaches into the lattice cell at the origin, packed for
 * the shader. `soft` is the half width of the cross-fade in cell units.
 */
export function copiesOf(sym, soft) {
  const [ax, ay, bx, by] = sym.lattice;
  const cell = [[0, 0], [ax, ay], [ax + bx, ay + by], [bx, by]];
  const margin = Math.max(soft, AA_MAX);
  let list = [];
  for (const m of sym.moves) {
    for (let i = -3; i <= 3; i++) {
      for (let j = -3; j <= 3; j++) {
        const g = m.slice();
        g[4] += i * ax + j * bx; g[5] += i * ay + j * by;
        const back = invert(g);
        let poly = cell.map(v => apply(back, v[0], v[1]));
        for (const e of sym.edges) {
          poly = clip(poly, e.nx, e.ny, e.c + (e.mirror ? 0 : margin));
          if (poly.length < 3) break;
        }
        const area = poly.length < 3 ? 0 : Math.abs(twiceArea(poly));
        if (area > 1e-7) list.push({ g, back, area, parent: list.length });
      }
    }
  }
  // Two copies that are mirror images of each other across a mirror edge show the same image along that
  // edge, so together they must count once: group them.
  const find = i => { while (list[i].parent !== i) i = list[i].parent; return i; };
  list.forEach((p, i) => {
    for (const e of sym.edges) {
      if (!e.mirror) continue;
      const h = compose(p.g, e.flip);
      const j = list.findIndex(o => same(o.g, h));
      if (j < 0) continue;
      const a = find(i), b = find(j);
      if (a !== b) list[Math.max(a, b)].parent = Math.min(a, b);
    }
  });
  list.forEach((p, i) => { p.group = find(i); });
  if (list.length > MAX_COPIES) list = list.sort((p, q) => q.area - p.area).slice(0, MAX_COPIES);
  list.sort((p, q) => p.group - q.group || q.area - p.area);

  const ca = new Float32Array(MAX_COPIES * 4), cb = new Float32Array(MAX_COPIES * 3);
  list.forEach((p, i) => {
    const b = p.back;
    ca.set([b[0], b[2], b[1], b[3]], i * 4);                       // matrix columns
    cb.set([b[4], b[5], p.group], i * 3);
  });
  return { count: list.length, ca, cb, list };
}

const OPTIONS = Object.entries(GROUPS).map(([value, g]) => ({ value, label: g.label }));
const isHex = p => !!(GROUPS[p.symmetry] && GROUPS[p.symmetry].hex);

export default defineShaderGenerator({
  id: 'image-symmetry',
  name: 'Symmetry',
  kind: 'image',
  description: 'Builds a seamless pattern by mirroring, turning and gliding one piece of your picture.',
  params: [
    { type: 'group', label: 'Pattern' },
    {
      id: 'symmetry', label: 'Symmetry', type: 'select', default: 'pmm', options: OPTIONS,
      hint: 'How the piece of your picture is repeated. Mirrors always join perfectly; turns and glides are blended where they meet.',
    },
    { id: 'repeats', label: 'Repeats', type: 'range', min: 1, max: 8, step: 1, default: 1, show: p => !isHex(p), hint: 'How many times the pattern repeats across the tile.' },
    {
      id: 'hexrepeats', label: 'Repeats', type: 'select', default: '5x3', show: isHex,
      options: [
        { value: '2x1', label: '2 across (15% stretch)' },
        { value: '3x2', label: '3 across (13% stretch)' },
        { value: '5x3', label: '5 across (4% stretch)' },
        { value: '7x4', label: '7 across (1% stretch)' },
        { value: '12x7', label: '12 across (1% stretch)' },
      ],
      hint: 'Six-sided patterns only fit a square tile at certain counts. The small remainder is absorbed by stretching the pattern.',
    },
    {
      id: 'soft', label: 'Seam softness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35,
      show: p => symmetryOf(p.symmetry).seams,
      hint: 'Blends the joins where turned or shifted pieces meet. 0 is a clean cut.',
    },

    { type: 'group', label: 'Source region' },
    { id: 'zoom', label: 'Zoom', type: 'range', min: 1, max: 8, step: 0.01, default: 1, hint: 'How far to zoom into the image. At 1 the piece is as large as the image allows.' },
    { id: 'panx', label: 'Pan X', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Moves the piece sideways across the image. Zoom in for more room.' },
    { id: 'pany', label: 'Pan Y', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Moves the piece up and down the image. Zoom in for more room.' },
    { id: 'rotation', label: 'Rotation', type: 'range', min: -180, max: 180, step: 1, default: 0, hint: 'Turns the piece on the image, in degrees.' },
  ],
  presets: [
    { name: 'Mirror', params: {} },
    { name: 'Kaleidoscope 4', params: { symmetry: 'p4m' } },
    { name: 'Kaleidoscope 6', params: { symmetry: 'p6m' } },
    { name: 'Pinwheel', params: { symmetry: 'p4' } },
    { name: 'Glide', params: { symmetry: 'pgg' } },
    { name: 'Triangles', params: { symmetry: 'p3m1' } },
    { name: 'Hexagon pinwheel', params: { symmetry: 'p6' } },
  ],

  uniforms(params, ctx, state) {
    const sym = symmetryOf(params.symmetry);
    const soft = sym.seams ? Math.min(1, Math.max(0, +params.soft || 0)) * SOFT_MAX * sym.inradius : 0;
    const key = sym.id + '|' + soft.toFixed(5);
    if (state.key !== key) { state.key = key; state.copies = copiesOf(sym, soft); }
    const copies = state.copies;

    // tile -> cell units
    let cx, cy;
    if (sym.hex) { const fit = HEX_FITS[params.hexrepeats] || HEX_FITS['5x3']; cx = fit[0]; cy = fit[1] * S3; }
    else cx = cy = Math.max(1, Math.round(+params.repeats || 1));

    // The piece on the image: turned, then made as large as fits, then zoomed and panned.
    const src = ctx.source;
    const aspect = src ? src.width / src.height : 1;
    const th = (+params.rotation || 0) * Math.PI / 180, c = Math.cos(th), s = Math.sin(th);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const v of sym.piece) {
      const x = c * v[0] - s * v[1], y = s * v[0] + c * v[1];
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    const bw = x1 - x0, bh = y1 - y0;
    const k = Math.min(aspect / bw, 1 / bh) / Math.max(1, +params.zoom || 1);     // image heights per cell unit
    const mx = aspect / 2 + 0.5 * (+params.panx || 0) * (aspect - k * bw);
    const my = 0.5 + 0.5 * (+params.pany || 0) * (1 - k * bh);
    const ox = mx - k * (x0 + x1) / 2, oy = my - k * (y0 + y1) / 2;

    // mip level that holds only the broad lighting of the piece
    const texels = k * Math.max(bw, bh) * (src ? src.height : 512);
    const maxLod = Math.floor(Math.log2(Math.max(2, src ? Math.max(src.width, src.height) : 512)));
    const lowLod = Math.min(Math.max(1, maxLod - 2), Math.max(1, Math.log2(texels / 8)));

    const [ax, ay, bx, by] = sym.lattice;
    const edge = new Float32Array(12), softs = new Float32Array(4);
    sym.edges.forEach((e, i) => { edge.set([e.nx, e.ny, e.c], i * 3); softs[i] = e.mirror ? -1 : soft; });
    return {
      uCount: copies.count, uCA: copies.ca, uCB: copies.cb,
      uEdges: sym.edges.length, uEdge: edge, uSoft: softs,
      uLat: [ax, ay, bx, by],
      uLatInv: [by / sym.det, -ay / sym.det, -bx / sym.det, ax / sym.det],
      uCell: [cx, cy],
      uSrcM: [k * c / aspect, k * s, -k * s / aspect, k * c],
      uSrcO: [ox / aspect, oy],
      uLowLod: lowLod,
    };
  },

  glsl: /* glsl */`
    const int SY_MAX = ${MAX_COPIES};
    const float SY_AA_MAX = ${AA_MAX.toFixed(3)};
    uniform int uCount;            // copies of the piece to visit
    uniform vec4 uCA[SY_MAX];      // per copy: matrix that takes a point of the plane back into the piece
    uniform vec3 uCB[SY_MAX];      //           its offset (xy), and the group of mirror twins it belongs to (z)
    uniform int uEdges;            // edges of the piece (3 or 4)
    uniform vec3 uEdge[4];         // inward normal (xy) and offset (z): distance inside = dot(n, q) + z
    uniform vec4 uSoft;            // per edge: half width of the cross-fade in cell units, or -1 for a mirror
    uniform vec4 uLat, uLatInv;    // lattice of the pattern and its inverse (matrix columns)
    uniform vec2 uCell;            // cell units per tile
    uniform vec4 uSrcM;            // piece -> image (matrix columns)
    uniform vec2 uSrcO;
    uniform float uLowLod;         // mip level that holds only the broad lighting

    vec4 generate(vec2 uv) {
      vec2 P = uv * uCell;
      vec2 p = P - mat2(uLat.xy, uLat.zw) * floor(mat2(uLatInv.xy, uLatInv.zw) * P);   // into the cell at the origin
      mat2 S = mat2(uSrcM.xy, uSrcM.zw);
      vec2 px = uCell * uPixel;                                    // one render pixel, in cell units
      float aa = min(0.75 * max(px.x, px.y), SY_AA_MAX);

      // Mirror twins show the same image where both are present, so of each group only the strongest copy
      // counts. The groups are then cross-faded: lighting plainly, detail with its contrast kept.
      vec3 sumL = vec3(0.0), sumD = vec3(0.0);
      float W = 0.0, W2 = 0.0;
      float gw = 0.0, group = -1.0;
      vec3 gc = vec3(0.0), gl = vec3(0.0);
      for (int i = 0; i < SY_MAX; i++) {
        if (i >= uCount) break;
        vec3 cb = uCB[i];
        if (cb.z != group) {
          sumL += gw * gl; sumD += gw * (gc - gl); W += gw; W2 += gw * gw;
          gw = 0.0; group = cb.z;
        }
        mat2 A = mat2(uCA[i].xy, uCA[i].zw);
        vec2 q = A * p + cb.xy;                                    // where the pixel lies in this copy's piece
        float w = 1.0;
        for (int e = 0; e < 4; e++) {
          if (e >= uEdges) break;
          float d = dot(uEdge[e].xy, q) + uEdge[e].z;
          float h = uSoft[e];
          w *= h < 0.0 ? step(-1e-4, d) : smoothstep(-max(h, aa), max(h, aa), d);
        }
        if (w <= gw) continue;
        gw = w;
        mat2 G = S * A;
        vec2 s = S * q + uSrcO;
        gc = textureGrad(uSource, s, G * vec2(px.x, 0.0), G * vec2(0.0, px.y)).rgb;
        gl = textureLod(uSource, s, uLowLod).rgb;
      }
      sumL += gw * gl; sumD += gw * (gc - gl); W += gw; W2 += gw * gw;
      vec3 c = sumL / max(W, 1e-6) + sumD * inversesqrt(max(W2, 1e-12));
      return vec4(c, clamp(luma(c), 0.0, 1.0));
    }`,
});
