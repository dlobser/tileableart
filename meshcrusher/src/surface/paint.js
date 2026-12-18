// Painterly albedo baker: "gouache / thick poster paint on a hand-made clay model", made of real
// brush strokes that travel over the surface.
//
//   bakeTexture(meshes, thing, { size = 1024, rng }) -> { width, height, data: Uint8ClampedArray RGBA, paintMeta, normalMap? }
//     row 0 = top of the image = v 1. Meshes must carry `uvs` (see unwrap.js). Alpha is 255 everywhere.
//     With paint.normalStrength > 0 (default 0.6): image.normalMap = { width, height, data } tangent-space
//     brush-stroke normal map (glTF / OpenGL +Y up, flat = 128,128,255; frame = mesh.tangents or the same
//     Lengyel frame tangents.js computes; see paintNormal.js), and paintMeta.relief = the relief height field.
//   evalPaintDrivers(meshes, thing) -> per mesh { curvature, normalUp, normalFront, normalSide, ao, height, noise }
//   PAINT_RULE_DRIVERS, DEFAULT_PAINT_RULE, PAINT_RULE_EXAMPLES: paint rules (paintRules.js).
//   paintTouchups(image, meshes, touchups, { size, rng, ao, paint }) -> image (mutated)
//     fast path for the editor: applies only the given hand-painted touch-ups onto an already baked
//     image; byte-identical to a full bake with those touch-ups appended to thing.touchups.
//   traceStrokePaths(meshes, thing, { size, rng, max }) -> [{ points: Float32Array, length, kind }]
//     the procedural stroke paths a bake would use (debugging / tests).
//
// How it works
//   1. Rasterise every triangle into UV space (texel centres + a ~0.75 texel conservative fringe
//      with extrapolated barycentrics) -> per texel: triangle id + barycentrics, from which world
//      position, smooth normal, base colour (linear), part id, curvature and AO are interpolated.
//   2. Trace strokes ACROSS THE MESH (paintStroke.js): positions are welded per mesh so the walk
//      ignores UV seams; from an area-weighted random point the stroke walks half its length
//      backwards and half forwards as a discrete geodesic (straight in each face, unfolded across
//      edges), and every ~half brush width the direction is steered towards a guide field:
//        - the part's long axis ('along'), the circumferential direction around it ('around'),
//          world up ('vertical'), around world up ('horizontal'), none ('random'); 'auto' picks
//          along/around per part, with occasional cross-strokes
//        - rotated by a low-frequency meander field (flow)
//        - plus a per-stroke bend and a wavering turn scaled by strokeCurve.
//      So strokes wrap around chair legs, run along table edges and over cushion humps.
//   3. Each stroke becomes a chain of segments in a 3D hash grid. Every texel finds, per stroke, the
//      nearest point on the stroke's spine (3D, in the tangent plane of the stroke) -> (across, s)
//      stroke coordinates -> ribbon(): pressed-in start, taper-out tail, bristle streaks that are a
//      function of the across-coordinate only (continuous along the stroke), paint load that runs
//      out towards the tail (dry-brush skips let the layer beneath show), darker thick edge ridges.
//      Strokes composite in order in a Kubelka-Munk-ish K/S space. Colour is
//      picked up at the stroke's start and dragged along (fading into the local colour towards the
//      tail by `bleed`), so strokes crossing a part boundary smear one colour into the other.
//      Layers: underpainting (broad thin strokes) -> main strokes -> optional round dabs.
//   4. Value structure: cavity darkening / convex lightening from blurred per-vertex mean curvature,
//      ground-ward warm grime, a gentle baked top light, sparse "missed" spots where the undercoat
//      shows, speckles, fine grain.
//   5. AO (thing.settings.ao.intoTexture and meshes carrying `mesh.ao`): the albedo is multiplied by
//      the interpolated per-vertex AO. mesh.ao already contains settings.ao.strength (computeAO bakes
//      it in), so it is applied as-is.
//   6. Touch-ups (thing.touchups, in array order) are composited onto the 8-bit image (same ribbon
//      renderer, colour multiplied by the texel's AO factor = "AO applied last", exact because
//      touch-ups blend linearly in linear light). Then 7. dilation pads the charts.
//      paintTouchups() runs exactly steps 6-7 on an existing image, which is why it matches.
//
//   8. Paint rules (thing.settings.paintRules, see paintRules.js): per-vertex driver fields are computed once
//      per bake; per-STROKE options are resolved at each stroke's seed point (numeric lerp, strokeDirection
//      switches at a dithered 0.5, density / size changes by accept-reject of candidate seeds), per-TEXEL
//      options are lerped per texel, and `tint` pulls the base colour toward the tint before strokes pick it up.
//   9. Relief: every stroke / dab / touch-up composites a thickness profile (ribbon(..., wantH)) into a height
//      field (later strokes partly bury earlier ones); missed spots show a faint micro texture. With
//      normalSoftness > 0 the field is blurred (separable Gaussian inside each UV chart, see softenRelief), then
//      converted to a tangent-space normal map with the height gradient taken in world space (paintNormal.js),
//      then dilated. paintMeta.relief keeps the raw field (touch-ups add to it), paintMeta.reliefSoft the blurred one.
//  10. Brush tips (paintStroke.js ribbon): `brush` picks the footprint (flat / round / fan / bristle / blob);
//      alpha, value and relief all come from the same per-shape masks. brushRoundness shapes the caps,
//      brushAngle turns the tip (narrower by cos, ends cut on the slant). Stored per stroke (SD 16-18), so rules
//      and part overrides can change them; touch-ups use the Thing's brush (paintMeta.brush).
//  11. Smear (wet-on-wet, smear > 0; per stroke, SD 19): a pre-pass in stroke order samples the colour under
//      each smearing stroke at stations along its spine (base layer + all EARLIER strokes, their own smear
//      included, evaluated like a texel) into a running reservoir; per texel the stroke lays down
//      mix(own colour, reservoir one station upstream, smear * 0.9) in K/S space, so the paint underneath is
//      pulled forward along the stroke and fades as the reservoir takes on the new colours (smearCarry).
//      Deterministic; ~+10-15% bake time at smear > 0, nothing at 0. Touch-ups do not smear.
//   AO colour: with ao.intoTexture, mesh.aoColor (linear RGB multiplier per vertex) is multiplied per channel
//      when present; otherwise grey mesh.ao as before.
//
// Options: thing.settings.paint (all optional; invalid values fall back to DEFAULT_PAINT)
//   strokeLength    null    stroke length in metres along the surface. null = auto: ~28% of the bounds
//                           diagonal (a 1 m chair gets ~0.4 m strokes). On separate small meshes a stroke
//                           is capped at 1.5x that mesh's diagonal (it would just circle round it).
//   strokeLengthVariation 0.5  0..1 spread of the per-stroke length multiplier: variationRange(v) =
//                           [1 - v/2, 1 + v/2] up to 0.5 (0.5 = 0.75..1.25), then widening to 0.25..3 at 1.
//                           The stroke count divides by the mean multiplier, so coverage stays the same.
//   strokeWidth     null    brush width in metres. null = auto: ~3% of the bounds diagonal (at least ~7
//                           texels), and never more than half the stroke length.
//   strokeWidthVariation 0.3  the same for the width (0.3 = 0.85..1.15).
//                           (legacy strokeLengthMin/Max, strokeWidthMin/Max without a variation key are
//                           honoured as exact ranges; the editor converts them to the nearest variation)
//   brush           'flat'  brush tip: 'flat' | 'round' | 'fan' | 'bristle' | 'blob' (BRUSH_SHAPES)
//   brushRoundness  0.35    0 = square-cut stroke ends, 0.35 = the classic blunt flat-brush ends, 1 = round caps
//   brushAngle      0       -75..75 degrees the tip is turned from square-on to the stroke direction
//   strokeCurve     0.35    0 = straight-ish geodesics that follow the guide, 1 = swirly, wavering strokes
//   strokeDirection 'auto'  'auto' | 'along' | 'around' | 'vertical' | 'horizontal' | 'random' (relative
//                           to each part's long axis / world up)
//   strokeTaper     0.6     0..1 how much strokes narrow towards the lift-off end
//   dryBrush        0.5     0..1 paint running out along the stroke: bristle gaps open towards the tail
//   strokeDensity   2.6     how many layers of main strokes cover the surface on average
//   strokeContrast  0.6     0..1+ strength of per-stroke texture: bristle streaks, darker rims, loaded starts
//   underpainting   1.0     0..1 amount of broad, thin first-layer strokes
//   hueJitter       0.008   per-stroke hue deviation (fraction of the colour wheel, ~sd)
//   valueJitter     0.05    per-stroke lightness deviation (~sd); low-frequency patches add ~1.8x this
//   satJitter       0.05    per-stroke relative saturation deviation (~sd)
//   saturation      1.0     global saturation multiplier
//   bleed           0.5     0..1 how far strokes drag their starting colour along (smear over part boundaries)
//   pickup          0.12    0..1 chance a stroke picks up part.color2 or a neighbouring part's colour
//   smear           0       0..1 wet-on-wet: strokes drag the paint underneath along their direction (see 11.)
//   flow            0.35    0..1 how much the stroke guide meanders away from the part's axis
//   cavity          0.5     0..1 cavity darkening + convex edge lightening
//   grime           0.3     0..1 darker, warmer dirt towards the ground (lowest y) and in cavities
//   topLight        0.1     0..1 baked soft light from above / shade underneath
//   undercoat       null    hex colour seen in missed spots and stroke gaps; null = base colour darker,
//                           duller and warmer (yellow -> ochre, blue -> deep blue)
//   missed          0.25    0..1 amount of missed spots where the undercoat shows through
//   speckle         0.15    0..1 density of tiny flecks
//   dabs            0.15    0..1 density of small round dabs of varied colour on top
//   normalStrength  0.6     0..2 strength of the brush-stroke normal map; 0 = no normal map
//   normalSoftness  0       0..1 blur of the relief before the normals (sigma = softness * 0.3 main half width)
// (legacy: `strokeSize` is accepted as an alias of strokeLength; a removed `impasto` key is ignored.)
// Paint rules / part overrides can set every key per stroke or per texel (paintRules.js STROKE_KEYS / TEXEL_KEYS).
// PAINT_CONTROLS gives suggested slider ranges / choices for the editor.

import { RNG, noise3, fbm3 } from '../core/rng.js';
import { hexToRgb, srgbToLinear, linearToSrgb, rgbToHsl, hslToRgb } from '../core/color.js';
import { composeMatrix } from '../core/transform.js';
import { PointGrid, BoxGrid, hashCell } from './spatial.js';
import { buildSurfaceGraph, traceSurfacePath, baryOf, ribbon, RIB, SEGF, h1, n1, smoothstep, BRUSH_SHAPES, ROUND0, MAX_BRUSH_ANGLE } from './paintStroke.js';
import { PAINT_RULE_DRIVERS, DEFAULT_PAINT_RULE, PAINT_RULE_EXAMPLES, normalizeRules, normalizePartOverrides, partField, ruleWeight, ruleClasses, computeDriverFields,
  variationRange, variationFromRange, LEGACY_RANGE_KEYS } from './paintRules.js';
import { prepareNormalData, normalsRect, dilateData } from './paintNormal.js';

export { PAINT_RULE_DRIVERS, DEFAULT_PAINT_RULE, PAINT_RULE_EXAMPLES, BRUSH_SHAPES, variationRange, variationFromRange };

export const STROKE_DIRECTIONS = Object.freeze(['auto', 'along', 'around', 'vertical', 'horizontal', 'random']);

export const DEFAULT_PAINT = Object.freeze({
  strokeLength: null,
  strokeLengthVariation: 0.5,
  strokeWidth: null,
  strokeWidthVariation: 0.3,
  brush: 'flat',
  brushRoundness: ROUND0,
  brushAngle: 0,
  strokeCurve: 0.35,
  strokeDirection: 'auto',
  strokeTaper: 0.6,
  dryBrush: 0.5,
  strokeDensity: 2.6,
  strokeContrast: 0.6,
  underpainting: 1.0,
  hueJitter: 0.008,
  valueJitter: 0.05,
  satJitter: 0.05,
  saturation: 1.0,
  bleed: 0.5,
  pickup: 0.12,
  smear: 0,
  flow: 0.35,
  cavity: 0.5,
  grime: 0.3,
  topLight: 0.1,
  undercoat: null,
  missed: 0.25,
  speckle: 0.15,
  dabs: 0.15,
  normalStrength: 0.6,
  normalSoftness: 0,
});

/** suggested editor controls (DEFAULT_PAINT stays a flat object of plain values) */
export const PAINT_CONTROLS = Object.freeze({
  strokeLength: { min: 0.01, max: 2, step: 0.01, unit: 'm', auto: true },
  strokeLengthVariation: { min: 0, max: 1, step: 0.01 },
  strokeWidth: { min: 0.002, max: 0.2, step: 0.001, unit: 'm', auto: true },
  strokeWidthVariation: { min: 0, max: 1, step: 0.01 },
  brush: { options: BRUSH_SHAPES },
  brushRoundness: { min: 0, max: 1, step: 0.01 },
  brushAngle: { min: -MAX_BRUSH_ANGLE, max: MAX_BRUSH_ANGLE, step: 1 },
  strokeCurve: { min: 0, max: 1, step: 0.01 },
  strokeDirection: { options: STROKE_DIRECTIONS },
  strokeTaper: { min: 0, max: 1, step: 0.01 },
  dryBrush: { min: 0, max: 1, step: 0.01 },
  strokeDensity: { min: 0.3, max: 8, step: 0.1 },
  underpainting: { min: 0, max: 1, step: 0.01 },
  dabs: { min: 0, max: 1, step: 0.01 },
  smear: { min: 0, max: 1, step: 0.01 },
  normalStrength: { min: 0, max: 2, step: 0.01 },
  normalSoftness: { min: 0, max: 1, step: 0.01 },
});

const MAX_STROKES = 120000;
const MAX_SEGMENTS = 450000;
const W_MARGIN = 1.3;   // segment reach across, in half widths
const H_TOL = 0.7;      // reach off the stroke's tangent plane, in half widths

// touch-up brush defaults (used when neither options.paint nor image.paintMeta say otherwise)
const TOUCH_BRUSH = Object.freeze({ taper: 0.3, dry: 0.2, contrast: 0.6, shape: 0, round: ROUND0, angle: 0 });
/** the touch-up brush for resolved options: the Thing's tip shape, softened taper / dryness */
const touchBrush = (o) => ({ taper: TOUCH_BRUSH.taper * (0.5 + o.strokeTaper), dry: TOUCH_BRUSH.dry * (0.5 + o.dryBrush), contrast: o.strokeContrast,
  shape: Math.max(0, BRUSH_SHAPES.indexOf(o.brush)), round: o.brushRoundness, angle: o.brushAngle * Math.PI / 180 });

// ---------------------------------------------------------------- pigment mixing (K/S space)

const ksOf = (r) => { r = Math.min(0.999, Math.max(0.002, r)); return ((1 - r) * (1 - r)) / (2 * r); };
const rOfKs = (ks) => 1 + ks - Math.sqrt(ks * ks + 2 * ks);

/** Pigment-like mix of two linear RGB colours (t = amount of b). */
export function mixPigment(a, b, t) {
  const out = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const ks = ksOf(a[k]) * (1 - t) + ksOf(b[k]) * t;
    // blend a little of plain linear mixing back in: pure K-M on RGB gets too muddy/dark
    out[k] = rOfKs(ks) * 0.75 + (a[k] * (1 - t) + b[k] * t) * 0.25;
  }
  return out;
}

const toLin = (c) => [srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2])];
const toSrgb = (c) => [linearToSrgb(Math.max(0, c[0])), linearToSrgb(Math.max(0, c[1])), linearToSrgb(Math.max(0, c[2]))];

function jitterColor(lin, dh, ds, dl, satMul) {
  const s = toSrgb(lin);
  let [h, sat, l] = rgbToHsl(s);
  h += dh;
  sat = Math.min(1, Math.max(0, sat * (1 + ds) * satMul));
  l = Math.min(0.97, Math.max(0.02, l + dl * (0.35 + l)));
  return toLin(hslToRgb(h, sat, l));
}

