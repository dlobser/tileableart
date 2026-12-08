/* Tileable Art: man-made surfaces (concrete, plaster, asphalt, metal, rust, paper, leather, camouflage,
 * carbon fibre).
 *
 * Every material is one fragment shader built with defineShaderGenerator. They are layered the way the real
 * surfaces are: a slow tonal drift, the structure that makes the material read as itself, fine grain, then
 * a few sparse marks (holes, scratches, stains, cracks). Everything is built from the periodic noise
 * library with whole-number frequencies, so all of them tile at any size.
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';

// ------------------------------------------------------------------------------------------------ shared GLSL
const LIB = /* glsl */`
#include <fbm>
#include <worley>

// Weight for detail of 'f' cells per tile: 1 while a cell covers 4+ render pixels, 0 once it is below 2.
// Fine detail fades out instead of turning into aliasing noise in thumbnails, and comes back at 4K / 8K.
float aaw(float f) { return clamp(uRes / f * 0.5 - 1.0, 0.0, 1.0); }

// fbm whose octaves fade out as they approach the pixel size (so it never aliases). About -1..1.
float fbmA(vec2 p, vec2 per, float seed, int octaves, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, f = 1.0;
  for (int i = 0; i < 8; i++) {
    if (i >= octaves) break;
    sum += amp * aaw(max(per.x, per.y) * f) * pnoise(p * f, per * f, seed + float(i) * 19.1);
    norm += amp; amp *= gain; f *= 2.0;
  }
  return sum / norm;
}

// Coverage of a line of half-width w at distance d from its centre, filtered over one pixel of size aa
// (all in the same units). Lines thinner than a pixel fade instead of breaking up.
float lineCov(float d, float w, float aa) {
  return clamp((d + w) / aa + 0.5, 0.0, 1.0) - clamp((d - w) / aa + 0.5, 0.0, 1.0);
}

// Fine grain: octaves from 'f' cells across the base period upwards, each a little weaker than the last and
// each fading out as it reaches the pixel size. About -1..1.
float grainA(vec2 p, vec2 per, float f, float seed, int octaves) {
  float sum = 0.0, amp = 1.0;
  for (int i = 0; i < 7; i++) {
    if (i >= octaves) break;
    float w = aaw(max(per.x, per.y) * f);
    if (w > 0.0) sum += amp * w * pnoise(p * f, per * f, seed + float(i) * 7.3);
    amp *= 0.8; f *= 2.0;
  }
  return sum * 0.55;
}

float smax(float a, float b, float k) { float h = max(k - abs(a - b), 0.0) / k; return max(a, b) + h * h * k * 0.25; }
float smin(float a, float b, float k) { float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }
`;

// Sparse round spots (air holes, pores, pits).
const LIB_SPOTS = /* glsl */`
// One candidate per cell, present where its random id is below 'density' (which may vary across the
// picture: spots shrink away smoothly). Radii in cell units, at most 0.5.
// Returns vec2(signed distance to the nearest spot outline, negative inside; a random 0..1 for that spot).
vec2 spots(vec2 p, vec2 per, float seed, float density, float rmin, float rmax) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float best = 0.5, id = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
    float k = smoothstep(0.0, 0.1, density - hashf(h3));
    vec2 q = vec2(o) + vec2(hashf(h), hashf(h2)) - f;
    float t = hashf(h4);
    float d = length(q) - k * mix(rmin, rmax, t * t);
    if (k > 0.0 && d < best) { best = d; id = hashf(ihash(h4)); }
  }
  return vec2(best, id);
}
`;

// Crack networks.
const LIB_CRACKS = /* glsl */`
// Borders of periodic voronoi cells, each border present with probability 'density': polygons with missing
// sides read as cracks that branch and stop. Returns vec2(distance to the nearest present border in cell
// units, a random 0..1 for that border).
vec2 crackNet(vec2 p, vec2 per, float seed, float density) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float d1 = 1e9; vec2 mr = vec2(0.0); ivec2 mo = ivec2(0); uint mh = 0u;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y); uint h = cellHash(c + o, ip, s);
    vec2 r = vec2(o) + th_feature(h) - f;
    float d = dot(r, r);
    if (d < d1) { d1 = d; mr = r; mo = o; mh = h; }
  }
  float e = 1.0, er = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    ivec2 o = mo + ivec2(x, y); uint h = cellHash(c + o, ip, s);
    vec2 r = vec2(o) + th_feature(h) - f;
    vec2 dr = r - mr;
    float k = hashf(ihash((mh ^ h) + 0x51ed270bU));
    if (dot(dr, dr) > 1e-6 && k < density) {
      float dd = dot(0.5 * (mr + r), normalize(dr));
      if (dd < e) { e = dd; er = k / max(density, 1e-4); }
    }
  }
  return vec2(e, er);
}
`;

// Scattered angular stones (aggregate, chippings).
const LIB_STONES = /* glsl */`
const vec2 STONE_SIDES[6] = vec2[6](vec2(1.0, 0.0), vec2(0.5, 0.8660254), vec2(-0.5, 0.8660254),
                                    vec2(-1.0, 0.0), vec2(-0.5, -0.8660254), vec2(0.5, -0.8660254));
// One candidate per cell: a random six-sided chip, turned and stretched, corners slightly rounded.
// Returns vec3(signed distance to the nearest stone outline in cell units (negative inside), tone 0..1,
// another random 0..1).
vec3 stones(vec2 p, vec2 per, float seed, float density, float rmin, float rmax) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float best = 0.5, tone = 0.0, rnd = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4);
    if (hashf(h3) > density) continue;
    vec2 q = f - (vec2(o) + 0.2 + 0.6 * vec2(hashf(h), hashf(h2)));
    float t = hashf(h4);
    float r = mix(rmin, rmax, t * t);
    float a0 = hashf(h5) * TAU, ca = cos(a0), sa = sin(a0);
    q = vec2(ca * q.x + sa * q.y, -sa * q.x + ca * q.y);
    uint hk = ihash(h5 ^ 0x2545f491U);
    float el = 1.0 + 0.8 * hashf(hk);
    q.y *= el;
    float d = -1.0;
    for (int k = 0; k < 6; k++) {
      hk = ihash(hk);
      d = smax(d, dot(q, STONE_SIDES[k]) - r * (0.55 + 0.45 * hashf(hk)), 0.25 * r);
    }
    d /= el;
    if (d < best) { best = d; tone = hashf(ihash(hk)); rnd = t; }
  }
  return vec3(best, tone, rnd);
}
`;

// Thin scratches, hairs and fibres.
const LIB_SCRATCH = /* glsl */`
// Two candidates per cell: thin lines with pointed ends, turned to a random angle around 'dirA' (radians;
// spread 0..1 = how far they stray) and optionally bent. w = half-width in cell units, aa = one pixel in
// cell units. Returns vec2(coverage 0..1, a random 0..1 for the strongest line).
vec2 scratches(vec2 p, vec2 per, float seed, float density, float dirA, float spread, float w, float aa, float bend) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float cov = 0.0, id = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s);
    for (int k = 0; k < 2; k++) {
      h = ihash(h + 0x9e3779b9U);
      uint h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4);
      vec2 d = f - (vec2(o) + vec2(hashf(h), hashf(h2)));
      float a = dirA + spread * PI * (hashf(h3) - 0.5), ca = cos(a), sa = sin(a);
      vec2 q = vec2(ca * d.x + sa * d.y, -sa * d.x + ca * d.y);
      float len = 0.2 + 0.6 * hashf(h5);
      q.y += bend * (2.0 * hashf(ihash(h5)) - 1.0) * q.x * q.x / len;
      float t = clamp(q.x / len, -1.0, 1.0);
      float dist = length(vec2(q.x - t * len, q.y));
      float wd = w * (0.35 + 0.65 * hashf(ihash(h5 ^ 0x2545f491U))) * (0.25 + 0.75 * (1.0 - t * t));
      float cv = lineCov(dist, wd, aa) * step(hashf(h4), density);
      if (cv > cov) { cov = cv; id = hashf(ihash(h4 ^ 0x68bc21ebU)); }
    }
  }
  return vec2(cov, id);
}
`;

const on = (v) => (v > 0 ? 1 : 0);
const indexOf = (list, v) => Math.max(0, list.indexOf(v));
const unit = (id, label, def, extra = {}) => ({ id, label, type: 'range', min: 0, max: 1, step: 0.01, default: def, ...extra });

