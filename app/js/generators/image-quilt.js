// Quilt: patch-based texture synthesis on a torus (image quilting, Efros & Freeman 2001, made to wrap).
//
// The tile is rebuilt from overlapping square patches of the image. Each patch is chosen so that it agrees with
// the patches already placed around it (including, for the last column and row, the first ones: the output is a
// torus), and every overlap is cut along the path where the two patches differ least, so joins follow the image's
// own features. All of that happens once, at low resolution, in a Web Worker (image-quilt-worker.js).
//
// What the worker returns is a map, not pixels: for every texel of the tile, where in the image it comes from.
// The shader looks that up and samples the full-resolution image, so the result is as sharp at 8K as the image
// itself. Parameters that only change the look of the joins (Seam softness) never redo the synthesis.

import { defineShaderGenerator } from '../engine/shadergen.js';
import { makeTexture } from '../engine/gl.js';
import { yieldToBrowser } from '../engine/util.js';

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

// ------------------------------------------------------------------------------------------------ worker client
// One worker for the whole app. Jobs are queued here (not in the worker) so that the preview always goes before
// thumbnails, and identical requests share one run.

let worker = null, workerBroken = false, running = null, nextJobId = 1;
const queue = [];
const inflight = new Map();          // key -> entry

function workerFailed() {
  workerBroken = true;
  if (worker) { try { worker.terminate(); } catch { /* ignore */ } worker = null; }
  const entry = running;
  running = null;
  if (entry) runOnMainThread(entry);                     // finish the interrupted job without the worker
  pump();
}

function getWorker() {
  if (worker || workerBroken) return worker;
  try {
    worker = new Worker(new URL('./image-quilt-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (ev) => {
      const m = ev.data || {}, entry = running;
      if (!entry || m.id !== entry.id) return;
      if (m.type === 'progress') report(entry, m.fraction);
      else if (m.type === 'done') { running = null; settle(entry, m.result, null); pump(); }
      else if (m.type === 'error') { running = null; settle(entry, null, new Error(m.message)); pump(); }
    };
    worker.onerror = (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); workerFailed(); };
    worker.onmessageerror = () => workerFailed();
  } catch {
    workerBroken = true;
    worker = null;
  }
  return worker;
}

const abandoned = entry => entry.waiters.every(c => { try { return c.cancelled(); } catch { return false; } });

function report(entry, fraction) {
  for (const c of entry.waiters) { try { c.progress(fraction, 'Quilting'); } catch { /* ignore */ } }
}

function settle(entry, result, error) {
  if (entry.timer) { clearInterval(entry.timer); entry.timer = 0; }
  inflight.delete(entry.key);
  if (error) entry.reject(error); else entry.resolve(result);
}

async function runOnMainThread(entry) {
  try {
    const mod = await import('./image-quilt-worker.js');
    const result = await mod.quilt(entry.job, {
      progress: f => report(entry, f),
      cancelled: () => abandoned(entry),
      tick: yieldToBrowser,
    });
    settle(entry, result, null);
  } catch (e) {
    settle(entry, null, e);
  }
}

function pump() {
  if (running || !queue.length) return;
  let k = queue.findIndex(e => e.priority);
  if (k < 0) k = 0;
  const entry = queue.splice(k, 1)[0];
  if (abandoned(entry)) { settle(entry, null, null); pump(); return; }
  const w = getWorker();
  if (!w) { runOnMainThread(entry).then(pump); return; }
  running = entry;
  entry.timer = setInterval(() => {
    if (running === entry && worker && abandoned(entry)) worker.postMessage({ type: 'cancel', id: entry.id });
  }, 40);
  try {
    w.postMessage({ type: 'run', id: entry.id, job: entry.job });
  } catch {
    workerFailed();
  }
}

/** Resolves to the worker's result, or null when everybody who asked for it has moved on. */
function synthesize(key, job, ctx) {
  let entry = inflight.get(key);
  if (entry) {
    entry.waiters.push(ctx);
    if (ctx.purpose !== 'thumb') entry.priority = true;
    return entry.promise;
  }
  entry = { key, job, id: nextJobId++, waiters: [ctx], priority: ctx.purpose !== 'thumb', timer: 0 };
  entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
  inflight.set(key, entry);
  queue.push(entry);
  pump();
  return entry.promise;
}

// ------------------------------------------------------------------------------------------------ results cache
// Per image, a few recent results (they are small: five floats per map texel).

const cache = new WeakMap();         // SourceImage -> Map(key -> result)
const CACHE_SIZE = 8;