// fast 3D value noise (same character as core noise3, no closures) + fbm, for the per-texel loop
function hh3(ix, iy, iz, seed) {
  let h = seed ^ Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(iz, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function vnoise3(x, y, z, seed) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let fx = x - ix, fy = y - iy, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
  const c000 = hh3(ix, iy, iz, seed), c100 = hh3(ix + 1, iy, iz, seed), c010 = hh3(ix, iy + 1, iz, seed), c110 = hh3(ix + 1, iy + 1, iz, seed);
  const c001 = hh3(ix, iy, iz + 1, seed), c101 = hh3(ix + 1, iy, iz + 1, seed), c011 = hh3(ix, iy + 1, iz + 1, seed), c111 = hh3(ix + 1, iy + 1, iz + 1, seed);
  const x00 = c000 + (c100 - c000) * fx, x10 = c010 + (c110 - c010) * fx, x01 = c001 + (c101 - c001) * fx, x11 = c011 + (c111 - c011) * fx;
  const y0 = x00 + (x10 - x00) * fy, y1 = x01 + (x11 - x01) * fy;
  return y0 + (y1 - y0) * fz;
}
function vfbm3(x, y, z, seed, octaves) {
  let sum = 0, amp = 0.5, norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * vnoise3(x, y, z, seed + o * 1013);
    norm += amp;
    x *= 2.03; y *= 2.03; z *= 2.03; amp *= 0.5;
  }
  return sum / norm;
}

function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) || 1;
}

// ---------------------------------------------------------------- options

const finite = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));

function resolveOptions(thing) {
  const settings = (thing && thing.settings && thing.settings.paint) || {};
  const o = { ...DEFAULT_PAINT };
  for (const k of Object.keys(DEFAULT_PAINT)) {
    const v = settings[k];
    if (k === 'undercoat') { o.undercoat = typeof v === 'string' && /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v) ? v : null; continue; }
    if (k === 'strokeDirection') { o.strokeDirection = STROKE_DIRECTIONS.includes(v) ? v : 'auto'; continue; }
    if (k === 'brush') { o.brush = BRUSH_SHAPES.includes(v) ? v : 'flat'; continue; }
    if (k === 'brushAngle') { if (finite(v)) o.brushAngle = Math.min(MAX_BRUSH_ANGLE, Math.max(-MAX_BRUSH_ANGLE, Number(v))); continue; }
    if (k === 'strokeLength' || k === 'strokeWidth') { o[k] = Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null; continue; }
    if (finite(v)) o[k] = Math.max(0, Number(v));
  }
  if (o.strokeLength === null && Number(settings.strokeSize) > 0 && Number.isFinite(Number(settings.strokeSize))) o.strokeLength = Number(settings.strokeSize);
  for (const k of ['strokeCurve', 'strokeTaper', 'dryBrush', 'underpainting', 'bleed', 'smear', 'strokeLengthVariation', 'strokeWidthVariation',
    'brushRoundness', 'normalSoftness']) o[k] = Math.min(1, o[k]);
  o.normalStrength = Math.min(2, o.normalStrength);
  // each stroke's length / width is the base value times a random factor in [min, max] = variationRange(variation).
  // Legacy documents with strokeLengthMin/Max, strokeWidthMin/Max (and no variation) keep their exact ranges.
  const legacy = (vk, lo, hi) => {
    const L = LEGACY_RANGE_KEYS[vk];
    if (finite(settings[vk]) || !(finite(settings[L.min]) || finite(settings[L.max]))) return variationRange(o[vk]);
    const r = [Math.min(1, Math.max(lo, finite(settings[L.min]) ? Number(settings[L.min]) : L.dmin)), Math.min(hi, Math.max(1, finite(settings[L.max]) ? Number(settings[L.max]) : L.dmax))];
    o[vk] = variationFromRange(r[0], r[1]);   // the base value paint rules blend from
    return r;
  };
  o.lenRange = legacy('strokeLengthVariation', 0.05, 4);
  o.widRange = legacy('strokeWidthVariation', 0.1, 3);
  return o;
}

// ---------------------------------------------------------------- paint rules

const deriveUnder = (lin) => { const [h, s, l] = rgbToHsl(toSrgb(lin)); return toLin(hslToRgb(h - 0.025, s * 0.8, l * 0.68)); };

/**
 * Rule state for one bake (null without effective rules): validated rules, per-vertex driver fields,
 * scratch weights, tint colours and (with tint rules) per-vertex tinted base colours `colT`.
 */
function buildRuleState(G, thing, o, seeds, curv, bnd) {
  // the Thing's rules first, then each part's own override (so a part's override wins on that part)
  const present = new Set(G.part);
  const rules = [...normalizeRules(thing, STROKE_DIRECTIONS), ...normalizePartOverrides(thing, STROKE_DIRECTIONS).filter((r) => present.has(r.partIndex))];
  if (!rules.length) return null;
  const need = new Set(rules.filter((r) => r.driver !== 'part').map((r) => r.driver));
  const F = computeDriverFields(G, curv, { diag: bnd.diag, bmin: bnd.bmin, bmax: bnd.bmax, seed: ((seeds[0] ^ 0x2545f491) >>> 0) || 1, need });
  const RS = { rules, drv: rules.map((r) => (r.driver === 'part' ? partField(G.part, r.partIndex) : F[r.driver])), cls: ruleClasses(rules), w: new Float64Array(rules.length), colT: null };
  for (const r of rules) {
    r.tintLin = r.tint ? toLin(hexToRgb(r.tint)) : null;
    r.tintUK = r.tint ? deriveUnder(r.tintLin).map(ksOf) : null;
    r.underKS = r.undercoat ? toLin(hexToRgb(r.undercoat)).map(ksOf) : null;
  }
  if (RS.cls.tint) {
    RS.colT = new Float32Array(G.V * 3);
    for (let i = 0; i < G.V; i++) {
      for (let r = 0; r < rules.length; r++) RS.w[r] = ruleWeight(rules[r].min, rules[r].max, RS.drv[r][i]);
      const c = tintColor(RS, [G.col[i * 3], G.col[i * 3 + 1], G.col[i * 3 + 2]]);
      RS.colT[i * 3] = c[0]; RS.colT[i * 3 + 1] = c[1]; RS.colT[i * 3 + 2] = c[2];
    }
  }
  return RS;
}

/** rule weights at a point given by vertex indices + barycentrics (w for a, u for b, v for c) -> RS.w; any > 0 */
function ruleWeightsBary(RS, a, b, c, w, u, v) {
  let any = false;
  for (let r = 0; r < RS.rules.length; r++) {
    const d = RS.drv[r];
    const x = d[a] * w + d[b] * u + d[c] * v;
    const wt = ruleWeight(RS.rules[r].min, RS.rules[r].max, x);
    RS.w[r] = wt;
    if (wt > 0) any = true;
  }
  return any;
}

/** linear colour pulled toward each tint rule's colour by weight * tintAmount (pigment mixing), in order */
function tintColor(RS, col) {
  for (let r = 0; r < RS.rules.length; r++) {
    const R = RS.rules[r];
    if (!R.tintLin || !(RS.w[r] > 0)) continue;
    col = mixPigment(col, R.tintLin, RS.w[r] * R.tintAmount);
  }
  return col;
}

function aoStrengthOf(thing) {
  const ao = thing && thing.settings && thing.settings.ao;
  return ao && ao.intoTexture ? 1 : 0;
}

// ---------------------------------------------------------------- geometry gathering

function gather(meshes, thing, allowNoUV = false) {
  const parts = (thing && Array.isArray(thing.parts)) ? thing.parts : [];
  let V = 0, T = 0;
  const use = [];
  for (const m of meshes || []) {
    if (!m || !m.positions || !m.indices) continue;
    const nv = (m.positions.length / 3) | 0;
    if (!allowNoUV && (!m.uvs || m.uvs.length < nv * 2)) continue;
    use.push(m); V += nv; T += (m.indices.length / 3) | 0;
  }
  const pos = new Float32Array(V * 3), nrm = new Float32Array(V * 3), col = new Float32Array(V * 3);
  const uv = new Float32Array(V * 2), part = new Int32Array(V), idx = new Uint32Array(T * 3);
  const ao = new Float32Array(V).fill(1);
  const triMesh = new Uint16Array(T), meshDiag = [], meshNames = [], vOff = [];
  let vo = 0, to = 0, hasAO = false;
  for (const m of use) {
    const nv = (m.positions.length / 3) | 0, nt = (m.indices.length / 3) | 0;
    triMesh.fill(meshDiag.length, to, to + nt);
    vOff.push(vo);
    meshNames.push(m.name == null ? null : String(m.name));
    {
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < nv * 3; i++) { const v = m.positions[i], k = i % 3; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
      meshDiag.push(Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) || 1);
    }
    pos.set(m.positions.subarray(0, nv * 3), vo * 3);
    if (m.uvs && m.uvs.length >= nv * 2) uv.set(m.uvs.subarray(0, nv * 2), vo * 2);
    if (m.ao && m.ao.length >= nv) {
      hasAO = true;
      for (let i = 0; i < nv; i++) { const a = Number(m.ao[i]); ao[vo + i] = Number.isFinite(a) ? Math.min(1, Math.max(0, a)) : 1; }
    }
    const hasN = m.normals && m.normals.length >= nv * 3;
    if (hasN) nrm.set(m.normals.subarray(0, nv * 3), vo * 3);
    for (let i = 0; i < nv; i++) {
      const pid = m.partIds && m.partIds.length >= nv ? m.partIds[i] : 0;
      part[vo + i] = pid;
      let c;
      if (m.colors && m.colors.length >= nv * 3) c = [m.colors[i * 3], m.colors[i * 3 + 1], m.colors[i * 3 + 2]];
      else c = hexToRgb((parts[pid] && parts[pid].color) || '#a8855e');
      col[(vo + i) * 3] = srgbToLinear(Math.min(1, Math.max(0, c[0])));
      col[(vo + i) * 3 + 1] = srgbToLinear(Math.min(1, Math.max(0, c[1])));
      col[(vo + i) * 3 + 2] = srgbToLinear(Math.min(1, Math.max(0, c[2])));
    }
    for (let t = 0; t < nt * 3; t++) idx[to * 3 + t] = Math.min(nv - 1, m.indices[t]) + vo;
    if (!hasN) {
      for (let t = 0; t < nt; t++) {
        const a = idx[(to + t) * 3], b = idx[(to + t) * 3 + 1], c = idx[(to + t) * 3 + 2];
        const [nx, ny, nz] = triNormal(pos, a, b, c, false);
        for (const v of [a, b, c]) { nrm[v * 3] += nx; nrm[v * 3 + 1] += ny; nrm[v * 3 + 2] += nz; }
      }
    }
    vo += nv; to += nt;
  }
  for (let i = 0; i < V; i++) {
    const l = Math.hypot(nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]);
    if (l > 1e-12) { nrm[i * 3] /= l; nrm[i * 3 + 1] /= l; nrm[i * 3 + 2] /= l; } else { nrm[i * 3 + 1] = 1; }
  }
  const G = { V, T, pos, nrm, col, uv, part, idx, parts, triMesh, meshDiag, meshNames, ao, hasAO, used: use, vOff };
  refreshAOColor(G);
  // mesh.tangents (glTF: xyz + handedness), where given
  G.tan = null; G.tanOk = null;
  use.forEach((m, k) => {
    const nv = (m.positions.length / 3) | 0, o = vOff[k];
    if (!m.tangents || m.tangents.length < nv * 4) return;
    if (!G.tan) { G.tan = new Float32Array(V * 4); G.tanOk = new Uint8Array(V); }
    for (let i = 0; i < nv; i++) {
      const tx = Number(m.tangents[i * 4]), ty = Number(m.tangents[i * 4 + 1]), tz = Number(m.tangents[i * 4 + 2]), tw = Number(m.tangents[i * 4 + 3]);
      if (!Number.isFinite(tx + ty + tz + tw) || !(Math.hypot(tx, ty, tz) > 1e-9)) continue;
      G.tan[(o + i) * 4] = tx; G.tan[(o + i) * 4 + 1] = ty; G.tan[(o + i) * 4 + 2] = tz; G.tan[(o + i) * 4 + 3] = tw < 0 ? -1 : 1;
      G.tanOk[o + i] = 1;
    }
  });
  return G;
}

/** mesh.aoColor (Float32Array(3V), linear RGB multiplier) -> G.aoc (null when no mesh has it). Meshes
 *  without aoColor but with ao contribute grey ao; without either, 1. */
function refreshAOColor(G) {
  let any = false;
  for (const m of G.used) { const nv = (m.positions.length / 3) | 0; if (m.aoColor && m.aoColor.length >= nv * 3) { any = true; break; } }
  if (!any) { G.aoc = null; return; }
  const aoc = new Float32Array(G.V * 3);
  G.used.forEach((m, k) => {
    const nv = (m.positions.length / 3) | 0, vo = G.vOff[k];
    const has = m.aoColor && m.aoColor.length >= nv * 3;
    for (let i = 0; i < nv; i++) for (let c = 0; c < 3; c++) {
      let a = has ? Number(m.aoColor[i * 3 + c]) : G.ao[vo + i];
      if (!Number.isFinite(a)) a = 1;
      aoc[(vo + i) * 3 + c] = Math.min(2, Math.max(0, a));
    }
  });
  G.aoc = aoc;
  G.hasAO = true;
}

function triNormal(P, a, b, c, unit = true) {
  const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
  const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  if (unit) { const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l; }
  return [nx, ny, nz];
}

/** blurred per-vertex mean curvature (1/m, + convex) on the position-welded mesh */
function vertexCurvature(G, diag) {
  const { V, T, pos, nrm, idx } = G;
  const q = Math.max(diag, 1e-6) * 1e-6;
  const weld = new Int32Array(V);
  const map = new Map();
  let W = 0;
  for (let i = 0; i < V; i++) {
    const key = Math.round(pos[i * 3] / q) + ',' + Math.round(pos[i * 3 + 1] / q) + ',' + Math.round(pos[i * 3 + 2] / q);
    let w = map.get(key);
    if (w === undefined) { w = W++; map.set(key, w); }
    weld[i] = w;
  }
  const wp = new Float64Array(W * 3), wn = new Float64Array(W * 3);
  for (let i = 0; i < V; i++) {
    const w = weld[i];
    wp[w * 3] = pos[i * 3]; wp[w * 3 + 1] = pos[i * 3 + 1]; wp[w * 3 + 2] = pos[i * 3 + 2];
    wn[w * 3] += nrm[i * 3]; wn[w * 3 + 1] += nrm[i * 3 + 1]; wn[w * 3 + 2] += nrm[i * 3 + 2];
  }
  for (let w = 0; w < W; w++) { const l = Math.hypot(wn[w * 3], wn[w * 3 + 1], wn[w * 3 + 2]) || 1; wn[w * 3] /= l; wn[w * 3 + 1] /= l; wn[w * 3 + 2] /= l; }
  const k = new Float64Array(W), cnt = new Float64Array(W);
  const edgeTerm = (a, b) => {
    const dx = wp[b * 3] - wp[a * 3], dy = wp[b * 3 + 1] - wp[a * 3 + 1], dz = wp[b * 3 + 2] - wp[a * 3 + 2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < 1e-14) return;
    k[a] += (-2 * (wn[a * 3] * dx + wn[a * 3 + 1] * dy + wn[a * 3 + 2] * dz)) / d2; cnt[a]++;
    k[b] += (2 * (wn[b * 3] * dx + wn[b * 3 + 1] * dy + wn[b * 3 + 2] * dz)) / d2; cnt[b]++;
  };
  for (let t = 0; t < T; t++) {
    const a = weld[idx[t * 3]], b = weld[idx[t * 3 + 1]], c = weld[idx[t * 3 + 2]];
    edgeTerm(a, b); edgeTerm(b, c); edgeTerm(c, a);
  }
  let cur = new Float64Array(W);
  for (let w = 0; w < W; w++) cur[w] = cnt[w] ? k[w] / cnt[w] : 0;
  for (let it = 0; it < 4; it++) {
    const acc = Float64Array.from(cur, (v) => v * 2), n = new Float64Array(W).fill(2);
    for (let t = 0; t < T; t++) {
      const a = weld[idx[t * 3]], b = weld[idx[t * 3 + 1]], c = weld[idx[t * 3 + 2]];
      acc[a] += cur[b] + cur[c]; n[a] += 2;
      acc[b] += cur[a] + cur[c]; n[b] += 2;
      acc[c] += cur[a] + cur[b]; n[c] += 2;
    }
    for (let w = 0; w < W; w++) cur[w] = acc[w] / n[w];
  }
  const out = new Float32Array(V);
  for (let i = 0; i < V; i++) out[i] = cur[weld[i]];
  return out;
}

