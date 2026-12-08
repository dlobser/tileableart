/* Tileable Art: shared GLSL library.
 *
 * Pull a chunk into a shader with a line reading `#include <name>`. Chunks are included once, with their
 * dependencies first. `common` is always available inside generator shaders.
 *
 * Every lattice noise here is PERIODIC: `p` is the position in cell units, `per` the whole number of cells
 * after which the pattern repeats. For a texture that tiles on the unit square use
 *     noise(uv * F, vec2(F), seed)        with F a whole number (or a vec2 of whole numbers).
 * `seed` is any float; different seeds give unrelated patterns.
 */

const CHUNKS = {};
const DEPS = {};
function chunk(name, deps, src) { CHUNKS[name] = src.trim() + '\n'; DEPS[name] = deps; }

// ------------------------------------------------------------------------------------------------ common
chunk('common', [], /* glsl */`
#define PI 3.14159265358979
#define TAU 6.28318530717959
#define saturate(x) clamp(x, 0.0, 1.0)

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float remap(float x, float a, float b, float c, float d) { return c + (d - c) * (x - a) / (b - a); }
float remap01(float x, float a, float b) { return clamp((x - a) / (b - a), 0.0, 1.0); }
mat2 rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }
float smoother(float x) { x = clamp(x, 0.0, 1.0); return x * x * x * (x * (x * 6.0 - 15.0) + 10.0); }
float bias(float x, float b) { return x / ((1.0 / max(b, 1e-4) - 2.0) * (1.0 - x) + 1.0); }
float gain(float x, float g) { return x < 0.5 ? 0.5 * bias(2.0 * x, g) : 0.5 * bias(2.0 * x - 1.0, 1.0 - g) + 0.5; }

// Anti-aliased step: 0 below the edge, 1 above it, one pixel wide.
float aastep(float edge, float x) { float w = max(fwidth(x), 1e-6); return smoothstep(edge - w, edge + w, x); }

// Look a colour up in a gradient parameter (a 256x1 texture). x in 0..1.
vec3 ramp(sampler2D t, float x) { return texture(t, vec2(clamp(x, 0.0, 1.0) * (255.0 / 256.0) + 0.5 / 256.0, 0.5)).rgb; }

// Shortest vector from b to a on the unit torus (use for distances that must wrap around the tile).
vec2 tileDelta(vec2 a, vec2 b) { vec2 d = a - b; return d - floor(d + 0.5); }
float tileDistance(vec2 a, vec2 b) { return length(tileDelta(a, b)); }
`);

// ------------------------------------------------------------------------------------------------ hash
chunk('hash', ['common'], /* glsl */`
// Integer hashes: identical results on every GPU (no sin() tricks).
uint ihash(uint x) { x ^= x >> 16; x *= 0x7feb352dU; x ^= x >> 15; x *= 0x846ca68bU; x ^= x >> 16; return x; }
uint ihash(uvec2 v) { return ihash(v.x ^ ihash(v.y)); }
uint ihash(uvec3 v) { return ihash(v.x ^ ihash(v.y ^ ihash(v.z))); }
uint ihash(uvec4 v) { return ihash(v.x ^ ihash(v.y ^ ihash(v.z ^ ihash(v.w)))); }
float hashf(uint h) { return float(h >> 8) * (1.0 / 16777216.0); }          // uint -> [0,1)

float hash11(float p) { return hashf(ihash(floatBitsToUint(p))); }
float hash21(vec2 p)  { return hashf(ihash(floatBitsToUint(p))); }
float hash31(vec3 p)  { return hashf(ihash(floatBitsToUint(p))); }
vec2  hash22(vec2 p)  { uint h = ihash(floatBitsToUint(p)); return vec2(hashf(h), hashf(ihash(h))); }
vec3  hash23(vec2 p)  { uint h = ihash(floatBitsToUint(p)); uint h2 = ihash(h); return vec3(hashf(h), hashf(h2), hashf(ihash(h2))); }
vec2  hash12(float p) { uint h = ihash(floatBitsToUint(p)); return vec2(hashf(h), hashf(ihash(h))); }
vec3  hash13(float p) { uint h = ihash(floatBitsToUint(p)); uint h2 = ihash(h); return vec3(hashf(h), hashf(h2), hashf(ihash(h2))); }
vec3  hash33(vec3 p)  { uint h = ihash(floatBitsToUint(p)); uint h2 = ihash(h); return vec3(hashf(h), hashf(h2), hashf(ihash(h2))); }

// Wrap integer cell coordinates into 0..per-1 (works for negatives).
ivec2 cellWrap(ivec2 c, ivec2 per) { return c - per * ivec2(floor((vec2(c) + 0.5) / vec2(per))); }
// Hash of a lattice cell that repeats every 'per' cells. This is what makes the noises tile.
uint cellHash(ivec2 c, ivec2 per, uint seed) { ivec2 w = cellWrap(c, per); return ihash(uvec3(uint(w.x), uint(w.y), seed)); }
uint cellHash(ivec3 c, ivec2 per, uint seed) { ivec2 w = cellWrap(c.xy, per); return ihash(uvec4(uint(w.x), uint(w.y), uint(c.z), seed)); }
// Random values for a periodic cell: handy for per-brick / per-tile variation.
float cellRand(vec2 cell, vec2 per, float seed) { return hashf(cellHash(ivec2(floor(cell + 0.5)), ivec2(per + 0.5), floatBitsToUint(seed))); }
vec3 cellRand3(vec2 cell, vec2 per, float seed) {
  uint h = cellHash(ivec2(floor(cell + 0.5)), ivec2(per + 0.5), floatBitsToUint(seed)); uint h2 = ihash(h);
  return vec3(hashf(h), hashf(h2), hashf(ihash(h2)));
}
`);

