/* Tileable Art: defineShaderGenerator: the short way to write a generator that is one fragment shader.
 *
 *   export default defineShaderGenerator({
 *     id: 'marble', name: 'Marble', kind: 'procedural',
 *     params: [ { id: 'scale', label: 'Scale', type: 'range', min: 1, max: 16, step: 1, default: 4 }, ... ],
 *     presets: [ { name: 'Carrara', category: 'Stone', params: { scale: 3 } } ],
 *     glsl: `
 *       #include <fbm>
 *       vec4 generate(vec2 uv) {            // uv: tile coordinate, the texture must repeat every 1.0
 *         float n = fbm(uv * u_scale, vec2(u_scale), u_seed, 5);
 *         return vec4(ramp(u_colors, 0.5 + 0.5 * n), 0.5 + 0.5 * n);     // rgb + height
 *       }`,
 *   });
 *
 * Every parameter becomes a uniform named u_<id>:
 *   range, seed -> float      toggle -> float (0 or 1)      select -> int (index of the option)
 *   color -> vec3 (sRGB)      gradient -> sampler2D (use ramp(u_<id>, x))
 * Also available: uView (vec4 window), uPixel (float: one render pixel in tile units), uRes (float: render
 * pixels per tile). Image generators (kind: 'image') also get everything in the <source> chunk.
 *
 * Optional hooks:
 *   defines(params)                      -> { NAME: value } compile-time #defines (a new program per distinct set)
 *   prepare(params, ctx, state)          -> may be async; build CPU data / textures, keep them on `state`
 *   uniforms(params, ctx, state)         -> extra uniform values { name: value } (textures allowed)
 */
import { VS_TILE, drawFullscreen } from './gl.js';
import { resolveIncludes } from './glsl.js';
import { hexToRgb, optionIndex } from './util.js';

function uniformDecls(def) {
  const out = [];
  for (const p of def.params || []) {
    if (!p.id || p.type === 'group') continue;
    switch (p.type) {
      case 'select': out.push(`uniform int u_${p.id};`); break;
      case 'color': out.push(`uniform vec3 u_${p.id};`); break;
      case 'gradient': out.push(`uniform sampler2D u_${p.id};`); break;
      default: out.push(`uniform float u_${p.id};`); break;
    }
  }
  return out.join('\n');
}

export function buildFragment(def, defines = {}) {
  const defs = Object.entries(defines).map(([k, v]) => `#define ${k} ${v === true ? 1 : v === false ? 0 : v}`).join('\n');
  const body = resolveIncludes(`#include <common>\n${def.kind === 'image' ? '#include <source>\n' : ''}${uniformDecls(def)}\n${def.glsl}`);
  return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
${defs}
in vec2 vUv;
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oHeight;
uniform vec4 uView;
uniform float uPixel;
uniform float uRes;
uniform vec3 uWindowPx;
${body}
void main() {
  // A window that lies on the output pixel grid takes its position from whole pixel numbers. Every window that
  // covers a pixel (the tiles of a big export, for instance) then gives it the same coordinates to the last bit,
  // so even a razor-sharp edge lands on the same side in all of them.
  vec2 uv = uWindowPx.z > 0.5 ? (uWindowPx.xy + gl_FragCoord.xy) * uPixel : vUv;
  vec4 g = generate(uv);
  oColor = vec4(g.rgb, 1.0);
  oHeight = vec4(g.a, g.a, g.a, 1.0);
}`;
}

/** Uniform values derived automatically from the parameter list. */
export function autoUniforms(def, params, ctx) {
  const u = {};
  for (const p of def.params || []) {
    if (!p.id || p.type === 'group') continue;
    const v = params[p.id] ?? p.default;
    switch (p.type) {
      case 'select': u['u_' + p.id] = optionIndex(p, v); break;
      case 'color': u['u_' + p.id] = hexToRgb(v); break;
      case 'gradient': u['u_' + p.id] = ctx.ramp(v); break;
      case 'toggle': u['u_' + p.id] = v ? 1 : 0; break;
      default: u['u_' + p.id] = +v || 0; break;
    }
  }
  return u;
}

class ShaderInstance {
  constructor(engine, def) {
    this.engine = engine;
    this.def = def;
    this.state = {};
    this.program = null;
    this.values = {};
  }

  async update(params, ctx) {
    const def = this.def;
    const defines = def.defines ? (def.defines(params) || {}) : {};
    const program = await this.engine.programAsync(VS_TILE, buildFragment(def, defines), def.id);
    if (def.prepare) await def.prepare(params, ctx, this.state);
    this.program = program;
    this.values = {
      ...autoUniforms(def, params, ctx),
      ...(def.kind === 'image' && ctx.source ? ctx.source.uniforms() : {}),
      ...(def.uniforms ? (def.uniforms(params, ctx, this.state) || {}) : {}),
    };
  }

  render(rc) {
    if (!this.program) return;
    const o = rc.origin;
    this.program.use().set({ uView: rc.view, uPixel: rc.pixel, uRes: rc.res, uWindowPx: o ? [o[0], o[1], 1] : [0, 0, 0], ...this.values });
    drawFullscreen(rc.gl);
  }

  dispose() {
    if (this.def.dispose) this.def.dispose(this.state, this.engine);
    this.state = {};
  }
}

export function defineShaderGenerator(spec) {
  if (!spec.id || !spec.glsl) throw new Error('defineShaderGenerator needs at least { id, glsl }');
  const def = {
    kind: 'procedural',
    params: [],
    presets: [],
    ...spec,
    create(engine) { return new ShaderInstance(engine, def); },
    /** Start compiling the shader these params need, without waiting for it (see Engine.renderThumb). */
    warm(engine, params) {
      const defines = def.defines ? (def.defines(params) || {}) : {};
      return engine.programAsync(VS_TILE, buildFragment(def, defines), def.id);
    },
  };
  return def;
}
