/* Tileable Art: "Bricks & Tiles".
 *
 * A layout step on the CPU fills the tile with rectangles (bricks-layouts.js: classic bonds and several
 * space-filling algorithms, all on a torus so everything wraps), then every rectangle is drawn as one instanced
 * quad: a rounded, bevelled, textured brick over a mortar background.
 *
 * Tiling: bricks never overlap, each one is drawn once per wrap copy, and everything inside a brick is a
 * function of the brick's own local coordinates and its own random numbers, so all copies are identical.
 * The mortar and the broad stains use periodic noise in tile coordinates.
 */
import { VS_TILE, drawFullscreen } from '../engine/gl.js';
import { resolveIncludes } from '../engine/glsl.js';
import { hexToRgb, mulberry32, hash32, clamp, MAX_PAD } from '../engine/util.js';
import { buildLayout, BOND_LAYOUTS, MODULAR_LAYOUTS, RANDOM_LAYOUTS } from './bricks-layouts.js';

const MATERIALS = ['clay', 'stone', 'glazed', 'wood', 'concrete'];
const FLOATS = 16;                         // floats per instance

// ------------------------------------------------------------------------------------------------ shaders

const BRICK_VS = `#version 300 es
layout(location = 0) in vec2 aCorner;      // quad corner, -1..1
layout(location = 1) in vec4 aRect;        // centre x, y and half-size x, y of the brick's cell, tile units
layout(location = 2) in vec4 aRnd0;        // per-brick random numbers: colour, brightness, hue, height
layout(location = 3) in vec4 aRnd1;        // tilt x, tilt y, detail offset, character
layout(location = 4) in vec4 aInfo;        // accent brick (0/1), kind, spare, spare
uniform vec4 uView;                        // window being rendered: x, y, width, height in tile units
uniform vec2 uRot;                         // cos, sin of the rotation of the whole layout
uniform float uMargin;                     // extra quad size for the anti-aliased edge, tile units
out vec2 vP;
out vec2 vUv;
out vec2 vHalf;                            // the same at all four corners (not "flat": that costs a geometry shader on Windows)
out vec4 vRnd0;
out vec4 vRnd1;
out vec4 vInfo;
void main() {
  vHalf = aRect.zw;
  vRnd0 = aRnd0;
  vRnd1 = aRnd1;
  vInfo = aInfo;
  vP = aCorner * (aRect.zw + uMargin);
  vec2 pos = aRect.xy + vec2(uRot.x * vP.x - uRot.y * vP.y, uRot.y * vP.x + uRot.x * vP.y);
  vUv = pos;
  gl_Position = vec4((pos - uView.xy) / uView.zw * 2.0 - 1.0, 0.0, 1.0);
}`;

// Broad dirty patches that run across bricks and joints alike. Periodic over the tile; used by both passes.
// (Octaves are written out rather than looped: it compiles several times faster.)
const STAINS = /* glsl */`
float stains(vec2 uv) {
  float n = pnoise(uv * 3.0, vec2(3.0), uSeed + 41.0) + 0.55 * pnoise(uv * 6.0, vec2(6.0), uSeed + 42.0)
          + 0.30 * pnoise(uv * 12.0, vec2(12.0), uSeed + 43.0) + 0.17 * pnoise(uv * 24.0, vec2(24.0), uSeed + 44.0);
  return smoothstep(-0.15, 0.85, n);
}
const vec3 GRIME = vec3(0.36, 0.32, 0.28);
`;

const MORTAR_FS = resolveIncludes(/* glsl */`#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oHeight;
uniform vec3 uMortar;
uniform vec3 uFreq;          // whole numbers of noise cells per tile: blotches, sand, fine grit
uniform float uPixel, uMortarH, uGrain, uGrime, uDetailH, uDeep, uSeed;
#include <noise>
${STAINS}
float keepT(float f) { return 1.0 - smoothstep(0.35, 0.8, f * uPixel); }
void main() {
  float lo = (pnoise(vUv * uFreq.x, vec2(uFreq.x), uSeed + 11.0) + 0.5 * pnoise(vUv * uFreq.x * 2.0, vec2(uFreq.x * 2.0), uSeed + 14.0)) / 1.5;
  float sand = (vnoise(vUv * uFreq.y, vec2(uFreq.y), uSeed + 12.0) - 0.5) * keepT(uFreq.y);
  float fine = (vnoise(vUv * uFreq.z, vec2(uFreq.z), uSeed + 13.0) - 0.5) * keepT(uFreq.z);
  vec3 col = uMortar * (1.0 + uGrain * (0.16 * lo + 0.30 * sand + 0.30 * fine));
  col *= 1.0 - uDeep;                                              // deep, narrow joints sit in the shade
  col = mix(col, col * GRIME, 0.6 * uGrime * stains(vUv));
  float h = uMortarH + uDetailH * uGrain * (0.5 * lo + 0.8 * sand + 0.5 * fine);
  oColor = vec4(col, 1.0);
  oHeight = vec4(vec3(clamp(h, 0.0, 1.0)), 1.0);
}`);