// ------------------------------------------------------------------------------------------------ noise
chunk('noise', ['hash'], /* glsl */`
vec2 th_q(vec2 f) { return f * f * f * (f * (f * 6.0 - 15.0) + 10.0); }
vec3 th_q(vec3 f) { return f * f * f * (f * (f * 6.0 - 15.0) + 10.0); }
vec2 th_grad2(uint h) { float a = hashf(h) * TAU; return vec2(cos(a), sin(a)); }
vec3 th_grad3(uint h) {
  float z = hashf(h) * 2.0 - 1.0, a = hashf(ihash(h)) * TAU, r = sqrt(max(0.0, 1.0 - z * z));
  return vec3(r * cos(a), r * sin(a), z);
}

// Value noise, 0..1.
float vnoise(vec2 p, vec2 per, float seed) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  vec2 u = th_q(f);
  float a = hashf(cellHash(c, ip, s)), b = hashf(cellHash(c + ivec2(1, 0), ip, s));
  float d = hashf(cellHash(c + ivec2(0, 1), ip, s)), e = hashf(cellHash(c + ivec2(1, 1), ip, s));
  return mix(mix(a, b, u.x), mix(d, e, u.x), u.y);
}

// Value noise with a free third axis (periodic in x and y only): slide z for endless variations. 0..1.
float vnoise(vec3 p, vec2 per, float seed) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec3 fl = floor(p), f = p - fl; ivec3 c = ivec3(fl);
  vec3 u = th_q(f);
  float n000 = hashf(cellHash(c, ip, s)), n100 = hashf(cellHash(c + ivec3(1, 0, 0), ip, s));
  float n010 = hashf(cellHash(c + ivec3(0, 1, 0), ip, s)), n110 = hashf(cellHash(c + ivec3(1, 1, 0), ip, s));
  float n001 = hashf(cellHash(c + ivec3(0, 0, 1), ip, s)), n101 = hashf(cellHash(c + ivec3(1, 0, 1), ip, s));
  float n011 = hashf(cellHash(c + ivec3(0, 1, 1), ip, s)), n111 = hashf(cellHash(c + ivec3(1, 1, 1), ip, s));
  return mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y), mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
}

// Gradient (Perlin) noise, about -1..1.
float pnoise(vec2 p, vec2 per, float seed) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  vec2 u = th_q(f);
  float a = dot(th_grad2(cellHash(c, ip, s)), f);
  float b = dot(th_grad2(cellHash(c + ivec2(1, 0), ip, s)), f - vec2(1.0, 0.0));
  float d = dot(th_grad2(cellHash(c + ivec2(0, 1), ip, s)), f - vec2(0.0, 1.0));
  float e = dot(th_grad2(cellHash(c + ivec2(1, 1), ip, s)), f - vec2(1.0, 1.0));
  return 1.4142 * mix(mix(a, b, u.x), mix(d, e, u.x), u.y);
}

// Gradient noise with analytic derivatives: vec3(value, d/dx, d/dy), derivatives per cell unit.
vec3 pnoised(vec2 p, vec2 per, float seed) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  vec2 u = th_q(f);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  vec2 ga = th_grad2(cellHash(c, ip, s)), gb = th_grad2(cellHash(c + ivec2(1, 0), ip, s));
  vec2 gc = th_grad2(cellHash(c + ivec2(0, 1), ip, s)), gd = th_grad2(cellHash(c + ivec2(1, 1), ip, s));
  float va = dot(ga, f), vb = dot(gb, f - vec2(1.0, 0.0)), vc = dot(gc, f - vec2(0.0, 1.0)), vd = dot(gd, f - vec2(1.0, 1.0));
  float k = va - vb - vc + vd;
  float v = va + u.x * (vb - va) + u.y * (vc - va) + u.x * u.y * k;
  vec2 d = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.x * u.y * (ga - gb - gc + gd) + du * (u.yx * k + vec2(vb, vc) - va);
  return 1.4142 * vec3(v, d);
}

// Gradient noise with a free third axis (periodic in x and y only). About -1..1.
float pnoise(vec3 p, vec2 per, float seed) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec3 fl = floor(p), f = p - fl; ivec3 c = ivec3(fl);
  vec3 u = th_q(f);
  float n000 = dot(th_grad3(cellHash(c, ip, s)), f);
  float n100 = dot(th_grad3(cellHash(c + ivec3(1, 0, 0), ip, s)), f - vec3(1.0, 0.0, 0.0));
  float n010 = dot(th_grad3(cellHash(c + ivec3(0, 1, 0), ip, s)), f - vec3(0.0, 1.0, 0.0));
  float n110 = dot(th_grad3(cellHash(c + ivec3(1, 1, 0), ip, s)), f - vec3(1.0, 1.0, 0.0));
  float n001 = dot(th_grad3(cellHash(c + ivec3(0, 0, 1), ip, s)), f - vec3(0.0, 0.0, 1.0));
  float n101 = dot(th_grad3(cellHash(c + ivec3(1, 0, 1), ip, s)), f - vec3(1.0, 0.0, 1.0));
  float n011 = dot(th_grad3(cellHash(c + ivec3(0, 1, 1), ip, s)), f - vec3(0.0, 1.0, 1.0));
  float n111 = dot(th_grad3(cellHash(c + ivec3(1, 1, 1), ip, s)), f - vec3(1.0, 1.0, 1.0));
  return 1.15 * mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y), mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
}

// Two unrelated gradient noises at once, for domain warping. About -1..1 each.
vec2 pnoise2(vec2 p, vec2 per, float seed) { return vec2(pnoise(p, per, seed), pnoise(p, per, seed + 71.3)); }
`);