// ---------------------------------------------------------------- rasterisation into UV space

function rasterise(G, S) {
  const N = S * S;
  const tri = new Int32Array(N).fill(-1);
  const b1 = new Float32Array(N), b2 = new Float32Array(N);
  const score = new Float32Array(N).fill(-1e9);
  const { uv, idx, T } = G;
  for (let t = 0; t < T; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const ax = uv[a * 2] * S, ay = uv[a * 2 + 1] * S, bx = uv[b * 2] * S, by = uv[b * 2 + 1] * S, cx = uv[c * 2] * S, cy = uv[c * 2 + 1] * S;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (!(Math.abs(area) > 1e-12)) continue;
    const sg = area > 0 ? 1 : -1;
    const lA = Math.hypot(cx - bx, cy - by) || 1e-9, lB = Math.hypot(ax - cx, ay - cy) || 1e-9, lC = Math.hypot(bx - ax, by - ay) || 1e-9;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 1)), x1 = Math.min(S - 1, Math.ceil(Math.max(ax, bx, cx) + 1));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 1)), y1 = Math.min(S - 1, Math.ceil(Math.max(ay, by, cy) + 1));
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5;
        const e0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) * sg;
        const e1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) * sg;
        const e2 = ((ax - px) * (by - py) - (ay - py) * (bx - px)) * sg;
        const s = Math.min(e0 / lA, e1 / lB, e2 / lC);
        if (s < -0.75) continue;
        const o = y * S + x;
        if (s <= score[o]) continue;
        score[o] = s;
        tri[o] = t;
        const inv = 1 / (area * sg);
        b1[o] = e1 * inv; b2[o] = e2 * inv;
      }
    }
  }
  return { tri, b1, b2 };
}

// ---------------------------------------------------------------- per-part stroke guide

/** long axis of a part (unit, world) and its elongation (long / short outline extent) */
function partAxis(part, partId, seed) {
  try {
    if (part && part.outline && Array.isArray(part.outline.points) && part.outline.points.length >= 2) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of part.outline.points) {
        if (!p) continue;
        x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
      }
      const sc = (part.transform && part.transform.scale) || [1, 1, 1];
      const ex = (x1 - x0) * Math.abs(sc[0] || 1), ey = (y1 - y0) * Math.abs(sc[1] || 1);
      const m = composeMatrix(part.transform || {});
      const ax = ex >= ey ? [m[0], m[1], m[2]] : [m[4], m[5], m[6]];
      const l = Math.hypot(...ax);
      if (l > 1e-9 && Number.isFinite(l)) return { axis: ax.map((v) => v / l), elong: Math.max(ex, ey) / Math.max(1e-6, Math.min(ex, ey)) };
    }
  } catch { /* fall through */ }
  // no part info: a per-part horizontal direction, sometimes vertical
  const r = h1(partId * 7919 + 13, seed);
  if (r < 0.25) return { axis: [0, 1, 0], elong: 1 };
  const a = h1(partId * 31 + 7, seed) * Math.PI;
  return { axis: [Math.cos(a), 0, Math.sin(a)], elong: 1 };
}

// ---------------------------------------------------------------- shared setup

function bounds(G) {
  const bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < G.V; i++) for (let k = 0; k < 3; k++) { const v = G.pos[i * 3 + k]; if (v < bmin[k]) bmin[k] = v; if (v > bmax[k]) bmax[k] = v; }
  return { bmin, bmax, diag: Math.hypot(bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2]) || 1 };
}

/**
 * Generate every procedural stroke: traced paths + per-stroke paint parameters.
 * -> { SD (per-stroke floats, STR each), NS, segs (Float32Array SEGF each), NG, L, W, dens, ... }
 */
const STR = 20;
// stroke layout: 0 halfW, 1 len, 2 alpha, 3-5 linear start colour (jittered), 6-8 jitter ratio (linear), 9 seed,
//                10 dry, 11 contrast, 12 kind (0 under, 1 main, 2 dab), 13 drag, 14 taper, 15 hTol,
//                16 brush shape (index into BRUSH_SHAPES), 17 brushRoundness, 18 brushAngle (radians), 19 smear

/** mean of the per-stroke size multipliers (length range x width range) */
const sizeFactor = (lr, wr) => ((lr[0] + lr[1]) / 2) * ((wr[0] + wr[1]) / 2);

