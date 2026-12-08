/* Tileable Art: Edge Blend.
 *
 * For pictures whose overall layout should survive (a wall, fabric, a painting). The tile shows a square crop
 * of the image; the seams are hidden by blending in shifted copies of the same crop near the tile edges.
 *
 * Why it is always seamless: every copy is the crop wrapped around the tile at its own offset, so it has a
 * seam on two lines of the tile. Each copy's weight is zero on its own two lines, the weights always add up
 * to one, and so no seam ever reaches the picture.
 *
 *   Cross-fade   three copies shifted by half a tile (sideways, up, both). Next to the left and right edges
 *                the sideways copy takes over, next to the top and bottom edges the upward copy, and in the
 *                corners the diagonal one. A copy shifted sideways still lines up row by row with the
 *                picture, which is what keeps bricks, boards and horizons continuous.
 *   Noise blend  two to four copies at scattered offsets fill the edge band as organic patches chosen by a
 *                tileable noise.
 *
 * Three things keep the blend zone from showing:
 *   - the picture is split into broad lighting (a high mip level) and detail. Lighting is blended across a
 *     wide area, detail across the narrow band (a two-band version of multi-resolution blending);
 *   - in the band, the copy with the brighter local detail wins ("Edge sharpness"), so features stay whole
 *     instead of ghosting. The comparison uses a small pre-blurred "feature map" of the image, read with
 *     exact interpolation, so the decision is the same in every render window;
 *   - picking the brighter of two things makes the band brighter on average. The expected gain is known
 *     (it is measured on the image) and taken out again; what is still mixed gets its contrast restored.
 */
import { defineShaderGenerator } from '../engine/shadergen.js';
import { Target, VS_FULLSCREEN, drawFullscreen } from '../engine/gl.js';
import { mulberry32 } from '../engine/util.js';

const MAX_COPIES = 4;
const FEATURE_MAX = 512;       // longest side of the feature map
const FEATURE_SIGMA = 2.5;     // its blur, in its own texels

/** Offsets of the shifted copies used by the noise blend: distinct in x and in y, well away from 0. */
function copyOffsets(seed, copies) {
  const n = Math.max(2, Math.min(MAX_COPIES, Math.round(copies)));
  const rnd = mulberry32((seed | 0) * 2654435761 + n * 97 + 13);
  const shift = 1 + Math.floor(rnd() * (n - 1));      // rotate the rows so x and y never pair up on the diagonal
  const flip = rnd() < 0.5;
  const jitter = 0.22 / (n + 1);
  const out = new Float32Array(MAX_COPIES * 2);
  for (let i = 0; i < n; i++) {
    let j = 1 + (i + shift) % n;
    if (flip) j = n + 1 - j;
    out[i * 2] = (i + 1) / (n + 1) + (rnd() * 2 - 1) * jitter;
    out[i * 2 + 1] = j / (n + 1) + (rnd() * 2 - 1) * jitter;
  }
  return out;
}

/** Mip levels and feature-map size for the current image and zoom. */
function scales(src, params) {
  const short = Math.min(src.width, src.height), long = Math.max(src.width, src.height);
  const texels = short / Math.max(1, params.zoom);                 // source pixels across the crop
  const maxLod = Math.floor(Math.log2(Math.max(2, long)));
  const lowLod = Math.min(Math.max(1, maxLod - 2), Math.max(1, Math.log2(texels / 8)));
  // Feature map: blurred by about 1.4% of the tile, so whole pebbles / bricks / blades are compared, not grain.
  const rel = 0.014;
  const featLong = Math.max(48, Math.min(FEATURE_MAX, long, Math.round(long / (rel / FEATURE_SIGMA * texels))));
  const k = featLong / long;
  return {
    lowLod,
    fw: Math.max(8, Math.round(src.width * k)),
    fh: Math.max(8, Math.round(src.height * k)),
    featLod: Math.max(0, Math.log2(long / featLong)),
  };
}