// ------------------------------------------------------------------------------------------------ fbm
chunk('fbm', ['noise'], /* glsl */`
// Octave frequencies are rounded to whole numbers, so any lacunarity still tiles.
// All take p in base cell units and the base period. Results are normalised by the amplitude sum.

// Fractal gradient noise, about -1..1.
float fbm(vec2 p, vec2 per, float seed, int octaves, float lacunarity, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, m = 1.0;
  for (int i = 0; i < 12; i++) {
    if (i >= octaves) break;
    float f = floor(m + 0.5);
    sum += amp * pnoise(p * f, per * f, seed + float(i) * 19.1);
    norm += amp; amp *= gain; m *= lacunarity;
  }
  return sum / max(norm, 1e-5);
}
float fbm(vec2 p, vec2 per, float seed, int octaves) { return fbm(p, per, seed, octaves, 2.0, 0.5); }

// Same with a free z axis.
float fbm(vec3 p, vec2 per, float seed, int octaves, float lacunarity, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, m = 1.0;
  for (int i = 0; i < 12; i++) {
    if (i >= octaves) break;
    float f = floor(m + 0.5);
    sum += amp * pnoise(vec3(p.xy * f, p.z * f + float(i) * 3.7), per * f, seed + float(i) * 19.1);
    norm += amp; amp *= gain; m *= lacunarity;
  }
  return sum / max(norm, 1e-5);
}

// Billowy turbulence: sum of |noise|. 0..1.
float turbulence(vec2 p, vec2 per, float seed, int octaves, float lacunarity, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, m = 1.0;
  for (int i = 0; i < 12; i++) {
    if (i >= octaves) break;
    float f = floor(m + 0.5);
    sum += amp * abs(pnoise(p * f, per * f, seed + float(i) * 19.1));
    norm += amp; amp *= gain; m *= lacunarity;
  }
  return sum / max(norm, 1e-5);
}

// Ridged multifractal: sharp creases. 0..1.
float ridged(vec2 p, vec2 per, float seed, int octaves, float lacunarity, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, m = 1.0, prev = 1.0;
  for (int i = 0; i < 12; i++) {
    if (i >= octaves) break;
    float f = floor(m + 0.5);
    float n = 1.0 - abs(pnoise(p * f, per * f, seed + float(i) * 19.1));
    n *= n;
    sum += amp * n * prev;
    prev = clamp(n * 1.5, 0.0, 1.0);
    norm += amp; amp *= gain; m *= lacunarity;
  }
  return sum / max(norm, 1e-5);
}

// Fractal value noise, 0..1 (softer and cheaper than fbm).
float vfbm(vec2 p, vec2 per, float seed, int octaves, float lacunarity, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, m = 1.0;
  for (int i = 0; i < 12; i++) {
    if (i >= octaves) break;
    float f = floor(m + 0.5);
    sum += amp * vnoise(p * f, per * f, seed + float(i) * 19.1);
    norm += amp; amp *= gain; m *= lacunarity;
  }
  return sum / max(norm, 1e-5);
}

// Two-channel fbm for domain warping, about -1..1 each.
vec2 fbm2(vec2 p, vec2 per, float seed, int octaves, float lacunarity, float gain) {
  return vec2(fbm(p, per, seed, octaves, lacunarity, gain), fbm(p, per, seed + 113.7, octaves, lacunarity, gain));
}
`);