function makeStrokes(G, o, seeds, S, curv, pathsOnly = false, maxPaths = Infinity, RS = null) {
  const { diag } = bounds(G);
  if (!curv) curv = vertexCurvature(G, diag);
  const N = S * S;
  const triArea = new Float64Array(G.T);
  let worldArea = 0, uvArea = 0;
  for (let t = 0; t < G.T; t++) {
    const a = G.idx[t * 3], b = G.idx[t * 3 + 1], c = G.idx[t * 3 + 2];
    const n = triNormal(G.pos, a, b, c, false);
    const ar = 0.5 * Math.hypot(n[0], n[1], n[2]);
    triArea[t] = Number.isFinite(ar) ? ar : 0;
    worldArea += triArea[t];
    uvArea += 0.5 * Math.abs((G.uv[b * 2] - G.uv[a * 2]) * (G.uv[c * 2 + 1] - G.uv[a * 2 + 1]) - (G.uv[b * 2 + 1] - G.uv[a * 2 + 1]) * (G.uv[c * 2] - G.uv[a * 2]));
  }
  worldArea = Math.max(worldArea, 1e-9);
  const dens = Math.sqrt((Math.max(uvArea, 1e-9) * N) / worldArea); // texels per metre

  // ---- sizes
  let L = o.strokeLength > 0 ? o.strokeLength : diag * 0.28;
  let W;
  if (o.strokeWidth > 0) W = o.strokeWidth;
  else {
    W = Math.max(diag * 0.03, 7 / dens);
    W = Math.min(W, L * 0.5);
  }
  W = Math.max(W, 1.5 / dens, 1e-5);
  L = Math.max(L, 1e-4);
  // mean stroke area relative to L x W (1 up to variation 0.5): keeps coverage constant when
  // the length / width variation widens the ranges
  const sizeF = sizeFactor(o.lenRange, o.widRange);
  let nMain = Math.round((o.strokeDensity * worldArea) / (L * W * sizeF));
  nMain = Math.max(8, Math.min(nMain, MAX_STROKES));
  // too many tiny strokes for the budget: make them bigger instead of leaving gaps
  if ((o.strokeDensity * worldArea) / (L * W) > MAX_STROKES) {
    const f = Math.sqrt((o.strokeDensity * worldArea) / (L * W) / MAX_STROKES);
    W *= f; if (!(o.strokeLength > 0)) L *= f;
  }
  const hw = W / 2;
  // spine sample spacing: ~1.2 brush widths keeps the per-texel candidate count near its minimum
  // (segment boxes are step + 3 half widths wide); bends are rounded at the joints anyway
  let step = Math.min(Math.max(hw * 2.4, L / 60), Math.max(L / 3, hw * 0.25));
  const nUnder = Math.round(nMain * 0.35 * o.underpainting);
  const nDabs = Math.round(nMain * 0.3 * o.dabs);
  const estSegs = (nMain + nUnder * 0.8) * (L / step + 2) + nDabs;
  if (estSegs > MAX_SEGMENTS) step *= estSegs / MAX_SEGMENTS;

  // ---- surface graph + helpers
  const SG = buildSurfaceGraph(G);
  const vgrid = new PointGrid(G.pos, G.V, Math.max(Math.min(L, diag * 0.3) * 0.5, W, diag * 1e-4));
  const partCache = new Map();
  const getPart = (pid) => {
    let p = partCache.get(pid);
    if (!p) {
      const pp = G.parts[pid];
      const ax = partAxis(pp, pid < 0 ? 999 : pid, seeds[0]);
      const r = h1((pid < 0 ? 999 : pid) * 104729 + 5, seeds[0]);
      // 'auto': elongated parts (legs, rails) are painted along or around; broad parts mostly along their long axis
      const around = ax.elong > 2.2 ? r < 0.45 : r < 0.25;
      p = { axis: ax.axis, autoMode: around ? 2 : 1, c2: pp && pp.color2 ? toLin(hexToRgb(pp.color2)) : null };
      partCache.set(pid, p);
    }
    return p;
  };
  const MODES = { auto: 0, along: 1, around: 2, vertical: 3, horizontal: 4, random: 5 };
  const baseMode = MODES[o.strokeDirection] ?? 0;
  let modeIdx = baseMode;   // per stroke when paint rules change strokeDirection
  const UP = [0, 1, 0];
  // guide direction at a point (unit tangent to n) -> weight 0..1 (0 = no preference)
  const gOut = [0, 0, 0];
  const guide = (pid, n, cross) => {
    let mode = modeIdx;
    let axis = UP;
    if (mode === 0) { const pi = getPart(pid); mode = pi.autoMode; axis = pi.axis; }
    else if (mode === 1 || mode === 2) axis = getPart(pid).axis;
    else if (mode === 3) mode = 1;
    else if (mode === 4) mode = 2;
    else return 0;
    if (cross) mode = mode === 1 ? 2 : 1;
    let gx, gy, gz;
    if (mode === 1) { const d = axis[0] * n[0] + axis[1] * n[1] + axis[2] * n[2]; gx = axis[0] - n[0] * d; gy = axis[1] - n[1] * d; gz = axis[2] - n[2] * d; }
    else { gx = n[1] * axis[2] - n[2] * axis[1]; gy = n[2] * axis[0] - n[0] * axis[2]; gz = n[0] * axis[1] - n[1] * axis[0]; }
    const l = Math.hypot(gx, gy, gz);
    if (!(l > 1e-6)) return 0;
    gOut[0] = gx / l; gOut[1] = gy / l; gOut[2] = gz / l;
    return smoothstep(0.08, 0.45, l);
  };
  const flowFreq = 1 / Math.max(diag * 0.3, 1e-4);
  const curve = o.strokeCurve;

  // area-weighted triangle sampling
  const cdf = new Float64Array(G.T);
  let acc = 0;
  for (let t = 0; t < G.T; t++) { acc += triArea[t]; cdf[t] = acc; }
  const sampleTri = (r) => {
    const x = r * acc;
    let lo = 0, hi = G.T - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < x) lo = m + 1; else hi = m; }
    return lo;
  };
  const bc = [0, 0];
  const surfAt = (t, p) => {
    baryOf(G, t, p[0], p[1], p[2], bc);
    const u = bc[0], v = bc[1], w = 1 - u - v;
    const a = G.idx[t * 3], b = G.idx[t * 3 + 1], c = G.idx[t * 3 + 2];
    let n = [0, 1, 2].map((k) => G.nrm[a * 3 + k] * w + G.nrm[b * 3 + k] * u + G.nrm[c * 3 + k] * v);
    const nl = Math.hypot(...n) || 1; n = n.map((x) => x / nl);
    const col = [0, 1, 2].map((k) => G.col[a * 3 + k] * w + G.col[b * 3 + k] * u + G.col[c * 3 + k] * v);
    const pid = w >= u && w >= v ? G.part[a] : u >= v ? G.part[b] : G.part[c];
    return { n, col, pid };
  };

  // per-stroke options (constant without paint rules)
  const baseShape = Math.max(0, BRUSH_SHAPES.indexOf(o.brush));
  const baseSO = { L, W, hw, mode: baseMode, curve, flow: o.flow, taper: o.strokeTaper, dry: o.dryBrush, contrast: o.strokeContrast,
    hueJ: o.hueJitter, valJ: o.valueJitter, satJ: o.satJitter, bleed: o.bleed, pickup: o.pickup,
    dens: o.strokeDensity, under: o.underpainting, dabs: o.dabs,
    lenVar: o.strokeLengthVariation, widVar: o.strokeWidthVariation, lenR: o.lenRange, widR: o.widRange, sizeF,
    shape: baseShape, round: o.brushRoundness, angle: o.brushAngle, smear: o.smear };
  const ruleSO = { ...baseSO };
  const autoW = !(o.strokeWidth > 0);
  const minW = Math.max(1.5 / dens, 1e-5);
  // paint rules: resolve the per-stroke options at the seed point
  const strokeOpts = (i) => {
    const R = RS.rules, w = RS.w;
    const so = ruleSO;
    Object.assign(so, baseSO);
    let dir = null, brush = null;
    for (let r = 0; r < R.length; r++) {
      const wr = w[r];
      if (!(wr > 0)) continue;
      const nm = R[r].num;
      if (nm.strokeLength !== undefined) so.L += (nm.strokeLength - so.L) * wr;
      if (nm.strokeWidth !== undefined) so.W += (nm.strokeWidth - so.W) * wr;
      if (nm.strokeCurve !== undefined) so.curve += (nm.strokeCurve - so.curve) * wr;
      if (nm.flow !== undefined) so.flow += (nm.flow - so.flow) * wr;
      if (nm.strokeTaper !== undefined) so.taper += (nm.strokeTaper - so.taper) * wr;
      if (nm.dryBrush !== undefined) so.dry += (nm.dryBrush - so.dry) * wr;
      if (nm.strokeContrast !== undefined) so.contrast += (nm.strokeContrast - so.contrast) * wr;
      if (nm.hueJitter !== undefined) so.hueJ += (nm.hueJitter - so.hueJ) * wr;
      if (nm.valueJitter !== undefined) so.valJ += (nm.valueJitter - so.valJ) * wr;
      if (nm.satJitter !== undefined) so.satJ += (nm.satJitter - so.satJ) * wr;
      if (nm.bleed !== undefined) so.bleed += (nm.bleed - so.bleed) * wr;
      if (nm.pickup !== undefined) so.pickup += (nm.pickup - so.pickup) * wr;
      if (nm.strokeDensity !== undefined) so.dens += (nm.strokeDensity - so.dens) * wr;
      if (nm.underpainting !== undefined) so.under += (nm.underpainting - so.under) * wr;
      if (nm.dabs !== undefined) so.dabs += (nm.dabs - so.dabs) * wr;
      if (nm.strokeLengthVariation !== undefined) so.lenVar += (nm.strokeLengthVariation - so.lenVar) * wr;
      if (nm.strokeWidthVariation !== undefined) so.widVar += (nm.strokeWidthVariation - so.widVar) * wr;
      if (nm.brushRoundness !== undefined) so.round += (nm.brushRoundness - so.round) * wr;
      if (nm.brushAngle !== undefined) so.angle += (nm.brushAngle - so.angle) * wr;
      if (nm.smear !== undefined) so.smear += (nm.smear - so.smear) * wr;
      if (R[r].dir) {
        // enum: switch when the weight passes a per-stroke dithered threshold around 0.5 (organic border)
        const thr = 0.5 + (h1(i * 2654435 + r, seeds[11] ^ 0x3c6ef372) - 0.5) * 0.7;
        if (wr > thr) dir = R[r].dir;
      }
      if (R[r].brush) {
        const thr = 0.5 + (h1(i * 2654435 + r, seeds[11] ^ 0x7f4a7c15) - 0.5) * 0.7;
        if (wr > thr) brush = R[r].brush;
      }
    }
    if (dir) so.mode = MODES[dir] ?? baseMode;
    if (brush) so.shape = Math.max(0, BRUSH_SHAPES.indexOf(brush));
    if (so.lenVar !== baseSO.lenVar) so.lenR = variationRange(so.lenVar);
    if (so.widVar !== baseSO.widVar) so.widR = variationRange(so.widVar);
    if (so.lenR !== baseSO.lenR || so.widR !== baseSO.widR) so.sizeF = sizeFactor(so.lenR, so.widR);
    so.L = Math.max(so.L, 1e-4);
    if (autoW) so.W = Math.min(so.W, so.L * 0.5);
    so.W = Math.max(so.W, minW);
    so.hw = so.W / 2;
    return so;
  };

  // density-type rules: candidates at the highest local stroke rate, accepted with probability
  // localRate / maxRate (so every region gets its own number of paint layers)
  let nUnderC = nUnder, nMainC = nMain, nDabsC = nDabs, rateMain = 0, underMax = 0, dabsMax = 0;
  const densRules = !!(RS && RS.cls.density);
  if (densRules) {
    const vals = (k, b) => [b, ...RS.rules.filter((r) => r.num[k] !== undefined).map((r) => r.num[k])];
    const Lmin = Math.max(1e-4, Math.min(...vals('strokeLength', L)));
    let Wmin = Math.min(...vals('strokeWidth', W));
    if (autoW) Wmin = Math.min(Wmin, Lmin * 0.5);
    Wmin = Math.max(Wmin, minW);
    const densMax = Math.max(...vals('strokeDensity', o.strokeDensity));
    underMax = Math.max(...vals('underpainting', o.underpainting));
    dabsMax = Math.max(...vals('dabs', o.dabs));
    // the smallest mean size multiplier anywhere (variation only grows it above 0.5)
    const varRules = RS.rules.some((r) => r.num.strokeLengthVariation !== undefined || r.num.strokeWidthVariation !== undefined);
    const sizeFmin = !varRules ? sizeF : Math.min(sizeF, sizeFactor(variationRange(Math.min(...vals('strokeLengthVariation', o.strokeLengthVariation))),
      variationRange(Math.min(...vals('strokeWidthVariation', o.strokeWidthVariation)))));
    rateMain = densMax / (Lmin * Wmin * sizeFmin);
    nMainC = Math.max(8, Math.round(rateMain * worldArea));
    nUnderC = Math.round(nMainC * 0.35 * underMax);
    nDabsC = Math.round(nMainC * 0.3 * dabsMax);
    const tot = nMainC + nUnderC + nDabsC, cap = MAX_STROKES * 4;
    if (tot > cap) { const f = cap / tot; nMainC = Math.round(nMainC * f); nUnderC = Math.round(nUnderC * f); nDabsC = Math.round(nDabsC * f); }
    rateMain = nMainC / worldArea;   // what the candidates actually sample
  }
  const NC = nUnderC + nMainC + nDabsC;
  const NS = densRules ? Math.min(NC, MAX_STROKES * 2) : NC;
  const SD = new Float32Array(NS * STR);
  const segList = [];      // flat numbers, SEGF per segment
  const paths = [];
  const srng = new RNG(seeds[1]);
  // smear needs the triangle under every spine sample (to sample the base colour at its stations)
  const wantTri = o.smear > 0 || !!(RS && RS.cls.smear);
  const segTriList = wantTri ? [] : null;
  const trace = { pts: [], nrm: [], s: [], tri: wantTri ? [] : null };
  const back = { pts: [], nrm: [], s: [], tri: wantTri ? [] : null };
  let smearAny = false;
  let ns = 0;
  for (let i = 0; i < NC; i++) {
    const kind = i < nUnderC ? 0 : i < nUnderC + nMainC ? 1 : 2;
    const t0 = sampleTri(srng.next());
    let u = srng.next(), v = srng.next();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const ia = G.idx[t0 * 3], ib = G.idx[t0 * 3 + 1], ic = G.idx[t0 * 3 + 2];
    let so = baseSO;
    if (RS && RS.cls.stroke) {
      ruleWeightsBary(RS, ia, ib, ic, 1 - u - v, u, v);
      so = strokeOpts(i);
      if (densRules) {
        const lr = so.dens / (so.L * so.W * so.sizeF);
        const pAcc = kind === 1 ? lr / rateMain : kind === 0 ? (lr * so.under) / (rateMain * underMax) : (lr * so.dabs) / (rateMain * dabsMax);
        if (!(h1(i, seeds[11] ^ 0x51ed270b) < pAcc)) continue;
        if (ns >= NS) break;
      }
    }
    modeIdx = so.mode;
    const curve = so.curve;
    const Lc = Math.min(so.L, diag * 0.4);
    const guideDist = Math.max(so.W * 1.5, Lc * 0.3) * (1 + 2.5 * curve);
    const p0 = [0, 1, 2].map((k) => G.pos[ia * 3 + k] * (1 - u - v) + G.pos[ib * 3 + k] * u + G.pos[ic * 3 + k] * v);
    const s0 = surfAt(t0, p0);
    const pinfo = getPart(s0.pid);
    const cross = kind === 1 && modeIdx === 0 && srng.chance(0.1);
    const sSeed = srng.int(1, 1 << 30);
    // size
    let len = so.L * srng.range(so.lenR[0], so.lenR[1]), hwi = so.hw * srng.range(so.widR[0], so.widR[1]);
    // a painter picks a smaller brush for thin, tightly curved bits (legs, rails, knobs):
    // keep the half width below ~0.6x the local radius of curvature (mean curvature H ~ 1/(2r))
    {
      const H = Math.abs(curv[ia] * (1 - u - v) + curv[ib] * u + curv[ic] * v);
      const rmax = H > 1e-6 ? 0.3 / H : Infinity;
      if (hwi > rmax) hwi = Math.max(rmax, hwi * 0.3);
    }
    const cap = G.meshDiag[G.triMesh[t0]] * 1.5;
    if (len > cap) len = cap;
    if (kind === 0) { len *= 0.85; hwi *= 1.6; }
    const sstep = Math.min(step, Math.max(hwi * 2.4, len / 60));
    if (kind === 2) { len = 0; hwi = so.hw * srng.range(0.7, 1.15); }
    // initial direction: guide (meandered) or a random tangent
    const n = s0.n;
    let dx, dy, dz;
    {
      const gw = guide(s0.pid, n, cross);
      let tx, ty, tz;
      if (gw > 0.3) { tx = gOut[0]; ty = gOut[1]; tz = gOut[2]; }
      else {
        const alt = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
        const d = alt[0] * n[0] + alt[1] * n[1] + alt[2] * n[2];
        tx = alt[0] - n[0] * d; ty = alt[1] - n[1] * d; tz = alt[2] - n[2] * d;
        const l = Math.hypot(tx, ty, tz) || 1; tx /= l; ty /= l; tz /= l;
      }
      let ang = (noise3(p0[0] * flowFreq, p0[1] * flowFreq, p0[2] * flowFreq, seeds[2]) - 0.5) * Math.PI * 1.4 * so.flow;
      ang += srng.gauss() * (0.1 + 0.25 * curve);
      if (gw <= 0.3 || modeIdx === 5) ang = srng.range(0, Math.PI * 2);
      if (kind === 0) ang += srng.gauss() * 0.25;
      const cs = Math.cos(ang), sn = Math.sin(ang);
      const bx0 = n[1] * tz - n[2] * ty, by0 = n[2] * tx - n[0] * tz, bz0 = n[0] * ty - n[1] * tx;
      dx = tx * cs + bx0 * sn; dy = ty * cs + by0 * sn; dz = tz * cs + bz0 * sn;
      if (srng.chance(0.5)) { dx = -dx; dy = -dy; dz = -dz; }
    }
    const bendTotal = srng.gauss() * 1.3;   // radians over the whole stroke at strokeCurve 1
    const waveOff = srng.range(0, 100);
    const guideK = Math.min(1, sstep / guideDist) * (kind === 0 ? 0.6 : 1);
    // steering: towards the (meandered) guide, plus bend and waver scaled by strokeCurve
    let dirSign = 1;
    const steer = (p, nn, d, t, s, fn) => {
      const fx = fn[t * 3], fy = fn[t * 3 + 1], fz = fn[t * 3 + 2];
      const sx = fy * d[2] - fz * d[1], sy = fz * d[0] - fx * d[2], sz = fx * d[1] - fy * d[0];
      let ang = 0;
      if (modeIdx !== 5) {
        const a = G.idx[t * 3];
        const gw = guide(G.part[a], nn, cross);
        if (gw > 0) {
          let gx = gOut[0], gy = gOut[1], gz = gOut[2];
          const m = (noise3(p[0] * flowFreq, p[1] * flowFreq, p[2] * flowFreq, seeds[2]) - 0.5) * Math.PI * 1.4 * so.flow;
          const gd = gx * fx + gy * fy + gz * fz; gx -= fx * gd; gy -= fy * gd; gz -= fz * gd;
          let ca = gx * d[0] + gy * d[1] + gz * d[2], sa = gx * sx + gy * sy + gz * sz;
          if (ca < 0) { ca = -ca; sa = -sa; }
          let target = Math.atan2(sa, ca) + m * dirSign;
          if (target > Math.PI / 2) target -= Math.PI; else if (target < -Math.PI / 2) target += Math.PI;
          ang += target * gw * guideK;
        }
      }
      if (curve > 0 && len > 0) {
        const kap = curve * (bendTotal + 4.5 * (n1(waveOff + s / Lc * 2.2, sSeed) - 0.5)) / Lc;
        ang += kap * sstep * dirSign;
      }
      if (ang !== 0) {
        const c = Math.cos(ang), sn = Math.sin(ang);
        d[0] = d[0] * c + sx * sn; d[1] = d[1] * c + sy * sn; d[2] = d[2] * c + sz * sn;
      }
    };
    // trace backwards half, forwards half
    trace.pts.length = 0; trace.nrm.length = 0; trace.s.length = 0;
    back.pts.length = 0; back.nrm.length = 0; back.s.length = 0;
    if (wantTri) { trace.tri.length = 0; back.tri.length = 0; }
    let tStart = t0;
    if (len > 0) {
      dirSign = -1;
      const tb = traceSurfacePath(SG, G, t0, p0.slice(), [-dx, -dy, -dz], len * 0.5, sstep, steer, back);
      dirSign = 1;
      traceSurfacePath(SG, G, t0, p0.slice(), [dx, dy, dz], len * 0.5, sstep, steer, trace);
      if (tb >= 0) tStart = tb;
    }
    // combined path: reversed backward samples, then forward samples (skip the duplicate seed point)
    const P = [], NN = [], TT = wantTri ? [] : null;
    for (let k = back.s.length - 1; k >= 0; k--) { P.push(back.pts[k * 3], back.pts[k * 3 + 1], back.pts[k * 3 + 2]); NN.push(back.nrm[k * 3], back.nrm[k * 3 + 1], back.nrm[k * 3 + 2]); if (TT) TT.push(back.tri[k]); }
    for (let k = back.s.length ? 1 : 0; k < trace.s.length; k++) { P.push(trace.pts[k * 3], trace.pts[k * 3 + 1], trace.pts[k * 3 + 2]); NN.push(trace.nrm[k * 3], trace.nrm[k * 3 + 1], trace.nrm[k * 3 + 2]); if (TT) TT.push(trace.tri[k]); }
    if (P.length === 0) { P.push(...p0); NN.push(...n); if (TT) TT.push(t0); }
    const np = P.length / 3;
    const arc = new Float64Array(np);
    for (let k = 1; k < np; k++) arc[k] = arc[k - 1] + Math.hypot(P[k * 3] - P[k * 3 - 3], P[k * 3 + 1] - P[k * 3 - 2], P[k * 3 + 2] - P[k * 3 - 1]);
    let total = arc[np - 1];
    let skind = kind;
    if (kind !== 2 && total < hwi * 0.8) { skind = 2; total = 0; } // could not travel: leave a dab
    if (pathsOnly) {
      if (kind === 1 && paths.length < maxPaths) paths.push({ points: Float32Array.from(P), length: total, kind, target: len, seed: p0 });
      if (paths.length >= maxPaths) break;
      continue;
    }

    // ---- colour: picked up at the start of the stroke
    const sStart = surfAt(tStart, [P[0], P[1], P[2]]);
    if (RS && RS.cls.tint) {
      // tint pulls the base colour toward the rule colour before the brush picks it up
      const a = G.idx[tStart * 3], b = G.idx[tStart * 3 + 1], c = G.idx[tStart * 3 + 2];
      ruleWeightsBary(RS, a, b, c, 1 - bc[0] - bc[1], bc[0], bc[1]);
      sStart.col = tintColor(RS, sStart.col);
    }
    const colV = RS && RS.colT ? RS.colT : G.col;
    let col = sStart.col.slice();
    if (srng.chance(so.pickup * (kind === 2 ? 2 : 1))) {
      if (pinfo.c2 && srng.chance(0.75)) col = mixPigment(col, pinfo.c2, srng.range(0.3, 0.75));
      else {
        const r = Math.max(W * 3, Math.min(len, diag * 0.2));
        const q = [P[0] + srng.range(-r, r), P[1] + srng.range(-r, r), P[2] + srng.range(-r, r)];
        const vi = vgrid.nearest(q[0], q[1], q[2], (j) => G.part[j] !== sStart.pid &&
          G.nrm[j * 3] * n[0] + G.nrm[j * 3 + 1] * n[1] + G.nrm[j * 3 + 2] * n[2] > 0.3);
        if (vi >= 0) col = mixPigment(col, [colV[vi * 3], colV[vi * 3 + 1], colV[vi * 3 + 2]], srng.range(0.1, 0.3));
        else if (pinfo.c2) col = mixPigment(col, pinfo.c2, srng.range(0.2, 0.5));
      }
    }
    const pf = 1 / Math.max(Math.min(L, diag * 0.3) * 4, 1e-4);
    const patchV = fbm3(P[0] * pf, P[1] * pf, P[2] * pf, seeds[3], 3) - 0.5;
    const patchH = fbm3(P[0] * pf + 17, P[1] * pf, P[2] * pf, seeds[4], 2) - 0.5;
    const cK = kind === 0 ? 0.6 : kind === 2 ? 1.3 : 1;
    const jit = jitterColor(col,
      srng.gauss() * so.hueJ * cK + patchH * so.hueJ * 2,
      srng.gauss() * so.satJ * cK,
      srng.gauss() * so.valJ * cK + patchV * so.valJ * 1.8,
      o.saturation);
    // jitter relative to the picked-up colour, applied to the local colour where the drag fades out
    const unj = jitterColor(sStart.col, 0, 0, 0, o.saturation);

    const b = ns * STR;
    SD[b] = hwi; SD[b + 1] = total;
    SD[b + 2] = kind === 0 ? srng.range(0.4, 0.62) : kind === 2 ? srng.range(0.8, 1) : srng.range(0.78, 0.97);
    for (let k = 0; k < 3; k++) { SD[b + 3 + k] = jit[k]; SD[b + 6 + k] = Math.min(4, jit[k] / Math.max(1e-4, unj[k])); }
    SD[b + 9] = sSeed;
    SD[b + 10] = skind === 2 ? 0 : so.dry * srng.range(0.55, 1.2) * (kind === 0 ? 0.6 : 1);
    SD[b + 11] = so.contrast * (kind === 0 ? 0.5 : 1) * srng.range(0.75, 1.25);
    SD[b + 12] = skind;
    SD[b + 13] = skind === 2 ? 1 : Math.min(1, 0.25 + 0.95 * so.bleed);
    SD[b + 14] = so.taper * srng.range(0.75, 1.15);
    SD[b + 15] = hwi * H_TOL;
    SD[b + 16] = so.shape;
    SD[b + 17] = so.round;
    SD[b + 18] = so.angle * Math.PI / 180;
    SD[b + 19] = skind === 2 ? 0 : so.smear;
    if (SD[b + 19] > 0) smearAny = true;
    // segments
    if (skind === 2) {
      segList.push(P[0], P[1], P[2], P[0], P[1], P[2], NN[0], NN[1], NN[2], 0, 0, ns, 3);
      if (segTriList) segTriList.push(TT[0]);
    } else {
      for (let k = 0; k + 1 < np; k++) {
        let nx = NN[k * 3] + NN[k * 3 + 3], ny = NN[k * 3 + 1] + NN[k * 3 + 4], nz = NN[k * 3 + 2] + NN[k * 3 + 5];
        const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
        const flags = (k === 0 ? 1 : 0) | (k + 2 === np ? 2 : 0);
        segList.push(P[k * 3], P[k * 3 + 1], P[k * 3 + 2], P[k * 3 + 3], P[k * 3 + 4], P[k * 3 + 5], nx, ny, nz,
          arc[k], arc[k + 1], ns, flags);
        if (segTriList) segTriList.push(TT[k]);
      }
    }
    ns++;
  }
  if (pathsOnly) return { paths, L, W, step };
  const segs = Float32Array.from(segList);
  return { SD, NS: ns, segs, NG: segs.length / SEGF, L, W, step, dens, diag, curv, segTri: segTriList ? Int32Array.from(segTriList) : null, smearAny };
}

