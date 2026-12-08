/* Tileable Art: natural materials (wood, marble, soil, rock, sand, bark, water, lava, ...).
 *
 * Every material is one fragment shader built with defineShaderGenerator. Each builds the structure that
 * makes the material read as itself (growth rings and pores, veins, clumps, strata, ripples) from the
 * periodic noise library, so all of them tile at any size.
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';

// ------------------------------------------------------------------------------------------------ shared GLSL
const LIB = /* glsl */`
#include <fbm>
#include <worley>

// Weight for detail of 'f' cells per tile: 1 while a cell covers 4+ render pixels, 0 once it is below 2.
// Fine detail fades out instead of turning into aliasing noise in thumbnails, and comes back at 4K / 8K.
float aaw(float f) { return clamp(uRes / f * 0.5 - 1.0, 0.0, 1.0); }

// A note on style. Every separate call to a noise function is compiled as its own copy of that function,
// and those copies are what make a shader slow to compile (about 40 ms each on Windows). So the materials
// below collect their noise lookups into small arrays and run them in one loop wherever they can. The
// loop limit includes uZero (a uniform that is always 0): with a limit it cannot know in advance, the
// compiler keeps the loop as a loop instead of pasting the body once per pass.
uniform int uZero;
#define LOOP(i, n) for (int i = 0; i < (n) + uZero; i++)

// Two-channel fbm for domain warping, both channels in one loop. About -1..1 each.
vec2 warp2(vec2 p, vec2 per, float seed, int octaves, float gain) {
  vec2 sum = vec2(0.0); float amp = 1.0, norm = 0.0, f = 1.0;
  for (int i = 0; i < 16; i++) {
    if (i >= 2 * octaves) break;
    float n = pnoise(p * f, per * f, seed + float(i) * 19.1);
    if ((i & 1) == 0) { sum.x += amp * n; norm += amp; }
    else { sum.y += amp * n; amp *= gain; f *= 2.0; }
  }
  return sum / max(norm, 1e-5);
}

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

// Overlapping rounded lumps of random size and height, one per noise cell.
// Returns vec2(height 0..1, a random tone 0..1 that blends smoothly from lump to lump).
vec2 clods(vec2 p, vec2 per, float seed) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float hmax = 0.0, wsum = 1.0, tsum = 0.5;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
    vec2 q = vec2(o) + vec2(hashf(h), hashf(h2)) - f;
    float r = 0.45 + 0.5 * hashf(h3);                 // below 1 cell, so the 3 x 3 neighbourhood is enough
    float t = max(0.0, 1.0 - dot(q, q) / (r * r));
    float b = (0.35 + 0.65 * hashf(h4)) * pow(t, 0.75);
    float w = exp(24.0 * b) - 1.0;
    hmax = max(hmax, b); wsum += w; tsum += w * hashf(ihash(h4));
  }
  return vec2(hmax, tsum / wsum);
}

// Scattered stones: rounded, slightly oval, randomly turned, one candidate per cell, present when its
// random id is below 'density'. Returns vec2(dome height 0..1, tone 0..1).
vec2 pebbles(vec2 p, vec2 per, float seed, float density) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float hmax = 0.0, wsum = 1.0, tsum = 0.5;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
    if (hashf(h4) > density) continue;
    vec2 q = vec2(o) + 0.25 + 0.5 * vec2(hashf(h), hashf(h2)) - f;
    float ang = hashf(h3) * PI, ca = cos(ang), sa = sin(ang);
    q = vec2(ca * q.x + sa * q.y, -sa * q.x + ca * q.y);
    uint h5 = ihash(h4);
    float r = 0.16 + 0.3 * hashf(h5) * hashf(h5);
    q.y *= 1.0 + 0.7 * hashf(ihash(h5));
    float t = max(0.0, 1.0 - dot(q, q) / (r * r));
    float b = sqrt(t) * (0.5 + 1.2 * r);
    float w = exp(30.0 * b) - 1.0;
    hmax = max(hmax, b); wsum += w; tsum += w * hashf(ihash(h5 ^ 0x68bc21ebU));
  }
  return vec2(hmax, tsum / wsum);
}

// Scattered short straight slivers at random angles (twigs, straw, scratches): coverage 0..1.
float slivers(vec2 p, vec2 per, float seed, float density, float halfLen, float halfWidth) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float cov = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
    if (hashf(h4) > density) continue;
    vec2 q = vec2(o) + vec2(hashf(h), hashf(h2)) - f;
    float ang = hashf(h3) * PI; vec2 dir = vec2(cos(ang), sin(ang));
    float len = halfLen * (0.4 + 0.6 * hashf(ihash(h4)));
    float along = clamp(dot(q, dir), -len, len);
    float d = length(q - dir * along);
    cov = max(cov, 1.0 - smoothstep(halfWidth * 0.5, halfWidth, d));
  }
  return cov;
}

// Scattered round marks, one candidate per noise cell (unequal frequencies stretch them into dashes).
// A mark exists where its random id is below 'density', which may vary smoothly across the picture.
// Returns the coverage 0..1. Everything is continuous, so nothing flickers between render passes.
float dashes(vec2 p, vec2 per, float seed, float r, float density) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float cov = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2);
    vec2 q = vec2(o) + vec2(hashf(h), hashf(h2)) - f;
    float size = r * (0.55 + 0.45 * hashf(ihash(h3)));
    float m = 1.0 - smoothstep(size * 0.5, size, length(q));
    cov = max(cov, m * smoothstep(0.0, 0.12, density - hashf(h3)));
  }
  return cov;
}
`;

