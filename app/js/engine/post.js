/* Tileable Art: post-processing (supersample resolve, colour adjustments, blurred layer, levels, derived maps)
   and the viewport shader. */

/** How strongly height turns into slope: normal = normalize(-dh/duv * bump * BUMP_SCALE, 1). */
export const BUMP_SCALE = 0.02;

/** Noise of one 8-bit step, different in every pixel: hides the banding of smooth gradients. */
const DITHER_GLSL = `
float dither(vec2 p) {
  uvec2 q = uvec2(ivec2(p));
  uint h = q.x * 0x9e3779b9U ^ (q.y * 0x85ebca6bU + 0xc2b2ae35U);
  h ^= h >> 16; h *= 0x7feb352dU; h ^= h >> 15; h *= 0x846ca68bU; h ^= h >> 16;
  return float(h >> 8) * (1.0 / 16777216.0) - 0.5;
}`;

export const POST_FS = `#version 300 es
precision highp float;
in vec2 vPos;
out vec4 o;
uniform sampler2D uColor;
uniform sampler2D uHeight;
uniform sampler2D uBlur;   // blurred copy of the whole tile, repeating (see BLUR_FS); only read when uBlurMix > 0
uniform vec2 uGenSize;     // generator buffer size in pixels
uniform vec2 uOutSize;     // size of the rectangle being written, in output pixels
uniform vec2 uOrigin;      // position of that rectangle inside the whole image, in output pixels
uniform float uSS;         // supersampling factor (1, 2 or 4)
uniform float uPad;        // padding around the rectangle, in output pixels
uniform float uTexel;      // 1 / full output resolution
uniform int uMap;          // 0 colour, 1 normal, 2 height, 3 lit preview
uniform float uBrightness, uContrast, uSaturation, uHue;
uniform float uBump, uRelief, uInvertH, uFlipG, uDither, uBumpScale;
uniform float uBase;       // 1 = write the colour as it is before the blurred layer, levels and dither (the picture to blur)
uniform float uBlurMix;    // how much of the blurred layer goes over the sharp picture; 0 = none
uniform int uBlurMode;     // 0 normal, 1 screen, 2 multiply, 3 overlay, 4 sharpen, 5 even out
uniform float uLevels;     // 1 = apply uLevel
uniform vec3 uLevel;       // black point, 1 / (white point - black point), 1 / midtone gamma

vec4 fetch4(sampler2D t, vec2 px) {
  vec2 g = (px + uPad) * uSS;
  vec2 i = 1.0 / uGenSize;
  if (uSS > 3.5) {
    return 0.25 * (texture(t, (g + vec2(-1.0, -1.0)) * i) + texture(t, (g + vec2(1.0, -1.0)) * i)
                 + texture(t, (g + vec2(-1.0, 1.0)) * i) + texture(t, (g + vec2(1.0, 1.0)) * i));
  }
  return texture(t, g * i);
}
float fetchH(vec2 px) { return fetch4(uHeight, px).r; }
${DITHER_GLSL}

void main() {
  vec2 px = vPos * uOutSize;
  vec3 c = fetch4(uColor, px).rgb;
  float h = fetchH(px);
  float hs = uInvertH > 0.5 ? -1.0 : 1.0;

  vec3 n = vec3(0.0, 0.0, 1.0);
  if (uMap != 0 || uRelief > 0.0) {
    float tl = fetchH(px + vec2(-1.0, 1.0)), tc = fetchH(px + vec2(0.0, 1.0)), tr = fetchH(px + vec2(1.0, 1.0));
    float ml = fetchH(px + vec2(-1.0, 0.0)), mr = fetchH(px + vec2(1.0, 0.0));
    float bl = fetchH(px + vec2(-1.0, -1.0)), bc = fetchH(px + vec2(0.0, -1.0)), br = fetchH(px + vec2(1.0, -1.0));
    vec2 grad = vec2((tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl), (tl + 2.0 * tc + tr) - (bl + 2.0 * bc + br)) * 0.125;
    vec2 slope = hs * grad / uTexel;
    n = normalize(vec3(-slope * uBump * uBumpScale, 1.0));
  }

  c = (c - 0.5) * uContrast + 0.5 + uBrightness;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, uSaturation);
  if (abs(uHue) > 0.0005) {
    const vec3 k = vec3(0.57735);
    float a = uHue * 6.2831853, ca = cos(a), sa = sin(a);
    c = c * ca + cross(k, c) * sa + k * dot(k, c) * (1.0 - ca);
  }

  const vec3 L = vec3(-0.4472, 0.5963, 0.6667);   // light from the top left
  if (uRelief > 0.0) {
    float lit = dot(n, L) / L.z;
    c *= mix(1.0, clamp(lit, 0.0, 2.2), uRelief);
  }

  if (uBase > 0.5) { o = vec4(clamp(c, 0.0, 1.0), 1.0); return; }

  if (uBlurMix > 0.0) {
    // The layer covers exactly one tile and repeats, so it is read at this pixel's place on the tile.
    vec2 uv = (px + uOrigin) * uTexel;
    vec3 b = textureLod(uBlur, uv, 0.0).rgb;
    c = clamp(c, 0.0, 1.0);
    vec3 r = b;
    if (uBlurMode == 1) r = 1.0 - (1.0 - c) * (1.0 - b);
    else if (uBlurMode == 2) r = c * b;
    else if (uBlurMode == 3) r = mix(2.0 * c * b, 1.0 - 2.0 * (1.0 - c) * (1.0 - b), step(0.5, c));
    else if (uBlurMode == 4) r = c + (c - b) * 2.0;
    else if (uBlurMode == 5) r = c - b + textureLod(uBlur, uv, 20.0).rgb;      // the last mip level is the average colour
    c = mix(c, r, uBlurMix);
  }
  if (uLevels > 0.5) {
    c = clamp((c - uLevel.x) * uLevel.y, 0.0, 1.0);
    c = pow(c, vec3(uLevel.z));
  }

  vec3 outc;
  if (uMap == 1) {
    vec3 nn = n;
    if (uFlipG > 0.5) nn.y = -nn.y;
    outc = nn * 0.5 + 0.5;
  } else if (uMap == 2) {
    float hh = hs > 0.0 ? h : 1.0 - h;
    outc = vec3(hh);
  } else if (uMap == 3) {
    float diff = max(dot(n, L), 0.0);
    vec3 hv = normalize(L + vec3(0.0, 0.0, 1.0));
    float spec = pow(max(dot(n, hv), 0.0), 48.0) * 0.25;
    outc = c * (0.25 + 1.05 * diff) + spec;
  } else {
    outc = c;
  }
  outc += uDither * dither(px + uOrigin) / 255.0;
  o = vec4(clamp(outc, 0.0, 1.0), 1.0);
}`;