/** hash grid over segments (AABB = segment +- reach); bucket items stay in segment order.
 *  Also returns per-segment bounding spheres (mid xyz, r^2) for a cheap first reject. */
function segmentGrid(segs, NG, strokeHW, cell) {
  const boxes = new Float32Array(NG * 6);
  const sph = new Float32Array(NG * 4);
  const reachF = Math.hypot(W_MARGIN, H_TOL);
  for (let i = 0; i < NG; i++) {
    const b = i * SEGF;
    const r = strokeHW(segs[b + 11] | 0) * reachF;
    let hl2 = 0;
    for (let k = 0; k < 3; k++) {
      const a = segs[b + k], c = segs[b + 3 + k];
      boxes[i * 6 + k] = Math.min(a, c) - r; boxes[i * 6 + 3 + k] = Math.max(a, c) + r;
      sph[i * 4 + k] = (a + c) * 0.5;
      hl2 += (c - a) * (c - a) * 0.25;
    }
    const fl = segs[b + 12];
    // open ends (first / last segment) extend beyond the spine by < 1.5 half widths
    const R = Math.sqrt(hl2) + r + ((fl & 3) ? strokeHW(segs[b + 11] | 0) * 1.5 : 0);
    sph[i * 4 + 3] = R * R;
  }
  const grid = new BoxGrid(boxes, NG, cell);
  grid.sph = sph;
  grid.segStroke = new Int32Array(NG);
  for (let i = 0; i < NG; i++) grid.segStroke[i] = segs[i * SEGF + 11];
  return grid;
}

// ---------------------------------------------------------------- main

export function bakeTexture(meshes, thing, options = {}) {
  const S = Math.max(8, Math.round(options.size ?? 1024));
  const o = resolveOptions(thing);
  const rng = options.rng instanceof RNG ? options.rng : new RNG(options.rng ?? (thing && thing.seed) ?? 1);
  const seeds = Array.from({ length: 12 }, () => rng.int(1, 2147483646));

  const G = gather(meshes, thing);
  const N = S * S;
  const img = { width: S, height: S, data: new Uint8ClampedArray(N * 4) };
  const aoStrength = G.hasAO ? aoStrengthOf(thing) : 0;
  const brush = touchBrush(o);
  img.paintMeta = { aoStrength, brush }; // read by paintTouchups (plain data: survives postMessage)
  if (G.T === 0) {
    for (let i = 0; i < N; i++) { img.data[i * 4] = 128; img.data[i * 4 + 1] = 128; img.data[i * 4 + 2] = 128; img.data[i * 4 + 3] = 255; }
    if (o.normalStrength > 0) {
      img.normalMap = { width: S, height: S, data: new Uint8ClampedArray(N * 4) };
      for (let i = 0; i < N; i++) img.normalMap.data.set(NFLAT, i * 4);
    }
    return img;
  }
  const { bmin, bmax, diag } = bounds(G);
  const yMin = bmin[1], yMax = bmax[1];

  // ---- strokes
  const curv = vertexCurvature(G, diag);
  const RS = buildRuleState(G, thing, o, seeds, curv, { bmin, bmax, diag });
  const ST = makeStrokes(G, o, seeds, S, curv, false, Infinity, RS);
  const { SD, segs, NG, L, dens } = ST;
  const sgrid = segmentGrid(segs, NG, (si) => SD[si * STR], Math.max(ST.W * 0.6, ST.step * 0.4, 1e-5));

  // ---- mesh analysis + rasterise
  const Lv = Math.min(L, diag * 0.3);
  const curvScale = Math.min(0.05, Math.max(0.008, Lv * 0.35));
  const R = rasterise(G, S);
  setCache(meshes, S, G, R);

  const undercoatLin = o.undercoat ? toLin(hexToRgb(o.undercoat)) : null;
  const C = G.col;
  const VK = new Float32Array(G.V * 3), UK = new Float32Array(G.V * 3);
  for (let i = 0; i < G.V; i++) {
    const lin = [C[i * 3], C[i * 3 + 1], C[i * 3 + 2]];
    const und = undercoatLin || deriveUnder(lin);
    for (let k = 0; k < 3; k++) { VK[i * 3 + k] = ksOf(lin[k]); UK[i * 3 + k] = ksOf(und[k]); }
  }
  const outLin = new Float32Array(N * 3);
  const filled = new Uint8Array(N);
  const missFreq = 1 / (Lv * 0.9);
  // brush-stroke relief (normal map): wanted when the global or any rule's normalStrength > 0
  const wantN = o.normalStrength > 0 || !!(RS && RS.rules.some((r) => r.num.normalStrength > 0));
  const H = wantN ? new Float32Array(N) : null;
  const nstr = wantN && RS && RS.cls.normal ? new Float32Array(N) : null;
  // relief softening: global, or per texel when rules vary it
  const wantSoft = wantN && (o.normalSoftness > 0 || !!(RS && RS.cls.soft));
  const nsoft = wantSoft && RS && RS.cls.soft ? new Float32Array(N) : null;
  RIB.tpm = dens;
  const ctx = {
    S, tri: R.tri, b1: R.b1, b2: R.b2, P: G.pos, NR: G.nrm, C: G.col, idx: G.idx, curv, VK, UK, baseMix: 0.8,
    SD, segs, segStroke: sgrid.segStroke, sph: sgrid.sph, gStart: sgrid.start, gItems: sgrid.items, cell: sgrid.cell, mask: sgrid.mask,
    outLin, filled, missFreq, speckFreq: dens / 2.2, hGround: Math.max(0.06, (yMax - yMin) * 0.22),
    grimeKS: toLin([0.24, 0.17, 0.11]).map(ksOf), speckThr: 0.9 - 0.1 * Math.min(1, o.speckle), seeds, dens, yMin, curvScale,
    missed: o.missed, grime: o.grime, cavity: o.cavity, topLight: o.topLight, speckle: o.speckle,
    AO: G.ao, aoStrength, AOC: G.aoc, RS, H, nstr, normalStrength: o.normalStrength, saturation: o.saturation,
    hwG: ST.W / 2, undercoatFixed: !!undercoatLin, nsoft, normalSoftness: o.normalSoftness, carry: null,
  };
  if (ST.smearAny) ctx.carry = smearCarry(ctx, G, ST);
  for (let y = 0; y < S; y++) shadeRow(ctx, y);

  // ---- encode sRGB into the (flipped) image, touch-ups, dilation
  const lut = srgbLut();
  const D = img.data;
  for (let y = 0; y < S; y++) {
    const row = (S - 1 - y) * S;
    for (let x = 0; x < S; x++) {
      const si = y * S + x, di = (row + x) * 4;
      D[di + 3] = 255;
      if (!filled[si]) continue;
      for (let k = 0; k < 3; k++) {
        const vv = outLin[si * 3 + k];
        D[di + k] = lut[Math.max(0, Math.min(4096, Math.round((Number.isFinite(vv) ? vv : 0) * 4096)))];
      }
    }
  }
  const touchups = thing && Array.isArray(thing.touchups) ? thing.touchups : [];
  if (touchups.length) applyTouchups(img, G, R, S, touchups, brush, aoStrength, H);
  dilateImage(img, R.tri, S);
  if (wantN) {
    const strength = nstr || o.normalStrength;
    const nm = { width: S, height: S, data: new Uint8ClampedArray(N * 4) };
    const ND = normalDataFor(G, S);
    let Hn = H;
    if (wantSoft) {
      const soft = { amount: nsoft || o.normalSoftness, sigma: softSigma(ST.W / 2, dens) };
      Hn = new Float32Array(N);
      softenRelief(H, chartIds(R.tri, ND.chart, S), S, soft, Hn);
      img.paintMeta.soft = soft;               // { amount: number | Float32Array, sigma } (texels per unit softness)
      img.paintMeta.reliefSoft = Hn;           // the softened relief the normals come from
    }
    normalsRect(G, R, ND, Hn, strength, S, nm.data);
    dilateData(nm.data, R.tri, S, NFLAT);
    img.normalMap = nm;
    img.paintMeta.relief = H;                 // texel-space relief height (m), rows y = v * S (unflipped)
    img.paintMeta.normalStrength = strength;  // number, or Float32Array per texel when rules vary it
    img.paintMeta.texelsPerMetre = dens;
  }
  return img;
}

// ---------------------------------------------------------------- normal detail softness

/** Gaussian sigma (texels) at normalSoftness 1: 0.3 of the main strokes' half width (at least 1 texel), so the
 *  bristle grooves (period ~ a fifth of the half width) are gone and only the broad stroke mounds remain */
const softSigma = (hw, dens) => Math.max(1, 0.3 * hw * dens);

/** chart id per texel (-1 outside the charts) */
function chartIds(tri, chart, S) {
  const cid = new Int32Array(S * S);
  for (let i = 0; i < cid.length; i++) cid[i] = tri[i] >= 0 ? chart[tri[i]] : -1;
  return cid;
}

/** largest blur radius (texels) of a softening spec */
function softReach(soft) {
  const amt = soft.amount;
  const amax = typeof amt === 'number' ? amt : amt.reduce((m, v) => (v > m ? v : m), 0);
  return Math.ceil(2 * Math.round(amax * soft.sigma * 8) / 8);
}

const KERNELS = new Map();
/** normalised-later Gaussian taps for sigma quantised to 1/8 texel: Float64Array(2R+1) */
function kernelFor(q) {
  let k = KERNELS.get(q);
  if (!k) {
    const sg = q / 8, R = Math.ceil(2 * sg);
    k = new Float64Array(2 * R + 1);
    for (let d = -R; d <= R; d++) k[d + R] = Math.exp(-(d * d) / (2 * sg * sg));
    KERNELS.set(q, k);
  }
  return k;
}

/**
 * Separable Gaussian blur of the relief height field inside each UV chart (taps in another chart or off the
 * atlas are left out and the weights renormalised, so there is no bleeding across seams; the normals are
 * taken from the softened field inside each chart exactly like before). Sigma per output texel =
 * softness * soft.sigma (soft.amount: number or Float32Array per texel), quantised to 1/8 texel; < 1/4 texel
 * keeps the raw height. Writes out[] over the rect [x0, x1] x [y0, y1] (clamped); every output texel is
 * computed the same way whatever the rect, so a rect update matches a full pass exactly.
 */
function softenRelief(H, cid, S, soft, out, x0 = 0, y0 = 0, x1 = S - 1, y1 = S - 1) {
  const amt = soft.amount, per = typeof amt !== 'number';
  const qOf = (i) => Math.round((per ? amt[i] : amt) * soft.sigma * 8);
  const RM = softReach(soft);
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(S - 1, x1); y1 = Math.min(S - 1, y1);
  if (x1 < x0 || y1 < y0) return;
  // horizontal pass over the rows the vertical pass reads
  const ty0 = Math.max(0, y0 - RM), ty1 = Math.min(S - 1, y1 + RM), TW = x1 - x0 + 1;
  const tmp = new Float64Array((ty1 - ty0 + 1) * TW);
  for (let y = ty0; y <= ty1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * S + x, ch = cid[i];
      let v = H[i];
      const q = ch < 0 ? 0 : qOf(i);
      if (q >= 2) {
        const k = kernelFor(q), R = (k.length - 1) >> 1;
        let sw = 0, sv = 0;
        for (let d = Math.max(-R, -x), de = Math.min(R, S - 1 - x); d <= de; d++) {
          if (cid[i + d] !== ch) continue;
          const wgt = k[d + R]; sw += wgt; sv += wgt * H[i + d];
        }
        v = sv / sw;
      }
      tmp[(y - ty0) * TW + (x - x0)] = v;
    }
  }
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * S + x, ch = cid[i];
      const q = ch < 0 ? 0 : qOf(i);
      if (q < 2) { out[i] = H[i]; continue; }
      const k = kernelFor(q), R = (k.length - 1) >> 1;
      let sw = 0, sv = 0;
      for (let d = Math.max(-R, -y), de = Math.min(R, S - 1 - y); d <= de; d++) {
        if (cid[i + d * S] !== ch) continue;
        const wgt = k[d + R]; sw += wgt; sv += wgt * tmp[(y + d - ty0) * TW + (x - x0)];
      }
      out[i] = sv / sw;
    }
  }
}

const NFLAT = [128, 128, 255, 255];
function normalDataFor(G, S) {
  const c = getCacheFor(G);
  if (!c.nd || c.ndS !== S) { c.nd = prepareNormalData(G, S); c.ndS = S; }
  return c.nd;
}

function srgbLut() {
  const lut = new Uint8Array(4097);
  for (let i = 0; i <= 4096; i++) lut[i] = Math.round(linearToSrgb(i / 4096) * 255);
  return lut;
}
let _lin8 = null;
function lin8() {
  if (!_lin8) { _lin8 = new Float32Array(256); for (let i = 0; i < 256; i++) _lin8[i] = srgbToLinear(i / 255); }
  return _lin8;
}

const KIND_H = [0.45, 1, 0.8];   // relief of underpainting / main strokes / dabs
export const RELIEF_K = 0.11;    // relief height per unit of ribbon thickness, in half widths