function cacheGet(source, key) {
  const m = cache.get(source);
  if (!m || !m.has(key)) return null;
  const r = m.get(key);
  m.delete(key); m.set(key, r);                          // most recently used last
  return r;
}

function cachePut(source, key, result) {
  let m = cache.get(source);
  if (!m) cache.set(source, m = new Map());
  m.set(key, result);
  while (m.size > CACHE_SIZE) m.delete(m.keys().next().value);
}

/** Long side of the low-resolution copy of the image that the synthesis works on. */
function analysisSize(source, scale, thumb) {
  const long = Math.max(source.width, source.height), short = Math.max(1, Math.min(source.width, source.height));
  // The tile is (short side / scale) analysis pixels wide: keep that in a comfortable range for every scale.
  let s = clamp(Math.round(192 * Math.sqrt(scale)), 96, 384);
  if (thumb) s = Math.max(64, Math.round(s * 0.5));
  s = Math.min(s, short);
  return Math.max(8, Math.min(512, long, Math.round(s * long / short)));
}

function upload(gl, state, result) {
  if (state.mapTex) gl.deleteTexture(state.mapTex);
  if (state.distTex) gl.deleteTexture(state.distTex);
  const T = result.T;
  state.gl = gl;
  state.mapTex = makeTexture(gl, {
    width: T, height: T, data: result.mapA, internalFormat: gl.RGBA32F, format: gl.RGBA, type: gl.FLOAT,
    min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.CLAMP_TO_EDGE,
  });
  state.distTex = makeTexture(gl, {
    width: T, height: T, data: result.mapD, internalFormat: gl.R32F, format: gl.RED, type: gl.FLOAT,
    min: gl.NEAREST, mag: gl.NEAREST, wrap: gl.CLAMP_TO_EDGE,
  });
  state.cur = { T, width: result.width, height: result.height, radius: result.radius };
}

/** Something valid to draw with before the first synthesis has finished: the image as it is. */
function placeholder(gl, state) {
  if (!state.mapTex) {
    upload(gl, state, { T: 1, width: 1, height: 1, radius: 1, mapA: new Float32Array(4), mapD: new Float32Array([4]) });
    state.key = '';
  }
}

// ------------------------------------------------------------------------------------------------ shader

const glsl = /* glsl */`
uniform sampler2D uQMap;     // per map texel: offset of its patch (xy) and of the nearest other patch (zw), in analysis pixels
uniform sampler2D uQDist;    // per map texel: distance to the nearest cut, in map texels
uniform vec4 uQInfo;         // map size T, analysis image width and height, feather radius in map texels

vec2 qPos[8];
float qWgt[8];
int qCount;

void qAdd(vec2 p, float w) {
  if (w <= 0.0) return;
  for (int i = 0; i < qCount; i++) {
    vec2 d = abs(qPos[i] - p);
    if (max(d.x, d.y) < 0.01) { qWgt[i] += w; return; }
  }
  qPos[qCount] = p;
  qWgt[qCount] = w;
  qCount++;
}

vec4 generate(vec2 uv) {
  float T = uQInfo.x;
  vec2 m = vec2(uv.x, 1.0 - uv.y) * T;                   // map coordinates, y down like the image rows
  vec2 g = m - 0.5;
  vec2 i0 = floor(g);
  vec2 f = g - i0;
  qCount = 0;
  for (int k = 0; k < 4; k++) {
    vec2 c = vec2(float(k & 1), float(k >> 1));
    vec2 ti = i0 + c;
    vec2 wrp = floor(ti / T);                            // which copy of the tile this texel belongs to
    ivec2 tc = clamp(ivec2(ti - wrp * T + 0.5), ivec2(0), ivec2(int(T) - 1));
    vec4 o = texelFetch(uQMap, tc, 0);
    float d = texelFetch(uQDist, tc, 0).r;
    float w = mix(1.0 - f.x, f.x, c.x) * mix(1.0 - f.y, f.y, c.y);
    float wb = uQInfo.w > 0.0 ? 0.5 * (1.0 - smoothstep(0.0, uQInfo.w, d)) : 0.0;
    vec2 p = m - wrp * T;                                // this pixel, seen from that copy
    qAdd(p + o.xy, w * (1.0 - wb));
    qAdd(p + o.zw, w * wb);
  }
  // The image is sampled once per distinct patch. Derivatives come from the continuous coordinate, not from the
  // (discontinuous) lookup, so mip selection never produces hairlines along the cuts.
  vec2 dx = vec2(T * uPixel / uQInfo.y, 0.0);
  vec2 dy = vec2(0.0, T * uPixel / uQInfo.z);
  vec3 col = vec3(0.0);
  float sum = 0.0;
  for (int i = 0; i < qCount; i++) {
    vec2 suv = vec2(qPos[i].x / uQInfo.y, 1.0 - qPos[i].y / uQInfo.z);
    col += qWgt[i] * textureGrad(uSource, suv, dx, dy).rgb;
    sum += qWgt[i];
  }
  col /= max(sum, 1e-6);
  return vec4(col, luma(col));
}
`;

