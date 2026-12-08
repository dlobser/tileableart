/* Tileable Art: particles that draw.
 *
 * Strokes are grown on the CPU: particles are scattered evenly over the tile (a jittered grid, drawn in a
 * shuffled order) and each one walks through a flow field that repeats on the tile, recording its path.
 * The paths go to the GPU as a float texture; every path is drawn as a ribbon (one instance per wrap copy,
 * all copies of a stroke adjacent in draw order), so a stroke that leaves the tile comes back in on the
 * opposite side and the stacking is the same on both sides of every edge.
 *
 * The outline of a stroke (taper), its cross-section, colours and height are evaluated per pixel, so the
 * look does not depend on how many segments a stroke has and tips stay sharp at any export size.
 */
import { VS_TILE, drawFullscreen, makeTexture } from '../engine/gl.js';
import { resolveIncludes } from '../engine/glsl.js';
import { clamp, hash32, hexToRgb, wrapOffsets, yieldToBrowser } from '../engine/util.js';

const TAU = Math.PI * 2;
const MAX_STEPS = 64;
const STEP_BUDGET = 5e6;        // most particle steps simulated (density x steps saturates beyond this)
const VERTEX_BUDGET = 12e6;     // most ribbon vertices drawn per pass, wrap copies included
const AREA_BUDGET = 160;        // most paint laid down, in tile areas (bounds overdraw)
const AA_FRINGE = 1 / 256;      // widest anti-aliasing fringe around a ribbon, in tile units
const MITER_MAX = 1.5;          // longest mitre at a bend, as a multiple of the half-width
const DROOP_GAIN = 7;           // radians of bend at droop = 1 for a stroke lying across gravity
const WIGGLE_GAIN = 5;          // heading random walk (radians, standard deviation) at wiggle = 1
const INST_BYTES = 20;          // per-instance record: offset.xy, index, length (float32) + 4 random bytes
const GROUND_HEIGHT = 0.82;     // level of the untouched surface when strokes are engraved

/** Slider position (0..100) to tile units. Both are exponential: every step is the same relative change. */
const lengthOf = v => 0.01 * Math.pow(200, clamp(v, 0, 100) / 100);      // 0.01 .. 2 tiles
const widthOf = v => 0.0004 * Math.pow(400, clamp(v, 0, 100) / 100);     // 0.0004 .. 0.16 tiles

// ---------------------------------------------------------------------------------------------- flow field
/**
 * A flow field that repeats on the tile, tabulated on an R x R grid (R is a power of two) with two numbers
 * per node. It comes from one octave of gradient noise on a wrapped freq x freq lattice.
 *   streams: [noise value, 0]         the noise turns the heading away from the base direction
 *   swirls:  curl of the noise        closed eddies, the classic "curl noise" look
 *   tufts:   gradient of the noise    strokes fan out of the hollows and gather on the crests
 */
function buildFlow(freq, seed, pattern) {
  const F = freq;
  const R = F <= 6 ? 64 : F <= 12 ? 128 : 256;
  const gx = new Float32Array(F * F), gy = new Float32Array(F * F);
  for (let i = 0; i < F * F; i++) {
    const a = hash32(Math.imul(i + 1, 0x9E3779B1) ^ Math.imul(seed + 101, 0x85EBCA6B)) / 4294967296 * TAU;
    gx[i] = Math.cos(a);
    gy[i] = Math.sin(a);
  }
  const data = new Float32Array(R * R * 2);
  const mode = pattern === 'swirls' ? 1 : pattern === 'tufts' ? 2 : 0;
  let sum = 0;
  for (let j = 0; j < R; j++) {
    const py = j / R * F, iy = Math.floor(py), fy = py - iy;
    const r0 = (iy % F) * F, r1 = ((iy + 1) % F) * F;
    const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10), duy = 30 * fy * fy * (fy * (fy - 2) + 1);
    for (let i = 0; i < R; i++) {
      const px = i / R * F, ix = Math.floor(px), fx = px - ix;
      const c0 = ix % F, c1 = (ix + 1) % F;
      const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10), dux = 30 * fx * fx * (fx * (fx - 2) + 1);
      const a = r0 + c0, b = r0 + c1, c = r1 + c0, d = r1 + c1;
      const va = gx[a] * fx + gy[a] * fy, vb = gx[b] * (fx - 1) + gy[b] * fy;
      const vc = gx[c] * fx + gy[c] * (fy - 1), vd = gx[d] * (fx - 1) + gy[d] * (fy - 1);
      const k = va - vb - vc + vd;
      const o = (j * R + i) * 2;
      if (mode === 0) {
        data[o] = 1.4142 * (va + ux * (vb - va) + uy * (vc - va) + ux * uy * k);
      } else {
        const dx = gx[a] + ux * (gx[b] - gx[a]) + uy * (gx[c] - gx[a]) + ux * uy * (gx[a] - gx[b] - gx[c] + gx[d]) + dux * (uy * k + vb - va);
        const dy = gy[a] + ux * (gy[b] - gy[a]) + uy * (gy[c] - gy[a]) + ux * uy * (gy[a] - gy[b] - gy[c] + gy[d]) + duy * (ux * k + vc - va);
        if (mode === 1) { data[o] = dy; data[o + 1] = -dx; } else { data[o] = dx; data[o + 1] = dy; }
        sum += dx * dx + dy * dy;
      }
    }
  }
  if (mode !== 0) {
    const s = 1 / Math.sqrt(Math.max(1e-12, sum / (R * R)));      // typical strength 1
    for (let i = 0; i < data.length; i++) data[i] *= s;
  }
  return { data, R };
}

// ---------------------------------------------------------------------------------------------- simulation
/** Turn slider values into the numbers the simulation works with. */
function resolve(p) {
  return {
    density: clamp(Math.round(p.density), 2, 320),
    seed: Math.round(p.seed) | 0,
    length: lengthOf(p.length),
    lengthVar: clamp(p.lengthVar, 0, 1),
    steps: clamp(Math.round(p.steps), 1, MAX_STEPS),
    direction: p.direction * Math.PI / 180,
    spread: clamp(p.spread, 0, 1),
    pattern: p.pattern,
    flowScale: clamp(Math.round(p.flowScale), 1, 24),
    turbulence: clamp(p.turbulence, 0, 1),
    follow: clamp(p.follow, 0, 1),
    curl: p.curl,
    droop: p.droop,
    wiggle: clamp(p.wiggle, 0, 1),
    width: widthOf(p.width),
  };
}

