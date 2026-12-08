/* REFERENCE GENERATOR 3: an image technique as a single fragment shader.
 * kind: 'image' gives the shader uSource and friends (see the <source> chunk in engine/glsl.js).
 * Run it with:  node app/dev/shoot.mjs --mod examples/ref-image.js --image synthetic:pebbles
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';

export default defineShaderGenerator({
  id: 'ref-mirror',
  name: 'Reference: mirror',
  kind: 'image',
  description: 'Mirrors the image in both directions so opposite edges always match.',
  params: [
    { id: 'zoom', label: 'Zoom', type: 'range', min: 1, max: 6, step: 0.01, default: 1 },
  ],
  presets: [
    { name: 'Mirror', category: 'Image', params: {} },
  ],
  glsl: /* glsl */`
    vec4 generate(vec2 uv) {
      vec2 m = abs(fract(uv) * 2.0 - 1.0);                        // 1..0..1 across the tile
      vec3 c = texture(uSource, coverUv(0.5 + (m - 0.5) / u_zoom)).rgb;
      return vec4(c, luma(c));                                    // no real height: use brightness
    }`,
});
