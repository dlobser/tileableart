/* Tileable Art: textiles (woven cloth, knits, wicker and cane, carpet and pile).
 *
 * Everything is built from whole numbers of threads, stitches, strands and tufts per tile, so it repeats
 * exactly. Structures are height fields first (which yarn is on top is simply the higher one), and the
 * colour is shaded from the same shapes, so normal and height maps always agree with the picture.
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';
import { makeTexture } from '../../engine/gl.js';
import { hexToRgb } from '../../engine/util.js';

// ------------------------------------------------------------------------------------------------ shared GLSL
const LIB = /* glsl */`
#include <fbm>

// Weight for detail of 'f' cells per tile: 1 while a cell covers 4+ render pixels, 0 once it is below 2.
float aaw(float f) { return clamp(uRes / f * 0.5 - 1.0, 0.0, 1.0); }

// fbm whose octaves fade out as they approach the pixel size. About -1..1.
float fbmA(vec2 p, vec2 per, float seed, int octaves, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, f = 1.0;
  for (int i = 0; i < 6; i++) {
    if (i >= octaves) break;
    sum += amp * aaw(max(per.x, per.y) * f) * pnoise(p * f, per * f, seed + float(i) * 19.1);
    norm += amp; amp *= gain; f *= 2.0;
  }
  return sum / norm;
}

// Modulo that is right for negative numbers too.
int pm(int a, int n) { return a - n * int(floor(float(a) / float(n))); }

// Loose fibres: thin, slightly bent strokes at random angles, one candidate per cell. Coverage 0..1.
float hairs(vec2 p, vec2 per, float seed, float halfLen, float halfWidth) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float cov = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
    vec2 q = vec2(o) + vec2(hashf(h), hashf(h2)) - f;
    float ang = hashf(h3) * PI; vec2 dir = vec2(cos(ang), sin(ang));
    float len = halfLen * (0.35 + 0.65 * hashf(h4));
    float al = dot(q, dir);
    float side = dot(q, vec2(-dir.y, dir.x)) + (hashf(ihash(h4)) - 0.5) * 0.6 * (al * al / len - 0.3 * len);
    cov = max(cov, (1.0 - smoothstep(halfWidth * 0.4, halfWidth, abs(side))) * (1.0 - smoothstep(len * 0.6, len, abs(al))));
  }
  return cov;
}
`;

// ------------------------------------------------------------------------------------------------ woven cloth
const SEQ_W = 256;      // widest thread count the colour sequence texture can hold

// How many threads a weave needs before it repeats: [across, down].
function weaveRepeat(p) {
  const z = Math.max(2, Math.round(p.zig || 8));
  switch (p.weave) {
    case 'twill21': return [3, 3];
    case 'twill22': case 'twill31': case 'basket': return [4, 4];
    case 'satin': return [5, 5];
    case 'herringbone': return [2 * z, 4];
    case 'oxford': return [4, 2];
    default: return [2, 2];
  }
}
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const lcm = (a, b) => a / gcd(a, b) * b;

/** Whole thread counts [across, down], rounded up so that weave and colour pattern close at the tile edge. */
function weaveCounts(p) {
  let [mx, my] = weaveRepeat(p);
  if (p.pattern === 'houndstooth') { mx = lcm(mx, 8); my = lcm(my, 8); }
  const up = (n, m) => Math.min(SEQ_W - (SEQ_W % m), Math.max(m, Math.ceil(Math.round(n) / m) * m));
  return [up(p.threads, mx), up(p.picks, my)];
}

// Tartan setts as full repeats of [palette index, relative width]. Palette: 0 = colour 1 ... 3 = colour 4.
const SETTS = {
  tartan1: [[0, 8], [1, 1], [0, 1], [1, 1], [0, 1], [1, 4], [2, 5], [1, 2], [2, 5], [1, 4], [0, 1], [1, 1], [0, 1], [1, 1]],
  tartan2: [[0, 12], [1, 3], [3, 1], [1, 1], [3, 1], [1, 1], [2, 4], [0, 2], [1, 1], [0, 1], [3, 2], [0, 1], [1, 1], [0, 2], [2, 4], [1, 1], [3, 1], [1, 1], [3, 1], [1, 3]],
  tartan3: [[3, 2], [0, 8], [1, 2], [2, 2], [1, 2], [2, 2], [1, 2], [0, 8]],
};

/** Palette index of every thread of one direction (0 = warp, 1 = weft). */
function threadColours(p, n, axis) {
  const out = new Array(n);
  const reps = Math.max(1, Math.min(Math.round(p.repeats || 1), n >> 1));
  const sett = SETTS[p.pattern];
  let total = 0;
  if (sett) for (const s of sett) total += s[1];
  for (let k = 0; k < n; k++) {
    const ph = ((k + 0.5) * reps / n) % 1;
    let c = axis;                                     // solid: colour 1 down the warp, colour 2 across the weft
    switch (p.pattern) {
      case 'stripes': c = axis === 0 ? (ph < 0.5 ? 0 : 1) : 1; break;
      case 'pinstripe': c = axis === 0 && Math.floor(k * reps / n) !== Math.floor((k - 1) * reps / n) ? 1 : 0; break;
      case 'gingham': c = ph < 0.5 ? 0 : 1; break;
      case 'houndstooth': c = (k % 8) < 4 ? 0 : 1; break;
      default:
        if (sett) {
          let u = ph * total;
          for (const s of sett) { if (u < s[1]) { c = s[0]; break; } u -= s[1]; }
        }
    }
    out[k] = c;
  }
  return out;
}