function shadeRow(ctx, y) {
  const { S, tri, b1, b2, P, NR, C, idx, curv, VK, UK, baseMix, SD, segs, segStroke, sph, gStart, gItems, cell, mask, outLin, filled,
    missFreq, speckFreq, hGround, grimeKS, speckThr, seeds, dens, yMin, curvScale, missed, grime, cavity, topLight, speckle, AO, aoStrength,
    AOC, RS, H, nstr, normalStrength, saturation, hwG, undercoatFixed, nsoft, normalSoftness, carry } = ctx;
  const invCell = 1 / cell;
  const seed5 = seeds[5], seed6 = seeds[6], seed7 = seeds[7], seed8 = seeds[8], seed9 = seeds[9], seed10 = seeds[10];
  const wantH = !!H;
  const texelRules = !!(RS && (RS.cls.texel || RS.cls.tint));
  for (let x = 0; x < S; x++) {
    const ti = y * S + x;
    const t = tri[ti];
    if (t < 0) continue;
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const u = b1[ti], v = b2[ti], w = 1 - u - v;
    const px = P[a * 3] * w + P[b * 3] * u + P[c * 3] * v;
    const py = P[a * 3 + 1] * w + P[b * 3 + 1] * u + P[c * 3 + 1] * v;
    const pz = P[a * 3 + 2] * w + P[b * 3 + 2] * u + P[c * 3 + 2] * v;
    let nx = NR[a * 3] * w + NR[b * 3] * u + NR[c * 3] * v;
    let ny = NR[a * 3 + 1] * w + NR[b * 3 + 1] * u + NR[c * 3 + 1] * v;
    let nz = NR[a * 3 + 2] * w + NR[b * 3 + 2] * u + NR[c * 3 + 2] * v;
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1; nx /= nl; ny /= nl; nz /= nl;
    const cv = curv[a] * w + curv[b] * u + curv[c] * v;
    let u0 = UK[a * 3] * w + UK[b * 3] * u + UK[c * 3] * v;
    let u1 = UK[a * 3 + 1] * w + UK[b * 3 + 1] * u + UK[c * 3 + 1] * v;
    let u2 = UK[a * 3 + 2] * w + UK[b * 3 + 2] * u + UK[c * 3 + 2] * v;
    let v0 = VK[a * 3] * w + VK[b * 3] * u + VK[c * 3] * v;
    let v1 = VK[a * 3 + 1] * w + VK[b * 3 + 1] * u + VK[c * 3 + 1] * v;
    let v2 = VK[a * 3 + 2] * w + VK[b * 3 + 2] * u + VK[c * 3 + 2] * v;
    let lc0 = C[a * 3] * w + C[b * 3] * u + C[c * 3] * v;
    let lc1 = C[a * 3 + 1] * w + C[b * 3 + 1] * u + C[c * 3 + 1] * v;
    let lc2 = C[a * 3 + 2] * w + C[b * 3 + 2] * u + C[c * 3 + 2] * v;

    // per-texel options (paint rules blend them by the interpolated driver value)
    let tMissed = missed, tGrime = grime, tCavity = cavity, tTop = topLight, tSpeckle = speckle, tSpeckThr = speckThr;
    let tSat = saturation, tNormal = normalStrength, tSoft = normalSoftness;
    if (texelRules && ruleWeightsBary(RS, a, b, c, w, u, v)) {
      const R = RS.rules, wt = RS.w;
      for (let r = 0; r < R.length; r++) {
        const wr = wt[r];
        if (!(wr > 0)) continue;
        const rr = R[r], nm = rr.num;
        if (rr.tintLin) {
          // pull the local colour toward the tint (pigment mix); the K/S layers follow by the same change
          const m = mixPigment([lc0, lc1, lc2], rr.tintLin, wr * rr.tintAmount);
          v0 += ksOf(m[0]) - ksOf(lc0); v1 += ksOf(m[1]) - ksOf(lc1); v2 += ksOf(m[2]) - ksOf(lc2);
          lc0 = m[0]; lc1 = m[1]; lc2 = m[2];
          if (!undercoatFixed) {
            const f = wr * rr.tintAmount;
            u0 += (rr.tintUK[0] - u0) * f; u1 += (rr.tintUK[1] - u1) * f; u2 += (rr.tintUK[2] - u2) * f;
          }
        }
        if (rr.underKS) { u0 += (rr.underKS[0] - u0) * wr; u1 += (rr.underKS[1] - u1) * wr; u2 += (rr.underKS[2] - u2) * wr; }
        if (nm.missed !== undefined) tMissed += (nm.missed - tMissed) * wr;
        if (nm.grime !== undefined) tGrime += (nm.grime - tGrime) * wr;
        if (nm.cavity !== undefined) tCavity += (nm.cavity - tCavity) * wr;
        if (nm.topLight !== undefined) tTop += (nm.topLight - tTop) * wr;
        if (nm.speckle !== undefined) { tSpeckle += (nm.speckle - tSpeckle) * wr; tSpeckThr = 0.9 - 0.1 * Math.min(1, tSpeckle); }
        if (nm.saturation !== undefined) tSat += (nm.saturation - tSat) * wr;
        if (nm.normalStrength !== undefined) tNormal += (nm.normalStrength - tNormal) * wr;
        if (nm.normalSoftness !== undefined) tSoft += (nm.normalSoftness - tSoft) * wr;
      }
    }
    if (nstr) nstr[ti] = tNormal;
    if (nsoft) nsoft[ti] = tSoft;

    // underlayer: base colour thinned over the undercoat (shows in gaps between strokes)
    let k0 = v0 * baseMix + u0 * (1 - baseMix);
    let k1 = v1 * baseMix + u1 * (1 - baseMix);
    let k2 = v2 * baseMix + u2 * (1 - baseMix);
    let val = 0.97;
    let hcur = 0;

    // ---- strokes: per stroke the nearest spine point, composited in stroke order
    {
      const bk = hashCell(Math.floor(px * invCell), Math.floor(py * invCell), Math.floor(pz * invCell)) & mask;
      let cur = -1, bestD = Infinity, bAcross = 0, bS = 0, bNd = 0;
      for (let j = gStart[bk], je = gStart[bk + 1]; j <= je; j++) {
        let g = -1;
        if (j < je) {
          g = gItems[j];
          const mx = px - sph[g * 4], my = py - sph[g * 4 + 1], mz = pz - sph[g * 4 + 2];
          if (mx * mx + my * my + mz * mz > sph[g * 4 + 3]) continue;
        }
        const st = g >= 0 ? segStroke[g] : -2;
        if (st !== cur) {
          if (cur >= 0 && bestD < Infinity) {
            // composite stroke `cur`
            const sb = cur * STR;
            const len = SD[sb + 1];
            const al0 = ribbon(bAcross, bS, len, SD[sb], SD[sb + 9], SD[sb + 14], SD[sb + 10], SD[sb + 11], wantH, SD[sb + 16], SD[sb + 17], SD[sb + 18]);
            const opac = SD[sb + 2] * smoothstep(0.2, 0.5, bNd);
            const alpha = al0 * opac;
            if (wantH) {
              const hc = RIB.h * opac;
              if (hc > 1e-5) hcur = hcur * (1 - 0.4 * Math.min(1, hc)) + hc * SD[sb] * RELIEF_K * KIND_H[SD[sb + 12]];
            }
            if (alpha > 0.004) {
              const tt = len > 0 ? Math.min(1, Math.max(0, bS / len)) : 0;
              const drag = SD[sb + 13] * (1 - 0.65 * tt);
              // paint picked up at the start, thinning into the local colour towards the tail (linear light)
              let c0 = ksOf(lc0 * SD[sb + 6] + (SD[sb + 3] - lc0 * SD[sb + 6]) * drag);
              let c1 = ksOf(lc1 * SD[sb + 7] + (SD[sb + 4] - lc1 * SD[sb + 7]) * drag);
              let c2 = ksOf(lc2 * SD[sb + 8] + (SD[sb + 5] - lc2 * SD[sb + 8]) * drag);
              if (carry && carry.off[cur] >= 0) {
                // smear: mix in the paint this stroke dragged from upstream along its path
                carriedAt(carry, cur, bS, len);
                const m = SD[sb + 19] * SMEAR_MIX;
                c0 += (CAR[0] - c0) * m; c1 += (CAR[1] - c1) * m; c2 += (CAR[2] - c2) * m;
              }
              k0 += (c0 - k0) * alpha; k1 += (c1 - k1) * alpha; k2 += (c2 - k2) * alpha;
              val += (RIB.vm - val) * alpha;
            }
          }
          if (g < 0) break;
          cur = st; bestD = Infinity;
        }
        const gb = g * SEGF;
        const sb = st * STR;
        const hw = SD[sb];
        const ax = segs[gb], ay = segs[gb + 1], az = segs[gb + 2];
        const dx = segs[gb + 3] - ax, dy = segs[gb + 4] - ay, dz = segs[gb + 5] - az;
        const wx = px - ax, wy = py - ay, wz = pz - az;
        const l2 = dx * dx + dy * dy + dz * dz;
        let tp = l2 > 1e-20 ? (wx * dx + wy * dy + wz * dz) / l2 : 0;
        const fl = segs[gb + 12];
        if (tp < 0 && !(fl & 1)) tp = 0;
        if (tp > 1 && !(fl & 2)) tp = 1;
        const rx = wx - dx * tp, ry = wy - dy * tp, rz = wz - dz * tp;
        const snx = segs[gb + 6], sny = segs[gb + 7], snz = segs[gb + 8];
        const h = rx * snx + ry * sny + rz * snz;
        const htol = SD[sb + 15];
        if (h > htol || h < -htol) continue;
        const qx = rx - snx * h, qy = ry - sny * h, qz = rz - snz * h;
        const d2 = qx * qx + qy * qy + qz * qz;
        const reach = hw * W_MARGIN;
        if (d2 >= bestD || d2 > reach * reach) continue;
        const nd = nx * snx + ny * sny + nz * snz;
        if (nd < 0.2) continue;
        // side = n x dir
        const sxv = sny * dz - snz * dy, syv = snz * dx - snx * dz, szv = snx * dy - sny * dx;
        const sgn = qx * sxv + qy * syv + qz * szv;
        const dist = Math.sqrt(d2);
        bestD = d2; bAcross = sgn < 0 ? -dist : dist; bS = segs[gb + 9] + (segs[gb + 10] - segs[gb + 9]) * tp;
        if (l2 <= 1e-20) bS = 0;
        bNd = nd;
      }
    }

    // ---- missed spots: undercoat breaks through in sparse, streaky patches
    if (tMissed > 0) {
      const mf = vfbm3(px * missFreq, py * missFreq * 1.3, pz * missFreq, seed5, 3);
      const thr = 0.77 - 0.1 * tMissed;
      if (mf > thr - 0.06) {
        const g = vnoise3(px * dens * 0.12, py * dens * 0.12, pz * dens * 0.12, seed6);
        const m = smoothstep(thr, thr + 0.05, mf + (g - 0.5) * 0.12) * Math.min(1, tMissed * 2.2) * 0.7;
        k0 += (u0 - k0) * m; k1 += (u1 - k1) * m; k2 += (u2 - k2) * m;
        if (wantH && m > 0) {
          // bare undercoat: the paint relief gives way to a faint canvas-like micro texture
          const mt = vnoise3(px * dens * 0.33, py * dens * 0.33, pz * dens * 0.33, seed6 ^ 0x1b873593);
          hcur += ((mt - 0.5) * hwG * RELIEF_K * 0.5 - hcur) * Math.min(1, m / 0.7);
        }
      }
    }
    if (wantH) H[ti] = hcur;
    // ---- grime towards the ground and in cavities
    const cav = Math.tanh(cv * curvScale);
    if (tGrime > 0) {
      const hh = (py - yMin) / hGround;
      const hf = Math.exp(-hh * 1.5);
      const gn = hf > 0.01 ? vfbm3(px * missFreq * 2, py * missFreq * 2, pz * missFreq * 2, seed7, 2) : 0.5;
      let g = tGrime * (hf * (0.55 + 0.9 * gn) + 0.6 * Math.max(0, -cav)) * 0.55;
      g = Math.min(0.75, g);
      k0 += (grimeKS[0] - k0) * g * 0.5; k1 += (grimeKS[1] - k1) * g * 0.5; k2 += (grimeKS[2] - k2) * g * 0.5;
      val *= 1 - g * 0.25;
    }
    let r = rOfKs(Math.max(0, k0)), gg = rOfKs(Math.max(0, k1)), bl = rOfKs(Math.max(0, k2));
    if (tSat !== saturation) {
      // strokes already carry the global saturation; rules scale the chroma further around the luminance
      const f = saturation > 1e-6 ? tSat / saturation : 1;
      const lum = 0.2126 * r + 0.7152 * gg + 0.0722 * bl;
      r = Math.max(0, lum + (r - lum) * f); gg = Math.max(0, lum + (gg - lum) * f); bl = Math.max(0, lum + (bl - lum) * f);
    }
    val *= 1 + tCavity * (0.22 * Math.max(0, cav) - 0.5 * Math.max(0, -cav));
    val *= 1 + tTop * ny;
    if (tSpeckle > 0) {
      const sp = vnoise3(px * speckFreq, py * speckFreq, pz * speckFreq, seed8);
      if (sp > tSpeckThr) {
        const m = smoothstep(tSpeckThr, tSpeckThr + 0.03, sp);
        const lightFleck = h1(Math.floor(px * speckFreq) * 92821 + Math.floor(py * speckFreq) * 68917 + Math.floor(pz * speckFreq), seed9) < 0.35;
        val *= lightFleck ? 1 + 0.25 * m : 1 - 0.38 * m;
      }
    }
    val *= 1 + 0.03 * (h1(ti, seed10) - 0.5);
    if (aoStrength > 0) {
      if (AOC) {
        outLin[ti * 3] = r * val * (AOC[a * 3] * w + AOC[b * 3] * u + AOC[c * 3] * v);
        outLin[ti * 3 + 1] = gg * val * (AOC[a * 3 + 1] * w + AOC[b * 3 + 1] * u + AOC[c * 3 + 1] * v);
        outLin[ti * 3 + 2] = bl * val * (AOC[a * 3 + 2] * w + AOC[b * 3 + 2] * u + AOC[c * 3 + 2] * v);
        filled[ti] = 1;
        continue;
      }
      val *= AO[a] * w + AO[b] * u + AO[c] * v;
    }
    outLin[ti * 3] = r * val; outLin[ti * 3 + 1] = gg * val; outLin[ti * 3 + 2] = bl * val;
    filled[ti] = 1;
  }
}

// ---------------------------------------------------------------- smear (wet-on-wet)

const SMEAR_MIX = 0.9;   // share of the carried paint in what a stroke lays down at smear 1
const SMEAR_MAXST = 16;  // stations per stroke at most
const CAR = new Float64Array(3), UND = new Float64Array(3), BC = [0, 0];

/**
 * Smear pre-pass. Each smearing stroke gets a carried-colour profile along its spine: at n stations
 * (about every 1.5 half widths, 3..16) the colour underneath (base layer + every EARLIER stroke, each of
 * those with its own smear already applied, evaluated at the station point exactly like a texel) is mixed
 * into a running reservoir, R_0 = U_0, R_j = R_j-1 + (U_j - R_j-1) * pick, pick = 1 - exp(-station spacing /
 * (len * (0.25 + 0.35 smear))). Strokes are processed in paint order, so the tables of earlier strokes exist
 * when a later stroke samples them. -> { off: Int32Array(NS) (-1 = no smear), cnt, tab: Float32Array (K/S
 * triples) }. shadeRow then mixes the reservoir from one station BEHIND the texel (upstream) into the stroke's
 * colour by smear * SMEAR_MIX, so colour is pulled forward along the stroke direction.
 */
function smearCarry(ctx, G, ST) {
  const { SD, segs, NS, NG, segTri } = ST;
  const segStart = new Int32Array(NS + 1);
  for (let g = 0; g < NG; g++) segStart[(segs[g * SEGF + 11] | 0) + 1]++;
  for (let k = 0; k < NS; k++) segStart[k + 1] += segStart[k];
  const off = new Int32Array(NS).fill(-1), cnt = new Uint8Array(NS);
  let total = 0;
  for (let k = 0; k < NS; k++) {
    const b = k * STR, len = SD[b + 1];
    if (!(SD[b + 19] > 0) || !(len > 0)) continue;
    const n = Math.max(3, Math.min(SMEAR_MAXST, Math.round(len / (1.5 * SD[b])) + 1));
    off[k] = total; cnt[k] = n; total += n;
  }
  const carry = { off, cnt, tab: new Float32Array(total * 3) };
  const { idx } = G;
  for (let k = 0; k < NS; k++) {
    if (off[k] < 0) continue;
    const b = k * STR, len = SD[b + 1], n = cnt[k], dl = len / (n - 1);
    const pick = 1 - Math.exp(-dl / (len * (0.25 + 0.35 * Math.min(1, SD[b + 19]))));
    let g = segStart[k];
    const ge = segStart[k + 1];
    let r0 = 0, r1 = 0, r2 = 0;
    for (let j = 0; j < n; j++) {
      const sj = Math.min(len, j * dl);
      while (g < ge - 1 && segs[g * SEGF + 10] < sj) g++;
      const gb = g * SEGF, s0 = segs[gb + 9], s1 = segs[gb + 10];
      const f = s1 > s0 ? Math.min(1, Math.max(0, (sj - s0) / (s1 - s0))) : 0;
      const px = segs[gb] + (segs[gb + 3] - segs[gb]) * f, py = segs[gb + 1] + (segs[gb + 4] - segs[gb + 1]) * f, pz = segs[gb + 2] + (segs[gb + 5] - segs[gb + 2]) * f;
      const t = segTri[g];
      baryOf(G, t, px, py, pz, BC);
      let u = Math.max(0, BC[0]), v = Math.max(0, BC[1]);
      if (u + v > 1) { const sc = 1 / (u + v); u *= sc; v *= sc; }
      evalUnder(ctx, px, py, pz, segs[gb + 6], segs[gb + 7], segs[gb + 8], idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2], 1 - u - v, u, v, k, carry);
      if (j === 0) { r0 = UND[0]; r1 = UND[1]; r2 = UND[2]; }
      else { r0 += (UND[0] - r0) * pick; r1 += (UND[1] - r1) * pick; r2 += (UND[2] - r2) * pick; }
      const o = (off[k] + j) * 3;
      carry.tab[o] = r0; carry.tab[o + 1] = r1; carry.tab[o + 2] = r2;
    }
  }
  return carry;
}

