/* Tileable Art: the elements (snow, ice, lava, water, sky).
 *
 * Each is one fragment shader built with defineShaderGenerator, assembled only from the periodic noise
 * library (whole-number frequencies, periodic warps, cell hashes that wrap), so every one tiles at any size.
 * A 'type' select picks the look; the defines() hook compiles only that branch, which keeps shaders small.
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';

const idx = (list, v) => Math.max(0, list.indexOf(v));

// ------------------------------------------------------------------------------------------------ shared GLSL
const LIB = /* glsl */`
#include <fbm>
#include <worley>

// Weight for detail of 'f' cells per tile: 1 while a cell covers 4+ render pixels, 0 once it is below 2.
float aaw(float f) { return clamp(uRes / f * 0.5 - 1.0, 0.0, 1.0); }

// Loops whose limit includes uZero (a uniform that is always 0) stay loops instead of being unrolled,
// which keeps compile times short. See natural.js for the longer note.
uniform int uZero;
#define LOOP(i, n) for (int i = 0; i < (n) + uZero; i++)

// Two-channel fbm for domain warping, both channels in one loop. About -1..1 each.
vec2 warp2(vec2 p, vec2 per, float seed, int octaves, float gain) {
  vec2 sum = vec2(0.0); float amp = 1.0, norm = 0.0, f = 1.0;
  for (int i = 0; i < 12; i++) {
    if (i >= 2 * octaves) break;
    float n = pnoise(p * f, per * f, seed + float(i) * 19.1);
    if ((i & 1) == 0) { sum.x += amp * n; norm += amp; }
    else { sum.y += amp * n; amp *= gain; f *= 2.0; }
  }
  return sum / max(norm, 1e-5);
}

// fbm whose octaves fade out as they approach the pixel size. About -1..1.
float fbmA(vec2 p, vec2 per, float seed, int octaves, float gain) {
  float amp = 1.0, sum = 0.0, norm = 0.0, f = 1.0;
  for (int i = 0; i < 8; i++) {
    if (i >= octaves) break;
    sum += amp * aaw(max(per.x, per.y) * f) * pnoise(p * f, per * f, seed + float(i) * 19.1);
    norm += amp; amp *= gain; f *= 2.0;
  }
  return sum / norm;
}

// Point lights scattered one per cell (kept where the cell's random id is below 'density'): sparkles,
// stars, embers. Never drawn smaller than a pixel; when shrunk below one they keep their energy.
// Returns vec2(brightness, random id of the brightest).
vec2 glints(vec2 p, vec2 per, float seed, float density, float radius, float pxCells, float bPow) {
  ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float r = clamp(max(radius, pxCells * 0.75), 1e-4, 0.3);
  float keep = min(1.0, (radius * radius) / (r * r));
  float best = 0.0, id = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 o = ivec2(x, y);
    uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
    if (hashf(h3) > density) continue;
    vec2 q = vec2(o) + 0.15 + 0.7 * vec2(hashf(h), hashf(h2)) - f;
    float b = exp(-dot(q, q) / (r * r)) * pow(hashf(h4), bPow);
    if (b > best) { best = b; id = hashf(ihash(h4)); }
  }
  return vec2(best * keep, id);
}
`;

// ================================================================================================ snow
const SNOW_TYPES = ['powder', 'drifts', 'trodden', 'crust'];
const WIND_DIRS = ['across', 'down', 'diagonal', 'slanted'];

