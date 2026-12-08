# Writing a generator for Tileable Art

Tileable Art (tileableart.com) is a static site, plain ES modules, no build step, WebGL2. Every texture it
makes must repeat perfectly, at any power-of-two size up to 8192 px. A **generator** is one way of making a
texture: an image technique (stamps, stochastic tiling, ...) or a procedural tool (noise, bricks, grass, ...).

```
app/js/engine/        engine.js (render loop, tiled export), shadergen.js, glsl.js (GLSL library),
                      gl.js (Program / Target / makeTexture), source.js (the dropped image), util.js, ramp.js
app/js/generators/    one module per generator family; index.js lists them
app/js/generators/examples/   three small reference generators: READ THESE FIRST
app/dev/              test harness: shoot.mjs (command line), test.html + harness.js (browser side)
```

## 1. The one idea: you draw a window of a periodic plane

The texture is a function on an infinite plane that repeats every 1.0 in x and y. The tile is the unit square,
y points **up**. The engine never asks for "the image"; it asks you to draw a **window**: `view = [x, y, w, h]`
in tile units, into whatever viewport is bound. Preview, thumbnails and 8K export are all the same call with
different windows (8K is drawn as 64 windows of 1024 px with 4 px of padding each).

Consequences:

* Windows always lie inside `[-0.125, 1.125]` on both axes (`MAX_PAD` in `util.js`). Your content must be
  correct on that whole range, i.e. it must actually repeat, not just look fine inside 0..1.
* Rendering must depend only on the parameters and the window. No `gl_FragCoord` patterns, no randomness
  per call, nothing that changes with the viewport size except true anti-aliasing (`fwidth`, `uPixel`).
* Features should be defined in tile units so the texture looks the same at 512 and at 8192.

## 2. Output: colour and height

You render into two float buffers at once:

* `location = 0`: colour, sRGB values 0..1 (alpha ignored at the end, but it is your blend weight on the way).
* `location = 1`: height 0..1 in `.r` (write it to rgb). It drives the normal map, the height map export and
  the "relief" shading. If your texture has no natural height, write `luma(colour)`.

The engine then resolves 2x supersampling, applies colour adjustments, bakes optional relief shading and can
output colour / normal / height maps. You do not have to anti-alias perfectly, but cheap analytic AA helps.

## 3. The short way: one fragment shader

```js
import { defineShaderGenerator } from '../engine/shadergen.js';      // adjust the relative path

export default defineShaderGenerator({
  id: 'marble',                       // unique, kebab-case
  name: 'Marble',                     // title of the controls panel
  kind: 'procedural',                 // or 'image' (needs the user's image)
  description: 'One short sentence.',
  post: { relief: 0.4 },              // optional default post settings (see section 8)
  params: [ /* section 6 */ ],
  presets: [ /* section 7 */ ],
  glsl: `
    #include <fbm>
    vec4 generate(vec2 uv) {          // uv = tile coordinate; return vec4(colour, height)
      float n = 0.5 + 0.5 * fbm(uv * u_scale, vec2(u_scale), u_seed, 5);
      return vec4(ramp(u_colors, n), n);
    }`,
  // optional hooks:
  // defines(params)            -> { NAME: value }  compile-time #defines (one program per distinct set)
  // prepare(params, ctx, state)   may be async: build CPU data / textures, keep them on `state`
  // uniforms(params, ctx, state) -> { uName: value }  extra uniforms; WebGLTexture values are fine
  // dispose(state, engine)
});
```

Every parameter is declared for you as a uniform `u_<id>`:
`range`, `seed` -> `float`; `toggle` -> `float` (0/1); `select` -> `int` (index of the option);
`color` -> `vec3`; `gradient` -> `sampler2D`, read with `ramp(u_<id>, x)`.
Also available: `uView` (vec4), `uPixel` (float, one render pixel in tile units), `uRes` (float, render pixels
per tile). A module may `export default` one definition or an array of definitions.

## 4. The general way: your own instance

Anything with geometry, several passes, CPU work or a simulation exports a plain object:

```js
export default {
  id, name, kind, description, post, params, presets,
  create(engine) { return new MyInstance(engine); },
};

class MyInstance {
  // Called when parameters (or the source image) change. May be async. Do ALL CPU work and buffer uploads here.
  async update(params, ctx) {}
  // Draw rc.view into the bound buffers. Called many times per update (once per window). Must be fast and
  // must not depend on previous render() calls.
  render(rc) {}
  dispose() {}
}
```

`ctx` (update): `gl`, `engine`, `purpose` ('preview' | 'thumb': use it to do less work for thumbnails),
`source` (the image, or null), `ramp(stops)` -> gradient texture, `program(vs, fs, label)` -> cached `Program`,
`programAsync(vs, fs, label)` -> the same, awaited: compiles without freezing the page (prefer it in `update()`),
`cancelled()` (true when newer parameters are waiting: bail out of long work), `progress(fraction, label)`,
`invalidate()` (repaint the preview now, for simulations that want to show progress).

`rc` (render): `gl`, `view` [x, y, w, h], `size` [w, h] in render pixels, `res` (render pixels per tile),
`pixel` (1 / res), `outputSize` (N), `ss`, `source`, `engine`, `bindTarget()` (re-bind the engine's buffers
if you rendered into a buffer of your own), `origin` [x, y] (the window's first pixel, counted on the
res x res grid). Shader generators use `origin` to compute each pixel's position from whole pixel numbers, so
all the tiles of a big export agree to the last bit; a hand-written fullscreen shader can do the same with
`(origin + gl_FragCoord.xy) * pixel`.

Rules for geometry (see `examples/ref-instanced.js`):

1. Vertex shader: `gl_Position = vec4((pos - uView.xy) / uView.zw * 2.0 - 1.0, 0.0, 1.0);`
2. Draw each object once per `wrapOffsets(x, y, rx, ry)` copy (`util.js`). That is what makes it reappear on
   the opposite edge, including in the padding.
3. If objects overlap, keep all copies of one object adjacent in draw order (build the buffer on the CPU that
   way). Then stacking is identical on both sides of every edge. Do not draw "all objects at offset A, then
   all at offset B".
4. Blending is premultiplied "over": write `oColor = vec4(rgb * a, a)`, `oHeight = vec4(vec3(h) * a, a)` with
   `gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)`. The same blend state applies to both buffers.
5. End up fully covered: clear both buffers to an opaque background first
   (`gl.clearBufferfv(gl.COLOR, 0, [r, g, b, 1]); gl.clearBufferfv(gl.COLOR, 1, [h, h, h, 1]);`) or draw a
   fullscreen background pass.

The engine resets GL state (blend, depth, scissor, VAO, ...) before and after `render()`. In `update()` you
own the state: after every `await`, re-bind whatever you need, because other work may have run in between.
Never leave your own framebuffer bound at the end of `render()`.

Useful imports: `Program, Target, makeTexture, drawFullscreen, VS_FULLSCREEN, VS_TILE` from `engine/gl.js`;
`mulberry32, hash32, wrapOffsets, torusDelta, hexToRgb, clamp, lerp, smoothstep, yieldToBrowser, MAX_PAD` from
`engine/util.js`; `normalizeStops, sampleStops` from `engine/ramp.js`; `resolveIncludes` from `engine/glsl.js`
(to use the GLSL library in a hand-written shader). Float textures: `gl.RGBA16F` / `gl.RGBA32F` are
available; linear filtering of 32F needs `engine.caps.floatLinear`. Workers:
`new Worker(new URL('./my-worker.js', import.meta.url), { type: 'module' })`.

Optional, on the definition: `warm(engine, params)` starts compiling the shader those params will need
(`return engine.programAsync(vs, fs, label)`) without waiting or drawing. The library calls it for the next few
cards in line, so their shaders compile side by side while thumbnails are drawn one at a time.
Shader generators (section 3) get it for free.

## 5. GLSL library (`#include <name>`; `common` is always included in shader generators)

All lattice noises are periodic: `p` in cell units, `per` = whole number of cells per repeat. For a seamless
tile: `noise(uv * F, vec2(F), seed)` with F a whole number (or a vec2 of whole numbers, which stretches it).
Adding a periodic offset to `p` (domain warping) keeps it periodic. Non-integer frequencies, rotation by
arbitrary angles and `uv * 3.7` do **not**; rotate/shear only with integer matrices.