/** stroke k's reservoir one station upstream of arc length s -> CAR (K/S) */
function carriedAt(carry, k, s, len) {
  const n = carry.cnt[k], dl = len / (n - 1);
  let x = s / dl - 1;
  if (!(x > 0)) x = 0; else if (x > n - 1) x = n - 1;
  const j = Math.min(n - 2, Math.floor(x)), f = x - j, o = (carry.off[k] + j) * 3;
  CAR[0] = carry.tab[o] + (carry.tab[o + 3] - carry.tab[o]) * f;
  CAR[1] = carry.tab[o + 1] + (carry.tab[o + 4] - carry.tab[o + 1]) * f;
  CAR[2] = carry.tab[o + 2] + (carry.tab[o + 5] - carry.tab[o + 2]) * f;
}

/** K/S colour of the paint at a surface point from the base layer and strokes < upTo (same compositing as
 *  shadeRow, without relief, value and the per-texel effects) -> UND */
function evalUnder(ctx, px, py, pz, nx, ny, nz, a, b, c, w, u, v, upTo, carry) {
  const { C, VK, UK, baseMix, SD, segs, segStroke, sph, gStart, gItems, cell, mask } = ctx;
  let k0 = (VK[a * 3] * w + VK[b * 3] * u + VK[c * 3] * v) * baseMix + (UK[a * 3] * w + UK[b * 3] * u + UK[c * 3] * v) * (1 - baseMix);
  let k1 = (VK[a * 3 + 1] * w + VK[b * 3 + 1] * u + VK[c * 3 + 1] * v) * baseMix + (UK[a * 3 + 1] * w + UK[b * 3 + 1] * u + UK[c * 3 + 1] * v) * (1 - baseMix);
  let k2 = (VK[a * 3 + 2] * w + VK[b * 3 + 2] * u + VK[c * 3 + 2] * v) * baseMix + (UK[a * 3 + 2] * w + UK[b * 3 + 2] * u + UK[c * 3 + 2] * v) * (1 - baseMix);
  const lc0 = C[a * 3] * w + C[b * 3] * u + C[c * 3] * v, lc1 = C[a * 3 + 1] * w + C[b * 3 + 1] * u + C[c * 3 + 1] * v, lc2 = C[a * 3 + 2] * w + C[b * 3 + 2] * u + C[c * 3 + 2] * v;
  const invCell = 1 / cell;
  const bk = hashCell(Math.floor(px * invCell), Math.floor(py * invCell), Math.floor(pz * invCell)) & mask;
  let cur = -1, bestD = Infinity, bAcross = 0, bS = 0, bNd = 0;
  for (let j = gStart[bk], je = gStart[bk + 1]; j <= je; j++) {
    let g = -1;
    if (j < je) {
      g = gItems[j];
      if (segStroke[g] >= upTo) g = -1;
      else {
        const mx = px - sph[g * 4], my = py - sph[g * 4 + 1], mz = pz - sph[g * 4 + 2];
        if (mx * mx + my * my + mz * mz > sph[g * 4 + 3]) continue;
      }
    }
    const st = g >= 0 ? segStroke[g] : -2;
    if (st !== cur) {
      if (cur >= 0 && bestD < Infinity) {
        const sb = cur * STR, len = SD[sb + 1];
        const al0 = ribbon(bAcross, bS, len, SD[sb], SD[sb + 9], SD[sb + 14], SD[sb + 10], SD[sb + 11], false, SD[sb + 16], SD[sb + 17], SD[sb + 18]);
        const alpha = al0 * SD[sb + 2] * smoothstep(0.2, 0.5, bNd);
        if (alpha > 0.004) {
          const tt = len > 0 ? Math.min(1, Math.max(0, bS / len)) : 0;
          const drag = SD[sb + 13] * (1 - 0.65 * tt);
          let c0 = ksOf(lc0 * SD[sb + 6] + (SD[sb + 3] - lc0 * SD[sb + 6]) * drag);
          let c1 = ksOf(lc1 * SD[sb + 7] + (SD[sb + 4] - lc1 * SD[sb + 7]) * drag);
          let c2 = ksOf(lc2 * SD[sb + 8] + (SD[sb + 5] - lc2 * SD[sb + 8]) * drag);
          if (carry.off[cur] >= 0) {
            carriedAt(carry, cur, bS, len);
            const m = SD[sb + 19] * SMEAR_MIX;
            c0 += (CAR[0] - c0) * m; c1 += (CAR[1] - c1) * m; c2 += (CAR[2] - c2) * m;
          }
          k0 += (c0 - k0) * alpha; k1 += (c1 - k1) * alpha; k2 += (c2 - k2) * alpha;
        }
      }
      if (g < 0) break;
      cur = st; bestD = Infinity;
    }
    const gb = g * SEGF, sb = st * STR, hw = SD[sb];
    const ax = segs[gb], ay = segs[gb + 1], az = segs[gb + 2];
    const dx = segs[gb + 3] - ax, dy = segs[gb + 4] - ay, dz = segs[gb + 5] - az;
    const wx = px - ax, wy = py - ay, wz = pz - az;
    const l2 = dx * dx + dy * dy + dz * dz;
    let tp = l2 > 1e-20 ? (wx * dx + wy * dy + wz * dz) / l2 : 0;
    const fl = segs[gb + 12];
    if (tp < 0 && !(fl & 1)) tp = 0;
    if (tp > 1 && !(fl & 2)) tp = 1;
    const rx = wx - dx * tp, ry = wy - dy * tp, rz = wz - dz * tp;
    const snx = segs[gb + 6], sny = segs[gb + 7], snz = segs[gb + 8];
    const h = rx * snx + ry * sny + rz * snz;
    const htol = SD[sb + 15];
    if (h > htol || h < -htol) continue;
    const qx = rx - snx * h, qy = ry - sny * h, qz = rz - snz * h;
    const d2 = qx * qx + qy * qy + qz * qz;
    const reach = hw * W_MARGIN;
    if (d2 >= bestD || d2 > reach * reach) continue;
    const nd = nx * snx + ny * sny + nz * snz;
    if (nd < 0.2) continue;
    const sxv = sny * dz - snz * dy, syv = snz * dx - snx * dz, szv = snx * dy - sny * dx;
    const sgn = qx * sxv + qy * syv + qz * szv;
    const dist = Math.sqrt(d2);
    bestD = d2; bAcross = sgn < 0 ? -dist : dist; bS = segs[gb + 9] + (segs[gb + 10] - segs[gb + 9]) * tp;
    if (l2 <= 1e-20) bS = 0;
    bNd = nd;
  }
  UND[0] = k0; UND[1] = k1; UND[2] = k2;
}

// ---------------------------------------------------------------- dilation

/** fill every texel outside the charts with the colour of its nearest chart texel (multi-source BFS),
 *  working on the flipped RGBA image; `tri` is the (unflipped) rasterisation. */
function dilateImage(img, tri, S) {
  const N = S * S, D = img.data;
  const queue = new Int32Array(N);
  const mark = new Uint8Array(N);
  let head = 0, tail = 0;
  for (let y = 0; y < S; y++) {
    const row = (S - 1 - y) * S;
    for (let x = 0; x < S; x++) if (tri[y * S + x] >= 0) { mark[row + x] = 1; }
  }
  for (let i = 0; i < N; i++) if (mark[i]) queue[tail++] = i;
  if (tail === 0) { for (let i = 0; i < N; i++) { D[i * 4] = 128; D[i * 4 + 1] = 128; D[i * 4 + 2] = 128; D[i * 4 + 3] = 255; } return; }
  while (head < tail) {
    const i = queue[head++];
    const x = i % S;
    for (let q = 0; q < 4; q++) {
      const j = q === 0 ? (x > 0 ? i - 1 : -1) : q === 1 ? (x < S - 1 ? i + 1 : -1) : q === 2 ? i - S : i + S;
      if (j < 0 || j >= N || mark[j]) continue;
      mark[j] = 1;
      D[j * 4] = D[i * 4]; D[j * 4 + 1] = D[i * 4 + 1]; D[j * 4 + 2] = D[i * 4 + 2]; D[j * 4 + 3] = 255;
      queue[tail++] = j;
    }
  }
}

// ---------------------------------------------------------------- touch-ups

// rasterisation cache: the editor calls paintTouchups after every hand stroke with the same meshes
const CACHE = new WeakMap();
function setCache(meshes, S, G, R) {
  if (!Array.isArray(meshes) || !meshes.length || !meshes[0] || typeof meshes[0] !== 'object') return;
  CACHE.set(meshes[0], { list: meshes.slice(), S, G, R, tgrid: null });
}
function getCache(meshes, S) {
  if (!Array.isArray(meshes) || !meshes.length || !meshes[0] || typeof meshes[0] !== 'object') return null;
  const c = CACHE.get(meshes[0]);
  if (!c || c.S !== S || c.list.length !== meshes.length || c.list.some((m, i) => m !== meshes[i])) return null;
  // AO may have been (re)computed on the same mesh objects
  return c;
}

/** triangle hash grid (for nearest-surface lookups of touch-up points) */
function triangleGrid(G) {
  const T = G.T, P = G.pos, I = G.idx;
  let el = 0;
  for (let t = 0; t < T; t++) {
    const a = I[t * 3], b = I[t * 3 + 1];
    el += Math.hypot(P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]);
  }
  el = el / Math.max(1, T);
  const boxes = new Float32Array(T * 6);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const a = P[I[t * 3] * 3 + k], b = P[I[t * 3 + 1] * 3 + k], c = P[I[t * 3 + 2] * 3 + k];
      boxes[t * 6 + k] = Math.min(a, b, c); boxes[t * 6 + 3 + k] = Math.max(a, b, c);
    }
  }
  return new BoxGrid(boxes, T, Math.max(el * 1.5, 1e-5));
}

function closestOnTri(P, I, t, px, py, pz, out) {
  const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
  const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
  const abx = P[b * 3] - ax, aby = P[b * 3 + 1] - ay, abz = P[b * 3 + 2] - az;
  const acx = P[c * 3] - ax, acy = P[c * 3 + 1] - ay, acz = P[c * 3 + 2] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let u, v; // weights of b, c
  if (d1 <= 0 && d2 <= 0) { u = 0; v = 0; }
  else {
    const bpx = px - P[b * 3], bpy = py - P[b * 3 + 1], bpz = pz - P[b * 3 + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = px - P[c * 3], cpy = py - P[c * 3 + 1], cpz = pz - P[c * 3 + 2];
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) { u = 1; v = 0; }
    else if (d6 >= 0 && d5 <= d6) { u = 0; v = 1; }
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) { u = d1 / (d1 - d3); v = 0; }
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) { u = 0; v = d2 / (d2 - d6); }
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { v = (d4 - d3) / ((d4 - d3) + (d5 - d6)); u = 1 - v; }
    else { const den = 1 / (va + vb + vc); u = vb * den; v = vc * den; }
  }
  const qx = ax + abx * u + acx * v, qy = ay + aby * u + acy * v, qz = az + abz * u + acz * v;
  out[0] = u; out[1] = v;
  return (qx - px) ** 2 + (qy - py) ** 2 + (qz - pz) ** 2;
}

/** smooth surface normal at the nearest surface point to p (restricted to mesh index `mi` if >= 0); null if none near */
function surfaceNormalNear(G, tg, p, mi) {
  const inv = 1 / tg.cell;
  const ix = Math.floor(p[0] * inv), iy = Math.floor(p[1] * inv), iz = Math.floor(p[2] * inv);
  let best = Infinity, bt = -1, bu = 0, bv = 0;
  const uv = [0, 0];
  const seen = new Set();
  for (let r = 0; r <= 2 && bt < 0; r++) {
    for (let dz = -r; dz <= r; dz++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== r) continue;
      const bk = hashCell(ix + dx, iy + dy, iz + dz) & tg.mask;
      if (seen.has(bk)) continue;
      seen.add(bk);
      for (let j = tg.start[bk]; j < tg.start[bk + 1]; j++) {
        const t = tg.items[j];
        if (mi >= 0 && G.triMesh[t] !== mi) continue;
        const d = closestOnTri(G.pos, G.idx, t, p[0], p[1], p[2], uv);
        if (d < best) { best = d; bt = t; bu = uv[0]; bv = uv[1]; }
      }
    }
  }
  if (bt < 0) return null;
  const a = G.idx[bt * 3], b = G.idx[bt * 3 + 1], c = G.idx[bt * 3 + 2], w = 1 - bu - bv;
  const n = [0, 1, 2].map((k) => G.nrm[a * 3 + k] * w + G.nrm[b * 3 + k] * bu + G.nrm[c * 3 + k] * bv);
  const l = Math.hypot(...n) || 1;
  return { n: n.map((x) => x / l), dist: Math.sqrt(best) };
}

function touchSeed(tu, i) {
  const key = tu.id != null ? 'id:' + String(tu.id) : 'pts:' + JSON.stringify(tu.points && tu.points.slice(0, 4)) + ':' + i;
  return hashString(key) & 0x3fffffff;
}

/**
 * Composite touch-ups onto the flipped RGBA image (only chart texels). Each texel: nearest point on
 * each touch-up's polyline (3D) -> same ribbon() profile as the procedural strokes; linear-light
 * blend towards colour * AO factor * bristle value. Untouched texels keep their bytes exactly.
 */