// Feature map = luminance blurred a little, minus the broad lighting. Stored as 16 bits in two channels.
const FS_FEATURE = `#version 300 es
precision highp float;
in vec2 vPos;
out vec4 o;
uniform sampler2D uSource;
uniform vec2 uTexel;      // one texel of the feature map, in source uv
uniform float uLod;       // source mip level whose texels match the feature map's
uniform float uLowLod;    // source mip level that holds only the broad lighting
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  float acc = 0.0, wsum = 0.0;
  for (int j = -6; j <= 6; j++) {
    for (int i = -6; i <= 6; i++) {
      float w = exp(-0.08 * float(i * i + j * j));                 // Gaussian, sigma 2.5 texels
      acc += w * lum(textureLod(uSource, vPos + vec2(float(i), float(j)) * uTexel, uLod).rgb);
      wsum += w;
    }
  }
  float f = acc / wsum - lum(textureLod(uSource, vPos, uLowLod).rgb);
  float v = clamp(f * 2.0 + 0.5, 0.0, 1.0) * 255.0;
  float hi = min(floor(v), 254.0);
  o = vec4(hi / 255.0, v - hi, 0.0, 1.0);
}`;

export default defineShaderGenerator({
  id: 'image-blend',
  name: 'Edge Blend',
  kind: 'image',
  description: 'Keeps your picture as it is and hides the seams by blending shifted copies of it into the edges.',
  params: [
    { type: 'group', label: 'Crop' },
    { id: 'zoom', label: 'Zoom', type: 'range', min: 1, max: 8, step: 0.01, default: 1, hint: 'How far to zoom into the image. The tile shows a square crop.' },
    { id: 'panx', label: 'Pan X', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Moves the crop sideways. Zoom in for more room.' },
    { id: 'pany', label: 'Pan Y', type: 'range', min: -1, max: 1, step: 0.01, default: 0, hint: 'Moves the crop up and down. Zoom in for more room.' },

    { type: 'group', label: 'Blend' },
    {
      id: 'method', label: 'Method', type: 'select', default: 'cross',
      options: [{ value: 'cross', label: 'Cross-fade' }, { value: 'noise', label: 'Noise blend' }],
      hint: 'Cross-fade fills the edges with copies shifted by half a tile. Noise blend fills them with irregular patches.',
    },
    { id: 'width', label: 'Blend width', type: 'range', min: 0.04, max: 0.5, step: 0.01, default: 0.2, hint: 'How far in from the tile edge the blending reaches. Everything further in is your untouched picture.' },
    {
      id: 'shape', label: 'Mask shape', type: 'select', default: 'cross',
      options: [{ value: 'cross', label: 'Soft cross' }, { value: 'round', label: 'Round' }, { value: 'diamond', label: 'Diamond' }],
      hint: 'Shape of the untouched middle: a square with straight bands around it, a circle or a diamond.',
    },
    { id: 'copies', label: 'Copies', type: 'range', min: 2, max: MAX_COPIES, step: 1, default: 3, show: p => p.method === 'noise', hint: 'How many shifted copies fill the edges.' },
    { id: 'noise', label: 'Mask noise', type: 'range', min: 0, max: 1, step: 0.01, default: 0.35, hint: 'Makes the blend boundary wavy so no straight line can show.' },
    { id: 'noisescale', label: 'Noise scale', type: 'range', min: 1, max: 16, step: 1, default: 5, hint: 'Low: large, slow waves. High: fine ones.' },

    { type: 'group', label: 'Detail' },
    { id: 'sharp', label: 'Edge sharpness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.5, hint: 'Lets the brighter detail win inside the blend so features stay crisp instead of ghosting.' },
    { id: 'tone', label: 'Lighting blend', type: 'range', min: 0, max: 1, step: 0.01, default: 0.7, hint: 'Spreads differences in overall brightness and colour over a wider area than the detail. Raise it for unevenly lit photos.' },
    { id: 'contrast', label: 'Keep contrast', type: 'toggle', default: true, hint: 'Restores the contrast that mixing two pictures would otherwise wash out.' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Edge blend', params: {} },
    { name: 'Edge blend, noisy', params: { method: 'noise', width: 0.26, noise: 0.6 } },
    { name: 'Edge blend, wide', params: { width: 0.42, noise: 0.5, noisescale: 3 } },
    { name: 'Edge blend, round', params: { shape: 'round', width: 0.3 } },
  ],

  /** Build the feature map (only when the image or the zoom changed) and measure it. */
  prepare(params, ctx, state) {
    const src = ctx.source;
    if (!src) return;
    const gl = ctx.gl;
    const sc = scales(src, params);
    const key = [src.version, sc.fw, sc.fh, sc.featLod.toFixed(3), sc.lowLod.toFixed(3)].join('|');
    if (state.key === key && state.target) return;
    if (!state.target) state.target = new Target(gl, { width: sc.fw, height: sc.fh, min: gl.NEAREST, mag: gl.NEAREST });
    const t = state.target.resize(sc.fw, sc.fh);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.colorMask(true, true, true, true);
    t.bind();
    ctx.program(VS_FULLSCREEN, FS_FEATURE, 'image-blend-features').use().set({
      uSource: src.texture, uTexel: [1 / sc.fw, 1 / sc.fh], uLod: sc.featLod, uLowLod: sc.lowLod,
    });
    drawFullscreen(gl);
    const px = new Uint8Array(sc.fw * sc.fh * 4);
    gl.readPixels(0, 0, sc.fw, sc.fh, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // Spread of the feature values, and how much brighter "the brighter of two" is on average.
    const total = sc.fw * sc.fh, step = Math.max(1, Math.floor(total / 16384));
    const vals = new Float32Array(Math.ceil(total / step));
    let n = 0, sum = 0, sum2 = 0;
    for (let i = 0; i < total; i += step) {
      const f = ((px[i * 4] + px[i * 4 + 1] / 255) / 255 - 0.5) * 0.5;
      vals[n++] = f; sum += f; sum2 += f * f;
    }
    const mean = sum / n;
    const sigma = Math.max(0.004, Math.sqrt(Math.max(0, sum2 / n - mean * mean)));
    const sorted = vals.subarray(0, n).sort();
    let emax = 0;
    for (let k = 0; k < n; k++) emax += (sorted[k] - mean) * (2 * k + 1);
    emax /= n * n;                                   // E[max of two independent picks] - mean
    state.key = key;
    state.sigma = sigma;
    state.gain = Math.max(0, emax) / 0.5642;         // 0.5642 sigma is the value for a bell curve
  },

  uniforms(params, ctx, state) {
    const src = ctx.source;
    if (!src || !state.target) return {};
    const sc = scales(src, params);
    return {
      uOff: copyOffsets(params.seed, params.copies),
      uLowLod: sc.lowLod,
      uFeat: state.target.texture,
      uFeatSize: [sc.fw, sc.fh],
      uFeatScale: 1 / state.sigma,
      uFeatGain: state.gain,
    };
  },

  dispose(state) {
    if (state.target) state.target.dispose();
    state.target = null;
    state.key = null;
  },

  glsl: /* glsl */`
    #include <fbm>
    uniform vec2 uOff[4];        // offsets of the shifted copies (noise blend)
    uniform float uLowLod;       // mip level that holds only the broad lighting
    uniform sampler2D uFeat;     // feature map: blurred luminance minus lighting, 16 bits in .rg
    uniform vec2 uFeatSize;      // its size in texels
    uniform float uFeatScale;    // 1 / standard deviation of the feature map
    uniform float uFeatGain;     // brightness gained by always picking the brighter of two (in luminance)

    const int EB_MAX = 5;        // the picture itself + up to four shifted copies
    const float EB_GUARD = 0.1;  // a shifted copy fades out this close to its own seam (tile units)

    float eb_ramp(float t) { t = clamp(t, 0.0, 1.0); return t * t * (3.0 - 2.0 * t); }

    // How much of the picture is replaced by a copy shifted sideways (.x) and by one shifted up (.y).
    // d: 0 on the centre lines, 1 on the tile edges. bw: width of the band, same units.
    // All that seamlessness needs: .x is 1 on the left/right edge and 0 on the vertical centre line,
    // .y is 1 on the top/bottom edge and 0 on the horizontal centre line.
    vec2 eb_fill(vec2 d, float bw, int shape) {
      if (shape == 0) return vec2(eb_ramp((d.x - 1.0 + bw) / bw), eb_ramp((d.y - 1.0 + bw) / bw));
      vec2 t = shape == 1 ? d * d : d;
      float rho = shape == 1 ? length(d) : d.x + d.y;
      float fill = eb_ramp((rho - 1.0 + bw) / bw);
      float tau = t.x / max(t.x + t.y, 1e-6);                  // 1 towards left/right, 0 towards top/bottom
      return fill * vec2(eb_ramp((tau - 0.15) / 0.35), eb_ramp((0.85 - tau) / 0.35));
    }

    // The feature map, interpolated in full float precision (hardware filtering rounds its weights to 1/256,
    // which a sharp decision would amplify into differences between render windows).
    float eb_texel(ivec2 p) {
      vec2 t = texelFetch(uFeat, clamp(p, ivec2(0), ivec2(uFeatSize) - 1), 0).rg;
      return (t.r * 255.0 + t.g) / 255.0;
    }
    float eb_feature(vec2 s) {
      vec2 t = s * uFeatSize - 0.5, fl = floor(t), fr = t - fl;
      ivec2 p = ivec2(fl);
      float v = mix(mix(eb_texel(p), eb_texel(p + ivec2(1, 0)), fr.x),
                    mix(eb_texel(p + ivec2(0, 1)), eb_texel(p + ivec2(1, 1)), fr.x), fr.y);
      return (v - 0.5) * 0.5 * uFeatScale;                     // in standard deviations
    }

    vec4 generate(vec2 uv) {
      // ---- the crop: a square of the image, never stretched, never leaving the image
      vec2 span = sourceScale() / u_zoom;                                  // its size in source uv
      vec2 centre = 0.5 + 0.5 * vec2(u_panx, u_pany) * max(1.0 - span, 0.0);
      vec2 gx = vec2(uPixel * span.x, 0.0), gy = vec2(0.0, uPixel * span.y); // derivatives of the unwrapped coordinate

      // ---- masks
      vec2 d = abs(2.0 * fract(uv) - 1.0);                                 // 0 centre lines .. 1 tile edges
      float F = u_noisescale;
      float wobble = u_noise > 0.0 ? fbm(uv * F, vec2(F), u_seed, 3) : 0.0;
      float bw0 = 2.0 * u_width;
      float bw = clamp(bw0 * exp2(2.2 * u_noise * wobble), 0.03, 1.0);
      vec2 f = eb_fill(d, bw, u_shape);                                    // detail: narrow, wavy
      vec2 fl = vec2(eb_ramp(d.x), eb_ramp(d.y));                          // lighting: as wide as possible
      float keep = (1.0 - f.x) * (1.0 - f.y), keepL = (1.0 - fl.x) * (1.0 - fl.y);

      vec2 off[EB_MAX];
      float w[EB_MAX], wl[EB_MAX];
      int n;
      off[0] = vec2(0.0);
      if (u_method == 0) {
        n = 4;
        off[1] = vec2(0.5, 0.0); off[2] = vec2(0.0, 0.5); off[3] = vec2(0.5); off[4] = vec2(0.0);
        w[0] = keep;  w[1] = f.x * (1.0 - f.y);   w[2] = (1.0 - f.x) * f.y;   w[3] = f.x * f.y;   w[4] = 0.0;
        wl[0] = keepL; wl[1] = fl.x * (1.0 - fl.y); wl[2] = (1.0 - fl.x) * fl.y; wl[3] = fl.x * fl.y; wl[4] = 0.0;
      } else {
        n = 1 + int(u_copies + 0.5);
        float sum = 0.0, sumL = 0.0, uncovered = 1.0;
        for (int i = 1; i < EB_MAX; i++) {
          off[i] = vec2(0.0); w[i] = 0.0; wl[i] = 0.0;
          if (i >= n) continue;
          off[i] = uOff[i - 1];
          vec2 q = fract(uv + off[i]);
          vec2 e = min(q, 1.0 - q);                                        // distance to this copy's own seams
          float g = eb_ramp(e.x / EB_GUARD) * eb_ramp(e.y / EB_GUARD);
          float pick = fbm(uv * F + 0.5, vec2(F), u_seed + 37.0 * float(i), 3);
          w[i] = g * exp(8.0 * pick); wl[i] = g;
          sum += w[i]; sumL += g; uncovered *= 1.0 - g;
        }
        // Where every shifted copy is near a seam of its own, the picture keeps the weight.
        float share = (1.0 - keep) * (1.0 - uncovered) / max(sum, 1e-9);
        float shareL = (1.0 - keepL) * (1.0 - uncovered) / max(sumL, 1e-9);
        w[0] = 1.0; wl[0] = 1.0;
        for (int i = 1; i < EB_MAX; i++) { w[i] *= share; wl[i] *= shareL; w[0] -= w[i]; wl[0] -= wl[i]; }
        w[0] = max(w[0], 0.0); wl[0] = max(wl[0], 0.0);
      }

      // ---- samples
      vec3 col[EB_MAX], low[EB_MAX];
      float feat[EB_MAX];
      float best = -1e9;
      bool blending = w[0] < 1.0 && u_sharp > 0.0;
      for (int i = 0; i < EB_MAX; i++) {
        col[i] = vec3(0.0); low[i] = vec3(0.0); feat[i] = 0.0;
        if (i >= n || w[i] + wl[i] <= 0.0) { w[i] = 0.0; wl[i] = 0.0; continue; }
        vec2 s = centre + (fract(uv + off[i]) - 0.5) * span;
        col[i] = textureGrad(uSource, s, gx, gy).rgb;
        low[i] = textureLod(uSource, s, uLowLod).rgb;
        if (blending && w[i] > 0.0) { feat[i] = eb_feature(s); best = max(best, feat[i]); }
      }
      if (!blending) best = 0.0;

      // ---- feature-aware sharpening: steeper weights, and the brighter local detail wins
      float gamma = 1.0 + 5.0 * u_sharp, kappa = 8.0 * u_sharp;
      float v[EB_MAX];
      float sv = 0.0, sa = 0.0, sl = 0.0;
      for (int i = 0; i < EB_MAX; i++) {
        v[i] = w[i] > 0.0 ? pow(w[i], gamma) : 0.0;
        w[i] = v[i] * exp(kappa * (feat[i] - best));
        sv += v[i]; sa += w[i]; sl += wl[i];
      }
      // Picking the brighter detail raises the average brightness. For two candidates with odds v_i : v_j the
      // expected gain has a closed form (logistic curve approximated by a bell-curve integral); sum the pairs.
      float gain = 0.0;
      if (blending) {
        float D = sqrt(1.0 + 0.7854 * kappa * kappa);
        for (int i = 0; i < EB_MAX; i++) for (int j = i + 1; j < EB_MAX; j++) {
          if (v[i] <= 0.0 || v[j] <= 0.0) continue;
          float x = 0.6267 * log(v[i] / v[j]) / D, pair = (v[i] + v[j]) / sv;
          gain += pair * pair * exp(-0.5 * x * x);
        }
        gain *= 0.5 * kappa / D;                                           // 2 * 0.6267 * 0.3989 = 0.5
      }

      // ---- compose: lighting with wide weights, detail with sharp ones
      vec3 tone = vec3(0.0), detail = vec3(0.0);
      float w2 = 0.0;
      for (int i = 0; i < EB_MAX; i++) {
        float a = w[i] / sa;
        tone += mix(a, wl[i] / sl, u_tone) * low[i];
        detail += a * (col[i] - low[i]);
        w2 += a * a;
      }
      detail *= mix(1.0, inversesqrt(max(w2, 1e-4)), u_contrast);
      vec3 c = tone + detail - gain * uFeatGain;
      return vec4(c, clamp(luma(c), 0.0, 1.0));
    }`,
});