// ------------------------------------------------------------------------------------------------ worley
chunk('worley', ['hash'], /* glsl */`
vec2 th_feature(uint h) { return vec2(hashf(h), hashf(ihash(h))); }

// Cellular noise. Returns vec3(F1, F2, id): distances to the two nearest feature points (cell units)
// and a random 0..1 id for the nearest one. jitter 0 = regular grid, 1 = fully random.
vec3 worley(vec2 p, vec2 per, float seed, float jitter) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float d1 = 1e9, d2 = 1e9; uint best = 0u;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y); uint h = cellHash(c + o, ip, s);
    vec2 r = vec2(o) + 0.5 + jitter * (th_feature(h) - 0.5) - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; best = h; } else if (d < d2) { d2 = d; }
  }
  return vec3(sqrt(d1), sqrt(d2), hashf(ihash(best ^ 0x9e3779b9U)));
}
vec3 worley(vec2 p, vec2 per, float seed) { return worley(p, per, seed, 1.0); }

// Cellular noise with a free third axis (periodic in x and y only).
vec3 worley(vec3 p, vec2 per, float seed, float jitter) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec3 fl = floor(p), f = p - fl; ivec3 c = ivec3(fl);
  float d1 = 1e9, d2 = 1e9; uint best = 0u;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec3 o = ivec3(x, y, z); uint h = cellHash(c + o, ip, s); uint h2 = ihash(h);
    vec3 r = vec3(o) + 0.5 + jitter * (vec3(hashf(h), hashf(h2), hashf(ihash(h2))) - 0.5) - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; best = h; } else if (d < d2) { d2 = d; }
  }
  return vec3(sqrt(d1), sqrt(d2), hashf(ihash(best ^ 0x9e3779b9U)));
}

struct Voronoi {
  float f1;     // distance to the nearest feature point
  float f2;     // distance to the second nearest
  float edge;   // distance to the nearest cell border (0 on the border)
  float id;     // random 0..1 per cell
  vec2 point;   // position of the nearest feature point, in the same space as p
};

// Voronoi cells with an exact distance to the cell border.
Voronoi voronoi(vec2 p, vec2 per, float seed, float jitter) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float d1 = 1e9, d2 = 1e9; vec2 mr = vec2(0.0); ivec2 mo = ivec2(0); uint mh = 0u;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y); uint h = cellHash(c + o, ip, s);
    vec2 r = vec2(o) + 0.5 + jitter * (th_feature(h) - 0.5) - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; mr = r; mo = o; mh = h; } else if (d < d2) { d2 = d; }
  }
  float e = 1e9;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    ivec2 o = mo + ivec2(x, y); uint h = cellHash(c + o, ip, s);
    vec2 r = vec2(o) + 0.5 + jitter * (th_feature(h) - 0.5) - f;
    vec2 dr = r - mr;
    if (dot(dr, dr) > 1e-6) e = min(e, dot(0.5 * (mr + r), normalize(dr)));
  }
  return Voronoi(sqrt(d1), sqrt(d2), e, hashf(ihash(mh ^ 0x9e3779b9U)), p + mr);
}
Voronoi voronoi(vec2 p, vec2 per, float seed) { return voronoi(p, per, seed, 1.0); }
`);

