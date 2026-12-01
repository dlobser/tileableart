# Video GI room: React Three Fiber version

Same room as `../threeTest` (video-driven lighting, baked soft shadows, multi-bounce GI, podium controls, sitting), rebuilt on React Three Fiber.

```
npm install
npm run dev        # http://localhost:5173
npm run video      # regenerate public/video/gi_test.mp4 with ffmpeg
```

## Layout

```
src/
  App.jsx                    <Canvas> + DOM UI
  store.js                   zustand: settings + UI state (bake progress, hint, hover, lock, video status)
  video.js                   the shared <video> + VideoTexture, play/seek/load actions
  constants.js               room, screen, podium, bench, collision boxes
  lighting/
    VideoLighting.js         the lighting engine (plain three.js, no React)
    LightingProvider.jsx     React bridge: owns the engine, bakes, renders the frame
    screenLight.js           textured LTC area light + shadow lookup (shader patch)
    shadowBake.js            GPU ray-traced visibility volume + floor map
    LightProbeGridWebGL.js   three r187 probe grid + readSH()
  scene/
    Scene.jsx                composition
    materials.jsx            all materials, created once
    Room.jsx Screen.jsx Podium.jsx Decor.jsx
    Player.jsx               pointer lock, WASD, sit/stand, tablet aiming
    AutoScale.jsx            dynamic resolution
    tabletUI.js              podium screen drawing + hit testing
  ui/                        Overlay, Hud (crosshair, hint, drop zone), SettingsPanel
```

## How React and the lighting fit together

- The lighting engine (`VideoLighting`) is imperative and owns all GPU work. React components just plug into it:
  - `useOccluder(ref, 'box' | 'sphere', shrink?)` registers a mesh as a shadow caster.
  - `useBakeHidden(ref)` hides an emissive mesh while probes are captured.
  - `useLighting()` gives access to the engine, e.g. `cellColors` for the tablet swatches.
- **Bake order:** child effects run before the parent's, so by the time `LightingProvider`'s effect starts the bake, every child has registered. To add a lit object, put it inside `<LightingProvider>` and register its casters.
- **Materials** are created once in `MaterialsProvider` (memoised). They're patched in a layout effect before R3F's first frame, and re-checked each frame, so remounted meshes are covered.
- **Frame order:** `LightingProvider`'s `useFrame` has priority 1. That makes R3F skip its own render: player, podium UI and auto-scale (priority 0) run first, then lighting updates, then one `gl.render`. Nothing is rendered while baking.
- **State:** per-frame values never go through React. The engine and frame callbacks read settings with `useStore.getState()`. Only things that change occasionally (hint, hover, lock, bake progress, video status) update the store.
- **Re-bake:** changing "bounces" in the panel re-bakes the light transport and reuses the traced shadows. Editing scene components while developing hot-reloads them, but shadows and GI only update on reload or re-bake.
- **No `<StrictMode>`:** its double-mounted effects would start the bake twice.
