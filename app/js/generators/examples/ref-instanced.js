/* REFERENCE GENERATOR 2: geometry drawn with instancing and alpha blending.
 * Shows the three rules for anything that is not a single fullscreen shader:
 *   1. Map tile coordinates to clip space with uView.
 *   2. Draw every object once per wrapOffsets() copy so it reappears on the opposite edge.
 *   3. Keep the copies of one object next to each other in draw order, so overlaps stack identically
 *      on both sides of an edge.
 * Run it with:  node app/dev/shoot.mjs --mod examples/ref-instanced.js
 */
import { hexToRgb, mulberry32, wrapOffsets } from '../../engine/util.js';

const VS = `#version 300 es
layout(location = 0) in vec2 aCorner;     // quad corner, -1..1
layout(location = 1) in vec4 aDot;        // x, y (tile units), radius, shade 0..1
uniform vec4 uView;                       // window being rendered: x, y, width, height in tile units
out vec2 vLocal;
out float vShade;
void main() {
  vLocal = aCorner;
  vShade = aDot.w;
  vec2 pos = aDot.xy + aCorner * aDot.z;
  gl_Position = vec4((pos - uView.xy) / uView.zw * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 vLocal;
in float vShade;
layout(location = 0) out vec4 oColor;     // colour, premultiplied by coverage
layout(location = 1) out vec4 oHeight;    // height, premultiplied by coverage
uniform sampler2D uRamp;
uniform float uSoft;
void main() {
  float d = length(vLocal);
  float edge = max(uSoft, fwidth(d) * 1.5);
  float a = 1.0 - smoothstep(1.0 - edge, 1.0, d);
  if (a <= 0.0) discard;
  vec3 c = texture(uRamp, vec2(vShade, 0.5)).rgb;
  float h = sqrt(max(0.0, 1.0 - d * d));              // a dome
  oColor = vec4(c * a, a);
  oHeight = vec4(vec3(h) * a, a);
}`;

class DotsInstance {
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
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);
  }

  /** Called whenever parameters change. Do all CPU work here, never in render(). */
  update(params, ctx) {
    const gl = this.gl;
    const rnd = mulberry32(params.seed * 7919 + 1);
    const data = [];
    for (let i = 0; i < params.count; i++) {
      const x = rnd(), y = rnd(), r = params.size * (0.4 + 0.6 * rnd()), shade = rnd();
      for (const [dx, dy] of wrapOffsets(x, y, r)) data.push(x + dx, y + dy, r, shade);
    }
    this.count = data.length / 4;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.program = ctx.program(VS, FS, 'ref-dots');
    this.uniforms = { uRamp: ctx.ramp(params.colors), uSoft: params.soft };
    this.bg = hexToRgb(params.background);
  }

  /** Draw the window rc.view into the bound colour + height buffers. May be called many times per update. */
  render(rc) {
    const gl = rc.gl;
    gl.clearBufferfv(gl.COLOR, 0, [this.bg[0], this.bg[1], this.bg[2], 1]);   // background colour
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 1]);                              // background height 0
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);                             // premultiplied "over"
    this.program.use().set({ uView: rc.view, ...this.uniforms });
    gl.bindVertexArray(this.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    gl.bindVertexArray(null);
  }

  dispose() {
    const gl = this.gl;
    gl.deleteBuffer(this.quad);
    gl.deleteBuffer(this.inst);
    gl.deleteVertexArray(this.vao);
  }
}

export default {
  id: 'ref-dots',
  name: 'Reference: dots',
  kind: 'procedural',
  description: 'Overlapping discs that wrap around the tile edges.',
  post: { relief: 0.5 },
  params: [
    { id: 'count', label: 'Count', type: 'range', min: 10, max: 4000, step: 10, default: 400 },
    { id: 'size', label: 'Size', type: 'range', min: 0.01, max: 0.3, step: 0.005, default: 0.07 },
    { id: 'soft', label: 'Softness', type: 'range', min: 0, max: 1, step: 0.01, default: 0.05 },
    { id: 'colors', label: 'Colours', type: 'gradient', default: [[0, '#264653'], [0.35, '#2a9d8f'], [0.65, '#e9c46a'], [1, '#e76f51']] },
    { id: 'background', label: 'Background', type: 'color', default: '#1d2b30' },
    { id: 'seed', label: 'Seed', type: 'seed', default: 1 },
  ],
  presets: [
    { name: 'Confetti', category: 'Patterns', params: {} },
    { name: 'Big soft', category: 'Patterns', params: { count: 60, size: 0.25, soft: 0.8 } },
  ],
  create: engine => new DotsInstance(engine),
};