// Surface treatments. Each material provides:
//   erosion(q, dc)  how far the edge is eaten away, in units (>= 0); dc = distance to the nearest corner
//   surface(q, pu, bu, eu, col, hd)  changes the colour and returns the relief of the face
// q = brick-local position in units plus a per-brick offset (use it for noise), with x along the long side;
// pu = the same position without the offset, bu = half-size of the brick, eu = distance inside the edge.
const SURFACES = [
/* ---------------------------------------------------------------- clay brick */ /* glsl */`
float erosion(vec2 q, float dc) {
  float corner = 1.0 - smoothstep(0.0, 0.5, dc);
  float chips = smoothstep(0.1, 0.7, fb3(q * 2.6, 31.0) + 0.5 * corner);
  float nick = smoothstep(0.6, 0.95, vn(q * 9.0, 32.0)) * keep(9.0);
  float wob = 0.5 + 0.5 * fb2(q * 0.9, 33.0);
  return uWear * (0.12 * chips + 0.03 * nick + 0.04 * wob);
}
void surface(vec2 q, vec2 pu, vec2 bu, float eu, inout vec3 col, out float hd) {
  float cloud = fb3(q * 0.75, 1.0);                                     // slow drift of tone
  float mott = fb3(q * 2.6 + 31.0, 2.0);                                // blotches
  float grit = (vn(q * 13.0, 4.0) - 0.5) * keep(13.0);
  float sand = (vn(q * 34.0, 3.0) - 0.5) * keep(34.0);
  vec3 sp = spots(q * 7.0, 5.0);                                        // specks of iron and lime
  float speck = (1.0 - smoothstep(0.05, 0.05 + 0.16 * sp.z, sp.x)) * step(sp.y, 0.3 * uRough) * keep(30.0);
  vec3 pp = spots(q * 2.8, 6.0);                                        // the odd larger hole
  float pit = (1.0 - smoothstep(0.03, 0.05 + 0.12 * pp.z, pp.x)) * step(pp.y, 0.22 * uRough) * keep(12.0);
  float drag = (vn(vec2(q.x * 1.3, q.y * 21.0), 7.0) - 0.5) * keep(21.0);    // wire-cut drag lines
  float flash = fb2(vec2(q.x * 0.45, q.y * 1.5) + 77.0, 8.0);                // kiln flashing
  col *= 1.0 + 0.22 * cloud + (0.10 + 0.14 * uRough) * mott + uRough * (0.16 * grit + 0.14 * sand)
             + uStreaks * (0.20 * drag + 0.30 * flash);
  col = mix(col, col * mix(vec3(0.55, 0.5, 0.48), vec3(1.25, 1.22, 1.15), step(0.6, fract(sp.z * 7.7))), 0.7 * speck);
  col = mix(col, col * vec3(0.5, 0.45, 0.43), 0.8 * pit);
  float arris = (1.0 - smoothstep(0.02, 0.16, eu)) * (0.3 + 0.7 * vn(q * 5.0, 9.0));
  col = mix(col, col * 1.2 + 0.04, 0.7 * uWear * arris);                // worn edges are paler
  hd = uRough * (0.9 * mott + 0.5 * grit + 0.3 * sand) + 0.5 * uStreaks * drag - 0.5 * speck * uRough - 1.8 * pit;
}`,
/* ---------------------------------------------------------------- stone block */ /* glsl */`
float erosion(vec2 q, float dc) {
  float corner = 1.0 - smoothstep(0.0, 0.6, dc);
  float wob = 0.5 + 0.5 * fb3(q * 0.8, 33.0);                           // the edges are never straight
  float chips = smoothstep(0.05, 0.65, fb3(q * 2.1, 31.0) + 0.5 * corner);
  float nick = smoothstep(0.55, 0.95, vn(q * 7.0, 32.0)) * keep(7.0);
  return 0.03 * wob + uWear * (0.05 * wob + 0.11 * chips + 0.03 * nick);
}
void surface(vec2 q, vec2 pu, vec2 bu, float eu, inout vec3 col, out float hd) {
  float big = fb3(q * 0.6, 1.0);                                        // the split face rises and falls
  float r1 = 1.0 - abs(gn(q * 0.9 + 9.0, 2.0)), r2 = 1.0 - abs(gn(q * 1.9 + 3.0, 10.0));
  float cleft = 0.65 * r1 * r1 + 0.35 * r2 * r2 - 0.5;                  // creases
  float mott = fb3(q * 2.3 + 31.0, 3.0);
  float spk = (vn(q * 30.0, 4.0) - 0.5) * keep(30.0);
  float grit = (vn(q * 12.0, 8.0) - 0.5) * keep(12.0);
  float strata = fb3(vec2(q.x * 0.5, q.y * 4.5 + 1.2 * big), 5.0);      // bedding lines along the block
  vec3 pp = spots(q * 3.2, 6.0);
  float pit = (1.0 - smoothstep(0.04, 0.06 + 0.16 * pp.z, pp.x)) * step(pp.y, 0.4 * uRough) * keep(13.0);
  col *= 1.0 + 0.20 * big + (0.10 + 0.16 * uRough) * mott + uRough * (0.14 * spk + 0.14 * grit) + 0.4 * uStreaks * strata;
  col = mix(col, col * vec3(0.58, 0.55, 0.52), 0.7 * pit);
  float arris = (1.0 - smoothstep(0.02, 0.2, eu)) * (0.3 + 0.7 * vn(q * 4.0, 9.0));
  col = mix(col, col * 1.16 + 0.03, 0.6 * uWear * arris);
  hd = uRough * (2.2 * big + 1.3 * cleft + 0.7 * mott + 0.35 * grit) + 0.6 * uStreaks * strata - 1.6 * pit;
}`,
/* ---------------------------------------------------------------- glazed tile */ /* glsl */`
float erosion(vec2 q, float dc) {
  float corner = 1.0 - smoothstep(0.0, 0.35, dc);
  return uWear * 0.08 * smoothstep(0.25, 0.75, fb3(q * 3.0, 31.0) + 0.45 * corner);
}
void surface(vec2 q, vec2 pu, vec2 bu, float eu, inout vec3 col, out float hd) {
  float cloud = fb3(q * 0.7, 1.0);
  float wave = fb2(q * 1.5 + 5.0, 2.0);                                 // the glaze is never quite level
  float flow = fb3(vec2(q.x * 0.6, q.y * 4.0) + 9.0, 3.0);              // brush and run marks
  vec3 pp = spots(q * 5.0, 5.0);
  float pin = (1.0 - smoothstep(0.02, 0.07, pp.x)) * step(pp.y, 0.3 * uRough) * keep(40.0);    // pinholes
  col *= 1.0 + (0.03 + 0.08 * uRough) * cloud + 0.05 * uRough * wave + 0.12 * uStreaks * flow;
  float rim = 1.0 - smoothstep(0.0, 0.2, eu);                           // glaze runs thin on the edges
  col = mix(col, mix(col, vec3(1.0), 0.4), 0.5 * rim * rim);
  col = mix(col, col * 0.6, pin);
  float craze = 0.0;
  if (uWear > 0.0) {                                                    // crazing: a fine net of cracks in the glaze
    vec2 w2 = 0.3 * vec2(gn(q * 1.3, 11.0), gn(q * 1.3 + 7.0, 12.0));
    vec2 f12 = cells(q * 3.0 + w2, 9.0);
    float where = smoothstep(0.35, 0.65, 0.5 + 0.5 * fb2(q * 0.45 + 3.0, 13.0) + 0.6 * (uWear - 0.5));
    craze = (1.0 - smoothstep(0.0, 0.07, f12.y - f12.x)) * where * keep(40.0);
    col *= 1.0 - 0.3 * craze;
  }
  hd = uRough * (0.6 * wave + 0.3 * cloud) - 1.2 * pin - 0.3 * craze;
}`,
/* ---------------------------------------------------------------- wood plank */ /* glsl */`
float erosion(vec2 q, float dc) {
  float corner = 1.0 - smoothstep(0.0, 0.3, dc);
  float chips = smoothstep(0.3, 0.8, fb3(q * 2.2, 31.0) + 0.4 * corner);
  return uWear * (0.05 * chips + 0.015 * (0.5 + 0.5 * fb2(vec2(q.x * 0.7, q.y * 3.0), 33.0)));
}
void surface(vec2 q, vec2 pu, vec2 bu, float eu, inout vec3 col, out float hd) {
  float r1 = R1.w, r2 = fract(r1 * 37.31 + 0.137), r3 = fract(r1 * 91.73 + 0.71);
  float r4 = fract(r1 * 13.37 + 0.29), r5 = fract(r1 * 71.13 + 0.53);
  // The board was sawn somewhere beside the heart of the tree. Growth rings are distances from that line,
  // which drifts slowly along the board; where the line passes through the board the rings form arches.
  float wander = fb3(vec2(q.x * 0.16, q.y * 0.7), 1.0);
  float heart = mix(-2.6, 2.6, r2);
  float along = (pu.x - mix(-8.0, 8.0, r3)) * 0.05;
  float dist = sqrt((pu.y - heart) * (pu.y - heart) + along * along + 0.05);
  float rings = mix(4.0, 9.0, r4);
  float g = dist * rings + 1.6 * wander;
  // an occasional knot: the rings bend around it
  float hasKnot = step(0.86, r5);
  vec2 kp = vec2(mix(-0.8, 0.8, fract(r5 * 17.3)) * bu.x, mix(-0.45, 0.45, fract(r5 * 29.7)) * bu.y);
  vec2 kd = (pu - kp) * vec2(0.55, 1.0);
  float kr = 0.09 + 0.09 * fract(r5 * 43.1);
  g += 2.2 * hasKnot * exp(-dot(kd, kd) / (kr * kr * 6.0));
  float late = pow(0.5 + 0.5 * sin(TAU * g), 2.5) * keep(rings * 2.5);         // dark summer wood
  float fibre = (vn(vec2(q.x * 2.5, q.y * 55.0), 2.0) - 0.5) * keep(55.0);
  float pore = smoothstep(0.62, 0.9, vn(vec2(q.x * 5.0, q.y * 95.0), 3.0)) * keep(95.0);
  float fig = fb3(vec2(q.x * 0.5, q.y * 6.0), 4.0);                             // lighter and darker streaks
  float core = hasKnot * (1.0 - smoothstep(kr * 0.55, kr * 1.05, length(kd)));
  col *= 1.0 + 0.10 * wander + uStreaks * (0.30 * fig - 0.34 * late) + (0.08 + 0.12 * uRough) * fibre;
  col = mix(col, col * vec3(0.62, 0.52, 0.45), pore * (0.25 + 0.55 * uRough));
  col = mix(col, col * vec3(0.36, 0.26, 0.2), 0.85 * core);
  float arris = (1.0 - smoothstep(0.01, 0.08, eu)) * (0.3 + 0.7 * vn(vec2(q.x * 1.5, q.y * 9.0), 8.0));
  col = mix(col, col * 1.15 + 0.03, 0.6 * uWear * arris);
  hd = -uRough * (0.6 * late + 0.9 * pore - 0.6 * fibre) + 0.3 * uStreaks * fig - 0.7 * core;
}`,
/* ---------------------------------------------------------------- concrete paver */ /* glsl */`
float erosion(vec2 q, float dc) {
  float corner = 1.0 - smoothstep(0.0, 0.45, dc);
  float chips = smoothstep(0.1, 0.7, fb3(q * 2.4, 31.0) + 0.5 * corner);
  float nick = smoothstep(0.55, 0.95, vn(q * 10.0, 32.0)) * keep(10.0);
  return uWear * (0.11 * chips + 0.04 * nick + 0.02 * (0.5 + 0.5 * fb2(q * 0.9, 33.0)));
}
void surface(vec2 q, vec2 pu, vec2 bu, float eu, inout vec3 col, out float hd) {
  float cloud = fb3(q * 0.6, 1.0);
  float mott = fb3(q * 2.4 + 31.0, 2.0);
  float agg = (vn(q * 22.0, 3.0) - 0.5) * keep(22.0);
  float fine = (vn(q * 55.0, 4.0) - 0.5) * keep(55.0);
  vec3 st = spots(q * 6.0, 5.0);                                        // bits of aggregate showing through
  float stone = (1.0 - smoothstep(0.08, 0.1 + 0.2 * st.z, st.x)) * step(st.y, 0.45) * keep(20.0);
  vec3 pp = spots(q * 9.0, 6.0);                                        // air holes
  float pit = (1.0 - smoothstep(0.03, 0.05 + 0.12 * pp.z, pp.x)) * step(pp.y, 0.5 * uRough) * keep(35.0);
  float run = fb3(vec2(q.x * 0.5, q.y * 3.0) + 13.0, 7.0);              // trowel and weather streaks
  col *= 1.0 + 0.14 * cloud + 0.10 * mott + uRough * (0.20 * agg + 0.18 * fine) + 0.25 * uStreaks * run;
  col = mix(col, col * (0.7 + 0.55 * fract(st.z * 7.3)), 0.6 * stone * uRough);
  col = mix(col, col * 0.55, 0.85 * pit);
  float arris = (1.0 - smoothstep(0.02, 0.14, eu)) * (0.3 + 0.7 * vn(q * 5.0, 8.0));
  col = mix(col, col * 1.15 + 0.03, 0.6 * uWear * arris);
  hd = uRough * (0.6 * mott + 0.5 * agg + 0.3 * fine + 0.3 * stone) - 1.5 * pit + 0.4 * uStreaks * run;
}`,
];