// ------------------------------------------------------------------------------------------------ concrete
const concrete = defineShaderGenerator({
  id: 'concrete',
  name: 'Concrete',
  kind: 'procedural',
  description: 'Cast concrete: smooth and cloudy, pitted, weathered, cracked, board-marked or polished to show the stones.',
  post: { relief: 0.5 },
  params: [
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 4, step: 1, default: 1, hint: 'Higher = finer detail, as if seen from further away' },
    unit('mottle', 'Cloudiness', 0.5),
    unit('rough', 'Roughness', 0.35),
    unit('grain', 'Sand grain', 0.5),
    { type: 'group', label: 'Marks and damage' },
    unit('pits', 'Air holes', 0.3),
    unit('pitSize', 'Hole size', 0.4, { show: p => p.pits > 0 }),
    unit('stains', 'Weathering', 0.15),
    unit('cracks', 'Cracks', 0),
    { id: 'boards', label: 'Form boards', type: 'range', min: 0, max: 12, step: 1, default: 0, hint: 'Imprint of timber formwork. 0 = none' },
    { type: 'group', label: 'Stones and colour' },
    unit('aggregate', 'Exposed stones', 0),
    unit('aggSize', 'Stone size', 0.5, { show: p => p.aggregate > 0 }),
    { id: 'colors', label: 'Concrete (dark to light)', type: 'gradient', default: [[0, '#6a6966'], [0.5, '#a3a29d'], [1, '#d0cfc8']] },
    { id: 'stoneColors', label: 'Stones', type: 'gradient', default: [[0, '#3f3d3b'], [0.3, '#7b756c'], [0.55, '#a89c88'], [0.8, '#8a6f5c'], [1, '#d8d3c8']], show: p => p.aggregate > 0 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Smooth concrete', category: 'Stone', params: {} },
    { name: 'Weathered concrete', category: 'Stone', params: { mottle: 0.7, rough: 0.85, grain: 0.8, pits: 0.6, pitSize: 0.5, stains: 0.65, cracks: 0.25, colors: [[0, '#55524c'], [0.5, '#8d8a82'], [1, '#bdb9ae']] }, post: { relief: 0.7 } },
    { name: 'Board-formed concrete', category: 'Stone', params: { boards: 7, mottle: 0.4, pits: 0.4, stains: 0.2 }, post: { relief: 0.65 } },
    { name: 'Cracked concrete', category: 'Stone', params: { cracks: 0.85, mottle: 0.6, rough: 0.5, pits: 0.2, stains: 0.35 } },
    { name: 'Polished concrete', category: 'Stone', params: { aggregate: 0.85, rough: 0.05, grain: 0.7, mottle: 0.35, pits: 0, stains: 0, colors: [[0, '#77756f'], [0.5, '#9e9c95'], [1, '#c4c2ba']] }, post: { relief: 0.1 } },
  ],
  defines: p => ({
    HAS_PITS: on(p.pits), HAS_STAINS: on(p.stains), HAS_CRACKS: on(p.cracks),
    HAS_BOARDS: p.boards >= 0.5 ? 1 : 0, HAS_AGG: on(p.aggregate),
  }),
  glsl: LIB + LIB_SPOTS + LIB_CRACKS + LIB_STONES + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 per = vec2(S), p = uv * S;
      vec2 wv = fbm2(p * 2.0, per * 2.0, u_seed + 1.0, 3, 2.0, 0.5);

      // ---- tone: broad clouds, billowy blotches, small mottle, faint marks left by the float
      float c1 = fbm(p + 0.3 * wv, per, u_seed + 2.0, 3, 2.0, 0.5);
      float t2 = turbulence(p * 3.0 + 0.7 * wv, per * 3.0, u_seed + 3.0, 5, 2.0, 0.6) - 0.3;
      float c3 = fbmA(p * 9.0 + 0.8 * wv, per * 9.0, u_seed + 4.0, 5, 0.65);
      float sweep = fbmA(vec2(p.x * 2.0, p.y * 36.0 + 1.5 * wv.y), vec2(2.0, 36.0) * S, u_seed + 5.0, 3, 0.6);
      float x = 0.56 + u_mottle * (0.3 * c1 - 0.45 * t2 + 0.2 * c3) + 0.07 * c3 + 0.05 * sweep;

      // ---- sand grain and pinholes
      float g = grainA(p, per, 96.0, u_seed + 6.0, 6);
      vec2 ph = spots(p * 110.0, per * 110.0, u_seed + 7.0, 0.3, 0.08, 0.3);
      float pxa = uPixel * S * 110.0;
      float pin = (1.0 - smoothstep(-pxa, pxa, ph.x)) * aaw(S * 200.0);
      x += u_grain * (0.16 * g - 0.3 * pin);

      // ---- height: a fine roughness on gentle swells
      float rf = fbmA(p * 40.0 + wv, per * 40.0, u_seed + 8.0, 6, 0.5);
      float h = 0.62 + u_rough * (0.05 * c3 + 0.11 * rf - 0.06 * t2) + u_grain * (0.012 * g - 0.05 * pin);
      x += u_rough * 0.1 * rf;

#if HAS_BOARDS
      {
        float B = floor(u_boards + 0.5);
        float by = uv.y * B, bi = floor(by), bf = by - bi, bw = mod(bi, B);
        vec3 br = cellRand3(vec2(0.0, bi), vec2(1.0, B), u_seed + 40.0);
        float z0 = cellRand(vec2(0.0, bi), vec2(1.0, B), u_seed + 41.0);
        float zu = cellRand(vec2(0.0, bi + 1.0), vec2(1.0, B), u_seed + 41.0);
        float zd = cellRand(vec2(0.0, bi - 1.0), vec2(1.0, B), u_seed + 41.0);
        float e = 0.003 * B;
        float zs = mix(z0, 0.5 * (z0 + zu), smoothstep(1.0 - e, 1.0, bf));
        zs = mix(zs, 0.5 * (z0 + zd), 1.0 - smoothstep(0.0, e, bf));
        // the grain of the timber printed into the surface: a different length of board every time
        float gx = uv.x + br.x;
        float wav = fbm(vec2(gx * 2.0, bf * 1.3 + bw * 5.3), vec2(2.0, 4096.0), u_seed + 42.0, 3, 2.0, 0.5);
        float rings = 5.0 + 6.0 * br.y;
        float ring = 0.5 + 0.5 * cos(TAU * (bf + 0.3 * wav) * rings);
        ring = ring * ring * aaw(B * rings * 2.5);
        float fib = pnoise(vec2(gx * 3.0, bf * 26.0 + bw * 9.1), vec2(3.0, 4096.0), u_seed + 43.0) * aaw(B * 26.0)
                  + 0.7 * pnoise(vec2(gx * 6.0, bf * 64.0 + bw * 3.7), vec2(6.0, 4096.0), u_seed + 44.0) * aaw(B * 64.0);
        float wood = ring - 0.35 + 0.6 * fib;
        // joints: a thin fin of paste that squeezed out between the boards, and the odd board end
        float jd = min(bf, 1.0 - bf) / B;
        float jn = mod(floor(by + 0.5), B);
        float fin = lineCov(jd, 0.0016, uPixel) * smoothstep(-0.5, 0.1, pnoise(vec2(uv.x * 16.0, jn * 3.3), vec2(16.0, 4096.0), u_seed + 45.0));
        float ex = abs(tileDelta(vec2(uv.x, 0.0), vec2(br.z, 0.0)).x);
        float endj = lineCov(ex, 0.001, uPixel) * step(0.4, z0);
        h += 0.16 * (zs - 0.5) + 0.05 * wood + 0.06 * fin - 0.06 * endj;
        x += 0.2 * (br.y - 0.5) - 0.09 * wood - 0.14 * fin - 0.16 * endj;
      }
#endif

      // ---- stones cut flat by grinding
      float am = 0.0; vec3 acol = vec3(0.0);
#if HAS_AGG
      {
        float af = floor(mix(30.0, 10.0, u_aggSize) + 0.5);
        vec3 s1 = stones(p * af + 0.12 * wv, per * af, u_seed + 50.0, 0.15 + 0.85 * u_aggregate, 0.16, 0.48);
        vec3 s2 = stones(p * af * 3.0 + 7.3, per * af * 3.0, u_seed + 51.0, 0.1 + 0.75 * u_aggregate, 0.14, 0.46);
        float a1 = uPixel * S * af, a2 = a1 * 3.0;
        float m1 = 1.0 - smoothstep(-a1, a1, s1.x);
        float m2 = (1.0 - smoothstep(-a2, a2, s2.x)) * aaw(S * af * 5.0);
        acol = mix(ramp(u_stoneColors, s2.y), ramp(u_stoneColors, s1.y) * mix(0.8, 1.0, smoothstep(0.0, 0.07, -s1.x)), m1);
        acol *= 0.9 + 0.3 * c3 + 0.12 * g;
        am = max(m1, m2);
      }
#endif

      // ---- air holes left against the formwork: dark, sharp-edged, clustered
      float pit = 0.0;
#if HAS_PITS
      {
        float dens = u_pits * (0.3 + 0.7 * smoothstep(-0.25, 0.35, c3 + 0.6 * c1));
        vec2 ir = 0.05 * fbm2(p * 60.0, per * 60.0, u_seed + 12.0, 2, 2.0, 0.5);
        vec2 pa = spots(p * 16.0 + 0.25 * wv + 0.6 * ir, per * 16.0, u_seed + 10.0, 0.7 * dens, 0.05, 0.1 + 0.34 * u_pitSize);
        vec2 pb = spots(p * 46.0 + 1.6 * ir, per * 46.0, u_seed + 11.0, dens, 0.07, 0.14 + 0.3 * u_pitSize);
        float a1 = uPixel * S * 16.0, a2 = uPixel * S * 46.0, wb = aaw(S * 92.0);
        pit = max(1.0 - smoothstep(-a1, a1, pa.x), (1.0 - smoothstep(-a2, a2, pb.x)) * wb);
        h -= 0.24 * max(clamp(-pa.x / 0.08, 0.0, 1.0) * (0.5 + 0.5 * pa.y), 0.6 * clamp(-pb.x / 0.1, 0.0, 1.0) * wb);
      }
#endif

      // ---- cracks: wandering hairlines that open and close along their length
      float crack = 0.0;
#if HAS_CRACKS
      {
        vec2 cq = p * 3.0 + 0.45 * wv + 0.07 * fbm2(p * 10.0, per * 10.0, u_seed + 30.0, 4, 2.0, 0.55);
        vec2 ck = crackNet(cq, per * 3.0, u_seed + 31.0, 0.22 + 0.4 * u_cracks);
        float open = 0.3 + 0.7 * vnoise(p * 5.0 + 3.1, per * 5.0, u_seed + 32.0);
        float cw = (0.001 + 0.0035 * u_cracks * open * (0.35 + 0.65 * ck.y)) * S * 3.0;
        float ca = uPixel * S * 3.0;
        crack = lineCov(ck.x, cw, ca);
        float halo = exp(-ck.x / (5.0 * cw + 2.0 * ca));
        h -= 0.3 * crack + 0.025 * halo;
        x -= 0.07 * halo;
      }
#endif

      // ---- weathering: rain streaks down the wall, grime in the hollows, pale lime runs
      float stain = 0.0;
#if HAS_STAINS
      {
        float sx = fbm(vec2(p.x * 8.0 + 0.6 * wv.x, p.y), vec2(8.0, 1.0) * S, u_seed + 20.0, 4, 2.0, 0.6);
        float run = smoothstep(0.0, 0.5, sx + 0.4 * c1 + 0.9 * u_stains - 0.6);
        float gr = fbm(p * 5.0 + wv, per * 5.0, u_seed + 21.0, 5, 2.0, 0.6);
        float grime = smoothstep(0.0, 0.45, gr - 0.6 * t2 + 0.9 * u_stains - 0.7);
        float lime = smoothstep(0.25, 0.7, fbm(vec2(p.x * 11.0, p.y) + 5.0, vec2(11.0, 1.0) * S, u_seed + 22.0, 3, 2.0, 0.6) + 0.5 * u_stains - 0.2);
        stain = u_stains * max(0.75 * run, grime);
        x += 0.1 * u_stains * lime * (1.0 - stain);
      }
#endif

      vec3 col = ramp(u_colors, x);
      col = mix(col, acol, am);
      col = mix(col, col * vec3(0.62, 0.58, 0.5), stain);
      col *= (1.0 - 0.55 * pit) * (1.0 - 0.85 * crack);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ metal
const METAL_FINISHES = ['brushed', 'scratched', 'spangle', 'hammered', 'tread', 'corrugated'];
const STEEL = [[0, '#565a5f'], [0.5, '#a1a5aa'], [1, '#e8eaec']];

const metal = defineShaderGenerator({
  id: 'metal',
  name: 'Metal',
  kind: 'procedural',
  description: 'Sheet metal finishes: brushed, scratched, galvanised, hammered, tread plate and corrugated.',
  post: { relief: 0.35 },
  params: [
    {
      id: 'finish', label: 'Finish', type: 'select', default: 'brushed',
      options: [
        { value: 'brushed', label: 'Brushed' }, { value: 'scratched', label: 'Scratched' },
        { value: 'spangle', label: 'Galvanised spangle' }, { value: 'hammered', label: 'Hammered' },
        { value: 'tread', label: 'Diamond tread plate' }, { value: 'corrugated', label: 'Corrugated sheet' },
      ],
    },
    { id: 'scale', label: 'Pattern size', type: 'range', min: 1, max: 8, step: 1, default: 4, hint: 'Higher = smaller, denser pattern', show: p => p.finish !== 'brushed' && p.finish !== 'scratched' },
    unit('strength', 'Pattern strength', 0.6),
    unit('grain', 'Fine grain', 0.5),
    { id: 'vertical', label: 'Turn a quarter', type: 'toggle', default: false },
    { type: 'group', label: 'Wear' },
    unit('scratches', 'Scratches', 0.2),
    unit('wear', 'Worn highlights', 0.4),
    unit('dirt', 'Grime', 0.15),
    { type: 'group', label: 'Colour' },
    unit('sheen', 'Sheen', 0.5),
    { id: 'colors', label: 'Metal (dark to light)', type: 'gradient', default: STEEL },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Brushed steel', category: 'Metal', params: { strength: 0.7, grain: 0.6, scratches: 0.1, wear: 0.2, dirt: 0, sheen: 0.6 }, post: { relief: 0.25 } },
    { name: 'Scratched aluminium', category: 'Metal', params: { finish: 'scratched', strength: 0.7, scratches: 0.5, dirt: 0.05, colors: [[0, '#7d8186'], [0.5, '#b9bcc0'], [1, '#f0f1f2']] } },
    { name: 'Galvanised steel', category: 'Metal', params: { finish: 'spangle', strength: 0.7, grain: 0.3, scratches: 0.05, wear: 0, dirt: 0.1, colors: [[0, '#6f7a84'], [0.5, '#a9b3bb'], [1, '#e3e8ec']] }, post: { relief: 0.15 } },
    { name: 'Hammered copper', category: 'Metal', params: { finish: 'hammered', strength: 0.7, grain: 0.3, scratches: 0, wear: 0.5, dirt: 0.2, sheen: 0.7, colors: [[0, '#3a1a0c'], [0.45, '#a85a2c'], [0.8, '#e39a62'], [1, '#ffd9b0']] }, post: { relief: 0.4 } },
    { name: 'Diamond tread plate', category: 'Metal', params: { finish: 'tread', scale: 3, strength: 0.8, grain: 0.6, scratches: 0.35, wear: 0.8, dirt: 0.5 }, post: { relief: 0.85 } },
    { name: 'Corrugated iron', category: 'Metal', params: { finish: 'corrugated', strength: 0.8, grain: 0.4, scratches: 0.1, wear: 0.3, dirt: 0.45, colors: [[0, '#5f676d'], [0.5, '#9aa3a9'], [1, '#d6dcdf']] }, post: { relief: 0.5 } },
  ],
  defines: p => ({ FINISH: indexOf(METAL_FINISHES, p.finish), HAS_SCR: on(p.scratches), HAS_DIRT: on(p.dirt) }),
  glsl: LIB + LIB_SCRATCH + /* glsl */`
    // Brushed grain: streaks along x at every width, exactly periodic. About -1..1.
    float brush(vec2 q, float seed) {
      float s = 0.0, amp = 1.0, fy = 24.0;
      for (int i = 0; i < 8; i++) {
        float fx = floor(1.0 + float(i) * 0.9);
        float w = aaw(fy);
        if (w > 0.0) s += amp * w * pnoise(vec2(q.x * fx, q.y * fy), vec2(fx, fy), seed + float(i) * 3.1);
        amp *= 0.86; fy *= 2.0;
      }
      return s * 0.42;
    }

#if FINISH == 3
    // Hammered dents: the lower envelope of shallow bowls of random width and depth, one per cell.
    // Returns vec3(height, gradient per cell unit).
    vec3 dents(vec2 p, vec2 per, float seed) {
      ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
      vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
      float best = 1e9; vec2 g = vec2(0.0);
      for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        ivec2 o = ivec2(x, y);
        uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
        vec2 q = f - (vec2(o) + 0.15 + 0.7 * vec2(hashf(h), hashf(h2)));
        float k = 1.0 + 1.2 * hashf(h3);
        float v = k * dot(q, q) + 0.25 * hashf(h4);
        if (v < best) { best = v; g = 2.0 * k * q; }
      }
      return vec3(best, g);
    }
#endif

#if FINISH == 4
    // A pointed, lens-shaped stud with its long axis along x: half-length a, half-width b.
    // Returns vec2(approximate signed distance, negative inside; top profile 0..1).
    vec2 lozenge(vec2 l, float a, float b) {
      float u = clamp(l.x / a, -1.0, 1.0);
      float w = b * (1.0 - u * u);
      float sd = max((abs(l.y) - w) / sqrt(1.0 + 4.0 * b * b * u * u / (a * a)), abs(l.x) - a);
      float prof = smoothstep(1.0, 0.45, abs(l.y) / max(w, 1e-4)) * smoothstep(1.0, 0.8, abs(u));
      return vec2(sd, prof);
    }
#endif

    vec4 generate(vec2 uv) {
      bool turn = u_vertical > 0.5;
      vec2 q = turn ? uv.yx : uv;
      vec2 Lq = turn ? vec2(0.5963, -0.4472) : vec2(-0.4472, 0.5963);     // the light, seen from the turned sheet
      float S = floor(u_scale + 0.5);
      float br = brush(q, u_seed + 1.0);
      float fine = grainA(uv, vec2(1.0), 160.0, u_seed + 2.0, 5);
      float cloud = fbm(q * vec2(1.0, 3.0) + 0.5, vec2(1.0, 3.0), u_seed + 3.0, 3, 2.0, 0.5);
      float x = 0.5 + u_grain * (0.1 * br + 0.05 * fine) + u_sheen * 0.2 * cloud;
      float h = 0.5 + u_grain * (0.008 * br + 0.004 * fine);
      float recess = 1.0;          // where grime gathers
      float rub = smoothstep(0.1, 0.6, fbm(q * vec2(2.0, 6.0), vec2(2.0, 6.0), u_seed + 4.0, 3, 2.0, 0.5) + 0.3);    // where it is polished by use

#if FINISH == 0
      x += u_strength * 0.5 * br;
      h += u_strength * 0.02 * br;
#elif FINISH == 1
      {
        x += u_strength * 0.22 * br;
        float dn = 0.5 + 0.5 * u_strength;
        vec2 a1 = scratches(q * 4.0 + 1.3, vec2(4.0), u_seed + 5.0, dn, 0.0, 1.0, 0.004, uPixel * 4.0, 0.0);
        vec2 a2 = scratches(q * 11.0 + 4.1, vec2(11.0), u_seed + 6.0, dn, 0.0, 1.0, 0.007, uPixel * 11.0, 0.0);
        vec2 a3 = scratches(q * 26.0, vec2(26.0), u_seed + 7.0, dn, 0.0, 1.0, 0.012, uPixel * 26.0, 0.0);
        x += 0.4 * (a1.x * (a1.y > 0.4 ? 1.0 : -0.8) + 0.8 * a2.x * (a2.y > 0.4 ? 1.0 : -0.8) + 0.6 * a3.x * (a3.y > 0.5 ? 1.0 : -0.8));
        h -= 0.03 * (a1.x + 0.7 * a2.x + 0.4 * a3.x);
      }
#elif FINISH == 2
      {
        // zinc crystals: every flake catches the light differently and has a feathery grain of its own
        float N = S * 3.0;
        Voronoi v = voronoi(q * N, vec2(N), u_seed + 20.0, 1.0);
        vec2 l = q * N - v.point;
        float a = v.id * PI, r1 = hash11(v.id + 3.0), r2 = hash11(v.id + 7.0);
        vec2 d = vec2(cos(a), sin(a));
        vec2 lc = vec2(dot(l, d), dot(l, vec2(-d.y, d.x)));
        float st = pnoise(vec2(lc.x * 2.5, lc.y * 22.0) + 37.0 * r1, vec2(4096.0), u_seed + 21.0) * aaw(N * 22.0)
                 + 0.6 * pnoise(vec2(lc.x * 5.0, lc.y * 60.0) + 91.0 * r2, vec2(4096.0), u_seed + 22.0) * aaw(N * 60.0);
        float facet = (r1 - 0.5) + 1.1 * lc.x * (r2 - 0.5);
        x += u_strength * (0.62 * facet + 0.2 * st);
        x -= u_strength * 0.1 * lineCov(v.edge, 0.01, uPixel * N);
        h += u_strength * (0.02 * (r1 - 0.5) * smoothstep(0.0, 0.06, v.edge) + 0.004 * st);
        rub = 0.0;
      }
#elif FINISH == 3
      {
        float N = S * 2.0 + 1.0;
        vec3 dn = dents(q * N, vec2(N), u_seed + 20.0);
        float hh = clamp(dn.x, 0.0, 1.0);
        vec3 n = normalize(vec3(-dn.yz * N * 0.03 * (0.4 + u_strength), 1.0));
        vec3 L = vec3(Lq, 0.6667);
        float spec = pow(max(dot(n, normalize(L + vec3(0.0, 0.0, 1.0))), 0.0), 30.0);
        x += 0.36 * (dot(n, L) / 0.6667 - 1.0) + u_sheen * 0.4 * (spec - 0.1);
        h += u_strength * 0.45 * (hh - 0.5);
        recess = 1.6 * (1.0 - hh);
        rub = smoothstep(0.45, 0.85, hh);
      }
#elif FINISH == 4
      {
        // a square lattice turned 45 degrees; studs alternate between its two directions like a basket weave,
        // so every tip points at the middle of its neighbour
        vec2 m = vec2(q.x + q.y, q.y - q.x) * S;
        vec2 ci = floor(m), f = m - ci - 0.5;
        vec2 l = mod(ci.x + ci.y, 2.0) > 0.5 ? f : f.yx;
        vec2 e0 = lozenge(l, 0.74, 0.17);
        vec2 e1 = lozenge(vec2(l.y - 1.0, l.x), 0.74, 0.17);
        vec2 e2 = lozenge(vec2(l.y + 1.0, l.x), 0.74, 0.17);
        float sd = min(e0.x, min(e1.x, e2.x));
        float aa = uPixel * S * 1.4142;
        float top = max(e0.y, max(e1.y, e2.y)) * (1.0 - smoothstep(-aa, aa, sd));
        float ao = exp(-max(sd, 0.0) / 0.1) * (1.0 - top);
        h += u_strength * 0.5 * top - 0.2;
        x += 0.06 * top - 0.1 * ao;
        recess = 0.5 + 1.3 * ao;
        rub = top;
      }
#else
      {
        float ph = TAU * S * 2.0 * q.x;
        float wave = 0.5 + 0.5 * cos(ph);
        x += u_strength * 0.55 * sin(ph) * Lq.x + u_sheen * 0.2 * pow(wave, 8.0) - 0.14 * (1.0 - wave) * (1.0 - wave);
        h += u_strength * 0.6 * wave - 0.3;
        recess = (0.4 + 1.4 * (1.0 - wave)) * (0.6 + 0.8 * smoothstep(-0.3, 0.4, fbm(q * vec2(24.0, 2.0), vec2(24.0, 2.0), u_seed + 14.0, 3, 2.0, 0.6)));
        rub = smoothstep(0.75, 1.0, wave);
      }
#endif

#if HAS_SCR
      {
        vec2 s1 = scratches(q * 3.0 + 0.7, vec2(3.0), u_seed + 8.0, u_scratches, 0.3, 1.0, 0.0035, uPixel * 3.0, 0.15);
        vec2 s2 = scratches(q * 9.0 + 2.9, vec2(9.0), u_seed + 9.0, u_scratches, 0.3, 1.0, 0.006, uPixel * 9.0, 0.1);
        x += 0.28 * (s1.x * (s1.y > 0.35 ? 1.0 : -0.8) + 0.7 * s2.x * (s2.y > 0.35 ? 1.0 : -0.8));
        h -= 0.03 * (s1.x + 0.6 * s2.x);
      }
#endif

      // ---- rubbed bright where it is touched, grimy where it is not
      float wn = fbm(q * 5.0 + 2.2, vec2(5.0), u_seed + 12.0, 4, 2.0, 0.55);
      x += u_wear * rub * (0.16 + 0.12 * wn);
      float dirt = 0.0;
#if HAS_DIRT
      float dn2 = fbm(q * vec2(3.0, 2.0) + 1.7, vec2(3.0, 2.0), u_seed + 13.0, 5, 2.0, 0.6);
      dirt = clamp(u_dirt * recess * smoothstep(-0.45, 0.35, dn2 + 1.2 * u_dirt - 0.6), 0.0, 1.0);
#endif
      vec3 col = ramp(u_colors, x);
      col = mix(col, col * vec3(0.45, 0.4, 0.35), 0.8 * dirt);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// Overlapping strokes of a trowel, brush or hand.
const LIB_STROKES = /* glsl */`
struct Strokes { vec2 q1; float id1; float m1; vec2 q2; float id2; float m2; };
// Three per cell: elliptical patches of half-size 'size' (cell units, at most 0.8 x 0.45), turned to a random
// angle around 'ang' (spread 0..1) and swept in a slight arc. Of those covering the pixel, the one with the
// highest random priority is on top (1) and the next lies under it (2). q = local coordinates (x along the
// stroke), id = random 0..1, m = 1 at the centre falling to 0 at the outline (0 = no stroke here).
Strokes strokes(vec2 p, vec2 per, float seed, float ang, float spread, vec2 size) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  Strokes R = Strokes(vec2(0.0), 0.0, 0.0, vec2(0.0), 0.0, 0.0);
  float pr1 = -1.0, pr2 = -1.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s);
    for (int k = 0; k < 3; k++) {
      h = ihash(h + 0x9e3779b9U);
      uint h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4);
      vec2 d = f - (vec2(o) + vec2(hashf(h), hashf(h2)));
      float a = ang + spread * PI * (hashf(h3) - 0.5), ca = cos(a), sa = sin(a);
      vec2 q = vec2(ca * d.x + sa * d.y, -sa * d.x + ca * d.y);
      q.y += (hashf(h5) - 0.5) * q.x * q.x;
      vec2 e = q / (size * (0.7 + 0.3 * hashf(ihash(h5))));
      float m = 1.0 - dot(e, e);
      float pr = hashf(h4);
      if (m > 0.0) {
        if (pr > pr1) { R.q2 = R.q1; R.id2 = R.id1; R.m2 = R.m1; pr2 = pr1; R.q1 = q; R.id1 = pr; R.m1 = m; pr1 = pr; }
        else if (pr > pr2) { R.q2 = q; R.id2 = pr; R.m2 = m; pr2 = pr; }
      }
    }
  }
  return R;
}
`;

// ------------------------------------------------------------------------------------------------ rust
const RUST_TYPES = ['rust', 'paint', 'verdigris', 'heat'];

const rust = defineShaderGenerator({
  id: 'rust',
  name: 'Rust & patina',
  kind: 'procedural',
  description: 'Corroded metal: pitted rust, paint flaking off a rusty sheet, green copper patina, heat-tinted steel.',
  post: { relief: 0.5 },
  params: [
    {
      id: 'type', label: 'Surface', type: 'select', default: 'rust',
      options: [
        { value: 'rust', label: 'Rusted steel' }, { value: 'paint', label: 'Paint flaking over rust' },
        { value: 'verdigris', label: 'Copper patina' }, { value: 'heat', label: 'Heat tint' },
      ],
    },
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 6, step: 1, default: 2, hint: 'Higher = finer detail' },
    unit('amount', 'Corrosion', 0.8, { hint: 'How much of the metal is covered' }),
    unit('rough', 'Roughness', 0.6),
    unit('pitting', 'Pitting', 0.4),
    unit('streaks', 'Streaks', 0.4, { show: p => p.type !== 'heat' }),
    unit('flake', 'Paint loss', 0.45, { show: p => p.type === 'paint' }),
    unit('chip', 'Flake size', 0.5, { show: p => p.type === 'paint' }),
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Corrosion (dark to light)', type: 'gradient', default: [[0, '#2a140c'], [0.3, '#5c2a12'], [0.6, '#a04f1c'], [0.85, '#c8782c'], [1, '#dea050']] },
    { id: 'metal', label: 'Bare metal', type: 'color', default: '#6f7275' },
    { id: 'paint', label: 'Paint', type: 'color', default: '#4f8a94', show: p => p.type === 'paint' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Rusted steel', category: 'Metal', params: { amount: 0.9, pitting: 0.5, streaks: 0.5 } },
    { name: 'Flaking paint', category: 'Metal', params: { type: 'paint', amount: 1, pitting: 0.3 }, post: { relief: 0.7 } },
    { name: 'Verdigris copper', category: 'Metal', params: { type: 'verdigris', amount: 0.8, rough: 0.4, pitting: 0.15, streaks: 0.7, colors: [[0, '#1c4f47'], [0.45, '#3f9482'], [0.8, '#7fc7b0'], [1, '#c5ecd9']], metal: '#5a3520' }, post: { relief: 0.35 } },
    { name: 'Heat-tinted steel', category: 'Metal', params: { type: 'heat', scale: 1, amount: 0.9, rough: 0.5, pitting: 0, colors: [[0, '#d9d4c4'], [0.2, '#e6c36a'], [0.38, '#b8742c'], [0.52, '#7a3a7a'], [0.68, '#2c3f9a'], [0.84, '#5aa0d0'], [1, '#b9c4c8']], metal: '#c2c5c8' }, post: { relief: 0.15 } },
  ],
  defines: p => ({ TYPE: indexOf(RUST_TYPES, p.type), HAS_PITS: on(p.pitting) }),
  glsl: LIB + LIB_SPOTS + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 per = vec2(S), p = uv * S;
      vec2 wv = fbm2(p * 2.0, per * 2.0, u_seed + 1.0, 3, 2.0, 0.5);
      float c1 = fbm(p * 2.0 + 0.5 * wv, per * 2.0, u_seed + 2.0, 5, 2.0, 0.55);       // where corrosion took hold
      float c2 = fbmA(p * 9.0 + wv, per * 9.0, u_seed + 3.0, 5, 0.62);                  // variegation
      float g = grainA(p, per, 80.0, u_seed + 4.0, 6);
      // streaks along the sheet: the brushed metal, and whatever ran down it
      float br = 0.0, amp = 1.0, fy = 32.0;
      for (int i = 0; i < 6; i++) {
        float w = aaw(fy * S), fx = float(i + 1);
        if (w > 0.0) br += amp * w * pnoise(vec2(p.x * fx, p.y * fy), vec2(fx, fy) * S, u_seed + 6.0 + float(i));
        amp *= 0.85; fy *= 2.0;
      }
      br *= 0.4;
      vec3 metalCol = u_metal * (0.9 + 0.35 * br + 0.06 * g);
      float h = 0.5 + 0.012 * br;
      vec3 col;

#if TYPE == 3
      // a thin oxide film on brushed steel: its colour follows how hot each part got
      float heat = 0.5 + 0.8 * fbm(p + 0.6 * wv, per, u_seed + 7.0, 3, 2.0, 0.45) + 0.04 * c2;
      vec3 film = ramp(u_colors, heat) * (0.8 + 0.9 * br * (0.3 + u_rough) + 0.08 * g);
      col = mix(metalCol, film, u_amount);
      float amt = 0.0;
#else
      float run = fbm(vec2(p.x * 10.0 + 0.8 * wv.x, p.y), vec2(10.0, 1.0) * S, u_seed + 5.0, 4, 2.0, 0.6);
      // how far the corrosion has got: 0 = sound metal, 1 = thick crust
      float amt = smoothstep(-0.45, 0.35, c1 + 0.25 * c2 + 0.35 * u_streaks * run + 1.7 * u_amount - 1.0);
      vec3 wo = worley(p * 26.0 + 2.0 * wv, per * 26.0, u_seed + 8.0, 1.0);
      float bub = (1.0 - smoothstep(0.0, 0.7, wo.x)) * aaw(S * 52.0);                     // blisters
      float t = 0.42 + 0.5 * c2 + 0.22 * (bub - 0.3) + 0.2 * g + 0.25 * c1;
#if TYPE == 2
      t += 0.3 * u_streaks * smoothstep(0.0, 0.5, run) - 0.1;                              // pale runs of washed-down patina
#endif
      vec3 crustCol = ramp(u_colors, t);
      float hc = 0.45 + u_rough * (0.12 * c2 + 0.1 * bub + 0.035 * g);
      col = mix(metalCol, crustCol, amt);
      col *= 1.0 - 0.3 * amt * (1.0 - amt) * 4.0 * (0.5 + 0.5 * u_rough);                 // a dark edge where it creeps outwards
      h = mix(h, hc, amt);
#if TYPE == 1
      {
        // paint lets go flake by flake along its cracks
        float N = floor(mix(16.0, 5.0, u_chip) + 0.5) * S;
        Voronoi v = voronoi(uv * N + 0.2 * wv, vec2(N), u_seed + 10.0, 1.0);
        float fail = fbm(p * 2.0 + 0.4 * wv + 3.7, per * 2.0, u_seed + 11.0, 4, 2.0, 0.5);
        float F = fail + 0.45 * (v.id - 0.5) * smoothstep(0.0, 0.1, v.edge) - 0.22 * (1.0 - smoothstep(0.0, 0.07, v.edge)) + 0.06 * c2;
        float thr = mix(-0.75, 0.35, u_flake);
        float paint = aastep(thr, F);
        float near = smoothstep(0.45, 0.0, F - thr);
        float crk = lineCov(v.edge, 0.012, uPixel * N) * near;
        vec3 pc = u_paint * (0.92 + 0.12 * c2 + 0.1 * c1 + 0.05 * g);
        pc = mix(pc, pc * ramp(u_colors, 0.7) * 1.6, 0.55 * near * smoothstep(-0.2, 0.4, run));   // rust bleeding over the paint
        pc *= 1.0 - 0.5 * crk;
        col = mix(col, pc, paint);
        h = mix(h - 0.06, 0.66 + 0.02 * c2 + 0.01 * g + 0.07 * exp(-max(F - thr, 0.0) / 0.05) - 0.05 * crk, paint);
      }
#endif
#endif

#if HAS_PITS
      {
        vec2 pk = spots(p * 30.0 + 0.5 * wv, per * 30.0, u_seed + 9.0, u_pitting * (0.3 + 0.7 * amt), 0.06, 0.34);
        float pa = uPixel * S * 30.0;
        float pit = 1.0 - smoothstep(-pa, pa, pk.x);
        col = mix(col, col * vec3(0.32, 0.26, 0.22), pit);
        col = mix(col, ramp(u_colors, 0.75), 0.35 * (1.0 - pit) * smoothstep(0.12, 0.0, pk.x) * step(TYPE == 3 ? 2.0 : 0.0, 1.0));
        h -= 0.22 * clamp(-pk.x / 0.1, 0.0, 1.0);
      }
#endif
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ plaster
const PLASTER_FINISHES = ['trowel', 'rough', 'venetian', 'brush'];

const plaster = defineShaderGenerator({
  id: 'plaster',
  name: 'Plaster & stucco',
  kind: 'procedural',
  description: 'Hand-finished walls: trowelled plaster, roughcast stucco, polished Venetian plaster, brushed limewash, peeling paint.',
  post: { relief: 0.5 },
  params: [
    {
      id: 'finish', label: 'Finish', type: 'select', default: 'trowel',
      options: [
        { value: 'trowel', label: 'Trowelled' }, { value: 'rough', label: 'Roughcast' },
        { value: 'venetian', label: 'Venetian polish' }, { value: 'brush', label: 'Brushed limewash' },
      ],
    },
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 6, step: 1, default: 2, hint: 'Higher = smaller strokes and lumps' },
    unit('strength', 'Texture strength', 0.5),
    unit('streaks', 'Tool marks', 0.5, { show: p => p.finish !== 'rough' }),
    unit('clouds', 'Cloudiness', 0.5),
    unit('grain', 'Fine grain', 0.4),
    { type: 'group', label: 'Age' },
    unit('cracks', 'Hairline cracks', 0),
    unit('peel', 'Peeling paint', 0),
    unit('chips', 'Flake size', 0.5, { show: p => p.peel > 0 }),
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Surface (dark to light)', type: 'gradient', default: [[0, '#b3ab9c'], [0.5, '#dbd6ca'], [1, '#f2efe7']] },
    { id: 'under', label: 'Plaster under the paint', type: 'color', default: '#cfc5b3', show: p => p.peel > 0 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Trowelled plaster', category: 'Stone', params: {} },
    { name: 'Roughcast stucco', category: 'Stone', params: { finish: 'rough', strength: 0.8, clouds: 0.3, grain: 0.6, colors: [[0, '#a89f8c'], [0.5, '#d6cdb9'], [1, '#efe8d8']] }, post: { relief: 0.8 } },
    { name: 'Venetian plaster', category: 'Stone', params: { finish: 'venetian', strength: 0.7, clouds: 0.8, grain: 0.15, colors: [[0, '#8f5f33'], [0.5, '#c18f52'], [1, '#e6c58c']] }, post: { relief: 0.1 } },
    { name: 'Limewash', category: 'Stone', params: { finish: 'brush', strength: 0.6, streaks: 0.8, clouds: 0.6, grain: 0.3, colors: [[0, '#b3a492'], [0.5, '#dcd2c3'], [1, '#f4efe6']] }, post: { relief: 0.2 } },
    { name: 'Peeling paint', category: 'Stone', params: { peel: 0.5, cracks: 0.2, colors: [[0, '#6f8f86'], [0.5, '#9dbcb0'], [1, '#c6dcd2']] }, post: { relief: 0.7 } },
  ],
  defines: p => ({ FINISH: indexOf(PLASTER_FINISHES, p.finish), HAS_PEEL: on(p.peel), HAS_CRACKS: on(p.cracks) }),
  glsl: LIB + LIB_CRACKS + LIB_STROKES + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 per = vec2(S), p = uv * S;
      vec2 wv = fbm2(p * 2.0, per * 2.0, u_seed + 1.0, 3, 2.0, 0.5);
      float c1 = fbm(p + 0.3 * wv, per, u_seed + 2.0, 4, 2.0, 0.5);
      float c2 = fbmA(p * 6.0 + 0.8 * wv, per * 6.0, u_seed + 3.0, 5, 0.6);
      float g = grainA(p, per, 110.0, u_seed + 4.0, 6);
      float x = 0.62 + u_clouds * (0.22 * c1 + 0.14 * c2) + u_grain * 0.12 * g;
      float h = 0.55 + u_grain * 0.012 * g;

#if FINISH == 1
      {
        // thrown-on render: lumps on lumps
        float N = S * 14.0;
        vec3 w1 = worley(uv * N + 0.3 * wv, vec2(N), u_seed + 10.0, 1.0);
        vec3 w2 = worley(uv * N * 3.0 + wv, vec2(N * 3.0), u_seed + 11.0, 1.0);
        float b1 = 1.0 - smoothstep(0.0, 0.8, w1.x), b2 = (1.0 - smoothstep(0.0, 0.8, w2.x)) * aaw(N * 6.0);
        float rf = fbmA(uv * N * 2.0, vec2(N * 2.0), u_seed + 12.0, 4, 0.55);
        float lump = 0.55 * b1 * (0.6 + 0.4 * w1.z) + 0.3 * b2 + 0.25 * rf;
        h += u_strength * 0.55 * lump - 0.25;
        x += u_strength * 0.22 * (lump - 0.45);
      }
#else
      {
#if FINISH == 0
        float N = S * 2.0, spread = 1.0, fa = 1.2, fb = 34.0; vec2 sz = vec2(0.8, 0.42);
#elif FINISH == 2
        float N = S * 3.0, spread = 1.0, fa = 2.0, fb = 20.0; vec2 sz = vec2(0.6, 0.45);
#else
        float N = S * 3.0, spread = 0.45, fa = 1.5, fb = 46.0; vec2 sz = vec2(0.8, 0.26);
#endif
        Strokes st = strokes(uv * N + 0.15 * wv, vec2(N), u_seed + 10.0, 0.6, spread, sz);
        float w1 = aaw(N * fb), w2 = aaw(N * fb * 3.0);
        float t1 = pnoise(vec2(st.q1.x * fa, st.q1.y * fb) + 57.0 * st.id1, vec2(4096.0), u_seed + 11.0) * w1
                 + 0.6 * pnoise(vec2(st.q1.x * fa * 2.0, st.q1.y * fb * 3.0) + 23.0 * st.id1, vec2(4096.0), u_seed + 12.0) * w2;
        float t2 = pnoise(vec2(st.q2.x * fa, st.q2.y * fb) + 57.0 * st.id2, vec2(4096.0), u_seed + 11.0) * w1;
        float n1 = fract(st.id1 * 13.7) - 0.5, n2 = fract(st.id2 * 13.7) - 0.5;
#if FINISH == 0
        float a1 = smoothstep(0.0, 0.06, st.m1), a2 = smoothstep(0.0, 0.06, st.m2);
#elif FINISH == 2
        float a1 = smoothstep(0.0, 0.08 + 0.6 * fract(st.id1 * 7.13), st.m1), a2 = smoothstep(0.0, 0.3, st.m2);
#else
        float a1 = smoothstep(0.0, 0.25, st.m1 * (1.0 + 1.5 * t1)), a2 = smoothstep(0.0, 0.25, st.m2 * (1.0 + 1.5 * t2));
#endif
        float tone = mix(n2 * a2, n1, a1), streak = mix(t2 * a2, t1, a1);
#if FINISH == 0
        float ridge = a1 * (1.0 - smoothstep(0.0, 0.14, st.m1));        // plaster pushed up at the edge of the blade
        x += u_strength * (0.1 * tone - 0.05 * ridge) + u_streaks * 0.07 * streak;
        h += u_strength * (0.05 * tone + 0.035 * ridge) + u_streaks * 0.012 * streak;
#elif FINISH == 2
        x += u_strength * 0.3 * tone + u_streaks * 0.06 * streak;
        h += u_strength * 0.01 * tone + u_streaks * 0.004 * streak;
#else
        x += u_strength * 0.2 * tone + u_streaks * 0.16 * streak;
        h += u_streaks * 0.012 * streak;
#endif
      }
#endif

      float crack = 0.0;
#if HAS_CRACKS
      {
        vec2 cq = p * 3.0 + 0.45 * wv + 0.07 * fbm2(p * 12.0, per * 12.0, u_seed + 30.0, 4, 2.0, 0.55);
        vec2 ck = crackNet(cq, per * 3.0, u_seed + 31.0, 0.2 + 0.45 * u_cracks);
        float open = 0.3 + 0.7 * vnoise(p * 5.0 + 3.1, per * 5.0, u_seed + 32.0);
        float cw = (0.0007 + 0.002 * u_cracks * open * (0.35 + 0.65 * ck.y)) * S * 3.0;
        crack = lineCov(ck.x, cw, uPixel * S * 3.0);
        h -= 0.25 * crack;
      }
#endif

      vec3 col = ramp(u_colors, x);
#if HAS_PEEL
      {
        // paint lets go flake by flake along its cracks, showing the dusty plaster underneath
        float N = floor(mix(14.0, 5.0, u_chips) + 0.5) * S;
        Voronoi v = voronoi(uv * N + 0.25 * wv, vec2(N), u_seed + 20.0, 1.0);
        float fail = fbm(p * 2.0 + 0.4 * wv + 3.7, per * 2.0, u_seed + 21.0, 4, 2.0, 0.5);
        float F = fail + 0.45 * (v.id - 0.5) * smoothstep(0.0, 0.1, v.edge) - 0.2 * (1.0 - smoothstep(0.0, 0.07, v.edge)) + 0.06 * c2;
        float thr = mix(-0.7, 0.3, u_peel);
        float paint = aastep(thr, F);
        float crk = lineCov(v.edge, 0.012, uPixel * N) * smoothstep(0.45, 0.0, F - thr);
        vec3 bare = u_under * (0.86 + 0.3 * c2 + 0.22 * g + 0.1 * c1);
        col = mix(bare, col * (1.0 - 0.45 * crk), paint);
        h = mix(h - 0.14 + 0.03 * c2 + 0.02 * g, h + 0.06 * exp(-max(F - thr, 0.0) / 0.05) - 0.04 * crk, paint);
      }
#endif
      col *= 1.0 - 0.8 * crack;
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ leather
const LEATHER_STYLES = ['pebbled', 'fine', 'suede', 'croc'];
const LEATHER_DETAILS = ['none', 'seam', 'quilt'];

const leather = defineShaderGenerator({
  id: 'leather',
  name: 'Leather',
  kind: 'procedural',
  description: 'Leather hides: pebbled and fine grain, suede, crocodile scales, with wrinkles, pores, scuffs, a stitched seam or quilted diamonds.',
  post: { relief: 0.55 },
  params: [
    {
      id: 'style', label: 'Hide', type: 'select', default: 'pebbled',
      options: [
        { value: 'pebbled', label: 'Pebbled grain' }, { value: 'fine', label: 'Fine grain' },
        { value: 'suede', label: 'Suede' }, { value: 'croc', label: 'Crocodile scales' },
      ],
    },
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 4, step: 1, default: 2, hint: 'Higher = finer grain, as if seen from further away' },
    unit('depth', 'Grain depth', 0.6, { show: p => p.style !== 'suede' }),
    unit('creases', 'Creases between cells', 0.6, { show: p => p.style !== 'suede' }),
    unit('pores', 'Pores', 0.4, { show: p => p.style === 'pebbled' || p.style === 'fine' }),
    unit('wrinkles', 'Wrinkles', 0.35),
    unit('sheen', 'Sheen', 0.4, { show: p => p.style !== 'suede' }),
    unit('wear', 'Scuffs and wear', 0.2),
    { type: 'group', label: 'Stitching' },
    {
      id: 'detail', label: 'Construction', type: 'select', default: 'none',
      options: [{ value: 'none', label: 'Plain hide' }, { value: 'seam', label: 'Stitched seam' }, { value: 'quilt', label: 'Quilted diamonds' }],
    },
    { id: 'panel', label: 'Diamonds across', type: 'range', min: 2, max: 8, step: 1, default: 4, show: p => p.detail === 'quilt' },
    { id: 'thread', label: 'Thread', type: 'color', default: '#cdb98a', show: p => p.detail === 'seam' },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Leather (dark to light)', type: 'gradient', default: [[0, '#32190b'], [0.4, '#7c4a22'], [0.75, '#b07a44'], [1, '#d8ad76']] },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Tan saddle leather', category: 'Paper & Leather', params: { style: 'fine', depth: 0.5, creases: 0.45, pores: 0.5, wrinkles: 0.3, sheen: 0.5, wear: 0.3 } },
    { name: 'Black pebbled leather', category: 'Paper & Leather', params: { style: 'pebbled', scale: 2, depth: 0.7, creases: 0.7, pores: 0.25, wrinkles: 0.2, sheen: 0.9, wear: 0.08, colors: [[0, '#040404'], [0.4, '#222120'], [0.75, '#4c4a47'], [1, '#8d8a85']] } },
    { name: 'Quilted oxblood leather', category: 'Paper & Leather', params: { style: 'fine', detail: 'quilt', panel: 4, depth: 0.45, wrinkles: 0.2, sheen: 0.7, wear: 0.05, colors: [[0, '#1c0507'], [0.4, '#5a1118'], [0.75, '#8c2230'], [1, '#c4505a']] } },
    { name: 'Brown suede', category: 'Paper & Leather', params: { style: 'suede', wrinkles: 0.15, wear: 0.15, colors: [[0, '#2a1a10'], [0.45, '#6b4a30'], [0.8, '#9a7452'], [1, '#c3a07c']] }, post: { relief: 0.2 } },
    { name: 'Crocodile leather', category: 'Paper & Leather', params: { style: 'croc', scale: 2, depth: 0.8, creases: 0.7, wrinkles: 0.1, sheen: 0.6, wear: 0.1, colors: [[0, '#0e0b05'], [0.4, '#3d2a12'], [0.75, '#6e4a22'], [1, '#a47a44']] }, post: { relief: 0.7 } },
    { name: 'Stitched leather seam', category: 'Paper & Leather', params: { style: 'pebbled', scale: 2, detail: 'seam', depth: 0.5, creases: 0.5, pores: 0.2, wrinkles: 0.25, sheen: 0.45, wear: 0.15, colors: [[0, '#2a1a12'], [0.45, '#5e3d28'], [0.8, '#8c6244'], [1, '#b98c68']] } },
  ],
  defines: p => ({
    STYLE: indexOf(LEATHER_STYLES, p.style), DETAIL: indexOf(LEATHER_DETAILS, p.detail),
    HAS_WEAR: on(p.wear), HAS_PORES: on(p.pores),
  }),
  glsl: LIB + LIB_SPOTS + LIB_SCRATCH + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 per = vec2(S), p = uv * S;
      vec2 wv = fbm2(p * 2.0, per * 2.0, u_seed + 1.0, 3, 2.0, 0.5);
      float c1 = fbm(p * 2.0 + 0.5 * wv, per * 2.0, u_seed + 2.0, 4, 2.0, 0.5);       // dye and thickness drift
      float c2 = fbmA(p * 10.0 + wv, per * 10.0, u_seed + 3.0, 4, 0.6);
      float g = grainA(p, per, 120.0, u_seed + 4.0, 4);
      float x = 0.52 + 0.14 * c1 + 0.05 * c2;
      float h = 0.5;
      float top = 0.5;         // 1 on the crowns of the grain, where the gloss sits
      float crease = 0.0, pore = 0.0;

#if STYLE <= 1
      {
        // grain: irregular cells separated by creases, each a little dome
#if STYLE == 0
        float N = 12.0 * S;
#else
        float N = 26.0 * S;
#endif
        vec2 pw = uv * N + 0.45 * wv;
        Voronoi v = voronoi(pw, vec2(N), u_seed + 10.0, 1.0);
        float dome = 1.0 - pow(1.0 - clamp(v.edge / 0.5, 0.0, 1.0), 2.0);
        float rim = (1.0 - clamp(v.edge / 0.5, 0.0, 1.0)); rim *= rim;
        float cd = 0.55 + 0.45 * hash11(v.id * 17.0 + 3.0);
        crease = (1.0 - smoothstep(0.0, 0.04 + 0.06 * u_creases, v.edge)) * cd * aaw(N);
        // a finer second network inside the cells: the grain is never one size
        Voronoi v2 = voronoi(uv * N * 3.0 + 0.5 * wv + 7.0, vec2(N * 3.0), u_seed + 11.0, 1.0);
        float cr2 = (1.0 - smoothstep(0.0, 0.1, v2.edge)) * aaw(N * 3.0) * (0.15 + 0.3 * u_creases);
        float tilt = dot(pw - v.point, vec2(-0.5, 0.85));
        top = dome * dome;
        h += u_depth * (0.24 * dome - 0.2 * crease - 0.06 * cr2);
        x += 0.035 * (v.id - 0.5) + u_depth * (0.2 * tilt * (1.0 - dome * dome) - 0.18 * rim) - 0.1 * cr2;
        x += 0.04 * g;
      }
#elif STYLE == 2
      {
        // nap: tiny fibres brushed in two directions, patches that catch the light differently
        float dn = fbm(p * 3.0 + 0.5 * wv, per * 3.0, u_seed + 10.0, 3, 2.0, 0.5);
        float sx = pnoise(vec2(p.x * 24.0, p.y * 150.0), vec2(24.0, 150.0) * S, u_seed + 11.0) * aaw(150.0 * S);
        float sy = pnoise(vec2(p.x * 150.0, p.y * 24.0), vec2(150.0, 24.0) * S, u_seed + 12.0) * aaw(150.0 * S);
        float nap = mix(sx, sy, smoothstep(-0.15, 0.15, dn));
        float fz = grainA(p, per, 180.0, u_seed + 13.0, 5);
        x += 0.16 * dn + 0.26 * nap + 0.3 * fz + 0.06 * c2;
        h += 0.03 * fz + 0.015 * nap + 0.03 * c2;
        top = 0.0;
      }
#else
      {
        // overlapping rows of plates, each domed and pitted with a sensory pore
        float C = 5.0 * S, R = 6.0 * S;
        float ry = uv.y * R + 0.35 * wv.y;
        float row = floor(ry);
        float xx = uv.x * C + 0.45 * wv.x + 0.3 * sin(TAU * row / R * 3.0);
        vec2 f = vec2(fract(xx), fract(ry));
        vec2 id = vec2(floor(xx), row);
        float r = cellRand(id, vec2(C, R), u_seed + 12.0);
        float ex = min(f.x, 1.0 - f.x) * R / C, ey = min(f.y, 1.0 - f.y);
        float e = smin(ex, ey, 0.4);
        float bulge = smoothstep(0.0, 0.5, e);
        float cw = 0.05 + 0.1 * u_creases;
        crease = (1.0 - smoothstep(0.0, cw, e)) * aaw(R * 2.0);
        vec2 dp = (f - vec2(0.5 + 0.3 * (r - 0.5), 0.78)) * vec2(R / C, 1.0);
        pore = (1.0 - smoothstep(0.03, 0.06, length(dp))) * aaw(R * 25.0);
        float ripple = fbmA(p * 22.0, per * 22.0, u_seed + 14.0, 3, 0.6);
        top = bulge * bulge;
        h += u_depth * (0.3 * pow(bulge, 0.7) - 0.28 * crease + 0.02 * ripple) - 0.2 * pore;
        x += 0.16 * (r - 0.5) + 0.2 * (bulge - 0.5) + 0.1 * (0.5 - f.y) * (1.0 - bulge) + 0.07 * ripple + 0.05 * g;
      }
#endif

      // ---- wrinkles: soft folds and sharp creases, cutting across the grain
      float wr = fbm(p * 3.0 + 0.6 * wv, per * 3.0, u_seed + 20.0, 4, 2.0, 0.5);
      float wl = 1.0 - smoothstep(0.0, 0.035 + 0.05 * u_wrinkles, abs(wr));
      h += u_wrinkles * (0.22 * wr - 0.2 * wl);
      x += u_wrinkles * (0.22 * wr - 0.28 * wl);
      crease = max(crease, wl * u_wrinkles);

#if HAS_PORES && STYLE <= 1
      {
        float F = 40.0 * S;
        vec2 pk = spots(p * 40.0 + 0.4 * wv, per * 40.0, u_seed + 21.0, 0.55 * u_pores, 0.08, 0.26);
        float pa = uPixel * F;
        pore = max(pore, (1.0 - smoothstep(-pa, pa, pk.x)) * aaw(F * 2.0));
        h -= 0.1 * clamp(-pk.x / 0.12, 0.0, 1.0);
      }
#endif

      // ---- gloss on the crowns, rubbed pale where it is handled
      x += u_sheen * 0.24 * top * (0.55 + 0.45 * c1 + 0.3 * wr);
#if HAS_WEAR
      {
        float sc = smoothstep(0.0, 0.5, fbm(p * 5.0 + 0.8 * wv, per * 5.0, u_seed + 30.0, 4, 2.0, 0.6) + 1.2 * u_wear - 0.55);
        vec2 s1 = scratches(p * 5.0 + 0.7, per * 5.0, u_seed + 31.0, u_wear, 0.4, 1.0, 0.004, uPixel * S * 5.0, 0.2);
        x += 0.3 * u_wear * sc * (0.35 + 0.65 * top) + 0.28 * s1.x * (s1.y > 0.4 ? 1.0 : -0.7);
        h -= 0.025 * s1.x;
      }
#endif

      vec3 thread = vec3(0.0); float tm = 0.0;
#if DETAIL == 1
      {
        // a seam: the hide folds into a groove with a saddle stitch row each side
        float dy = tileDelta(vec2(0.0, uv.y), vec2(0.0, 0.5)).y;
        float ady = abs(dy);
        float groove = exp(-(ady / 0.016) * (ady / 0.016));
        // the two panels roll down into the join: lit on the upper lip, shaded on the lower
        float lip = (1.0 - smoothstep(0.012, 0.06, ady)) * sign(dy);
        h -= 0.35 * groove - 0.06 * (1.0 - smoothstep(0.0, 0.1, ady));
        x -= 0.45 * groove - 0.08 * lip;
        crease = max(crease, 0.8 * groove);
        float K = 14.0, aa = uPixel;
        float lx = (fract(uv.x * K) - 0.5) / K;
        for (int k = 0; k < 2; k++) {
          float yo = k == 0 ? -0.034 : 0.034;
          float ly = (dy - yo - 0.45 * lx) / 1.0966;
          float sd = length(vec2(max(abs(lx) - 0.0225, 0.0), ly)) - 0.0055;
          float cov = 1.0 - smoothstep(-aa, aa, sd);
          float ty = clamp(ly / 0.0055, -1.0, 1.0);
          float shade = (0.65 + 0.4 * (1.0 - ty * ty)) * (0.92 + 0.08 * sin(lx * TAU * K * 6.0 + ty * 3.0));
          float ring = (1.0 - smoothstep(0.0, 0.007, sd)) * (1.0 - cov);
          x -= 0.22 * ring; h -= 0.1 * ring;
          if (cov > tm) { tm = cov; thread = u_thread * shade; }
          h = mix(h, 0.72 + 0.08 * (1.0 - ty * ty), cov);
        }
      }
#elif DETAIL == 2
      {
        float Q = floor(u_panel + 0.5);
        vec2 m = vec2(uv.x + uv.y, uv.x - uv.y) * Q;
        vec2 f = fract(m);
        float bx = 4.0 * f.x * (1.0 - f.x), by = 4.0 * f.y * (1.0 - f.y);
        float puff = sqrt(max(bx * by, 1e-3));
        float e = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
        float dpy = clamp(0.5 / puff * bx * 4.0 * (1.0 - 2.0 * f.y), -3.0, 3.0) / 3.0 * smoothstep(0.0, 0.2, e);
        float seam = 1.0 - smoothstep(0.0, 0.05, e);
        float bc = length(f - floor(f + 0.5));
        float btn = 1.0 - smoothstep(0.07, 0.15, bc);
        h += 0.34 * (puff - 0.6) - 0.22 * btn;
        x += 0.14 * (puff - 0.7) + 0.22 * dpy - 0.35 * seam - 0.25 * btn;
        crease = max(crease, 0.6 * seam);
      }
#endif

      vec3 col = ramp(u_colors, clamp(x, 0.0, 1.0));
      col *= 1.0 - 0.5 * crease * (0.35 + 0.65 * u_creases);
      col *= 1.0 - 0.55 * pore;
      col = mix(col, thread, tm);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ paper
const PAPER_TYPES = ['plain', 'laid', 'watercolour', 'kraft', 'crumpled', 'parchment', 'corrugated'];
const PAPER_WHITE = [[0, '#c9c2b2'], [0.55, '#ece7da'], [1, '#faf7ee']];

const paper = defineShaderGenerator({
  id: 'paper',
  name: 'Paper & card',
  kind: 'procedural',
  description: 'Paper in many forms: fibre paper, laid paper with wire lines, watercolour paper, kraft, crumpled sheets, stained parchment and corrugated cardboard.',
  post: { relief: 0.35 },
  params: [
    {
      id: 'type', label: 'Paper', type: 'select', default: 'plain',
      options: [
        { value: 'plain', label: 'Fibre paper / card' }, { value: 'laid', label: 'Laid paper' },
        { value: 'watercolour', label: 'Watercolour paper' }, { value: 'kraft', label: 'Kraft paper' },
        { value: 'crumpled', label: 'Crumpled paper' }, { value: 'parchment', label: 'Parchment' },
        { value: 'corrugated', label: 'Corrugated cardboard' },
      ],
    },
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 4, step: 1, default: 2, hint: 'Higher = finer detail, as if seen from further away' },
    unit('fibres', 'Fibres', 0.5),
    unit('tooth', 'Surface grain', 0.55, { show: p => p.type === 'watercolour' || p.type === 'plain' || p.type === 'kraft' }),
    unit('creases', 'Crumpling', 0.7, { show: p => p.type === 'crumpled' }),
    { id: 'flutes', label: 'Flutes across', type: 'range', min: 4, max: 32, step: 1, default: 12, show: p => p.type === 'corrugated' },
    unit('flecks', 'Flecks', 0.25, { show: p => p.type === 'kraft' || p.type === 'plain' || p.type === 'watercolour' }),
    unit('stains', 'Stains and age', 0.15),
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Paper (dark to light)', type: 'gradient', default: PAPER_WHITE },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Watercolour paper', category: 'Paper & Leather', params: { type: 'watercolour', tooth: 0.7, fibres: 0.3, flecks: 0.1, stains: 0.05 }, post: { relief: 0.55 } },
    { name: 'Cream laid paper', category: 'Paper & Leather', params: { type: 'laid', fibres: 0.5, stains: 0.12, colors: [[0, '#c9bd9f'], [0.55, '#e9dfc6'], [1, '#f8f1de']] }, post: { relief: 0.25 } },
    { name: 'Kraft paper', category: 'Paper & Leather', params: { type: 'kraft', fibres: 0.75, tooth: 0.5, flecks: 0.35, stains: 0.1, colors: [[0, '#6e4c2a'], [0.5, '#a97f4f'], [1, '#d2ac78']] } },
    { name: 'Crumpled paper', category: 'Paper & Leather', params: { type: 'crumpled', creases: 0.8, fibres: 0.3, stains: 0 }, post: { relief: 0.7 } },
    { name: 'Aged parchment', category: 'Paper & Leather', params: { type: 'parchment', scale: 2, fibres: 0.4, stains: 0.7, colors: [[0, '#6f4c24'], [0.4, '#b4894c'], [0.75, '#dcbf86'], [1, '#f1deaa']] }, post: { relief: 0.3 } },
    { name: 'Corrugated cardboard', category: 'Paper & Leather', params: { type: 'corrugated', flutes: 12, fibres: 0.8, flecks: 0.3, stains: 0.15, colors: [[0, '#6b4b2b'], [0.5, '#a67f52'], [1, '#cfaa7c']] }, post: { relief: 0.55 } },
  ],
  defines: p => ({ TYPE: indexOf(PAPER_TYPES, p.type), HAS_FIB: on(p.fibres), HAS_STAIN: on(p.stains), HAS_FLECK: p.flecks > 0 && (p.type === 'kraft' || p.type === 'plain' || p.type === 'watercolour') ? 1 : 0 }),
  glsl: LIB + LIB_SPOTS + LIB_SCRATCH + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 per = vec2(S), p = uv * S;
      vec2 wv = fbm2(p * 2.0, per * 2.0, u_seed + 1.0, 3, 2.0, 0.5);
      float c1 = fbm(p * 3.0 + 0.4 * wv, per * 3.0, u_seed + 2.0, 4, 2.0, 0.5);        // how evenly the pulp settled
      float c2 = fbmA(p * 14.0 + wv, per * 14.0, u_seed + 3.0, 4, 0.6);
      float g = grainA(p, per, 90.0, u_seed + 4.0, 5);
      float x = 0.62 + 0.09 * c1 + 0.04 * c2 + 0.05 * g;
      float h = 0.5 + 0.012 * g;

#if HAS_FIB
      {
#if TYPE == 3
        float fk = 1.7;
#else
        float fk = 1.0;
#endif
        vec2 f1 = scratches(p * 9.0, per * 9.0, u_seed + 5.0, 0.35 + 0.6 * u_fibres, 0.0, 1.0, 0.03, uPixel * S * 9.0, 0.5);
        vec2 f2 = scratches(p * 22.0 + 0.3, per * 22.0, u_seed + 6.0, 0.4 + 0.6 * u_fibres, 0.0, 1.0, 0.03, uPixel * S * 22.0, 0.5);
        float fa = f1.x * (f1.y > 0.45 ? 1.0 : -0.8) + 0.7 * f2.x * (f2.y > 0.45 ? 1.0 : -0.8);
        x += u_fibres * fk * 0.2 * fa;
        h += u_fibres * fk * 0.025 * (f1.x + 0.7 * f2.x);
      }
#endif

#if TYPE == 0 || TYPE == 3
      {
        // fine tooth of pressed pulp
        float tg = grainA(p, per, 140.0, u_seed + 7.0, 4);
        x += u_tooth * 0.08 * tg; h += u_tooth * 0.03 * tg;
#if TYPE == 3
        float sk = pnoise(vec2(p.x * 3.0, p.y * 70.0), vec2(3.0, 70.0) * S, u_seed + 8.0) * aaw(70.0 * S);
        x += 0.07 * sk; h += 0.012 * sk;
#endif
      }
#elif TYPE == 1
      {
        // wire lines of the mould: fine and close in one direction, widely spaced chain lines across them
        float L = 18.0 * S, Ch = 2.0 * S;
        float wl = cos(TAU * (uv.y * L + 0.35 * c2));
        float laid = wl * aaw(L) * (0.7 + 0.5 * c1);
        float d = abs(fract(uv.x * Ch + 0.5 + 0.01 * wv.y) - 0.5) / Ch;
        float chain = lineCov(d, 0.0022, uPixel) * (0.6 + 0.4 * c2);
        x += 0.2 * laid + 0.3 * chain;
        h += 0.02 * laid - 0.02 * chain;
      }
#elif TYPE == 2
      {
        // cold-pressed tooth: soft pillows lit from the top left
        float N = 30.0 * S;
        vec2 pw = uv * N + 0.6 * wv;
        Voronoi v = voronoi(pw, vec2(N), u_seed + 10.0, 1.0);
        float dome = 1.0 - pow(1.0 - clamp(v.edge / 0.5, 0.0, 1.0), 2.0);
        float rf = fbmA(p * 40.0 + wv, per * 40.0, u_seed + 11.0, 4, 0.6);
        float tilt = dot(pw - v.point, vec2(-0.5, 0.85));
        float t = (0.6 * dome + 0.4 * rf) * aaw(N * 1.5) + 0.3 * rf * (1.0 - aaw(N * 1.5));
        x += u_tooth * (0.22 * (t - 0.4) + 0.14 * tilt * (1.0 - dome) * aaw(N * 1.5));
        h += u_tooth * 0.34 * (t - 0.4);
      }
#elif TYPE == 4
      {
        // crumpled: flat facets at random angles meeting along sharp creases, at three sizes
        float N1 = 3.0 * S, N2 = 7.0 * S;
        vec2 pw1 = uv * N1 + 0.15 * wv, pw2 = uv * N2 + 0.25 * wv + 3.3;
        Voronoi v1 = voronoi(pw1, vec2(N1), u_seed + 10.0, 1.0);
        Voronoi v2 = voronoi(pw2, vec2(N2), u_seed + 11.0, 1.0);
        vec2 t1 = vec2(hash11(v1.id * 91.7 + 1.0), hash11(v1.id * 57.3 + 5.0)) - 0.5;
        vec2 t2 = vec2(hash11(v2.id * 91.7 + 2.0), hash11(v2.id * 57.3 + 7.0)) - 0.5;
        vec2 L = vec2(-0.55, 0.83);
        float l1 = 1.0 - smoothstep(0.0, 0.03, v1.edge), l2 = (1.0 - smoothstep(0.0, 0.04, v2.edge)) * aaw(N2 * 2.0);
        float rd = ridged(p * 6.0 + wv, per * 6.0, u_seed + 12.0, 3, 2.0, 0.5);
        x += u_creases * (0.5 * dot(t1, L) + 0.32 * dot(t2, L) * aaw(N2) - 0.1 * l1 - 0.07 * l2 + 0.14 * (rd - 0.5));
        h += u_creases * (0.4 * dot(t1, pw1 - v1.point) + 0.15 * dot(t2, pw2 - v2.point) * aaw(N2) - 0.1 * l1 - 0.05 * l2 + 0.08 * rd);
      }
#elif TYPE == 5
      {
        float pm = fbm(p * 5.0 + wv, per * 5.0, u_seed + 10.0, 5, 2.0, 0.6);
        x += 0.1 * c1 + 0.1 * pm + 0.06 * c2;
        h += 0.04 * c1 + 0.02 * pm;
      }
#else
      {
        float Fr = floor(u_flutes + 0.5);
        float ph = TAU * Fr * (uv.x + 0.004 * wv.x);
        float wave = 0.5 + 0.5 * cos(ph);
        float fr = cellRand(vec2(floor(uv.x * Fr), 0.0), vec2(Fr, 1.0), u_seed + 9.0);
        float dent = fbm(vec2(p.x * 3.0, p.y * 1.0) + 0.5 * wv, vec2(3.0, 1.0) * S, u_seed + 15.0, 3, 2.0, 0.5);
        float sk = pnoise(vec2(p.x * 2.0, p.y * 40.0), vec2(2.0, 40.0) * S, u_seed + 8.0) * aaw(40.0 * S);
        x += -0.3 * sin(ph) * (0.75 + 0.5 * fr) + 0.08 * (wave - 0.5) - 0.14 * (1.0 - wave) * (1.0 - wave) + 0.12 * dent + 0.06 * (fr - 0.5) + 0.06 * sk;
        h = 0.3 + (0.3 + 0.1 * dent) * wave * (0.8 + 0.4 * fr) + 0.01 * g + 0.01 * sk;
      }
#endif

      float stain = 0.0, ring = 0.0;
#if HAS_STAIN
      {
        // blotches of damp, each with a darker tide-line where it dried
        float sf = fbm(p * 2.0 + 0.8 * wv + 3.1, per * 2.0, u_seed + 20.0, 4, 2.0, 0.55);
        float thr = 0.35 - 0.75 * u_stains;
        stain = smoothstep(thr, thr + 0.7, sf) * u_stains;
        ring = (1.0 - smoothstep(0.0, 0.04, abs(sf - thr - 0.06))) * smoothstep(0.0, 0.2, u_stains);
        x -= 0.1 * stain + 0.1 * ring;
      }
#endif
      float fleck = 0.0;
#if HAS_FLECK
      {
        vec2 sp = spots(p * 28.0, per * 28.0, u_seed + 25.0, 0.5 * u_flecks, 0.05, 0.22);
        float pa = uPixel * S * 28.0;
        fleck = (1.0 - smoothstep(-pa, pa, sp.x)) * aaw(S * 56.0);
        h -= 0.04 * fleck;
      }
#endif
      vec3 col = ramp(u_colors, clamp(x, 0.0, 1.0));
      col = mix(col, col * vec3(0.8, 0.64, 0.42), 0.9 * stain * (1.0 - 0.3 * ring));
      col = mix(col, col * vec3(0.55, 0.45, 0.36), fleck);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ asphalt
const ASPHALT_TYPES = ['asphalt', 'chip', 'rubber'];
const ASPHALT_LINES = ['none', 'white', 'yellow', 'double', 'dashed'];

const asphalt = defineShaderGenerator({
  id: 'asphalt',
  name: 'Asphalt & tarmac',
  kind: 'procedural',
  description: 'Road surfaces: fresh and weathered asphalt, chip-seal gravel in tar, rubber crumb. Cracks, tar patches and a painted line.',
  post: { relief: 0.6 },
  params: [
    {
      id: 'type', label: 'Surface', type: 'select', default: 'asphalt',
      options: [{ value: 'asphalt', label: 'Asphalt' }, { value: 'chip', label: 'Chip seal (gravel in tar)' }, { value: 'rubber', label: 'Rubber crumb' }],
    },
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 4, step: 1, default: 2, hint: 'Higher = finer stones, as if seen from further away' },
    unit('aggregate', 'Stone amount', 0.8),
    unit('stoneSize', 'Stone size', 0.45),
    unit('age', 'Age and wear', 0.4, { hint: 'Fresh = glossy black binder. Worn = grey, stones standing out' }),
    { type: 'group', label: 'Damage and markings' },
    unit('cracks', 'Cracks', 0.15),
    unit('patches', 'Tar patches', 0.15),
    {
      id: 'line', label: 'Painted line', type: 'select', default: 'none',
      options: [
        { value: 'none', label: 'None' }, { value: 'white', label: 'White line' }, { value: 'yellow', label: 'Yellow line' },
        { value: 'double', label: 'Double yellow' }, { value: 'dashed', label: 'Dashed white' },
      ],
    },
    unit('lineWidth', 'Line width', 0.12, { min: 0.04, max: 0.3, show: p => p.line !== 'none' }),
    unit('lineWear', 'Paint wear', 0.45, { show: p => p.line !== 'none' }),
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Binder (dark to light)', type: 'gradient', default: [[0, '#0c0c0d'], [0.5, '#262628'], [1, '#4b4b4d']] },
    { id: 'stoneColors', label: 'Stones', type: 'gradient', default: [[0, '#2c2c2e'], [0.3, '#58575a'], [0.6, '#85817c'], [0.85, '#a39a8d'], [1, '#c9c2b4']] },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Fresh asphalt', category: 'Ground', params: { age: 0.15, aggregate: 0.85, cracks: 0, patches: 0 } },
    { name: 'Worn road asphalt', category: 'Ground', params: { age: 0.85, aggregate: 0.9, cracks: 0.45, patches: 0.3, colors: [[0, '#1c1c1d'], [0.5, '#434345'], [1, '#76767a']] } },
    { name: 'Cracked tarmac', category: 'Ground', params: { age: 0.65, cracks: 0.95, patches: 0.15, colors: [[0, '#171718'], [0.5, '#39393b'], [1, '#686869']] } },
    { name: 'Road with white line', category: 'Ground', params: { age: 0.55, cracks: 0.1, patches: 0.1, line: 'white', lineWidth: 0.14, lineWear: 0.5 } },
    { name: 'Chip-seal gravel road', category: 'Ground', params: { type: 'chip', scale: 2, aggregate: 0.85, stoneSize: 0.5, age: 0.45, cracks: 0, patches: 0, stoneColors: [[0, '#4a443d'], [0.3, '#7a6f60'], [0.6, '#a29479'], [0.85, '#b9a98a'], [1, '#d6cbb4']] }, post: { relief: 0.8 } },
    { name: 'Red rubber surfacing', category: 'Ground', params: { type: 'rubber', age: 0.3, aggregate: 1, stoneSize: 0.5, cracks: 0, patches: 0, colors: [[0, '#2a0f0c'], [0.5, '#5a2219'], [1, '#86372a']], stoneColors: [[0, '#7a2318'], [0.35, '#b23a28'], [0.6, '#c8492f'], [0.85, '#9a3424'], [1, '#3a3a3c']] }, post: { relief: 0.5 } },
  ],
  defines: p => ({ TYPE: indexOf(ASPHALT_TYPES, p.type), LINE: indexOf(ASPHALT_LINES, p.line), HAS_CRACKS: on(p.cracks), HAS_PATCH: on(p.patches) }),
  glsl: LIB + LIB_CRACKS + LIB_STONES + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 per = vec2(S), p = uv * S;
      vec2 wv = fbm2(p * 2.0, per * 2.0, u_seed + 1.0, 3, 2.0, 0.5);
      float c1 = fbm(p * 2.0 + 0.4 * wv, per * 2.0, u_seed + 2.0, 4, 2.0, 0.5);
      float c2 = fbmA(p * 9.0 + wv, per * 9.0, u_seed + 3.0, 4, 0.6);
      float g = grainA(p, per, 100.0, u_seed + 4.0, 6);

      // ---- tar patches: smoother, darker, covering the stones
      float tarp = 0.0;
#if HAS_PATCH
      {
        float pt = fbm(p * 2.0 + 0.6 * wv + 9.0, per * 2.0, u_seed + 40.0, 4, 2.0, 0.5);
        float thr = 0.5 - 0.9 * u_patches;
        tarp = smoothstep(thr, thr + 0.025, pt);
      }
#endif

      // ---- stones
#if TYPE == 0
      float af = floor(mix(26.0, 9.0, u_stoneSize) + 0.5);
#elif TYPE == 1
      float af = floor(mix(11.0, 4.0, u_stoneSize) + 0.5);
#else
      float af = floor(mix(40.0, 14.0, u_stoneSize) + 0.5);
#endif
      float dens = 0.25 + 0.75 * u_aggregate;
#if TYPE == 0
      vec3 s1 = stones(p * af + 0.12 * wv, per * af, u_seed + 10.0, dens, 0.2, 0.5);
#else
      // chippings and crumb are packed shoulder to shoulder
      vec3 s1 = stones(p * af + 0.12 * wv, per * af, u_seed + 10.0, dens, 0.34, 0.56);
#endif
      vec3 s2 = stones(p * af * 3.0 + 7.3, per * af * 3.0, u_seed + 11.0, min(1.0, dens + 0.1), 0.18, 0.5);
      float a1 = uPixel * S * af, a2 = a1 * 3.0;
      float m1 = (1.0 - smoothstep(-a1, a1, s1.x)) * (1.0 - 0.92 * tarp);
      float m2 = (1.0 - smoothstep(-a2, a2, s2.x)) * aaw(S * af * 5.0) * (1.0 - 0.92 * tarp);
      float in1 = clamp(-s1.x / 0.22, 0.0, 1.0), in2 = clamp(-s2.x / 0.22, 0.0, 1.0);

      // binder: black when fresh, bleaching grey as it ages and the surface wears
      float xb = 0.28 + 0.4 * u_age + 0.1 * c1 + 0.1 * g + 0.05 * c2;
#if TYPE == 2
      xb = 0.45 + 0.1 * c1 + 0.1 * g;
#endif
      xb -= 0.18 * tarp;
      vec3 binder = ramp(u_colors, clamp(xb, 0.0, 1.0));
      float expose = mix(0.4, 1.0, u_age);
#if TYPE == 2
      expose = 1.0;
#endif
      vec3 sc1 = ramp(u_stoneColors, s1.y), sc2 = ramp(u_stoneColors, s2.y);
      float fz = 1.0 + 0.35 * g;
      sc1 = mix(binder, sc1, expose) * fz * (0.7 + 0.4 * in1 + 0.15 * c2);
      sc2 = mix(binder, sc2, expose * 0.9) * fz * (0.65 + 0.4 * in2);
      vec3 col = binder;
      col = mix(col, sc2, m2);
      col = mix(col, sc1, m1);
      float h = 0.32 + 0.03 * g + 0.04 * c2 + 0.1 * tarp;
      h = mix(h, 0.5 + 0.12 * in2 + 0.03 * g, m2);
      h = mix(h, 0.62 + 0.3 * in1 + 0.03 * g + 0.15 * (s1.z - 0.5), m1);
      // ambient shadow between stones
      float cav = (1.0 - max(m1, m2)) * exp(-max(min(s1.x, 0.5 * s2.x), 0.0) / 0.12);
      col *= 1.0 - 0.45 * cav;
      // a sheen on fresh, binder-rich tar
      col += 0.04 * (1.0 - u_age) * (1.0 - max(m1, m2)) * (0.5 + c2);

#if HAS_CRACKS
      {
        vec2 cq = p * 3.0 + 0.45 * wv + 0.07 * fbm2(p * 10.0, per * 10.0, u_seed + 30.0, 4, 2.0, 0.55);
        vec2 ck = crackNet(cq, per * 3.0, u_seed + 31.0, 0.22 + 0.4 * u_cracks);
        float open = 0.3 + 0.7 * vnoise(p * 5.0 + 3.1, per * 5.0, u_seed + 32.0);
        float cw = (0.0012 + 0.004 * u_cracks * open * (0.35 + 0.65 * ck.y)) * S * 3.0;
        float ca = uPixel * S * 3.0;
        float crack = lineCov(ck.x, cw, ca);
        float halo = exp(-ck.x / (4.0 * cw + 2.0 * ca));
        col = col * (1.0 + 0.1 * halo * u_age) * (1.0 - 0.9 * crack);
        h -= 0.35 * crack + 0.04 * halo;
      }
#endif

#if LINE > 0
      {
        // painted line down the middle of the tile, ground away where the stones stand proud
        float w = u_lineWidth;
        float d = abs(tileDelta(vec2(uv.x, 0.0), vec2(0.5, 0.0)).x);
        float band;
#if LINE == 3
        float gap = 0.5 * w + 0.01;
        band = max(lineCov(abs(d - gap), 0.5 * w * 0.3, uPixel), 0.0);
#else
        band = lineCov(d, 0.5 * w, uPixel);
#endif
#if LINE == 4
        float dd = abs(fract(uv.y * 3.0 + 0.25) - 0.5) / 3.0;
        band *= clamp((0.25 / 3.0 - dd) / uPixel + 0.5, 0.0, 1.0);
#endif
        float pe = 0.5 + 0.35 * c2 + 0.3 * g + 0.25 * (m1 * (0.4 + 0.6 * in1)) - 0.25 * cav + 0.15 * c1;
        float wear = clamp(u_lineWear, 0.0, 1.0);
        float pm = band * smoothstep(wear * 0.9 - 0.04, wear * 0.9 + 0.04, pe + 0.1);
        pm *= 1.0 - 0.2 * wear;
#if LINE == 1 || LINE == 4
        vec3 pc = vec3(0.93, 0.92, 0.88);
#else
        vec3 pc = vec3(0.95, 0.72, 0.1);
#endif
        pc *= 0.8 + 0.12 * c2 + 0.08 * g - 0.2 * wear * (0.5 + 0.5 * c1);
        col = mix(col, pc * (0.88 + 0.2 * m1 * in1), pm);
        h += 0.04 * pm;
      }
#endif
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ camouflage
const CAMO_PATTERNS = ['woodland', 'tiger', 'digital', 'multi'];
const camoColor = (n, label, def) => ({ id: 'c' + n, label, type: 'color', default: def, ...(n > 3 ? { show: p => p.count >= n } : {}) });

const camouflage = defineShaderGenerator({
  id: 'camouflage',
  name: 'Camouflage',
  kind: 'procedural',
  description: 'Printed camouflage cloth: woodland blobs, tiger stripes, digital pixels or a soft multi-scale blend, with desert rock spots and a fine woven fabric.',
  post: { relief: 0.25 },
  params: [
    {
      id: 'pattern', label: 'Pattern', type: 'select', default: 'woodland',
      options: [
        { value: 'woodland', label: 'Blobs (woodland)' }, { value: 'tiger', label: 'Tiger stripe' },
        { value: 'digital', label: 'Digital pixels' }, { value: 'multi', label: 'Multi-scale blend' },
      ],
    },
    { id: 'scale', label: 'Blob size', type: 'range', min: 1, max: 6, step: 1, default: 2, hint: 'Higher = smaller, more numerous shapes' },
    { id: 'count', label: 'Number of colours', type: 'range', min: 3, max: 5, step: 1, default: 4 },
    unit('ragged', 'Ragged edges', 0.45),
    unit('stretch', 'Stretch sideways', 0.3, { hint: 'Pulls the shapes out into long horizontal strokes' }),
    { id: 'pixels', label: 'Pixels across', type: 'range', min: 32, max: 256, step: 8, default: 112, show: p => p.pattern === 'digital' },
    unit('spots', 'Rock spots', 0, { hint: 'Small dark spots with a pale rim, as on desert "chocolate chip" camouflage' }),
    { type: 'group', label: 'Colours (first = background)' },
    camoColor(1, 'Colour 1', '#7d8456'),
    camoColor(2, 'Colour 2', '#634a2e'),
    camoColor(3, 'Colour 3', '#384529'),
    camoColor(4, 'Colour 4', '#191a16'),
    camoColor(5, 'Colour 5', '#c9bf9a'),
    { type: 'group', label: 'Fabric' },
    unit('weave', 'Weave', 0.5, { hint: 'How strongly the threads of the cloth show' }),
    { id: 'threads', label: 'Threads across', type: 'range', min: 48, max: 320, step: 8, default: 160, show: p => p.weave > 0 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Woodland camouflage', category: 'Fabric', params: {} },
    { name: 'Desert camouflage', category: 'Fabric', params: { count: 3, scale: 2, ragged: 0.55, stretch: 0.2, spots: 0.5, c1: '#cdb88f', c2: '#a68d66', c3: '#7c6448' } },
    { name: 'Arctic snow camouflage', category: 'Fabric', params: { count: 3, scale: 3, ragged: 0.75, stretch: 0.15, c1: '#eceeef', c2: '#c4c9cd', c3: '#69717a' } },
    { name: 'Tiger stripe camouflage', category: 'Fabric', params: { pattern: 'tiger', count: 4, scale: 1, ragged: 0.4, stretch: 0.35, c1: '#949063', c2: '#5c6a3a', c3: '#6a5236', c4: '#16160f' } },
    { name: 'Digital woodland camouflage', category: 'Fabric', params: { pattern: 'digital', count: 4, scale: 3, pixels: 120, ragged: 0.6, stretch: 0.2, c1: '#8b8766', c2: '#5d6a42', c3: '#4b3c2b', c4: '#1f201a' } },
    { name: 'Urban digital camouflage', category: 'Fabric', params: { pattern: 'digital', count: 4, scale: 3, pixels: 104, ragged: 0.6, stretch: 0.1, c1: '#b6b8b6', c2: '#8a8d8e', c3: '#5c6063', c4: '#2a2c2e' } },
    { name: 'Multi-terrain camouflage', category: 'Fabric', params: { pattern: 'multi', count: 5, scale: 2, ragged: 0.5, stretch: 0.25, c1: '#a6966f', c2: '#7d7a50', c3: '#8c7350', c4: '#4a3a27', c5: '#d8cdb0' } },
  ],
  defines: p => ({ PATTERN: indexOf(CAMO_PATTERNS, p.pattern), HAS_SPOTS: on(p.spots), HAS_WEAVE: on(p.weave) }),
  glsl: LIB + LIB_SPOTS + /* glsl */`
    const float SIG = 0.17;          // rough spread of the 3-octave fbm, to turn coverage into a threshold
    float probit(float x) { return 4.91 * (pow(x, 0.14) - pow(1.0 - x, 0.14)); }

    vec4 generate(vec2 uv) {
      float F = floor(u_scale + 0.5);
      float k = 1.0 + floor(u_stretch * 3.0 + 0.5);
#if PATTERN == 1
      k += 2.0;
#endif
      vec2 fr = vec2(F, F * k);           // more cells down than across: shapes lie sideways
      vec2 q = uv;
#if PATTERN == 2
      float P = floor(u_pixels + 0.5);
      vec2 pc = floor(uv * P);
      q = (pc + 0.5) / P;                 // every printed pixel takes the colour at its centre
#endif
      vec2 p = q * fr;
      vec2 wv = fbm2(p * 2.0, fr * 2.0, u_seed + 1.0, 2, 2.0, 0.5);

      vec3 C[5] = vec3[5](u_c1, u_c2, u_c3, u_c4, u_c5);
      int n = int(u_count + 0.5);
      vec3 col = C[0], dark = C[0];
      float ink = 0.0;
      float aa = uPixel * max(fr.x, fr.y) * 1.2;
      // printed one screen after another; layer i covers 1/(i+1) of the cloth so every colour gets an equal share
      for (int i = 1; i < 5; i++) {
        if (i >= n) break;
        if (luma(C[i]) < luma(dark)) dark = C[i];
        float cov = 1.0 / float(i + 1), fm = 1.0;
        bool soft = false;
#if PATTERN == 3
        // the lower colours melt into each other; the last two are small, crisp accents
        if (i >= n - 2) { fm = float(i - n + 4); cov = i == n - 1 ? 0.12 : 0.18; }
        else soft = true;
#endif
        float sd = u_seed + 10.0 * float(i);
        vec2 pp = p * fm + 0.7 * wv, pr = fr * fm;
        float v = fbm(pp, pr, sd, 3, 2.0, 0.5);
        v += u_ragged * 0.3 * fbm(pp * 4.0 + 0.5 * wv, pr * 4.0, sd + 5.0, 2, 2.0, 0.6);
#if PATTERN == 1
        float e = SIG * probit(0.5 + 0.5 * cov) - abs(v);     // strokes follow the contour lines
#else
        float e = v - SIG * probit(1.0 - cov);
#endif
#if PATTERN == 2
        e += u_ragged * 0.12 * (cellRand(pc, vec2(P), sd + 3.0) - 0.5);
        float m = step(0.0, e);
#else
        float m = soft ? smoothstep(-0.08, 0.08, e) : smoothstep(-aa * fm, aa * fm, e);
#endif
        col = mix(col, C[i], m);
        ink += m;
      }

#if HAS_SPOTS
      {
        // clustered rock spots: a dark core inside a pale ring
        float Fs = 6.0 * F;
        float cl = fbm(q * 3.0 * F, vec2(3.0 * F), u_seed + 61.0, 2, 2.0, 0.5);
        float dens = u_spots * smoothstep(-0.25, 0.25, cl + 0.6 * u_spots - 0.3);
        vec2 s = spots(q * Fs + 0.3 * wv, vec2(Fs), u_seed + 60.0, dens, 0.1, 0.24);
#if PATTERN == 2
        float sp = step(s.x, 0.0), rim = step(s.x, 0.09) * (1.0 - sp);
#else
        float sa = uPixel * Fs * 1.5;
        float sp = 1.0 - smoothstep(-sa, sa, s.x);
        float rim = (1.0 - smoothstep(0.09 - sa, 0.09 + sa, s.x)) * (1.0 - sp);
#endif
        col = mix(col, mix(C[0], vec3(0.97, 0.95, 0.9), 0.7), rim);
        col = mix(col, dark * 0.35, sp);
        ink += sp + rim;
      }
#endif

      // dye that took unevenly, and the cloth itself
      float blot = fbm(uv * 6.0, vec2(6.0), u_seed + 70.0, 3, 2.0, 0.5);
      col *= 1.0 + 0.07 * blot;
      float h = 0.3 + 0.012 * ink + 0.02 * blot;
#if HAS_WEAVE
      {
        float W = floor(u_threads + 0.5);
        vec2 t = uv * W, tf = fract(t), ti = floor(t);
        float upw = mod(ti.x + ti.y, 2.0);
        float ax = sin(PI * tf.x), ay = sin(PI * tf.y);
        float th = upw > 0.5 ? ax * (0.55 + 0.45 * ay) : ay * (0.55 + 0.45 * ax);
        float slub = pnoise(t * vec2(0.25, 0.25), vec2(W * 0.25), u_seed + 71.0);
        float wa = u_weave * aaw(W * 2.0);
        col *= 1.0 + wa * (0.38 * (th - 0.6) + 0.06 * slub);
        h += wa * (0.45 * th + 0.03 * slub);
      }
#endif
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ carbon fibre
const CARBON_WEAVES = ['twill', 'plain', 'satin', 'forged'];
const CARBON_FIBRES = ['carbon', 'hybrid', 'tinted'];

const carbon = defineShaderGenerator({
  id: 'carbon',
  name: 'Carbon fibre',
  kind: 'procedural',
  description: 'Carbon fibre under clear coat: twill, plain and satin weaves whose tows catch the light by direction, forged carbon, and aramid or coloured hybrids.',
  post: { relief: 0.3 },
  params: [
    {
      id: 'weave', label: 'Weave', type: 'select', default: 'twill',
      options: [
        { value: 'twill', label: '2x2 twill' }, { value: 'plain', label: 'Plain weave' },
        { value: 'satin', label: 'Satin (long floats)' }, { value: 'forged', label: 'Forged (chopped)' },
      ],
    },
    { id: 'tows', label: 'Tows across', type: 'range', min: 4, max: 40, step: 1, default: 16, hint: 'How many fibre bundles fit across the tile. Higher = finer weave', show: p => p.weave !== 'forged' },
    { id: 'flakes', label: 'Flakes across', type: 'range', min: 3, max: 16, step: 1, default: 9, show: p => p.weave === 'forged' },
    unit('sheen', 'Sheen', 0.7, { hint: 'How brightly the fibres catch the light' }),
    unit('light', 'Light direction', 0.2, { hint: 'Which way the light falls: changes which tows (or flakes) shine and which go dark' }),
    unit('gloss', 'Clear coat', 0.6, { hint: 'A thick glossy resin coat: sharper highlights, smoother surface' }),
    unit('wander', 'Irregularity', 0.2, { hint: 'Tows that wander slightly off the straight line, as in a real part' }),
    {
      id: 'fibres', label: 'Fibres', type: 'select', default: 'carbon',
      options: [{ value: 'carbon', label: 'Pure carbon' }, { value: 'hybrid', label: 'Hybrid (coloured cross tows)' }, { value: 'tinted', label: 'Tinted carbon' }],
    },
    { id: 'fibreColor', label: 'Fibre colour', type: 'color', default: '#e0b02a', show: p => p.fibres !== 'carbon', hint: 'Aramid yellow, or any tint' },
    { id: 'resin', label: 'Shadow colour', type: 'color', default: '#0c0d0f' },
    { id: 'shine', label: 'Highlight colour', type: 'color', default: '#8f969e' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Carbon fibre twill', category: 'Patterns', params: {} },
    { name: 'Plain weave carbon', category: 'Patterns', params: { weave: 'plain', tows: 20, sheen: 0.65, light: 0.25 } },
    { name: 'Satin carbon', category: 'Patterns', params: { weave: 'satin', tows: 20, gloss: 0.8, sheen: 0.75, light: 0.15 } },
    { name: 'Forged carbon', category: 'Patterns', params: { weave: 'forged', flakes: 9, sheen: 0.75, gloss: 0.7, light: 0.3 } },
    { name: 'Carbon and aramid twill', category: 'Patterns', params: { fibres: 'hybrid', fibreColor: '#e0b02a', tows: 14, light: 0.25 } },
    { name: 'Red tinted carbon', category: 'Patterns', params: { fibres: 'tinted', fibreColor: '#d0202c', sheen: 0.8, light: 0.3 } },
    { name: 'Blue tinted carbon', category: 'Patterns', params: { weave: 'plain', fibres: 'tinted', fibreColor: '#2f62d8', tows: 18, sheen: 0.8, light: 0.3 } },
  ],
  defines: p => ({ WEAVE: indexOf(CARBON_WEAVES, p.weave), FIBRES: indexOf(CARBON_FIBRES, p.fibres) }),
  glsl: LIB + /* glsl */`
#if WEAVE == 2
    const float REP = 5.0;
#elif WEAVE == 1
    const float REP = 2.0;
#else
    const float REP = 4.0;
#endif
    // 1 where the vertical (warp) tow is on top at cell (i, j); i, j already wrapped to 0..T-1
    int warpUp(int i, int j) {
#if WEAVE == 0
      return ((i + j) & 3) < 2 ? 1 : 0;
#elif WEAVE == 1
      return (i + j) & 1;
#else
      return (2 * i + 4 * j) % 5 == 0 ? 0 : 1;      // 5-harness satin: one cross-over per row and column
#endif
    }

    vec4 generate(vec2 uv) {
      vec2 wv = fbm2(uv * 3.0, vec2(3.0), u_seed + 1.0, 2, 2.0, 0.5);
      float coat = 0.5 + 0.5 * fbm(uv * 2.0 + 0.3 * wv, vec2(2.0), u_seed + 7.0, 3, 2.0, 0.5);
      vec3 col; float h;
#if WEAVE == 3
      {
        // forged: chopped tow flakes pressed flat, each with its fibres running its own way
        float N = floor(u_flakes + 0.5);
        // strong warping bends the flake outlines into the swirled, marbled look of pressed chips
        vec2 pw = uv * N + (0.4 + 0.08 * N) * wv + 0.25 * fbm2(uv * N * 2.0, vec2(N * 2.0), u_seed + 4.0, 2, 2.0, 0.5);
        Voronoi v = voronoi(pw, vec2(N), u_seed + 10.0, 1.0);
        float a = v.id * PI + 0.5 * wv.x;
        vec2 dir = vec2(cos(a), sin(a));
        vec2 lq = pw - v.point;
        float acr = dot(lq, vec2(-dir.y, dir.x)) * 70.0 + v.id * 311.0;
        float ai = floor(acr), af = acr - ai; af = af * af * (3.0 - 2.0 * af);
        float str = mix(hash11(ai), hash11(ai + 1.0), af);
        float sw = clamp(uRes / (N * 70.0) - 0.5, 0.0, 1.0);
        float la = u_light * PI;
        float c = abs(cos(a - la));
        float bright = (0.08 + 0.92 * pow(c, mix(2.0, 5.0, u_gloss))) * (0.8 + 0.9 * (str - 0.5) * sw) * (0.85 + 0.3 * hash11(v.id * 7.1 + 2.0));
        float seam = 1.0 - smoothstep(0.0, 0.05, v.edge);
        float hi = u_sheen * bright * (1.0 - 0.6 * seam);
        vec3 shine = u_shine;
#if FIBRES == 2
        shine = u_fibreColor;
#elif FIBRES == 1
        if (hash11(v.id * 3.3 + 5.0) > 0.7) { shine = u_fibreColor; hi = 0.45 + 0.4 * hi; }
#endif
        col = mix(u_resin, shine, clamp(hi, 0.0, 1.0));
        h = 0.5 + 0.06 * bright + 0.03 * (str - 0.5) * sw - 0.08 * seam;
      }
#else
      {
        float T = REP * max(1.0, floor(u_tows / REP + 0.5));
        int Ti = int(T);
        vec2 t = uv * T + u_wander * 0.15 * wv;
        vec2 cf = floor(t), f = t - cf;
        int i = int(mod(cf.x, T)), j = int(mod(cf.y, T));
        int up = warpUp(i, j);
        float across, along, prev, next;
        if (up == 1) {
          across = f.x; along = f.y;
          prev = float(warpUp(i, (j + Ti - 1) % Ti)); next = float(warpUp(i, (j + 1) % Ti));
        } else {
          across = f.y; along = f.x;
          prev = 1.0 - float(warpUp((i + Ti - 1) % Ti, j)); next = 1.0 - float(warpUp((i + 1) % Ti, j));
        }
        // the tow dips under its neighbour where the float ends
        float dEnd = min(prev > 0.5 ? 1.0 : along, next > 0.5 ? 1.0 : 1.0 - along);
        float endS = smoothstep(0.0, 0.3, dEnd);
        // a flattened tow: nearly level across most of its width, rolling off at the sides
        float prof = sqrt(sin(PI * clamp(across, 0.0, 1.0)));
        float gap = 1.0 - smoothstep(0.0, 0.035, min(min(across, 1.0 - across), dEnd + 0.03));
        // fibres running along the tow
        vec2 sc = up == 1 ? vec2(14.0, 1.0) : vec2(1.0, 14.0);
        float fib = pnoise(t * sc, T * sc, u_seed + 3.0 + float(up)) * aaw(T * 14.0);
        float dirB = up == 1 ? 1.0 - u_light : u_light;
        float bright = 0.3 + 0.7 * pow(dirB, 1.5);
        // the sheen band slides across the tow with the light, and narrows under a thick coat
        float bc = across - 0.5 + 0.18 * (u_light - 0.5);
        float band = exp(-bc * bc * mix(4.0, 14.0, u_gloss));
        float hi = u_sheen * bright * (0.3 + 0.7 * band) * prof * mix(0.55, 1.0, endS) * (0.82 + 0.4 * fib);
        vec3 base = u_resin, shine = u_shine;
#if FIBRES == 2
        shine = u_fibreColor;
#elif FIBRES == 1
        if (up == 0) { base = u_fibreColor * 0.45; shine = u_fibreColor * 1.1; hi = (0.4 + 0.5 * band) * prof * mix(0.5, 1.0, endS) * (0.85 + 0.3 * fib); }
#endif
        col = mix(base, shine, clamp(hi, 0.0, 1.0));
        col *= 1.0 - 0.6 * gap;
        h = 0.3 + 0.4 * prof * mix(0.4, 1.0, endS) - 0.08 * gap + 0.02 * fib;
      }
#endif
      // clear coat: a broad soft reflection on top, and the resin levels out the relief
      col += u_gloss * 0.05 * coat * vec3(0.9, 0.95, 1.0);
      h = mix(h, 0.5, 0.45 * u_gloss);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

export default [concrete, metal, rust, plaster, leather, paper, asphalt, camouflage, carbon];