// ------------------------------------------------------------------------------------------------ wood
const wood = defineShaderGenerator({
  id: 'wood',
  name: 'Wood',
  kind: 'procedural',
  description: 'Growth rings, fibre grain, pores and knots: planed boards or weathered timber.',
  post: { relief: 0.35 },
  params: [
    {
      id: 'cut', label: 'Cut', type: 'select', default: 'flat',
      options: [{ value: 'flat', label: 'Flat-sawn (arches)' }, { value: 'quarter', label: 'Quarter-sawn (straight)' }],
    },
    { id: 'rings', label: 'Ring density', type: 'range', min: 4, max: 60, step: 1, default: 16 },
    { id: 'waviness', label: 'Waviness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'contrast', label: 'Ring contrast', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'band', label: 'Dark band width', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'grain', label: 'Fine grain', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { type: 'group', label: 'Details' },
    { id: 'pores', label: 'Pores', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'poreBands', label: 'Pores follow rings', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.pores > 0 },
    { id: 'knots', label: 'Knots', type: 'range', min: 0, max: 6, step: 1, default: 1 },
    { id: 'weather', label: 'Weathering', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
    { type: 'group', label: 'Boards and colour' },
    { id: 'planks', label: 'Boards across', type: 'range', min: 1, max: 8, step: 1, default: 1 },
    { id: 'variation', label: 'Colour variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'colors', label: 'Colours (dark to light)', type: 'gradient', default: [[0, '#6b4423'], [0.45, '#b98a52'], [1, '#e2c08a']] },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Oak', category: 'Wood', params: { rings: 14, contrast: 0.4, band: 0.6, pores: 0.9, poreBands: 0.9, knots: 0, colors: [[0, '#6f4a2a'], [0.5, '#b58a55'], [1, '#dcbd8c']] } },
    { name: 'Walnut', category: 'Wood', params: { rings: 12, waviness: 0.75, contrast: 0.55, band: 0.75, pores: 0.45, poreBands: 0.25, knots: 0, variation: 0.9, colors: [[0, '#24130a'], [0.5, '#553622'], [1, '#8b6545']] } },
    { name: 'Pine', category: 'Wood', params: { rings: 18, contrast: 0.9, band: 0.4, pores: 0, knots: 3, colors: [[0, '#a8662a'], [0.5, '#dba862'], [1, '#f2dcab']] } },
    { name: 'Cherry', category: 'Wood', params: { rings: 22, contrast: 0.4, band: 0.2, pores: 0.3, poreBands: 0, knots: 0, colors: [[0, '#5e2713'], [0.5, '#a3522c'], [1, '#cf8a58']] } },
    { name: 'Pine boards', category: 'Wood', params: { planks: 4, rings: 10, contrast: 0.9, band: 0.45, pores: 0, knots: 4, colors: [[0, '#a8662a'], [0.5, '#dba862'], [1, '#f2dcab']] } },
    { name: 'Weathered timber', category: 'Wood', params: { planks: 3, rings: 22, contrast: 0.6, band: 0.5, pores: 0, knots: 2, weather: 1, grain: 0.8, colors: [[0, '#4a443c'], [0.5, '#8d877c'], [1, '#c4bfb3']] }, post: { relief: 0.8 } },
  ],
  glsl: LIB + /* glsl */`
    vec4 generate(vec2 uv) {
      float u = uv.x, v = uv.y;                       // u across the grain, v along it
      float N = floor(u_rings + 0.5);
      float P = floor(u_planks + 0.5);

      // ---- boards: each one shows a different part of the same wood
      float pu = u * P, pidx = floor(pu), pf = pu - pidx;
      float seamD = min(pf, 1.0 - pf) / P;            // distance to the board edge in tile units
      float plankTone = 0.0;
      if (P > 1.5) {
        vec3 pr = cellRand3(vec2(pidx, 0.0), vec2(P, 1.0), u_seed + 3.0);
        u += pr.x; v += pr.y; plankTone = pr.z - 0.5;
      }

      // ---- three broad noises in one loop: wander of the grain, undulation of the ring surfaces, tone drift
      const vec2 BF[3] = vec2[3](vec2(3.0, 1.0), vec2(2.0, 1.0), vec2(5.0, 1.0));
      float broad[3];
      LOOP(i, 3) broad[i] = fbm(vec2(u, v) * BF[i], BF[i], u_seed + 1.0 + 3.7 * float(i), 3, 2.0, 0.5);

      // ---- knots: the grain flows around them like water around a stone
      float ue = u;
      float knotR = 0.0, knotIn = 0.0, knotHalo = 0.0, knotRim = 0.0, knotDark = 0.0;
      LOOP(i, 6) {
        if (float(i) + 0.5 > u_knots) break;
        vec3 kr = hash33(vec3(float(i) * 7.0 + 0.5, u_seed, 11.0));
        float a = clamp((0.35 + 0.6 * kr.z) / N, 0.012, 0.06);
        vec2 kc = vec2(kr.x, (float(i) + 0.15 + 0.7 * kr.y) / max(u_knots, 1.0));   // spread along the board
        vec2 d = tileDelta(vec2(u, v), kc);
        float win = smoothstep(0.5, 0.3, abs(d.x)) * smoothstep(0.5, 0.3, abs(d.y));
        d.y *= 0.62;
        float r2 = dot(d, d), a2 = a * a;
        ue -= win * d.x * a2 / sqrt(r2 * r2 + a2 * a2);
        float ang = atan(d.y, d.x + 1e-7);
        float lump = 1.0 + 0.07 * sin(3.0 * ang + 40.0 * kr.x) + 0.05 * sin(5.0 * ang + 40.0 * kr.y);
        float q = sqrt(r2) / (a * lump);
        float inside = (1.0 - smoothstep(0.84, 1.04, q)) * win;
        knotR += (4.0 + 5.0 * kr.z) * max(0.0, 1.0 - q) * win;
        knotIn = max(knotIn, inside);
        // dark heart, drying cracks radiating from the pith, a bark-lined rim on one side
        float cn = sin(3.0 * ang + 50.0 * kr.y) + 0.7 * sin(7.0 * ang + 50.0 * kr.x);
        float crack = (1.0 - smoothstep(0.0, 0.08 / max(q, 0.12), abs(cn))) * smoothstep(0.75, 0.35, q) * smoothstep(0.04, 0.14, q);
        knotDark = max(knotDark, inside * max(0.5 * (1.0 - smoothstep(0.0, 0.45, q)) + 0.25 * smoothstep(0.55, 1.0, q), 0.6 * crack));
        knotRim = max(knotRim, exp(-pow((q - 1.0) / 0.09, 2.0)) * win * smoothstep(-0.2, 0.6, sin(ang + 30.0 * kr.z)));
        knotHalo = max(knotHalo, (1.0 - smoothstep(1.0, 2.8, q)) * win);
      }
      float ug = ue + u_waviness * 0.035 * broad[0];  // across-grain coordinate that fibres and pores follow

      // ---- fibres: streaks along the trunk at every scale
      const vec2 FIB[7] = vec2[7](vec2(24.0, 1.0), vec2(48.0, 2.0), vec2(96.0, 3.0), vec2(192.0, 4.0), vec2(384.0, 6.0), vec2(768.0, 9.0), vec2(1536.0, 14.0));
      const float FAMP[7] = float[7](0.60, 0.50, 0.42, 0.40, 0.34, 0.28, 0.24);
      float fibLo = 0.0, fibHi = 0.0;
      LOOP(i, 7) {
        float wgt = FAMP[i] * (i == 0 ? 1.0 : aaw(FIB[i].x));
        if (wgt <= 0.0) continue;
        float n = wgt * pnoise(vec2(ug, v) * FIB[i], FIB[i], u_seed + 18.0 + float(i));
        if (i < 3) fibLo += n; else fibHi += n;
      }
      float fib = fibLo + fibHi;

      // ---- ring coordinate R: one unit per growth ring
      // one noise whose job depends on the cut: wander of the arch centre line, or ripple of straight rings
      bool flatCut = u_cut == 0;
      float cutN = pnoise(flatCut ? vec2(v * 2.0, 0.5) : vec2(u * 8.0, v * 3.0), flatCut ? vec2(2.0, 1.0) : vec2(8.0, 3.0), u_seed + 5.0);
      float R, attr, attrPer;
      if (flatCut) {
        // Flat-sawn: a rounded triangle wave across the board (tight straight grain on the flanks, wide
        // bands in the middle) plus a steady climb along the board, which turns the middle into arches.
        float T = max(1.0, floor(N / 6.0 + 0.5));
        float e = 0.32, c = 1.0 / sqrt(1.0 + e * e);
        float A = -asin(c * cos(TAU * (ug + 0.05 * u_waviness * cutN))) / TAU;
        float Rper = N * A + u_waviness * (0.8 + 0.14 * N) * broad[1] + knotR;
        R = Rper + T * v;
        attr = Rper; attrPer = 4096.0;
      } else {
        R = N * ug + 0.25 * u_waviness * cutN + knotR;
        attr = R; attrPer = N;
      }
      // rings are never evenly spaced, no two are equally dark, and where the cut skims a ring its edge frays
      float rn[2];
      LOOP(i, 2) rn[i] = pnoise(vec2(attr + 3.3 * float(i), v * 2.0 + 0.5 * float(i)), vec2(attrPer, 2.0), u_seed + 6.0 + float(i));
      R += 0.32 * rn[0] + 0.10 * fib;
      float ringAmp = 0.72 + 0.28 * rn[1];

      float fw = fwidth(R);
      float t = fract(R);
      float k = mix(9.0, 1.3, u_band);
      float ring = pow(t, k) * (1.0 - smoothstep(1.0 - max(0.035, 1.5 * fw), 1.0, t));
      ring = mix(ring, 1.0 / (k + 1.0), smoothstep(0.35, 0.9, fw));     // too dense to resolve: use the average
      ring *= ringAmp;

      // ---- pores (short open vessels, denser in the early wood of ring-porous species) and drying checks
      float early = smoothstep(0.0, max(0.04, 2.0 * fw), t) * (1.0 - smoothstep(0.05, 0.5, t));
      float dens = u_pores * mix(0.55, 0.06 + 1.3 * early, u_poreBands);
      const vec2 DF[4] = vec2[4](vec2(224.0, 12.0), vec2(448.0, 26.0), vec2(96.0, 2.0), vec2(256.0, 7.0));
      float dr[4] = float[4](0.5, 0.5, 0.22 + 0.2 * u_weather, 0.45);
      float dd[4] = float[4](dens, dens, 0.14 * u_weather, 0.14 * u_weather);
      float da[4] = float[4](aaw(300.0), aaw(600.0), aaw(160.0), aaw(380.0));
      float dv[4];
      LOOP(i, 4) {
        dv[i] = 0.0;
        if (dd[i] <= 0.0 || da[i] <= 0.0) continue;
        dv[i] = dashes(vec2(ug, v) * DF[i] + (i >= 2 ? vec2(0.6 * fibLo, 0.0) : vec2(0.0)), DF[i], u_seed + 30.0 + float(i), dr[i], dd[i]);
      }
      float pore = max(mix(0.45 * dens, dv[0], da[0]), 0.8 * mix(0.4 * dens, dv[1], da[1])) * (1.0 - knotIn);
      float check = max(dv[2] * da[2], 0.8 * dv[3] * da[3]);

      // ---- colour
      float shade = 0.20
        + u_contrast * 0.62 * ring
        - u_variation * (0.22 * broad[2] + 0.20 * plankTone)
        - u_grain * 0.26 * fib
        + 0.42 * pore
        + 0.16 * knotHalo;
      vec3 col = ramp(u_colors, 1.0 - shade);
      vec3 knotCol = ramp(u_colors, 0.2 - 0.35 * ring) * vec3(0.74, 0.58, 0.48);     // darker, redder late wood
      col = mix(col, knotCol * (1.0 - 0.6 * knotDark), knotIn * 0.94);
      col *= 1.0 - 0.55 * knotRim;
      col *= 1.0 + u_grain * 0.10 * fibHi;
      // weathering bleaches wood to silver grey
      col = mix(col, vec3(luma(col)) * vec3(1.02, 1.0, 0.96), 0.7 * u_weather);
      col *= 1.0 - 0.8 * check;

      // ---- height: fibres, open pores, raised late wood on weathered boards, checks
      float h = 0.55 + u_grain * (0.02 + 0.07 * u_weather) * fib - 0.08 * pore
        + u_weather * 0.2 * (ring - 0.3) - 0.4 * check - 0.04 * knotRim - 0.05 * knotDark * knotIn;

      // ---- seams between boards
      if (P > 1.5) {
        float groove = 1.0 - smoothstep(0.0, 0.003 + 0.004 * u_weather, seamD);
        col = mix(col, ramp(u_colors, 0.0) * 0.25, groove);
        h = mix(h, 0.2, groove);
      }
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ marble
const marble = defineShaderGenerator({
  id: 'marble',
  name: 'Marble',
  kind: 'procedural',
  description: 'Polished stone with drifting veins: soft and cloudy, bold, or shattered into a fine network.',
  post: { relief: 0.12 },
  params: [
    { id: 'scale', label: 'Pattern size', type: 'range', min: 1, max: 6, step: 1, default: 2, hint: 'Higher = smaller, busier veins' },
    {
      id: 'flow', label: 'Vein direction', type: 'select', default: 'diag',
      options: [
        { value: 'diag', label: 'Diagonal' }, { value: 'diag2', label: 'Other diagonal' },
        { value: 'horizontal', label: 'Horizontal' }, { value: 'vertical', label: 'Vertical' }, { value: 'none', label: 'No direction' },
      ],
    },
    { id: 'warp', label: 'Turbulence', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { type: 'group', label: 'Veins' },
    { id: 'veins', label: 'Vein strength', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7 },
    { id: 'width', label: 'Vein width', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'fine', label: 'Hairline veins', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'fracture', label: 'Cracked network', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
    { id: 'soft', label: 'Cloudiness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Stone (dark to light)', type: 'gradient', default: [[0, '#8f949c'], [0.55, '#d5d7da'], [1, '#f3f3f1']] },
    { id: 'veinColor', label: 'Veins', type: 'color', default: '#6d7480' },
    { id: 'accent', label: 'Accent veins', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
    { id: 'accentColor', label: 'Accent colour', type: 'color', default: '#b8892f', show: p => p.accent > 0 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Carrara', category: 'Stone', params: { veins: 0.65, width: 0.45, soft: 0.85 } },
    { name: 'Calacatta gold', category: 'Stone', params: { scale: 1, warp: 0.75, veins: 0.9, width: 0.8, fine: 0.25, soft: 0.45, accent: 0.7, colors: [[0, '#a9a8a4'], [0.5, '#e6e4df'], [1, '#f8f7f3']], veinColor: '#7d7a76' } },
    { name: 'Nero Marquina', category: 'Stone', params: { scale: 1, flow: 'none', warp: 0.8, veins: 1, width: 0.2, fine: 0.3, fracture: 0.45, soft: 0.05, colors: [[0, '#060607'], [0.6, '#121214'], [1, '#232427']], veinColor: '#eeeeea' } },
    { name: 'Verde Alpi', category: 'Stone', params: { scale: 2, flow: 'none', warp: 0.9, veins: 0.85, width: 0.3, fine: 0.6, fracture: 0.8, soft: 0.7, colors: [[0, '#06150f'], [0.5, '#15402c'], [1, '#3c7a57']], veinColor: '#cfe3d2' } },
    { name: 'Emperador', category: 'Stone', params: { scale: 2, flow: 'none', warp: 0.7, veins: 0.8, width: 0.2, fine: 0.7, fracture: 1, soft: 0.5, colors: [[0, '#2a170d'], [0.5, '#5a3a25'], [1, '#8a6547']], veinColor: '#e2cfae' } },
  ],
  glsl: LIB + /* glsl */`
    // A band of half-width w around the zero line of a field; never thinner than a pixel (finer lines fade
    // instead of breaking up). soft 0 = crisp edges, 1 = edges melt into the stone.
    float veinBand(float n, float w, float soft) {
      float px = 1.5 * fwidth(n);
      float we = max(w, px);
      float e = min(max(px, mix(0.012, we, soft)), we);
      return (1.0 - smoothstep(we - e, we, abs(n))) * (w / we);
    }
    float veinLine(float n, float w) { return veinBand(n, w, 0.0); }

    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      // Whole-number shears and unequal whole-number frequencies give the veins a direction and still tile.
      vec2 q = uv, st = vec2(3.0, 1.0);
      if (u_flow == 0) q = vec2(uv.x + uv.y, uv.y);
      else if (u_flow == 1) q = vec2(uv.x - uv.y, uv.y);
      else if (u_flow == 2) q = uv.yx;
      else if (u_flow == 4) st = vec2(2.0);
      vec2 F = S * st, p = q * F;

      // turbulence that roughens and bends the veins without curling them into swirls, plus a fine jitter
      vec2 wr[2];
      LOOP(i, 2) wr[i] = warp2(i == 0 ? p : p * 12.0, i == 0 ? F : F * 12.0, u_seed + 1.0 + 11.0 * float(i), i == 0 ? 5 : 2, 0.5);
      vec2 jit = 0.014 * wr[1];
      vec2 pw = p + u_warp * (0.85 * wr[0] + jit);
      vec2 ps = p + u_warp * (0.3 * wr[0] + jit);       // small veins are bent less: they stay crack-like

      // slow masks, all in one loop: where each family of veins swells, thins out and vanishes
      // 0, 1 main and second veins   2, 3 hairlines   4, 5 crack network   6 accent   7, 8 crystalline grain
      const float MK[9] = float[9](2.0, 3.0, 4.0, 5.0, 4.0, 6.0, 2.0, 192.0, 512.0);
      const float MO[9] = float[9](5.3, 1.7, 0.0, 3.0, 9.1, 4.4, 21.3, 0.0, 0.0);
      float m[9];
      LOOP(i, 9) {
        m[i] = i < 7 ? vnoise(p * MK[i] + MO[i], F * MK[i], u_seed + 30.0 + float(i))
                     : (vnoise(uv * MK[i], vec2(MK[i]), u_seed + 30.0 + float(i)) - 0.5) * aaw(MK[i]);
      }

      // three fractal fields: 0 ragged edges, 1 streaks inside wide veins, 2 cloudy body
      float fr[3];
      LOOP(i, 3) {
        vec2 k = i == 0 ? vec2(6.0) : (i == 1 ? vec2(8.0, 2.0) : vec2(1.0));
        fr[i] = fbm((i == 0 ? p : pw) * k + 3.7 * float(i), F * k, u_seed + 2.0 + 6.0 * float(i), i == 2 ? 4 : 3, 2.0, 0.6);
      }
      float rough = fr[0], streak = 0.5 + 0.5 * fr[1], cloud = fr[2];

      // the vein fields themselves: lines run where these cross zero
      const float NK[4] = float[4](1.0, 2.0, 4.0, 7.0);
      float n[4];
      LOOP(i, 4) n[i] = pnoise((i < 2 ? pw : ps) * NK[i] + 2.3 * float(i), F * NK[i], u_seed + 4.0 + float(i));

      // main veins: hairlines that now and then swell into bands with frayed, darker edges and a streaky fill
      float n0 = n[0] + 0.03 * rough;
      float wd = 0.012 + u_width * 0.26 * m[0] * m[0] * m[0];
      float wide = smoothstep(0.04, 0.12, wd);
      float crisp = veinBand(n0, wd, 0.9 * u_soft * smoothstep(0.015, 0.05, wd)) * mix(1.0, 0.15 + 0.85 * streak * streak, wide);
      crisp = max(crisp, wide * veinLine(n0 - 0.8 * wd, 0.012));
      crisp = max(crisp, 0.6 * wide * veinLine(n0 + 0.3 * wd * (2.0 * streak - 1.0), 0.01));
      crisp *= smoothstep(0.05, 0.35, m[0]);
      float halo = exp(-abs(n0) / (0.05 + 0.2 * u_soft)) * (0.3 + 0.7 * m[0]);

      // a second, thinner family crossing the first
      float n1 = n[1] + 0.03 * rough;
      crisp = max(crisp, 0.8 * veinLine(n1, 0.012 + u_width * 0.16 * m[1] * m[1]) * smoothstep(0.3, 0.6, m[1]));
      halo = max(halo, 0.5 * exp(-abs(n1) / (0.04 + 0.12 * u_soft)) * smoothstep(0.3, 0.8, m[1]));

      // hairlines
      float hair = veinLine(n[2], 0.03) * smoothstep(0.5, 0.8, m[2] + 0.5 * u_fine);
      hair = max(hair, 0.7 * veinLine(n[3], 0.035) * smoothstep(0.55, 0.85, m[3] + 0.45 * u_fine));
      hair *= u_fine;

      // shattered and re-cemented stone: cracks between fragments of slightly different tone
      float net = 0.0, frag = 0.0;
      if (u_fracture > 0.001) {
        Voronoi vv[2];
        LOOP(i, 2) vv[i] = voronoi(i == 0 ? pw * 2.0 : ps * 5.0 + 2.3, F * (i == 0 ? 2.0 : 5.0), u_seed + 9.0 + float(i), 1.0);
        net = veinLine(vv[0].edge + 0.03 * rough, 0.015 + 0.1 * u_width * m[4] * m[4] * m[4]) * smoothstep(0.25, 0.6, m[4] + 0.7 * u_fracture - 0.1);
        net = max(net, 0.75 * veinLine(vv[1].edge, 0.03 + 0.06 * u_width * m[5] * m[5]) * smoothstep(0.45, 0.8, m[5] + 0.7 * u_fracture - 0.1));
        net *= smoothstep(0.0, 0.25, u_fracture);
        frag = ((vv[0].id - 0.5) * smoothstep(0.0, 0.12, vv[0].edge) + 0.6 * (vv[1].id - 0.5) * smoothstep(0.0, 0.12, vv[1].edge)) * u_fracture;
      }

      // body: cloudy drifts, darker where veins bleed into the stone, and a faint crystalline grain
      float grainy = m[7] + m[8];
      float x = 0.74 + (0.1 + 0.3 * u_soft) * cloud + 0.3 * frag - u_soft * u_veins * 0.5 * halo + 0.035 * grainy;
      vec3 col = ramp(u_colors, x);

      float vm = clamp(max(crisp, max(0.75 * hair, net)), 0.0, 1.0) * u_veins;
      col = mix(col, u_veinColor, 0.22 * u_soft * u_veins * halo);
      // accent: warm mineral staining that follows parts of the main veins
      float am = smoothstep(0.3, 0.7, m[6] + 0.5 * u_accent - 0.2);
      float ah = exp(-abs(n0 + 0.04) / 0.11) * am;
      col = mix(col, u_accentColor, clamp(u_accent * (0.8 * ah + 0.5 * crisp * am), 0.0, 1.0));
      col = mix(col, u_veinColor, vm);

      float h = 0.5 + 0.03 * cloud - 0.07 * vm + 0.01 * grainy;
      return vec4(col, h);
    }`,
});

// ------------------------------------------------------------------------------------------------ dirt
const dirt = defineShaderGenerator({
  id: 'dirt',
  name: 'Soil',
  kind: 'procedural',
  description: 'Crumbly earth: clods and grit, small stones, damp patches, drying cracks.',
  post: { relief: 0.7 },
  params: [
    { id: 'scale', label: 'Scale', type: 'range', min: 3, max: 16, step: 1, default: 7, hint: 'Higher = finer clods' },
    { id: 'clumps', label: 'Clods', type: 'range', min: 0, max: 1, step: 0.01, default: 0.65 },
    { id: 'grit', label: 'Grit', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'stones', label: 'Small stones', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'debris', label: 'Twigs and straw', type: 'range', min: 0, max: 1, step: 0.01, default: 0.25 },
    { id: 'moisture', label: 'Wet patches', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'cracks', label: 'Cracks', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Soil (dark to light)', type: 'gradient', default: [[0, '#1c120b'], [0.45, '#4a3423'], [1, '#86694a']] },
    { id: 'stoneColor', label: 'Stones', type: 'color', default: '#9a9288' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Garden soil', category: 'Ground', params: {} },
    { name: 'Dry earth', category: 'Ground', params: { scale: 6, clumps: 0.35, grit: 0.9, stones: 0.45, debris: 0.15, moisture: 0, cracks: 0.75, colors: [[0, '#5a422c'], [0.5, '#9b7d57'], [1, '#d0b488']], stoneColor: '#b9ad9c' } },
    { name: 'Mud', category: 'Ground', params: { scale: 5, clumps: 0.8, grit: 0.25, stones: 0.1, debris: 0.05, moisture: 1, colors: [[0, '#1a110a'], [0.5, '#4a3524'], [1, '#806245']], stoneColor: '#6f665c' }, post: { relief: 0.6 } },
    { name: 'Red earth', category: 'Ground', params: { scale: 8, clumps: 0.5, grit: 0.8, stones: 0.25, debris: 0.1, moisture: 0.1, cracks: 0.25, colors: [[0, '#421508'], [0.5, '#8a3a18'], [1, '#c4703a']], stoneColor: '#a8846a' } },
  ],
  glsl: LIB + /* glsl */`
    // Wet ground: soft swells and rounded lumps.
    float mudHeight(vec2 p, vec2 per) {
      float soft = fbm(p + 5.5, per, u_seed + 14.0, 3, 2.0, 0.45);
      float c = clods(p, per, u_seed + 2.0).x;
      return 0.36 + 0.2 * soft + 0.24 * u_clumps * c * c;
    }

    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 per = vec2(S), p = uv * S;
      float Sh = max(1.0, floor(S * 0.5)), Sp = floor(S * 1.5 + 0.5);     // whole-number side frequencies
      vec2 ph = uv * Sh, perh = vec2(Sh);
      vec2 wv = warp2(p, per, u_seed + 1.0, 3, 0.5);
      vec2 pw = p + 0.3 * wv;

      // two slow noises in one loop: where the ground is damp, and patchy tone
      float slow[2];
      LOOP(i, 2) slow[i] = fbm(ph + 3.3 + 6.4 * float(i), perh, u_seed + 6.0 + 3.0 * float(i), 3, 2.0, 0.5);
      float wet = smoothstep(0.55, -0.25, slow[0] + 0.9 - 1.6 * u_moisture) * smoothstep(0.0, 0.15, u_moisture);

      // clods at three sizes, the small ones riding on the big ones
      vec2 cl[3];
      LOOP(i, 3) {
        float k = i == 0 ? 1.0 : (i == 1 ? 3.0 : 9.0);
        cl[i] = clods(i == 0 ? pw : (i == 1 ? pw * 3.0 + 0.4 * wv : p * 9.0), per * k, u_seed + 2.0 + float(i));
      }
      vec2 c1 = cl[0], c2 = cl[1], c3 = cl[2];
      c3.x *= aaw(S * 12.0);
      float grit = fbmA(p * 24.0, per * 24.0, u_seed + 5.0, 4, 0.7);
      float big = u_clumps * c1.x;
      float h = 0.18 + 0.5 * big + (0.2 + 0.1 * big) * c2.x + 0.09 * c3.x + 0.06 * u_grit * grit;

      // really wet ground slumps into smooth, shiny mud with puddles in the hollows
      float mud = wet * smoothstep(0.35, 1.0, u_moisture);
      float pool = 0.0, shine = 0.0;
      if (mud > 0.001) {
        float e = 0.003 * S;
        float mh[3];
        LOOP(i, 3) mh[i] = mudHeight(pw + (i == 1 ? vec2(e, 0.0) : (i == 2 ? vec2(0.0, e) : vec2(0.0))), per);
        float level = 0.3;
        pool = smoothstep(0.012, -0.012, mh[0] - level) * mud;
        vec2 slope = vec2(mh[1] - mh[0], mh[2] - mh[0]) / 0.003 * (1.0 - pool);
        vec3 nrm = normalize(vec3(-slope * 0.16, 1.0));
        shine = pow(max(dot(nrm, vec3(-0.2449, 0.3266, 0.9129)), 0.0), 26.0) * mud;
        h = mix(h, mix(mh[0] + 0.02 * c2.x + 0.012 * u_grit * grit, level, pool), mud);
      }

      // three single noises in one loop: 0 where cracks gape, 1 mineral specks, 2 dirt on the stones
      const float VK[3] = float[3](1.0, 60.0, 14.0);
      float vn[3];
      LOOP(i, 3) vn[i] = vnoise(p * VK[i] + 1.9 * float(i), per * VK[i], u_seed + 10.0 + float(i));

      // drying cracks: they open and close along their length
      float crack = 0.0;
      if (u_cracks > 0.001) {
        Voronoi vo = voronoi(ph + 0.22 * wv, perh, u_seed + 7.0, 1.0);
        float cw = (0.006 + 0.045 * u_cracks * vn[0] * vn[0]) * (0.6 + 0.4 * c2.y);
        crack = (1.0 - smoothstep(cw * 0.3, cw, vo.edge + 0.015 * grit)) * smoothstep(0.0, 0.3, u_cracks) * (1.0 - pool);
        h -= 0.3 * crack;
      }

      // small stones, half buried and dusty
      vec2 st = pebbles(uv * Sp + 0.15 * wv + 0.05 * c2.y + 4.1, vec2(Sp), u_seed + 8.0, 0.7 * u_stones);
      float sh = 0.1 + 0.6 * st.x + 0.012 * grit;
      float stone = smoothstep(0.0, 0.07, sh - h) * smoothstep(0.0, 0.08, st.x);
      h = max(h, sh * smoothstep(0.0, 0.08, st.x));

      // colour: light crumbs on top, dark in the gaps, every clod its own tone
      float cav = mix(smoothstep(0.1, 0.55, h), smoothstep(0.2, 0.6, h) * 0.6 + 0.35, mud);
      float x = 0.12 + 0.55 * cav + 0.22 * (c1.y - 0.5) + 0.16 * (c2.y - 0.5) + 0.2 * u_grit * grit + 0.12 * slow[1];
      // sparse light mineral grains and dark specks
      x += u_grit * (0.35 * smoothstep(0.86, 0.97, vn[1]) - 0.25 * smoothstep(0.14, 0.03, vn[1])) * aaw(S * 90.0);
      vec3 col = ramp(u_colors, x);
      col *= mix(0.55, 1.0, cav);

      vec3 sc = mix(u_stoneColor, ramp(u_colors, 0.9), 0.55 * st.y * st.y) * (0.6 + 0.6 * st.y) * (0.85 + 0.25 * st.x);
      sc = mix(sc, ramp(u_colors, 0.6), 0.45 * smoothstep(0.45, 0.75, vn[2]));
      col = mix(col, sc, stone);

      // twigs, straw, roots
      if (u_debris > 0.001) {
        float tw = slivers(p * 2.0 + 0.5 * wv, per * 2.0, u_seed + 11.0, 0.5 * u_debris, 0.42, 0.032) * (1.0 - pool);
        vec3 twc = mix(ramp(u_colors, 1.0) * 1.25, u_stoneColor, 0.25) * (0.75 + 0.3 * c3.y);
        col = mix(col, twc, tw * 0.9);
        h += 0.05 * tw;
      }

      col *= 1.0 - 0.75 * crack;
      // wet soil is darker and richer; puddles pick up a little grey sky; wet mud glints
      col = mix(col, col * vec3(0.6, 0.54, 0.5), wet * (1.0 - stone * 0.5));
      vec3 water = mix(ramp(u_colors, 0.6), vec3(0.6, 0.65, 0.7), 0.6);
      col = mix(col, water, pool * 0.92);
      col += vec3(0.55, 0.58, 0.62) * shine * (1.0 - 0.7 * pool);
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});



// ------------------------------------------------------------------------------------------------ grass
const grass = defineShaderGenerator({
  id: 'grass',
  name: 'Grass',
  kind: 'procedural',
  description: 'Turf seen from above, drawn blade by blade: a mown lawn, long meadow grass, dry straw.',
  post: { relief: 0.3 },
  params: [
    { id: 'scale', label: 'Scale', type: 'range', min: 4, max: 28, step: 1, default: 12, hint: 'Higher = shorter, finer blades' },
    { id: 'density', label: 'Density', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'width', label: 'Blade width', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'curl', label: 'Curl', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'patches', label: 'Patchiness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'dry', label: 'Dry blades', type: 'range', min: 0, max: 1, step: 0.01, default: 0.08 },
    { id: 'stripes', label: 'Mowing stripes', type: 'range', min: 0, max: 4, step: 1, default: 0, hint: 'Pairs of light and dark stripes' },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Grass (dark to light)', type: 'gradient', default: [[0, '#0e2a0a'], [0.5, '#3d7a22'], [1, '#9ccb5a']] },
    { id: 'dryColor', label: 'Dry blades', type: 'color', default: '#c9b46e' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Lawn', category: 'Ground', params: { scale: 16, density: 0.8 } },
    { name: 'Meadow grass', category: 'Ground', params: { scale: 7, density: 0.7, width: 0.3, curl: 1, patches: 0.7, dry: 0.22, colors: [[0, '#10260a'], [0.5, '#4a7a24'], [1, '#b4cc62']] } },
    { name: 'Dry grass', category: 'Ground', params: { scale: 9, density: 0.5, width: 0.3, curl: 0.8, patches: 0.6, dry: 0.85, colors: [[0, '#2a2410'], [0.5, '#7b7a35'], [1, '#c2b866']], dryColor: '#dcc98a' } },
    { name: 'Striped lawn', category: 'Ground', params: { scale: 22, density: 1, stripes: 2, patches: 0.2, dry: 0 } },
  ],
  glsl: LIB + /* glsl */`
    // Blades are laid out on slanted grids so that they can point in 16 directions and still tile. Each
    // entry is a blade direction (a, b) and a second row (c, e) of a whole-number matrix with determinant 1.
    const vec4 GD[8] = vec4[8](
      vec4(0.0, 1.0, 0.0, 1.0), vec4(1.0, 0.0, 1.0, 0.0), vec4(1.0, 1.0, 0.0, 1.0), vec4(1.0, -1.0, 1.0, 0.0),
      vec4(2.0, 1.0, 0.0, 1.0), vec4(1.0, 2.0, 1.0, 0.0), vec4(2.0, -1.0, 0.0, -1.0), vec4(1.0, -2.0, 1.0, 0.0));

    vec4 generate(vec2 uv) {
      float Fb = floor(u_scale + 0.5);
      float asp = mix(7.0, 3.0, u_width);            // grid cells are this many times longer than wide
      float px = 1.0 / uRes;                         // one render pixel, in tile units
      int layers = 4 + int(u_density * 8.0 + 0.5);
      float pat = fbm(uv * 3.0 + 1.7, vec2(3.0), u_seed + 1.0, 3, 2.0, 0.5);
      float stripe = u_stripes > 0.5 ? 2.0 * smoothstep(-0.25, 0.25, sin(TAU * floor(u_stripes + 0.5) * uv.x)) - 1.0 : 0.0;
      vec3 c0 = ramp(u_colors, 0.0), c1 = ramp(u_colors, 0.5), c2 = ramp(u_colors, 1.0);
      float thin = clamp(1.0 - u_patches * 0.7 * (0.5 - 0.5 * pat), 0.3, 1.0);    // shorter blades in thin patches

      float wsum = 1.0, zsum = 0.0; vec3 csum = c0 * 0.3;     // starts with the dark ground between the blades
      LOOP(l, layers) {
        vec4 g = GD[l & 7];
        float dl = length(g.xy);
        float fb = l < 8 ? Fb : Fb * 0.7;
        vec2 F = max(vec2(1.0), floor(vec2(fb * asp / dl, fb * dl) + 0.5));
        vec2 q = vec2(g.y * uv.x - g.x * uv.y, g.z * uv.x + g.w * uv.y) * F;
        vec2 fl = floor(q), f = q - fl;
        ivec2 c = ivec2(fl), ip = ivec2(F + 0.5);
        uint s = floatBitsToUint(u_seed + 2.0 + 3.0 * float(l));
        float cw = 1.0 / (F.x * dl);                 // width of a grid cell, in tile units
        for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) for (int k = 0; k < 2; k++) {
          uint h = ihash(cellHash(c + ivec2(x, y), ip, s) + uint(k) * 0x9e3779b9U);
          uint h1 = ihash(h), h2 = ihash(h1), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4), h6 = ihash(h5), h7 = ihash(h6);
          vec2 rc = vec2(float(x), float(y)) + vec2(hashf(h), hashf(h1)) - f;      // root, relative to this pixel
          float len = (0.45 + 0.4 * hashf(h2)) * thin * (hashf(h3) < 0.5 ? 1.0 : -1.0);
          float lean = hashf(h4) - 0.5;
          // from grid cells to tile units
          vec2 r = vec2(g.w * rc.x / F.x + g.x * rc.y / F.y, -g.z * rc.x / F.x + g.y * rc.y / F.y);
          vec2 bv = vec2(g.w * lean / F.x + g.x * len / F.y, -g.z * lean / F.x + g.y * len / F.y);
          float L = length(bv); vec2 d = bv / L;
          float t = -dot(r, d) / L;                  // 0 at the root, 1 at the tip
          float tc = clamp(t, 0.0, 1.0);
          float sd = d.y * r.x - d.x * r.y - (hashf(h5) - 0.5) * 0.28 * u_curl * cw * tc * tc;
          float hw = 0.17 * cw * pow(1.0 - tc, 0.7) * mix(0.6, 1.0, smoothstep(0.0, 0.3, tc));
          float cov = clamp((min(hw + 0.5 * px, 0.3 * cw) - abs(sd)) / px, 0.0, 1.0) * clamp(2.0 * hw / px, 0.0, 1.0)
            * clamp(t * L / px + 0.5, 0.0, 1.0) * clamp((1.0 - t) * L / px + 0.5, 0.0, 1.0);
          if (cov <= 0.0) continue;
          float tone = hashf(h7);
          float z = 0.42 * hashf(h6) + 0.58 * tc;
          float lit = clamp(0.1 + 0.62 * tc + 0.34 * (tone - 0.5) + 0.25 * u_patches * pat + 0.12 * stripe, 0.0, 1.0);
          vec3 bc = lit < 0.5 ? mix(c0, c1, lit * 2.0) : mix(c1, c2, lit * 2.0 - 1.0);
          float dryB = smoothstep(0.0, 0.2, u_dry * (1.0 - 0.6 * u_patches * pat) - hashf(ihash(h7)));
          bc = mix(bc, u_dryColor * (0.5 + 0.6 * tc), max(dryB, 0.3 * u_dry * smoothstep(0.6, 1.0, tc)));
          // the two halves of a folded blade catch the light differently
          bc *= 1.0 + 0.16 * clamp(sd / max(hw, px), -1.0, 1.0) * dot(vec2(-d.y, d.x), vec2(-0.6, 0.8));
          bc *= mix(0.35, 1.0, z);
          float w = cov * exp(36.0 * z);
          wsum += w; csum += w * bc; zsum += w * z;
        }
      }
      return vec4(csum / wsum, 0.05 + 0.9 * zsum / wsum);
    }`,
});

// ------------------------------------------------------------------------------------------------ sand
const sand = defineShaderGenerator({
  id: 'sand',
  name: 'Sand',
  kind: 'procedural',
  description: 'Wind-blown sand: fine beach sand, forking ripples, or dunes with slip faces seen from the air.',
  post: { relief: 0.8 },
  params: [
    {
      id: 'direction', label: 'Ripple direction', type: 'select', default: 'ne',
      options: [{ value: 'e', label: 'Upright' }, { value: 'ne', label: 'Diagonal' }, { value: 'n', label: 'Level' }, { value: 'nw', label: 'Other diagonal' }],
    },
    { id: 'ripples', label: 'Ripple height', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'scale', label: 'Ripples across', type: 'range', min: 6, max: 60, step: 1, default: 24 },
    { id: 'irregular', label: 'Irregularity', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'dunes', label: 'Dune height', type: 'range', min: 0, max: 1, step: 0.01, default: 0.25 },
    { id: 'duneScale', label: 'Dunes across', type: 'range', min: 1, max: 6, step: 1, default: 2, show: p => p.dunes > 0 },
    { id: 'grain', label: 'Grain', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'pebbles', label: 'Pebbles and shells', type: 'range', min: 0, max: 1, step: 0.01, default: 0.15 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Sand (dark to light)', type: 'gradient', default: [[0, '#a88d63'], [0.5, '#d6bf92'], [1, '#f0e2bd']] },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Beach sand', category: 'Ground', params: { ripples: 0.3, scale: 30, irregular: 0.8, dunes: 0.3, duneScale: 1, grain: 0.85, pebbles: 0.35 } },
    { name: 'Rippled sand', category: 'Ground', params: { ripples: 1, scale: 18, irregular: 0.45, dunes: 0.12, grain: 0.5, pebbles: 0 } },
    { name: 'Desert dunes', category: 'Ground', params: { ripples: 0.35, scale: 44, irregular: 0.4, dunes: 1, duneScale: 2, grain: 0.3, pebbles: 0, colors: [[0, '#9a5a28'], [0.5, '#d9964f'], [1, '#f3c98a']] } },
    { name: 'Black sand', category: 'Ground', params: { ripples: 0.5, scale: 26, dunes: 0.2, grain: 1, pebbles: 0.2, colors: [[0, '#0e0e10'], [0.5, '#2c2b2e'], [1, '#5c5a5c']] } },
  ],
  glsl: LIB + /* glsl */`
    vec4 generate(vec2 uv) {
      vec2 e = u_direction == 0 ? vec2(1.0, 0.0) : (u_direction == 1 ? vec2(1.0, 1.0) : (u_direction == 2 ? vec2(0.0, 1.0) : vec2(-1.0, 1.0)));
      float el = length(e);
      vec2 en = e / el, ep = vec2(-en.y, en.x);
      float Nr = floor(u_scale + 0.5);
      float Nd = max(1.0, floor(u_duneScale / el + 0.5));

      // dunes: long winding crests, a gentle slope upwind and a steep slip face downwind
      vec2 wv = warp2(uv * 2.0, vec2(2.0), u_seed + 1.0, 3, 0.5);
      float th = TAU * (Nd * dot(e, uv) + 0.22 * wv.x);
      float c0 = cos(th), s0 = sin(th);
      float dune = -(s0 + s0 * c0 + 0.22 * s0 * (4.0 * c0 * c0 - 1.0));
      float lee = smoothstep(-0.8, -2.0, -(c0 + 2.0 * c0 * c0 - 1.0 + 0.66 * c0 * (4.0 * c0 * c0 - 3.0))) * smoothstep(0.0, 0.3, u_dunes);
      float h = 0.5 + 0.3 * u_dunes * (0.55 + 0.3 * wv.y) * dune;

      // wind ripples: many waves of nearly the same length and direction; where they cancel, ripples fork
      vec2 Z = vec2(0.0);
      LOOP(i, 16) {
        vec3 r = hash33(vec3(float(i) + 0.5, u_seed, 3.0)) - 0.5;
        vec2 k = floor(Nr * (en + (0.1 + 0.9 * u_irregular) * (0.25 * r.x * en + 0.7 * r.y * ep)) + 0.5);
        float ph = TAU * (dot(k, uv) + r.z + 1.5 * wv.y);
        Z += vec2(cos(ph), sin(ph));
      }
      float zl = length(Z);
      vec2 cs = Z / max(zl, 1e-4);
      float rip = -(cs.y + 0.6 * cs.y * cs.x + 0.13 * cs.y * (4.0 * cs.x * cs.x - 1.0)) * smoothstep(0.2, 3.0, zl);
      h += 0.1 * u_ripples * rip * (1.0 - 0.9 * lee) * aaw(Nr * 2.0);

      // grains, a few light and dark ones standing out, slow drifts of tone
      float sp = fbmA(uv * 96.0, vec2(96.0), u_seed + 4.0, 5, 0.85);
      float vn = vnoise(uv * 420.0, vec2(420.0), u_seed + 5.0);
      float speck = (smoothstep(0.84, 0.96, vn) - smoothstep(0.18, 0.05, vn)) * aaw(420.0);
      float tone = fbm(uv * 3.0 + 2.2, vec2(3.0), u_seed + 6.0, 3, 2.0, 0.5);
      vec3 col = ramp(u_colors, 0.52 + 0.5 * (h - 0.5) + u_grain * (0.22 * sp + 0.3 * speck) + 0.15 * tone);
      h += 0.012 * u_grain * sp;

      if (u_pebbles > 0.001) {
        vec2 pb = pebbles(uv * 22.0 + 0.2 * wv + 3.1, vec2(22.0), u_seed + 8.0, 0.5 * u_pebbles);
        vec3 sc = mix(vec3(0.34, 0.32, 0.31), vec3(0.95, 0.92, 0.86), smoothstep(0.3, 0.75, pb.y)) * (0.75 + 0.5 * pb.x);
        col = mix(col, sc, smoothstep(0.25, 0.4, pb.x));
        h += 0.07 * max(0.0, pb.x - 0.25);
      }
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ gravel
const gravel = defineShaderGenerator({
  id: 'gravel',
  name: 'Gravel',
  kind: 'procedural',
  description: 'Loose stones in three sizes: water-worn pebbles or sharp broken chips.',
  post: { relief: 0.8 },
  params: [
    { id: 'scale', label: 'Scale', type: 'range', min: 3, max: 20, step: 1, default: 8, hint: 'Higher = smaller stones' },
    { id: 'roundness', label: 'Roundness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.2, hint: '0 = broken chips, 1 = smooth pebbles' },
    { id: 'density', label: 'Large stones', type: 'range', min: 0, max: 1, step: 0.01, default: 0.85 },
    { id: 'speckle', label: 'Surface speckle', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'variation', label: 'Colour variety', type: 'range', min: 0, max: 1, step: 0.01, default: 0.8 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Stone colours', type: 'gradient', default: [[0, '#55524e'], [0.35, '#8a857c'], [0.7, '#b3a996'], [1, '#d8d2c4']] },
    { id: 'gapColor', label: 'Between the stones', type: 'color', default: '#2a2622' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Gravel', category: 'Ground', params: {} },
    { name: 'River pebbles', category: 'Ground', params: { scale: 5, roundness: 1, density: 1, speckle: 0.35, colors: [[0, '#3b3a3c'], [0.3, '#77706a'], [0.55, '#a58e75'], [0.8, '#c9c0b2'], [1, '#e9e4da']] } },
    { name: 'Pea gravel', category: 'Ground', params: { scale: 13, roundness: 0.9, density: 1, colors: [[0, '#7a5a3c'], [0.4, '#b08a5e'], [0.75, '#d3b890'], [1, '#efe3cc']], gapColor: '#3a2c1e' } },
    { name: 'Marble chips', category: 'Ground', params: { scale: 9, roundness: 0, density: 1, speckle: 0.2, variation: 0.5, colors: [[0, '#b9b9b6'], [0.5, '#e2e1dc'], [1, '#fbfaf6']], gapColor: '#6b6a66' } },
    { name: 'Slate chips', category: 'Ground', params: { scale: 7, roundness: 0.05, density: 1, speckle: 0.3, colors: [[0, '#1c1d21'], [0.5, '#3a3d44'], [1, '#666a72']], gapColor: '#0c0c0e' } },
  ],
  glsl: LIB + /* glsl */`
    // One layer of loose stones, one candidate per cell: vec2(height 0..1, a random tone per stone).
    // rnd 1 = water-worn domes, 0 = broken chips with a flat top and five straight facets.
    vec2 stones(vec2 p, vec2 per, float seed, float density, float rnd) {
      ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
      vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
      float hmax = 0.0, wsum = 1.0, tsum = 0.5;
      for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        uint h = cellHash(c + ivec2(x, y), ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4);
        if (hashf(h4) > density) continue;
        vec2 q = vec2(float(x), float(y)) + 0.3 + 0.4 * vec2(hashf(h), hashf(h2)) - f;
        float ang = hashf(h3) * TAU, ca = cos(ang), sa = sin(ang);
        q = vec2(ca * q.x + sa * q.y, -sa * q.x + ca * q.y);
        float r = 0.34 + 0.3 * hashf(h5);              // big enough to lean on the neighbours
        q.y *= 1.0 + 0.5 * hashf(ihash(h5));
        q /= r;
        float lq = length(q);
        float dome = sqrt(max(0.0, 1.0 - lq * lq));
        float chip = min(0.55 + 0.45 * hashf(ihash(h5 ^ 0x2545f491U)), (1.15 - lq) * 3.0);
        uint hf = h5;
        for (int i = 0; i < 5; i++) {
          hf = ihash(hf); float a = (float(i) + 0.5 * hashf(hf)) * TAU / 5.0;
          hf = ihash(hf); float rr = 0.62 + 0.38 * hashf(hf);
          hf = ihash(hf); chip = min(chip, (rr - dot(q, vec2(cos(a), sin(a)))) * (1.2 + 2.5 * hashf(hf)));
        }
        float b = mix(max(chip, 0.0), dome, rnd) * (0.45 + 0.9 * r);
        float w = exp(30.0 * b) - 1.0;
        hmax = max(hmax, b); wsum += w; tsum += w * hashf(ihash(h5 ^ 0x68bc21ebU));
      }
      return vec2(hmax, tsum / wsum);
    }

    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 wv = warp2(uv * S, vec2(S), u_seed + 1.0, 2, 0.5);
      // three sizes: big stones on top, smaller ones filling the gaps below them
      float H = 0.0, wsum = 1.0, tsum = 0.0, xsum = 0.0;
      LOOP(i, 3) {
        float k = i == 0 ? 1.0 : (i == 1 ? 2.0 : 4.0);
        vec2 st = stones(uv * S * k + 0.25 * wv + 7.3 * float(i), vec2(S * k), u_seed + 2.0 + float(i), i == 0 ? u_density : 1.0, u_roundness);
        float hh = st.x * (i == 0 ? 0.56 : (i == 1 ? 0.42 : 0.3)) + (i == 0 ? 0.42 : (i == 1 ? 0.2 : 0.0)) * smoothstep(0.0, 0.1, st.x);
        float w = exp(40.0 * hh) - 1.0;
        H = max(H, hh); wsum += w; tsum += w * st.y; xsum += w * st.x;
      }
      float cover = 1.0 - 1.0 / wsum;                 // 0 on the bare ground, 1 on a stone
      float tone = tsum / max(wsum - 1.0, 1e-5), dome = xsum / max(wsum - 1.0, 1e-5);
      float sp = fbmA(uv * S * 16.0, vec2(S * 16.0), u_seed + 6.0, 3, 0.7);
      vec3 col = ramp(u_colors, clamp(0.5 + u_variation * (tone - 0.5) * 1.6 + 0.12 * u_speckle * sp, 0.0, 1.0));
      col *= (1.0 + 0.3 * u_speckle * sp) * mix(0.5, 1.0, smoothstep(0.0, 0.35, dome)) * mix(0.6, 1.0, smoothstep(0.0, 0.55, H));
      col = mix(u_gapColor * (0.8 + 0.4 * sp), col, cover);
      return vec4(col, clamp(0.04 + 0.92 * H + 0.012 * sp, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ rock
// Helpers shared by rock, bark, moss and leaves.
const ROCKLIB = /* glsl */`
// Segments of uneven length along a line, one unit each on average: rock beds up a cliff, blocks along a
// bed. 'row' selects an independent set of boundaries; per = (segments, rows) per repeat; jit < 1.
// Returns vec3(segment index, position inside it 0..1, its length).
vec3 segment(float b, float row, vec2 per, float seed, float jit) {
  float k = floor(b), i = k;
  float B0 = k + jit * (cellRand(vec2(k, row), per, seed) - 0.5), B1;
  if (b < B0) {
    i = k - 1.0; B1 = B0; B0 = i + jit * (cellRand(vec2(i, row), per, seed) - 0.5);
  } else {
    B1 = k + 1.0 + jit * (cellRand(vec2(k + 1.0, row), per, seed) - 0.5);
    if (b >= B1) { i = k + 1.0; B0 = B1; B1 = i + 1.0 + jit * (cellRand(vec2(i + 1.0, row), per, seed) - 0.5); }
  }
  return vec3(i, (b - B0) / (B1 - B0), B1 - B0);
}

// Broken stone: every cell is one flat facet tilted its own way, so the surface is made of planes that meet
// at sharp angles. Returns vec3(height about -0.5..1, how much the facet faces the top-left light -1..1,
// a distance to the facet border).
vec3 facets(vec2 p, vec2 per, float seed) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float d1 = 1e9, d2 = 1e9; vec2 best = vec2(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4);
    vec2 q = vec2(o) + 0.1 + 0.8 * vec2(hashf(h), hashf(h2)) - f;
    float d = dot(q, q);
    if (d < d1) {
      d2 = d1; d1 = d;
      vec2 g = (vec2(hashf(h3), hashf(h4)) - 0.5) * 1.6;
      best = vec2(0.5 * hashf(h5) - dot(q, g), -dot(g, vec2(-0.6, 0.8)));
    } else if (d < d2) { d2 = d; }
  }
  return vec3(best, sqrt(d2) - sqrt(d1));
}
`;

const ROCK_KINDS = ['granite', 'sandstone', 'slate', 'cliff', 'limestone'];
const rock = defineShaderGenerator({
  id: 'rock',
  name: 'Rock',
  kind: 'procedural',
  description: 'Natural rock faces: layered cliffs split by joints, banded sandstone, granite boulders, slate, pitted limestone.',
  post: { relief: 0.7 },
  params: [
    {
      id: 'kind', label: 'Rock type', type: 'select', default: 'cliff',
      options: [
        { value: 'cliff', label: 'Cliff (beds and joints)' }, { value: 'sandstone', label: 'Sandstone (banded layers)' },
        { value: 'granite', label: 'Granite (crystals)' }, { value: 'slate', label: 'Slate (layered plates)' },
        { value: 'limestone', label: 'Limestone / travertine' },
      ],
    },
    { id: 'scale', label: 'Feature size', type: 'range', min: 2, max: 12, step: 1, default: 5, hint: 'Higher = thinner beds, smaller blocks and crystals' },
    { id: 'layers', label: 'Layering', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, show: p => p.kind !== 'granite', hint: 'How different the beds are from one another' },
    { id: 'facets', label: 'Broken faces', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, hint: 'Angular chipped planes' },
    { id: 'cracks', label: 'Cracks and joints', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'grain', label: 'Fine grain', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'pits', label: 'Pits and holes', type: 'range', min: 0, max: 1, step: 0.01, default: 0, show: p => p.kind !== 'granite' && p.kind !== 'slate' },
    { id: 'stain', label: 'Weathering', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, hint: 'Dark streaks running down the face and rusty stains' },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Stone (dark to light)', type: 'gradient', default: [[0, '#3a352f'], [0.5, '#7a7166'], [1, '#b9b0a2']] },
    { id: 'minerals', label: 'Dark crystals', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, show: p => p.kind === 'granite' },
    { id: 'fleck', label: 'Dark crystal colour', type: 'color', default: '#161617', show: p => p.kind === 'granite' },
    { id: 'accentAmt', label: 'Pink feldspar', type: 'range', min: 0, max: 1, step: 0.01, default: 0, show: p => p.kind === 'granite' },
    { id: 'accent', label: 'Feldspar colour', type: 'color', default: '#d28f80', show: p => p.kind === 'granite' && p.accentAmt > 0 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Cliff face', category: 'Stone', params: {} },
    { name: 'Red sandstone', category: 'Stone', params: { kind: 'sandstone', scale: 4, layers: 0.8, facets: 0.35, cracks: 0.25, grain: 0.6, pits: 0.1, stain: 0.35, colors: [[0, '#6e2f1a'], [0.35, '#a9532d'], [0.7, '#d38a55'], [1, '#ecc79a']] } },
    { name: 'Grey granite', category: 'Stone', params: { kind: 'granite', scale: 5, facets: 0.7, cracks: 0.3, grain: 0.5, stain: 0.25, colors: [[0, '#55575a'], [0.5, '#9a9b99'], [1, '#d4d4d0']] } },
    { name: 'Pink granite', category: 'Stone', params: { kind: 'granite', scale: 4, minerals: 0.3, accentAmt: 0.9, facets: 0.4, cracks: 0.1, stain: 0.1, colors: [[0, '#6a5a58'], [0.5, '#a49893'], [1, '#d9d2cc']] } },
    { name: 'Slate', category: 'Stone', params: { kind: 'slate', scale: 5, layers: 0.6, facets: 0.3, grain: 0.4, cracks: 0, stain: 0.1, colors: [[0, '#1b1f24'], [0.5, '#3a4148'], [1, '#6a737b']] } },
    { name: 'Limestone cliff', category: 'Stone', params: { kind: 'limestone', scale: 4, layers: 0.5, facets: 0.45, cracks: 0.55, grain: 0.4, pits: 0.25, stain: 0.6, colors: [[0, '#6f6a60'], [0.5, '#b4ad9e'], [1, '#e2ddd0']] } },
    { name: 'Travertine', category: 'Stone', params: { kind: 'limestone', scale: 6, layers: 0.9, facets: 0, cracks: 0.1, grain: 0.35, pits: 0.6, stain: 0.05, colors: [[0, '#a68b68'], [0.5, '#d8c4a2'], [1, '#f2e7d0']] }, post: { relief: 0.5 } },
  ],
  defines: p => ({ KIND: Math.max(0, ROCK_KINDS.indexOf(p.kind)) }),
  glsl: LIB + ROCKLIB + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      float px = uPixel;
      vec2 wv = warp2(uv * 3.0, vec2(3.0), u_seed + 1.0, 3, 0.5);
      float tone = fbm(uv * 2.0 + 4.1, vec2(2.0), u_seed + 2.0, 3, 2.0, 0.5);
      float rough = fbmA(uv * 32.0 + 0.4 * wv, vec2(32.0), u_seed + 3.0, 5, 0.6);
      float gr = u_grain * fbmA(uv * 160.0, vec2(160.0), u_seed + 4.0, 3, 0.75);

      // ---- broken faces at two sizes
      vec3 fc[2];
      LOOP(i, 2) {
        float k = max(1.0, floor(S * (i == 0 ? 1.0 : 3.0) + 0.5));
        fc[i] = facets(uv * k + 0.35 * wv, vec2(k), u_seed + 5.0 + float(i));
      }
      float fh = u_facets * (0.65 * fc[0].x + 0.35 * fc[1].x);
      float flit = u_facets * (0.6 * fc[0].y + 0.4 * fc[1].y);
      float chip = u_facets * (1.0 - smoothstep(0.0, 0.05 + S * px * 2.0, fc[0].z + 0.02 * rough));
      vec3 col; float h;

#if KIND == 1 || KIND == 3 || KIND == 4
      // ---- beds of uneven thickness stacked up the face, each split into blocks by vertical joints
      float Nb = max(2.0, floor(S * (KIND == 3 ? 0.9 : (KIND == 1 ? 1.2 : 1.4)) + 0.5));
      float b = uv.y * Nb + 0.22 * wv.x + 0.12 * fh + 0.06 * rough;
      vec3 bd = segment(b, 0.0, vec2(Nb, 1.0), u_seed + 6.0, 0.8);
      vec3 br = cellRand3(vec2(bd.x, 0.0), vec2(Nb, 1.0), u_seed + 7.0);       // hardness, tone, joint spacing
      float hardUp = cellRand(vec2(bd.x + 1.0, 0.0), vec2(Nb, 1.0), u_seed + 7.0);
      float thick = bd.z / Nb;
      float dBed = min(bd.y, 1.0 - bd.y) * thick;

      float Nj = max(1.0, floor(S * (0.5 + 1.5 * br.z) * (KIND == 3 ? 1.0 : 0.6) + 0.5));
      float xj = uv.x * Nj + 9.0 * br.y + 0.2 * wv.y + 0.5 * (br.x - 0.5) * (bd.y - 0.5) + Nj * (0.012 * fh + 0.02 * rough);
      vec3 jd = segment(xj, bd.x, vec2(Nj, Nb), u_seed + 8.0, 0.7);
      float blockW = jd.z / Nj;
      vec2 jw = vec2(cellRand(vec2(jd.x, bd.x), vec2(Nj, Nb), u_seed + 9.0), cellRand(vec2(jd.x + 1.0, bd.x), vec2(Nj, Nb), u_seed + 9.0));
      vec3 rb = cellRand3(vec2(jd.x, bd.x), vec2(Nj, Nb), u_seed + 10.0);

      float jk = KIND == 3 ? 1.0 : (KIND == 4 ? 0.7 : 0.35);
      // only some joints are open, and each one gapes in places and closes up in others
      vec2 open = step(1.0 - u_cracks * jk * 0.9, 1.0 - jw);
      float along = smoothstep(-0.25, 0.35, rough + 0.4 * (rb.x - 0.5));
      vec2 cw = (0.001 + 0.009 * u_cracks * jk * (0.3 + 0.7 * jw)) * open * along;
      vec2 dj = vec2(jd.y, 1.0 - jd.y) * blockW + 0.003 * rough;
      // many joints die out part of the way down the bed
      vec2 reach = vec2(cellRand(vec2(jd.x, bd.x), vec2(Nj, Nb), u_seed + 11.0), cellRand(vec2(jd.x + 1.0, bd.x), vec2(Nj, Nb), u_seed + 11.0));
      open *= smoothstep(reach * 0.8 - 0.1, reach * 0.8, vec2(bd.y));
      vec2 gj = (1.0 - smoothstep(cw * 0.4, cw + 1.5 * px, dj)) * open * along;
      // bedding planes: a thin shadowed seam that opens wide under the harder beds
      float pw = (0.0008 + 0.006 * u_layers * smoothstep(0.2, 0.8, hardUp)) * smoothstep(-0.3, 0.3, rough + 0.3 * tone);
      float gapB = (1.0 - smoothstep(pw * 0.4, pw + 1.5 * px, dBed + 0.003 * rough)) * smoothstep(0.0, 0.001, pw);
      float gap = max(gapB, max(gj.x, gj.y));
      float dE = min(dBed, min(dj.x + (1.0 - open.x), dj.y + (1.0 - open.y)));
      float bevel = smoothstep(0.0, 0.03 + 0.03 * u_facets, dE + 0.012 * rough);
      float tilt = (rb.x - 0.5) * (jd.y - 0.5) * 0.25 + (rb.y - 0.5) * (bd.y - 0.5) * 0.2;
      // a harder bed above overhangs and shades the top of this one
      float shadow = smoothstep(0.55, 1.0, bd.y) * clamp(2.0 * (hardUp - br.x), 0.0, 1.0) * u_layers;

      float x = 0.5 + u_layers * 0.55 * (br.y - 0.5) + 0.06 * (rb.z - 0.5) + 0.22 * rough + 0.16 * tone + 0.3 * flit + 0.35 * gr;
  #if KIND == 1
      // sandstone: fine cross-bedded laminae, slanting differently in every bed
      float NL = Nb * 10.0;
      float m = floor((rb.y - 0.5) * 3.0 + 0.5) + floor((br.z - 0.5) * 5.0 + 0.5);
      float lam = sin(TAU * (uv.y * NL + m * uv.x + 0.25 * wv.x)) * aaw(NL * 2.0);
      x += 0.1 * u_layers * lam;
  #endif
      col = ramp(u_colors, x);
      col *= (0.8 + 0.2 * bevel) * (1.0 - 0.7 * gap) * (1.0 - 0.45 * shadow) * (1.0 - 0.3 * chip);
      h = 0.35 + 0.3 * u_layers * (br.x - 0.5) + 0.14 * bevel + tilt + 0.16 * fh + 0.06 * rough + 0.04 * gr
        - 0.3 * gap - 0.04 * shadow;
  #if KIND == 1
      h += 0.012 * u_layers * lam;
  #endif
#elif KIND == 0
      // ---- granite: interlocking crystals of feldspar, quartz and dark mica on a broken boulder face
      float G = S * 9.0, Gf = S * 23.0;
      vec3 wc[2];
      LOOP(i, 2) wc[i] = worley(uv * (i == 0 ? G : Gf) + 0.3 * wv, vec2(i == 0 ? G : Gf), u_seed + 11.0 + float(i), 1.0);
      float r = wc[0].z, r2 = wc[1].z;
      float ce = wc[0].y - wc[0].x;
      float dkAmt = 0.4 * u_minerals;
      float qz = smoothstep(0.30, 0.31, r) * (1.0 - smoothstep(0.58, 0.59, r));
      float dk = smoothstep(1.0 - dkAmt - 0.01, 1.0 - dkAmt, r) * step(0.001, dkAmt);
      float fl = smoothstep(1.0 - 0.6 * dkAmt - 0.01, 1.0 - 0.6 * dkAmt, r2) * step(0.001, dkAmt) * aaw(Gf);
      vec3 fel = mix(ramp(u_colors, 0.72), u_accent, u_accentAmt) * (0.82 + 0.3 * fract(r * 17.3));
      vec3 qtz = ramp(u_colors, 0.3 + 0.25 * fract(r * 9.1)) * 0.95;
      col = mix(fel, qtz, qz);
      col = mix(col, u_fleck * (0.8 + 0.6 * fract(r * 5.3)), dk);
      col = mix(col, u_fleck, 0.85 * fl);
      float gap = (1.0 - smoothstep(0.0, 0.08 + G * px * 1.5, ce)) * aaw(G);
      col *= (1.0 - 0.2 * gap) * (1.0 + 0.4 * gr) * (1.0 + 0.1 * tone) * (1.0 + 0.35 * flit) * (1.0 + 0.12 * rough);
      col *= 1.0 - 0.4 * chip;
      h = 0.42 + 0.3 * fh + 0.025 * qz - 0.02 * dk - 0.02 * gap + 0.05 * rough + 0.04 * gr - 0.06 * chip;
#else
      // ---- slate: stacked cleavage plates with stepped, flaking edges and fine striations
      vec2 per = vec2(S, S * 5.0);
      vec2 p = uv * per + vec2(0.5 * wv.x, 0.15 * wv.y);
      Voronoi vo = voronoi(p, per, u_seed + 8.0, 0.95);
      float r = vo.id;
      float ledge = smoothstep(0.0, 0.1 + per.x * px * 1.5, vo.edge);
      vec2 q = p - vo.point;
      float tilt = dot(q, vec2(cos(r * TAU), 0.3 * sin(r * TAU)));
      float str = fbmA(uv * vec2(6.0, 48.0), vec2(6.0, 48.0), u_seed + 9.0, 4, 0.6);
      float x = 0.4 + 0.22 * (r - 0.5) + 0.2 * str * (0.4 + u_layers) + 0.12 * tone + 0.4 * gr + 0.08 * flit;
      col = ramp(u_colors, x) * (1.0 + 0.45 * tilt) * (1.0 + 0.35 * (1.0 - ledge));
      col *= 1.0 - 0.6 * (1.0 - smoothstep(0.0, 0.025 + per.x * px, vo.edge));
      h = 0.3 + 0.4 * r + 0.15 * tilt + 0.06 * str * u_layers - 0.14 * (1.0 - ledge) + 0.05 * gr + 0.05 * fh;
#endif

#if KIND == 1 || KIND == 3 || KIND == 4
      // ---- pits: round holes, stretched along the beds in limestone and travertine
      if (u_pits > 0.001) {
        float asp = KIND == 4 ? 3.0 : 1.0;
        float cov = 0.0;
        LOOP(i, 2) {
          float Pm = S * (i == 0 ? 8.0 : 20.0);
          float dm = u_pits * (0.3 + 0.7 * br.y);
          cov = max(cov, dashes(vec2(uv.x * Pm, uv.y * Pm * asp) + 0.3 * wv, vec2(Pm, Pm * asp), u_seed + 13.0 + float(i), 0.35, dm) * aaw(Pm * 2.0));
        }
        cov *= 1.0 - gap;
        col *= 1.0 - 0.45 * cov;
        col = mix(col, col * vec3(1.0, 0.88, 0.76), 0.4 * cov);
        h -= 0.2 * cov;
      }
#endif

#if KIND == 0 || KIND == 2
      // ---- hairline fractures wandering across the stone
      float cn = fbm(uv * 3.0 + 0.5 * wv + 7.3, vec2(3.0), u_seed + 12.0, 4, 2.0, 0.55);
      float crk = (1.0 - smoothstep(0.0, 0.004 + 0.012 * u_cracks + 1.5 * fwidth(cn), abs(cn))) * smoothstep(0.0, 0.4, u_cracks) * smoothstep(-0.35, 0.1, tone);
      col *= 1.0 - 0.7 * crk;
      h -= 0.2 * crk;
#endif

      // ---- weathering: dark streaks washed down the face, rusty iron stains, grime in the hollows
      float st = fbmA(uv * vec2(14.0, 2.0) + vec2(0.15 * wv.x, 1.7), vec2(14.0, 2.0), u_seed + 14.0, 4, 0.6);
      float sm = u_stain * smoothstep(-0.05, 0.45, st + 0.25 * tone);
#if KIND == 1 || KIND == 3 || KIND == 4
      sm *= 0.35 + 0.65 * bd.y;               // strongest just below each ledge, where the water runs off
#endif
      col = mix(col, col * vec3(0.58, 0.54, 0.5), 0.75 * sm);
      float rust = u_stain * smoothstep(0.25, 0.65, tone + 0.25 * st);
      col = mix(col, col * vec3(1.12, 0.84, 0.62), 0.45 * rust);
      col *= 1.0 - 0.35 * u_stain * (1.0 - smoothstep(0.15, 0.45, h));
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ bark
const BARK_KINDS = ['oak', 'pine', 'birch', 'beech', 'cork'];
const bark = defineShaderGenerator({
  id: 'bark',
  name: 'Tree bark',
  kind: 'procedural',
  description: 'Bark of many trees: deep oak furrows, flaking pine plates, white birch with dark marks, smooth beech, cork, with optional lichen.',
  post: { relief: 0.7 },
  params: [
    {
      id: 'kind', label: 'Tree', type: 'select', default: 'oak',
      options: [
        { value: 'oak', label: 'Oak (furrowed ridges)' }, { value: 'pine', label: 'Pine (flaking plates)' }, { value: 'birch', label: 'Birch (white, peeling)' },
        { value: 'beech', label: 'Beech (smooth)' }, { value: 'cork', label: 'Cork (thick, spongy)' },
      ],
    },
    { id: 'ridges', label: 'Pattern size', type: 'range', min: 4, max: 24, step: 1, default: 10, hint: 'Higher = more, finer ridges and plates' },
    { id: 'depth', label: 'Furrow depth', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, show: p => p.kind === 'oak' || p.kind === 'pine' || p.kind === 'cork' },
    { id: 'width', label: 'Furrow width', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, show: p => p.kind === 'oak' || p.kind === 'pine' || p.kind === 'cork' },
    { id: 'breaks', label: 'Cross splits', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35, show: p => p.kind === 'oak' || p.kind === 'cork' || p.kind === 'beech', hint: 'Breaks across the ridges' },
    { id: 'peel', label: 'Peeling strips', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, show: p => p.kind === 'birch' },
    { id: 'rough', label: 'Dark rough patches', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3, show: p => p.kind === 'birch' },
    { id: 'pits', label: 'Pores and marks', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.kind === 'birch' || p.kind === 'cork', hint: 'Birch: the dark horizontal dashes' },
    { id: 'fibre', label: 'Fibrous texture', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'lichen', label: 'Lichen', type: 'range', min: 0, max: 1, step: 0.01, default: 0 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Bark (dark to light)', type: 'gradient', default: [[0, '#2b2017'], [0.5, '#5d4b3b'], [1, '#8e7a65']] },
    { id: 'inner', label: 'Inner bark', type: 'color', default: '#6a3a22', hint: 'Seen inside furrows, under flakes and peeling strips' },
    { id: 'deep', label: 'Furrows and marks', type: 'color', default: '#150e09' },
    { id: 'lichenColor', label: 'Lichen', type: 'color', default: '#a9b48c', show: p => p.lichen > 0 },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Oak bark', category: 'Nature', params: { ridges: 8, depth: 0.85, width: 0.6, breaks: 0.45, lichen: 0.12 } },
    { name: 'Pine bark', category: 'Nature', params: { kind: 'pine', ridges: 9, depth: 0.8, width: 0.45, colors: [[0, '#2e2620'], [0.5, '#5f5246'], [1, '#93806c']], inner: '#a5532b', deep: '#160c07' } },
    { name: 'Birch bark', category: 'Nature', params: { kind: 'birch', ridges: 8, peel: 0.45, rough: 0.35, pits: 0.6, fibre: 0.4, colors: [[0, '#b4ada0'], [0.5, '#e4e0d5'], [1, '#faf8f2']], inner: '#c89a7a', deep: '#1d1a18' }, post: { relief: 0.45 } },
    { name: 'Beech bark', category: 'Nature', params: { kind: 'beech', breaks: 0.5, fibre: 0.4, lichen: 0.45, colors: [[0, '#6f6b64'], [0.5, '#a39e95'], [1, '#d0ccc3']], lichenColor: '#b3c09a' }, post: { relief: 0.4 } },
    { name: 'Cork', category: 'Nature', params: { kind: 'cork', ridges: 6, depth: 0.65, width: 0.6, breaks: 0.6, pits: 0.6, fibre: 0.3, colors: [[0, '#5a3a22'], [0.5, '#9a6b42'], [1, '#c99a68']], inner: '#7a3e1e', deep: '#2a170b' } },
    { name: 'Lichen-covered oak', category: 'Nature', params: { ridges: 7, depth: 0.9, width: 0.55, breaks: 0.5, lichen: 0.85, colors: [[0, '#2a2622'], [0.5, '#56514a'], [1, '#88827a']], inner: '#3e3024', lichenColor: '#9fb07a' } },
  ],
  defines: p => ({ KIND: Math.max(0, BARK_KINDS.indexOf(p.kind)) }),
  glsl: LIB + ROCKLIB + /* glsl */`
    vec4 generate(vec2 uv) {
      float N = floor(u_ridges + 0.5);
      float px = uPixel;
      vec2 wv = warp2(uv * vec2(4.0, 2.0), vec2(4.0, 2.0), u_seed + 1.0, 3, 0.5);
      float tone = fbm(uv * 3.0 + 4.1, vec2(3.0), u_seed + 2.0, 3, 2.0, 0.5);
      // fibres run up the trunk (round it, on birch)
      vec2 fper = vec2(N * 6.0, max(1.0, floor(N * 0.4)));
#if KIND == 2
      fper = fper.yx * vec2(1.0, 2.0);
#endif
      float fib = u_fibre * fbmA(uv * fper + 0.2 * wv, fper, u_seed + 3.0, 4, 0.7);
      float fine = fbmA(uv * 64.0, vec2(64.0), u_seed + 4.0, 3, 0.6);
      vec3 col; float h; float top = 1.0;

#if KIND == 0 || KIND == 1 || KIND == 4
      // ---- strips running up the trunk (ridges, or columns of plates), cut across into blocks
      float Ns = KIND == 1 ? max(2.0, floor(N * 0.5 + 0.5)) : N;
      float xs = uv.x * Ns + (KIND == 1 ? 0.3 : 0.55) * wv.x + (KIND == 1 ? 0.1 : 0.22) * pnoise(uv * vec2(Ns, 7.0), vec2(Ns, 7.0), u_seed + 17.0);
      vec3 sg = segment(xs, 0.0, vec2(Ns, 1.0), u_seed + 5.0, 0.7);
      vec3 sr = cellRand3(vec2(sg.x, 0.0), vec2(Ns, 1.0), u_seed + 6.0);
      float Nb = max(1.0, floor(Ns * (KIND == 1 ? 0.75 : (KIND == 4 ? 0.5 : 0.6)) + 0.5));
      float yb = uv.y * Nb + 9.0 * sr.x + 0.25 * wv.y + 0.12 * fine + (KIND == 1 ? 0.7 : 0.3) * (sr.z - 0.5) * (sg.y - 0.5);
      vec3 bk = segment(yb, sg.x, vec2(Nb, Ns), u_seed + 7.0, 0.8);
      vec3 kr = cellRand3(vec2(bk.x, sg.x), vec2(Nb, Ns), u_seed + 8.0);

      // furrow half-width (in strip widths) changes along the trunk; where it closes, ridges merge
      float opn = vnoise(vec2(xs, uv.y * 5.0), vec2(Ns, 5.0), u_seed + 9.0);
      float fw = (0.06 + 0.3 * u_width) * smoothstep(0.1, 0.55, opn + 0.3 * u_width + (KIND == 1 ? 0.3 : 0.0));
      float jag = 0.05 * fine + 0.04 * fib;
      float dx = min(sg.y, 1.0 - sg.y) * sg.z - fw + jag;       // distance into the ridge from the furrow wall
      float bIdx = bk.y < 0.5 ? bk.x : bk.x + 1.0;
      float hasSplit = KIND == 1 ? 1.0 : step(cellRand(vec2(bIdx, sg.x), vec2(Nb, Ns), u_seed + 10.0), u_breaks);
      float sw = KIND == 1 ? fw * 0.8 : 0.03 + 0.08 * u_width;
      float dy = mix(1e3, min(bk.y, 1.0 - bk.y) * bk.z * Ns / Nb - sw + jag, hasSplit);
      float d = min(dx, dy);
      float pxs = px * Ns;
      float inF = 1.0 - smoothstep(-pxs, pxs, d);
      float depthIn = clamp(-d / max(fw, 0.03), 0.0, 1.0);
      float ridge = smoothstep(0.0, KIND == 4 ? 0.3 : 0.3, d);
      top = ridge;

      float x = 0.3 + 0.4 * ridge + 0.3 * fib + 0.15 * tone + 0.2 * (kr.z - 0.5) + 0.12 * (sr.y - 0.5) + 0.1 * fine;
      col = ramp(u_colors, x);
      h = 0.5 + u_depth * (0.35 * ridge - 0.35 * depthIn) + 0.07 * fib + 0.03 * fine;
  #if KIND == 1
      // pine: every plate is a stack of thin flakes; the lower, fresher layers show red-orange
      float dome = clamp(d / 0.3, 0.0, 1.0);
      float lay = dome * 3.0 + 0.7 * fine + 0.4 * fib + 0.8 * kr.y;
      float tf = fract(lay), terr = floor(lay);
      float stepL = (1.0 - smoothstep(0.0, 0.1 + 1.5 * fwidth(lay), tf)) * smoothstep(0.0, 0.05, d);
      float fresh = (1.0 - smoothstep(0.5, 2.5, terr + tf * 0.5)) * smoothstep(0.0, 0.05, d) * (0.5 + 0.5 * kr.x);
      col = mix(col, u_inner * (0.8 + 0.4 * fib + 0.2 * kr.z), 0.85 * fresh);
      col *= 1.0 - 0.45 * stepL;
      col *= 1.0 + 0.1 * (kr.y - 0.5) * (bk.y - 0.5) * 4.0;
      h += 0.05 * u_depth * (terr + smoothstep(0.0, 0.3, tf)) + 0.08 * (kr.x - 0.5) * (bk.y - 0.5);
  #elif KIND == 4
      // cork: thick, spongy and pale on top, darker and rougher down the sides
      col *= 0.85 + 0.25 * smoothstep(0.1, 0.4, d);
  #endif
      // the walls of the furrows show the inner bark, the bottoms are almost black
      col = mix(col, u_inner * (0.75 + 0.5 * fib), (1.0 - ridge) * (1.0 - inF) * 0.7);
      col = mix(col, u_inner * 0.6, inF * (1.0 - depthIn) * 0.7);
      col = mix(col, u_deep * (0.8 + 0.4 * fine), inF * smoothstep(0.0, 0.7, depthIn));
#elif KIND == 2
      // ---- birch: papery white bark in horizontal strips, some curling away from the trunk
      float streak = fbmA(uv * vec2(3.0, 64.0) + 0.3 * wv, vec2(3.0, 64.0), u_seed + 8.0, 4, 0.6);
      col = ramp(u_colors, 0.72 + 0.14 * streak + 0.12 * tone + 0.15 * fib);
      h = 0.5 + 0.02 * streak + 0.03 * fib;
      if (u_peel > 0.001) {
        float Np = max(2.0, floor(N * 0.8 + 0.5));
        vec3 pb = segment(uv.y * Np + 0.2 * wv.x, 0.0, vec2(Np, 1.0), u_seed + 11.0, 0.8);
        float pr = vnoise(vec2(uv.x * 5.0 + 0.5 * wv.y, pb.x), vec2(5.0, Np), u_seed + 12.0);
        float on = smoothstep(1.0 - u_peel, 1.0 - u_peel + 0.12, pr);
        float db = pb.y * pb.z / Np;                                   // height above the strip's lower edge
        float cw = 0.006 + 0.018 * on;
        float curl = on * (1.0 - smoothstep(cw * 0.7, cw, db));
        float under = on * (1.0 - smoothstep(cw, cw * 2.5, db)) * (1.0 - curl);
        float lipL = (1.0 - smoothstep(0.0, 1.5 * px, abs(db - cw))) * on;
        col = mix(col, u_inner * (0.9 + 0.2 * fib), 0.75 * curl);
        col *= 1.0 - 0.3 * under - 0.4 * lipL;
        h += on * (0.12 * curl * sin(PI * clamp(db / cw, 0.0, 1.0)) - 0.04 * under);
      }
      // dark rough bark in diamond-ish patches, cracked across
      float pt = fbm(uv * vec2(2.0, 7.0) + 0.3 * wv + 2.2, vec2(2.0, 7.0), u_seed + 9.0, 3, 2.0, 0.5);
      float rv = pt + 0.1 * fine + 0.45 * u_rough - 0.47;
      float rp = smoothstep(0.0, 0.03 + fwidth(rv), rv) * step(0.001, u_rough);
      float rcr = smoothstep(0.2, 0.6, fbmA(uv * vec2(6.0, 48.0), vec2(6.0, 48.0), u_seed + 13.0, 3, 0.6));
      col = mix(col, mix(u_deep, ramp(u_colors, 0.2), 0.35 * rcr) * (0.8 + 0.5 * fine), rp * 0.95);
      h += rp * (-0.08 + 0.12 * rcr);
#elif KIND == 3
      // ---- beech: smooth grey skin with soft blotches and faint wrinkles
      float Nw = max(1.0, floor(N * 0.6));
      float wn = pnoise(vec2(uv.x * Nw, uv.y * Nw * 5.0) + 0.6 * wv, vec2(Nw, Nw * 5.0), u_seed + 9.0);
      float line = (1.0 - smoothstep(0.0, 0.12 + 1.5 * fwidth(wn), abs(wn))) * u_breaks * smoothstep(-0.2, 0.3, tone);
      float blot = fbmA(uv * 6.0 + 1.3, vec2(6.0), u_seed + 8.0, 4, 0.6);
      col = ramp(u_colors, 0.5 + 0.35 * tone + 0.25 * blot + 0.2 * fib);
      col *= 1.0 - 0.3 * line;
      h = 0.5 + 0.04 * tone + 0.03 * blot + 0.04 * fib - 0.08 * line;
#endif

#if KIND == 2 || KIND == 4
      // ---- lenticels (birch: long thin dark dashes) and pores (cork)
      if (u_pits > 0.001) {
        float asp = KIND == 2 ? 8.0 : 1.0;
        float cov = 0.0;
        LOOP(i, 2) {
          float Lx = (KIND == 2 ? floor(1.2 * N + 0.5) : 3.0 * N) * (i == 0 ? 1.0 : 2.0);
          cov = max(cov, (i == 0 ? 1.0 : 0.7) * dashes(vec2(uv.x * Lx, uv.y * Lx * asp) + 0.3 * wv, vec2(Lx, Lx * asp), u_seed + 16.0 + float(i), 0.45, (KIND == 2 ? 0.35 : 0.6) * u_pits) * aaw(Lx * 2.0));
        }
        cov *= top;
        col = mix(col, u_deep * (0.9 + 0.5 * fine), 0.85 * cov);
        h -= 0.08 * cov;
      }
#endif

      // ---- lichen: flat crusty patches with lobed edges and a paler rim, mostly on the exposed surfaces
      if (u_lichen > 0.001) {
        float lm = fbm(uv * 5.0 + 0.4 * wv + 3.3, vec2(5.0), u_seed + 14.0, 3, 2.0, 0.55);
        float lr = fbmA(uv * 40.0, vec2(40.0), u_seed + 15.0, 3, 0.6);
        float lv = lm + 0.3 * lr - 0.75 + 0.9 * u_lichen - 0.35 * (1.0 - top);
        float cov = smoothstep(0.0, 0.03 + fwidth(lv), lv);
        float rim = cov * (1.0 - smoothstep(0.02, 0.12, lv));
        vec3 lc = u_lichenColor * (0.8 + 0.35 * lr + 0.15 * tone) * (1.0 + 0.25 * rim);
        col = mix(col, lc, 0.9 * cov);
        h += 0.03 * cov;
      }
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ moss
const MOSS_KINDS = ['cushion', 'stone', 'lichen', 'floor'];
const moss = defineShaderGenerator({
  id: 'moss',
  name: 'Moss & lichen',
  kind: 'procedural',
  description: 'Soft moss cushions, moss creeping over broken stone, ochre and grey-green lichen, or a forest floor with needles.',
  post: { relief: 0.8 },
  params: [
    {
      id: 'kind', label: 'Surface', type: 'select', default: 'cushion',
      options: [
        { value: 'cushion', label: 'Moss cushions' }, { value: 'stone', label: 'Moss over stone' },
        { value: 'lichen', label: 'Lichen on rock' }, { value: 'floor', label: 'Forest floor' },
      ],
    },
    { id: 'scale', label: 'Cushion size', type: 'range', min: 4, max: 16, step: 1, default: 8, hint: 'Higher = smaller cushions and patches' },
    { id: 'cover', label: 'Moss coverage', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, show: p => p.kind === 'stone' || p.kind === 'floor' },
    { id: 'fluff', label: 'Tuft detail', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, hint: 'Bright, fuzzy shoot tips' },
    { id: 'lichen', label: 'Lichen', type: 'range', min: 0, max: 1, step: 0.01, default: 0.2, show: p => p.kind === 'stone' || p.kind === 'lichen' },
    { id: 'needles', label: 'Pine needles', type: 'range', min: 0, max: 1, step: 0.01, default: 0.8, show: p => p.kind === 'floor' },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Moss (dark to light)', type: 'gradient', default: [[0, '#0f2108'], [0.5, '#3f6d1c'], [1, '#9fcf4e']], show: p => p.kind !== 'lichen' },
    { id: 'stone', label: 'Stone or soil (dark to light)', type: 'gradient', default: [[0, '#3c3e3d'], [0.5, '#76766f'], [1, '#aeab9f']], show: p => p.kind !== 'cushion' },
    { id: 'lichenA', label: 'Lichen (ochre)', type: 'color', default: '#c9a43a', show: p => (p.kind === 'stone' || p.kind === 'lichen') && p.lichen > 0 },
    { id: 'lichenB', label: 'Lichen (grey-green)', type: 'color', default: '#a7b48c', show: p => (p.kind === 'stone' || p.kind === 'lichen') && p.lichen > 0 },
    { id: 'needleColor', label: 'Needles', type: 'color', default: '#9a6a3a', show: p => p.kind === 'floor' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Moss cushions', category: 'Nature', params: {} },
    { name: 'Wet moss', category: 'Nature', params: { scale: 10, fluff: 0.4, colors: [[0, '#04160a'], [0.5, '#1f5a26'], [1, '#6fbf55']] } },
    { name: 'Dry moss', category: 'Nature', params: { scale: 7, fluff: 0.85, colors: [[0, '#2a2410'], [0.5, '#6b6a2a'], [1, '#b8b25c']] } },
    { name: 'Mossy stone', category: 'Nature', params: { kind: 'stone', cover: 0.55, lichen: 0.3, scale: 8 } },
    { name: 'Lichen on rock', category: 'Nature', params: { kind: 'lichen', scale: 6, lichen: 0.7, stone: [[0, '#3e3d3a'], [0.5, '#7a766f'], [1, '#b3aea4']] } },
    { name: 'Forest floor', category: 'Nature', params: { kind: 'floor', scale: 8, cover: 0.4, needles: 0.85, stone: [[0, '#1c130b'], [0.5, '#4a3320'], [1, '#7d5d3b']] } },
  ],
  defines: p => ({ KIND: Math.max(0, MOSS_KINDS.indexOf(p.kind)) }),
  glsl: LIB + ROCKLIB + /* glsl */`
    vec4 generate(vec2 uv) {
      float S = floor(u_scale + 0.5);
      vec2 wv = warp2(uv * 3.0, vec2(3.0), u_seed + 1.0, 3, 0.5);
      float tone = fbm(uv * 3.0 + 4.1, vec2(3.0), u_seed + 2.0, 3, 2.0, 0.5);
      float mt = fbm(uv * 5.0 + 1.7, vec2(5.0), u_seed + 9.0, 3, 2.0, 0.5);
      float fine = fbmA(uv * S * 24.0, vec2(S * 24.0), u_seed + 6.0, 3, 0.7);
      vec3 col; float h; float m = 1.0;

#if KIND != 2
      // ---- moss: round cushions, smaller lumps on them, and a bright dot for every shoot tip
      vec2 cl = clods(uv * S + 0.35 * wv, vec2(S), u_seed + 3.0);
      vec2 cl2 = clods(uv * S * 3.0 + 0.5 * wv.yx, vec2(S * 3.0), u_seed + 4.0);
      float T = S * 9.0;
      vec3 wt = worley(uv * T + 0.5 * wv, vec2(T), u_seed + 5.0, 1.0);
      float tip = (1.0 - smoothstep(0.0, 0.6, wt.x)) * aaw(T);
      float mh = clamp(0.55 * cl.x + 0.3 * cl2.x + 0.14 * tip * u_fluff + 0.04 * fine, 0.0, 1.0);
      float mx = 0.12 + 0.45 * mh + 0.4 * u_fluff * tip * (0.5 + 0.5 * wt.z) + 0.18 * (cl.y - 0.5) + 0.2 * tone;
      vec3 mcol = ramp(u_colors, mx) * mix(0.4, 1.0, smoothstep(0.0, 0.5, mh)) * (1.0 + 0.3 * fine);
#endif

#if KIND == 0
      col = mcol; h = 0.1 + 0.85 * mh;
#else
      float sr = fbmA(uv * 48.0, vec2(48.0), u_seed + 8.0, 4, 0.7);
  #if KIND == 3
      // ---- dark humus under the litter
      float sh = clamp(0.4 + 0.15 * mt + 0.1 * sr + 0.1 * tone, 0.0, 1.0);
      col = ramp(u_stone, 0.3 + 0.35 * sr + 0.2 * tone + 0.15 * mt);
      h = 0.1 + 0.4 * sh;
  #else
      // ---- broken stone: flat facets meeting at sharp creases
      vec3 fc[2];
      LOOP(i, 2) {
        float k = max(1.0, floor(S * (i == 0 ? 0.5 : 1.5) + 0.5));
        fc[i] = facets(uv * k + 0.3 * wv, vec2(k), u_seed + 7.0 + float(i));
      }
      float sh = clamp(0.45 + 0.3 * (0.6 * fc[0].x + 0.4 * fc[1].x) + 0.08 * sr, 0.0, 1.0);
      float lit = 0.6 * fc[0].y + 0.4 * fc[1].y;
      float crease = 1.0 - smoothstep(0.0, 0.03 + S * uPixel, fc[0].z + 0.015 * sr);
      col = ramp(u_stone, 0.45 + 0.2 * lit + 0.25 * sr + 0.12 * tone) * (1.0 - 0.45 * crease);
      h = 0.1 + 0.5 * sh - 0.08 * crease;
  #endif
  #if KIND != 2
      // moss spreads from the hollows and damp patches; the stone around it is darker and damp
      float v = (1.0 - sh) * 0.9 + 0.5 * mt + 0.2 * tip * u_fluff + 0.15 * fine + 1.4 * u_cover - (KIND == 3 ? 1.12 : 1.15);
      m = smoothstep(0.0, 0.12, v);
      col *= 1.0 - 0.3 * smoothstep(-0.2, 0.0, v) * (1.0 - m);
      col = mix(col, mcol, m);
      h += m * (0.08 + 0.3 * mh);
  #endif
#endif

#if KIND == 1 || KIND == 2
      // ---- lichen: flat crusty patches in two colours, lobed edges, paler growing rims, faint rings
      if (u_lichen > 0.001) {
        float lr = fbmA(uv * S * 6.0, vec2(S * 6.0), u_seed + 12.0, 3, 0.6);
        float lf[2];
        LOOP(i, 2) {
          float Lk = max(2.0, floor(S * (i == 0 ? 0.75 : 1.25) + 0.5));
          lf[i] = fbm(uv * Lk + 0.4 * wv + 3.3 * float(i), vec2(Lk), u_seed + 10.0 + float(i), 3, 2.0, 0.55);
        }
        LOOP(i, 2) {
          float lv = lf[i] + 0.3 * lr - 0.72 + (i == 0 ? 0.75 : 0.85) * u_lichen;
          float cov = smoothstep(0.0, 0.03 + fwidth(lv), lv) * (1.0 - m * float(KIND == 1));
          float rim = cov * (1.0 - smoothstep(0.02, 0.1, lv));
          float ring = 0.92 + 0.08 * sin(lv * 70.0) * aaw(S * 12.0);
          vec3 lc = (i == 0 ? u_lichenA : u_lichenB) * ring * (0.8 + 0.35 * lr + 0.1 * tone) * (1.0 + 0.25 * rim);
          col = mix(col, lc, 0.92 * cov);
          h += 0.025 * cov;
        }
      }
#endif

#if KIND == 3
      // ---- forest floor: pine needles in two tones and a few twigs lying on top
      if (u_needles > 0.001) {
        float Pn = S * 3.0;
        float nc[2];
        LOOP(i, 2) nc[i] = slivers(uv * Pn + 0.2 * wv + 2.2 * float(i), vec2(Pn), u_seed + 20.0 + float(i), u_needles * 0.9, 0.45, 0.07);
        vec3 nl = u_needleColor * (0.8 + 0.4 * tone);
        col = mix(col, nl * 0.75, nc[0] * 0.9);
        col = mix(col, nl * 1.25 * vec3(1.0, 1.0, 0.85), nc[1] * 0.9);
        h += 0.06 * max(nc[0], nc[1]);
        float tw = slivers(uv * S + 0.3 * wv + 5.5, vec2(S), u_seed + 22.0, 0.25 * u_needles, 0.45, 0.1);
        col = mix(col, u_needleColor * 0.45, tw * 0.9);
        h += 0.1 * tw;
      }
#endif
      return vec4(col, clamp(h, 0.0, 1.0));
    }`,
});

// ------------------------------------------------------------------------------------------------ leaves
const leaves = defineShaderGenerator({
  id: 'leaves',
  name: 'Leaves',
  kind: 'procedural',
  description: 'Ground covered in leaves, each one on top of the last: autumn litter, maple, ivy, clover, fresh green foliage.',
  post: { relief: 0.6 },
  params: [
    {
      id: 'shape', label: 'Leaf shape', type: 'select', default: 'mixed',
      options: [
        { value: 'mixed', label: 'Mixed (oval and maple)' }, { value: 'oval', label: 'Oval (beech, birch)' },
        { value: 'narrow', label: 'Narrow (willow)' }, { value: 'maple', label: 'Maple' },
        { value: 'ivy', label: 'Ivy' }, { value: 'clover', label: 'Clover' },
      ],
    },
    { id: 'count', label: 'Leaves across', type: 'range', min: 3, max: 20, step: 1, default: 7 },
    { id: 'size', label: 'Leaf size', type: 'range', min: 0.6, max: 1, step: 0.01, default: 0.9, hint: 'Relative to the spacing: bigger leaves overlap more' },
    { id: 'cover', label: 'Coverage', type: 'range', min: 0.3, max: 1, step: 0.01, default: 1, hint: 'Lower = bare ground shows between the leaves' },
    { id: 'curl', label: 'Curl', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'veins', label: 'Veins', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'teeth', label: 'Serrated edges', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'dry', label: 'Dry edges and spots', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Leaf colours', type: 'gradient', default: [[0, '#7a1c12'], [0.3, '#b8381a'], [0.55, '#d9741f'], [0.8, '#e6a92c'], [1, '#9c6a2e']], hint: 'Every leaf picks a colour from this range' },
    { id: 'dryColor', label: 'Dry colour', type: 'color', default: '#6e4a2a' },
    { id: 'ground', label: 'Ground', type: 'color', default: '#2a1d13' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Autumn leaves', category: 'Nature', params: {} },
    { name: 'Maple leaves', category: 'Nature', params: { shape: 'maple', count: 5, size: 0.95, curl: 0.4, veins: 0.7, teeth: 0.5, dry: 0.15, colors: [[0, '#8e1410'], [0.35, '#c92a14'], [0.65, '#ea6a12'], [1, '#f2b62a']] } },
    { name: 'Dry leaf litter', category: 'Nature', params: { shape: 'oval', count: 9, size: 0.85, curl: 0.8, veins: 0.5, teeth: 0.2, dry: 0.75, colors: [[0, '#4a2e18'], [0.4, '#7a5030'], [0.7, '#a0703f'], [1, '#c09058']], dryColor: '#5a3c22', ground: '#1e140c' }, post: { relief: 0.7 } },
    { name: 'Ivy', category: 'Nature', params: { shape: 'ivy', count: 6, size: 0.95, curl: 0.25, veins: 0.9, teeth: 0, dry: 0, colors: [[0, '#0f2a10'], [0.5, '#1f4a1c'], [1, '#3c6d2a']], ground: '#0b1208' } },
    { name: 'Clover', category: 'Nature', params: { shape: 'clover', count: 10, size: 0.8, curl: 0.2, veins: 0.3, teeth: 0, dry: 0, colors: [[0, '#2a5a1c'], [0.5, '#3f7d2a'], [1, '#5e9a3a']], ground: '#16260e' } },
    { name: 'Fresh foliage', category: 'Nature', params: { shape: 'oval', count: 8, size: 0.95, curl: 0.3, veins: 0.7, teeth: 0.5, dry: 0, colors: [[0, '#2f5e16'], [0.5, '#4f8a22'], [1, '#86b53a']], ground: '#132108' } },
    { name: 'Willow leaves', category: 'Nature', params: { shape: 'narrow', count: 9, size: 1, curl: 0.4, veins: 0.4, teeth: 0.1, dry: 0.35, colors: [[0, '#8a7a2a'], [0.5, '#b8a23a'], [1, '#d8c45a']], dryColor: '#7a5a2a', ground: '#2a2214' } },
  ],
  glsl: LIB + /* glsl */`
    // Outline of one leaf pointing along +y, centred on the origin, 'L' long (cell units).
    // shape 0 oval, 1 narrow, 2 maple, 3 ivy, 4 clover.
    // Returns vec3(signed distance, positive inside; distance to the main veins; distance to the side veins).
    vec3 leafSD(vec2 q, float L, int shape, float teeth) {
      if (shape <= 1) {
        float W = L * (shape == 1 ? 0.13 : 0.3);
        float s = q.y / L + 0.5, sc = clamp(s, 0.0, 1.0);
        float w = W * pow(sin(PI * pow(sc, 0.85)), 0.7) * (1.0 + teeth * 0.07 * sin(sc * 48.0));
        float sd = min(w - abs(q.x), min(s, 1.0 - s) * L) * 0.85;
        float lat = s * 8.0 - abs(q.x) / W * 1.4;
        return vec3(sd, abs(q.x), abs(fract(lat) - 0.5) * L * 0.1);
      }
      vec2 qc = q + vec2(0.0, 0.06 * L);
      float r = length(qc), th = atan(qc.x, qc.y);
      float k = shape == 4 ? 1.5 : 2.5;
      float lob = abs(cos(k * th));
      float thk = round(th * k / PI) * PI / k;              // the nearest lobe's axis
      float R;
      if (shape == 2) R = (0.52 + 0.48 * lob + 0.14 * pow(lob, 12.0)) * (1.0 - 0.3 * smoothstep(1.8, PI, abs(th)));
      else if (shape == 3) R = (0.66 + 0.34 * pow(lob, 1.2) + 0.08 * pow(lob, 10.0)) * (1.0 - 0.3 * smoothstep(1.2, PI, abs(th))) * (1.0 + 0.18 * exp(-th * th * 3.0));
      else R = max(lob * (2.0 - lob) * (1.0 - 0.22 * exp(-pow((th - thk) * 5.0, 2.0))), 0.14);
      R *= 0.5 * L * (1.0 + teeth * 0.05 * sin(th * 24.0));
      float dm = cos(th - thk) > 0.0 ? r * abs(sin(th - thk)) : r;
      return vec3((R - r) * 0.75, dm, 1e3);
    }

    vec4 generate(vec2 uv) {
      float F = floor(u_count + 0.5);
      ivec2 ip = ivec2(int(F));
      float pxc = uPixel * F;                                  // one render pixel, in cell units
      const vec2 LDIR = vec2(-0.6, 0.8);                       // towards the light (top left)
      float gn = fbmA(uv * F * 4.0, vec2(F * 4.0), u_seed + 2.0, 3, 0.6);
      vec3 ground = u_ground * (0.75 + 0.5 * (0.5 + 0.5 * gn));

      // the top leaf at this pixel (1) and what lies under its edge (2)
      float z1 = -1.0, z2 = -1.0, c1 = 0.0, ht1 = 0.0, ht2 = 0.04 + 0.04 * gn;
      vec3 col1 = ground, col2 = ground;
      float zs[18], co[18];                                    // every candidate's depth and its cover toward the light

      LOOP(layer, 2) {
        vec2 p = uv * F + 0.5 * float(layer);
        vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
        uint s = floatBitsToUint(u_seed + 3.0 + 7.0 * float(layer));
        LOOP(j, 9) {
          int idx = layer * 9 + j;
          zs[idx] = -1.0; co[idx] = 0.0;
          ivec2 o = ivec2(j % 3 - 1, j / 3 - 1);
          uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3), h5 = ihash(h4), h6 = ihash(h5), h7 = ihash(h6), h8 = ihash(h7);
          if (hashf(h) > u_cover) continue;
          vec2 d = f - (vec2(o) + 0.25 + 0.5 * vec2(hashf(h2), hashf(h3)));       // pixel relative to the leaf centre
          float ang = hashf(h4) * TAU, ca = cos(ang), sa = sin(ang);
          float L = u_size * (1.05 + 0.5 * hashf(h5));     // at most 0.75 L from the centre: stays within 3 x 3 cells
          float z = hashf(h6);
          float pick = hashf(h8);
          int shp = u_shape == 0 ? (pick < 0.45 ? 2 : (pick < 0.88 ? 0 : 1)) : u_shape - 1;

          // the outline here, and a little toward the light for the shadow this leaf casts
          vec3 sv = vec3(0.0); vec2 q = vec2(0.0); float lsd = 0.0, covS = 0.0;
          LOOP(t, 2) {
            vec2 dd = d + (t == 1 ? LDIR * 0.06 : vec2(0.0));
            vec2 qq = vec2(ca * dd.x + sa * dd.y, -sa * dd.x + ca * dd.y);
            vec3 r = leafSD(qq, L, shp, u_teeth);
            float ys = shp <= 1 ? -0.5 * L : -0.25 * L;
            float ds = length(vec2(qq.x, qq.y - clamp(qq.y, ys - 0.22 * L, ys)));
            float sdAll = max(r.x, 0.014 * L - ds);
            if (t == 0) { sv = vec3(sdAll, r.yz); q = qq; lsd = r.x; }
            else covS = clamp(sdAll / 0.05 + 0.5, 0.0, 1.0);
          }
          zs[idx] = z; co[idx] = covS;
          float cov = clamp(sv.x / pxc + 0.5, 0.0, 1.0);
          if (cov <= 0.0 || z <= z2) continue;

          // ---- this leaf's colour: its own shade, blotches, browned edges and spots, lighter veins
          uint h9 = ihash(h8);
          float bl = vnoise(q / L * 5.0 + 37.0 * hashf(h9), vec2(64.0), u_seed + 20.0);
          float along = shp <= 1 ? q.y / L + 0.5 : length(q) / (0.5 * L);
          float inner = clamp(lsd / (0.12 * L), 0.0, 1.0);
          vec3 lc = ramp(u_colors, clamp(hashf(h7) + 0.18 * (bl - 0.5) + 0.08 * (along - 0.5), 0.0, 1.0));
          float dryA = u_dry * (0.9 * (1.0 - smoothstep(0.0, 0.8, inner)) + smoothstep(0.68, 0.82, bl));
          if (hashf(ihash(h9)) < 0.3 * u_dry) dryA = 0.85;
          lc = mix(lc, u_dryColor * (0.8 + 0.4 * bl), clamp(dryA, 0.0, 1.0));
          float vw = 0.01 * L;
          float vm = (1.0 - smoothstep(vw, 1.5 * vw + pxc, sv.y)) + 0.6 * inner * (1.0 - smoothstep(0.5 * vw, 0.8 * vw + pxc, sv.z));
          vm = clamp(vm, 0.0, 1.0) * u_veins * clamp(vw / pxc, 0.0, 1.0);
          lc = mix(lc, lc * 1.4 + 0.04, 0.65 * vm);
          lc = mix(u_dryColor * 0.7, lc, smoothstep(-pxc, pxc, lsd));        // the stalk
          lc *= mix(0.72, 1.0, z) * (0.88 + 0.12 * inner);
          // height: stacking, plus a cupped or curled-up rim
          float cs = hashf(ihash(h9 ^ 0x5bd1e995U)) < 0.7 ? 1.0 : -1.0;
          float lh = 0.18 + 0.55 * z + 0.14 * u_curl * cs * (1.0 - inner) * (1.0 - inner) + 0.04 * inner - 0.015 * vm;

          if (z > z1) {
            col2 = mix(col2, col1, c1); ht2 = mix(ht2, ht1, c1); z2 = z1;
            col1 = lc; ht1 = lh; c1 = cov; z1 = z;
          } else {
            col2 = mix(col2, lc, cov); ht2 = mix(ht2, lh, cov); z2 = z;
          }
        }
      }

      // shadows cast by leaves lying higher than the one seen here
      float sh = 0.0;
      LOOP(i, 18) if (zs[i] > z1 + 1e-4) sh = max(sh, co[i]);
      vec3 col = mix(col2, col1, c1) * (1.0 - 0.45 * sh);
      float hgt = mix(ht2, ht1, c1) - 0.03 * sh;
      return vec4(col, clamp(hgt, 0.0, 1.0));
    }`,
});

export default [wood, marble, dirt, grass, sand, gravel, rock, bark, moss, leaves];