const SIM_KEYS = ['density', 'seed', 'length', 'lengthVar', 'steps', 'direction', 'spread', 'pattern', 'flowScale', 'turbulence', 'follow', 'curl', 'droop', 'wiggle'];

function prepareSim(P) {
  const d = P.density, cells = d * d, S = P.steps;
  // Walk in steps short enough to feel every bend of the flow, however few segments the stroke is drawn with.
  const sub = clamp(Math.ceil(P.length * P.flowScale * 4 / S), 1, 8);
  const N = Math.min(cells, Math.floor(STEP_BUDGET / (S * sub)));
  // Draw order: a shuffle of the grid cells. The k-th stroke drawn is also the k-th layer from the bottom,
  // and dropping the tail of the list (budgets) thins the strokes out evenly.
  const order = new Uint32Array(cells);
  for (let i = 0; i < cells; i++) order[i] = i;
  let st = hash32(Math.imul(P.seed + 1, 0x9E3779B1) ^ 0x5bd1e995) | 0;
  for (let i = cells - 1; i > 0; i--) {
    st = (st + 0x6D2B79F5) | 0;
    let t = Math.imul(st ^ (st >>> 15), 1 | st);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const j = Math.floor(((t ^ (t >>> 14)) >>> 0) / 4294967296 * (i + 1));
    const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
  }
  const perRow = Math.max(1, Math.floor(2048 / (S + 1)));       // strokes per texture row
  const texW = perRow * (S + 1), texH = Math.max(1, Math.ceil(N / perRow));
  return {
    P, N, S, sub, order, perRow, texW, texH,
    flow: buildFlow(P.flowScale, P.seed, P.pattern),
    pts: new Float32Array(texW * texH * 2),       // RG32F texels: x, y of every path point (not wrapped)
    len: new Float32Array(N),                     // stroke length
    box: new Float32Array(N * 4),                 // bounding box of the centre line: minx, miny, maxx, maxy
    rnd: new Uint8Array(N * 4),                   // tint, brightness, width, spare
  };
}