// ------------------------------------------------------------------------------------------------ color
chunk('color', ['common'], /* glsl */`
vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y), e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}
vec3 hsv2rgb(vec3 c) {
  vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y);
}
// Rotate hue by 'a' radians.
vec3 hueRotate(vec3 c, float a) {
  const vec3 k = vec3(0.57735);
  float ca = cos(a), sa = sin(a);
  return c * ca + cross(k, c) * sa + k * dot(k, c) * (1.0 - ca);
}
// h, s, v offsets: hue in turns, saturation and value as multipliers.
vec3 hsvShift(vec3 c, float dh, float sMul, float vMul) {
  vec3 h = rgb2hsv(c);
  h.x = fract(h.x + dh); h.y = clamp(h.y * sMul, 0.0, 1.0); h.z = clamp(h.z * vMul, 0.0, 1.0);
  return hsv2rgb(h);
}
vec3 srgbToLinear(vec3 c) { return pow(max(c, 0.0), vec3(2.2)); }
vec3 linearToSrgb(vec3 c) { return pow(max(c, 0.0), vec3(1.0 / 2.2)); }
vec3 blendOverlay(vec3 a, vec3 b) { return mix(2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b), step(0.5, a)); }
vec3 blendSoftLight(vec3 a, vec3 b) { return (1.0 - 2.0 * b) * a * a + 2.0 * b * a; }
vec3 blendScreen(vec3 a, vec3 b) { return 1.0 - (1.0 - a) * (1.0 - b); }
`);

// ------------------------------------------------------------------------------------------------ sdf
chunk('sdf', ['common'], /* glsl */`
float sdCircle(vec2 p, float r) { return length(p) - r; }
float sdBox(vec2 p, vec2 b) { vec2 d = abs(p) - b; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0); }
float sdRoundBox(vec2 p, vec2 b, float r) { vec2 d = abs(p) - b + r; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r; }
float sdSegment(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }
float sdHexagon(vec2 p, float r) {
  const vec3 k = vec3(-0.866025404, 0.5, 0.577350269);
  p = abs(p);
  p -= 2.0 * min(dot(k.xy, p), 0.0) * k.xy;
  p -= vec2(clamp(p.x, -k.z * r, k.z * r), r);
  return length(p) * sign(p.y);
}
float opSmoothUnion(float a, float b, float k) { float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0); return mix(b, a, h) - k * h * (1.0 - h); }
float opSmoothSub(float a, float b, float k) { float h = clamp(0.5 - 0.5 * (a + b) / k, 0.0, 1.0); return mix(a, -b, h) + k * h * (1.0 - h); }
`);

// ------------------------------------------------------------------------------------------------ source
// Declared automatically for image generators built with defineShaderGenerator.
chunk('source', ['common'], /* glsl */`
uniform sampler2D uSource;      // the dropped image (after "flatten lighting"), mirrored-repeat, with mipmaps
uniform vec2 uSourceSize;       // its size in pixels
uniform float uSourceAspect;    // width / height
uniform vec3 uSourceMean;       // average colour
uniform vec3 uSourceStd;        // per-channel standard deviation

// Map a point of the unit square onto the largest centred square of the source image (no stretching).
vec2 coverUv(vec2 q) {
  vec2 s = uSourceAspect > 1.0 ? vec2(1.0 / uSourceAspect, 1.0) : vec2(1.0, uSourceAspect);
  return 0.5 + (q - 0.5) * s;
}
// Convert an offset measured in "fraction of the short side" to source uv units.
vec2 sourceScale() { return uSourceAspect > 1.0 ? vec2(1.0 / uSourceAspect, 1.0) : vec2(1.0, uSourceAspect); }
`);

export const GLSL = CHUNKS;

/** Expand `#include <name>` lines (each chunk once, dependencies first). */
export function resolveIncludes(src, done = new Set()) {
  const pull = (name) => {
    if (done.has(name)) return '';
    if (!(name in CHUNKS)) throw new Error(`Unknown GLSL include <${name}>. Available: ${Object.keys(CHUNKS).join(', ')}`);
    done.add(name);
    let out = '';
    for (const d of DEPS[name]) out += pull(d);
    return out + `// ---- <${name}>\n` + CHUNKS[name];
  };
  return src.replace(/^[ \t]*#include\s*<([\w-]+)>[ \t]*$/gm, (_, name) => pull(name));
}
