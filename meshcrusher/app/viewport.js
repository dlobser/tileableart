// 3D viewport: fast per-part preview meshes (local-space inflations parented under a
// transform node per part, so moving a part never re-inflates it), full-build display (with
// ambient-occlusion vertex colours and shadow catchers), dummy planes, picking + marquee
// multi-selection (a Select tool where a plain drag is a box, plus Shift+drag in the gizmo
// tools; hits use each part's projected geometry), a transform gizmo that moves the whole
// selection as a rigid set (rotate / scale about the selection centre or each part's own pivot), and the
// touch-up paint brush (raycast, brush ring, live dabs into the texture canvas).
//
// Spine deformers (src/deform/spine.js): the preview meshes (and their outline rims) of the parts a
// spine targets are warped on the fly (_applySpines: world positions through the same warpPoints as the
// full build, per fuse set so the fade matches, then back into the part's local space). Picking, box
// select, bounds and the gizmo use the warped meshes; the sketch pad's silhouettes use the un-warped
// ones (the pad edits un-warped outlines). The active spine shows its curve, its rest curve (faint,
// dashed) and its control points; clicking a point selects it (Shift / Ctrl toggles) and the gizmo
// then moves / rotates / scales the selected points about their centroid (hooks.moveSpinePoints).
// The "Spine points" mode (setSpineMode) shows every spine's handles and selects across spines (click,
// marquee); with soft selection on (setSpineFalloff), unselected points near the selection follow the
// gesture partly (src/deform/softsel.js; weights fixed at gesture start, tinted handles, radius rings).

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { log, reportError, round, clamp, isTyping } from './util.js';
import { groupColor, analyzeGroups, fuseOf } from './blendInfo.js';
import { hasDeform, makeDeformer, deformExtent, effectiveDeform } from './deformEdit.js';
import { effectiveSpines, spinesKey, spineTargetsPart, warpPoints, sampleSpineCurve } from '../src/deform/spine.js';
import { softWeights, softGestureMoves } from '../src/deform/softsel.js';

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const noRaycast = () => {};

/** Diagonal stripes in screen space when the material has defines.HATCH ("show groups": separate groups). */
function hatchHook(shader) {
  shader.fragmentShader = shader.fragmentShader.replace('#include <dithering_fragment>',
    '#include <dithering_fragment>\n#ifdef HATCH\n  if (mod(gl_FragCoord.x + gl_FragCoord.y, 12.0) < 5.0) gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(0.08), 0.55);\n#endif');
}
function setHatch(mat, on) {
  const has = !!(mat.defines && 'HATCH' in mat.defines);
  if (has === !!on) return;
  mat.defines = { ...(mat.defines || {}) };
  if (on) mat.defines.HATCH = ''; else delete mat.defines.HATCH;
  mat.needsUpdate = true;
}

/** RGBA8 image {width,height,data} (row 0 = top = v 1) -> CanvasTexture. */
function imageTexture(img, srgb) {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const data = img.data instanceof Uint8ClampedArray ? img.data : new Uint8ClampedArray(img.data);
  ctx.putImageData(new ImageData(data, img.width, img.height), 0, 0);
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.flipY = true; // image row 0 = top = v 1 (contract) -> standard WebGL flip, matches the internal v-up uvs
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

/** Cache key for a part's local preview mesh (inflation depends on outline, inflate, deform, seed, id). */
export function previewKey(seed, part) {
  return JSON.stringify([seed, part.id, part.outline, part.inflate, part.deform || null]);
}

const DEFORM_COLOR = 0xff5ad2; // bend / twist / flare axis: magenta here and in the sketch pad
const SPINE_COLOR = 0x3fe0c5;  // spine deformers: teal curves and control points
const SPINE_PICK_PX = 10;      // click radius of a spine control point (screen pixels)
const SOFT_COLOR = 0xffa23a;   // soft selection: handles tinted towards orange by weight, radius rings
const SOFT_RINGS_MAX = 48;     // radius rings drawn around at most this many selected points
const spineTargetsPartIdx = (s, doc, pi) => spineTargetsPart(s, doc.parts[pi]);

function meshToGeometry(m, { linearColors = true } = {}) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
  if (m.normals && m.normals.length === m.positions.length) g.setAttribute('normal', new THREE.BufferAttribute(m.normals, 3));
  if (m.uvs && m.uvs.length / 2 === m.positions.length / 3) g.setAttribute('uv', new THREE.BufferAttribute(m.uvs, 2));
  if (m.colors && m.colors.length === m.positions.length) {
    const c = linearColors ? Float32Array.from(m.colors, srgbToLinear) : m.colors;
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  }
  g.setIndex(new THREE.BufferAttribute(m.indices, 1));
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** Full-build geometry: also prepares colour-attribute variants for AO display. */
function fullGeometry(m) {
  const g = meshToGeometry(m);
  const V = m.positions.length / 3;
  const ud = g.userData;
  ud.vcolor = g.getAttribute('color') || null;
  ud.aoColor = null;
  ud.vcolorAo = null;
  ud.vcolors = null;
  ud.driver = null;
  // exported vertex colours (settings.vertexColors), linear RGB
  if (m.vcolors && m.vcolors.length === V * 3) ud.vcolors = new THREE.BufferAttribute(m.vcolors, 3);
  // tangents (xyz + handedness) for the brush-stroke normal map
  if (m.tangents && m.tangents.length === V * 4) g.setAttribute('tangent', new THREE.BufferAttribute(m.tangents, 4));
  // occlusion multiplier: coloured (mesh.aoColor, linear RGB) when the pipeline provides it, else grey mesh.ao
  let a = null;
  if (m.aoColor && m.aoColor.length === V * 3) {
    a = new Float32Array(V * 3);
    for (let i = 0; i < V * 3; i++) a[i] = Math.min(1, Math.max(0, m.aoColor[i]));
  } else if (m.ao && m.ao.length === V) {
    a = new Float32Array(V * 3);
    for (let i = 0; i < V; i++) { const v = Math.min(1, Math.max(0, m.ao[i])); a[i * 3] = a[i * 3 + 1] = a[i * 3 + 2] = v; }
  }
  if (a) {
    ud.aoColor = new THREE.BufferAttribute(a, 3);
    if (ud.vcolor) {
      const c = ud.vcolor.array, ca = new Float32Array(V * 3);
      for (let i = 0; i < V * 3; i++) ca[i] = c[i] * a[i];
      ud.vcolorAo = new THREE.BufferAttribute(ca, 3);
    }
  }
  return g;
}

function setColorAttr(g, attr) {
  if (attr) { if (g.getAttribute('color') !== attr) g.setAttribute('color', attr); }
  else if (g.getAttribute('color')) g.deleteAttribute('color');
}

/** 2D triangle vs axis-aligned rectangle overlap (separating axis test). */
export function triRectOverlap(ax, ay, bx, by, cx, cy, x0, y0, x1, y1) {
  if (Math.max(ax, bx, cx) < x0 || Math.min(ax, bx, cx) > x1 || Math.max(ay, by, cy) < y0 || Math.min(ay, by, cy) > y1) return false;
  const P = [ax, ay, bx, by, cx, cy];
  for (let k = 0; k < 3; k++) {
    const px = P[2 * k], py = P[2 * k + 1], qx = P[(2 * k + 2) % 6], qy = P[(2 * k + 3) % 6];
    const nx = qy - py, ny = px - qx; // edge normal
    const rx = P[(2 * k + 4) % 6], ry = P[(2 * k + 5) % 6]; // opposite vertex
    const side = nx * (rx - px) + ny * (ry - py);
    if (side === 0) continue; // degenerate
    // the rectangle is separated if all its corners are on the far side of this edge
    let allOut = true;
    for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) {
      if ((nx * (x - px) + ny * (y - py)) * side >= 0) { allOut = false; break; }
    }
    if (allOut) return false;
  }
  return true;
}

/**
 * Scale-gizmo speed fix. Stock TransformControls scales by the ratio of the pointer's distance from
 * the gizmo centre now / at the grab: fine on the axis handles (grabbed ~half a gizmo out), but the
 * centre (uniform) handle is grabbed a few pixels from the centre, so dividing by that tiny distance
 * made a uniform drag 7-130x faster than an axis drag (and it could only grow); the plane handles sit
 * 0.15 gizmo units out, so ~3x faster. Here the centre and plane handles use the axis handles' own
 * reference length instead (half a gizmo, where the axis cubes sit): factor = 1 + drag / L, from the
 * grab point, so the same pointer travel gives the same factor as an axis drag, nothing compounds and
 * returning to the grab point gives 1. Shrinking mirrors growing (1 / (1 + drag / L)), so it never
 * collapses to 0. Centre handle: drag right or up grows, left or down shrinks.
 * Axis handles keep the stock behaviour.
 */
function patchScaleGizmo(g) {
  const stockMove = g.pointerMove.bind(g);
  const ray = new THREE.Raycaster();
  const off = new THREE.Vector3(), v = new THREE.Vector3(), qInv = new THREE.Quaternion(), f = new THREE.Vector3();
  const MIN = 0.01;
  const factor = (d, L) => Math.max(MIN, d >= 0 ? 1 + d / L : 1 / (1 - d / L));
  g.pointerMove = function (pointer) {
    const axis = this.axis;
    if (this.mode !== 'scale' || !this.dragging || !this.object || !['XYZ', 'XY', 'YZ', 'XZ'].includes(axis) || (pointer && pointer.button !== -1)) return stockMove(pointer);
    if (pointer) ray.setFromCamera(pointer, this.camera);
    const hit = ray.intersectObject(this._plane, true)[0];
    if (!hit) return;
    this.pointEnd.copy(hit.point).sub(this.worldPositionStart);
    const cam = this.camera;
    cam.updateMatrixWorld();
    // the gizmo's on-screen unit, as TransformControls sizes its handles; axis cubes sit at 0.5 of it
    const fac = cam.isOrthographicCamera
      ? (cam.top - cam.bottom) / cam.zoom
      : this.worldPositionStart.distanceTo(v.setFromMatrixPosition(cam.matrixWorld)) * Math.min(1.9 * Math.tan(Math.PI * cam.fov / 360) / cam.zoom, 7);
    const L = Math.max(1e-9, 0.5 * fac * this.size / 4);
    off.copy(this.pointEnd).sub(this.pointStart);
    if (axis === 'XYZ') {
      // drag in the camera plane: right and up grow, left and down shrink
      const e = cam.matrixWorld.elements;
      const d = off.dot(v.set(e[0], e[1], e[2]).normalize()) + off.dot(v.set(e[4], e[5], e[6]).normalize());
      const s = factor(d, L);
      f.set(s, s, s);
    } else {
      // plane handle: each of its two axes as if its own axis handle were dragged
      off.applyQuaternion(qInv.copy(this.worldQuaternionStart).invert());
      f.set(axis.includes('X') ? factor(off.x, L) : 1, axis.includes('Y') ? factor(off.y, L) : 1, axis.includes('Z') ? factor(off.z, L) : 1);
    }
    const o = this.object;
    o.scale.copy(this._scaleStart).multiply(f);
    if (this.scaleSnap) {
      for (const k of ['x', 'y', 'z']) if (axis.includes(k.toUpperCase())) o.scale[k] = Math.round(o.scale[k] / this.scaleSnap) * this.scaleSnap || this.scaleSnap;
    }
    this.dispatchEvent({ type: 'change' });
    this.dispatchEvent({ type: 'objectChange' });
  };
}