/** Grow strokes k0..k1-1. Everything about a stroke depends only on its grid cell and the parameters. */
function runSim(s, k0, k1) {
  const P = s.P, S = s.S, d = P.density, pts = s.pts, len = s.len, box = s.box, rb = s.rnd, order = s.order;
  const fd = s.flow.data, R = s.flow.R, mask = R - 1;
  const vector = P.pattern === 'swirls' || P.pattern === 'tufts';
  const gather = P.pattern === 'tufts';
  const dirA = P.direction, turb = P.turbulence;
  const bx = Math.cos(dirA) * (1 - turb), by = Math.sin(dirA) * (1 - turb);
  const angK = turb * TAU;
  const spreadA = P.spread * Math.PI;
  const sub = s.sub, M = S * sub;                       // M short steps per stroke, a point kept every `sub`
  const steer = P.follow >= 1 ? 1 : 1 - Math.pow(1 - P.follow, 3 / M);
  const curlStep = P.curl * TAU / M;
  const droopStep = P.droop * DROOP_GAIN / M;
  const wigStep = P.wiggle * WIGGLE_GAIN * Math.sqrt(12 / M);
  const seedMix = Math.imul(P.seed + 7, 0x85EBCA6B);
  const invTau = 1 / TAU;
  let st = 0;
  const rnd = () => {
    st = (st + 0x6D2B79F5) | 0;
    let t = Math.imul(st ^ (st >>> 15), 1 | st);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // Direction of the flow at (x, y), as an angle.
  const flowAngle = (x, y) => {
    const fx = x * R, fy = y * R;
    const xf = Math.floor(fx), yf = Math.floor(fy);
    const tx = fx - xf, ty = fy - yf;
    const x0 = xf & mask, x1 = (xf + 1) & mask, y0 = (yf & mask) * R, y1 = ((yf + 1) & mask) * R;
    const a = (y0 + x0) * 2, b = (y0 + x1) * 2, c = (y1 + x0) * 2, e = (y1 + x1) * 2;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    const u = fd[a] * w00 + fd[b] * w10 + fd[c] * w01 + fd[e] * w11;
    if (!vector) return dirA + angK * u;
    const v = fd[a + 1] * w00 + fd[b + 1] * w10 + fd[c + 1] * w01 + fd[e + 1] * w11;
    return Math.atan2(by + turb * v, bx + turb * u);
  };

  for (let k = k0; k < k1; k++) {
    const cell = order[k];
    st = hash32(cell ^ seedMix) | 0;
    let x = ((cell % d) + rnd()) / d, y = (((cell / d) | 0) + rnd()) / d;
    const L = P.length * (1 - 0.95 * P.lengthVar * rnd());
    const ds = L / M;
    let th = flowAngle(x, y) + spreadA * (2 * rnd() - 1);
    const turn = curlStep * (rnd() < 0.5 ? -1 : 1) * (0.35 + 0.65 * rnd());
    const o4 = k * 4;
    rb[o4] = (rnd() * 256) | 0;
    rb[o4 + 1] = (rnd() * 256) | 0;
    rb[o4 + 2] = (rnd() * 256) | 0;
    rb[o4 + 3] = (rnd() * 256) | 0;
    let o = (((k / s.perRow) | 0) * s.texW + (k % s.perRow) * (S + 1)) * 2;
    let minx = x, maxx = x, miny = y, maxy = y;
    pts[o] = x;
    pts[o + 1] = y;
    for (let i = 1; i <= M; i++) {
      if (steer > 0) {
        let dth = flowAngle(x, y) - th;
        dth -= TAU * Math.round(dth * invTau);
        if (gather) {
          // Where tufts meet, the flow points straight back at the stroke. Let it carry on over the crest
          // instead of doubling back (which would zigzag along the crest).
          const b = dth < 0 ? -dth : dth;
          if (b > 2) dth *= (Math.PI - b) / (Math.PI - 2);
        }
        th += steer * dth;
      }
      th += turn;
      if (droopStep !== 0) th -= droopStep * Math.cos(th) * (i / M);
      if (wigStep > 0) th += wigStep * (rnd() - 0.5);
      x += Math.cos(th) * ds;
      y += Math.sin(th) * ds;
      if (i % sub !== 0) continue;
      o += 2;
      pts[o] = x;
      pts[o + 1] = y;
      if (x < minx) minx = x; else if (x > maxx) maxx = x;
      if (y < miny) miny = y; else if (y > maxy) maxy = y;
    }
    len[k] = L;
    box[o4] = minx;
    box[o4 + 1] = miny;
    box[o4 + 2] = maxx;
    box[o4 + 3] = maxy;
  }
}

/** Run the whole simulation, giving the browser a turn now and then. Resolves to null when superseded. */
async function simulate(P, ctx) {
  const s = prepareSim(P);
  const CHUNK = 4096;
  let t0 = performance.now();
  for (let k = 0; k < s.N; k += CHUNK) {
    runSim(s, k, Math.min(s.N, k + CHUNK));
    if (k + CHUNK < s.N && performance.now() - t0 > 40) {
      ctx.progress((k + CHUNK) / s.N, 'Growing strokes');
      await yieldToBrowser();
      if (ctx.cancelled()) return null;
      t0 = performance.now();
    }
  }
  return s;
}

/**
 * One instance per wrap copy of every stroke, copies of a stroke next to each other, strokes in draw order.
 * Returns the instance records, a bounding box per instance (for culling small windows) and how many
 * strokes made it in before a budget ran out.
 */
function emit(sim, width) {
  const { N, S, len, box, rnd } = sim;
  const margin = MITER_MAX * (width * 0.5 + AA_FRINGE);
  const maxInst = Math.floor(VERTEX_BUDGET / (2 * (S + 1)));
  const lists = new Array(N);
  let count = 0, used = 0, area = 0;
  for (let k = 0; k < N; k++) {
    const o = k * 4;
    const offs = wrapOffsets(
      (box[o] + box[o + 2]) * 0.5, (box[o + 1] + box[o + 3]) * 0.5,
      (box[o + 2] - box[o]) * 0.5 + margin, (box[o + 3] - box[o + 1]) * 0.5 + margin);
    area += len[k] * (width * 0.7 + 0.001);
    if (count + offs.length > maxInst || area > AREA_BUDGET) break;
    lists[k] = offs;
    count += offs.length;
    used = k + 1;
  }
  const buf = new ArrayBuffer(Math.max(1, count) * INST_BYTES);
  const f = new Float32Array(buf), b = new Uint8Array(buf), boxes = new Float32Array(Math.max(1, count) * 4);
  let n = 0;
  for (let k = 0; k < used; k++) {
    const offs = lists[k], o = k * 4;
    for (let j = 0; j < offs.length; j++, n++) {
      const dx = offs[j][0], dy = offs[j][1], q = n * 5, r = n * INST_BYTES + 16, bq = n * 4;
      f[q] = dx;
      f[q + 1] = dy;
      f[q + 2] = k;
      f[q + 3] = len[k];
      b[r] = rnd[o];
      b[r + 1] = rnd[o + 1];
      b[r + 2] = rnd[o + 2];
      b[r + 3] = rnd[o + 3];
      boxes[bq] = box[o] - margin + dx;
      boxes[bq + 1] = box[o + 1] - margin + dy;
      boxes[bq + 2] = box[o + 2] + margin + dx;
      boxes[bq + 3] = box[o + 3] + margin + dy;
    }
  }
  return { buf, words: new Uint32Array(buf), boxes, count, used };
}

// ---------------------------------------------------------------------------------------------- shaders
/** Outline of a stroke: fraction of its full width at t (0 root .. 1 tip). cap = half-width / length. */
const PROFILE_GLSL = /* glsl */`
uniform int uTaper;
float pt_profile(float t, float cap) {
  if (uTaper == 0) {                                    // blade: widest low down, long taper to a point
    return mix(0.7, 1.0, smoothstep(0.0, 0.2, t)) * (1.0 - pow(t, 1.7));
  } else if (uTaper == 1) {                             // strand: even, with a fine tip
    return pow(clamp((1.0 - t) / 0.3, 0.0, 1.0), 0.6);
  } else if (uTaper == 2) {                             // spindle: pointed at both ends
    return pow(clamp(4.0 * t * (1.0 - t), 0.0, 1.0), 0.75);
  } else if (uTaper == 3) {                             // brush: blunt rounded ends, thinning a little on the way
    float a = clamp(0.6 * cap, 1e-4, 0.45);
    float q0 = 1.0 - min(t / a, 1.0), q1 = 1.0 - min((1.0 - t) / a, 1.0);
    return sqrt(max(0.0, (1.0 - q0 * q0) * (1.0 - q1 * q1))) * mix(1.0, 0.85, smoothstep(0.4, 1.0, t));
  }
  return 1.0;                                           // even: square ends
}`;

const VS = /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location = 0) in vec2 aVert;      // x: point along the path (0..steps), y: side of the ribbon (-1 / +1)
layout(location = 1) in vec2 aOffset;    // which copy of the tile this instance is drawn in
layout(location = 2) in vec2 aIdLen;     // stroke number (= draw order), stroke length
layout(location = 3) in vec4 aRand;      // four random numbers per stroke
uniform sampler2D uPaths;                // the simulated paths: one stroke per run of (steps + 1) texels
uniform vec4 uView;                      // window being rendered: x, y, width, height in tile units
uniform float uFringe;                   // extra half-width for anti-aliasing, tile units
uniform float uSnap;                     // vertex grid, tile units
uniform int uSteps;
uniform int uPerRow;
uniform float uTop;                      // number of strokes drawn, minus one
uniform float uHalf;                     // half of the full stroke width, tile units
uniform float uWidthVar;
out float vT;
out float vOff;
flat out float vHalf;
flat out float vLen;
flat out float vLayer;
flat out float vId;
flat out vec4 vRand;
${PROFILE_GLSL}
void main() {
  int i = int(aVert.x + 0.5);
  int id = int(aIdLen.x + 0.5);
  ivec2 base = ivec2((id % uPerRow) * (uSteps + 1), id / uPerRow);
  vec2 p = texelFetch(uPaths, base + ivec2(i, 0), 0).xy;
  vec2 pa = texelFetch(uPaths, base + ivec2(max(i - 1, 0), 0), 0).xy;
  vec2 pb = texelFetch(uPaths, base + ivec2(min(i + 1, uSteps), 0), 0).xy;
  vec2 d0 = p - pa, d1 = pb - p;
  float l0 = length(d0), l1 = length(d1);
  if (l0 < 1e-8) { d0 = d1; l0 = l1; }
  if (l1 < 1e-8) { d1 = d0; l1 = l0; }
  d0 = l0 > 1e-8 ? d0 / l0 : vec2(1.0, 0.0);
  d1 = l1 > 1e-8 ? d1 / l1 : d0;
  vec2 tg = d0 + d1;
  float tl = length(tg);
  tg = tl > 1e-3 ? tg / tl : d0;
  vec2 nrm = vec2(-tg.y, tg.x);                                       // mitre direction at this point
  float miter = min(1.0 / max(dot(nrm, vec2(-d0.y, d0.x)), 1e-3), ${MITER_MAX.toFixed(2)});

  float t = float(i) / float(uSteps);
  float dt = 1.0 / float(uSteps);
  float hw = uHalf * (1.0 - uWidthVar * aRand.z);
  float cap = hw / max(aIdLen.y, 1e-6);
  // The ribbon must contain the outline between this point and its neighbours: take the widest nearby.
  float env = pt_profile(t, cap);
  env = max(env, pt_profile(clamp(t - dt, 0.0, 1.0), cap));
  env = max(env, pt_profile(clamp(t + dt, 0.0, 1.0), cap));
  env = max(env, pt_profile(clamp(t - 0.5 * dt, 0.0, 1.0), cap));
  env = max(env, pt_profile(clamp(t + 0.5 * dt, 0.0, 1.0), cap));
  float ext = hw * min(1.0, env * 1.04) + uFringe;

  // Snap to a fine grid that is the same in every window (1/64 of a render pixel), then move to the wrap
  // copy. Every window and every copy then rasterises exactly the same shape, down to the last pixel.
  vec2 pos = p + nrm * (aVert.y * ext * miter);
  pos = floor(pos / uSnap + 0.5) * uSnap + aOffset;
  vT = t;
  vOff = aVert.y * ext;
  vHalf = hw;
  vLen = aIdLen.y;
  vLayer = aIdLen.x / max(uTop, 1.0);
  vId = aIdLen.x;
  vRand = aRand;
  gl_Position = vec4((pos - uView.xy) / uView.zw * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = /* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in float vT;              // 0 at the root, 1 at the tip
in float vOff;            // signed distance from the centre line, tile units
flat in float vHalf;      // half of this stroke's full width, tile units
flat in float vLen;       // its length, tile units
flat in float vLayer;     // 0 = drawn first (underneath), 1 = drawn last (on top)
flat in float vId;
flat in vec4 vRand;       // tint, brightness, width, spare
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oHeight;
uniform sampler2D uColors;
uniform sampler2D uTints;
uniform float uPixel;     // one render pixel in tile units
uniform float uTintAmt, uBright, uShade, uStreaks, uDepth, uOpacity, uSoft;
uniform int uCross;       // 0 flat, 1 round, 2 folded blade
uniform int uHeightMode;  // 0 tips rise, 1 even, 2 engraved
uniform int uBlend;       // 0 premultiplied (over / add), 2 multiply
${PROFILE_GLSL}
uint pt_hash(uint x) { x ^= x >> 16; x *= 0x7feb352dU; x ^= x >> 15; x *= 0x846ca68bU; x ^= x >> 16; return x; }
// Smooth random lanes across a stroke (bristles, veins): 0..1.
float pt_lanes(float x, uint seed) {
  float i = floor(x), f = x - i;
  f = f * f * (3.0 - 2.0 * f);
  uint c = uint(int(i) + 4096);
  float a = float(pt_hash(c ^ seed) >> 8) * (1.0 / 16777216.0);
  float b = float(pt_hash((c + 1u) ^ seed) >> 8) * (1.0 / 16777216.0);
  return mix(a, b, f);
}
vec3 pt_ramp(sampler2D s, float x) { return texture(s, vec2(clamp(x, 0.0, 1.0) * (255.0 / 256.0) + 0.5 / 256.0, 0.5)).rgb; }

void main() {
  float t = clamp(vT, 0.0, 1.0);
  float hw = vHalf * pt_profile(t, vHalf / max(vLen, 1e-6));
  // Coverage: how much of this pixel (a box one pixel wide) lies inside the stroke.
  float x = vOff / uPixel, h = hw / uPixel;
  float a = clamp(min(x + 0.5, h) - max(x - 0.5, -h), 0.0, 1.0);
  a *= clamp(t * vLen / uPixel, 0.0, 1.0) * clamp((1.0 - t) * vLen / uPixel, 0.0, 1.0);
  if (a < 0.003) discard;

  // Position across the stroke, -1..1. Strokes thinner than a pixel use the pixel as their width, so their
  // shading averages out to the same value a larger render would show.
  float u = clamp(vOff / max(hw, 0.5 * uPixel), -1.0, 1.0);
  float au = abs(u);
  uint seed = pt_hash(uint(vId + 0.5) + 977u);

  float lane = 0.5;                                    // streaks along the stroke: veins, fibres, bristle marks
  if (uStreaks > 0.0) {
    float q = u * 0.5 + 0.5;
    lane = 0.6 * pt_lanes(q * 5.0, seed) + 0.4 * pt_lanes(q * 13.0, seed ^ 0x51ed27u);
    if (uTaper == 3) {                                 // a brush: bristles touch down unevenly and run dry one by one
      float bristle = 0.5 * pt_lanes(q * 6.0, seed ^ 0x9e3779u) + 0.5 * pt_lanes(q * 23.0, seed ^ 0x7f4a7cu);
      float dry = 1.2 * smoothstep(1.0 - 0.75 * uStreaks, 1.0, t);
      a *= 1.0 - smoothstep(bristle - 0.1, bristle + 0.1, dry);
      float t0 = uStreaks * vHalf / max(vLen, 1e-6) * pt_lanes(q * 15.0, seed ^ 0x2c1b3cu);
      a *= smoothstep(t0, t0 + 2.0 * uPixel / max(vLen, 1e-6), t);
    }
  }
  if (uSoft > 0.001) {
    a *= 1.0 - smoothstep(1.0 - uSoft, 1.0, au);
    float e = 0.3 * uSoft;
    a *= smoothstep(0.0, e, t) * smoothstep(0.0, e, 1.0 - t);
  }
  a *= uOpacity;
  if (a < 0.003) discard;

  vec3 c = pt_ramp(uColors, t);
  c = mix(c, pt_ramp(uTints, vRand.x + 0.15 * uStreaks * (lane - 0.5)), uTintAmt);
  c *= 1.0 + 1.3 * uBright * (vRand.y - 0.5);

  // Cross-section: shading across the stroke, and how thick it is. Thickness goes with width (1.0 of height
  // is 0.02 of a tile, see BUMP_SCALE), so the slopes across a stroke look the same whatever its size.
  float thick;
  if (uCross == 1) {                                   // round: a stem or a hair, as thick as it is wide
    float dome = sqrt(max(0.0, 1.0 - u * u));
    thick = min(0.4, 50.0 * hw) * dome;
    c *= 1.0 - uShade * (0.75 * (1.0 - dome) - 0.18 * smoothstep(0.5, 0.0, au));
  } else if (uCross == 2) {                            // folded blade: a ridge down the middle
    thick = min(0.3, 30.0 * hw) * (1.0 - 0.7 * pow(au, 1.3));
    c *= 1.0 - uShade * (0.45 * exp(-u * u * 28.0) + 0.22 * smoothstep(0.55, 1.0, au));
  } else {                                             // flat: a thin layer of paint; shading darkens the rim
    thick = min(0.1, 10.0 * hw) * (1.0 - 0.3 * smoothstep(0.7, 1.0, au)) * (1.0 + 0.8 * uStreaks * (lane - 0.5));
    c *= 1.0 - uShade * 0.55 * smoothstep(0.5, 1.0, au);
  }
  thick *= 1.0 + 0.6 * uStreaks * (lane - 0.5);
  c *= 1.0 + 0.9 * uStreaks * (lane - 0.5);
  // Strokes underneath sit in shadow, and so do the roots of strokes that rise off the ground.
  c *= mix(1.0 - 0.8 * uDepth, 1.0, pow(vLayer, 1.4));
  if (uHeightMode == 0) c *= mix(1.0 - 0.7 * uDepth, 1.0, smoothstep(0.0, 0.75, t));

  // Strokes pile up: later ones rest on a higher level.
  float hgt;
  if (uHeightMode == 2) {
    hgt = ${GROUND_HEIGHT.toFixed(2)} - min(0.75, thick * (0.6 + 0.8 * vRand.y));
  } else {
    float lift = uHeightMode == 0 ? mix(0.3, 1.0, t) : 0.8;
    hgt = (0.1 + (uCross == 0 ? 0.17 : 0.42) * vLayer) * lift + thick;
  }
  // The height blends in a little more softly than the colour so edges make slopes, not one-pixel cliffs.
  float ah = a * (1.0 - smoothstep(uCross == 0 ? 0.8 : 0.5, 1.0, au));

  oColor = uBlend == 2 ? vec4(mix(vec3(1.0), c, a), 1.0) : vec4(c * a, a);
  oHeight = vec4(vec3(hgt) * ah, ah);
}`;

const GROUND_FS = resolveIncludes(/* glsl */`#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oHeight;
uniform vec3 uBg;
uniform float uGround;    // how much texture the ground has, 0..1
uniform float uSeed;
uniform float uBase;      // height of the untouched ground
#include <fbm>
void main() {
  float v = 0.0;
  if (uGround > 0.0) {
    float n = fbm(vUv * 5.0, vec2(5.0), uSeed + 31.0, 5, 2.0, 0.55);
    float g = fbm(vUv * 56.0, vec2(56.0), uSeed + 57.0, 3, 2.0, 0.6);
    v = clamp(0.8 * n + 0.55 * g, -1.0, 1.0);
  }
  oColor = vec4(uBg * (1.0 + 0.85 * uGround * v), 1.0);
  float h = uBase > 0.5 ? uBase + 0.1 * uGround * v : 0.1 * uGround * (0.5 + 0.5 * v);
  oHeight = vec4(vec3(h), 1.0);
}`);

// ---------------------------------------------------------------------------------------------- instance
const TAPERS = ['blade', 'strand', 'spindle', 'brush', 'even'];
const CROSS = ['flat', 'round', 'blade'];
const HEIGHTS = ['raised', 'even', 'engraved'];

class ParticlesInstance {
  constructor(engine) {
    const gl = engine.gl;
    this.gl = gl;
    // The ribbon every stroke is drawn with: two vertices per path point.
    const strip = new Float32Array((MAX_STEPS + 1) * 4);
    for (let i = 0; i <= MAX_STEPS; i++) strip.set([i, -1, i, 1], i * 4);
    this.strip = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.strip);
    gl.bufferData(gl.ARRAY_BUFFER, strip, gl.STATIC_DRAW);
    this.instAll = gl.createBuffer();       // every instance, in draw order
    this.instCull = gl.createBuffer();      // the instances that touch the window being rendered
    this.vaoAll = this._vao(this.instAll);
    this.vaoCull = this._vao(this.instCull);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.paths = null;
    this.sim = null;
    this.inst = null;
    this.simKey = '';
    this.emitKey = '';
    this.scratch = null;
    this.ready = false;
  }

  _vao(instances) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.strip);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, instances);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, INST_BYTES, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, INST_BYTES, 8);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, INST_BYTES, 16);
    gl.vertexAttribDivisor(3, 1);
    gl.bindVertexArray(null);
    return vao;
  }

  async update(params, ctx) {
    const gl = this.gl;
    const p = { ...DEFAULTS, ...params };
    const P = resolve(p);
    // Start compiling straight away (off the main thread where the browser allows it) while the strokes are simulated.
    const programs = Promise.all([ctx.programAsync(VS, FS, 'particles'), ctx.programAsync(VS_TILE, GROUND_FS, 'particles-ground')]);
    programs.catch(() => {});                          // reported by the await below; this only silences early returns

    // 1. Simulation: only when something that moves the strokes changed.
    const simKey = SIM_KEYS.map(k => P[k]).join('|');
    if (simKey !== this.simKey) {
      const sim = await simulate(P, ctx);
      if (!sim) return;                                // newer parameters are waiting
      this.sim = sim;
      this.simKey = simKey;
      this.emitKey = '';
      if (this.paths) gl.deleteTexture(this.paths);
      this.paths = makeTexture(gl, {
        width: sim.texW, height: sim.texH, data: sim.pts,
        internalFormat: gl.RG32F, format: gl.RG, type: gl.FLOAT,
        min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.CLAMP_TO_EDGE,
      });
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    // 2. Wrap copies: they depend on the paths and on how wide the strokes are.
    const emitKey = simKey + '|' + P.width;
    if (emitKey !== this.emitKey) {
      this.inst = emit(this.sim, P.width);
      this.emitKey = emitKey;
      this.scratch = null;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instAll);
      gl.bufferData(gl.ARRAY_BUFFER, this.inst.buf, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }

    // 3. Everything else is uniforms.
    [this.program, this.groundProgram] = await programs;
    const heightMode = Math.max(0, HEIGHTS.indexOf(p.heightMode));
    this.blend = p.blend;
    this.uniforms = {
      uPaths: this.paths,
      uSteps: this.sim.S,
      uPerRow: this.sim.perRow,
      uTop: this.inst.used - 1,
      uHalf: P.width * 0.5,
      uWidthVar: clamp(p.widthVar, 0, 1),
      uTaper: Math.max(0, TAPERS.indexOf(p.taper)),
      uCross: Math.max(0, CROSS.indexOf(p.cross)),
      uHeightMode: heightMode,
      uColors: ctx.ramp(p.colors),
      uTints: ctx.ramp(p.tints),
      uTintAmt: clamp(p.tintAmount, 0, 1),
      uBright: clamp(p.brightVar, 0, 1),
      uShade: clamp(p.shade, 0, 1),
      uStreaks: clamp(p.streaks, 0, 1),
      uDepth: clamp(p.depth, 0, 1),
      uOpacity: clamp(p.opacity, 0, 1),
      uSoft: clamp(p.soft, 0, 1),
    };
    this.groundUniforms = {
      uBg: hexToRgb(p.background),
      uGround: clamp(p.groundTex, 0, 1),
      uSeed: P.seed % 1000,
      uBase: heightMode === 2 ? GROUND_HEIGHT : 0,
    };
    this.ready = true;
  }

  /** Copy the instances whose bounding box touches the window into the culled buffer. */
  _cull(view) {
    const gl = this.gl, e = this.inst;
    if (!this.scratch) this.scratch = new Uint32Array(e.count * 5);
    const src = e.words, dst = this.scratch, bx = e.boxes;
    const x0 = view[0], y0 = view[1], x1 = x0 + view[2], y1 = y0 + view[3];
    let n = 0;
    for (let i = 0, o = 0; i < e.count; i++, o += 4) {
      if (bx[o] > x1 || bx[o + 2] < x0 || bx[o + 1] > y1 || bx[o + 3] < y0) continue;
      const s = i * 5, d = n * 5;
      dst[d] = src[s];
      dst[d + 1] = src[s + 1];
      dst[d + 2] = src[s + 2];
      dst[d + 3] = src[s + 3];
      dst[d + 4] = src[s + 4];
      n++;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instCull);
    gl.bufferData(gl.ARRAY_BUFFER, dst, gl.DYNAMIC_DRAW, 0, Math.max(5, n * 5));
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return n;
  }

  render(rc) {
    const gl = rc.gl;
    if (!this.ready) return;
    this.groundProgram.use().set({ uView: rc.view, ...this.groundUniforms });
    drawFullscreen(gl);
    if (!this.inst.count) return;

    // Small windows (big exports are rendered as many of them) only need the strokes that touch them.
    let count = this.inst.count, vao = this.vaoAll;
    if (rc.view[2] < 0.7 && rc.view[3] < 0.7) {
      count = this._cull(rc.view);
      vao = this.vaoCull;
      if (!count) return;
    }
    const verts = 2 * (this.sim.S + 1);
    this.program.use().set({
      uView: rc.view, uPixel: rc.pixel, uFringe: Math.min(rc.pixel, AA_FRINGE), uSnap: rc.pixel / 64, uBlend: 0, ...this.uniforms,
    });
    gl.bindVertexArray(vao);
    gl.enable(gl.BLEND);
    if (this.blend === 'add' || this.blend === 'multiply') {
      // Colour with its own blend mode, then height on its own as plain "over".
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE]);
      if (this.blend === 'add') {
        gl.blendFunc(gl.ONE, gl.ONE);
      } else {
        gl.blendFunc(gl.DST_COLOR, gl.ZERO);
        this.program.set({ uBlend: 2 });
      }
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, verts, count);
      gl.drawBuffers([gl.NONE, gl.COLOR_ATTACHMENT1]);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      this.program.set({ uBlend: 0 });
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, verts, count);
      gl.bindVertexArray(null);
      rc.bindTarget();                                  // back to both buffers
    } else {
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);     // premultiplied "over"
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, verts, count);
      gl.bindVertexArray(null);
    }
  }

  dispose() {
    const gl = this.gl;
    gl.deleteBuffer(this.strip);
    gl.deleteBuffer(this.instAll);
    gl.deleteBuffer(this.instCull);
    gl.deleteVertexArray(this.vaoAll);
    gl.deleteVertexArray(this.vaoCull);
    if (this.paths) gl.deleteTexture(this.paths);
    this.paths = this.sim = this.inst = this.scratch = null;
    this.ready = false;
  }
}