// ------------------------------------------------------------------------------------------------ generator

export default defineShaderGenerator({
  id: 'image-quilt',
  name: 'Quilt',
  kind: 'image',
  description: 'Rebuilds the image from overlapping patches of itself, cut along its own features, so that it repeats with joins that are hard to find.',
  params: [
    { id: 'patch', label: 'Patch size', type: 'range', min: 0.08, max: 0.5, step: 0.01, default: 0.25,
      hint: 'How large the copied pieces are, compared with the short side of the image. Large patches keep big shapes whole. Small patches mix the image more.' },
    { id: 'overlap', label: 'Overlap', type: 'range', min: 0.1, max: 0.8, step: 0.01, default: 0.4,
      hint: 'How far neighbouring patches overlap. A wider overlap gives each join more room to follow the image\'s features, and takes a little longer.' },
    { id: 'scale', label: 'Detail scale', type: 'range', min: 0.25, max: 4, step: 0.01, default: 1,
      hint: 'How large the image\'s features appear. At 1 the short side of the image is as wide as the tile.' },
    { id: 'variation', label: 'Variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3,
      hint: 'Low: always take the best-fitting patch. High: accept looser fits, for more variety and fewer repeated spots.' },
    { id: 'softness', label: 'Seam softness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3,
      hint: 'Fades patches into each other along the joins. Keep it low for crisp patterns such as bricks. Raise it for soft, noisy surfaces.' },
    { id: 'snap', label: 'Fit repeating pattern', type: 'toggle', default: true,
      hint: 'When the image has a regular repeat (courses of bricks, weave, planks), size the tile to a whole number of repeats so rows line up across the edges. This can change the detail scale slightly.' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Quilt', category: 'Image', params: {} },
    { name: 'Quilt, small patches', category: 'Image', params: { patch: 0.14, overlap: 0.5 } },
    { name: 'Quilt, large patches', category: 'Image', params: { patch: 0.4, overlap: 0.5 } },
    { name: 'Quilt, fine', category: 'Image', params: { scale: 0.5, patch: 0.2 } },
  ],
  glsl,

  async prepare(params, ctx, state) {
    const gl = ctx.gl, source = ctx.source;
    if (!source) { placeholder(gl, state); return; }
    const thumb = ctx.purpose === 'thumb';
    const scale = clamp(+params.scale || 1, 0.25, 4);
    const maxDim = analysisSize(source, scale, thumb);
    const job = {
      scale,
      patch: clamp(+params.patch || 0.25, 0.04, 0.6),
      overlap: clamp(+params.overlap || 0, 0.05, 1),
      variation: clamp(+params.variation || 0, 0, 1),
      seed: (+params.seed || 0) >>> 0,
      snap: params.snap !== false && params.snap !== 0,
      fast: thumb,
    };
    const key = [source.version, maxDim, job.scale, job.patch, job.overlap, job.variation, job.seed, job.snap ? 1 : 0, job.fast ? 1 : 0].join('|');
    if (state.key === key && state.source === source && state.mapTex) return;

    let result = cacheGet(source, key);
    if (!result) {
      const px = source.getPixels(maxDim);
      job.data = px.data;
      job.width = px.width;
      job.height = px.height;
      ctx.progress(0, 'Quilting');
      result = await synthesize(key, job, ctx);
      if (!result) { placeholder(gl, state); return; }   // cancelled: newer parameters are on their way
      cachePut(source, key, result);
    }
    upload(gl, state, result);
    state.key = key;
    state.source = source;
  },

  uniforms(params, ctx, state) {
    placeholder(ctx.gl, state);
    const c = state.cur;
    const soft = clamp(+params.softness || 0, 0, 1);
    return {
      uQMap: state.mapTex,
      uQDist: state.distTex,
      uQInfo: [c.T, c.width, c.height, soft * c.radius],
    };
  },

  dispose(state) {
    const gl = state.gl;
    if (gl) {
      if (state.mapTex) gl.deleteTexture(state.mapTex);
      if (state.distTex) gl.deleteTexture(state.distTex);
    }
    state.mapTex = state.distTex = null;
    state.key = '';
  },
});