/**
 * One direction of a Gaussian blur. The texture being blurred repeats, so the blur runs straight across the
 * edges of the tile and cannot leave a seam. Neighbours are read two at a time with one bilinear fetch each.
 */
export const BLUR_FS = `#version 300 es
precision highp float;
in vec2 vPos;
out vec4 o;
uniform sampler2D uTex;
uniform float uLod;        // mip level of uTex to read: the picture is reduced on the way in
uniform vec2 uStep;        // one output pixel along the blur direction, in texture coordinates
uniform float uSigma;      // standard deviation of the blur, in output pixels
uniform int uPairs;        // pairs of neighbours on each side
uniform float uDither;
${DITHER_GLSL}
void main() {
  vec3 sum = textureLod(uTex, vPos, uLod).rgb;
  float total = 1.0;
  float k = 0.5 / max(uSigma * uSigma, 1e-6);
  for (int i = 0; i < uPairs; i++) {
    float a = float(2 * i + 1), b = a + 1.0;
    float wa = exp(-a * a * k), wb = exp(-b * b * k);
    float w = wa + wb;
    float off = (a * wa + b * wb) / max(w, 1e-30);
    sum += w * (textureLod(uTex, vPos + uStep * off, uLod).rgb + textureLod(uTex, vPos - uStep * off, uLod).rgb);
    total += 2.0 * w;
  }
  o = vec4(sum / total + uDither * dither(gl_FragCoord.xy) / 255.0, 1.0);
}`;

/** Same maths as POST_FS but writes raw height as float (for 16-bit height export). */
export const HEIGHT_FS = `#version 300 es
precision highp float;
in vec2 vPos;
out vec4 o;
uniform sampler2D uHeight;
uniform vec2 uGenSize;
uniform vec2 uOutSize;
uniform float uSS;
uniform float uPad;
uniform float uInvertH;
void main() {
  vec2 px = vPos * uOutSize;
  vec2 g = (px + uPad) * uSS;
  vec2 i = 1.0 / uGenSize;
  float h;
  if (uSS > 3.5) {
    h = 0.25 * (texture(uHeight, (g + vec2(-1.0, -1.0)) * i).r + texture(uHeight, (g + vec2(1.0, -1.0)) * i).r
              + texture(uHeight, (g + vec2(-1.0, 1.0)) * i).r + texture(uHeight, (g + vec2(1.0, 1.0)) * i).r);
  } else {
    h = texture(uHeight, g * i).r;
  }
  if (uInvertH > 0.5) h = 1.0 - h;
  o = vec4(clamp(h, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

/** Viewport: shows the rendered tile repeating forever, with pan and zoom. */
export const DISPLAY_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uCanvas;     // canvas size in device pixels
uniform vec2 uCenter;     // tile coordinate at the canvas centre
uniform float uTilePx;    // on-screen size of one tile in device pixels
uniform int uMode;        // 0 tiled, 1 single tile
uniform float uOutline;   // 0..1 opacity of the tile outline
uniform vec3 uBg;
uniform float uEmpty;     // 1 = nothing rendered yet
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * uCanvas) / uTilePx + uCenter;
  vec3 c = uEmpty > 0.5 ? uBg : texture(uTex, uv).rgb;
  if (uMode == 1) {
    vec2 d = abs(uv - 0.5) - 0.5;
    float outside = max(d.x, d.y) * uTilePx;
    c = mix(c, uBg, clamp(outside + 0.5, 0.0, 1.0));
  }
  if (uOutline > 0.0) {
    vec2 e = abs(fract(uv + 0.5) - 0.5) * uTilePx;      // distance in pixels to the nearest tile border
    float line = 1.0 - smoothstep(0.6, 1.6, min(e.x, e.y));
    vec2 cell = floor(gl_FragCoord.xy / 4.0);
    float dash = mod(cell.x + cell.y, 2.0);
    c = mix(c, mix(vec3(0.0), vec3(1.0), dash), line * uOutline);
  }
  o = vec4(c, 1.0);
}`;