const brickFsCache = new Map();
function brickFS(material) {
  let src = null;
  src = resolveIncludes(/* glsl */`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vP;                  // position inside the brick: tile units, the brick's own frame, origin at its centre
in vec2 vUv;                 // tile coordinate
in vec2 vHalf;               // half-size of the brick's cell (brick plus half a joint all round)
in vec4 vRnd0;
in vec4 vRnd1;
in vec4 vInfo;
vec4 R0, R1;                 // the brick's random numbers, snapped back to the exact values sent (see main)
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oHeight;
uniform sampler2D uColors;
uniform vec3 uAccent;
uniform float uPixel;        // one render pixel, tile units
uniform float uUnit;         // short side of the nominal smallest brick, tile units
uniform float uGap;          // mortar width, tile units
uniform float uRound;        // corner radius, tile units
uniform float uBevel;        // bevel width, tile units
uniform float uProfile;      // -1 hollow .. 0 straight .. 1 rounded
uniform float uFaceH;        // height of a brick face
uniform float uMortarH;      // height of the mortar
uniform float uLift;         // per-brick height variation
uniform float uTilt;         // per-brick tilt: height change from the centre to an edge
uniform float uDetailH;      // scale of the surface relief
uniform float uValVar, uHueVar, uRough, uStreaks, uWear, uGrime;
uniform float uShade;        // how dark the foot of a brick and the mortar beside it get
uniform float uSeed;
#include <noise>
#include <color>
#include <sdf>
${STAINS}
// Compact noise for the brick's own frame. It does not need to tile: every copy of a brick sees the same
// coordinates and the same random numbers. Coordinates are kept positive.
uint bh(ivec2 c, uint s) { return ihash(uint(c.x) ^ ihash(uint(c.y) ^ s)); }
float vn(vec2 p, float seed) {                                          // value noise, 0..1
  uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hashf(bh(c, s)), hashf(bh(c + ivec2(1, 0), s)), u.x),
             mix(hashf(bh(c + ivec2(0, 1), s)), hashf(bh(c + ivec2(1, 1), s)), u.x), u.y);
}
vec2 bgrad(uint h) { return vec2(float(h & 0xffffu), float(h >> 16)) * (2.0 / 65535.0) - 1.0; }
float gn(vec2 p, float seed) {                                          // gradient noise, about -1..1
  uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(bgrad(bh(c, s)), f), b = dot(bgrad(bh(c + ivec2(1, 0), s)), f - vec2(1.0, 0.0));
  float d = dot(bgrad(bh(c + ivec2(0, 1), s)), f - vec2(0.0, 1.0)), e = dot(bgrad(bh(c + ivec2(1, 1), s)), f - vec2(1.0, 1.0));
  return 1.7 * mix(mix(a, b, u.x), mix(d, e, u.x), u.y);
}
float fb2(vec2 p, float s) { return (gn(p, s) + 0.5 * gn(p * 2.0 + 17.0, s + 1.0)) / 1.5; }
float fb3(vec2 p, float s) { return (gn(p, s) + 0.5 * gn(p * 2.0 + 17.0, s + 1.0) + 0.25 * gn(p * 4.0 + 31.0, s + 2.0)) / 1.75; }
// Scattered points: vec3(distance to the nearest one, two random numbers that belong to it).
vec3 spots(vec2 p, float seed) {
  uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float d1 = 1e9; uint best = 0u;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    uint h = bh(c + ivec2(x, y), s);
    vec2 r = vec2(float(x), float(y)) + vec2(hashf(h), hashf(ihash(h))) - f;
    float d = dot(r, r);
    if (d < d1) { d1 = d; best = h; }
  }
  uint h2 = ihash(best ^ 0x9e3779b9u);
  return vec3(sqrt(d1), hashf(h2), hashf(ihash(h2)));
}
// Distances to the nearest and second nearest scattered point (their difference is small along cell borders).
vec2 cells(vec2 p, float seed) {
  uint s = floatBitsToUint(seed);
  vec2 fl = floor(p), f = p - fl; ivec2 c = ivec2(fl);
  float d1 = 1e9, d2 = 1e9;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    uint h = bh(c + ivec2(x, y), s);
    vec2 r = vec2(float(x), float(y)) + vec2(hashf(h), hashf(ihash(h))) - f;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
  }
  return sqrt(vec2(d1, d2));
}
// 1 while a detail of that many cells per unit is comfortably larger than a pixel, 0 once it is not.
float keep(float cells) { return 1.0 - smoothstep(0.35, 0.8, cells * uPixel / uUnit); }
${SURFACES[material]}
void main() {
  R0 = floor(vRnd0 * 4096.0 + 0.5) / 4096.0;                            // interpolation may be off by a rounding error
  R1 = floor(vRnd1 * 4096.0 + 0.5) / 4096.0;
  float hg = 0.5 * min(uGap, 1.2 * min(vHalf.x, vHalf.y));              // half a joint (less around tiny bricks)
  vec2 b = vHalf - hg;                                                  // half-size of the brick itself
  float rad = min(uRound, min(b.x, b.y));
  float d0 = sdRoundBox(vP, b, rad);                                    // < 0 inside the pristine brick
  float px = clamp(fwidth(d0), 0.5 * uPixel, 2.0 * uPixel);             // one pixel across the edge

  bool wide = vHalf.x >= vHalf.y * 0.9999;                                      // x along the long side
  vec2 pl = wide ? vP : vec2(vP.y, -vP.x);
  vec2 pu = pl / uUnit, bu = (wide ? b : b.yx) / uUnit;
  vec2 q = pu + 300.0 + 200.0 * vec2(R1.z, fract(R1.z * 57.31 + 0.5));

  float d = d0 + uUnit * min(erosion(q, length(abs(pu) - bu)), 0.3 * bu.y);   // worn and chipped edge (bu.y: half the short side)
  float thin = clamp(1.0 - hg / px, 0.0, 1.0);                          // joint thinner than a pixel: bricks touch
  float a = clamp(0.5 - d / px + 0.5 * thin, 0.0, 1.0);                 // coverage
  float e = max(-d, 0.0);                                               // distance inside the edge
  float t = clamp(e / max(uBevel, px), 0.0, 1.0);
  float prof = uProfile >= 0.0 ? 1.0 - pow(1.0 - t, 1.0 + 3.0 * uProfile) : pow(t, 1.0 - 3.0 * uProfile);

  vec3 col = vInfo.x > 0.5 ? uAccent : ramp(uColors, R0.x);
  col = hueRotate(col, (R0.z - 0.5) * 2.2 * uHueVar);
  col *= 1.0 + (R0.y - 0.5) * 0.9 * uValVar;
  float eu = e / uUnit, hd;
  surface(q, pu, bu, eu, col, hd);

  // Dirt creeps in from the joints in patches; broad stains run across bricks and mortar alike.
  float creep = 1.0 - smoothstep(0.0, 0.05 + 0.5 * uGrime * (0.5 + 0.5 * fb2(q * 1.7 + 50.0, 21.0)), eu);
  col = mix(col, col * GRIME, clamp(uGrime * (0.7 * creep + 0.6 * stains(vUv)), 0.0, 1.0));
  col *= 1.0 - 0.7 * uShade * (1.0 - prof) * (1.0 - prof);              // the foot of the brick sits in the joint's shade

  vec2 tl = (R1.xy - 0.5) * 2.0;
  float face = uFaceH + uLift * (R0.w - 0.5) * 2.0 + uTilt * dot(tl, vP / b) + uDetailH * hd;
  float h = clamp(mix(uMortarH, face, prof), 0.0, 1.0);

  // Beside the brick: a soft shadow and some dirt on the mortar.
  float near = 1.0 - smoothstep(0.0, max(hg, px), max(d, 0.0));
  float k = (1.0 - a) * near * near * (1.0 - (1.0 - uShade) * (1.0 - 0.4 * uGrime));
  oColor = vec4(max(col, 0.0) * a, a + k);
  oHeight = vec4(vec3(h) * a, a);
}`);
  return src;
}