* `common`: `PI`, `TAU`, `saturate(x)`, `luma(c)`, `remap`, `remap01(x,a,b)`, `rot2(a)`, `smoother(x)`,
  `bias(x,b)`, `gain(x,g)`, `aastep(edge,x)`, `ramp(sampler,x)`, `tileDelta(a,b)`, `tileDistance(a,b)`
* `hash`: `ihash(uint|uvec2|uvec3|uvec4)`, `hashf(uint)`, `hash11/21/31`, `hash22`, `hash23`, `hash12`,
  `hash13`, `hash33`, `cellWrap(ivec2,ivec2)`, `cellHash(ivec2 cell, ivec2 per, uint seed)`,
  `cellRand(vec2 cell, vec2 per, float seed)`, `cellRand3(...)` (per-cell random values that repeat)
* `noise`: `vnoise(vec2|vec3 p, vec2 per, float seed)` 0..1; `pnoise(vec2|vec3 p, vec2 per, float seed)`
  about -1..1; `pnoised(vec2,...)` -> vec3(value, d/dx, d/dy); `pnoise2(...)` -> vec2.
  The vec3 versions are periodic in x,y with a free z axis: slide z for endless variations.
* `fbm`: `fbm(vec2|vec3 p, per, seed, int octaves, float lacunarity, float gain)` about -1..1 (also
  `fbm(p, per, seed, octaves)`), `turbulence(...)` 0..1, `ridged(...)` 0..1, `vfbm(...)` 0..1,
  `fbm2(...)` -> vec2. Octave frequencies are rounded to whole numbers, so any lacunarity tiles.
* `worley`: `worley(vec2|vec3 p, per, seed, jitter)` -> vec3(F1, F2, id);
  `voronoi(vec2 p, per, seed, jitter)` -> struct `Voronoi { f1, f2, edge, id, point }` (exact border distance)
* `color`: `rgb2hsv`, `hsv2rgb`, `hueRotate(c, radians)`, `hsvShift(c, dh, sMul, vMul)`, `srgbToLinear`,
  `linearToSrgb`, `blendOverlay`, `blendSoftLight`, `blendScreen`
* `sdf`: `sdCircle`, `sdBox`, `sdRoundBox`, `sdSegment`, `sdHexagon`, `opSmoothUnion`, `opSmoothSub`
* `source` (automatic for `kind: 'image'` shader generators): `uSource`, `uSourceSize`, `uSourceAspect`,
  `uSourceMean`, `uSourceStd`, `coverUv(q)`, `sourceScale()`

Read `app/js/engine/glsl.js` for exact signatures. If you need a function that is not there, define it in
your own module.

## 6. Parameters

```js
{ id: 'scale', label: 'Scale', type: 'range', min: 1, max: 32, step: 1, default: 6 }
{ id: 'bond', label: 'Pattern', type: 'select', default: 'running',
  options: [{ value: 'running', label: 'Running bond' }, { value: 'stack', label: 'Stack' }] }
{ id: 'rotate', label: 'Random rotation', type: 'toggle', default: true }
{ id: 'mortar', label: 'Mortar', type: 'color', default: '#b9b3a8' }
{ id: 'colors', label: 'Colours', type: 'gradient', default: [[0, '#5a2d1a'], [0.5, '#a0522d'], [1, '#d9a066']] }
{ id: 'seed', label: 'Seed', type: 'seed', default: 1 }          // whole number; the UI adds a dice button
{ type: 'group', label: 'Surface detail' }                       // heading for the parameters that follow
```

Any parameter or group may add `show: p => p.bond === 'running'` (hide when irrelevant) and
`hint: 'short tooltip'`. Values: range -> number, select -> the option's `value`, toggle -> boolean,
color -> '#rrggbb', gradient -> array of `[t, '#hex']`, seed -> integer.

Keep it usable: 6 to 16 parameters, the most important first, plain-language labels, ranges where every
position gives something reasonable, steps that feel right, sensible defaults. Use groups once there are
more than about 8. Every generator with randomness has a `seed`.

## 7. Presets