function hexToRgb255(hex) {
  const h = String(hex || '#888888').replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export class Viewport {
  /**
   * @param {HTMLElement} container
   * @param {import('./store.js').Store} store
   * @param {{ requestPreview: (seed, parts) => Promise<results>, onPreviewUpdated?: () => void }} hooks
   */
  constructor(container, store, hooks = {}) {
    this.container = container;
    this.store = store;
    this.hooks = hooks;
    this.teddy = null; // set when src/teddy loads (for outline curves)

    this.opts = { mode: 'preview', shading: 'textured', wireframe: false, planes: false, grid: true, turntable: false, ao: true, aoInTexture: false, showGroups: false, normalMap: true };
    this.lodIndex = 0;            // which level of detail of the full build is displayed
    this.driverPreview = null;    // { meshes: [Float32Array weights per vertex] } greyscale paint-rule weight
    this.partObjs = new Map();   // id -> { node, mesh, wire, outline, plane, key, outlineKey }
    this.dummyObjs = new Map();  // id -> { node, plane, border, tick, dummy }
    this.previewCache = new Map(); // key -> { geometry, data:{positions, indices}, error }
    this.inflight = new Set();
    this.previewBusy = false;
    this.previewAgain = false;
    this.full = null;            // { group, meshes, catchers, key, geomKey, texture, raw }
    this.currentBuildKey = null;
    this.currentGeomKey = null;
    this.dirty = true;
    this.paintTool = null;       // { settings:{color,radius,opacity,restrict}, onStroke, onEyedrop, onUnavailable }
    this.stroke = null;
    this.marquee = null;
    this.dragStart = null;
    this.selectTool = false;     // box-select tool (Q) instead of a gizmo tool
    this.spineMode = false;      // "Spine points" mode (K): every spine's handles, picking / marquee select points
    this.spineFalloff = { on: false, radius: 0.2, shape: 'smooth' }; // soft selection (UI state, set by main)
    this.pivotMode = 'center';   // multi-selection rotate / scale pivot, see setPivotMode
    this.deformOpen = false;     // inspector "Bend / twist / flare" section open: show the axis even unbent

    // ---- three setup ----
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false }));
    r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.setClearColor(0x1d1f23, 1);
    container.append(r.domElement);
    r.domElement.tabIndex = 0;
    r.domElement.classList.add('viewport-canvas');

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 200);
    this.camera.position.set(2.2, 1.6, 2.8);

    this.scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x3a3026, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2.0);
    sun.position.set(3, 5, 4);
    this.scene.add(sun);
    this.scene.add(sun.target);
    // key light direction (hold L and drag in the viewport to rotate it)
    this.sun = sun;
    this.light = { az: Math.atan2(4, 3), el: Math.atan2(5, Math.hypot(3, 4)), held: false, drag: null };
    this.lightArrow = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 0.6, 0xffdd55, 0.12, 0.07);
    this.lightArrow.visible = false;
    this.lightArrow.traverse((c) => { c.raycast = noRaycast; if (c.material) { c.material.depthTest = false; c.material.transparent = true; } c.renderOrder = 40; });
    this.scene.add(this.lightArrow);
    const fill = new THREE.DirectionalLight(0xbfd0ff, 0.5);
    fill.position.set(-4, 2, -3);
    this.scene.add(fill);

    this.gridGroup = new THREE.Group();
    const g10 = new THREE.GridHelper(10, 100, 0x2e3238, 0x2e3238); // 10 cm
    const g1 = new THREE.GridHelper(10, 10, 0x5a606a, 0x4a4f57);   // 1 m
    g1.position.y = 0.0005;
    const axes = new THREE.AxesHelper(0.25);
    axes.position.y = 0.001;
    this.gridGroup.add(g10, g1, axes);
    this.scene.add(this.gridGroup);

    this.partsRoot = new THREE.Group();
    this.fullRoot = new THREE.Group();
    this.dummyRoot = new THREE.Group();
    this.spineRoot = new THREE.Group(); // spine curves + control points (overlay)
    this.scene.add(this.partsRoot, this.fullRoot, this.dummyRoot, this.spineRoot);
    this._spineKey = null;      // what the preview warp was computed for
    this._spineDrawKey = null;  // what the spine overlay was drawn for
    this.lastSpineMs = 0;       // time of the last preview warp (ms)

    // gizmo pivot: the gizmo is always attached to this helper, never to a part node, so one
    // code path moves 1..n parts / planes as a rigid set
    this.pivot = new THREE.Object3D();
    this.pivot.name = 'selection pivot';
    this.scene.add(this.pivot);

    this.controls = new OrbitControls(this.camera, r.domElement);
    this.controls.target.set(0, 0.5, 0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.15;
    this.controls.autoRotateSpeed = 2;
    this.controls.addEventListener('change', () => this.invalidate());

    this.gizmo = new TransformControls(this.camera, r.domElement);
    this.gizmo.setSize(0.8);
    patchScaleGizmo(this.gizmo);
    const helper = typeof this.gizmo.getHelper === 'function' ? this.gizmo.getHelper() : this.gizmo;
    this.scene.add(helper);
    this.gizmo.addEventListener('change', () => this.invalidate());
    this.gizmo.addEventListener('dragging-changed', (e) => {
      this.controls.enabled = !e.value;
      this.gizmoDragging = !!e.value;
      try {
        if (e.value) this._beginGizmoDrag();
        else { this.dragStart = null; this.store.endGesture(); this._syncPivot(); this._syncSpines(); if (this.onGestureEnd) this.onGestureEnd(); }
      } catch (err) { reportError(err, 'gizmo'); }
    });
    this.gizmo.addEventListener('objectChange', () => {
      try { this._onGizmoChange(); } catch (err) { reportError(err, 'gizmo'); }
    });

    // materials
    const solid = { roughness: 0.85, metalness: 0, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };
    this.wireMat = new THREE.MeshBasicMaterial({ color: 0x000000, wireframe: true, transparent: true, opacity: 0.22, depthWrite: false });
    this.clayMat = new THREE.MeshStandardMaterial({ color: 0xc9c4bc, ...solid });
    this.clayAoMat = new THREE.MeshStandardMaterial({ color: 0xc9c4bc, vertexColors: true, ...solid });
    this.vcolMat = new THREE.MeshStandardMaterial({ vertexColors: true, ...solid });
    this.aoOnlyMat = new THREE.MeshBasicMaterial({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.catcherMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });

    // brush cursor (paint tool)
    this.brush = new THREE.Group();
    const ringOuter = new THREE.Mesh(new THREE.RingGeometry(1.0, 1.1, 48), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 }));
    this.brushInner = new THREE.Mesh(new THREE.RingGeometry(0.86, 1.0, 48), new THREE.MeshBasicMaterial({ color: 0xaa3322, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 }));
    const dot = new THREE.Mesh(new THREE.CircleGeometry(0.06, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, side: THREE.DoubleSide }));
    for (const m of [ringOuter, this.brushInner, dot]) { m.renderOrder = 30; m.raycast = noRaycast; }
    this.brush.add(ringOuter, this.brushInner, dot);
    this.brush.visible = false;
    this.scene.add(this.brush);

    // marquee rectangle (screen space)
    this.marqueeEl = document.createElement('div');
    this.marqueeEl.className = 'marquee';
    this.marqueeEl.hidden = true;
    container.append(this.marqueeEl);

    // picking: click without drag
    this.raycaster = new THREE.Raycaster();
    let down = null;
    // capture phase on the container: runs before OrbitControls / TransformControls see the
    // pointerdown, so paint strokes and marquee drags can claim it exclusively
    container.addEventListener('pointerdown', (e) => this._onCaptureDown(e), true);
    // Spine points mode + falloff: Alt+wheel changes the falloff radius (before OrbitControls zooms)
    container.addEventListener('wheel', (e) => {
      if (!this.spineMode || !e.altKey || !this.spineFalloff.on || e.target !== this.renderer.domElement) return;
      e.preventDefault(); e.stopPropagation();
      if (this.hooks.onFalloffWheel) this.hooks.onFalloffWheel(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    }, { capture: true, passive: false });
    r.domElement.addEventListener('pointermove', (e) => {
      // re-render on hover only for the gizmo's handle highlight (no buttons down, gizmo shown)
      if (this.gizmo.object && !e.buttons) this.invalidate();
      this._hoverBrush(e);
    });
    r.domElement.addEventListener('pointerleave', () => { if (!this.stroke) { this.brush.visible = false; this.invalidate(); } });
    r.domElement.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, b: e.button }; });
    r.domElement.addEventListener('pointerup', (e) => {
      if (!down || down.b !== 0) { down = null; return; }
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      down = null;
      if (moved > 4 || this.gizmoDragging || this.gizmo.dragging) return;
      if (this.gizmo.axis) return; // clicked a gizmo handle
      if (this.paintTool) return;  // clicks in paint mode never change the selection
      try { this._pick(e); } catch (err) { reportError(err, 'pick'); }
    });

    // snapping with Ctrl
    const setSnap = (on) => {
      this.gizmo.setTranslationSnap(on ? 0.05 : null);
      this.gizmo.setRotationSnap(on ? 15 * D2R : null);
      this.gizmo.setScaleSnap(on ? 0.1 : null);
    };
    window.addEventListener('keydown', (e) => { if (e.key === 'Control') setSnap(true); });
    window.addEventListener('keyup', (e) => { if (e.key === 'Control') setSnap(false); });
    window.addEventListener('blur', () => setSnap(false));

    // hold L: drag in the viewport rotates the key light (judge the normal-map relief)
    window.addEventListener('keydown', (e) => {
      if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e) && !e.repeat) this._setLightHeld(true);
    });
    window.addEventListener('keyup', (e) => { if (e.key === 'l' || e.key === 'L') this._setLightHeld(false); });
    window.addEventListener('blur', () => this._setLightHeld(false));

    // LOD switcher (shown when the full build has levels of detail)
    this.lodBar = document.createElement('div');
    this.lodBar.className = 'lod-bar';
    this.lodBar.hidden = true;
    container.append(this.lodBar);

    this._resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this._resize());
      this.resizeObserver.observe(container);
    } else window.addEventListener('resize', () => this._resize());

    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      const changed = this.controls.update();
      if (changed || this.dirty || this.opts.turntable) {
        this.dirty = false;
        try { this.renderer.render(this.scene, this.camera); } catch (err) { /* keep looping */ console.error(err); }
      }
    };
    loop();
  }

  invalidate() { this.dirty = true; }

  // ---- movable key light -------------------------------------------------------------------

  _setLightHeld(on) {
    if (this.light.held === !!on) return;
    this.light.held = !!on;
    if (!on && this.light.drag) this.light.drag = null;
    this._placeLightArrow();
    this.renderer.domElement.style.cursor = on ? 'move' : this.paintTool ? 'crosshair' : '';
    if (on && this.hooks.onHint) this.hooks.onHint('Light: keep L held and drag in the viewport to rotate the key light');
    this.invalidate();
  }

  _lightDir() {
    const { az, el } = this.light;
    return new THREE.Vector3(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
  }

  _applyLight() {
    const t = this.controls.target;
    this.sun.target.position.copy(t);
    this.sun.target.updateMatrixWorld();
    this.sun.position.copy(t).addScaledVector(this._lightDir(), 6);
    this._placeLightArrow();
    this.invalidate();
  }

  _placeLightArrow() {
    const a = this.lightArrow;
    a.visible = !!this.light.held;
    if (!a.visible) return;
    const d = this._lightDir();
    const size = Math.max(0.2, this.camera.position.distanceTo(this.controls.target) * 0.25);
    a.position.copy(this.controls.target).addScaledVector(d, size);
    a.setDirection(d.clone().negate());
    a.setLength(size, size * 0.2, size * 0.12);
  }

  _beginLightDrag(e) {
    const L = this.light;
    L.drag = { x: e.clientX, y: e.clientY, az: L.az, el: L.el };
    const move = (ev) => {
      if (!L.drag) return;
      L.az = L.drag.az + (ev.clientX - L.drag.x) * 0.01;
      L.el = clamp(L.drag.el - (ev.clientY - L.drag.y) * 0.01, -1.45, 1.45);
      this._applyLight();
    };
    const up = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      L.drag = null;
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
  }

  _resize() {
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight);
    if (this._sizeWH && this._sizeWH[0] === w && this._sizeWH[1] === h) return;
    this._sizeWH = [w, h];
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  setOptions(o) {
    Object.assign(this.opts, o);
    this.controls.autoRotate = !!this.opts.turntable;
    this.gridGroup.visible = !!this.opts.grid;
    if ('normalMap' in o || 'normalFlipY' in o) this._applyNormalMap();
    this._applyVisibility();
    this._applyMaterials();
    this.invalidate();
  }

  /**
   * 'translate' | 'rotate' | 'scale' = gizmo tools; 'select' = the box-select tool: no gizmo, a
   * plain left-drag draws the marquee and a click picks; the camera orbits with the right button
   * (Shift+right / middle pans, wheel zooms).
   */
  setGizmoMode(mode) {
    if (!['translate', 'rotate', 'scale', 'select'].includes(mode)) return;
    this.selectTool = mode === 'select';
    if (!this.selectTool) this.gizmo.setMode(mode);
    this._applyMouseButtons();
    this.renderer.domElement.style.cursor = this.paintTool ? 'crosshair' : '';
    this._syncPivot();
    this.invalidate();
  }

  /** Select tool and Spine points mode: left-drag is a marquee, so the camera orbits with the right button. */
  _applyMouseButtons() {
    const M = THREE.MOUSE;
    this.controls.mouseButtons = this.selectTool || this.spineMode
      ? { LEFT: M.ROTATE, MIDDLE: M.PAN, RIGHT: M.ROTATE }
      : { LEFT: M.ROTATE, MIDDLE: M.DOLLY, RIGHT: M.PAN };
  }

  get toolMode() { return this.selectTool ? 'select' : this.gizmo.mode; }

  /**
   * "Spine points" mode: every spine shows its curve and handles (disabled ones dimmed); a click picks a
   * handle of any spine, a left-drag on empty space box-selects handles; parts are never picked; the
   * gizmo (W / E / R) moves the selected points of all spines together. Off: only the active spine's
   * handles, as before.
   */
  setSpineMode(on) {
    on = !!on;
    if (this.spineMode === on) return;
    this.spineMode = on;
    this._applyMouseButtons();
    this._syncSpines(true);
    this._syncPivot();
    this.invalidate();
  }

  /** Soft-selection settings { on, radius (m), shape }. Mid-drag: the weights follow the new radius. */
  setSpineFalloff(f) {
    this.spineFalloff = { ...this.spineFalloff, ...(f || {}) };
    const st = this.dragStart;
    if (st && st.spine && this.gizmoDragging) {
      this._spineSoftItems(st);
      try { this._onGizmoChange(); } catch (err) { reportError(err, 'gizmo'); }
    }
    this._syncSpines(true);
  }

  /**
   * Pivot for rotating / scaling a multi-selection: 'center' = the centre of the selection's
   * bounding box (default), 'average' = the average of the items' own centres, 'own' = every part
   * rotates / scales about its own pivot (the gizmo sits at the selection centre).
   */
  setPivotMode(mode) {
    this.pivotMode = ['center', 'average', 'own'].includes(mode) ? mode : 'center';
    this._syncPivot();
  }

  // ---- document sync ---------------------------------------------------------------------

  sync() {
    const doc = this.store.thing;
    const seen = new Set();
    for (const part of doc.parts) {
      seen.add(part.id);
      let o = this.partObjs.get(part.id);
      if (!o) {
        const node = new THREE.Group();
        node.userData.partId = part.id;
        this.partsRoot.add(node);
        o = { node, mesh: null, wire: null, outline: null, plane: null, key: null, outlineKey: null };
        this.partObjs.set(part.id, o);
      }
      const t = part.transform;
      o.node.position.set(t.position[0], t.position[1], t.position[2]);
      o.node.rotation.set(t.rotation[0] * D2R, t.rotation[1] * D2R, t.rotation[2] * D2R, 'XYZ');
      o.node.scale.set(t.scale[0] || 1e-4, t.scale[1] || 1e-4, t.scale[2] || 1e-4);
      o.part = part;
      const key = previewKey(doc.seed, part);
      if (key !== o.key) { o.key = key; this._attachPreview(o); }
      const okey = JSON.stringify([part.outline, part.inflate.edgeLen, part.deform || null]);
      if (okey !== o.outlineKey) { o.outlineKey = okey; this._buildOutline(o); }
    }
    for (const [id, o] of this.partObjs) {
      if (!seen.has(id)) {
        this.partsRoot.remove(o.node);
        this._disposeNodeExtras(o);
        this.partObjs.delete(id);
      }
    }
    this._syncDummies();
    this.partsRoot.updateMatrixWorld(true);
    this._applySpines();
    this._syncSpines();
    this._syncSelection();
    this._applyMaterials();
    this._applyVisibility();
    this._schedulePreview();
    this._prunePreviewCache();
    this.invalidate();
  }

  _disposeNodeExtras(o) {
    this._unwarp(o);
    if (o.outline) { o.outline.geometry.dispose(); o.outline.material.dispose(); }
    if (o.plane) { o.plane.geometry.dispose(); o.plane.material.dispose(); }
    this._disposeDeformOverlay(o);
    if (o.mesh && o.mesh.material && o.mesh.material !== this.clayMat) o.mesh.material.dispose();
  }

  _attachPreview(o) {
    const entry = this.previewCache.get(o.key);
    if (!entry) return; // keep the previous mesh until the new inflation arrives (no flicker)
    if (entry.used !== undefined) entry.used = performance.now();
    o.meshKey = o.key;
    this._unwarp(o);
    this._spineKey = null; // the new mesh is un-warped: let _applySpines redo it
    if (o.mesh) { o.node.remove(o.mesh); if (o.mesh.material !== this.clayMat) o.mesh.material.dispose(); o.mesh = null; }
    if (o.wire) { o.node.remove(o.wire); o.wire = null; }
    if (!entry || !entry.geometry) return;
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.8, metalness: 0, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    mat.onBeforeCompile = hatchHook;
    o.mesh = new THREE.Mesh(entry.geometry, mat);
    o.baseGeom = entry.geometry; // un-warped (spines warp a private copy, see _applySpines)
    o.mesh.userData.partId = o.node.userData.partId;
    o.wire = new THREE.Mesh(entry.geometry, this.wireMat);
    o.wire.raycast = noRaycast;
    o.node.add(o.mesh, o.wire);
  }

  _disposeDeformOverlay(o) {
    for (const k of ['ghost', 'axis', 'axisPivot']) {
      if (!o[k]) continue;
      o.node.remove(o[k]);
      o[k].geometry.dispose();
      o[k].material.dispose();
      o[k] = null;
    }
  }

  /** Inspector's bend section opened / closed: show the deformer axis on the selected part(s). */
  setDeformOpen(open) {
    this.deformOpen = !!open;
    this._applyVisibility();
  }

  /**
   * Outline overlay (yellow rim + faint drawing plane). For a bent / twisted / flared part the rim
   * is mapped through the same deformer as the mesh, so it sits on the bent silhouette; the flat
   * outline (what the sketch pad edits) stays as a dashed ghost on the drawing plane, and the
   * deformer axis is drawn bent along the part's middle surface with the pivot marked. The
   * extent comes from the resolved outline (the mesh's own boundary lies on that curve).
   */
  _buildOutline(o) {
    this._unwarp(o);
    this._spineKey = null; // the rim is rebuilt un-warped
    if (o.outline) { o.node.remove(o.outline); o.outline.geometry.dispose(); o.outline.material.dispose(); o.outline = null; }
    if (o.plane) { o.node.remove(o.plane); o.plane.geometry.dispose(); o.plane.material.dispose(); o.plane = null; }
    this._disposeDeformOverlay(o);
    const part = o.part;
    let pts = part.outline.points;
    if (this.teddy && typeof this.teddy.resolveOutline === 'function' && pts.length >= 3) {
      try { pts = this.teddy.resolveOutline(part.outline, { edgeLen: Math.max(0.01, part.inflate.edgeLen), jitter: 0 }) || pts; } catch { /* raw points */ }
    }
    if (!pts || pts.length < 2) return;
    const d = effectiveDeform(part); // an unbent part shows the axis it would start from
    const bent = hasDeform(d);
    const f = makeDeformer(d, deformExtent(d, pts));
    const arr = new Float32Array(pts.length * 3);
    const flat = bent ? new Float32Array(pts.length * 3) : null;
    const q = [0, 0, 0];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    pts.forEach((p, i) => {
      if (bent) { f(p[0], p[1], 0, q); arr[i * 3] = q[0]; arr[i * 3 + 1] = q[1]; arr[i * 3 + 2] = q[2]; flat[i * 3] = p[0]; flat[i * 3 + 1] = p[1]; }
      else { arr[i * 3] = p[0]; arr[i * 3 + 1] = p[1]; arr[i * 3 + 2] = 0; }
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    });
    this._buildDeformOverlay(o, d, pts, f, flat);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    o.outlineBase = arr.slice(); // un-warped rim (spines)
    o.outline = new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color: 0xffcc44, depthTest: false, transparent: true }));
    o.outline.renderOrder = 10;
    o.outline.raycast = noRaycast;
    const w = Math.max(0.05, (maxX - minX) * 1.3), h = Math.max(0.05, (maxY - minY) * 1.3);
    const pg = new THREE.PlaneGeometry(w, h);
    pg.translate((minX + maxX) / 2, (minY + maxY) / 2, 0);
    o.plane = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ color: 0x4488ff, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false }));
    o.plane.raycast = noRaycast;
    o.node.add(o.outline, o.plane);
  }

  _buildDeformOverlay(o, d, pts, f, flat) {
    const top = (obj, order) => { obj.raycast = noRaycast; obj.renderOrder = order; return obj; };
    if (flat) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(flat, 3));
      o.ghost = top(new THREE.LineLoop(g, new THREE.LineDashedMaterial({ color: 0xffcc44, dashSize: 0.012, gapSize: 0.01, transparent: true, opacity: 0.45, depthTest: false })), 9);
      o.ghost.computeLineDistances();
      o.node.add(o.ghost);
    }
    // the axis line through the pivot over the part's extent, at the middle surface (z = 0), bent
    const D2R_ = Math.PI / 180;
    const ax = Math.cos(d.angle * D2R_), ay = Math.sin(d.angle * D2R_);
    const ext = deformExtent(d, pts);
    const N = 64, a = new Float32Array((N + 1) * 3), q = [0, 0, 0];
    for (let i = 0; i <= N; i++) {
      const sv = ext.sMin + ((ext.sMax - ext.sMin) * i) / N;
      f(d.pivot[0] + ax * sv, d.pivot[1] + ay * sv, 0, q);
      a[i * 3] = q[0]; a[i * 3 + 1] = q[1]; a[i * 3 + 2] = q[2];
    }
    const ag = new THREE.BufferGeometry();
    ag.setAttribute('position', new THREE.BufferAttribute(a, 3));
    o.axis = top(new THREE.Line(ag, new THREE.LineBasicMaterial({ color: DEFORM_COLOR, depthTest: false, transparent: true })), 11);
    // pivot: a small cross in the outline plane (the pivot never moves)
    const r = Math.max(0.006, ext.length * 0.04);
    const [px, py] = d.pivot;
    const cg = new THREE.BufferGeometry();
    cg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([px - r, py, 0, px + r, py, 0, px, py - r, 0, px, py + r, 0, px, py, -r, px, py, r]), 3));
    o.axisPivot = top(new THREE.LineSegments(cg, new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true })), 12);
    o.node.add(o.axis, o.axisPivot);
  }

  // ---- spine deformers ------------------------------------------------------------------

  /** Put a part's un-warped preview geometry and outline rim back. */
  _unwarp(o) {
    if (o.warpGeom) {
      if (o.mesh && o.baseGeom) o.mesh.geometry = o.baseGeom;
      if (o.wire && o.baseGeom) o.wire.geometry = o.baseGeom;
      o.warpGeom.dispose();
      o.warpGeom = null;
    }
    if (o.rimWarped && o.outline && o.outlineBase) {
      const a = o.outline.geometry.getAttribute('position');
      a.array.set(o.outlineBase);
      a.needsUpdate = true;
      o.outline.geometry.computeBoundingSphere();
    }
    o.rimWarped = false;
  }

  /**
   * Warp the preview meshes (and outline rims) of the parts the document's spines target, live.
   * Same maths as the full build (warpPoints), one point set per fuse set (so `fade` reaches the same
   * neighbours as in the fused mesh). Recomputed only when the spines, the meshes or the transforms change.
   */
  _applySpines() {
    const doc = this.store.thing;
    const eff = effectiveSpines(doc);
    const sk = eff.length ? spinesKey(doc) : '';
    let key = sk;
    if (sk) for (const [id, o] of this.partObjs) key += `|${id}:${o.meshKey || ''}:${o.outlineKey || ''}:${o.part ? JSON.stringify(o.part.transform) + o.part.group : ''}`;
    if (key === this._spineKey) return;
    this._spineKey = key;
    for (const o of this.partObjs.values()) this._unwarp(o);
    if (!sk) { this.invalidate(); return; }
    const t0 = performance.now();
    const sets = new Map(); // fuse set -> [{ o, pi }]
    doc.parts.forEach((p, pi) => {
      const o = this.partObjs.get(p.id);
      if (!o || !o.mesh || !o.baseGeom) return;
      const f = fuseOf(p, doc);
      if (!sets.has(f)) sets.set(f, []);
      sets.get(f).push({ o, pi });
    });
    const v = new THREE.Vector3();
    for (const items of sets.values()) {
      if (!items.some((it) => eff.some((s) => spineTargetsPartIdx(s, doc, it.pi)))) continue;
      // one point set: every mesh vertex, then every rim point (rims never act as fade sources)
      const chunks = [];
      let V = 0;
      for (const it of items) {
        const base = it.o.baseGeom.getAttribute('position');
        chunks.push({ it, kind: 'mesh', start: V, n: base.count, src: base.array });
        V += base.count;
        if (it.o.outline && it.o.outlineBase) { chunks.push({ it, kind: 'rim', start: V, n: it.o.outlineBase.length / 3, src: it.o.outlineBase }); V += it.o.outlineBase.length / 3; }
      }
      const pos = new Float32Array(V * 3), pidx = new Int32Array(V), fadeSrc = new Uint8Array(V);
      for (const c of chunks) {
        const M = c.it.o.node.matrixWorld;
        for (let i = 0; i < c.n; i++) {
          v.set(c.src[3 * i], c.src[3 * i + 1], c.src[3 * i + 2]).applyMatrix4(M);
          const k = c.start + i;
          pos[3 * k] = v.x; pos[3 * k + 1] = v.y; pos[3 * k + 2] = v.z;
          pidx[k] = c.it.pi;
          fadeSrc[k] = c.kind === 'mesh' ? 1 : 0;
        }
      }
      const before = pos.slice();
      if (!warpPoints(doc, pos, pidx, { fadeSource: fadeSrc, spines: eff })) continue;
      for (const c of chunks) {
        let changed = false;
        for (let k = c.start * 3; k < (c.start + c.n) * 3; k++) if (pos[k] !== before[k]) { changed = true; break; }
        if (!changed) continue;
        const o = c.it.o;
        const inv = o.node.matrixWorld.clone().invert();
        const local = new Float32Array(c.n * 3);
        for (let i = 0; i < c.n; i++) {
          const k = c.start + i;
          if (pos[3 * k] === before[3 * k] && pos[3 * k + 1] === before[3 * k + 1] && pos[3 * k + 2] === before[3 * k + 2]) {
            local[3 * i] = c.src[3 * i]; local[3 * i + 1] = c.src[3 * i + 1]; local[3 * i + 2] = c.src[3 * i + 2]; // untouched: exact
            continue;
          }
          v.set(pos[3 * k], pos[3 * k + 1], pos[3 * k + 2]).applyMatrix4(inv);
          local[3 * i] = v.x; local[3 * i + 1] = v.y; local[3 * i + 2] = v.z;
        }
        if (c.kind === 'mesh') {
          const g = new THREE.BufferGeometry();
          g.setAttribute('position', new THREE.BufferAttribute(local, 3));
          if (o.baseGeom.index) g.setIndex(o.baseGeom.index);
          g.computeVertexNormals();
          g.computeBoundingBox();
          g.computeBoundingSphere();
          o.warpGeom = g;
          o.mesh.geometry = g;
          if (o.wire) o.wire.geometry = g;
        } else {
          const a = o.outline.geometry.getAttribute('position');
          a.array.set(local);
          a.needsUpdate = true;
          o.outline.geometry.computeBoundingSphere();
          o.rimWarped = true;
        }
      }
    }
    this.lastSpineMs = performance.now() - t0;
    this.invalidate();
  }

  /** Spines whose handles are shown: every spine in the Spine points mode, else only the active one. */
  _handleSpines() {
    const st = this.store;
    if (this.spineMode) return st.thing.spines || [];
    const a = st.activeSpine;
    return a ? [a] : [];
  }

  /** Every control point of every spine: [{ key, spineId, index, p, soft }] (soft: its spine is enabled). */
  _spinePointRecords() {
    const out = [];
    for (const s of this.store.thing.spines || []) s.points.forEach((p, i) => out.push({ key: s.id + ':' + i, spineId: s.id, index: i, p, soft: s.enabled !== false }));
    return out;
  }

  /** Soft-selection weights to show (Map key -> w, selected = 1): the gesture's while dragging. null = off. */
  _softWeightsNow() {
    const f = this.spineFalloff;
    if (!this.spineMode || !f.on || !this.store.spinePts.size) return null;
    if (this.dragStart && this.dragStart.spine && this.dragStart.weights) return this.dragStart.weights;
    return softWeights(this._spinePointRecords(), this.store.spinePts, f);
  }

  /**
   * Spine overlay: every spine's curve (faint), the active spine's rest curve (dashed) and the handles of
   * the shown spines (_handleSpines). Soft selection: unselected handles tinted by weight and a radius
   * ring (three great circles) around each selected point.
   */
  _syncSpines(force = false) {
    const st = this.store;
    const spines = st.thing.spines || [];
    const f = this.spineFalloff;
    const key = JSON.stringify([spines, st.spineId, [...st.spinePts], this.spineMode, this.spineMode && f.on ? [f.radius, f.shape] : 0, !!(this.dragStart && this.dragStart.weights)]);
    if (!force && key === this._spineDrawKey) return;
    this._spineDrawKey = key;
    for (const c of [...this.spineRoot.children]) {
      this.spineRoot.remove(c);
      c.geometry.dispose();
      c.material.dispose();
    }
    const top = (obj, order) => { obj.raycast = noRaycast; obj.renderOrder = order; obj.frustumCulled = false; return obj; };
    const line = (pts, mat) => {
      const a = new Float32Array(pts.length * 3);
      pts.forEach((p, i) => { a[3 * i] = p[0]; a[3 * i + 1] = p[1]; a[3 * i + 2] = p[2]; });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(a, 3));
      return new THREE.Line(g, mat);
    };
    const shown = new Set(this._handleSpines().map((s) => s.id));
    const weights = this._softWeightsNow();
    const on = new THREE.Color(0xffffff), soft = new THREE.Color(SOFT_COLOR), tmp = new THREE.Color();
    for (const s of spines) {
      const active = s.id === st.spineId;
      const handles = shown.has(s.id);
      const col = s.enabled === false ? 0x8a9096 : SPINE_COLOR;
      this.spineRoot.add(top(line(sampleSpineCurve(s.points, 16), new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: active ? 1 : handles ? (s.enabled === false ? 0.45 : 0.8) : 0.4, depthTest: false })), active ? 22 : 20));
      if (!handles) continue;
      if (active) {
        const rest = top(line(sampleSpineCurve(s.rest, 16), new THREE.LineDashedMaterial({ color: col, dashSize: 0.015, gapSize: 0.012, transparent: true, opacity: 0.4, depthTest: false })), 21);
        rest.computeLineDistances();
        this.spineRoot.add(rest);
      }
      const n = s.points.length;
      const a = new Float32Array(n * 3), c = new Float32Array(n * 3);
      const off = new THREE.Color(col);
      s.points.forEach((p, i) => {
        a[3 * i] = p[0]; a[3 * i + 1] = p[1]; a[3 * i + 2] = p[2];
        const k = s.id + ':' + i;
        const w = weights && !st.spinePts.has(k) ? weights.get(k) || 0 : 0;
        const cc = st.spinePts.has(k) ? on : w > 0 ? tmp.copy(off).lerp(soft, 0.25 + 0.75 * w) : off;
        c[3 * i] = cc.r; c[3 * i + 1] = cc.g; c[3 * i + 2] = cc.b;
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(a, 3));
      g.setAttribute('color', new THREE.BufferAttribute(c, 3));
      const pts = top(new THREE.Points(g, new THREE.PointsMaterial({ size: s.enabled === false ? 7 : 9, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true, opacity: s.enabled === false ? 0.7 : 1 })), 23);
      pts.userData.spineId = s.id;
      this.spineRoot.add(pts);
    }
    if (weights && f.radius > 0) {
      // radius: three great circles around each selected point (where the falloff reaches 0)
      const sel = this.store.spinePointList.slice(0, SOFT_RINGS_MAX);
      const SEG = 40;
      const a = new Float32Array(sel.length * 3 * SEG * 2 * 3);
      let o = 0;
      for (const q of sel) {
        const p = this.store.getSpine(q.spineId).points[q.index];
        for (let ax = 0; ax < 3; ax++) {
          for (let j = 0; j < SEG; j++) {
            for (const t of [j, j + 1]) {
              const ang = (t / SEG) * Math.PI * 2, u = Math.cos(ang) * f.radius, v = Math.sin(ang) * f.radius;
              const d = ax === 0 ? [0, u, v] : ax === 1 ? [u, 0, v] : [u, v, 0];
              a[o++] = p[0] + d[0]; a[o++] = p[1] + d[1]; a[o++] = p[2] + d[2];
            }
          }
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(a, 3));
      const rings = top(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: SOFT_COLOR, transparent: true, opacity: 0.35, depthTest: false })), 19);
      rings.userData.falloffRings = sel.length;
      this.spineRoot.add(rings);
    }
    this.invalidate();
  }

  /** Spine selection changed (store 'spine' event). */
  onSpine() {
    this._syncSpines(true);
    this._syncPivot();
    this.invalidate();
  }

  /** Screen position (client px) of a world point, or null behind the camera. */
  _spineScreen(p, rect, v = new THREE.Vector3()) {
    v.set(p[0], p[1], p[2]).project(this.camera);
    if (v.z > 1 || v.z < -1) return null;
    return [rect.left + (v.x + 1) / 2 * rect.width, rect.top + (1 - v.y) / 2 * rect.height];
  }

  /** Shown control point under the cursor (nearest within SPINE_PICK_PX): 'spineId:index' or null. */
  _spineHandleAt(e) {
    if (this.paintTool) return null;
    const list = this._handleSpines();
    if (!list.length) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    const v = new THREE.Vector3();
    let best = null, bd = SPINE_PICK_PX;
    for (const s of list) s.points.forEach((p, i) => {
      const xy = this._spineScreen(p, rect, v);
      if (!xy) return;
      const d = Math.hypot(xy[0] - e.clientX, xy[1] - e.clientY);
      if (d <= bd) { bd = d; best = s.id + ':' + i; }
    });
    return best;
  }

  /** Keys of the shown control points inside a marquee rectangle (client px). */
  _spineKeysInRect(m) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    const x0 = Math.min(m.x0, m.x1), x1 = Math.max(m.x0, m.x1), y0 = Math.min(m.y0, m.y1), y1 = Math.max(m.y0, m.y1);
    const v = new THREE.Vector3();
    const out = [];
    for (const s of this._handleSpines()) s.points.forEach((p, i) => {
      const xy = this._spineScreen(p, rect, v);
      if (xy && xy[0] >= x0 && xy[0] <= x1 && xy[1] >= y0 && xy[1] <= y1) out.push(s.id + ':' + i);
    });
    return out;
  }

  _spinePointHint() {
    if (!this.hooks.onHint) return;
    const n = this.store.spinePts.size;
    const nS = new Set([...this.store.spinePts].map((k) => k.slice(0, k.lastIndexOf(':')))).size;
    this.hooks.onHint(n ? `${n} spine point${n > 1 ? 's' : ''} selected${nS > 1 ? ` on ${nS} spines` : ''} — W / E / R: move, rotate or scale them with the gizmo` : 'No spine point selected');
  }

  /**
   * Click on a shown control point: select it (Shift / Ctrl / Cmd toggles). In the Spine points mode
   * the clicked point's spine becomes the inspected one and other spines' points stay selected.
   * Returns true if one was hit.
   */
  _pickSpinePoint(e) {
    const k = this._spineHandleAt(e);
    if (!k) return false;
    const toggle = e.shiftKey || e.ctrlKey || e.metaKey;
    const willBeOn = !toggle || !this.store.spinePts.has(k);
    const opts = this.spineMode && willBeOn ? { spineId: k.slice(0, k.lastIndexOf(':')) } : {};
    if (toggle) this.store.setSpinePoints([k], { toggle: true, ...opts });
    else this.store.setSpinePoints([k], opts);
    this._spinePointHint();
    return true;
  }

  /** Spine points mode click (no drag): a handle is picked; empty space without modifiers clears the points. */
  _spineClick(e, op) {
    if (this._pickSpinePoint(e)) return;
    if (op === 'replace' && this.store.spinePts.size) { this.store.setSpinePoints([]); this._spinePointHint(); }
  }

  /** Spine points mode marquee result: replace / add / remove the points; the inspected spine follows. */
  _applySpineSelection(keys, op) {
    const st = this.store;
    const before = st.spinePts.size;
    if (op === 'remove') st.setSpinePoints(keys, { remove: true });
    else {
      const onActive = (k) => !!st.spineId && k.startsWith(st.spineId + ':');
      const keepActive = keys.some(onActive) || (op === 'add' && [...st.spinePts].some(onActive));
      const sid = keys.length ? (keepActive ? st.spineId : keys[0].slice(0, keys[0].lastIndexOf(':'))) : undefined;
      st.setSpinePoints(keys, { add: op === 'add', spineId: sid });
    }
    const n = st.spinePts.size;
    if (this.hooks.onHint) {
      const delta = op === 'remove' ? ` (${before - n} removed)` : op === 'add' ? ` (${Math.max(0, n - before)} added)` : '';
      this.hooks.onHint(`${n} spine point${n === 1 ? '' : 's'} selected${delta}`);
    }
  }

  /** Ctrl+A in the Spine points mode: every shown control point. Returns the count. */
  selectAllSpinePoints() {
    const keys = [];
    for (const s of this._handleSpines()) s.points.forEach((_, i) => keys.push(s.id + ':' + i));
    const sid = this.store.spineId && keys.some((k) => k.startsWith(this.store.spineId + ':')) ? this.store.spineId : keys.length ? keys[0].slice(0, keys[0].lastIndexOf(':')) : undefined;
    this.store.setSpinePoints(keys, { spineId: sid });
    this._spinePointHint();
    return keys.length;
  }

  /** Selected spine points with their positions: [{ spineId, index, p: [x,y,z] }]. */
  _spineGizmoPoints() {
    if (this.paintTool || this.selectTool) return [];
    const out = [];
    for (const q of this.store.spinePointList) {
      const s = this.store.getSpine(q.spineId);
      if (s && s.points[q.index]) out.push({ ...q, p: s.points[q.index] });
    }
    return out;
  }

  /**
   * Soft selection for a spine gesture (dragStart st): unselected points of enabled spines within the
   * falloff radius of the nearest selected point, measured at gesture start, with their weights. Called
   * again when the radius changes mid-drag: points that drop out get weight 0 (back to where they were).
   */
  _spineSoftItems(st) {
    const f = this.spineFalloff;
    const prev = st.soft || [];
    st.soft = [];
    st.weights = null;
    if (this.spineMode && f.on) {
      if (!st.records) st.records = this._spinePointRecords().map((r) => ({ ...r, p: r.p.slice() }));
      const sel = new Set(st.pts.map((q) => q.spineId + ':' + q.index));
      const w = softWeights(st.records, sel, f);
      st.weights = w;
      st.soft = st.records.filter((r) => !sel.has(r.key) && w.has(r.key)).map((r) => ({ key: r.key, spineId: r.spineId, index: r.index, p: r.p, w: w.get(r.key) }));
    }
    const now = new Set(st.soft.map((q) => q.key));
    for (const q of prev) if (!now.has(q.key)) st.soft.push({ ...q, w: 0 });
  }

  // ---- dummy planes ----------------------------------------------------------------------

  _syncDummies() {
    const list = this.store.thing.dummies || [];
    const seen = new Set();
    for (const d of list) {
      seen.add(d.id);
      let o = this.dummyObjs.get(d.id);
      if (!o) {
        const node = new THREE.Group();
        node.userData.dummyId = d.id;
        const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
          color: 0x55bb99, transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false,
        }));
        plane.userData.dummyId = d.id;
        plane.renderOrder = 1;
        const bg = new THREE.BufferGeometry();
        bg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
        const border = new THREE.LineLoop(bg, new THREE.LineBasicMaterial({ color: 0x55bb99, transparent: true }));
        border.raycast = noRaycast;
        border.renderOrder = 9;
        const tg = new THREE.BufferGeometry();
        tg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 1, -0.15, 0, 0.75, 0, 0, 1, 0.15, 0, 0.75, 0, 0, 1]), 3));
        const tick = new THREE.LineSegments(tg, new THREE.LineBasicMaterial({ color: 0x55bb99, transparent: true }));
        tick.raycast = noRaycast;
        node.add(plane, border, tick);
        this.dummyRoot.add(node);
        o = { node, plane, border, tick };
        this.dummyObjs.set(d.id, o);
      }
      o.dummy = d;
      o.node.position.fromArray(d.position);
      o.node.rotation.set(d.rotation[0] * D2R, d.rotation[1] * D2R, d.rotation[2] * D2R, 'XYZ');
      o.plane.scale.set(d.size[0], d.size[1], 1);
      o.border.scale.set(d.size[0], d.size[1], 1);
      o.tick.scale.setScalar(clamp(Math.min(d.size[0], d.size[1]) * 0.15, 0.04, 0.4));
    }
    for (const [id, o] of this.dummyObjs) {
      if (seen.has(id)) continue;
      this.dummyRoot.remove(o.node);
      o.node.traverse((c) => { if (c.geometry) c.geometry.dispose(); if (c.material) c.material.dispose(); });
      this.dummyObjs.delete(id);
    }
    this.dummyRoot.updateMatrixWorld(true);
  }

  // ---- preview scheduling ----------------------------------------------------------------

  _schedulePreview() {
    if (this._previewTimer) return;
    this._previewTimer = setTimeout(() => { this._previewTimer = null; this._runPreview(); }, 30);
  }

  async _runPreview() {
    if (!this.hooks.requestPreview) return;
    if (this.previewBusy) { this.previewAgain = true; return; }
    const doc = this.store.thing;
    const need = [];
    for (const part of doc.parts) {
      const key = previewKey(doc.seed, part);
      if (!this.previewCache.has(key) && !this.inflight.has(key)) need.push({ id: part.id, key, outline: part.outline, inflate: part.inflate, deform: part.deform });
    }
    if (!need.length) return;
    // selected parts first so editing feels immediate
    const sel = new Set(this.store.selectedIds);
    need.sort((a, b) => sel.has(b.id) - sel.has(a.id));
    this.previewBusy = true;
    for (const n of need) this.inflight.add(n.key);
    try {
      const res = await this.hooks.requestPreview(doc.seed, need);
      for (const r of res.results || []) {
        if (r.mesh) {
          let geometry = null;
          try { geometry = meshToGeometry(r.mesh, { linearColors: false }); } catch (e) { reportError(e, 'preview geometry'); }
          this.previewCache.set(r.key, { geometry, data: { positions: r.mesh.positions, indices: r.mesh.indices, info: r.info || null }, error: null, used: performance.now() });
        } else {
          this.previewCache.set(r.key, { geometry: null, data: null, error: r.error, used: performance.now() });
          const p = this.store.getPart(r.id);
          log(`inflate failed for ${p ? p.name : r.id}: ${r.error}`, 'warn');
        }
      }
      for (const o of this.partObjs.values()) if (o.meshKey !== o.key && this.previewCache.has(o.key)) this._attachPreview(o);
      this._applySpines();
      this._applyMaterials();
      this._applyVisibility();
      this._syncPivot(); // centroid of a multi-selection depends on the mesh bounds
      this.invalidate();
      if (this.hooks.onPreviewUpdated) this.hooks.onPreviewUpdated();
    } catch (e) {
      if (!e || !e.cancelled) {
        reportError(e, 'preview');
        // mark as failed so we do not spin; edits produce new keys and retry
        for (const n of need) this.previewCache.set(n.key, { geometry: null, data: null, error: String(e && e.message), used: performance.now() });
      }
    } finally {
      for (const n of need) this.inflight.delete(n.key);
      this.previewBusy = false;
      if (this.previewAgain) { this.previewAgain = false; this._schedulePreview(); }
    }
  }

  _prunePreviewCache() {
    if (this.previewCache.size < 400) return;
    const live = new Set([...this.partObjs.values()].flatMap((o) => [o.key, o.meshKey]));
    const entries = [...this.previewCache.entries()].filter(([k]) => !live.has(k)).sort((a, b) => a[1].used - b[1].used);
    for (const [k, v] of entries.slice(0, entries.length - 150)) {
      if (v.geometry) v.geometry.dispose();
      this.previewCache.delete(k);
    }
  }

  /** Local-space preview data for the sketch pad's tracing reference. */
  /**
   * Orthographic flat-colour render of some parts' preview meshes onto a plane, for the sketch
   * pad's reference silhouettes (a few ms on the GPU instead of rasterising every triangle with
   * Canvas2D). frameMatrix: column-major 4×4 (the plane's transform; view looks down its −Z);
   * rect in plane-local units; W×H pixels; items [{id, color}]. Returns {canvas, missing: ids
   * without a preview mesh}. The canvas is reused: copy it before the next call.
   */
  renderSilhouettes(frameMatrix, rect, W, H, items) {
    if (!this.silRenderer) {
      const cv = document.createElement('canvas');
      this.silRenderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true, preserveDrawingBuffer: true });
      this.silRenderer.setClearColor(0x000000, 0);
      this.silScene = new THREE.Scene();
      this.silCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1000, 1000);
      this.silCam.matrixAutoUpdate = false;
      this.silMats = new Map();
      this.silPool = [];
      // a light from the viewer plus plenty of fill: enough shading to read the forms
      this.silLight = new THREE.DirectionalLight(0xffffff, 2.4);
      this.silScene.add(this.silLight, this.silLight.target, new THREE.AmbientLight(0xffffff, 1.3));
    }
    const r = this.silRenderer;
    if (r.domElement.width !== W || r.domElement.height !== H) r.setSize(W, H, false);
    const cam = this.silCam;
    cam.left = rect.x0; cam.right = rect.x1; cam.top = rect.y1; cam.bottom = rect.y0;
    cam.updateProjectionMatrix();
    cam.matrix.fromArray(frameMatrix);
    cam.updateMatrixWorld(true);
    this.silLight.position.set(frameMatrix[8] + 0.35 * frameMatrix[0] + 0.5 * frameMatrix[4], frameMatrix[9] + 0.35 * frameMatrix[1] + 0.5 * frameMatrix[5], frameMatrix[10] + 0.35 * frameMatrix[2] + 0.5 * frameMatrix[6]);
    const missing = [];
    let n = 0;
    for (const it of items) {
      const o = this.partObjs.get(it.id);
      if (!o || !o.mesh || !o.mesh.geometry) { missing.push(it.id); continue; }
      o.node.updateMatrixWorld(true);
      const color = it.color || '#888888';
      let mat = this.silMats.get(color);
      if (!mat) {
        // see-through shells: no depth test, so no part ever hides another; front faces only, so a
        // part is not blended twice with its own far side
        mat = new THREE.MeshLambertMaterial({ color: new THREE.Color(color), side: THREE.FrontSide, transparent: true, opacity: 0.42, depthTest: false, depthWrite: false });
        this.silMats.set(color, mat);
      }
      let m = this.silPool[n];
      if (!m) { m = new THREE.Mesh(undefined, mat); m.matrixAutoUpdate = false; m.frustumCulled = false; this.silPool[n] = m; this.silScene.add(m); }
      m.geometry = o.baseGeom || o.mesh.geometry; // the pad works un-warped (spines)
      m.material = mat;
      m.matrix.copy(o.mesh.matrixWorld);
      m.matrixWorld.copy(o.mesh.matrixWorld);
      m.visible = true;
      n++;
    }
    for (let i = n; i < this.silPool.length; i++) this.silPool[i].visible = false;
    r.render(this.silScene, cam);
    for (let i = 0; i < n; i++) this.silPool[i].geometry = undefined; // don't pin old geometries
    for (let i = 0; i < n; i++) this.silPool[i].visible = false;
    return { canvas: r.domElement, missing };
  }

  getPreviewData(partId) {
    const o = this.partObjs.get(partId);
    if (!o) return null;
    const e = this.previewCache.get(o.key);
    return e && e.data ? e.data : null;
  }

  previewErrors() {
    const out = [];
    for (const o of this.partObjs.values()) {
      const e = this.previewCache.get(o.key);
      if (e && e.error) out.push({ id: o.node.userData.partId, error: e.error });
    }
    return out;
  }

  // ---- full build ------------------------------------------------------------------------

  /**
   * key: everything the build depends on. geomKey: only what affects geometry/UVs — while it
   * still matches, a stale full build stays on screen (paint / AO / plane edits rebuild without
   * flashing back to the preview parts).
   */
  setCurrentBuildKey(key, geomKey = null) {
    this.currentBuildKey = key;
    this.currentGeomKey = geomKey;
    this._applyVisibility();
    this.invalidate();
  }

  get fullIsCurrent() {
    return !!(this.full && this.full.key === this.currentBuildKey);
  }

  /** The full build is what the viewport is showing (current, or stale paint over current geometry). */
  get fullShown() {
    return !!(this.opts.mode === 'full' && this.full &&
      (this.full.key === this.currentBuildKey || (this.full.geomKey != null && this.full.geomKey === this.currentGeomKey)));
  }

  /** Mark the displayed full build as matching key (fast touch-up path). */
  adoptBuildKey(key, geomKey) {
    if (this.full) { this.full.key = key; if (geomKey != null) this.full.geomKey = geomKey; }
    this.setCurrentBuildKey(key, geomKey);
  }

  setFullResult(result, key, geomKey = null) {
    this.clearFull();
    if (!result || !Array.isArray(result.meshes)) return;
    const group = new THREE.Group();
    let texture = null, normalTex = null;
    if (result.image && result.image.data && result.image.width && result.image.height) {
      try { texture = imageTexture(result.image, true); } catch (e) { reportError(e, 'texture'); texture = null; }
      const nm = result.image.normalMap;
      if (texture && nm && nm.data && nm.width && nm.height) {
        try { normalTex = imageTexture(nm, false); } catch (e) { reportError(e, 'normal map'); normalTex = null; }
      }
    }
    const makeMeshes = (list, parent) => {
      const out = [];
      for (const m of list || []) {
        try {
          const geometry = fullGeometry(m);
          const mesh = new THREE.Mesh(geometry, this.clayMat);
          mesh.name = m.name || '';
          mesh.userData.partIds = m.partIds || null;
          const wire = new THREE.Mesh(geometry, this.wireMat);
          wire.raycast = noRaycast;
          mesh.add(wire);
          mesh.userData.wire = wire;
          parent.add(mesh);
          out.push(mesh);
        } catch (e) { reportError(e, 'full mesh ' + (m && m.name)); }
      }
      return out;
    };
    const meshes = makeMeshes(result.meshes, group);
    const catchers = [];
    for (const c of result.catchers || []) {
      try {
        if (!c || !c.positions || !c.indices) continue;
        const V = c.positions.length / 3;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(c.positions, 3));
        g.setIndex(new THREE.BufferAttribute(c.indices, 1));
        const col = new Float32Array(V * 4);
        const hasAo = c.ao && c.ao.length === V;
        const rgba = c.colors && c.colors.length === V * 4;
        for (let i = 0; i < V; i++) col[i * 4 + 3] = hasAo ? 1 - c.ao[i] : rgba ? c.colors[i * 4 + 3] : 0.5;
        g.setAttribute('color', new THREE.BufferAttribute(col, 4));
        g.computeBoundingSphere();
        const mesh = new THREE.Mesh(g, this.catcherMat);
        mesh.name = c.name || 'shadow';
        mesh.raycast = noRaycast;
        mesh.renderOrder = 2;
        group.add(mesh);
        catchers.push(mesh);
      } catch (e) { reportError(e, 'shadow catcher ' + (c && c.name)); }
    }
    // normal map: tangent space, +Y up (OpenGL / glTF) and our uvs are v-up with a flipY texture,
    // which is three.js' own convention -> normalScale (1, 1), with or without a tangent attribute
    const texOpts = { map: texture, roughness: 0.9, metalness: 0, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };
    this.texMat = texture ? new THREE.MeshStandardMaterial({ ...texOpts }) : null;
    this.texAoMat = texture ? new THREE.MeshStandardMaterial({ ...texOpts, vertexColors: true }) : null;
    // levels of detail: kept raw, THREE objects are made the first time a LOD is shown
    const lods = Array.isArray(result.lods) ? result.lods.filter((s) => Array.isArray(s) && s.length) : [];
    this.fullRoot.add(group);
    this.full = { group, meshes, catchers, key, geomKey, texture, normalTex, raw: result, lods: lods.map((raw) => ({ raw, group: null, meshes: null })) };
    if (this.lodIndex > lods.length) this.lodIndex = 0;
    this._renderLodBar();
    this._applyNormalMap();
    this._applyLod();
    this._applyMaterials();
    this._applyVisibility();
    this.invalidate();
  }

  /** Triangle count of LOD i of the shown full build (0 = the full build). */
  lodTriangles(i) {
    const f = this.full;
    if (!f) return 0;
    const list = i === 0 ? f.raw.meshes : f.lods[i - 1] && f.lods[i - 1].raw;
    return (list || []).reduce((a, m) => a + (m && m.indices ? m.indices.length / 3 : 0), 0);
  }

  _renderLodBar() {
    const bar = this.lodBar;
    bar.innerHTML = '';
    const f = this.full;
    if (!f || !f.lods.length) { bar.hidden = true; return; }
    const k = (n) => (n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
    for (let i = 0; i <= f.lods.length; i++) {
      const tex = i === 0 || f.lods[i - 1].raw.some((m) => m.uvs && m.uvs.length);
      const b = document.createElement('button');
      b.className = 'seg' + (i === this.lodIndex ? ' on' : '');
      b.textContent = `LOD${i}`;
      b.title = `${k(this.lodTriangles(i))} triangles${tex ? '' : ' · untextured: shown with its vertex colours'}`;
      b.addEventListener('click', () => this.setLod(i));
      bar.append(b);
    }
    const info = document.createElement('span');
    info.className = 'lod-info';
    bar.append(info);
    this._lodInfo = info;
    this._lodInfo.textContent = k(this.lodTriangles(this.lodIndex)) + ' tris';
  }

  setLod(i) {
    const n = this.full ? this.full.lods.length : 0;
    this.lodIndex = clamp(Math.floor(i) || 0, 0, n);
    for (const [j, b] of [...this.lodBar.querySelectorAll('button')].entries()) b.classList.toggle('on', j === this.lodIndex);
    if (this._lodInfo) {
      const t = this.lodTriangles(this.lodIndex);
      this._lodInfo.textContent = (t >= 10000 ? (t / 1000).toFixed(1) + 'k' : t) + ' tris';
    }
    this._applyLod();
    this._applyMaterials();
    this._applyVisibility();
    if (this.hooks.onLod) this.hooks.onLod(this.lodIndex);
  }

  /** Meshes currently displayed for the full build (LOD0 or the chosen LOD). */
  get shownMeshes() {
    const f = this.full;
    if (!f) return [];
    if (this.lodIndex > 0 && f.lods[this.lodIndex - 1] && f.lods[this.lodIndex - 1].meshes) return f.lods[this.lodIndex - 1].meshes;
    return f.meshes;
  }

  _applyLod() {
    const f = this.full;
    if (!f) return;
    if ((this.paintTool || this.driverPreview) && this.lodIndex) { // painting / weight preview work on LOD0
      this.lodIndex = 0;
      for (const [j, b] of [...this.lodBar.querySelectorAll('button')].entries()) b.classList.toggle('on', j === 0);
    }
    const want = this.lodIndex;
    if (want > 0) {
      const L = f.lods[want - 1];
      if (L && !L.group) {
        L.group = new THREE.Group();
        const mk = [];
        for (const m of L.raw) {
          try {
            const geometry = fullGeometry(m);
            const mesh = new THREE.Mesh(geometry, this.clayMat);
            mesh.name = m.name || '';
            mesh.raycast = noRaycast; // picking / painting always uses LOD0
            const wire = new THREE.Mesh(geometry, this.wireMat);
            wire.raycast = noRaycast;
            mesh.add(wire);
            mesh.userData.wire = wire;
            L.group.add(mesh);
            mk.push(mesh);
          } catch (e) { reportError(e, 'LOD mesh ' + (m && m.name)); }
        }
        L.meshes = mk;
        f.group.add(L.group);
      }
    }
    // LOD0 meshes stay pick / paint targets (raycasting ignores visibility); only one LOD is drawn
    for (const m of f.meshes) m.visible = want === 0;
    f.lods.forEach((L, i) => { if (L.group) L.group.visible = want === i + 1; });
  }

  _applyNormalMap() {
    const tex = this.full && this.opts.normalMap ? this.full.normalTex : null;
    for (const m of [this.texMat, this.texAoMat]) {
      if (!m) continue;
      if (m.normalMap !== tex) { m.normalMap = tex; m.needsUpdate = true; }
      m.normalScale.set(1, this.opts.normalFlipY ? -1 : 1);
    }
    this.invalidate();
  }

  get hasNormalMap() { return !!(this.full && this.full.normalTex); }

  /**
   * Greyscale paint-rule weight on the full build (LOD0): weights = [Float32Array per mesh] (0..1),
   * or null to go back to normal shading.
   */
  setDriverPreview(weights) {
    const f = this.full;
    if (f) for (const m of f.meshes) { const ud = m.geometry.userData; ud.driver = null; }
    this.driverPreview = null;
    if (weights && f) {
      f.meshes.forEach((m, i) => {
        const w = weights[i];
        const V = m.geometry.getAttribute('position').count;
        if (!w || w.length !== V) return;
        const a = new Float32Array(V * 3);
        for (let k = 0; k < V; k++) { const v = Math.min(1, Math.max(0, w[k])); a[k * 3] = a[k * 3 + 1] = a[k * 3 + 2] = v * v; } // ~sRGB-ish ramp in linear
        m.geometry.userData.driver = new THREE.BufferAttribute(a, 3);
      });
      this.driverPreview = { on: true };
    }
    this._applyLod();
    this._applyMaterials();
    this._applyVisibility();
  }

  /** Replace the displayed texture pixels (fast touch-up path). */
  updateTextureImage(image) {
    const tex = this.full && this.full.texture;
    if (!tex || !image || !image.data) return false;
    const cv = tex.image;
    if (cv.width !== image.width || cv.height !== image.height) return false;
    const data = image.data instanceof Uint8ClampedArray ? image.data : new Uint8ClampedArray(image.data);
    cv.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(data, image.width, image.height), 0, 0);
    tex.needsUpdate = true;
    // paintTouchups keeps image.normalMap consistent: refresh it too
    const nt = this.full.normalTex, nm = image.normalMap;
    if (nt && nm && nm.data && nt.image.width === nm.width && nt.image.height === nm.height) {
      const nd = nm.data instanceof Uint8ClampedArray ? nm.data : new Uint8ClampedArray(nm.data);
      nt.image.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(nd, nm.width, nm.height), 0, 0);
      nt.needsUpdate = true;
    }
    this.invalidate();
    return true;
  }

  get hasAO() { return !!(this.full && this.full.meshes.some((m) => m.geometry.userData.aoColor)); }
  get hasVcolors() { return !!(this.full && this.shownMeshes.some((m) => m.geometry.userData.vcolors)); }

  clearFull() {
    if (!this.full) return;
    this.fullRoot.remove(this.full.group);
    for (const m of this.full.meshes) m.geometry.dispose();
    for (const L of this.full.lods || []) for (const m of L.meshes || []) m.geometry.dispose();
    for (const m of this.full.catchers || []) m.geometry.dispose();
    if (this.full.normalTex) this.full.normalTex.dispose();
    this.driverPreview = null;
    if (this.full.texture) this.full.texture.dispose();
    if (this.texMat) { this.texMat.dispose(); this.texMat = null; }
    if (this.texAoMat) { this.texAoMat.dispose(); this.texAoMat = null; }
    this.full = null;
  }

  // ---- materials / visibility ------------------------------------------------------------

  _applyMaterials() {
    const sel = new Set(this.store.selectedIds);
    const primary = this.store.primaryId;
    const shading = this.opts.shading;
    const groupsOn = !!this.opts.showGroups;
    const ginfo = groupsOn ? this._groupInfo() : null;
    for (const [id, o] of this.partObjs) {
      if (!o.mesh || !o.part) continue;
      const m = o.mesh.material;
      const gi = ginfo && ginfo.get(fuseOf(o.part, this.store.thing));
      if (gi) m.color.set(gi.color);
      else if (shading === 'clay' || shading === 'ao') m.color.set(0xc9c4bc);
      else m.color.set(o.part.color || '#888888');
      setHatch(m, !!(gi && !gi.merged));
      m.emissive.set(id === primary ? 0x3a2a00 : sel.has(id) ? 0x2a1d00 : 0x000000);
      const sub = o.part.op === 'subtract';
      if (m.transparent !== sub) { m.transparent = sub; m.needsUpdate = true; }
      m.opacity = sub ? 0.35 : 1;
      m.depthWrite = !sub;
      if (sub) m.color.set(0xff5544);
    }
    if (this.full) {
      const aoOn = !!this.opts.ao;
      const lodUntextured = (mesh) => !mesh.geometry.getAttribute('uv');
      for (const mesh of this.shownMeshes) {
        const g = mesh.geometry, ud = g.userData;
        const hasUv = !!g.getAttribute('uv');
        const ao = aoOn && ud.aoColor;
        const gi = ginfo && ginfo.get(mesh.name);
        if (this.driverPreview && ud.driver) {
          setColorAttr(g, ud.driver);
          mesh.material = this.aoOnlyMat;
          continue;
        }
        if (gi) {
          setColorAttr(g, ao ? ud.aoColor : null);
          mesh.material = this._groupMat(gi.color, !gi.merged, !!ao);
          continue;
        }
        if (shading === 'vcolors' || (shading === 'textured' && this.lodIndex > 0 && lodUntextured(mesh))) {
          // exported COLOR_0 (settings.vertexColors) — and what untextured LODs look like
          const attr = ud.vcolors || (ao ? ud.vcolorAo || ud.aoColor : ud.vcolor);
          setColorAttr(g, attr);
          mesh.material = attr ? this.vcolMat : this.clayMat;
          continue;
        }
        if (shading === 'ao') {
          if (ud.aoColor) { setColorAttr(g, ud.aoColor); mesh.material = this.aoOnlyMat; }
          else { setColorAttr(g, ud.vcolor); mesh.material = this.clayMat; }
        } else if (shading === 'clay') {
          setColorAttr(g, ao ? ud.aoColor : ud.vcolor);
          mesh.material = ao ? this.clayAoMat : this.clayMat;
        } else if (shading === 'textured' && this.texMat && hasUv) {
          // settings.ao.intoTexture: the texture already contains the AO -> don't multiply it twice
          const aoTex = ao && !this.opts.aoInTexture;
          setColorAttr(g, aoTex ? ud.aoColor : ud.vcolor);
          mesh.material = aoTex ? this.texAoMat : this.texMat;
        } else {
          const attr = ao ? (ud.vcolorAo || ud.aoColor) : ud.vcolor;
          setColorAttr(g, attr);
          mesh.material = attr ? this.vcolMat : this.clayMat;
        }
      }
    }
    this.wireMat.visible = !!this.opts.wireframe;
    this.invalidate();
  }

  /** group name -> { color, merged } in document order ("show groups" overlay). */
  _groupInfo() {
    const out = new Map();
    let i = 0;
    for (const [name, g] of analyzeGroups(this.store.thing)) out.set(name, { color: groupColor(i++), merged: g.merged });
    return out;
  }

  _groupMat(color, hatch, ao) {
    this.groupMats = this.groupMats || new Map();
    const k = `${color}|${hatch ? 1 : 0}|${ao ? 1 : 0}`;
    let m = this.groupMats.get(k);
    if (!m) {
      m = new THREE.MeshStandardMaterial({ color: new THREE.Color(color), vertexColors: ao, roughness: 0.85, metalness: 0, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
      m.onBeforeCompile = hatchHook;
      setHatch(m, hatch);
      this.groupMats.set(k, m);
    }
    return m;
  }

  _applyVisibility() {
    const showFull = this.fullShown;
    this.fullRoot.visible = showFull;
    const sel = new Set(this.store.selectedIds);
    const primary = this.store.primaryId;
    for (const [id, o] of this.partObjs) {
      // hidden part (outliner eye): nothing of it is drawn or pickable (it stays in the document)
      const hid = !!(o.part && o.part.hidden);
      o.node.visible = !hid;
      if (o.mesh) o.mesh.visible = !showFull && !hid;
      if (o.wire) o.wire.visible = !showFull && !hid && !!this.opts.wireframe;
      const isSel = sel.has(id);
      const show = !!this.opts.planes || isSel;
      if (o.outline) {
        o.outline.visible = show;
        o.outline.material.color.set(id === primary ? 0xffcc44 : isSel ? 0xff9f1c : 0x88aaff);
        o.outline.material.opacity = isSel ? 1 : 0.6;
      }
      if (o.plane) o.plane.visible = !!this.opts.planes;
      // deformer overlay: on selected parts that are bent (or all selected while the section is open)
      const p = o.part;
      const showAxis = isSel && !!p && (this.deformOpen || hasDeform(p.deform));
      if (o.axis) o.axis.visible = showAxis;
      if (o.axisPivot) o.axisPivot.visible = showAxis;
      if (o.ghost) o.ghost.visible = isSel || !!this.opts.planes;
    }
    if (this.full) {
      for (const m of this.full.meshes) if (m.userData.wire) m.userData.wire.visible = !!this.opts.wireframe;
      for (const L of this.full.lods) for (const m of L.meshes || []) if (m.userData.wire) m.userData.wire.visible = !!this.opts.wireframe;
      for (const c of this.full.catchers || []) c.visible = !!this.opts.ao;
    }
    this.lodBar.hidden = !(showFull && this.full && this.full.lods.length);
    for (const [id, o] of this.dummyObjs) {
      const isSel = sel.has(id);
      const d = o.dummy || {};
      const base = d.occlude === false ? 0x8a9096 : 0x55bb99;
      const col = id === primary ? 0xffcc44 : isSel ? 0xff9f1c : base;
      o.border.material.color.set(col);
      o.tick.material.color.set(col);
      o.plane.material.color.set(isSel ? 0xffcc44 : base);
      o.plane.material.opacity = isSel ? 0.16 : d.catchShadow ? 0.07 : 0.1;
    }
    this.invalidate();
  }

  // ---- selection / gizmo -----------------------------------------------------------------

  _selectionItems() {
    const out = [];
    for (const id of this.store.selectedIds) {
      const p = this.store.getPart(id);
      if (p && this.partObjs.get(id)) { out.push({ kind: 'part', id, data: p, obj: this.partObjs.get(id) }); continue; }
      const d = this.store.getDummy(id);
      if (d && this.dummyObjs.get(id)) out.push({ kind: 'dummy', id, data: d, obj: this.dummyObjs.get(id) });
    }
    return out;
  }

  /**
   * World AABB of a part / plane. precise: from the transformed vertices (tight for rotated
   * parts); else the transformed local box (fast, looser).
   */
  _itemBox(it, box = new THREE.Box3(), precise = false) {
    box.makeEmpty();
    if (it.kind === 'part') {
      const o = it.obj;
      o.node.updateMatrixWorld(true);
      if (o.mesh && o.mesh.geometry.boundingBox) {
        if (precise) box.expandByObject(o.mesh, true);
        else box.copy(o.mesh.geometry.boundingBox).applyMatrix4(o.mesh.matrixWorld);
      } else if (o.outline) box.expandByObject(o.outline, precise);
      else box.expandByPoint(o.node.position);
    } else {
      it.obj.node.updateMatrixWorld(true);
      box.expandByObject(it.obj.plane, precise);
    }
    return box;
  }

  /** Centre of the selection's (tight) world bounding box, or null when nothing is selected. */
  selectionCenter() {
    const items = this._selectionItems();
    if (!items.length) return null;
    const box = new THREE.Box3(), tmp = new THREE.Box3();
    for (const it of items) box.union(this._itemBox(it, tmp, true));
    return box.isEmpty() ? null : box.getCenter(new THREE.Vector3()).toArray();
  }

  _syncPivot() {
    if (this.gizmoDragging) return;
    const pv = this.pivot;
    // selected spine control points take the gizmo (centroid, world axes)
    const sp = this._spineGizmoPoints();
    if (sp.length) {
      const c = [0, 0, 0];
      for (const q of sp) for (let k = 0; k < 3; k++) c[k] += q.p[k] / sp.length;
      pv.position.fromArray(c);
      pv.quaternion.identity();
      pv.scale.set(1, 1, 1);
      pv.updateMatrixWorld(true);
      if (this.gizmo.object !== pv) this.gizmo.attach(pv);
      this.invalidate();
      return;
    }
    // Spine points mode: the gizmo only ever moves spine points, never the selected parts
    const items = this.paintTool || this.selectTool || this.spineMode ? [] : this._selectionItems();
    if (!items.length) { if (this.gizmo.object) this.gizmo.detach(); this.invalidate(); return; }
    if (items.length === 1) {
      const it = items[0];
      const t = it.kind === 'part' ? it.data.transform : it.data;
      pv.position.fromArray(t.position);
      pv.rotation.set(t.rotation[0] * D2R, t.rotation[1] * D2R, t.rotation[2] * D2R, 'XYZ');
      if (it.kind === 'part') pv.scale.set(t.scale[0] || 1e-4, t.scale[1] || 1e-4, t.scale[2] || 1e-4);
      else pv.scale.set(t.size[0], t.size[1], 1);
    } else {
      const c = new THREE.Vector3();
      const box = new THREE.Box3();
      if (this.pivotMode === 'average') {
        // average of the items' own centres (the pre-"selection centre" behaviour)
        for (const it of items) c.add(this._itemBox(it, box).getCenter(new THREE.Vector3()));
        c.divideScalar(items.length);
      } else {
        // centre of the selection's tight bounding box ('own' keeps the gizmo there too)
        const tmp = new THREE.Box3();
        for (const it of items) box.union(this._itemBox(it, tmp, true));
        box.getCenter(c);
      }
      pv.position.copy(c);
      pv.quaternion.identity();
      pv.scale.set(1, 1, 1);
    }
    pv.updateMatrixWorld(true);
    if (this.gizmo.object !== pv) this.gizmo.attach(pv);
    this.invalidate();
  }

  _syncSelection() { this._syncPivot(); }

  onSelect() {
    this._syncSelection();
    this._applyMaterials();
    this._applyVisibility();
  }

  _beginGizmoDrag() {
    this.pivot.updateMatrixWorld(true);
    const sp = this._spineGizmoPoints();
    if (sp.length) {
      this.dragStart = {
        spine: true, inv: this.pivot.matrixWorld.clone().invert(), items: [],
        pts: sp.map((q) => ({ spineId: q.spineId, index: q.index, p: new THREE.Vector3().fromArray(q.p) })),
        c0: this.pivot.position.toArray(),
        key: 'spinepts:' + (this._gestureN = (this._gestureN || 0) + 1),
      };
      this._spineSoftItems(this.dragStart); // soft selection: weights fixed for the whole drag
      return;
    }
    const items = this._selectionItems().map((it) => {
      const t = it.kind === 'part' ? it.data.transform : it.data;
      return {
        kind: it.kind, id: it.id,
        pos: new THREE.Vector3().fromArray(t.position),
        posArr: t.position.slice(),
        rot: t.rotation.slice(),
        quat: new THREE.Quaternion().setFromEuler(new THREE.Euler(t.rotation[0] * D2R, t.rotation[1] * D2R, t.rotation[2] * D2R, 'XYZ')),
        scale: it.kind === 'part' ? t.scale.slice() : null,
        size: it.kind === 'dummy' ? t.size.slice() : null,
      };
    });
    // 'own' pivot: a multi-selection rotates / scales every item in place (moving is still rigid)
    const own = items.length > 1 && this.pivotMode === 'own';
    this.dragStart = { inv: this.pivot.matrixWorld.clone().invert(), items, own, key: 'gizmo:' + items.map((i) => i.id).join(',') + ':' + (this._gestureN = (this._gestureN || 0) + 1) };
  }

  /**
   * Rigid multi-transform: D = pivotNow * pivotStart⁻¹ is applied to every selected item.
   * translate / rotate: exact (D is rigid). scale: positions are scaled about the pivot and each
   * item's own scale (or a plane's size) is multiplied by how much D stretches its local axes;
   * rotations are left alone (no shear).
   */
  _onGizmoChange() {
    const st = this.dragStart;
    if (st && st.spine) {
      // spine points: D = pivotNow · pivotStart⁻¹ moves / rotates / scales them about their centroid
      this.pivot.updateMatrixWorld(true);
      const D = new THREE.Matrix4().multiplyMatrices(this.pivot.matrixWorld, st.inv);
      const moves = st.pts.map((q) => { const p = q.p.clone().applyMatrix4(D); return { spineId: q.spineId, index: q.index, pos: [round(p.x, 5), round(p.y, 5), round(p.z, 5)] }; });
      if (st.soft && st.soft.length) {
        // soft selection: the same gesture interpolated by each point's weight (src/deform/softsel.js)
        const pv = this.pivot;
        const g = { pivot: st.c0, t: [pv.position.x - st.c0[0], pv.position.y - st.c0[1], pv.position.z - st.c0[2]], q: pv.quaternion.toArray(), s: pv.scale.toArray() };
        for (const m of softGestureMoves(st.soft, g)) moves.push({ ...m, pos: m.pos.map((v) => round(v, 5)) });
      }
      if (this.hooks.moveSpinePoints) this.hooks.moveSpinePoints(moves, { coalesce: st.key, gesture: true });
      return;
    }
    if (!st || !st.items.length) return;
    this.pivot.updateMatrixWorld(true);
    const D = new THREE.Matrix4().multiplyMatrices(this.pivot.matrixWorld, st.inv);
    const mode = this.gizmo.mode;
    const dq = new THREE.Quaternion();
    if (mode === 'rotate') D.decompose(new THREE.Vector3(), dq, new THREE.Vector3());
    const D3 = new THREE.Matrix3().setFromMatrix4(D);
    const upd = new Map();
    const axis = new THREE.Vector3();
    const stretch = (q, i) => axis.set(i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0).applyQuaternion(q).applyMatrix3(D3).length();
    for (const it of st.items) {
      const p = it.pos.clone().applyMatrix4(D);
      const inPlace = st.own && mode !== 'translate';
      const out = { position: inPlace ? it.posArr.slice() : [round(p.x, 5), round(p.y, 5), round(p.z, 5)], rotation: it.rot.slice() };
      if (mode === 'rotate') {
        const q = dq.clone().multiply(it.quat);
        const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
        out.rotation = [round(e.x * R2D, 3), round(e.y * R2D, 3), round(e.z * R2D, 3)];
      }
      if (it.kind === 'part') {
        out.scale = mode === 'scale' ? it.scale.map((s, i) => round(Math.max(1e-4, s * stretch(it.quat, i)), 5)) : it.scale.slice();
      } else {
        out.size = mode === 'scale' ? it.size.map((s, i) => round(Math.max(0.001, s * stretch(it.quat, i)), 5)) : it.size.slice();
      }
      upd.set(it.id, out);
    }
    const partIds = st.items.filter((i) => i.kind === 'part').map((i) => i.id);
    this.store.update('transform', (d) => {
      for (const p of d.parts) {
        const u = upd.get(p.id);
        if (u) p.transform = { position: u.position, rotation: u.rotation, scale: u.scale };
      }
      for (const q of d.dummies || []) {
        const u = upd.get(q.id);
        if (u) { q.position = u.position; q.rotation = u.rotation; q.size = u.size; }
      }
    }, { coalesce: st.key, gesture: true, partIds });
  }

  // ---- picking / marquee -----------------------------------------------------------------

  _ndc(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  }

  /** Nearest selectable thing under the cursor: { id, distance } or null (parts and dummy planes). */
  _raycastSelectable(e) {
    this.raycaster.setFromCamera(this._ndc(e.clientX, e.clientY), this.camera);
    let best = null;
    if (this.fullRoot.visible && this.full) {
      const h = this.raycaster.intersectObjects(this.full.meshes, false)[0];
      if (h && h.face && h.object.userData.partIds) {
        const idx = h.object.userData.partIds[h.face.a];
        const part = this.store.thing.parts[idx];
        if (part) best = { id: part.id, distance: h.distance };
      }
    } else {
      const targets = [];
      for (const o of this.partObjs.values()) if (o.mesh && o.mesh.visible) targets.push(o.mesh);
      const hits = this.raycaster.intersectObjects(targets, false);
      // prefer non-subtract hits
      const h = hits.find((x) => { const p = this.store.getPart(x.object.userData.partId); return p && p.op !== 'subtract'; }) || hits[0];
      if (h) best = { id: h.object.userData.partId, distance: h.distance };
    }
    const planes = [...this.dummyObjs.values()].map((o) => o.plane);
    const dh = planes.length ? this.raycaster.intersectObjects(planes, false)[0] : null;
    if (dh && (!best || dh.distance < best.distance - 1e-6)) best = { id: dh.object.userData.dummyId, distance: dh.distance };
    return best;
  }

  /** Click: plain = select one (or clear on empty); Shift / Ctrl / Cmd = toggle. */
  _pick(e) {
    if (this.spineMode) { this._spineClick(e, e.shiftKey || e.ctrlKey || e.metaKey ? 'add' : 'replace'); return; } // never parts
    if (this._pickSpinePoint(e)) return;
    if (this.store.spinePts.size) this.store.setSpinePoints([]); // a click elsewhere leaves the spine points
    const hit = this._raycastSelectable(e);
    const id = hit ? hit.id : null;
    if (e.shiftKey || e.ctrlKey || e.metaKey) { if (id) this.store.toggleSelect(id); }
    else this.store.select(id);
  }

  _onCaptureDown(e) {
    if (e.target !== this.renderer.domElement) return;
    try {
      if (this.light.held && e.button === 0) {
        e.stopPropagation(); e.preventDefault();
        this._beginLightDrag(e);
        return;
      }
      if (this.paintTool) {
        if (e.button !== 0) return; // right = pan, middle = dolly, as usual
        const hit = this._paintHit(e.clientX, e.clientY);
        if (e.altKey) {
          e.stopPropagation(); e.preventDefault();
          if (hit) this._eyedrop(hit);
          else this.paintTool.onUnavailable?.('Alt+click on the painted model to pick its colour');
          return;
        }
        if (hit) { e.stopPropagation(); e.preventDefault(); this._beginStroke(e, hit); return; }
        if (!this.fullShown || !(this.full && this.full.texture)) this.paintTool.onUnavailable?.('Paint needs a finished full build with a texture (wait for the build)');
        return; // off the model: let OrbitControls orbit
      }
      if (e.button !== 0 || this.gizmo.axis) return;
      if (this.spineMode) {
        // Spine points mode: every left-drag is a marquee over spine handles, a click picks one
        e.stopPropagation(); e.preventDefault();
        this._beginMarquee(e, { tool: true, spine: true });
        return;
      }
      if (this.selectTool) {
        // Select tool: every plain left-drag is a marquee, a click picks (camera: right / middle / wheel)
        e.stopPropagation(); e.preventDefault();
        this._beginMarquee(e, { tool: true });
        return;
      }
      // gizmo tools: Shift+drag on empty space box-selects (adds; Ctrl/Alt+Shift removes)
      if (e.shiftKey && !this._raycastSelectable(e) && !this._spineHandleAt(e)) {
        e.stopPropagation(); e.preventDefault();
        this._beginMarquee(e, { tool: false });
      }
    } catch (err) { reportError(err, 'viewport'); }
  }

  /** 'replace' | 'add' | 'remove' from the modifier keys of a marquee / click in the Select tool. */
  static marqueeOp(e, tool) {
    if (e.ctrlKey || e.metaKey || e.altKey) return 'remove';
    if (e.shiftKey || !tool) return 'add';
    return 'replace';
  }

  /**
   * Rubber-band selection. Live: the rectangle and a count of what it would select (status bar).
   * On release: replace / add / remove (modifiers at release win, so you can press Shift late).
   * A click (< 4 px) in the Select tool picks the part under the cursor with the same modifiers.
   */
  _beginMarquee(e, { tool = false, spine = false } = {}) {
    const rect = this.container.getBoundingClientRect();
    const m = (this.marquee = { x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, rect, tool, spine, cache: new Map(), raf: null, op: Viewport.marqueeOp(e, tool) });
    const el = this.marqueeEl;
    const canvas = this.renderer.domElement;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const big = () => Math.abs(m.x1 - m.x0) >= 4 || Math.abs(m.y1 - m.y0) >= 4;
    const draw = () => {
      const l = Math.min(m.x0, m.x1) - rect.left, t = Math.min(m.y0, m.y1) - rect.top;
      Object.assign(el.style, { left: l + 'px', top: t + 'px', width: Math.abs(m.x1 - m.x0) + 'px', height: Math.abs(m.y1 - m.y0) + 'px' });
      el.dataset.op = m.op;
      el.hidden = !big();
    };
    const hint = () => {
      m.raf = null;
      if (this.marquee !== m || !big()) return;
      try {
        if (spine) {
          const n = this._spineKeysInRect(m).length;
          const verb = m.op === 'remove' ? 'release to remove' : m.op === 'add' ? 'release to add' : 'release to select';
          if (this.hooks.onHint) this.hooks.onHint(`Box: ${n} spine point${n === 1 ? '' : 's'} — ${verb} (Shift adds, Ctrl/Alt removes)`);
          return;
        }
        const ids = this._idsInRectCached(m);
        const nP = ids.filter((id) => this.store.getPart(id)).length, nD = ids.length - nP;
        const what = `${nP} part${nP === 1 ? '' : 's'}${nD ? ` + ${nD} plane${nD === 1 ? '' : 's'}` : ''}`;
        const verb = m.op === 'remove' ? 'release to remove' : m.op === 'add' ? 'release to add' : 'release to select';
        if (this.hooks.onHint) this.hooks.onHint(`Box: ${what} — ${verb} (Shift adds, Ctrl/Alt removes)`);
      } catch (err) { reportError(err, 'marquee'); }
    };
    const move = (ev) => {
      m.x1 = ev.clientX; m.y1 = ev.clientY;
      m.op = Viewport.marqueeOp(ev, tool);
      draw();
      if (!m.raf) m.raf = requestAnimationFrame(hint);
    };
    const up = (ev) => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      try { canvas.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
      if (m.raf) cancelAnimationFrame(m.raf);
      el.hidden = true;
      this.marquee = null;
      if (ev.type === 'pointercancel') return;
      m.x1 = ev.clientX; m.y1 = ev.clientY;
      const op = Viewport.marqueeOp(ev, tool);
      try {
        if (spine) {
          if (!big()) this._spineClick(ev, op);
          else this._applySpineSelection(this._spineKeysInRect(m), op);
          return;
        }
        if (!big()) { if (tool) this._clickSelect(ev, op); return; } // gizmo tools: shift-click on empty keeps the selection
        const ids = this._idsInRectCached(m);
        this._applySelection(ids, op, 'box');
      } catch (err) { reportError(err, 'marquee'); }
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
  }

  _clickSelect(e, op) {
    if (this._pickSpinePoint(e)) return;
    if (this.store.spinePts.size) this.store.setSpinePoints([]);
    const hit = this._raycastSelectable(e);
    if (!hit) { if (op === 'replace') this._applySelection([], 'replace', 'click'); return; }
    this._applySelection([hit.id], op, 'click');
  }

  /** Apply a box / click result to the store and report the count in the status bar. */
  _applySelection(ids, op, how) {
    const st = this.store;
    const before = st.selectedIds.length;
    if (op === 'remove') { const rm = new Set(ids); st.setSelection(st.selectedIds.filter((x) => !rm.has(x))); }
    else if (op === 'add') st.addToSelection(ids);
    else st.setSelection(ids);
    const n = st.selectedIds.length;
    const nP = st.selectedParts.length, nD = st.selectedDummies.length;
    const total = `${nP} part${nP === 1 ? '' : 's'}${nD ? ` + ${nD} plane${nD === 1 ? '' : 's'}` : ''} selected`;
    const delta = op === 'remove' ? ` (${before - n} removed)` : op === 'add' ? ` (${Math.max(0, n - before)} added)` : '';
    if (this.hooks.onHint && (how === 'box' || n !== before || op !== 'replace')) this.hooks.onHint(n ? total + delta : 'Nothing selected' + delta);
  }

  _idsInRectCached(m) {
    return this.idsInRect(Math.min(m.x0, m.x1), Math.min(m.y0, m.y1), Math.max(m.x0, m.x1), Math.max(m.y0, m.y1), m.cache);
  }

  /**
   * Screen-space shape of a part / plane: its preview mesh (Full mode too: the parts' own
   * geometry, not the fused build), else its outline loop, projected with the current camera.
   * -> { sx, sy: Float32Array, ok: Uint8Array (in front of the camera), idx: index array|null, box }
   */
  _projectShape(obj, kind) {
    let src = null, idx = null, M = null;
    if (kind === 'part') {
      if (obj.mesh && obj.mesh.geometry) { src = obj.mesh.geometry.getAttribute('position'); idx = obj.mesh.geometry.index; M = obj.mesh.matrixWorld; }
      else if (obj.outline) { src = obj.outline.geometry.getAttribute('position'); M = obj.outline.matrixWorld; }
    } else if (obj.plane) { src = obj.plane.geometry.getAttribute('position'); idx = obj.plane.geometry.index; M = obj.plane.matrixWorld; }
    if (!src) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.camera.updateMatrixWorld();
    const PVM = new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse).multiply(M);
    const e = PVM.elements;
    const V = src.count;
    const sx = new Float32Array(V), sy = new Float32Array(V), ok = new Uint8Array(V);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < V; i++) {
      const x = src.getX(i), y = src.getY(i), z = src.getZ(i);
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (!(w > 1e-6)) continue; // behind the camera
      const cx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w, cy = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
      const px = rect.left + (cx + 1) / 2 * rect.width, py = rect.top + (1 - cy) / 2 * rect.height;
      sx[i] = px; sy[i] = py; ok[i] = 1;
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
    }
    return { sx, sy, ok, idx: idx ? idx.array : null, box: [x0, y0, x1, y1] };
  }

  /** Does a projected shape touch the client rectangle? Vertices inside, or any triangle overlapping it. */
  static shapeHitsRect(s, x0, y0, x1, y1) {
    if (!s || s.box[0] > x1 || s.box[2] < x0 || s.box[1] > y1 || s.box[3] < y0) return false;
    const { sx, sy, ok } = s;
    const V = sx.length;
    for (let i = 0; i < V; i++) if (ok[i] && sx[i] >= x0 && sx[i] <= x1 && sy[i] >= y0 && sy[i] <= y1) return true;
    // triangles (or a fan over an outline loop) crossing / covering the rectangle
    const I = s.idx;
    const T = I ? I.length / 3 : Math.max(0, V - 2);
    for (let t = 0; t < T; t++) {
      const a = I ? I[3 * t] : 0, b = I ? I[3 * t + 1] : t + 1, c = I ? I[3 * t + 2] : t + 2;
      if (!ok[a] || !ok[b] || !ok[c]) continue;
      if (triRectOverlap(sx[a], sy[a], sx[b], sy[b], sx[c], sy[c], x0, y0, x1, y1)) return true;
    }
    return false;
  }

  /**
   * Parts / planes whose projected geometry touches a client-space rectangle (select-through:
   * hidden parts behind others count too). cache: Map reused during one drag (camera is still).
   */
  idsInRect(x0, y0, x1, y1, cache = null) {
    const out = [];
    const get = (key, obj, kind) => {
      if (cache && cache.has(key)) return cache.get(key);
      obj.node.updateMatrixWorld(true);
      const s = this._projectShape(obj, kind);
      if (cache) cache.set(key, s);
      return s;
    };
    for (const [id, o] of this.partObjs) if (!(o.part && o.part.hidden) && Viewport.shapeHitsRect(get(id, o, 'part'), x0, y0, x1, y1)) out.push(id);
    for (const [id, o] of this.dummyObjs) if (Viewport.shapeHitsRect(get(id, o, 'dummy'), x0, y0, x1, y1)) out.push(id);
    return out;
  }

  // ---- paint tool ------------------------------------------------------------------------

  /** tool: { settings:{color,radius,opacity,restrict}, onStroke(segs), onEyedrop(hex), onUnavailable(msg) } | null */
  setPaintTool(tool) {
    this.paintTool = tool || null;
    if (!tool) { this.brush.visible = false; this._cancelStroke(); }
    else if (this.lodIndex) this.setLod(0); // paint on the textured LOD0
    this.renderer.domElement.style.cursor = tool ? 'crosshair' : '';
    this._syncPivot();
    this.invalidate();
  }

  refreshBrush() {
    if (!this.paintTool) return;
    this.brushInner.material.color.set(this.paintTool.settings.color);
    this.brush.scale.setScalar(Math.max(1e-4, this.paintTool.settings.radius));
    this.invalidate();
  }

  _paintHit(clientX, clientY) {
    if (!this.fullShown || !this.full || !this.full.meshes.length) return null;
    this.raycaster.setFromCamera(this._ndc(clientX, clientY), this.camera);
    const hits = this.raycaster.intersectObjects(this.full.meshes, false);
    return hits.find((h) => h.face) || null;
  }

  _placeBrush(hit) {
    const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
    if (n.dot(this.raycaster.ray.direction) > 0) n.negate();
    this.brush.position.copy(hit.point).addScaledVector(n, 1e-3);
    this.brush.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    this.refreshBrush();
    this.brush.visible = true;
    this.invalidate();
  }

  _hoverBrush(e) {
    if (!this.paintTool || this.stroke) return;
    if (this._hoverRaf) { this._hoverEvt = e; return; }
    this._hoverEvt = e;
    this._hoverRaf = requestAnimationFrame(() => {
      this._hoverRaf = null;
      const ev = this._hoverEvt;
      if (!this.paintTool || this.stroke || !ev) return;
      const hit = this._paintHit(ev.clientX, ev.clientY);
      if (hit) this._placeBrush(hit);
      else if (this.brush.visible) { this.brush.visible = false; this.invalidate(); }
    });
  }

  _worldPerPixel(point) {
    const d = this.camera.position.distanceTo(point);
    const h = Math.max(1, this.renderer.domElement.clientHeight);
    return (2 * d * Math.tan((this.camera.fov * D2R) / 2)) / h;
  }

  _beginStroke(e, hit) {
    const cv = this.renderer.domElement;
    const s = (this.stroke = { x: e.clientX, y: e.clientY, segs: [], cur: null, restrictTo: this.paintTool.settings.restrict ? hit.object.name : null, pointerId: e.pointerId });
    try { cv.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this._strokeHit(hit);
    s.move = (ev) => {
      if (!this.stroke) return;
      const dx = ev.clientX - s.x, dy = ev.clientY - s.y;
      const n = clamp(Math.ceil(Math.hypot(dx, dy) / 4), 1, 64);
      for (let k = 1; k <= n; k++) {
        const h = this._paintHit(s.x + (dx * k) / n, s.y + (dy * k) / n);
        if (h && (!s.restrictTo || h.object.name === s.restrictTo)) this._strokeHit(h);
        else s.cur = null; // gap: the next hit starts a new polyline (never paint across empty space)
      }
      s.x = ev.clientX; s.y = ev.clientY;
    };
    s.up = () => this._endStroke(true);
    window.addEventListener('pointermove', s.move, true);
    window.addEventListener('pointerup', s.up, true);
    window.addEventListener('pointercancel', s.up, true);
  }

  _strokeHit(hit) {
    const s = this.stroke;
    const radius = this.paintTool.settings.radius;
    const p = hit.point;
    if (s.cur && s.cur.last) {
      const d = p.distanceTo(s.cur.last);
      // a depth jump (sliding off one part onto another far behind) also starts a new polyline
      if (d > Math.max(radius * 3, this._worldPerPixel(p) * 24)) s.cur = null;
    }
    if (!s.cur) { s.cur = { group: hit.object.name || null, points: [], last: null }; s.segs.push(s.cur); }
    const seg = s.cur;
    if (!seg.last || p.distanceTo(seg.last) >= radius / 3) {
      seg.points.push([round(p.x, 5), round(p.y, 5), round(p.z, 5)]);
      seg.last = p.clone();
      this._stampDab(hit);
    }
    this._placeBrush(hit);
  }

  _cancelStroke() {
    const s = this.stroke;
    if (!s) return;
    window.removeEventListener('pointermove', s.move, true);
    window.removeEventListener('pointerup', s.up, true);
    window.removeEventListener('pointercancel', s.up, true);
    this.stroke = null;
  }

  _endStroke(commit) {
    const s = this.stroke;
    if (!s) return;
    this._cancelStroke();
    try { this.renderer.domElement.releasePointerCapture(s.pointerId); } catch { /* ignore */ }
    const segs = s.segs.filter((g) => g.points.length).map((g) => ({ group: g.group, points: g.points }));
    if (commit && segs.length && this.paintTool && this.paintTool.onStroke) {
      try { this.paintTool.onStroke(segs); } catch (err) { reportError(err, 'paint stroke'); }
    }
  }

  _texelsPerMeter(hit) {
    const g = hit.object.geometry;
    const P = g.getAttribute('position'), U = g.getAttribute('uv');
    const cv = this.full.texture.image;
    if (!P || !U || !hit.face) return 512;
    const { a, b, c } = hit.face;
    const ax = P.getX(a), ay = P.getY(a), az = P.getZ(a);
    const e1 = [P.getX(b) - ax, P.getY(b) - ay, P.getZ(b) - az], e2 = [P.getX(c) - ax, P.getY(c) - ay, P.getZ(c) - az];
    const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0];
    const wArea = Math.hypot(cx, cy, cz) / 2;
    const u1 = (U.getX(b) - U.getX(a)) * cv.width, v1 = (U.getY(b) - U.getY(a)) * cv.height;
    const u2 = (U.getX(c) - U.getX(a)) * cv.width, v2 = (U.getY(c) - U.getY(a)) * cv.height;
    const tArea = Math.abs(u1 * v2 - u2 * v1) / 2;
    if (!(wArea > 1e-12) || !(tArea > 1e-9)) return 512;
    return Math.sqrt(tArea / wArea);
  }

  /** Immediate, approximate feedback: a soft dab straight into the texture canvas at the hit UV. */
  _stampDab(hit) {
    const tex = this.full && this.full.texture;
    if (!tex || !hit.uv) return;
    const cv = tex.image;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const st = this.paintTool.settings;
    const rpx = clamp(st.radius * this._texelsPerMeter(hit), 1, cv.width / 4);
    const x = hit.uv.x * cv.width, y = (1 - hit.uv.y) * cv.height;
    const [r, g, b] = hexToRgb255(st.color);
    const a = clamp(st.opacity, 0, 1);
    const grad = ctx.createRadialGradient(x, y, 0, x, y, rpx);
    grad.addColorStop(0, `rgba(${r},${g},${b},${a})`);
    grad.addColorStop(0.6, `rgba(${r},${g},${b},${a * 0.8})`);
    grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, rpx, 0, Math.PI * 2);
    ctx.fill();
    tex.needsUpdate = true;
    this.invalidate();
  }

  _eyedrop(hit) {
    const tex = this.full && this.full.texture;
    if (!tex || !hit.uv) { this.paintTool.onUnavailable?.('No texture to sample'); return; }
    const cv = tex.image;
    const x = clamp(Math.floor(hit.uv.x * cv.width), 0, cv.width - 1), y = clamp(Math.floor((1 - hit.uv.y) * cv.height), 0, cv.height - 1);
    const d = cv.getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data;
    const hex = '#' + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('');
    this.paintTool.onEyedrop?.(hex);
  }

  // ---- camera ----------------------------------------------------------------------------

  /** World bounds of what is on screen (full build if shown, else the preview parts), or null. */
  contentBounds() {
    const box = new THREE.Box3();
    if (this.fullRoot.visible && this.full) { for (const m of this.full.meshes) box.expandByObject(m); }
    else {
      const tmp = new THREE.Box3();
      for (const o of this.partObjs.values()) {
        if (o.part && (o.part.op === 'subtract' || o.part.hidden)) continue;
        if (o.mesh) box.union(this._itemBox({ kind: 'part', obj: o }, tmp));
      }
    }
    return box.isEmpty() ? null : { min: box.min.toArray(), max: box.max.toArray() };
  }

  /** focus() = the selection (or everything if nothing is selected); focus(null) = everything. */
  focus(which) {
    const box = new THREE.Box3();
    const items = which === null ? [] : this._selectionItems();
    if (items.length) {
      const tmp = new THREE.Box3();
      for (const it of items) box.union(this._itemBox(it, tmp));
    } else {
      if (this.fullRoot.visible && this.full) box.expandByObject(this.full.group);
      else for (const o of this.partObjs.values()) if (o.mesh && !(o.part && o.part.hidden)) box.expandByObject(o.mesh);
    }
    if (box.isEmpty()) box.set(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5));
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).length() || 1;
    const dist = (size / 2) / Math.tan((this.camera.fov * D2R) / 2) * 1.2;
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (!Number.isFinite(dir.x) || dir.lengthSq() < 1e-6) dir.set(0.6, 0.4, 0.7).normalize();
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, Math.max(0.2, dist));
    this.camera.near = Math.max(0.001, dist / 200);
    this.camera.far = Math.max(100, dist * 50);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.invalidate();
  }
}