const snow = defineShaderGenerator({
  id: 'snow',
  name: 'Snow',
  kind: 'procedural',
  description: 'Fresh powder, wind-rippled drifts, trodden paths or an icy crust that sparkles, with soft blue shadows.',
  post: { relief: 0.15 },
  params: [
    {
      id: 'type', label: 'Snow', type: 'select', default: 'powder',
      options: [
        { value: 'powder', label: 'Fresh powder' }, { value: 'drifts', label: 'Wind ripples and drifts' },
        { value: 'trodden', label: 'Packed and trodden' }, { value: 'crust', label: 'Icy crust' },
      ],
    },
    { id: 'scale', label: 'Mound size', type: 'range', min: 1, max: 12, step: 1, default: 3, hint: 'How many soft mounds across the tile' },
    { id: 'bumps', label: 'Lumpiness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'ripples', label: 'Ripples across', type: 'range', min: 4, max: 48, step: 1, default: 18, show: p => p.type === 'drifts' },
    { id: 'rippleAmt', label: 'Ripple strength', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, show: p => p.type === 'drifts' },
    {
      id: 'wind', label: 'Wind direction', type: 'select', default: 'across', show: p => p.type === 'drifts',
      options: [{ value: 'across', label: 'Ripples across' }, { value: 'down', label: 'Ripples down' }, { value: 'diagonal', label: 'Diagonal' }, { value: 'slanted', label: 'Slanted' }],
    },
    { id: 'prints', label: 'Footprint size', type: 'range', min: 3, max: 12, step: 1, default: 6, show: p => p.type === 'trodden', hint: 'Footprints across the tile' },
    { id: 'trodden', label: 'Footprints', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, show: p => p.type === 'trodden' },
    { id: 'grain', label: 'Fine grain', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { type: 'group', label: 'Light and colour' },
    { id: 'sparkle', label: 'Sparkle', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'shadowDepth', label: 'Shadow strength', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },
    { id: 'snowColor', label: 'Snow', type: 'color', default: '#f6f8fb' },
    { id: 'shadow', label: 'Shadow', type: 'color', default: '#a9bcd8' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Fresh powder snow', category: 'Nature', params: { type: 'powder', scale: 3, bumps: 0.55, grain: 0.5, sparkle: 0.45 } },
    { name: 'Wind-rippled snow', category: 'Nature', params: { type: 'drifts', scale: 2, bumps: 0.4, ripples: 22, rippleAmt: 0.75, wind: 'slanted', sparkle: 0.3 } },
    { name: 'Snow drifts', category: 'Nature', params: { type: 'drifts', scale: 2, bumps: 0.9, ripples: 10, rippleAmt: 0.45, wind: 'across', shadowDepth: 0.8, sparkle: 0.25 } },
    { name: 'Trodden snow', category: 'Nature', params: { type: 'trodden', scale: 4, bumps: 0.35, prints: 6, trodden: 0.75, grain: 0.6, sparkle: 0.15, snowColor: '#eef1f5', shadow: '#9aaac0' }, post: { relief: 0.25 } },
    { name: 'Icy snow crust', category: 'Nature', params: { type: 'crust', scale: 4, bumps: 0.45, grain: 0.3, sparkle: 0.9, shadow: '#9fb8dc' } },
    { name: 'Dusk snow', category: 'Nature', params: { type: 'powder', scale: 2, bumps: 0.8, grain: 0.4, sparkle: 0.3, shadowDepth: 0.9, snowColor: '#f3e7ef', shadow: '#6f7fb8' } },
  ],
  defines: p => ({ TYPE: idx(SNOW_TYPES, p.type) }),
  glsl: LIB + /* glsl */`
    const vec2 DIRS[4] = vec2[4](vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(1.0, 1.0), vec2(1.0, 2.0));

    // Boot-sized oval dents with a slightly raised rim, one candidate per cell. vec2(dent 0..1, rim 0..1).
    vec2 footprints(vec2 p, vec2 per, float seed, float density) {
      ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
      vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
      float dent = 0.0, rim = 0.0;
      for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        ivec2 o = ivec2(x, y);
        uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
        if (hashf(h4) > density) continue;
        vec2 q = vec2(o) + 0.1 + 0.8 * vec2(hashf(h), hashf(h2)) - f;
        float ang = (hashf(h3) - 0.5) * 2.2;
        float ca = cos(ang), sa = sin(ang);
        q = vec2(ca * q.x + sa * q.y, -sa * q.x + ca * q.y);
        // a sole and a heel, scuffed by sliding a little
        float d = min(length((q - vec2(0.0, 0.1)) / vec2(0.15, 0.24)), length((q + vec2(0.0, 0.22)) / vec2(0.12, 0.12)));
        dent = max(dent, (1.0 - smoothstep(0.6, 1.15, d)) * (0.55 + 0.45 * hashf(ihash(h4))));
        rim = max(rim, exp(-pow((d - 1.25) / 0.3, 2.0)));
      }
      return vec2(dent, rim);
    }

    // Soft fbm whose odd octaves sit on a lattice turned 45 degrees (an integer matrix, so it still repeats):
    // under strong side light this hides the square grid that plain lattice noise shows. About -1..1.
    float snowFbm(vec2 uv, float F, float seed) {
      float amp = 1.0, sum = 0.0, norm = 0.0, f = F;
      LOOP(i, 4) {
        vec2 q = (i & 1) == 1 ? vec2(uv.x + uv.y, uv.y - uv.x) : uv;
        sum += amp * pnoise(q * f, vec2(f), seed + float(i) * 19.1);
        norm += amp; amp *= 0.45; f *= 2.0;
      }
      return sum / norm;
    }

    // Large-scale snow surface (no fine grain). Evaluated three times for the lighting.
    float snowField(vec2 uv) {
      float F = floor(u_scale + 0.5);
      float base = snowFbm(uv, F, u_seed);
      float h = 0.5 + 0.35 * u_bumps * base;
#if TYPE == 1
      vec2 dir = DIRS[u_wind];
      float N = max(1.0, floor(u_ripples / length(dir) + 0.5));
      float wv = pnoise(uv * F * 2.0, vec2(F * 2.0), u_seed + 4.0);
      float R = dot(uv, dir) * N + 0.8 * wv + 0.6 * base;
      float t = fract(R);
      float prof = t < 0.7 ? smoothstep(0.0, 0.7, t) : 1.0 - smoothstep(0.7, 1.0, t);   // gentle windward, steep lee
      float mask = smoothstep(-0.45, 0.4, pnoise(uv * F, vec2(F), u_seed + 8.0));
      h += u_rippleAmt * 0.12 * (prof - 0.5) * (0.3 + 0.7 * mask);
#elif TYPE == 2
      float M = floor(u_prints + 0.5);
      h = 0.5 + 0.18 * u_bumps * base;
      vec2 fp = footprints(uv * M + 0.15 * vec2(base), vec2(M), u_seed + 11.0, u_trodden);
      h += -0.13 * fp.x + 0.015 * fp.y + 0.03 * u_trodden * pnoise(uv * M * 3.0, vec2(M * 3.0), u_seed + 13.0);
#elif TYPE == 3
      float C = F * 2.0;
      vec3 w = worley(uv * C + 0.3 * vec2(base), vec2(C), u_seed + 12.0, 1.0);
      float e = w.y - w.x;
      h = 0.5 + 0.25 * u_bumps * base + 0.012 * (w.z - 0.5) - 0.025 * (1.0 - smoothstep(0.0, 0.05, e));
#endif
      return h;
    }

    vec4 generate(vec2 uv) {
      const float E = 1.0 / 700.0;
      float hs[3];
      LOOP(i, 3) hs[i] = snowField(uv + (i == 1 ? vec2(E, 0.0) : i == 2 ? vec2(0.0, E) : vec2(0.0)));
      vec2 g = vec2(hs[1] - hs[0], hs[2] - hs[0]) / E;

      float grain = fbmA(uv * 96.0, vec2(96.0), u_seed + 20.0, 3, 0.6);
#if TYPE == 2
      float gk = 0.045;
#else
      float gk = 0.02;
#endif
      float h = hs[0] + gk * u_grain * grain;

      vec3 n = normalize(vec3(-g * 0.22, 1.0));
      vec3 L = normalize(vec3(-0.55, 0.55, 0.62));
      float lit = dot(n, L) / L.z;                        // 1 on flat ground
      float sh = smoothstep(0.15, 1.0, lit);
      vec3 col = mix(mix(u_snowColor, u_shadow, u_shadowDepth), u_snowColor, sh);
      col = mix(col, mix(u_snowColor, u_shadow, u_shadowDepth), 0.6 * smoothstep(0.45, 0.25, h));   // hollows hold blue shade
      col *= 1.0 + 0.08 * smoothstep(1.0, 1.35, lit);
      col *= 1.0 + 0.05 * u_grain * grain;
#if TYPE == 2
      col = mix(col, col * vec3(0.93, 0.94, 0.96), smoothstep(0.5, 0.38, hs[0]));    // compacted snow is greyer
#endif
#if TYPE == 3
      vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
      col += 0.18 * pow(max(dot(n, H), 0.0), 60.0);
#endif
      // sparkles on the sunlit faces
      if (u_sparkle > 0.0) {
        float S = 160.0;
        vec2 gl = glints(uv * S, vec2(S), u_seed + 30.0, 0.15 + 0.5 * u_sparkle, 0.07, uPixel * S, 3.0);
        col += vec3(0.95, 0.97, 1.0) * 1.6 * u_sparkle * gl.x * smoothstep(0.7, 1.1, lit);
      }
      return vec4(clamp(col, 0.0, 1.0), clamp(h, 0.0, 1.0));
    }`,
});

// ================================================================================================ ice
const ICE_TYPES = ['lake', 'frost', 'glacier'];

const ice = defineShaderGenerator({
  id: 'ice',
  name: 'Ice',
  kind: 'procedural',
  description: 'Frozen lake ice with white fracture planes and trapped bubbles, frost ferns on a window, or blue glacier ice.',
  post: { relief: 0.15 },
  params: [
    {
      id: 'type', label: 'Ice', type: 'select', default: 'lake',
      options: [{ value: 'lake', label: 'Frozen lake' }, { value: 'frost', label: 'Window frost' }, { value: 'glacier', label: 'Glacier' }],
    },
    { id: 'scale', label: 'Cloudiness size', type: 'range', min: 1, max: 10, step: 1, default: 3 },
    { id: 'cracks', label: 'Cracks', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, show: p => p.type !== 'frost' },
    { id: 'crackScale', label: 'Crack spacing', type: 'range', min: 1, max: 8, step: 1, default: 3, show: p => p.type !== 'frost', hint: 'Large shards across the tile' },
    { id: 'crystals', label: 'Frost crystals', type: 'range', min: 0, max: 1, step: 0.01, default: 0.75, show: p => p.type === 'frost' },
    { id: 'crystalSize', label: 'Crystal size', type: 'range', min: 2, max: 10, step: 1, default: 4, show: p => p.type === 'frost', hint: 'Crystals across the tile' },
    { id: 'bubbles', label: 'Bubbles', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, show: p => p.type !== 'frost' },
    { id: 'bubbleSize', label: 'Bubble size', type: 'range', min: 0.1, max: 1, step: 0.01, default: 0.45, show: p => p.type !== 'frost' },
    { id: 'haze', label: 'Frosty haze', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Ice (deep to bright)', type: 'gradient', default: [[0, '#06131d'], [0.5, '#1c4a60'], [1, '#7fb6cc']] },
    { id: 'highlight', label: 'White cracks and frost', type: 'color', default: '#eef6fb' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Frozen lake', category: 'Nature', params: { type: 'lake', cracks: 0.6, crackScale: 3, bubbles: 0.35, haze: 0.2 } },
    { name: 'Bubbly lake ice', category: 'Nature', params: { type: 'lake', cracks: 0.3, crackScale: 2, bubbles: 0.9, bubbleSize: 0.6, haze: 0.35, colors: [[0, '#0b1a26'], [0.5, '#2a5a70'], [1, '#9ccbdc']] } },
    { name: 'Shattered black ice', category: 'Nature', params: { type: 'lake', cracks: 1, crackScale: 5, bubbles: 0.15, haze: 0.05, colors: [[0, '#020609'], [0.5, '#0e2633'], [1, '#4f7f94']] } },
    { name: 'Window frost', category: 'Nature', params: { type: 'frost', crystals: 0.8, crystalSize: 4, haze: 0.45, colors: [[0, '#0a1420'], [0.5, '#203a52'], [1, '#6d8fac']] } },
    { name: 'Frost ferns', category: 'Nature', params: { type: 'frost', crystals: 1, crystalSize: 6, haze: 0.25, colors: [[0, '#16263a'], [0.5, '#35587a'], [1, '#86a9c8']] } },
    { name: 'Glacier ice', category: 'Nature', params: { type: 'glacier', scale: 2, cracks: 0.55, crackScale: 2, bubbles: 0.5, bubbleSize: 0.3, haze: 0.3, colors: [[0, '#0a3a66'], [0.5, '#2f86b8'], [1, '#bfe6f5']] }, post: { relief: 0.3 } },
  ],
  defines: p => ({ TYPE: idx(ICE_TYPES, p.type) }),
  glsl: LIB + /* glsl */`
    // Round bubbles with a brighter rim, one candidate per cell. Coverage 0..1.
    float bubbles(vec2 p, vec2 per, float seed, float density, float rmax, float px) {
      ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
      vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
      float best = 0.0;
      for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        ivec2 o = ivec2(x, y);
        uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
        if (hashf(h3) > density) continue;
        vec2 q = vec2(o) + 0.5 + 0.5 * (vec2(hashf(h), hashf(h2)) - 0.5) - f;
        float r = rmax * (0.25 + 0.75 * hashf(h4) * hashf(h4));
        float d = length(q), aa = max(px, 0.015);
        float disc = 1.0 - smoothstep(r - aa, r + aa, d);
        best = max(best, disc * (0.4 + 0.6 * smoothstep(r * 0.3, r, d)));
      }
      return best;
    }

    // Frost ferns: a spine from a root point with chevron barbs on both sides. Coverage 0..1.
    float feathers(vec2 p, vec2 per, float seed, float density, float k, float px) {
      ivec2 ip = ivec2(per + 0.5); uint s = floatBitsToUint(seed);
      vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
      float acc = 0.0;
      float fade = clamp(0.35 / (k * px) - 0.5, 0.0, 1.0);       // barbs too fine to draw become a haze
      for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        ivec2 o = ivec2(x, y);
        uint h = cellHash(c + o, ip, s), h2 = ihash(h), h3 = ihash(h2), h4 = ihash(h3);
        if (hashf(h4) > density) continue;
        vec2 d = f - (vec2(o) + vec2(hashf(h), hashf(h2)));
        float ang = hashf(h3) * TAU; vec2 dir = vec2(cos(ang), sin(ang));
        float a = dot(d, dir), b = dot(d, vec2(-dir.y, dir.x));
        float L = 0.65 + 0.32 * hashf(ihash(h4));               // below 1 cell, so 3 x 3 cells are enough
        float taper = clamp(1.0 - a / L, 0.0, 1.0);
        float wdt = 0.3 * sqrt(taper) + 0.01;
        float inside = smoothstep(-0.03, 0.02, a) * (1.0 - smoothstep(L * 0.85, L, a));
        float spine = 1.0 - smoothstep(0.004, 0.012 + px, abs(b));
        float t = fract(a * k + abs(b) * k * 0.8);
        float barb = 1.0 - smoothstep(0.08, 0.22, min(t, 1.0 - t));
        barb = mix(0.4, barb, fade) * (1.0 - smoothstep(wdt * 0.55, wdt, abs(b)));
        acc += max(spine, 0.75 * barb) * inside * (0.55 + 0.45 * taper);
      }
      return min(acc, 1.0);
    }

    vec4 generate(vec2 uv) {
      float F = floor(u_scale + 0.5);
      vec2 wp = warp2(uv * F, vec2(F), u_seed + 2.0, 2, 0.5);
      float tone = fbm(uv * F + 0.6 * wp, vec2(F), u_seed, 4, 2.0, 0.5);
      float haze = smoothstep(-0.3, 0.7, tone) * u_haze;
      vec3 col; float h;
#if TYPE == 1
      // ---- window frost: dark glass with crystals growing over it
      float C = floor(u_crystalSize + 0.5);
      float cov = 0.0;
      LOOP(i, 3) {
        float s = i == 0 ? C : i == 1 ? C * 2.0 + 1.0 : C * 4.0 + 1.0;
        float k = i == 0 ? 16.0 : i == 1 ? 11.0 : 8.0;
        float wt = i == 0 ? 1.0 : i == 1 ? 0.75 : 0.5;
        cov = max(cov, wt * feathers(uv * s + 0.25 * wp, vec2(s), u_seed + 50.0 + float(i), u_crystals, k, uPixel * s));
      }
      float grain = fbmA(uv * 64.0, vec2(64.0), u_seed + 9.0, 3, 0.6);
      float frost = max(cov, haze * (0.6 + 0.4 * grain));
      col = ramp(u_colors, 0.35 + 0.25 * tone);
      col = mix(col, u_highlight, clamp(frost, 0.0, 1.0) * 0.92);
      h = 0.3 + 0.5 * cov + 0.15 * haze + 0.03 * grain;
#else
      // ---- fracture planes: a bright line along the crack with a sheet of white on one side
      float CS = floor(u_crackScale + 0.5);
      float patchN = pnoise(uv * CS * 2.0, vec2(CS * 2.0), u_seed + 33.0);
      float cmask = smoothstep(0.0, 0.3, u_cracks * 1.3 - 0.75 + 0.6 * patchN);
      float line = 0.0, sheet = 0.0;
      LOOP(i, 2) {
        float s = i == 0 ? CS : CS * 3.0;
        vec3 w = worley(uv * s + 0.5 * (1.0 + float(i)) * wp, vec2(s), u_seed + 40.0 + float(i), 1.0);
        float e = w.y - w.x;
        float wt = (i == 0 ? 1.0 : 0.55) * (i == 0 ? clamp(u_cracks * 2.0, 0.0, 1.0) : cmask);
        line = max(line, wt * (1.0 - smoothstep(0.0, 0.035 + 2.0 * uPixel * s, e)));
        sheet = max(sheet, wt * step(0.5, w.z) * exp(-e / 0.12) * (0.5 + 0.5 * w.z));
      }
      float B = floor(mix(40.0, 14.0, u_bubbleSize) + 0.5);
      float bmask = smoothstep(-0.3, 0.5, tone + 0.4 * patchN);
      float bub = 0.0;
      LOOP(i, 2) {
        float s = i == 0 ? B : B * 2.0;
        bub = max(bub, (i == 0 ? 1.0 : 0.7) * bubbles(uv * s, vec2(s), u_seed + 60.0 + float(i), u_bubbles * (0.2 + 0.8 * bmask), 0.34, uPixel * s));
      }
#if TYPE == 0
      col = ramp(u_colors, 0.4 + 0.3 * tone);
      col = mix(col, u_highlight, haze * 0.35);
      col = mix(col, u_highlight, clamp(0.55 * sheet + 0.9 * line, 0.0, 1.0));
      col = mix(col, u_highlight, bub * 0.85);
      h = 0.6 + 0.04 * tone - 0.25 * line + 0.05 * bub;
#else
      // ---- glacier: layered blue ice, white bubbly bands, dark crevasse cracks
      float layers = 0.5 + 0.5 * sin(TAU * (uv.y * 3.0 * F + 0.8 * wp.x + 0.5 * tone));
      float grain = fbmA(uv * 48.0, vec2(48.0), u_seed + 9.0, 3, 0.55);
      col = ramp(u_colors, 0.45 + 0.3 * tone + 0.08 * grain);
      col = mix(col, u_highlight, smoothstep(0.55, 1.0, layers) * 0.35 + haze * 0.4);
      col = mix(col, ramp(u_colors, 0.0), line * 0.85);
      col = mix(col, u_highlight, sheet * 0.3);
      col = mix(col, u_highlight, bub * 0.7);
      h = 0.55 + 0.12 * tone + 0.04 * layers + 0.04 * grain - 0.4 * line;
#endif
#endif
      return vec4(clamp(col, 0.0, 1.0), clamp(h, 0.0, 1.0));
    }`,
});

// ================================================================================================ lava
const LAVA_TYPES = ['plates', 'ropy'];

const lava = defineShaderGenerator({
  id: 'lava',
  name: 'Lava',
  kind: 'procedural',
  description: 'Cooling lava: dark basalt crust split by glowing cracks, or ropy folded flows, from molten to cold.',
  post: { relief: 0.35 },
  params: [
    {
      id: 'type', label: 'Flow', type: 'select', default: 'plates',
      options: [{ value: 'plates', label: 'Crust plates' }, { value: 'ropy', label: 'Ropy folds' }],
    },
    { id: 'cooled', label: 'How cooled', type: 'range', min: 0, max: 1, step: 0.01, default: 0.45, hint: '0 = molten, 1 = cold black rock' },
    { id: 'scale', label: 'Plate size', type: 'range', min: 2, max: 12, step: 1, default: 4, hint: 'Plates or flow lobes across the tile' },
    { id: 'cracks', label: 'Crack width', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'warp', label: 'Distortion', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'ropes', label: 'Folds along the flow', type: 'range', min: 6, max: 40, step: 1, default: 18, show: p => p.type === 'ropy' },
    { id: 'fold', label: 'Fold curve', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, show: p => p.type === 'ropy' },
    { id: 'glow', label: 'Glow', type: 'range', min: 0, max: 1.5, step: 0.01, default: 1 },
    { id: 'embers', label: 'Embers', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Glow (cool to hot)', type: 'gradient', default: [[0, '#2a0400'], [0.35, '#8c1200'], [0.65, '#f04800'], [0.85, '#ffae1a'], [1, '#fff4b8']] },
    { id: 'crust', label: 'Crust', type: 'color', default: '#2b2523' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Cooling lava crust', category: 'Stone', params: { type: 'plates', cooled: 0.45, scale: 4, cracks: 0.5, embers: 0.3 } },
    { name: 'Molten lava', category: 'Stone', params: { type: 'plates', cooled: 0.08, scale: 3, cracks: 0.7, warp: 0.7, embers: 0.2, glow: 1.1 } },
    { name: 'Ropy pahoehoe lava', category: 'Stone', params: { type: 'ropy', cooled: 0.4, scale: 3, ropes: 12, fold: 0.8, cracks: 0.4, embers: 0.15 }, post: { relief: 0.5 } },
    { name: 'Cold ropy basalt', category: 'Stone', params: { type: 'ropy', cooled: 1, scale: 3, ropes: 16, fold: 0.6, embers: 0, crust: '#3a3633' }, post: { relief: 0.6 } },
    { name: 'Cooled basalt crust', category: 'Stone', params: { type: 'plates', cooled: 0.9, scale: 5, cracks: 0.6, embers: 0.05, crust: '#33302e' }, post: { relief: 0.5 } },
    { name: 'Magma veins', category: 'Stone', params: { type: 'plates', cooled: 0.7, scale: 6, cracks: 0.35, warp: 0.9, embers: 0.5, glow: 1.4, crust: '#1d1918' } },
  ],
  defines: p => ({ TYPE: idx(LAVA_TYPES, p.type) }),
  glsl: LIB + /* glsl */`
    vec4 generate(vec2 uv) {
      float F = floor(u_scale + 0.5);
      float cool = u_cooled;
      vec2 wp = warp2(uv * F, vec2(F), u_seed + 2.0, 2, 0.5);
      float rough = fbmA(uv * F * 4.0, vec2(F * 4.0), u_seed + 5.0, 4, 0.55);
      float heat, crustH, tone, halo;
#if TYPE == 0
      // ---- crust plates floating on the melt
      Voronoi v = voronoi(uv * F + 0.45 * u_warp * wp, vec2(F), u_seed, 0.95);
      float cw = u_cracks * mix(0.3, 0.03, cool);                        // open crack half width, cells
      float edge = v.edge + 0.03 * rough;
      float open = 1.0 - smoothstep(cw * 0.3, cw + 0.025, edge);
      halo = exp(-edge / (0.05 + cw));
      vec3 w2 = worley(uv * F * 3.0 + 0.6 * wp, vec2(F * 3.0), u_seed + 7.0, 1.0);
      float fine = 1.0 - smoothstep(0.0, mix(0.08, 0.03, cool), w2.y - w2.x);
      float core = 1.0 - smoothstep(0.0, cw + 0.01, edge);                  // hottest down the middle of a crack
      heat = max(open * (0.62 + 0.28 * core + 0.25 * wp.y), 0.5 * fine * (1.0 - cool));
      crustH = 0.62 + 0.1 * (v.id - 0.5) + 0.1 * rough - 0.12 * fine;
      crustH *= 0.6 + 0.4 * smoothstep(0.0, 0.12 + cw, edge);           // plates round off at their edges
      tone = v.id;
#else
      // ---- ropy folds: ridges bent into arcs by the flow, separated into lobes
      float RN = floor(u_ropes + 0.5);
      float lx = uv.x * F + 0.7 * u_warp * wp.y;
      vec3 lr = cellRand3(vec2(floor(lx), 0.0), vec2(F, 1.0), u_seed + 4.0);  // each lobe bends and lags differently
      float fx = 2.0 * fract(lx) - 1.0;
      float arc = 1.0 - fx * fx;
      float s = uv.y * RN + u_fold * (0.25 + 0.5 * lr.x) * RN / F * arc + lr.y + 1.0 * u_warp * wp.x + 0.2 * rough;
      float r = 0.5 + 0.5 * cos(TAU * s);
      float ropeH = pow(r, 0.6);
      float gap = 0.5 - abs(fract(lx) - 0.5);                           // distance to the lobe edge, lobes
      float lobe = 1.0 - smoothstep(0.0, 0.02 + 0.08 * u_cracks * (1.0 - 0.7 * cool), gap);
      float seam = pow(1.0 - r, 5.0) * (0.4 + 0.6 * u_cracks);
      heat = max(lobe, seam * (1.0 - 0.8 * cool));
      halo = exp(-gap / 0.08) * 0.6;
      crustH = (0.35 + 0.4 * ropeH + 0.06 * rough) * (1.0 - 0.5 * lobe);
      tone = lr.z;
#endif
      // ---- temperature: glowing cracks fade to dull red and then to nothing as the lava cools
      float T = heat * mix(1.0, 0.3, cool) * u_glow;
      if (u_embers > 0.0) {
        float S = 72.0;
        vec2 em = glints(uv * S, vec2(S), u_seed + 20.0, 0.25 + 0.6 * u_embers, 0.09, uPixel * S, 2.0);
        T = max(T, em.x * u_embers * (1.0 - 0.7 * cool) * (0.5 + 0.5 * u_glow));
      }
      T *= 1.0 - 0.75 * smoothstep(0.8, 1.0, cool);

      vec3 crust = u_crust * (0.6 + 0.55 * (0.5 + 0.5 * rough)) * (0.85 + 0.3 * tone);
      crust = mix(crust, vec3(luma(crust)) * 1.25, 0.4 * cool);           // cold basalt weathers grey
      crust += vec3(0.35, 0.05, 0.0) * (1.0 - cool) * (1.0 - cool) * halo * 0.45 * u_glow;
      float m = smoothstep(0.03, 0.45, T);
      vec3 col = mix(crust, ramp(u_colors, clamp(T, 0.0, 1.0)), m);
      float hgt = mix(crustH, 0.08 + 0.1 * (1.0 - clamp(T, 0.0, 1.0)), clamp(heat, 0.0, 1.0) * (1.0 - 0.5 * cool));
      return vec4(clamp(col, 0.0, 1.0), clamp(hgt, 0.0, 1.0));
    }`,
});

// ================================================================================================ water
const WATER_VIEWS = ['floor', 'surface'];
const WATER_FLOORS = ['tiles', 'sand', 'plain'];

const water = defineShaderGenerator({
  id: 'water',
  name: 'Water',
  kind: 'procedural',
  description: 'A water surface from calm ripples to choppy waves, or the dancing light it throws on a pool floor. Its height is the wave surface, ready as a water normal map.',
  post: { relief: 0 },
  params: [
    {
      id: 'view', label: 'Show', type: 'select', default: 'surface',
      options: [{ value: 'surface', label: 'Water surface' }, { value: 'floor', label: 'Light on the floor (caustics)' }],
    },
    { id: 'scale', label: 'Wave size', type: 'range', min: 1, max: 12, step: 1, default: 3, hint: 'Longest waves across the tile' },
    { id: 'chop', label: 'Choppiness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3 },
    { id: 'irregular', label: 'Irregularity', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7 },
    { id: 'detail', label: 'Small ripples', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { type: 'group', label: 'Surface', show: p => p.view === 'surface' },
    { id: 'glints', label: 'Sun glints', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.view === 'surface' },
    { id: 'foam', label: 'Foam', type: 'range', min: 0, max: 1, step: 0.01, default: 0, show: p => p.view === 'surface' },
    { id: 'sky', label: 'Sky reflection', type: 'color', default: '#cfe3f0', show: p => p.view === 'surface' },
    { type: 'group', label: 'Floor and caustics', show: p => p.view === 'floor' },
    { id: 'caustics', label: 'Caustic brightness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, show: p => p.view === 'floor' },
    { id: 'causticScale', label: 'Caustic size', type: 'range', min: 2, max: 12, step: 1, default: 4, show: p => p.view === 'floor', hint: 'Light cells across the tile' },
    {
      id: 'floor', label: 'Floor', type: 'select', default: 'tiles', show: p => p.view === 'floor',
      options: [{ value: 'tiles', label: 'Pool tiles' }, { value: 'sand', label: 'Sand' }, { value: 'plain', label: 'Plain' }],
    },
    { id: 'tiles', label: 'Tiles across', type: 'range', min: 2, max: 24, step: 1, default: 8, show: p => p.view === 'floor' && p.floor === 'tiles' },
    { id: 'floorColor', label: 'Floor colour', type: 'color', default: '#e8eef0', show: p => p.view === 'floor' },
    { type: 'group', label: 'Water colour' },
    { id: 'depth', label: 'Depth', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'colors', label: 'Water (deep to shallow)', type: 'gradient', default: [[0, '#04253a'], [0.5, '#0e6a8a'], [1, '#55c2cf']] },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Pool caustics', category: 'Nature', params: { view: 'floor', scale: 3, chop: 0.2, caustics: 0.8, causticScale: 4, floor: 'tiles', tiles: 8, depth: 0.3, colors: [[0, '#0a5a8a'], [0.5, '#2aa5d0'], [1, '#8fe4f0']] } },
    { name: 'Sea floor caustics', category: 'Nature', params: { view: 'floor', scale: 2, caustics: 0.75, causticScale: 3, floor: 'sand', floorColor: '#e2d3ad', depth: 0.45, colors: [[0, '#0b4a5a'], [0.5, '#2a8f96'], [1, '#86d8c8']] } },
    { name: 'Calm ripples', category: 'Nature', params: { view: 'surface', scale: 4, chop: 0, irregular: 0.5, detail: 0.1, glints: 0.45, depth: 0.3 } },
    { name: 'Choppy sea', category: 'Nature', params: { view: 'surface', scale: 3, chop: 0.85, detail: 0.7, glints: 0.7, foam: 0.5, depth: 0.6, colors: [[0, '#05202e'], [0.5, '#145570'], [1, '#4c97a6']] } },
    { name: 'Deep ocean', category: 'Nature', params: { view: 'surface', scale: 2, chop: 0.5, detail: 0.5, glints: 0.4, depth: 0.9, sky: '#9fb8c9', colors: [[0, '#020d1a'], [0.5, '#0b3150'], [1, '#2a6488']] } },
    { name: 'Tropical lagoon', category: 'Nature', params: { view: 'surface', scale: 5, chop: 0.15, detail: 0.35, glints: 0.55, depth: 0.1, colors: [[0, '#0a6e86'], [0.5, '#2cbcc4'], [1, '#9cf0e0']] } },
  ],
  defines: p => ({ VIEW: idx(WATER_VIEWS, p.view), FLOOR: idx(WATER_FLOORS, p.floor) }),
  glsl: LIB + /* glsl */`
    // One octave of sharp-crested waves (after the well-known "Seascape" shader): a criss-cross of
    // |sin| ridges pushed about by noise. p in cell units; it repeats every 1 cell, the noise every 'per'.
    float seaOctave(vec2 p, vec2 per, float seed, float choppy) {
      p += u_irregular * 1.1 * vec2(pnoise(p, per, seed), pnoise(p + 0.5, per, seed + 1.0));
      vec2 wv = 1.0 - abs(sin(PI * p));
      vec2 swv = abs(cos(PI * p));
      wv = mix(wv, swv, wv);
      return pow(1.0 - pow(wv.x * wv.y, 0.65), choppy);
    }

    // The wave surface, 0..1. Each octave is turned and shrunk by the integer matrix (2 1 / -1 2), which
    // maps whole-number shifts to whole-number shifts, so every octave still repeats with the tile.
    float waveHeight(vec2 uv) {
      float F = floor(u_scale + 0.5);
      float choppy = mix(1.2, 5.0, u_chop);
      float amp = 1.0, sum = 0.0, norm = 0.0;
      vec2 q = uv;
      LOOP(i, 4) {
        float a = i < 2 ? amp : amp * u_detail * 2.0;
        float d = seaOctave(q * F + 0.31, vec2(F), u_seed + float(i) * 7.0, choppy)
                + seaOctave(q * F - 0.27, vec2(F), u_seed + float(i) * 7.0 + 3.0, choppy);
        sum += a * d; norm += amp * 2.0;
        q = vec2(2.0 * q.x + q.y, -q.x + 2.0 * q.y);
        amp *= 0.3; choppy = mix(choppy, 1.0, 0.25);
      }
      return sum / norm;
    }

    vec4 generate(vec2 uv) {
      float F = floor(u_scale + 0.5);
      const float E = 1.0 / 1500.0;
      float hs[3];
      LOOP(i, 3) hs[i] = waveHeight(uv + (i == 1 ? vec2(E, 0.0) : i == 2 ? vec2(0.0, E) : vec2(0.0)));
      float h = hs[0];
      vec2 g = vec2(hs[1] - hs[0], hs[2] - hs[0]) / E / F;          // slope per wave, independent of wave size
      vec3 col;
#if VIEW == 0
      // ---- the floor seen through the water, lit by caustics
      vec2 fuv = uv + g * 0.004 / F;                                     // refraction: the floor wobbles
#if FLOOR == 0
      float T = floor(u_tiles + 0.5);
      vec2 tq = fuv * T;
      vec2 fd = abs(fract(tq) - 0.5);
      float grout = smoothstep(0.455, 0.475, max(fd.x, fd.y));
      float tv = cellRand(floor(tq), vec2(T), u_seed + 8.0);
      vec3 base = mix(u_floorColor * (0.95 + 0.08 * tv), u_floorColor * vec3(0.55, 0.62, 0.66), grout);
#elif FLOOR == 1
      float sn = fbm(fuv * 12.0, vec2(12.0), u_seed + 8.0, 4, 2.0, 0.5);
      float sr = 0.5 + 0.5 * sin(TAU * (fuv.y * 10.0 + fuv.x * 2.0 + 0.8 * sn));
      vec3 base = u_floorColor * (0.85 + 0.15 * sn + 0.08 * sr);
#else
      vec3 base = u_floorColor;
#endif
      float C = floor(u_causticScale + 0.5);
      vec2 cw = warp2(uv * C, vec2(C), u_seed + 31.0, 2, 0.5);
      float c = 0.0;
      LOOP(i, 2) {
        float s = i == 0 ? C : C * 2.0;
        vec3 w = worley(uv * s + (0.55 + 0.3 * float(i)) * cw, vec2(s), u_seed + 60.0 + float(i), 1.0);
        float e = w.y - w.x;
        c += (i == 0 ? 1.0 : 0.5) * exp(-e * (i == 0 ? 9.0 : 12.0));
      }
      c = pow(c, 1.6);
      vec3 tint = ramp(u_colors, 1.0 - u_depth);
      col = base * mix(vec3(1.0), tint * 1.7, 0.6) * (0.5 + 1.3 * u_caustics * c);
      col = mix(col, ramp(u_colors, 0.3 * (1.0 - u_depth)), 0.55 * u_depth);
#else
      // ---- the surface: body colour, sky reflection on tilted facets, sun glints, foam on crests
      vec3 n = normalize(vec3(-g * 0.12, 1.0));
      vec3 L = normalize(vec3(-0.45, 0.55, 0.7));
      vec3 Hv = normalize(L + vec3(0.0, 0.0, 1.0));
      vec3 body = ramp(u_colors, clamp((0.2 + 0.7 * h) * (1.0 - 0.6 * u_depth) + 0.15 * (1.0 - u_depth), 0.0, 1.0));
      float tilt = clamp((1.0 - n.z) * 6.0, 0.0, 1.0);
      float facing = clamp(0.5 + 0.5 * dot(n.xy, normalize(L.xy)) * 4.0 * length(n.xy), 0.0, 1.0);
      col = mix(body, u_sky, 0.6 * tilt * facing);
      col *= 0.85 + 0.3 * clamp(dot(n, L) / L.z, 0.0, 1.3) - 0.15;
      col += vec3(1.0, 0.98, 0.92) * u_glints * 1.5 * pow(max(dot(n, Hv), 0.0), 220.0);
      if (u_foam > 0.0) {
        float fn = fbmA(uv * F * 6.0, vec2(F * 6.0), u_seed + 70.0, 3, 0.6);
        float foam = smoothstep(0.68, 0.9, h + 0.25 * fn - 0.25 * (1.0 - u_foam)) * u_foam;
        col = mix(col, vec3(0.92, 0.95, 0.96), foam);
      }
#endif
      return vec4(clamp(col, 0.0, 1.0), clamp(h, 0.0, 1.0));
    }`,
});

// ================================================================================================ sky
const SKY_TYPES = ['cumulus', 'cirrus', 'overcast', 'night'];

const sky = defineShaderGenerator({
  id: 'sky',
  name: 'Sky',
  kind: 'procedural',
  description: 'Soft cumulus, wispy cirrus or an overcast blanket, or a night sky full of stars with an optional nebula glow.',
  post: { relief: 0 },
  params: [
    {
      id: 'type', label: 'Sky', type: 'select', default: 'cumulus',
      options: [{ value: 'cumulus', label: 'Cumulus clouds' }, { value: 'cirrus', label: 'Wispy cirrus' }, { value: 'overcast', label: 'Overcast' }, { value: 'night', label: 'Night sky' }],
    },
    { id: 'scale', label: 'Cloud size', type: 'range', min: 1, max: 8, step: 1, default: 3, hint: 'Cloud masses (or nebula clouds) across the tile' },
    { id: 'coverage', label: 'Cloud cover', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.type !== 'night' },
    { id: 'softness', label: 'Softness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, show: p => p.type !== 'night' },
    { id: 'warp', label: 'Swirl', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4 },
    { id: 'skyColor', label: 'Sky', type: 'color', default: '#5f9bd6' },
    { id: 'cloud', label: 'Cloud (sunlit)', type: 'color', default: '#ffffff', show: p => p.type !== 'night' },
    { id: 'cloudShade', label: 'Cloud (shade)', type: 'color', default: '#a9b6c8', show: p => p.type !== 'night' },
    { type: 'group', label: 'Night sky', show: p => p.type === 'night' },
    { id: 'stars', label: 'Stars', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.type === 'night' },
    { id: 'starBright', label: 'Star brightness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, show: p => p.type === 'night' },
    { id: 'starTint', label: 'Star colours', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, show: p => p.type === 'night' },
    { id: 'nebula', label: 'Nebula glow', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, show: p => p.type === 'night' },
    { id: 'nebulaColors', label: 'Nebula colours', type: 'gradient', default: [[0, '#1a0b3a'], [0.4, '#6a2a8a'], [0.75, '#d0508a'], [1, '#ffd0a0']], show: p => p.type === 'night' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Cumulus clouds', category: 'Abstract', params: { type: 'cumulus', scale: 3, coverage: 0.5, softness: 0.35 } },
    { name: 'Wispy cirrus', category: 'Abstract', params: { type: 'cirrus', scale: 2, coverage: 0.4, softness: 0.45, warp: 0.6, skyColor: '#3f7fcf', cloudShade: '#c8d6e6' } },
    { name: 'Overcast sky', category: 'Abstract', params: { type: 'overcast', scale: 2, coverage: 0.85, softness: 0.8, skyColor: '#8d96a0', cloud: '#d7dbdf', cloudShade: '#6f7780' } },
    { name: 'Sunset clouds', category: 'Abstract', params: { type: 'cumulus', scale: 3, coverage: 0.45, softness: 0.4, warp: 0.25, skyColor: '#e88a5a', cloud: '#ffd9a0', cloudShade: '#7a4a78' } },
    { name: 'Starry night', category: 'Abstract', params: { type: 'night', stars: 0.6, starBright: 0.8, nebula: 0, skyColor: '#03060f' } },
    { name: 'Nebula', category: 'Abstract', params: { type: 'night', scale: 2, warp: 0.7, stars: 0.55, starBright: 0.75, nebula: 0.9, skyColor: '#04030c' } },
  ],
  defines: p => ({ TYPE: idx(SKY_TYPES, p.type) }),
  glsl: LIB + /* glsl */`
#if TYPE != 3
    // Cloud density 0..1 and the raw field behind it.
    vec2 clouds(vec2 uv) {
      float F = floor(u_scale + 0.5);
#if TYPE == 1
      vec2 S = vec2(F, F * 4.0);                       // cirrus: streaks drawn out along x
#else
      vec2 S = vec2(F);
#endif
      vec2 wp = warp2(uv * S, S, u_seed + 3.0, 2, 0.5);
#if TYPE == 1
      vec2 p = uv * S + u_warp * vec2(0.3, 1.0) * wp;
      float c = 0.5 + 0.8 * fbm(p, S, u_seed, 6, 2.0, 0.6);
      c = mix(c, 1.0 - abs(2.0 * c - 1.0), 0.3) - 0.1;   // ridges make the wisps
#elif TYPE == 2
      vec2 p = uv * S + u_warp * 0.6 * wp;
      float c = 0.5 + 0.5 * fbm(p, S, u_seed, 6, 2.0, 0.5);
#else
      vec2 p = uv * S + u_warp * 0.45 * wp;
      float c = 0.5 + 0.65 * fbm(p, S, u_seed, 6, 2.0, 0.55);
#endif
      float t = mix(0.78, 0.3, u_coverage);
      float soft = 0.02 + 0.22 * u_softness;
      return vec2(smoothstep(t - soft, t + soft, c), c);
    }
#endif

    vec3 starColor(float id) {
      vec3 c = id < 0.15 ? vec3(1.0, 0.72, 0.5) : id < 0.4 ? vec3(1.0, 0.93, 0.8) : id < 0.75 ? vec3(1.0) : vec3(0.75, 0.85, 1.0);
      return mix(vec3(1.0), c, u_starTint);
    }

    vec4 generate(vec2 uv) {
      float F = floor(u_scale + 0.5);
#if TYPE == 3
      // ---- night sky: nebula clouds, dust lanes, three layers of stars
      vec2 wp = warp2(uv * F, vec2(F), u_seed + 3.0, 2, 0.5);
      float n = fbm(uv * F + 1.6 * u_warp * wp, vec2(F), u_seed, 6, 2.0, 0.55);
      float neb = smoothstep(-0.25, 0.5, n) * u_nebula;
      float dust = smoothstep(0.15, 0.0, abs(wp.y + 0.2 * n)) * u_nebula;
      vec3 col = u_skyColor + ramp(u_nebulaColors, clamp(0.25 + 0.8 * n, 0.0, 1.0)) * neb * 1.5 * (1.0 - 0.7 * dust);
      float sumStar = 0.0;
      LOOP(i, 3) {
        float s = i == 0 ? 20.0 : i == 1 ? 56.0 : 150.0;
        float dens = min(1.0, u_stars * (i == 0 ? 0.5 : i == 1 ? 0.9 : 1.4)) * (0.6 + 0.8 * neb) * (1.0 - 0.6 * dust);
        float rad = i == 0 ? 0.06 : i == 1 ? 0.06 : 0.06;
        float br = (i == 0 ? 2.5 : i == 1 ? 1.6 : 1.0) * (0.3 + u_starBright);
        vec2 st = glints(uv * s, vec2(s), u_seed + 70.0 + float(i), dens, rad, uPixel * s, i == 0 ? 2.0 : 3.0);
        col += starColor(st.y) * st.x * br;
        sumStar += st.x * br;
      }
      return vec4(clamp(col, 0.0, 1.0), clamp(0.15 + 0.5 * neb * (0.5 + 0.5 * n) + 0.5 * sumStar, 0.0, 1.0));
#else
      // ---- clouds, lit from the top left: compare the density here with a step towards the sun
      float E = 0.12 / F;
      vec2 cs[2];
      LOOP(i, 2) cs[i] = clouds(uv + (i == 1 ? vec2(-0.7, 0.7) * E : vec2(0.0)));
      float d = cs[0].x;
      float shade = clamp(0.55 + (cs[0].y - cs[1].y) * 5.0, 0.0, 1.0);
#if TYPE == 2
      shade = clamp(shade - 0.4 * smoothstep(0.5, 0.85, cs[0].y), 0.0, 1.0);       // thick cloud is darker
#else
      shade = clamp(shade - 0.25 * smoothstep(0.65, 1.0, cs[0].y) + 0.15, 0.0, 1.0);
#endif
      vec3 sky = u_skyColor * (0.95 + 0.1 * cs[0].y);
      vec3 cc = mix(u_cloudShade, u_cloud, shade);
#if TYPE == 1
      d *= 0.9;                                         // cirrus is thin: the sky shows through
#endif
      vec3 col = mix(sky, cc, d);
      return vec4(clamp(col, 0.0, 1.0), clamp(0.15 + 0.6 * d + 0.25 * cs[0].y * d, 0.0, 1.0));
#endif
    }`,
});

export default [snow, ice, lava, water, sky];
