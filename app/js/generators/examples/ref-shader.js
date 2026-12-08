/* REFERENCE GENERATOR 1: a procedural texture that is a single fragment shader.
 * Not shown on the site; it documents the pattern. Run it with:
 *   node app/dev/shoot.mjs --mod examples/ref-shader.js
 */
import { defineShaderGenerator } from '../../engine/shadergen.js';

export default defineShaderGenerator({
  id: 'ref-warped-fbm',
  name: 'Reference: warped fbm',
  kind: 'procedural',
  description: 'Fractal noise pushed around by a second noise.',
  params: [
    { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 16, step: 1, default: 4 },
    { id: 'octaves', label: 'Octaves', type: 'range', min: 1, max: 8, step: 1, default: 5 },
    { id: 'warp', label: 'Warp', type: 'range', min: 0, max: 2, step: 0.01, default: 0.6 },
    {
      id: 'style', label: 'Style', type: 'select', default: 'smooth',
      options: [{ value: 'smooth', label: 'Smooth' }, { value: 'ridged', label: 'Ridged' }],
    },
    { id: 'colors', label: 'Colours', type: 'gradient', default: [[0, '#16213e'], [0.55, '#b8c6db'], [1, '#ffffff']] },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Clouds', category: 'Abstract', params: {} },
    { name: 'Ridges', category: 'Abstract', params: { style: 'ridged', warp: 0.25, colors: [[0, '#1a0f0a'], [0.5, '#a0522d'], [1, '#ffe0b5']] } },
  ],
  glsl: /* glsl */`
    #include <fbm>
    vec4 generate(vec2 uv) {
      vec2 per = vec2(u_scale);            // whole number of noise cells across the tile => seamless
      vec2 p = uv * u_scale;
      // Warping by a field that is itself periodic keeps the result periodic.
      p += u_warp * fbm2(p, per, u_seed + 5.0, 3, 2.0, 0.5);
      float n = u_style == 1
        ? ridged(p, per, u_seed, int(u_octaves), 2.0, 0.5)
        : 0.5 + 0.5 * fbm(p, per, u_seed, int(u_octaves), 2.0, 0.5);
      return vec4(ramp(u_colors, n), n);   // rgb = colour, a = height (drives normal maps and relief shading)
    }`,
});