// ---------------------------------------------------------------------------------------------- definition
const params = [
  { id: 'density', label: 'Density', type: 'range', min: 6, max: 320, step: 1, default: 170, hint: 'Strokes along each side of the tile. The total is this number squared: 100 gives 10,000 strokes' },
  { id: 'length', label: 'Length', type: 'range', min: 0, max: 100, step: 1, default: 37, hint: 'From a speck (0) to twice the width of the tile (100)' },
  { id: 'width', label: 'Width', type: 'range', min: 0, max: 100, step: 1, default: 50, hint: 'From a hairline (0) to a broad brush (100)' },
  { id: 'seed', label: 'Seed', type: 'seed', default: 1 },

  { type: 'group', label: 'Movement' },
  { id: 'direction', label: 'Direction', type: 'range', min: 0, max: 360, step: 1, default: 90, hint: 'Which way the flow runs, in degrees: 0 is right, 90 is up' },
  { id: 'spread', label: 'Spread', type: 'range', min: 0, max: 1, step: 0.01, default: 1, hint: 'How much the starting directions differ: 0 all set off along the flow, 1 in any direction' },
  { id: 'follow', label: 'Follow flow', type: 'range', min: 0, max: 1, step: 0.01, default: 0.2, hint: 'How strongly strokes are pulled round to the flow, like wind: 0 keeps them straight, 1 locks them to it' },
  { id: 'pattern', label: 'Flow pattern', type: 'select', default: 'streams', options: [
    { value: 'streams', label: 'Streams' }, { value: 'swirls', label: 'Swirls' }, { value: 'tufts', label: 'Tufts' }] },
  { id: 'flowScale', label: 'Flow scale', type: 'range', min: 1, max: 24, step: 1, default: 5, hint: 'How many bends the flow makes across the tile' },
  { id: 'turbulence', label: 'Turbulence', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, hint: 'How far the flow strays from its direction: 0 is perfectly parallel' },
  { id: 'curl', label: 'Curl', type: 'range', min: 0, max: 2, step: 0.01, default: 0.1, hint: 'Each stroke bends its own way; 1 is up to a full turn' },
  { id: 'droop', label: 'Droop', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Tips bend downwards under their own weight; negative values lift them' },
  { id: 'wiggle', label: 'Wiggle', type: 'range', min: 0, max: 1, step: 0.01, default: 0.04, hint: 'Random jitter along the way' },
  { id: 'steps', label: 'Steps', type: 'range', min: 1, max: MAX_STEPS, step: 1, default: 8, hint: 'Segments per stroke: more gives smoother curves' },

  { type: 'group', label: 'Shape' },
  { id: 'taper', label: 'Taper', type: 'select', default: 'blade', options: [
    { value: 'blade', label: 'Blade (narrows to a point)' }, { value: 'strand', label: 'Strand (even, fine tip)' },
    { value: 'spindle', label: 'Spindle (pointed at both ends)' }, { value: 'brush', label: 'Brush stroke (round start, dry end)' },
    { value: 'even', label: 'Even (square ends)' }] },
  { id: 'cross', label: 'Cross-section', type: 'select', default: 'blade', options: [
    { value: 'flat', label: 'Flat' }, { value: 'round', label: 'Round' }, { value: 'blade', label: 'Folded blade' }] },
  { id: 'lengthVar', label: 'Length variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
  { id: 'widthVar', label: 'Width variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
  { id: 'heightMode', label: 'Height', type: 'select', default: 'raised', options: [
    { value: 'raised', label: 'Tips rise' }, { value: 'even', label: 'Lying flat' }, { value: 'engraved', label: 'Engraved' }],
    hint: 'What the height and normal maps make of a stroke' },

  { type: 'group', label: 'Colour' },
  { id: 'colors', label: 'Colours, root to tip', type: 'gradient', default: [[0, '#1c3d10'], [0.45, '#3f7d1f'], [1, '#93c24a']] },
  { id: 'tints', label: 'Tint colours', type: 'gradient', default: [[0, '#2f6b1c'], [0.4, '#5c9a2b'], [0.75, '#a9bf45'], [1, '#c9b860']], hint: 'Every stroke picks one colour from this gradient' },
  { id: 'tintAmount', label: 'Tint amount', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35, hint: 'How much of its tint colour each stroke takes on' },
  { id: 'brightVar', label: 'Brightness variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35 },
  { id: 'shade', label: 'Shading across', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, hint: 'Shades each stroke across its width to suit its cross-section: a midrib, round sides or a darker rim' },
  { id: 'streaks', label: 'Streaks', type: 'range', min: 0, max: 1, step: 0.01, default: 0.2, hint: 'Lines along each stroke: veins, fibres or bristle marks' },
  { id: 'depth', label: 'Depth shading', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, hint: 'Darkens roots and the strokes underneath' },

  { type: 'group', label: 'Finish' },
  { id: 'opacity', label: 'Opacity', type: 'range', min: 0.02, max: 1, step: 0.01, default: 1 },
  { id: 'soft', label: 'Soft edges', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
  { id: 'blend', label: 'Blending', type: 'select', default: 'normal', options: [
    { value: 'normal', label: 'Normal' }, { value: 'add', label: 'Glow (add)' }, { value: 'multiply', label: 'Ink (multiply)' }] },
  { id: 'background', label: 'Ground colour', type: 'color', default: '#1d170d' },
  { id: 'groundTex', label: 'Ground texture', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, hint: 'Mottles the ground under the strokes' },
];

const DEFAULTS = {};
for (const q of params) if (q.id) DEFAULTS[q.id] = q.default;

export default {
  id: 'particles',
  name: 'Particles',
  kind: 'procedural',
  description: 'Thousands of strokes that grow along a flow: grass, fur, hair, brush marks and line art.',
  post: { relief: 0.45 },
  params,
  presets: [
    { name: 'Lawn grass', category: 'Nature', params: {} },
    {
      name: 'Meadow grass', category: 'Nature', post: { relief: 0.4 },
      params: {
        density: 120, length: 62, width: 46, steps: 14, direction: 80, spread: 0.3, follow: 0.45, flowScale: 3, turbulence: 0.25,
        curl: 0.08, droop: 0.3, wiggle: 0.03, lengthVar: 0.6,
        colors: [[0, '#2a3b12'], [0.5, '#5c8a28'], [1, '#b7c95e']],
        tints: [[0, '#3f7320'], [0.4, '#7da236'], [0.75, '#c2c15a'], [1, '#d9c97a']], tintAmount: 0.4, brightVar: 0.4,
        shade: 0.5, streaks: 0.25, depth: 0.75, background: '#1a180c',
      },
    },
    {
      name: 'Dry grass', category: 'Nature', post: { relief: 0.4 },
      params: {
        density: 130, length: 55, width: 44, steps: 10, direction: 60, spread: 0.7, follow: 0.3, flowScale: 4, turbulence: 0.5,
        curl: 0.15, droop: 0.1, wiggle: 0.08, lengthVar: 0.6,
        colors: [[0, '#4a3a1c'], [0.5, '#a8873e'], [1, '#e3cf8a']],
        tints: [[0, '#8a6a2c'], [0.4, '#c9a653'], [0.75, '#e9d79a'], [1, '#b9b06a']], tintAmount: 0.45, brightVar: 0.4,
        shade: 0.5, streaks: 0.3, depth: 0.75, background: '#2a2010',
      },
    },
    {
      name: 'Straw', category: 'Ground', post: { relief: 0.5 },
      params: {
        density: 44, length: 86, width: 60, steps: 6, direction: 20, spread: 0.85, follow: 0, turbulence: 0, curl: 0.03, wiggle: 0.01,
        taper: 'even', cross: 'round', lengthVar: 0.5, widthVar: 0.5, heightMode: 'even',
        colors: [[0, '#c9a44e'], [0.5, '#e6c876'], [1, '#d8b860']],
        tints: [[0, '#a8822f'], [0.4, '#e8d28a'], [0.75, '#f1e2a8'], [1, '#b89a48']], tintAmount: 0.5, brightVar: 0.4,
        shade: 0.8, streaks: 0.5, depth: 0.8, background: '#2a1f10',
      },
    },
    {
      name: 'Fur', category: 'Nature', post: { relief: 0.3 },
      params: {
        density: 260, length: 34, width: 24, steps: 6, direction: 300, spread: 0.12, follow: 0.6, flowScale: 3, turbulence: 0.12,
        curl: 0.06, wiggle: 0.1, taper: 'strand', cross: 'round', lengthVar: 0.5, widthVar: 0.3,
        colors: [[0, '#2b1a0e'], [0.5, '#7a5230'], [1, '#d1a873']],
        tints: [[0, '#5a3a1e'], [0.4, '#8a623a'], [0.75, '#b58a58'], [1, '#e0c296']], tintAmount: 0.4, brightVar: 0.5,
        shade: 0.4, streaks: 0, depth: 0.75, soft: 0.5, opacity: 0.9, background: '#1a0f08', groundTex: 0.2,
      },
    },
    {
      name: 'Long hair', category: 'Nature', post: { relief: 0.3 },
      params: {
        density: 120, length: 88, width: 22, steps: 36, direction: 270, spread: 0.05, follow: 1, flowScale: 2, turbulence: 0.1,
        curl: 0, wiggle: 0.06, taper: 'strand', cross: 'round', lengthVar: 0.5, widthVar: 0.3, heightMode: 'even',
        colors: [[0, '#1a0f08'], [0.4, '#6b4423'], [0.8, '#c89b5e'], [1, '#e9cf9b']],
        tints: [[0, '#3a2412'], [0.5, '#8a5a2e'], [1, '#d9b077']], tintAmount: 0.5, brightVar: 0.6,
        shade: 0.4, streaks: 0, depth: 0.5, soft: 0.3, background: '#120a05', groundTex: 0,
      },
    },
    {
      name: 'Brush strokes', category: 'Abstract', post: { relief: 0.5 },
      params: {
        density: 18, length: 78, width: 88, steps: 16, direction: 30, spread: 0.5, follow: 0.3, flowScale: 2, turbulence: 0.4,
        curl: 0.1, wiggle: 0, taper: 'brush', cross: 'flat', lengthVar: 0.5, widthVar: 0.4, heightMode: 'even',
        colors: [[0, '#f2efe6'], [1, '#e6e2d6']],
        tints: [[0, '#264653'], [0.2, '#2a9d8f'], [0.4, '#8ab17d'], [0.6, '#e9c46a'], [0.8, '#f4a261'], [1, '#e76f51']], tintAmount: 0.92,
        brightVar: 0.25, shade: 0.3, streaks: 0.7, depth: 0.15, opacity: 0.96, background: '#e9e2d0', groundTex: 0.15,
      },
    },
    {
      name: 'Scratched metal', category: 'Metal', post: { relief: 0.35 },
      params: {
        density: 120, length: 70, width: 12, steps: 2, direction: 0, spread: 0.03, follow: 0, turbulence: 0, curl: 0, wiggle: 0,
        taper: 'spindle', cross: 'round', lengthVar: 0.9, widthVar: 0.6, heightMode: 'engraved',
        colors: [[0, '#c9ced4'], [1, '#e9edf1']],
        tints: [[0, '#5c6168'], [0.4, '#9aa0a8'], [0.8, '#dfe4ea'], [1, '#ffffff']], tintAmount: 0.7, brightVar: 0.4,
        shade: 0, streaks: 0, depth: 0, opacity: 0.5, background: '#8a9098', groundTex: 0.25,
      },
    },
    {
      name: 'Pine needles', category: 'Ground', post: { relief: 0.5 },
      params: {
        density: 70, length: 60, width: 40, steps: 5, spread: 1, follow: 0, turbulence: 0.5, curl: 0.04, wiggle: 0,
        taper: 'strand', cross: 'round', lengthVar: 0.35, widthVar: 0.3, heightMode: 'even',
        colors: [[0, '#6b3a16'], [0.5, '#a8642a'], [1, '#c98a45']],
        tints: [[0, '#5a2f12'], [0.3, '#8f4f1f'], [0.55, '#b8742f'], [0.75, '#d19a55'], [0.9, '#7a6a3a'], [1, '#9a8f7a']], tintAmount: 0.6,
        brightVar: 0.4, shade: 0.7, streaks: 0.2, depth: 0.8, background: '#1c120a', groundTex: 0.6,
      },
    },
    {
      name: 'Wool felt', category: 'Fabric', post: { relief: 0.3 },
      params: {
        density: 170, length: 58, width: 20, steps: 18, spread: 1, follow: 0, turbulence: 0, curl: 0.9, wiggle: 0.5,
        taper: 'spindle', cross: 'round', lengthVar: 0.5, widthVar: 0.4, heightMode: 'even',
        colors: [[0, '#8f9aa8'], [1, '#a5afbb']],
        tints: [[0, '#6f7a88'], [0.5, '#9aa4b1'], [1, '#c2cad3']], tintAmount: 0.6, brightVar: 0.4,
        shade: 0.3, streaks: 0, depth: 0.6, soft: 0.4, opacity: 0.85, background: '#6a7481', groundTex: 0.2,
      },
    },
    {
      name: 'Flow field', category: 'Abstract', post: { relief: 0.2 },
      params: {
        density: 64, length: 86, width: 34, steps: 48, direction: 0, spread: 0, follow: 1, pattern: 'swirls', flowScale: 3, turbulence: 1,
        curl: 0, wiggle: 0, taper: 'spindle', cross: 'flat', lengthVar: 0.7, widthVar: 0.7, heightMode: 'even',
        colors: [[0, '#ffffff'], [1, '#ffffff']],
        tints: [[0, '#ff595e'], [0.25, '#ffca3a'], [0.5, '#8ac926'], [0.75, '#1982c4'], [1, '#6a4c93']], tintAmount: 1,
        brightVar: 0.2, shade: 0, streaks: 0, depth: 0.2, background: '#0d1321', groundTex: 0,
      },
    },
    {
      name: 'Reeds', category: 'Nature', post: { relief: 0.5 },
      params: {
        density: 60, length: 96, width: 62, steps: 10, direction: 90, spread: 0.02, follow: 0, turbulence: 0, curl: 0.01, wiggle: 0.01,
        taper: 'strand', cross: 'round', lengthVar: 0.5, widthVar: 0.5, heightMode: 'even',
        colors: [[0, '#8a7a3a'], [0.5, '#c2a85a'], [1, '#d9c27a']],
        tints: [[0, '#6f6a2f'], [0.4, '#b89a4a'], [0.75, '#e0cc8a'], [1, '#9aa04a']], tintAmount: 0.5, brightVar: 0.4,
        shade: 0.8, streaks: 0.4, depth: 0.8, background: '#1c160a',
      },
    },
  ],
  create: engine => new ParticlesInstance(engine),
};