const weave = defineShaderGenerator({
  id: 'weave',
  name: 'Woven cloth',
  kind: 'procedural',
  description: 'Cloth woven thread by thread: plain, twill, satin, basket and herringbone, in solids, stripes, checks and tartans.',
  post: { relief: 0.45 },
  params: [
    {
      id: 'weave', label: 'Weave', type: 'select', default: 'plain',
      options: [
        { value: 'plain', label: 'Plain (1 over 1)' }, { value: 'twill21', label: 'Twill 2/1' },
        { value: 'twill22', label: 'Twill 2/2' }, { value: 'twill31', label: 'Twill 3/1 (denim)' },
        { value: 'satin', label: 'Satin' }, { value: 'basket', label: 'Basket 2 x 2' },
        { value: 'herringbone', label: 'Herringbone' }, { value: 'oxford', label: 'Oxford' },
      ],
    },
    {
      id: 'dir', label: 'Twill direction', type: 'select', default: 'right', show: p => /^twill/.test(p.weave),
      options: [{ value: 'right', label: 'Rising to the right' }, { value: 'left', label: 'Rising to the left' }],
    },
    { id: 'zig', label: 'Zigzag width (threads)', type: 'range', min: 4, max: 16, step: 2, default: 8, show: p => p.weave === 'herringbone' },
    { id: 'threads', label: 'Threads across', type: 'range', min: 8, max: 160, step: 1, default: 48, hint: 'Rounded up to fit the weave and the pattern' },
    { id: 'picks', label: 'Threads down', type: 'range', min: 8, max: 160, step: 1, default: 48, hint: 'Rounded up to fit the weave and the pattern' },
    { type: 'group', label: 'Yarn' },
    { id: 'thick', label: 'Thread thickness', type: 'range', min: 0.4, max: 1, step: 0.01, default: 0.88, hint: 'Lower values open gaps between the threads' },
    { id: 'slub', label: 'Uneven threads', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35 },
    { id: 'twist', label: 'Yarn twist', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'fuzz', label: 'Fuzz', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { type: 'group', label: 'Colour' },
    {
      id: 'pattern', label: 'Pattern', type: 'select', default: 'solid',
      options: [
        { value: 'solid', label: 'Solid (warp and weft colour)' }, { value: 'stripes', label: 'Stripes' },
        { value: 'pinstripe', label: 'Pinstripe' }, { value: 'gingham', label: 'Gingham check' },
        { value: 'houndstooth', label: 'Houndstooth' }, { value: 'tartan1', label: 'Tartan, three colours' },
        { value: 'tartan2', label: 'Tartan, four colours' }, { value: 'tartan3', label: 'Lined check' },
      ],
    },
    { id: 'repeats', label: 'Pattern repeats', type: 'range', min: 1, max: 16, step: 1, default: 4, show: p => !['solid', 'houndstooth'].includes(p.pattern) },
    { id: 'colorA', label: 'Colour 1 (warp)', type: 'color', default: '#cbbfa3' },
    { id: 'colorB', label: 'Colour 2 (weft)', type: 'color', default: '#d6ccb4' },
    { id: 'colorC', label: 'Colour 3', type: 'color', default: '#2e5d3a', show: p => /^tartan/.test(p.pattern) },
    { id: 'colorD', label: 'Colour 4', type: 'color', default: '#e8e2d0', show: p => p.pattern === 'tartan2' || p.pattern === 'tartan3' },
    { id: 'variation', label: 'Colour variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Linen', category: 'Fabric', params: { threads: 44, picks: 40, thick: 0.8, slub: 0.85, twist: 0.4, fuzz: 0.4, variation: 0.6, colorA: '#c9bc9f', colorB: '#d4c8ad' } },
    { name: 'Canvas', category: 'Fabric', params: { threads: 34, picks: 30, thick: 1, slub: 0.3, twist: 0.7, fuzz: 0.2, variation: 0.35, colorA: '#d8cdb4', colorB: '#e3dac4' } },
    { name: 'Burlap', category: 'Fabric', params: { threads: 22, picks: 20, thick: 0.68, slub: 0.9, twist: 0.7, fuzz: 0.9, variation: 0.8, colorA: '#a17c4b', colorB: '#b28d58' }, post: { relief: 0.6 } },
    { name: 'Denim', category: 'Fabric', params: { weave: 'twill31', threads: 72, picks: 60, thick: 0.96, slub: 0.6, twist: 0.5, fuzz: 0.3, variation: 0.75, colorA: '#2c4670', colorB: '#d9dde4' } },
    { name: 'Chambray', category: 'Fabric', params: { threads: 80, picks: 72, thick: 0.92, slub: 0.45, twist: 0.4, fuzz: 0.25, variation: 0.5, colorA: '#5a80b6', colorB: '#eef1f5' } },
    { name: 'Satin', category: 'Fabric', params: { weave: 'satin', threads: 100, picks: 70, thick: 1, slub: 0.05, twist: 0.1, fuzz: 0, variation: 0.25, colorA: '#9c1d3c', colorB: '#8a1733' }, post: { relief: 0.3 } },
    { name: 'Tweed herringbone', category: 'Fabric', params: { weave: 'herringbone', zig: 8, threads: 64, picks: 64, thick: 0.97, slub: 0.5, twist: 0.5, fuzz: 0.85, variation: 0.85, colorA: '#3a393b', colorB: '#b9b1a2' } },
    { name: 'Houndstooth', category: 'Fabric', params: { weave: 'twill22', pattern: 'houndstooth', threads: 64, picks: 64, thick: 0.97, slub: 0.25, twist: 0.4, fuzz: 0.5, variation: 0.4, colorA: '#1d1d20', colorB: '#e9e5db' } },
    { name: 'Gingham', category: 'Fabric', params: { pattern: 'gingham', repeats: 4, threads: 96, picks: 96, thick: 0.93, slub: 0.25, twist: 0.3, fuzz: 0.2, variation: 0.35, colorA: '#c62a3d', colorB: '#f4f1ea' } },
    { name: 'Tartan, blue and green', category: 'Fabric', params: { weave: 'twill22', pattern: 'tartan1', repeats: 2, threads: 144, picks: 144, thick: 0.97, slub: 0.2, twist: 0.35, fuzz: 0.45, variation: 0.4, colorA: '#1f3a6e', colorB: '#14161c', colorC: '#1f5a3a' } },
    { name: 'Tartan, red', category: 'Fabric', params: { weave: 'twill22', pattern: 'tartan2', repeats: 2, threads: 176, picks: 176, thick: 0.97, slub: 0.2, twist: 0.35, fuzz: 0.45, variation: 0.4, colorA: '#b3202c', colorB: '#17203f', colorC: '#1d5a35', colorD: '#f0e6c0' } },
    { name: 'Pinstripe suit', category: 'Fabric', params: { weave: 'twill22', pattern: 'pinstripe', repeats: 6, threads: 96, picks: 96, thick: 0.97, slub: 0.15, twist: 0.4, fuzz: 0.45, variation: 0.3, colorA: '#252833', colorB: '#c9cad0' } },
    { name: 'Basket weave', category: 'Fabric', params: { weave: 'basket', threads: 40, picks: 40, thick: 0.95, slub: 0.3, twist: 0.6, fuzz: 0.3, variation: 0.5, colorA: '#c2a878', colorB: '#d8c9a4' } },
    { name: 'Oxford shirt', category: 'Fabric', params: { weave: 'oxford', threads: 96, picks: 48, thick: 0.95, slub: 0.25, twist: 0.4, fuzz: 0.2, variation: 0.35, colorA: '#7ea2d2', colorB: '#f7f8fa' } },
  ],
  prepare(p, ctx, state) {
    const gl = ctx.gl;
    const [nx, ny] = weaveCounts(p);
    const pal = [p.colorA, p.colorB, p.colorC, p.colorD].map(hexToRgb);
    const data = new Uint8Array(SEQ_W * 2 * 4);
    [threadColours(p, nx, 0), threadColours(p, ny, 1)].forEach((seq, row) => {
      seq.forEach((c, k) => {
        const o = (row * SEQ_W + k) * 4, rgb = pal[c];
        data[o] = Math.round(rgb[0] * 255); data[o + 1] = Math.round(rgb[1] * 255); data[o + 2] = Math.round(rgb[2] * 255); data[o + 3] = 255;
      });
    });
    if (!state.tex) {
      state.tex = makeTexture(gl, { width: SEQ_W, height: 2, data, min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.CLAMP_TO_EDGE });
    } else {
      gl.bindTexture(gl.TEXTURE_2D, state.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SEQ_W, 2, gl.RGBA, gl.UNSIGNED_BYTE, data);
    }
    state.n = [nx, ny];
  },
  uniforms(p, ctx, state) { return { uSeq: state.tex, uN: state.n }; },
  dispose(state, engine) { if (state.tex) engine.gl.deleteTexture(state.tex); },
  glsl: LIB + /* glsl */`
    uniform sampler2D uSeq;     // colour of every thread: row 0 = warp, row 1 = weft
    uniform vec2 uN;            // whole threads across and down

    // 1.0 where the warp (vertical) thread i lies over the weft (horizontal) thread j.
    float warpUp(int i, int j) {
      int d = u_dir == 0 ? 1 : -1;
      if (u_weave == 1) return float(pm(i - d * j, 3) != 0);
      if (u_weave == 2) return float(pm(i - d * j, 4) < 2);
      if (u_weave == 3) return float(pm(i - d * j, 4) != 0);
      if (u_weave == 4) return float(pm(i - 2 * j, 5) != 0);
      if (u_weave == 5) return float(pm((i - pm(i, 2)) / 2 + (j - pm(j, 2)) / 2, 2) == 0);
      if (u_weave == 6) {
        int Z = int(u_zig + 0.5), li = pm(i, Z);
        bool odd = pm((i - li) / Z, 2) == 1;            // every other band runs the other way, one step out of phase
        return float(pm((odd ? Z + 1 - li : li) - j, 4) < 2);
      }
      if (u_weave == 7) return float(pm((i - pm(i, 2)) / 2 + j, 2) == 0);
      return float(pm(i + j, 2) == 0);
    }

    struct Yarn { float cover; float prof; float a; float halfW; float ply; float fib; float tone; float rnd; };

    // One yarn seen from above. d: signed distance from the centre of its lane (in lanes), sc: how far the lane
    // is stretched on this side (threads riding on top spread over their neighbours), z: height of its centre
    // line (-1 under .. 1 over), ua: tile coordinate along it, idx: lane number (wrapped), nA: lanes per tile,
    // nB: crossings along it per tile.
    Yarn yarn(float d, float sc, float z, float ua, float idx, float nA, float nB, float sd) {
      Yarn y;
      vec3 r = cellRand3(vec2(idx, 0.0), vec2(nA, 1.0), sd);
      float L1 = max(1.0, floor(nB / 8.0 + 0.5)), L2 = max(2.0, floor(nB / 2.5 + 0.5));
      float n1 = vnoise(vec2(idx, ua * L1), vec2(nA, L1), sd + 1.0);
      float n2 = vnoise(vec2(idx, ua * L2), vec2(nA, L2), sd + 2.0);
      float n3 = vnoise(vec2(idx, ua * L2 + 0.5), vec2(nA, L2), sd + 3.0);
      // thickness: every thread a little different, drifting along its length, with the odd fat slub
      y.halfW = clamp(0.5 * u_thick * (1.0 + u_slub * (0.4 * (r.x - 0.5) + 0.4 * (n2 - 0.5) + 0.7 * smoothstep(0.6, 0.95, n1))), 0.12, 0.5);
      float cx = (0.5 - y.halfW) * 0.85 * (2.0 * n3 - 1.0);            // it wanders inside its lane
      float hw = y.halfW * mix(0.8, 1.0, smoothstep(-0.5, 0.7, z));      // and is pinched where it passes under
      float a = (d / sc - cx) / hw;
      y.cover = clamp((1.0 - abs(a)) * hw * sc / (uPixel * nA), 0.0, 1.0);
      y.a = a;
      y.prof = sqrt(max(0.0, 1.0 - a * a));
      // twist: plies winding round the yarn, and fibres lying along them
      float ang = asin(clamp(a, -1.0, 1.0));
      float qn = max(2.0, floor(3.0 * nA / (nB * u_thick) + 0.5));
      float turns = qn * nB * ua;
      float ply = abs(sin(PI * (turns + r.y) + 1.7 * ang + 2.0 * (n2 - 0.5)));
      y.ply = mix(0.64, ply, aaw(qn * nB));
      const float K = 4.0;
      float G = max(1.0, floor(nB * 0.7 + 0.5));
      float fib = vnoise(vec2(K * turns + (K * 1.7 / PI) * ang + 64.0 * r.z, ua * G), vec2(K * qn * nB, G), sd + 4.0);
      y.fib = mix(0.5, fib, aaw(0.6 * K * nA / y.halfW));
      y.tone = n2; y.rnd = r.z;
      return y;
    }

    // Height of a thread's centre line between the crossing it is in (state a) and the next one along (state b).
    float zline(float a, float b, float e) { return (2.0 * a - 1.0) * (a == b ? 1.0 : cos(e * (0.5 * PI))); }

    vec4 generate(vec2 uv) {
      vec2 N = uN;
      float Nm = max(N.x, N.y);
      float face = u_weave == 1 ? 0.667 : u_weave == 3 ? 0.75 : u_weave == 4 ? 0.8 : 0.5;
      float crowd = 2.0 * face - 1.0;                    // how far the warp dominates the face of the cloth
      float tight = smoothstep(0.55, 1.0, u_thick);

      // fuzz makes every outline a little ragged
      vec2 q = uv;
      if (u_fuzz > 0.001) {
        float Fw = floor(Nm * 2.0 + 0.5);
        q += u_fuzz * 0.1 / Nm * aaw(Fw * 2.0) * pnoise2(uv * Fw, vec2(Fw), u_seed + 40.0);
      }
      vec2 p = q * N, c = floor(p), f = p - c;
      ivec2 ic = ivec2(c);
      vec2 sg = vec2(f.x < 0.5 ? -1.0 : 1.0, f.y < 0.5 ? -1.0 : 1.0);
      ivec2 io = ic + ivec2(sg);
      float ex = abs(f.x - 0.5) * 2.0, ey = abs(f.y - 0.5) * 2.0;      // 0 at the crossing, 1 at the cell edge

      // the four crossings round the nearest cell corner: which thread is on top at each
      float s00 = warpUp(ic.x, ic.y), s10 = warpUp(io.x, ic.y), s01 = warpUp(ic.x, io.y), s11 = warpUp(io.x, io.y);
      // centre lines (+1 riding over, -1 passing under, a cosine dive in between) of the two warp threads
      // and the two weft threads that could be seen here
      float zw0 = zline(s00, s01, ey), zw1 = zline(s10, s11, ey);
      float zf0 = -zline(s00, s10, ex), zf1 = -zline(s01, s11, ex);
      float upF = 1.0 - 0.7 * crowd;                     // short weft floats never climb as high as long warp floats
      zf0 *= zf0 > 0.0 ? upF : 1.0; zf1 *= zf1 > 0.0 ? upF : 1.0;

      // a thread on top spreads over the lanes of its neighbours; pick the thread that owns this point
      float bx = 0.5 * tight * (0.06 + 0.42 * crowd) * (zw1 - zw0);
      float by = 0.5 * tight * 0.06 * (zf1 - zf0);
      bool ownX = 0.5 * (1.0 - ex) >= bx, ownY = 0.5 * (1.0 - ey) >= by;
      float zW = ownX ? zw0 : zw1, zF = ownY ? zf0 : zf1;
      float iw = ownX ? c.x : c.x + sg.x, jw = ownY ? c.y : c.y + sg.y;
      iw -= N.x * floor((iw + 0.5) / N.x); jw -= N.y * floor((jw + 0.5) / N.y);
      Yarn yw = yarn(f.x - 0.5 - (ownX ? 0.0 : sg.x), ownX ? 1.0 - 2.0 * bx : 1.0 + 2.0 * bx, zW, q.y, iw, N.x, N.y, u_seed + 3.0);
      Yarn yf = yarn(f.y - 0.5 - (ownY ? 0.0 : sg.y), ownY ? 1.0 - 2.0 * by : 1.0 + 2.0 * by, zF, q.x, jw, N.y, N.x, u_seed + 57.0);

      // heights in tile units: slightly flattened tubes riding on each other; the higher one is what you see
      float Tw = 0.72 * yw.halfW / N.x, Tf = 0.72 * yf.halfW / N.y;
      float T0 = 0.36 * u_thick * (1.0 / N.x + 1.0 / N.y);
      float A = 0.5 * T0;
      float pb = 0.12 * u_twist;
      float Hw = A * zW + Tw * (yw.prof + pb * (yw.ply - 0.64));
      float Hf = A * zF + Tf * (yf.prof + pb * (yf.ply - 0.64));
      float k = A * 3.0 * uPixel * Nm + 1e-7;
      float wTop = clamp((Hw - Hf) / k * 0.5 + 0.5, 0.0, 1.0);
      float visW = yw.cover * mix(1.0, wTop, yf.cover);
      float visF = yf.cover * (1.0 - yw.cover * wTop);
      float gap = max(0.0, 1.0 - visW - visF);
      float H = visW * Hw + visF * Hf - gap * (A + 0.6 * T0);
      float h = clamp((H + A + 0.6 * T0) / (2.0 * A + 1.6 * T0), 0.0, 1.0);

      // colour of the two threads
      vec3 colW = texelFetch(uSeq, ivec2(int(iw + 0.5), 0), 0).rgb;
      vec3 colF = texelFetch(uSeq, ivec2(int(jw + 0.5), 1), 0).rgb;
      colW *= 1.0 + u_variation * (0.45 * (yw.rnd - 0.5) + 0.45 * (yw.tone - 0.5));
      colF *= 1.0 + u_variation * (0.45 * (yf.rnd - 0.5) + 0.45 * (yf.tone - 0.5));

      // shading: round across, darker where it dives under, ply grooves, fibre streaks, a sheen on long floats
      float sheen = u_weave == 4 ? 0.45 : 0.05;
      float lw = (0.42 + 0.58 * yw.prof) * (0.5 + 0.5 * smoothstep(-1.0, 0.6, zW))
               * (1.0 - 0.34 * u_twist * (1.0 - yw.ply)) * (1.0 + 0.45 * u_twist * (yw.fib - 0.5))
               + sheen * pow(yw.prof, 10.0) * pow(max(zW, 0.0), 3.0);
      float lf = (0.42 + 0.58 * yf.prof) * (0.5 + 0.5 * smoothstep(-1.0, 0.6, zF))
               * (1.0 - 0.34 * u_twist * (1.0 - yf.ply)) * (1.0 + 0.45 * u_twist * (yf.fib - 0.5))
               + sheen * pow(yf.prof, 10.0) * pow(max(zF, 0.0), 3.0);
      vec3 gapCol = mix(colW, colF, 0.5) * mix(0.14, 0.38, u_fuzz);
      vec3 col = visW * colW * lw + visF * colF * lf + gap * gapCol;

      // fuzz: fine mottling and loose fibres lying across the weave
      if (u_fuzz > 0.001) {
        float Ff = floor(Nm * 3.0 + 0.5);
        float fz = fbmA(uv * Ff, vec2(Ff), u_seed + 20.0, 3, 0.65);
        col *= 1.0 + 0.3 * u_fuzz * fz;
        float Fh = max(2.0, floor(Nm / 3.0 + 0.5));
        float hr = hairs(uv * Fh, vec2(Fh), u_seed + 30.0, 0.85, 0.035) * aaw(Fh * 12.0);
        hr = max(hr, 0.8 * hairs(uv * Fh * 2.0 + 0.37, vec2(Fh * 2.0), u_seed + 31.0, 0.85, 0.05) * aaw(Fh * 20.0));
        col = mix(col, col * 1.3 + 0.07, hr * u_fuzz * 0.75);
        h += u_fuzz * (0.05 * fz + 0.06 * hr);
      }

      // threads too fine to draw: fall back to the mixed colour instead of shimmering
      float lod = aaw(Nm * 0.8);
      col = mix(mix(colF, colW, face) * 0.72, col, lod);
      float depth = clamp(50.0 * (2.0 * A + 1.6 * T0), 0.15, 1.0);
      h = 0.5 + depth * lod * (h - 0.5);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ knitting
const KNIT_STITCHES = ['stockinette', 'reverse', 'garter', 'rib1', 'rib2', 'seed', 'cable'];
const roundUpTo = (n, m) => Math.max(m, Math.ceil(Math.round(n) / m) * m);

/** Whole stitches across and rows down, rounded up so the stitch pattern and stripes close at the tile edge. */
function knitCounts(p) {
  let mx = 1, my = 1;
  switch (p.stitch) {
    case 'garter': my = 2; break;
    case 'rib1': mx = 2; break;
    case 'rib2': mx = 4; break;
    case 'seed': mx = 2; my = 2; break;
    case 'cable': mx = 2 * Math.round(p.cableWidth || 3) + 3; my = Math.round(p.cableRows || 8); break;
  }
  if (p.colors === 'stripes') my = lcm(my, 2 * Math.max(1, Math.round(p.stripeRows || 2)));
  return [roundUpTo(p.stitches, mx), roundUpTo(p.rows, my)];
}

const knit = defineShaderGenerator({
  id: 'knit',
  name: 'Knitted fabric',
  kind: 'procedural',
  description: 'Hand and machine knits stitch by stitch: stockinette, purl, garter, ribbing, seed stitch and cables, fine or chunky.',
  post: { relief: 0.5 },
  params: [
    {
      id: 'stitch', label: 'Stitch', type: 'select', default: 'stockinette',
      options: [
        { value: 'stockinette', label: 'Stockinette (rows of Vs)' }, { value: 'reverse', label: 'Reverse stockinette (bumps)' },
        { value: 'garter', label: 'Garter (ridges)' }, { value: 'rib1', label: 'Rib 1 x 1' }, { value: 'rib2', label: 'Rib 2 x 2' },
        { value: 'seed', label: 'Seed (moss) stitch' }, { value: 'cable', label: 'Cable' },
      ],
    },
    { id: 'cableWidth', label: 'Cable width (stitches per strand)', type: 'range', min: 2, max: 4, step: 1, default: 3, show: p => p.stitch === 'cable' },
    { id: 'cableRows', label: 'Rows between cable crossings', type: 'range', min: 6, max: 16, step: 2, default: 8, show: p => p.stitch === 'cable' },
    { id: 'stitches', label: 'Stitches across', type: 'range', min: 4, max: 64, step: 1, default: 16, hint: 'Few stitches = chunky knit. Rounded up to fit the pattern' },
    { id: 'rows', label: 'Rows down', type: 'range', min: 4, max: 90, step: 1, default: 22, hint: 'Rounded up to fit the pattern and stripes' },
    { type: 'group', label: 'Yarn' },
    { id: 'thick', label: 'Yarn thickness', type: 'range', min: 0.6, max: 1.15, step: 0.01, default: 0.95, hint: 'Lower values show gaps between the stitches' },
    { id: 'twist', label: 'Ply twist', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'fuzz', label: 'Fuzz', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { type: 'group', label: 'Colour' },
    {
      id: 'colors', label: 'Colouring', type: 'select', default: 'solid',
      options: [{ value: 'solid', label: 'One colour' }, { value: 'stripes', label: 'Stripes' }, { value: 'marled', label: 'Marled (two-colour yarn)' }],
    },
    { id: 'stripeRows', label: 'Stripe height (rows)', type: 'range', min: 1, max: 10, step: 1, default: 3, show: p => p.colors === 'stripes' },
    { id: 'colorA', label: 'Yarn colour', type: 'color', default: '#b23a3f' },
    { id: 'colorB', label: 'Second colour', type: 'color', default: '#ece4d4', show: p => p.colors !== 'solid' },
    { id: 'variation', label: 'Colour variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Red stockinette', category: 'Fabric', params: { stitches: 16, rows: 22, colorA: '#a8323a' } },
    { name: 'Chunky cream cable knit', category: 'Fabric', params: { stitch: 'cable', cableWidth: 3, cableRows: 8, stitches: 18, rows: 24, thick: 1.0, twist: 0.55, fuzz: 0.35, colorA: '#e6dcc6', variation: 0.25 }, post: { relief: 0.6 } },
    { name: 'Grey rib cuff', category: 'Fabric', params: { stitch: 'rib2', stitches: 24, rows: 34, thick: 0.95, twist: 0.5, fuzz: 0.25, colorA: '#6f7277', variation: 0.3 } },
    { name: 'Mustard garter stitch', category: 'Fabric', params: { stitch: 'garter', stitches: 16, rows: 28, thick: 1.0, twist: 0.6, fuzz: 0.3, colorA: '#c99a2e' } },
    { name: 'Moss stitch, forest green', category: 'Fabric', params: { stitch: 'seed', stitches: 20, rows: 28, thick: 1.0, twist: 0.5, fuzz: 0.45, colorA: '#3f5d43', variation: 0.35 } },
    { name: 'Navy and white stripes', category: 'Fabric', params: { stitches: 30, rows: 42, colors: 'stripes', stripeRows: 3, thick: 0.95, twist: 0.4, fuzz: 0.15, colorA: '#1f2c4f', colorB: '#eeeae0', variation: 0.2 } },
    { name: 'Marled wool purl', category: 'Fabric', params: { stitch: 'reverse', stitches: 14, rows: 22, colors: 'marled', thick: 1.05, twist: 0.8, fuzz: 0.55, colorA: '#4c5c74', colorB: '#c9c3b5', variation: 0.3 } },
  ],
  defines(p) {
    return { KST: Math.max(0, KNIT_STITCHES.indexOf(p.stitch)), KCOL: Math.max(0, ['solid', 'stripes', 'marled'].indexOf(p.colors)) };
  },
  uniforms(p) {
    return { uKN: knitCounts(p), uKC: [Math.round(p.cableWidth || 3), Math.round(p.cableRows || 8)] };
  },
  glsl: LIB + /* glsl */`
    uniform vec2 uKN;     // whole stitches across, rows down
    uniform vec2 uKC;     // cable: stitches per strand, rows per crossing
    float gPx, gPlyAA;

    struct KT { float h; float lum; float cov; vec2 cell; float pph; };

    // One loop of yarn seen from above: an ellipse (optionally bent), rounded like a tube. tilt sinks its
    // upper end, where the yarn dives behind the next row.
    void ell(inout KT t, vec2 q, vec2 ax, float A, float B, float bend, float base, float tilt, vec2 cell, float ph) {
      vec2 pe = vec2(-ax.y, ax.x);
      float u = dot(q, ax) / A;
      float v = dot(q, pe) / B - bend * u * u;
      float r2 = u * u + v * v;
      if (r2 >= 1.0) return;
      float r = sqrt(r2), prof = sqrt(1.0 - r2);
      float cov = clamp((1.0 - r) * B / gPx, 0.0, 1.0);
      float dive = smoothstep(0.05, 1.0, u) * tilt;
      float pph = (u * A + 0.9 * v * B) * 4.5 + ph;
      float ply = mix(0.6, 0.5 + 0.5 * cos(TAU * pph), gPlyAA);
      float H = base + 0.6 * prof * (1.0 - dive) + 0.08 * u_twist * (ply - 0.5) * prof;
      t.cov = max(t.cov, cov);
      if (H > t.h) {
        t.h = H; t.cell = cell; t.pph = pph;
        t.lum = (0.5 + 0.6 * prof) * (1.0 - 0.45 * dive) * clamp(0.95 + 0.6 * base, 0.6, 1.2)
              * (1.0 - 0.3 * u_twist * (1.0 - ply));
      }
    }

    void knitCell(inout KT t, vec2 q, vec2 cell, float base, float ph) {
      float B = 0.25 * u_thick;
      ell(t, q - vec2(-0.21, 0.07), vec2(-0.41, 0.912), 0.62, B, 0.0, base, 0.55, cell, ph);
      ell(t, q - vec2(0.21, 0.07), vec2(0.41, 0.912), 0.62, B, 0.0, base, 0.55, cell, ph + 0.5);
    }
    void purlCell(inout KT t, vec2 q, vec2 cell, float base, float ph) {
      ell(t, q - vec2(0.0, 0.2), vec2(1.0, 0.0), 0.56, 0.27 * u_thick, -0.45, base, 0.0, cell, ph);
      ell(t, q - vec2(0.5, -0.27), vec2(1.0, 0.0), 0.5, 0.22 * u_thick, 0.45, base - 0.12, 0.0, cell, ph + 0.3);
    }

    int kType(int ix, int iy) {      // 0 = knit (V), 1 = purl (bump)
    #if KST == 1
      return 1;
    #elif KST == 2
      return pm(iy, 2) == 0 ? 1 : 0;
    #elif KST == 3
      return pm(ix, 2);
    #elif KST == 4
      return pm(ix, 4) < 2 ? 0 : 1;
    #elif KST == 5
      return pm(ix + iy, 2);
    #else
      return 0;
    #endif
    }
    float kBase(int ty) {
    #if KST == 3 || KST == 4
      return ty == 0 ? 0.22 : -0.25;
    #elif KST == 2
      return ty == 0 ? -0.2 : 0.05;
    #else
      return 0.0;
    #endif
    }

    vec4 generate(vec2 uv) {
      vec2 N = uKN;
      float Nm = max(N.x, N.y);
      gPx = uPixel * Nm;
      gPlyAA = aaw(Nm * 9.0);
      vec2 q0 = uv;
      if (u_fuzz > 0.001) {
        float Fw = floor(Nm * 3.0 + 0.5);
        q0 += u_fuzz * 0.05 / Nm * aaw(Fw * 2.0) * pnoise2(uv * Fw, vec2(Fw), u_seed + 40.0);
      }
      vec2 s = q0 * N, c = floor(s);
      KT t; t.h = -1e9; t.lum = 0.0; t.cov = 0.0; t.cell = c; t.pph = 0.0;

    #if KST == 6
      float W = uKC.x, P = 2.0 * W + 3.0, R = uKC.y;
      float pn = floor(s.x / P), lx0 = s.x - pn * P;
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        vec2 cell = c + vec2(dx, dy);
        if (cell.x - P * floor(cell.x / P) > 2.5) continue;          // purl columns between the cables
        purlCell(t, s - cell - 0.5, cell, -0.18, cellRand(cell, N, u_seed + 7.0));
      }
      float tt = fract(s.y / R), cu = smoothstep(0.0, 0.5, tt), lift = sin(PI * clamp(tt * 2.0, 0.0, 1.0));
      for (int k = 0; k < 2; k++) {
        float off = k == 0 ? W * cu : W * (1.0 - cu);
        float base = 0.22 + (k == 0 ? 0.3 : -0.2) * lift;
        float lx = lx0 - 3.0 - off, fx = floor(lx);
        for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
          float ix = fx + float(dx);
          if (ix < 0.0 || ix > W - 0.5) continue;
          vec2 cell = vec2(pn * P + 3.0 + ix + W * float(k), c.y + float(dy));
          knitCell(t, vec2(lx - ix - 0.5, s.y - cell.y - 0.5), cell, base, cellRand(cell, N, u_seed + 7.0));
        }
      }
    #else
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        vec2 cell = c + vec2(dx, dy);
        int ty = kType(int(cell.x), int(cell.y));
        float ph = cellRand(cell, N, u_seed + 7.0);
        if (ty == 0) knitCell(t, s - cell - 0.5, cell, kBase(0), ph);
        else purlCell(t, s - cell - 0.5, cell, kBase(1), ph);
      }
    #endif

      // colour of the winning stitch
      vec2 cw = t.cell - N * floor(t.cell / N);
      vec3 r = cellRand3(cw, N, u_seed + 11.0);
      vec3 yc = u_colorA;
    #if KCOL == 1
      float sr = max(1.0, floor(u_stripeRows + 0.5));
      if (mod(floor((cw.y + 0.5) / sr), 2.0) > 0.5) yc = u_colorB;
    #elif KCOL == 2
      // two-colour plies: short random runs of each colour along the yarn
      float pk = hash11(floor(t.pph * 0.7 + 64.0) + floor(r.y * 97.0) * 7.0);
      yc = mix(mix(u_colorA, u_colorB, 0.4), pk < 0.4 ? u_colorB : u_colorA, aaw(Nm * 4.5));
    #endif
      float rowTone = cellRand(vec2(0.0, cw.y), vec2(1.0, N.y), u_seed + 13.0);
      yc *= 1.0 + u_variation * (0.35 * (r.x - 0.5) + 0.2 * (rowTone - 0.5));
      vec3 col = yc * t.lum;
      vec3 gapC = yc * mix(0.1, 0.32, u_fuzz);
      col = mix(gapC, col, t.cov);
      float h = t.cov * clamp((t.h + 0.45) / 1.45, 0.0, 1.0);

      if (u_fuzz > 0.001) {
        float Ff = floor(Nm * 5.0 + 0.5);
        float fz = fbmA(uv * Ff, vec2(Ff), u_seed + 20.0, 3, 0.6);
        col *= 1.0 + 0.25 * u_fuzz * fz;
        float Fh = max(2.0, floor(Nm * 0.7 + 0.5));
        float hr = hairs(uv * Fh, vec2(Fh), u_seed + 30.0, 0.8, 0.03) * aaw(Fh * 14.0);
        hr = max(hr, 0.8 * hairs(uv * Fh * 2.0 + 0.37, vec2(Fh * 2.0), u_seed + 31.0, 0.8, 0.045) * aaw(Fh * 24.0));
        col = mix(col, yc * 1.1 + 0.04, hr * u_fuzz * 0.6);
        h += u_fuzz * (0.04 * fz + 0.05 * hr);
      }

      float lod = aaw(Nm * 0.7);
      col = mix(yc * 0.62, col, lod);
      h = mix(0.5, h, lod);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ wicker & cane
const WICKER = ['basket', 'twill', 'cane', 'herring', 'bamboo'];

function wickerCounts(p) {
  if (p.pattern === 'cane') { const n = roundUpTo(p.across, 2); return [n, n]; }
  const [mx, my] = { basket: [2, 2], twill: [4, 4], herring: [8, 4], bamboo: [4, 4] }[p.pattern] || [2, 2];
  return [roundUpTo(p.across, mx), roundUpTo(p.down, my)];
}

const wicker = defineShaderGenerator({
  id: 'wicker',
  name: 'Wicker and cane',
  kind: 'procedural',
  description: 'Basketry strand by strand: round-reed basket weave, twill wicker, open chair cane, rattan herringbone and bamboo matting.',
  post: { relief: 0.55 },
  params: [
    {
      id: 'pattern', label: 'Weave', type: 'select', default: 'basket',
      options: [
        { value: 'basket', label: 'Basket weave (round reeds)' }, { value: 'twill', label: 'Twill wicker' },
        { value: 'cane', label: 'Chair cane (open weave)' }, { value: 'herring', label: 'Rattan herringbone' },
        { value: 'bamboo', label: 'Bamboo mat' },
      ],
    },
    { id: 'across', label: 'Strands across', type: 'range', min: 4, max: 64, step: 1, default: 10, hint: 'Rounded up to fit the weave' },
    { id: 'down', label: 'Strands down', type: 'range', min: 4, max: 64, step: 1, default: 16, show: p => p.pattern !== 'cane' },
    { id: 'width', label: 'Strand width', type: 'range', min: 0.5, max: 1, step: 0.01, default: 0.92, hint: 'Lower values open gaps between the strands' },
    { id: 'stake', label: 'Upright width', type: 'range', min: 0.3, max: 1, step: 0.01, default: 0.55, show: p => p.pattern === 'basket' },
    { id: 'gloss', label: 'Shine', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35 },
    { id: 'irregular', label: 'Irregularity', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { type: 'group', label: 'Colour' },
    { id: 'colorA', label: 'Strand colour', type: 'color', default: '#c49a5e' },
    { id: 'colorB', label: 'Upright colour', type: 'color', default: '#a97f48', show: p => p.pattern !== 'cane' },
    { id: 'gapColor', label: 'Colour behind', type: 'color', default: '#24170d' },
    { id: 'variation', label: 'Colour variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Willow basket', category: 'Fabric', params: { across: 9, down: 16, width: 0.94, stake: 0.55, gloss: 0.3, irregular: 0.5, colorA: '#b88d55', colorB: '#9a7342', variation: 0.6 }, post: { relief: 0.6 } },
    { name: 'Chair cane', category: 'Fabric', params: { pattern: 'cane', across: 8, width: 0.9, gloss: 0.6, irregular: 0.25, colorA: '#d7b77c', gapColor: '#1b120b', variation: 0.35 } },
    { name: 'Rattan herringbone', category: 'Fabric', params: { pattern: 'herring', across: 24, down: 24, width: 0.96, gloss: 0.45, irregular: 0.3, colorA: '#c8a26a', colorB: '#bb945c', variation: 0.45 } },
    { name: 'Dark twill wicker', category: 'Fabric', params: { pattern: 'twill', across: 16, down: 16, width: 0.9, gloss: 0.4, irregular: 0.35, colorA: '#6b4528', colorB: '#5c3a21', gapColor: '#140c07', variation: 0.45 } },
    { name: 'Bamboo mat', category: 'Fabric', params: { pattern: 'bamboo', across: 8, down: 8, width: 0.97, gloss: 0.5, irregular: 0.2, colorA: '#d9bf86', colorB: '#cdb178', gapColor: '#3a2a16', variation: 0.4 } },
    { name: 'White painted wicker', category: 'Fabric', params: { across: 12, down: 20, width: 0.92, stake: 0.6, gloss: 0.25, irregular: 0.3, colorA: '#ece8df', colorB: '#e2ddd2', gapColor: '#4d4a45', variation: 0.15 } },
  ],
  defines(p) { return { WPAT: Math.max(0, WICKER.indexOf(p.pattern)) }; },
  uniforms(p) { return { uWN: wickerCounts(p) }; },
  glsl: LIB + /* glsl */`
    uniform vec2 uWN;

    float wUp(int i, int j) {          // 1 where the upright (vertical) strand lies on top
    #if WPAT == 0
      return float(pm(i + j, 2) == 0);
    #elif WPAT == 3
      int li = pm(i, 4);
      bool odd = pm((i - li) / 4, 2) == 1;
      return float(pm((odd ? 5 - li : li) - j, 4) < 2);
    #else
      return float(pm(i - j, 4) < 2);
    #endif
    }
    float zl(float a, float b, float e) { return (2.0 * a - 1.0) * (a == b ? 1.0 : cos(e * (0.5 * PI))); }

    struct WS { float cov; float H; float lum; float tone; };

    // One strand across its lane. d: offset from the lane centre (lanes), hw: half width (lanes), z: -1 under
    // .. 1 over, ua: tile coordinate along it, idx: lane (wrapped), nA lanes, nB crossings along, hl: where
    // the highlight sits across it (-1..1).
    WS wStrand(float d, float hw, float z, float ua, float idx, float nA, float nB, float sd, float hl) {
      WS s;
      vec3 r = cellRand3(vec2(idx, 0.0), vec2(nA, 1.0), sd);
      float L = max(1.0, floor(nB / 5.0 + 0.5));
      float n1 = vnoise(vec2(idx, ua * L), vec2(nA, L), sd + 1.0);
      float w = hw * (1.0 + u_irregular * (0.25 * (r.x - 0.5) + 0.3 * (n1 - 0.5)));
      float cx = u_irregular * 0.12 * (r.y - 0.5) * (0.5 - hw);
      float a = (d - cx) / w;
      s.cov = clamp((1.0 - abs(a)) * w / (uPixel * nA), 0.0, 1.0);
      float aa = min(abs(a), 1.0);
    #if WPAT == 4
      float prof = sqrt(max(0.0, 1.0 - pow(aa, 5.0)));
      float T = 0.16;
    #elif WPAT == 1 || WPAT == 3
      float prof = sqrt(max(0.0, 1.0 - pow(aa, 3.0)));
      float T = 0.3;
    #else
      float prof = sqrt(max(0.0, 1.0 - aa * aa));
      float T = 0.55;
    #endif
      float G = max(1.0, floor(nB * 1.5 + 0.5));
      float fib = vnoise(vec2(idx * 16.0 + a * 4.0, ua * G), vec2(nA * 16.0, G), sd + 5.0);
      fib = mix(0.5, fib, aaw(nA * 16.0 / max(w, 0.05)));
      s.H = 0.4 * z + T * prof + 0.03 * (fib - 0.5);
      float dive = 0.45 + 0.55 * smoothstep(-1.0, 0.6, z);
    #if WPAT == 4
      float lum = 0.72 + 0.28 * prof;
    #else
      float lum = 0.4 + 0.6 * prof;
    #endif
      lum *= dive * (1.0 + 0.35 * (fib - 0.5));
      lum += u_gloss * 0.45 * pow(max(0.0, 1.0 - abs(a - hl) * 2.0), 3.0) * dive;
    #if WPAT == 4
      // bamboo nodes: a raised, darker ring every so often along each strip
      float M = max(1.0, floor(nB / 3.0 + 0.5));
      float sp = fract(ua * M + r.z);
      float dn = min(sp, 1.0 - sp) / M * nB;
      float node = (1.0 - smoothstep(0.03, 0.1, dn)) * aaw(nB * 8.0);
      lum *= 1.0 - 0.3 * node;
      s.H += 0.05 * node;
    #endif
      s.lum = lum;
      s.tone = 0.55 * r.z + 0.45 * n1;
      return s;
    }

    vec3 tint(vec3 c, float tone) {
      // natural fibre: darker strands are also a little warmer
      float k = u_variation * (tone - 0.5);
      return c * (1.0 + 0.55 * k) * vec3(1.0 + 0.08 * k, 1.0, 1.0 - 0.1 * k);
    }

  #if WPAT == 2
    struct CT2 { float h; float lum; float cov; float tone; };
    void cane(inout CT2 t, float a, float w, float base, float ua, float idx, float nA, float sd, float hl, float mask) {
      float aa = abs(a);
      if (aa >= 1.0 || mask <= 0.0) return;
      vec3 r = cellRand3(vec2(idx, 0.0), vec2(nA, 1.0), sd);
      float n1 = vnoise(vec2(idx, ua * 3.0), vec2(nA, 3.0), sd + 1.0);
      float prof = sqrt(1.0 - pow(aa, 4.0));
      float G = floor(uWN.x * 2.0 + 0.5);
      float fib = vnoise(vec2(idx * 16.0 + a * 3.0, ua * G), vec2(nA * 16.0, G), sd + 5.0);
      fib = mix(0.5, fib, aaw(nA * 24.0));
      float H = base + 0.22 * prof;
      float cov = clamp((1.0 - aa) * w / (uPixel * uWN.x), 0.0, 1.0) * mask;
      t.cov = max(t.cov, cov);
      if (H > t.h) {
        t.h = H;
        t.lum = (0.55 + 0.45 * prof) * (0.6 + 0.5 * base) * (1.0 + 0.3 * (fib - 0.5))
              + u_gloss * 0.4 * pow(max(0.0, 1.0 - abs(a - hl) * 2.2), 3.0);
        t.tone = 0.55 * r.z + 0.45 * n1;
      }
    }
  #endif

    vec4 generate(vec2 uv) {
      vec2 N = uWN;
      float Nm = max(N.x, N.y);
    #if WPAT == 2
      float n = N.x;
      vec2 p = uv * n;
      vec2 kn = floor(p + 0.5), g = p - kn;            // from the nearest knot (where the pairs cross)
      vec2 f = p - floor(p) - 0.5;                     // from the nearest hole centre
      float w = 0.1 * u_width / 0.9, o = w * 0.98;      // the two strands of each pair lie side by side
      float hs = 0.5 - o - w;
      float kd = hs * 1.4142 - 0.11;
      float wd = 0.5 * 1.4142 * (2.0 * hs - kd * 1.4142) * 1.3;
      float hole = max(max(abs(f.x), abs(f.y)) - hs, (abs(f.x) + abs(f.y)) * 0.7071 - kd);
      float px = uPixel * n;
      float mask = clamp(hole / px + 0.5, 0.0, 1.0);
      float sink = 0.2 * (1.0 - smoothstep(0.0, 0.12, hole));
      float kp = float(pm(int(kn.x) + int(kn.y), 2)) * 2.0 - 1.0;
      float kx = kn.x - n * floor(kn.x / n), ky = kn.y - n * floor(kn.y / n);
      CT2 t; t.h = -1e9; t.lum = 0.0; t.cov = 0.0; t.tone = 0.5;
      cane(t, (g.x + o) / w, w, 0.3 + 0.05 * kp, uv.y, kx * 2.0, 2.0 * n, u_seed + 3.0, -0.4, 1.0);
      cane(t, (g.x - o) / w, w, 0.3 - 0.05 * kp, uv.y, kx * 2.0 + 1.0, 2.0 * n, u_seed + 3.0, -0.4, 1.0);
      cane(t, (g.y + o) / w, w, 0.36 - 0.05 * kp, uv.x, ky * 2.0, 2.0 * n, u_seed + 5.0, 0.4, 1.0);
      cane(t, (g.y - o) / w, w, 0.36 + 0.05 * kp, uv.x, ky * 2.0 + 1.0, 2.0 * n, u_seed + 5.0, 0.4, 1.0);
      float e1 = p.x + p.y, m1 = floor(e1 + 0.5), e2 = p.x - p.y, m2 = floor(e2 + 0.5);
      cane(t, (e1 - m1) * 0.7071 / wd, wd, 0.5 + 0.08 * kp - sink, uv.x - uv.y, m1 - n * floor(m1 / n), n, u_seed + 7.0, 0.3, mask);
      cane(t, (e2 - m2) * 0.7071 / wd, wd, 0.5 - 0.08 * kp - sink, uv.x + uv.y, m2 - n * floor(m2 / n), n, u_seed + 9.0, 0.3, mask);
      vec3 base = tint(u_colorA, t.tone);
      vec3 col = mix(u_gapColor, base * t.lum, t.cov);
      float h = t.cov * clamp(t.h / 0.9, 0.0, 1.0);
      float lod = aaw(n * 1.2);
      col = mix(mix(u_gapColor, u_colorA, 0.7), col, lod);
      h = mix(0.5, h, lod);
      return vec4(col, clamp(h, 0.0, 1.0));
    #else
      vec2 p = uv * N, c = floor(p), f = p - c;
      ivec2 ic = ivec2(c);
      vec2 sg = vec2(f.x < 0.5 ? -1.0 : 1.0, f.y < 0.5 ? -1.0 : 1.0);
      ivec2 io = ic + ivec2(sg);
      float ex = abs(f.x - 0.5) * 2.0, ey = abs(f.y - 0.5) * 2.0;
      float s00 = wUp(ic.x, ic.y), s01 = wUp(ic.x, io.y), s10 = wUp(io.x, ic.y);
      float zV = zl(s00, s01, ey), zH = -zl(s00, s10, ex);
      float iw = c.x - N.x * floor(c.x / N.x), jw = c.y - N.y * floor(c.y / N.y);
    #if WPAT == 0
      float hwV = 0.5 * u_stake;
    #else
      float hwV = 0.5 * u_width;
    #endif
      WS sv = wStrand(f.x - 0.5, hwV, zV, uv.y, iw, N.x, N.y, u_seed + 3.0, -0.35);
      WS sh = wStrand(f.y - 0.5, 0.5 * u_width, zH, uv.x, jw, N.y, N.x, u_seed + 57.0, 0.35);
      float vTop = clamp((sv.H - sh.H) / 0.06 + 0.5, 0.0, 1.0);
      float visV = sv.cov * mix(1.0, vTop, sh.cov);
      float visH = sh.cov * (1.0 - sv.cov * vTop);
      float gap = max(0.0, 1.0 - visV - visH);
      vec3 colV = tint(u_colorB, sv.tone) * sv.lum;
      vec3 colH = tint(u_colorA, sh.tone) * sh.lum;
      // the gaps: whatever is behind, a little lit by the strands round it
      vec3 gapC = u_gapColor * (0.8 + 0.4 * max(sv.cov, sh.cov));
      vec3 col = visV * colV + visH * colH + gap * gapC;
      float h = visV * (sv.H + 0.45) * 0.95 + visH * (sh.H + 0.45) * 0.95;
      float lod = aaw(Nm * 0.9);
      col = mix(mix(u_colorA, u_colorB, 0.5) * 0.7, col, lod);
      h = mix(0.5, h, lod);
      return vec4(col, clamp(h, 0.0, 1.0));
    #endif
    }`,
});

// ------------------------------------------------------------------------------------------------ carpet & rugs
const PILES = ['loop', 'cut', 'shag', 'sisal', 'ribbed'];
const RUG_PATTERNS = ['none', 'checker', 'stripes', 'diamonds', 'lattice'];

function carpetCounts(p) {
  const n = Math.max(2, Math.round(p.density));
  const even = v => Math.max(2, 2 * Math.round(v / 2));
  switch (p.pile) {
    case 'loop': return [n, even(n * 0.85)];
    case 'sisal': return [n, even(n * 1.2)];
    case 'ribbed': return [n, Math.max(2, Math.round(n * 0.45))];
    default: return [n, n];
  }
}

const carpet = defineShaderGenerator({
  id: 'carpet',
  name: 'Carpet and rugs',
  kind: 'procedural',
  description: 'Carpet pile tuft by tuft: Berber loops, plush cut pile, shag, sisal and corded rugs, with simple patterns coloured through the pile.',
  post: { relief: 0.45 },
  params: [
    {
      id: 'pile', label: 'Pile', type: 'select', default: 'loop',
      options: [
        { value: 'loop', label: 'Loop pile (Berber)' }, { value: 'cut', label: 'Cut pile (plush)' }, { value: 'shag', label: 'Shag' },
        { value: 'sisal', label: 'Sisal / jute boucle' }, { value: 'ribbed', label: 'Ribbed cord' },
      ],
    },
    { id: 'density', label: 'Pile density', type: 'range', min: 6, max: 96, step: 1, default: 36, hint: 'Tufts or loops across the tile' },
    { id: 'uneven', label: 'Unevenness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'shading', label: 'Brushed shading', type: 'range', min: 0, max: 1, step: 0.01, default: 0.25, hint: 'Light and dark patches where the pile has been brushed different ways' },
    { type: 'group', label: 'Colour' },
    { id: 'colorA', label: 'Pile colour', type: 'color', default: '#cbbba0' },
    { id: 'colorB', label: 'Fleck colour', type: 'color', default: '#5e4c3a' },
    { id: 'fleck', label: 'Flecks', type: 'range', min: 0, max: 1, step: 0.01, default: 0.15 },
    {
      id: 'pattern', label: 'Pattern', type: 'select', default: 'none',
      options: [
        { value: 'none', label: 'None' }, { value: 'checker', label: 'Checks' }, { value: 'stripes', label: 'Stripes' },
        { value: 'diamonds', label: 'Diamonds' }, { value: 'lattice', label: 'Lattice' },
      ],
    },
    { id: 'repeats', label: 'Pattern repeats', type: 'range', min: 1, max: 12, step: 1, default: 3, show: p => p.pattern !== 'none' },
    { id: 'colorC', label: 'Pattern colour', type: 'color', default: '#7a2f2a', show: p => p.pattern !== 'none' },
    { id: 'variation', label: 'Colour variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Oatmeal Berber', category: 'Fabric', params: { pile: 'loop', density: 34, uneven: 0.5, shading: 0.15, colorA: '#cdbd9f', colorB: '#6a5844', fleck: 0.18, variation: 0.35 } },
    { name: 'Plush grey carpet', category: 'Fabric', params: { pile: 'cut', density: 72, uneven: 0.5, shading: 0.6, colorA: '#8d8f93', fleck: 0, variation: 0.25 }, post: { relief: 0.3 } },
    { name: 'Cream shag rug', category: 'Fabric', params: { pile: 'shag', density: 14, uneven: 0.7, shading: 0.2, colorA: '#e8dfcc', colorB: '#cfc3aa', fleck: 0.3, variation: 0.3 }, post: { relief: 0.6 } },
    { name: 'Sisal rug', category: 'Fabric', params: { pile: 'sisal', density: 24, uneven: 0.5, shading: 0.1, colorA: '#c2a173', colorB: '#8f6e45', fleck: 0.3, variation: 0.6 }, post: { relief: 0.55 } },
    { name: 'Ribbed jute', category: 'Fabric', params: { pile: 'ribbed', density: 32, uneven: 0.5, shading: 0.1, colorA: '#b28f5e', colorB: '#8a6b42', fleck: 0.2, variation: 0.35 } },
    { name: 'Checked loop rug', category: 'Fabric', params: { pile: 'loop', density: 48, uneven: 0.35, shading: 0.15, colorA: '#e4dccb', colorB: '#bfb39b', fleck: 0.1, pattern: 'checker', repeats: 4, colorC: '#3d4a5c', variation: 0.25 } },
    { name: 'Red lattice wool rug', category: 'Fabric', params: { pile: 'cut', density: 64, uneven: 0.4, shading: 0.35, colorA: '#8e2c2a', colorB: '#6e1f1e', fleck: 0, pattern: 'lattice', repeats: 3, colorC: '#e3d3b0', variation: 0.3 }, post: { relief: 0.3 } },
  ],
  defines(p) { return { CPILE: Math.max(0, PILES.indexOf(p.pile)), CPAT: Math.max(0, RUG_PATTERNS.indexOf(p.pattern)) }; },
  uniforms(p) { return { uCN: carpetCounts(p) }; },
  glsl: LIB + /* glsl */`
    uniform vec2 uCN;
    float gPx;

    struct PT { float h; float lum; float cov; vec2 ctr; vec4 rn; };
    void take(inout PT t, float H, float lum, float cov, vec2 ctr, vec4 rn) {
      t.cov = max(t.cov, cov);
      if (H > t.h) { t.h = H; t.lum = lum; t.ctr = ctr; t.rn = rn; }
    }
    vec4 rand4(vec2 cell, vec2 per, float sd) {
      uint h = cellHash(ivec2(floor(cell + 0.5)), ivec2(per + 0.5), floatBitsToUint(sd));
      uint h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
      return vec4(hashf(h), hashf(h2), hashf(h3), hashf(h4));
    }

    // Pattern woven through the pile, sampled at a tuft's centre (tile units): 0 = ground, 1 = pattern colour.
    float rugPattern(vec2 tc) {
      float R = floor(u_repeats + 0.5);
      vec2 g = tc * R, fg = fract(g) - 0.5;
    #if CPAT == 1
      return float(pm(int(floor(g.x)) + int(floor(g.y)), 2));
    #elif CPAT == 2
      return step(0.62, fract(g.y)) + step(fract(g.y), 0.06);
    #elif CPAT == 3
      float d = abs(fg.x) + abs(fg.y);
      return max(step(d, 0.26) - step(d, 0.12), step(d, 0.05));
    #elif CPAT == 4
      return max(step(min(abs(fg.x), abs(fg.y)), 0.06), step(abs(fg.x) + abs(fg.y), 0.1));
    #else
      return 0.0;
    #endif
    }

    vec4 generate(vec2 uv) {
      vec2 N = uCN;
      float Nm = max(N.x, N.y);
      gPx = uPixel * Nm;
      vec2 p = uv * N, c = floor(p);
      PT t; t.h = -1e9; t.lum = 0.0; t.cov = 0.0; t.ctr = c + 0.5; t.rn = vec4(0.5);
      float gapK = 0.25;

    #if CPILE == 0
      // Berber: rows of yarn loops, every other row offset by half a loop
      for (int dy = -1; dy <= 1; dy++) {
        float row = c.y + float(dy), xo = 0.5 * float(pm(int(row), 2));
        float cx0 = floor(p.x - xo);
        for (int dx = -1; dx <= 1; dx++) {
          vec2 cell = vec2(cx0 + float(dx), row);
          vec4 rn = rand4(cell, N, u_seed);
          vec2 ctr = cell + vec2(0.5 + xo, 0.5) + (rn.xy - 0.5) * 0.2 * u_uneven;
          vec2 q = rot2((rn.z - 0.5) * 0.6 * u_uneven) * (p - ctr);
          vec2 e = q / vec2(0.47, 0.62);
          float r2 = dot(e, e);
          if (r2 >= 1.0) continue;
          float prof = sqrt(1.0 - r2);
          float slit = (1.0 - smoothstep(0.06, 0.34, abs(e.x))) * (1.0 - smoothstep(0.2, 0.8, abs(e.y)));
          float tw = 0.5 + 0.5 * cos(TAU * (e.y * 1.4 + e.x * 0.9) * 2.0 + rn.w * 6.0);
          float H = 0.3 * u_uneven * rn.w + prof * (1.0 - 0.5 * slit) + 0.05 * tw * prof;
          float lum = (0.38 + 0.62 * prof) * (1.0 - 0.45 * slit) * (0.86 + 0.14 * mix(0.5, tw, aaw(Nm * 6.0)));
          take(t, H, lum, clamp((1.0 - sqrt(r2)) * 0.47 / gPx, 0.0, 1.0), ctr, rn);
        }
      }
    #elif CPILE == 1
      // plush: dense round tufts, their tips a mass of fibre ends
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        vec2 cell = c + vec2(dx, dy);
        vec4 rn = rand4(cell, N, u_seed);
        vec2 ctr = cell + 0.5 + (rn.xy - 0.5) * 0.75;
        float rad = 0.6 + 0.15 * rn.z;
        float r2 = dot(p - ctr, p - ctr) / (rad * rad);
        if (r2 >= 1.0) continue;
        float prof = sqrt(1.0 - r2);
        take(t, 0.35 * u_uneven * rn.w + 0.7 * prof, 0.55 + 0.45 * prof, clamp((1.0 - sqrt(r2)) * rad / gPx, 0.0, 1.0), ctr, rn);
      }
      float tips = vnoise(p * 3.0, N * 3.0, u_seed + 9.0) * 0.6 + vnoise(p * 7.0, N * 7.0, u_seed + 10.0) * 0.4;
      t.lum *= 1.0 + 0.45 * (tips - 0.5) * aaw(Nm * 6.0);
      t.h += 0.08 * (tips - 0.5);
      gapK = 0.5;
    #elif CPILE == 2
      // shag: long yarn pieces lying every which way, piled on top of each other
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) for (int k = 0; k < 2; k++) {
        vec2 cell = c + vec2(dx, dy);
        vec4 rn = rand4(cell, N, u_seed + 13.0 * float(k));
        vec4 r2v = rand4(cell, N, u_seed + 13.0 * float(k) + 5.0);
        vec2 ctr = cell + 0.5 + (rn.xy - 0.5) * 0.6;
        float ang = rn.z * PI;
        vec2 dir = vec2(cos(ang), sin(ang));
        float len = 0.62 + 0.28 * r2v.x, wd = 0.27 + 0.09 * r2v.y;
        vec2 q = p - ctr;
        float al = dot(q, dir);
        float e = al / len;
        if (abs(e) >= 1.0) continue;
        float sd = dot(q, vec2(-dir.y, dir.x)) - (r2v.z - 0.5) * 0.9 * u_uneven * (al * al / len - 0.3 * len);
        float wl = wd * sqrt(1.0 - e * e * e * e);
        float a = sd / wl;
        if (abs(a) >= 1.0) continue;
        float prof = sqrt(1.0 - a * a);
        float tw = 0.5 + 0.5 * cos(TAU * (al * 5.0 + sd * 3.5) + rn.w * 9.0);
        float layer = rn.w + 0.25 * e * (r2v.w - 0.5);
        float H = layer + 0.35 * prof;
        float lum = (0.35 + 0.65 * prof) * (0.6 + 0.45 * layer) * (0.85 + 0.15 * mix(0.5, tw, aaw(Nm * 10.0)));
        take(t, H, lum, clamp((1.0 - abs(a)) * wl / gPx, 0.0, 1.0), ctr, rn);
      }
      t.h = (t.h - 0.1) * 0.85;
      gapK = 0.38;
    #elif CPILE == 3
      // sisal boucle: twisted lumps of coarse fibre, slanting alternately row by row (a herringbone)
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        vec2 cell = c + vec2(dx, dy);
        vec4 rn = rand4(cell, N, u_seed);
        float sgn = pm(int(cell.y), 2) == 0 ? 1.0 : -1.0;
        vec2 ctr = cell + 0.5 + (rn.xy - 0.5) * 0.12 * u_uneven;
        vec2 ax = normalize(vec2(1.0, 0.95 * sgn)), pe = vec2(-ax.y, ax.x);
        vec2 q = p - ctr;
        float u = dot(q, ax) / 0.74, v = dot(q, pe) / 0.36;
        float r2 = u * u + v * v;
        if (r2 >= 1.0) continue;
        float prof = sqrt(1.0 - r2);
        float fn = vnoise(vec2(u * 1.5 + rn.z * 40.0, v * 6.0 + rn.w * 40.0), vec2(997.0), u_seed + 4.0);
        fn = mix(0.5, fn, aaw(Nm * 8.0));
        float H = 0.15 * u_uneven * rn.w + 0.8 * prof + 0.12 * fn;
        float lum = (0.42 + 0.58 * prof) * (0.7 + 0.6 * fn);
        take(t, H, lum, clamp((1.0 - sqrt(r2)) * 0.36 / gPx, 0.0, 1.0), ctr, rn);
      }
      gapK = 0.3;
    #else
      // ribbed cord: rounded ribs made of small tight loops
      {
        float row = c.y, fy = p.y - row - 0.5;
        vec4 rr = rand4(vec2(0.0, row), vec2(1.0, N.y), u_seed);
        float a = fy / 0.47;
        if (abs(a) < 1.0) {
          float prof = sqrt(1.0 - a * a);
          // each loop is a twisted lump, slanting the same way along the cord
          float lp = p.x + rr.x + fy * (0.7 + 0.3 * u_uneven);
          float li = floor(lp), lf = fract(lp) - 0.5;
          float bump = sqrt(max(0.0, 1.0 - 4.0 * lf * lf));
          vec4 rn = rand4(vec2(li, row), vec2(N.x, N.y), u_seed + 2.0);
          float bk = mix(0.75, bump, aaw(Nm * 2.0));
          float fn = vnoise(vec2(lf * 3.0 + rn.z * 40.0, a * 5.0 + rn.y * 40.0), vec2(997.0), u_seed + 4.0);
          fn = mix(0.5, fn, aaw(Nm * 10.0));
          float H = prof * (0.62 + 0.38 * bk) + 0.08 * fn + 0.08 * u_uneven * (rn.w - 0.5);
          float lum = (0.4 + 0.6 * prof) * (0.55 + 0.45 * bk) * (0.8 + 0.4 * fn);
          take(t, H, lum, clamp((1.0 - abs(a)) * 0.47 / gPx, 0.0, 1.0), vec2(li + 0.5 - rr.x, row + 0.5), rn);
        }
      }
      gapK = 0.22;
    #endif

      // colour of the winning tuft: ground or pattern, the odd fleck, a little variation
      vec2 tc = t.ctr / N;
      vec3 yc = u_colorA;
    #if CPAT > 0
      yc = mix(yc, u_colorC, clamp(rugPattern(tc), 0.0, 1.0));
    #endif
      yc = mix(yc, u_colorB, step(1.0 - u_fleck * 0.6, t.rn.z) * step(0.001, u_fleck));
      yc *= 1.0 + u_variation * 0.5 * (t.rn.x - 0.5);
      // brushed shading: soft lighter and darker patches across the whole pile
      float br = fbm(uv * vec2(2.0, 4.0) + 0.12 * pnoise2(uv * 3.0, vec2(3.0), u_seed + 61.0), vec2(2.0, 4.0), u_seed + 50.0, 3);
      float shade = 1.0 + u_shading * 0.55 * br;
      vec3 col = mix(yc * gapK, yc * t.lum, t.cov) * shade;
      float h = t.cov * clamp((t.h + 0.1) / 1.3, 0.0, 1.0);
      h += 0.06 * u_shading * br;
      float lod = aaw(Nm * 0.7);
      col = mix(yc * 0.7 * shade, col, lod);
      h = mix(0.5, h, lod);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

export default [weave, knit, wicker, carpet];