// ------------------------------------------------------------------------------------------------ instance

class BricksInstance {
  constructor(engine) {
    const gl = engine.gl;
    this.gl = gl;
    this.count = 0;
    this.vao = gl.createVertexArray();
    this.quad = gl.createBuffer();
    this.inst = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    for (let i = 0; i < 4; i++) {
      gl.enableVertexAttribArray(1 + i);
      gl.vertexAttribPointer(1 + i, 4, gl.FLOAT, false, FLOATS * 4, i * 16);
      gl.vertexAttribDivisor(1 + i, 1);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  async update(params, ctx) {
    const gl = this.gl;
    const lay = buildLayout(params);
    const diag = !!params.diagonal;
    const S = diag ? Math.SQRT1_2 : 1;                    // a diagonal layout is the same layout turned 45 degrees and shrunk
    const n = lay.count;

    // One instance per brick per wrap copy. Copies of a brick stay next to each other in the buffer.
    const rnd = mulberry32(hash32(((params.seed | 0) + 0x632be5ab) >>> 0) || 1);
    const accentMode = params.accent, accentAmount = +params.accentAmount || 0;
    const pad = MAX_PAD + 0.01;
    let data = new Float32Array(Math.max(64, Math.ceil(n * 1.7)) * FLOATS), m = 0;
    for (let i = 0; i < n; i++) {
      const w = lay.w[i] / lay.gw, h = lay.h[i] / lay.gh;
      let cx = lay.x[i] / lay.gw + w / 2, cy = lay.y[i] / lay.gh + h / 2;
      const hw = 0.5 * w * S, hh = 0.5 * h * S;
      const r = [0, 0, 0, 0, 0, 0, 0, 0];
      for (let k = 0; k < 8; k++) r[k] = Math.floor(rnd() * 4096) / 4096;   // multiples of 1/4096: the shader can snap back to them
      const ra = rnd();
      const accent = accentMode === 'pattern' ? lay.kind[i] : accentMode === 'random' ? (ra < accentAmount ? 1 : 0) : 0;
      let ex = hw, ey = hh, step = 1;
      if (diag) {
        const x = (cx - cy) / 2, y = (cx + cy) / 2;       // the lattice becomes (1/2, 1/2), (-1/2, 1/2)
        cx = x; cy = y;
        ex = ey = (hw + hh) * Math.SQRT1_2;
        step = 0.5;
      }
      cx -= Math.floor(cx); cy -= Math.floor(cy);
      const u0 = Math.ceil((-pad - ex - cx) / step), u1 = Math.floor((1 + pad + ex - cx) / step);
      const v0 = Math.ceil((-pad - ey - cy) / step), v1 = Math.floor((1 + pad + ey - cy) / step);
      for (let v = v0; v <= v1; v++) for (let u = u0; u <= u1; u++) {
        if (diag && ((u + v) & 1)) continue;
        if ((m + 1) * FLOATS > data.length) { const grown = new Float32Array(data.length * 2); grown.set(data); data = grown; }
        const o = m * FLOATS;
        data[o] = cx + u * step; data[o + 1] = cy + v * step; data[o + 2] = hw; data[o + 3] = hh;
        data[o + 4] = r[0]; data[o + 5] = r[1]; data[o + 6] = r[2]; data[o + 7] = r[3];
        data[o + 8] = r[4]; data[o + 9] = r[5]; data[o + 10] = r[6]; data[o + 11] = r[7];
        data[o + 12] = accent; data[o + 13] = lay.kind[i]; data[o + 14] = 0; data[o + 15] = 0;
        m++;
      }
    }
    this.count = m;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, m * FLOATS), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    // Everything is measured against the short side of the smallest brick.
    const unit = lay.unit * S;
    const gap = clamp(+params.gap, 0, 0.9) * unit;
    const body = unit - gap;
    const depth = clamp(+params.depth, 0, 1);
    const faceH = 0.72, mortarH = faceH - 0.62 * depth;
    const room = Math.min(1, depth / 0.4);                // uneven bricks never sink below the mortar
    const detailH = 0.045 * clamp(unit * 12, 0.3, 3);     // deeper relief on bigger bricks: the same slopes at any scale
    const sm = clamp(depth / 0.5, 0, 1), shade = 0.5 * sm * sm * (3 - 2 * sm);
    const seed = (params.seed | 0) % 1000;
    const material = Math.max(0, MATERIALS.indexOf(params.material));

    // Compiled off the main thread where the browser allows it: the page stays responsive the first time a material is used.
    const compile = ctx.programAsync ? ctx.programAsync.bind(ctx) : async (...a) => ctx.program(...a);
    const [brickProg, mortarProg] = await Promise.all([
      compile(BRICK_VS, brickFS(material), 'bricks-' + MATERIALS[material]),
      compile(VS_TILE, MORTAR_FS, 'bricks-mortar'),
    ]);
    this.brickProg = brickProg;
    this.mortarProg = mortarProg;
    this.brickU = {
      uRot: diag ? [Math.SQRT1_2, Math.SQRT1_2] : [1, 0],
      uColors: ctx.ramp(params.colors),
      uAccent: hexToRgb(params.accentColor),
      uUnit: unit, uGap: gap,
      uRound: clamp(+params.round, 0, 1) * 0.5 * body,
      uBevel: clamp(+params.bevel, 0, 1) * 0.5 * body,
      uProfile: clamp(+params.profile, -1, 1),
      uFaceH: faceH, uMortarH: mortarH,
      uLift: 0.07 * params.uneven * room, uTilt: 0.06 * params.uneven * room, uDetailH: detailH,
      uValVar: +params.brightVar, uHueVar: +params.hueVar,
      uRough: +params.rough, uStreaks: +params.streaks, uWear: +params.wear, uGrime: +params.grime,
      uShade: shade, uSeed: seed,
    };
    this.mortarU = {
      uMortar: hexToRgb(params.mortarColor),
      uFreq: [Math.max(2, Math.round(1.5 / unit)), Math.max(4, Math.round(7 / unit)), Math.max(8, Math.round(22 / unit))],
      uMortarH: mortarH, uGrain: +params.mortarGrain, uGrime: +params.grime, uDetailH: detailH,
      uDeep: Math.min(0.3, 0.25 * (depth * 0.62 * 0.02) / Math.max(gap, 1e-4)),
      uSeed: seed,
    };
  }

  render(rc) {
    const gl = rc.gl;
    if (!this.brickProg) return;
    this.mortarProg.use().set({ uView: rc.view, uPixel: rc.pixel, ...this.mortarU });
    drawFullscreen(gl);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);                       // premultiplied "over"
    this.brickProg.use().set({ uView: rc.view, uPixel: rc.pixel, uMargin: 1.5 * rc.pixel, ...this.brickU });
    gl.bindVertexArray(this.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
  }

  dispose() {
    const gl = this.gl;
    gl.deleteBuffer(this.quad);
    gl.deleteBuffer(this.inst);
    gl.deleteVertexArray(this.vao);
  }
}

// ------------------------------------------------------------------------------------------------ definition

const isBond = p => BOND_LAYOUTS.includes(p.layout);
const isModular = p => MODULAR_LAYOUTS.includes(p.layout);
const isRandom = p => RANDOM_LAYOUTS.includes(p.layout);

export default {
  id: 'bricks',
  name: 'Bricks & Tiles',
  kind: 'procedural',
  description: 'Brick bonds, tile patterns and space-filling layouts in clay, stone, glazed tile, wood or concrete.',
  post: { relief: 0.55 },
  params: [
    {
      id: 'material', label: 'Material', type: 'select', default: 'clay',
      options: [
        { value: 'clay', label: 'Clay brick' }, { value: 'stone', label: 'Stone block' }, { value: 'glazed', label: 'Glazed tile' },
        { value: 'wood', label: 'Wood plank' }, { value: 'concrete', label: 'Concrete paver' },
      ],
    },
    { type: 'group', label: 'Layout' },
    {
      id: 'layout', label: 'Layout', type: 'select', default: 'running',
      options: [
        { value: 'running', label: 'Running bond' }, { value: 'stack', label: 'Stack bond' },
        { value: 'flemish', label: 'Flemish bond' }, { value: 'english', label: 'English bond' },
        { value: 'herringbone', label: 'Herringbone' }, { value: 'basket', label: 'Basket weave' },
        { value: 'pinwheel', label: 'Pinwheel (windmill)' }, { value: 'hopscotch', label: 'Hopscotch' },
        { value: 'courses', label: 'Random: courses of mixed lengths' }, { value: 'ashlar', label: 'Random: packed blocks (ashlar)' },
        { value: 'subdivide', label: 'Random: subdivision (Mondrian)' }, { value: 'growth', label: 'Random: grown from seeds' },
        { value: 'merge', label: 'Random: merged cells' },
      ],
    },
    {
      id: 'offset', label: 'Offset between rows', type: 'select', default: 'half', show: p => p.layout === 'running',
      options: [{ value: 'half', label: 'Half a brick' }, { value: 'third', label: 'A third' }, { value: 'quarter', label: 'A quarter' }, { value: 'random', label: 'Random' }],
    },
    { id: 'columns', label: 'Bricks across', type: 'range', min: 1, max: 24, step: 1, default: 4, show: isBond },
    { id: 'rows', label: 'Rows', type: 'range', min: 1, max: 48, step: 1, default: 12, show: isBond, hint: 'Rounded to a whole number of pattern repeats so the texture tiles' },
    { id: 'ratio', label: 'Proportion', type: 'range', min: 2, max: 8, step: 1, default: 3, show: isModular, hint: 'How many widths long a brick is (for hopscotch: how much larger the big tile is)' },
    { id: 'repeats', label: 'Pattern repeats', type: 'range', min: 1, max: 12, step: 1, default: 2, show: isModular },
    { id: 'gridX', label: 'Grid columns', type: 'range', min: 2, max: 64, step: 1, default: 16, show: isRandom, hint: 'The layout is built on a grid of cells: more cells, smaller pieces' },
    { id: 'gridY', label: 'Grid rows', type: 'range', min: 2, max: 64, step: 1, default: 16, show: isRandom },
    { id: 'minSize', label: 'Smallest piece', type: 'range', min: 1, max: 8, step: 1, default: 1, show: isRandom, hint: 'In grid cells' },
    { id: 'maxSize', label: 'Largest piece', type: 'range', min: 1, max: 16, step: 1, default: 4, show: isRandom, hint: 'In grid cells' },
    { id: 'elongation', label: 'Longest shape', type: 'range', min: 1, max: 8, step: 0.25, default: 3, show: p => isRandom(p) && p.layout !== 'courses', hint: 'How many times longer than wide a piece may be' },
    { id: 'varyRows', label: 'Mixed row heights', type: 'toggle', default: false, show: p => p.layout === 'courses' },
    { id: 'diagonal', label: 'Lay diagonally', type: 'toggle', default: false, hint: 'Turn the whole layout 45 degrees' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },

    { type: 'group', label: 'Mortar' },
    { id: 'gap', label: 'Mortar width', type: 'range', min: 0, max: 0.5, step: 0.01, default: 0.14 },
    { id: 'depth', label: 'Mortar depth', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5 },
    { id: 'mortarColor', label: 'Mortar colour', type: 'color', default: '#b3aa9c' },
    { id: 'mortarGrain', label: 'Mortar grain', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6 },

    { type: 'group', label: 'Shape' },
    { id: 'round', label: 'Corner rounding', type: 'range', min: 0, max: 1, step: 0.01, default: 0.08 },
    { id: 'bevel', label: 'Bevel width', type: 'range', min: 0, max: 1, step: 0.01, default: 0.14 },
    { id: 'profile', label: 'Bevel shape', type: 'range', min: -1, max: 1, step: 0.05, default: 0.5, hint: 'Hollow, straight or rounded' },
    { id: 'uneven', label: 'Unevenness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, hint: 'Bricks sit at slightly different heights and angles' },

    { type: 'group', label: 'Colour' },
    { id: 'colors', label: 'Brick colours', type: 'gradient', default: [[0, '#6b2e22'], [0.3, '#8c3d2b'], [0.6, '#a24a33'], [0.85, '#b3583a'], [1, '#8a4b3b']], hint: 'Each brick picks one colour from this gradient' },
    { id: 'brightVar', label: 'Brightness variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35 },
    { id: 'hueVar', label: 'Hue variation', type: 'range', min: 0, max: 1, step: 0.01, default: 0.1 },
    {
      id: 'accent', label: 'Accent bricks', type: 'select', default: 'none',
      options: [{ value: 'none', label: 'None' }, { value: 'random', label: 'Scattered' }, { value: 'pattern', label: 'Follow the pattern' }],
      hint: 'A second colour: scattered at random, or on the headers, small tiles or alternate bricks of the pattern',
    },
    { id: 'accentAmount', label: 'Accent amount', type: 'range', min: 0, max: 0.5, step: 0.01, default: 0.08, show: p => p.accent === 'random' },
    { id: 'accentColor', label: 'Accent colour', type: 'color', default: '#3f2c26', show: p => p.accent !== 'none' },

    { type: 'group', label: 'Surface' },
    { id: 'rough', label: 'Roughness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.6, hint: 'Grain and pitting' },
    { id: 'streaks', label: 'Streaks', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3, hint: 'Marks along the brick; the grain of wood' },
    { id: 'wear', label: 'Edge wear', type: 'range', min: 0, max: 1, step: 0.01, default: 0.4, hint: 'Worn and chipped edges' },
    { id: 'grime', label: 'Grime', type: 'range', min: 0, max: 1, step: 0.01, default: 0.3, hint: 'Dirt gathering along the joints' },
  ],
  presets: [
    { name: 'Red brick wall', category: 'Bricks & Tiles', params: {} },
    {
      name: 'Yellow stock brick', category: 'Bricks & Tiles',
      params: {
        layout: 'flemish', columns: 4, rows: 14, seed: 7, gap: 0.13, depth: 0.45, mortarColor: '#c4baa4',
        colors: [[0, '#8f6f3e'], [0.3, '#b08c50'], [0.6, '#c7a561'], [0.85, '#d4b877'], [1, '#a98a5c']],
        brightVar: 0.4, hueVar: 0.08, accent: 'pattern', accentColor: '#7d6449', wear: 0.5, grime: 0.4,
      },
    },
    {
      name: 'White painted brick', category: 'Bricks & Tiles',
      params: {
        layout: 'english', columns: 4, rows: 12, seed: 3, gap: 0.12, depth: 0.3, mortarColor: '#d9d6ce', mortarGrain: 0.25,
        round: 0.14, bevel: 0.2, profile: 0.7, uneven: 0.35,
        colors: [[0, '#d8d5cd'], [0.5, '#e6e4dd'], [1, '#f0eee9']], brightVar: 0.12, hueVar: 0.02,
        rough: 0.4, streaks: 0.15, wear: 0.3, grime: 0.08,
      },
    },
    {
      name: 'Subway tile', category: 'Bricks & Tiles',
      params: {
        material: 'glazed', layout: 'running', offset: 'half', columns: 4, rows: 8, seed: 5,
        gap: 0.045, depth: 0.3, mortarColor: '#bdbbb4', mortarGrain: 0.3, round: 0.05, bevel: 0.12, profile: 0.7, uneven: 0.3,
        colors: [[0, '#ecebe6'], [1, '#f7f7f3']], brightVar: 0.05, hueVar: 0, rough: 0.1, streaks: 0, wear: 0.05, grime: 0.12,
      },
    },
    {
      name: 'Cinder block', category: 'Bricks & Tiles',
      params: {
        material: 'concrete', layout: 'stack', columns: 3, rows: 6, seed: 11, gap: 0.06, depth: 0.45, mortarColor: '#a19e96',
        round: 0.03, bevel: 0.05, uneven: 0.15,
        colors: [[0, '#8b8a86'], [0.5, '#9b9a95'], [1, '#aaa9a3']], brightVar: 0.2, hueVar: 0.03,
        rough: 0.85, streaks: 0.15, wear: 0.35, grime: 0.3,
      },
    },
    {
      name: 'Terracotta pavers', category: 'Bricks & Tiles',
      params: {
        layout: 'hopscotch', ratio: 2, repeats: 2, seed: 4, gap: 0.08, depth: 0.4, mortarColor: '#b6aa94',
        round: 0.1, bevel: 0.14, uneven: 0.3,
        colors: [[0, '#a5532e'], [0.4, '#bd683a'], [0.75, '#cc7b48'], [1, '#d7935e']], brightVar: 0.4, hueVar: 0.15,
        accent: 'pattern', accentColor: '#3f5661', rough: 0.4, streaks: 0.15, wear: 0.45, grime: 0.35,
      },
    },
    {
      name: 'Basket weave pavers', category: 'Bricks & Tiles',
      params: {
        layout: 'basket', ratio: 2, repeats: 3, seed: 9, gap: 0.1, depth: 0.45, mortarColor: '#9a9486',
        round: 0.15, bevel: 0.2, uneven: 0.5,
        colors: [[0, '#6a3a30'], [0.35, '#8a4a38'], [0.7, '#a05a40'], [1, '#b87a55']], brightVar: 0.4, hueVar: 0.12,
        rough: 0.65, streaks: 0.25, wear: 0.6, grime: 0.45,
      },
    },
    {
      name: 'Herringbone parquet', category: 'Wood',
      params: {
        material: 'wood', layout: 'herringbone', ratio: 5, repeats: 1, diagonal: true, seed: 6,
        gap: 0.02, depth: 0.25, mortarColor: '#2b1e15', mortarGrain: 0.2, round: 0.02, bevel: 0.06, profile: 0.6, uneven: 0.1,
        colors: [[0, '#8a5a32'], [0.35, '#a87040'], [0.7, '#be8850'], [1, '#d0a068']], brightVar: 0.35, hueVar: 0.08,
        rough: 0.4, streaks: 0.7, wear: 0.1, grime: 0.1,
      },
    },
    {
      name: 'Oak plank floor', category: 'Wood',
      params: {
        material: 'wood', layout: 'courses', gridX: 24, gridY: 8, minSize: 8, maxSize: 18, seed: 2,
        gap: 0.015, depth: 0.3, mortarColor: '#2f2219', mortarGrain: 0.2, round: 0.01, bevel: 0.05, profile: 0.6, uneven: 0.12,
        colors: [[0, '#9a6c40'], [0.4, '#b5854f'], [0.75, '#c99a62'], [1, '#d9b07a']], brightVar: 0.3, hueVar: 0.06,
        rough: 0.45, streaks: 0.75, wear: 0.1, grime: 0.12,
      },
    },
    {
      name: 'Random ashlar stone', category: 'Stone',
      params: {
        material: 'stone', layout: 'ashlar', gridX: 16, gridY: 16, minSize: 2, maxSize: 5, elongation: 2.5, seed: 8,
        gap: 0.1, depth: 0.55, mortarColor: '#8d8778', round: 0.12, bevel: 0.25, profile: 0.3, uneven: 0.6,
        colors: [[0, '#8f8672'], [0.3, '#a59a82'], [0.6, '#b8ab90'], [0.85, '#c7bda4'], [1, '#9c9588']], brightVar: 0.4, hueVar: 0.12,
        rough: 0.7, streaks: 0.2, wear: 0.6, grime: 0.4,
      },
    },
    {
      name: 'Castle wall', category: 'Stone',
      params: {
        material: 'stone', layout: 'courses', varyRows: true, gridX: 20, gridY: 10, minSize: 2, maxSize: 5, seed: 12,
        gap: 0.14, depth: 0.7, mortarColor: '#6b665c', round: 0.25, bevel: 0.4, profile: 0.2, uneven: 0.8,
        colors: [[0, '#5e5c58'], [0.4, '#77746e'], [0.75, '#8e8a82'], [1, '#a39f95']], brightVar: 0.45, hueVar: 0.1,
        rough: 0.8, streaks: 0.2, wear: 0.8, grime: 0.55,
      },
    },
    {
      name: 'Cobblestone setts', category: 'Stone',
      params: {
        material: 'stone', layout: 'growth', gridX: 20, gridY: 20, minSize: 2, maxSize: 4, elongation: 1.75, seed: 14,
        gap: 0.16, depth: 0.75, mortarColor: '#4a443c', round: 0.45, bevel: 0.6, profile: 0.6, uneven: 0.7,
        colors: [[0, '#4c4a48'], [0.5, '#66635f'], [1, '#85817b']], brightVar: 0.4, hueVar: 0.06,
        rough: 0.6, streaks: 0.1, wear: 0.7, grime: 0.5,
      },
    },
    {
      name: 'Mosaic', category: 'Bricks & Tiles',
      params: {
        material: 'glazed', layout: 'merge', gridX: 24, gridY: 24, minSize: 1, maxSize: 3, elongation: 2, seed: 21,
        gap: 0.14, depth: 0.4, mortarColor: '#d8d6cf', mortarGrain: 0.3, round: 0.2, bevel: 0.25, profile: 0.6, uneven: 0.5,
        colors: [[0, '#1f4e6b'], [0.25, '#2d7a9a'], [0.5, '#48a6b8'], [0.75, '#8fd0cf'], [1, '#e6f1e8']], brightVar: 0.25, hueVar: 0.2,
        accent: 'random', accentAmount: 0.06, accentColor: '#c9a23f', rough: 0.1, streaks: 0, wear: 0.1, grime: 0.1,
      },
    },
    {
      name: 'Mondrian tiles', category: 'Bricks & Tiles',
      params: {
        material: 'glazed', layout: 'subdivide', gridX: 16, gridY: 16, minSize: 2, maxSize: 8, elongation: 3, seed: 17,
        gap: 0.12, depth: 0.3, mortarColor: '#1a1a1a', mortarGrain: 0.2, round: 0.02, bevel: 0.08, profile: 0.6, uneven: 0.15,
        colors: [[0, '#f2efe6'], [0.62, '#f2efe6'], [0.63, '#c8242b'], [0.76, '#c8242b'], [0.77, '#1f4fa0'], [0.88, '#1f4fa0'], [0.89, '#f0c419'], [1, '#f0c419']],
        brightVar: 0.04, hueVar: 0, rough: 0.08, streaks: 0, wear: 0.05, grime: 0.05,
      },
    },
  ],
  create: engine => new BricksInstance(engine),
  // Lets the library start compiling a material's shader before its thumbnail's turn comes.
  warm: (engine, params) => {
    const material = Math.max(0, MATERIALS.indexOf(params.material));
    return engine.programAsync(BRICK_VS, brickFS(material), 'bricks-' + MATERIALS[material]);
  },
};