function applyTouchups(img, G, R, S, touchups, brush, aoStrength, H = null) {
  const cache = getCacheFor(G);
  if (!cache.tgrid) cache.tgrid = triangleGrid(G);
  const wantH = !!H;
  RIB.tpm = texelDensity(G, S);   // the fan brush's track count depends on it, relief or not
  const box = { changed: false, x0: S, y0: S, x1: -1, y1: -1 };
  const tg = cache.tgrid;
  // build segments: [p0, p1, n, s0, s1, touchIndex, flags]
  const segList = [];
  const info = [];
  let maxR = 0;
  touchups.forEach((tu, i) => {
    if (!tu || !Array.isArray(tu.points) || !tu.points.length) return;
    const radius = Number(tu.radius);
    const opacity = Math.min(1, Math.max(0, Number(tu.opacity ?? 1)));
    if (!(radius > 0) || !Number.isFinite(radius) || !(opacity > 0)) return;
    let rgb;
    try { rgb = hexToRgb(typeof tu.color === 'string' ? tu.color : '#ffffff'); } catch { rgb = [1, 1, 1]; }
    if (!rgb || rgb.some((v) => !Number.isFinite(v))) rgb = [1, 1, 1];
    let mi = -1;
    // group = the output mesh the stroke is kept on. When that mesh is gone (its group was
    // un-isolated and now fuses into another mesh, or renamed) the stroke paints unrestricted
    // instead of vanishing.
    if (tu.group != null) mi = G.meshNames.indexOf(String(tu.group));
    const pts = tu.points.filter((p) => Array.isArray(p) && p.length >= 3 && p.every((v) => Number.isFinite(Number(v)))).map((p) => [Number(p[0]), Number(p[1]), Number(p[2])]);
    if (!pts.length) return;
    // drop repeated points
    const q = [pts[0]];
    for (let k = 1; k < pts.length; k++) if (Math.hypot(pts[k][0] - q[q.length - 1][0], pts[k][1] - q[q.length - 1][1], pts[k][2] - q[q.length - 1][2]) > radius * 1e-3) q.push(pts[k]);
    const nrm = q.map((p) => surfaceNormalNear(G, tg, p, mi));
    const ti = info.length;
    const arc = [0];
    for (let k = 1; k < q.length; k++) arc.push(arc[k - 1] + Math.hypot(q[k][0] - q[k - 1][0], q[k][1] - q[k - 1][1], q[k][2] - q[k - 1][2]));
    const len = q.length > 1 ? arc[arc.length - 1] : 0;
    info.push({ radius, opacity, lin: toLin(rgb), mi, len, seed: touchSeed(tu, i) });
    if (radius > maxR) maxR = radius;
    if (q.length === 1) {
      const n = nrm[0] ? nrm[0].n : [0, 0, 0];
      segList.push(...q[0], ...q[0], ...n, 0, 0, ti, 3);
      return;
    }
    for (let k = 0; k + 1 < q.length; k++) {
      const na = nrm[k] ? nrm[k].n : null, nb = nrm[k + 1] ? nrm[k + 1].n : null;
      let n = na && nb ? [na[0] + nb[0], na[1] + nb[1], na[2] + nb[2]] : na || nb || [0, 0, 0];
      const nl = Math.hypot(...n); n = nl > 1e-9 ? n.map((x) => x / nl) : [0, 0, 0];
      const flags = (k === 0 ? 1 : 0) | (k + 2 === q.length ? 2 : 0);
      segList.push(...q[k], ...q[k + 1], ...n, arc[k], arc[k + 1], ti, flags);
    }
  });
  const NG = segList.length / SEGF;
  if (!NG) return box;
  const segs = Float32Array.from(segList);
  const boxes = new Float32Array(NG * 6);
  const bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < NG; i++) {
    const b = i * SEGF, r = info[segs[b + 11]].radius;
    for (let k = 0; k < 3; k++) {
      const lo = Math.min(segs[b + k], segs[b + 3 + k]) - r, hi = Math.max(segs[b + k], segs[b + 3 + k]) + r;
      boxes[i * 6 + k] = lo; boxes[i * 6 + 3 + k] = hi;
      if (lo < bmin[k]) bmin[k] = lo; if (hi > bmax[k]) bmax[k] = hi;
    }
  }
  const grid = new BoxGrid(boxes, NG, Math.max(maxR, 1e-5));
  const invCell = 1 / grid.cell;
  const { tri, b1, b2 } = R;
  const P = G.pos, NR = G.nrm, I = G.idx, AO = G.ao, AOC = G.aoc;
  const D = img.data;
  const L8 = lin8(), lut = srgbLut();
  const { taper, dry, contrast } = brush;
  const shape = brush.shape ?? 0, round = brush.round ?? ROUND0, angle = brush.angle ?? 0;
  for (let y = 0; y < S; y++) {
    const row = (S - 1 - y) * S;
    for (let x = 0; x < S; x++) {
      const ti = y * S + x;
      const t = tri[ti];
      if (t < 0) continue;
      const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
      const u = b1[ti], v = b2[ti], w = 1 - u - v;
      const px = P[a * 3] * w + P[b * 3] * u + P[c * 3] * v;
      if (px < bmin[0] || px > bmax[0]) continue;
      const py = P[a * 3 + 1] * w + P[b * 3 + 1] * u + P[c * 3 + 1] * v;
      if (py < bmin[1] || py > bmax[1]) continue;
      const pz = P[a * 3 + 2] * w + P[b * 3 + 2] * u + P[c * 3 + 2] * v;
      if (pz < bmin[2] || pz > bmax[2]) continue;
      const bk = hashCell(Math.floor(px * invCell), Math.floor(py * invCell), Math.floor(pz * invCell)) & grid.mask;
      if (grid.start[bk] === grid.start[bk + 1]) continue;
      let nx = NR[a * 3] * w + NR[b * 3] * u + NR[c * 3] * v;
      let ny = NR[a * 3 + 1] * w + NR[b * 3 + 1] * u + NR[c * 3 + 1] * v;
      let nz = NR[a * 3 + 2] * w + NR[b * 3 + 2] * u + NR[c * 3 + 2] * v;
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1; nx /= nl; ny /= nl; nz /= nl;
      const mesh = G.triMesh[t];
      const di = (row + x) * 4;
      let r0 = 0, r1 = 0, r2 = 0, loaded = false, hcur = 0, hl = false;
      let cur = -1, bestD = Infinity, bAcross = 0, bS = 0, bNd = 0;
      const gs = grid.start[bk], ge = grid.start[bk + 1];
      for (let j = gs; j <= ge; j++) {
        const g = j < ge ? grid.items[j] : -1;
        const st = g >= 0 ? segs[g * SEGF + 11] : -2;
        if (st !== cur) {
          if (cur >= 0 && bestD < Infinity) {
            const tu = info[cur];
            const al0 = ribbon(bAcross, bS, tu.len, tu.radius, tu.seed, taper, dry, contrast, wantH, shape, round, angle);
            const opac = tu.opacity * smoothstep(0.2, 0.5, bNd);
            const alpha = al0 * opac;
            if (wantH) {
              const hc = RIB.h * opac;
              if (hc > 1e-5) {
                if (!hl) { hcur = H[ti]; hl = true; }
                // Math.fround after every touch-up: one call or one call per touch-up give identical heights
                hcur = Math.fround(hcur * (1 - 0.4 * Math.min(1, hc)) + hc * tu.radius * RELIEF_K);
              }
            }
            if (alpha > 0.002) {
              if (!loaded) { r0 = L8[D[di]]; r1 = L8[D[di + 1]]; r2 = L8[D[di + 2]]; loaded = true; }
              const f = (aoStrength > 0 && !AOC ? AO[a] * w + AO[b] * u + AO[c] * v : 1) * RIB.vm;
              let f0 = f, f1 = f, f2 = f;
              if (aoStrength > 0 && AOC) {
                f0 = f * (AOC[a * 3] * w + AOC[b * 3] * u + AOC[c * 3] * v);
                f1 = f * (AOC[a * 3 + 1] * w + AOC[b * 3 + 1] * u + AOC[c * 3 + 1] * v);
                f2 = f * (AOC[a * 3 + 2] * w + AOC[b * 3 + 2] * u + AOC[c * 3 + 2] * v);
              }
              r0 += (tu.lin[0] * f0 - r0) * alpha; r1 += (tu.lin[1] * f1 - r1) * alpha; r2 += (tu.lin[2] * f2 - r2) * alpha;
              // back through 8 bits after every touch-up: applying them in one call or one per call
              // (the editor's fast path) gives identical bytes
              r0 = L8[lut[Math.max(0, Math.min(4096, Math.round(r0 * 4096)))]];
              r1 = L8[lut[Math.max(0, Math.min(4096, Math.round(r1 * 4096)))]];
              r2 = L8[lut[Math.max(0, Math.min(4096, Math.round(r2 * 4096)))]];
            }
          }
          if (g < 0) break;
          cur = st; bestD = Infinity;
        }
        const tu = info[st];
        if (tu.mi >= 0 && tu.mi !== mesh) continue;
        const gb = g * SEGF;
        const ax = segs[gb], ay = segs[gb + 1], az = segs[gb + 2];
        const dx = segs[gb + 3] - ax, dy = segs[gb + 4] - ay, dz = segs[gb + 5] - az;
        const wx = px - ax, wy = py - ay, wz = pz - az;
        const l2 = dx * dx + dy * dy + dz * dz;
        let tp = l2 > 1e-20 ? (wx * dx + wy * dy + wz * dz) / l2 : 0;
        const fl = segs[gb + 12];
        if (tp < 0 && !(fl & 1)) tp = 0;
        if (tp > 1 && !(fl & 2)) tp = 1;
        const rx = wx - dx * tp, ry = wy - dy * tp, rz = wz - dz * tp;
        const d3 = rx * rx + ry * ry + rz * rz;
        // strictly within `radius` of the polyline in 3D (end caps included)
        const tq = tp < 0 ? 0 : tp > 1 ? 1 : tp;
        const ex = wx - dx * tq, ey = wy - dy * tq, ez = wz - dz * tq;
        if (ex * ex + ey * ey + ez * ez >= tu.radius * tu.radius) continue;
        if (d3 >= bestD) continue;
        const snx = segs[gb + 6], sny = segs[gb + 7], snz = segs[gb + 8];
        const nd = nx * snx + ny * sny + nz * snz;
        if (nd < 0.2) continue; // back faces / thin parts: the normal must face the stroke side
        const h = rx * snx + ry * sny + rz * snz;
        const qx = rx - snx * h, qy = ry - sny * h, qz = rz - snz * h;
        const sxv = sny * dz - snz * dy, syv = snz * dx - snx * dz, szv = snx * dy - sny * dx;
        const dist = Math.sqrt(qx * qx + qy * qy + qz * qz);
        bestD = d3;
        bAcross = (qx * sxv + qy * syv + qz * szv) < 0 ? -dist : dist;
        bS = l2 > 1e-20 ? segs[gb + 9] + (segs[gb + 10] - segs[gb + 9]) * tp : 0;
        if (tu.len <= 0) bAcross = Math.sqrt(d3);
        bNd = nd;
      }
      if (loaded) {
        D[di] = lut[Math.max(0, Math.min(4096, Math.round(r0 * 4096)))];
        D[di + 1] = lut[Math.max(0, Math.min(4096, Math.round(r1 * 4096)))];
        D[di + 2] = lut[Math.max(0, Math.min(4096, Math.round(r2 * 4096)))];
        box.changed = true;
      }
      if (hl) {
        H[ti] = hcur;
        if (x < box.x0) box.x0 = x; if (x > box.x1) box.x1 = x; if (y < box.y0) box.y0 = y; if (y > box.y1) box.y1 = y;
      }
    }
  }
  return box;
}

/** texels per metre of the atlas (same formula as the stroke generator) */
function texelDensity(G, S) {
  const c = getCacheFor(G);
  if (c.densS === S) return c.dens;
  let worldArea = 0, uvArea = 0;
  for (let t = 0; t < G.T; t++) {
    const a = G.idx[t * 3], b = G.idx[t * 3 + 1], cc = G.idx[t * 3 + 2];
    const n = triNormal(G.pos, a, b, cc, false);
    const ar = 0.5 * Math.hypot(n[0], n[1], n[2]);
    worldArea += Number.isFinite(ar) ? ar : 0;
    uvArea += 0.5 * Math.abs((G.uv[b * 2] - G.uv[a * 2]) * (G.uv[cc * 2 + 1] - G.uv[a * 2 + 1]) - (G.uv[b * 2 + 1] - G.uv[a * 2 + 1]) * (G.uv[cc * 2] - G.uv[a * 2]));
  }
  c.dens = Math.sqrt((Math.max(uvArea, 1e-9) * S * S) / Math.max(worldArea, 1e-9)); c.densS = S;
  return c.dens;
}

function refreshAO(G) {
  const ao = new Float32Array(G.V).fill(1);
  let has = false;
  G.used.forEach((m, k) => {
    const nv = (m.positions.length / 3) | 0, vo = G.vOff[k];
    if (!m.ao || m.ao.length < nv) return;
    has = true;
    for (let i = 0; i < nv; i++) { const a = Number(m.ao[i]); ao[vo + i] = Number.isFinite(a) ? Math.min(1, Math.max(0, a)) : 1; }
  });
  G.ao = ao; G.hasAO = has;
  refreshAOColor(G);
}

function getCacheFor(G) {
  if (!G._touchCache) Object.defineProperty(G, '_touchCache', { value: { tgrid: null }, enumerable: false });
  return G._touchCache;
}

/**
 * Apply hand-painted touch-ups onto an already baked image (mutates and returns `image`).
 * Identical to what bakeTexture produces with these touch-ups appended to thing.touchups, provided
 * the same meshes / size are used:
 *   - touch-ups are composited onto the 8-bit chart texels exactly as the full bake does, then the
 *     chart padding is re-dilated;
 *   - AO: touch-up colours are multiplied by the texel's AO factor (= AO applied last). Whether AO
 *     is on comes from options.ao (thing.settings.ao: uses .intoTexture) if given, otherwise from the
 *     image's paintMeta (set by bakeTexture), otherwise off;
 *   - brush look (taper, dry, contrast) comes from options.paint (thing.settings.paint) if
 *     given, otherwise from image.paintMeta, otherwise defaults;
 *   - each touch-up's bristle pattern is seeded from its id (rng is accepted but not needed), so a
 *     stroke looks the same whether it is applied now or in a later full rebuild.
 * The UV rasterisation is cached per meshes array, so repeated calls cost ~ one texture pass.
 */
export function paintTouchups(image, meshes, touchups, options = {}) {
  if (!image || !image.data || !Array.isArray(touchups) || !touchups.length) return image;
  const S = Math.round(options.size ?? image.width);
  if (!(S > 0) || image.width !== S || image.height !== S || image.data.length < S * S * 4) return image;
  let entry = getCache(meshes, S);
  let G, R;
  if (entry) {
    ({ G, R } = entry);
    // the AO attribute may have been added / recomputed on the same mesh objects since the bake
    refreshAO(G);
  } else {
    G = gather(meshes, null);
    if (G.T === 0) return image;
    R = rasterise(G, S);
    setCache(meshes, S, G, R);
  }
  const meta = image.paintMeta || null;
  let aoStrength;
  if (options.ao && typeof options.ao === 'object') aoStrength = options.ao.intoTexture ? 1 : 0;
  else aoStrength = meta ? meta.aoStrength : 0;
  if (!G.hasAO) aoStrength = 0;
  let brush = meta ? meta.brush : { ...TOUCH_BRUSH };
  if (options.paint && typeof options.paint === 'object') brush = touchBrush(resolveOptions({ settings: { paint: options.paint } }));
  // relief / normal map: only when the image carries them (bakeTexture with normalStrength > 0)
  const nm = image.normalMap;
  const H = nm && nm.data && nm.width === S && nm.height === S && meta && meta.relief && meta.relief.length === S * S ? meta.relief : null;
  const box = applyTouchups(image, G, R, S, touchups, brush, aoStrength, H);
  if (box.changed) dilateImage(image, R.tri, S);
  if (H && box.x1 >= 0) {
    // normals depend on the relief of the texel and its 4 neighbours -> recompute the touched box + 1
    // (+ the blur reach when the relief is softened: the softened field is updated over the box + reach first)
    const strength = meta.normalStrength ?? DEFAULT_PAINT.normalStrength;
    const ND = normalDataFor(G, S);
    let Hn = H, r = 1;
    if (meta.soft && meta.reliefSoft && meta.reliefSoft.length === S * S) {
      const RM = softReach(meta.soft);
      softenRelief(H, chartIds(R.tri, ND.chart, S), S, meta.soft, meta.reliefSoft, box.x0 - RM, box.y0 - RM, box.x1 + RM, box.y1 + RM);
      Hn = meta.reliefSoft; r = RM + 1;
    }
    normalsRect(G, R, ND, Hn, strength, S, nm.data, box.x0 - r, box.y0 - r, box.x1 + r, box.y1 + r);
    dilateData(nm.data, R.tri, S, NFLAT);
  }
  return image;
}

/**
 * The procedural main-stroke paths a bake would trace (same seed handling as bakeTexture).
 * -> [{ points: Float32Array xyz..., length (m, along the polyline), target (requested length), kind }]
 */
export function traceStrokePaths(meshes, thing, options = {}) {
  const S = Math.max(8, Math.round(options.size ?? 1024));
  const o = resolveOptions(thing);
  const rng = options.rng instanceof RNG ? options.rng : new RNG(options.rng ?? (thing && thing.seed) ?? 1);
  const seeds = Array.from({ length: 12 }, () => rng.int(1, 2147483646));
  const G = gather(meshes, thing);
  if (G.T === 0) return [];
  const bnd = bounds(G);
  const curv = vertexCurvature(G, bnd.diag);
  const RS = buildRuleState(G, thing, o, seeds, curv, bnd);
  return makeStrokes(G, o, seeds, S, curv, true, options.max ?? Infinity, RS).paths;
}

/**
 * Per-vertex paint-rule driver fields (for previews / debugging), the same values a bake uses.
 * -> Array (same order as meshes; null for meshes without positions/indices) of
 *    { curvature, normalUp, normalFront, normalSide, ao, height, noise } each Float32Array(V).
 * Meshes do not need UVs. The noise driver is seeded from thing.seed like bakeTexture's default rng.
 */
export function evalPaintDrivers(meshes, thing, options = {}) {
  const list = Array.isArray(meshes) ? meshes : [];
  const G = gather(list, thing, true);
  const out = list.map(() => null);
  if (G.V === 0) return out;
  const rng = options.rng instanceof RNG ? options.rng : new RNG(options.rng ?? (thing && thing.seed) ?? 1);
  const seed0 = rng.int(1, 2147483646);
  const bnd = bounds(G);
  const curv = vertexCurvature(G, bnd.diag);
  const F = computeDriverFields(G, curv, { diag: bnd.diag, bmin: bnd.bmin, bmax: bnd.bmax, seed: ((seed0 ^ 0x2545f491) >>> 0) || 1 });
  G.used.forEach((m, k) => {
    const i = list.indexOf(m), nv = (m.positions.length / 3) | 0, vo = G.vOff[k];
    const r = {};
    for (const d of PAINT_RULE_DRIVERS) r[d] = F[d].slice(vo, vo + nv);
    out[i] = r;
  });
  return out;
}