```js
presets: [
  { name: 'Red brick', category: 'Bricks & Tiles', params: { /* only what differs from defaults */ }, post: { relief: 0.6 } },
]
```

`category` is one of: `Wood`, `Stone`, `Ground`, `Nature`, `Bricks & Tiles`, `Fabric`, `Paper & Leather`, `Metal`,
`Patterns`, `Abstract`. Presets of procedural generators are the site's texture library, so each must be a finished,
good-looking texture with a real-world name. Presets of image generators are technique variants shown as live
thumbnails of the user's own image (category is ignored there).

## 8. Post settings

`brightness` (-1..1, default 0), `contrast` (0..2, 1), `saturation` (0..2, 1), `hue` (-0.5..0.5 turns, 0),
`bump` (normal strength, 0..10, 1), `relief` (0..1, how much the height is baked into the colour as shading
from the top left, 0), `invertHeight`, `flipGreen`. Set defaults per generator with `post:` and per preset
with `preset.post`. Use `relief` for anything with real depth (bricks, pebbles, bark).

The visitor's "Post effects" tab adds, in the same object: `levelsBlack` (0..0.98, 0), `levelsWhite` (0.02..1, 1),
`levelsMid` (-1 darker .. 1 lighter, 0), `blur` (0..100, 0 = off), `blurMix` (0..1, 1) and `blurMode` (`normal`,
`screen`, `multiply`, `overlay`, `sharpen`, `even`). A preset may set these too. The blur is taken from a copy of the
whole tile that repeats, so it runs across the tile's edges and cannot make a seam; generators need do nothing for it.
It applies to the colour only, never to the normal or height map.

## 9. The source image (`kind: 'image'`)

`ctx.source` / `rc.source` is a `SourceImage` (`engine/source.js`):

* `.texture`: WebGLTexture, the image after the user's "flatten lighting" setting. sRGB values, mipmapped,
  trilinear, anisotropic, wrap = MIRRORED_REPEAT (sampling outside 0..1 mirrors), v = 1 is the top of the image
* `.width`, `.height`, `.aspect`, `.hasAlpha`, `.version` (changes when the texture changes)
* `.stats`: `{ mean:[r,g,b], std:[r,g,b], cov (3x3 row-major), hist: [Uint32Array(256) x3], lumaHist, samples }`
* `.getPixels(maxDim)`: `{ data (RGBA8, top row first), width, height }` for CPU algorithms
* `.uniforms()`: the values for the `<source>` chunk

Images are rarely square: never stretch. Use `coverUv()` or scale offsets by `sourceScale()`.
`update()` is called again whenever the image or its settings change.

## 10. Testing (required)

```
node app/dev/shoot.mjs --mod <file under app/js/generators/> [--gen id] [--preset N|name] [--sheet]
     [--size 512] [--params "{...}"] [--post "{...}"] [--map color|normal|height|lit]
     [--image synthetic:pebbles|synthetic:bricks|synthetic:grass|synthetic:bark|synthetic:cutout|C:\path\photo.jpg]
     [--flatten 0..1] [--out C:\path\shot.png]
```

It renders in headless Chrome, prints a JSON report and saves a PNG of the texture repeated 2x2 (`--sheet`
= every preset on one contact sheet). **Look at the PNG** with your image-reading tool: the numbers prove it
tiles, only your eyes can tell whether it looks like the real material.

* `periodic.x/y` must be <= 3 (difference between a strip just outside the tile and the opposite strip)
* `tiled.max` must be <= 3 (single pass vs. four windows: proves big exports have no internal seams); up to three
  stray pixels over that are tolerated (`tiled.over`), because a real seam is a whole line of them
* `errors` empty, `console` free of shader errors. `seam` near 1 is a bonus sanity check.

Shader compile errors are reported with the offending lines. Run `--map lit` (or `normal`) too, to check that
the height you output makes sense.

## 11. Budgets

* `update()` at default parameters: under ~150 ms (under ~1 s at the extremes of the sliders).
* `render()` of a 2064 x 2064 window: a few tens of ms at defaults. A full 8K export calls it 64 times.
* No external libraries, CDNs, fonts or image files. Everything is generated.
