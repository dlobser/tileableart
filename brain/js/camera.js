// Minimal column-major mat4 helpers + orbit camera.

export function perspective(fovyRad, aspect, near, far) {
  const f = 1 / Math.tan(fovyRad / 2), nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function lookAt(eye, target, up) {
  const z = norm(sub(eye, target));
  const x = norm(cross(up, z));
  const y = cross(z, x);
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -dot(x, eye), -dot(y, eye), -dot(z, eye), 1,
  ]);
}

export function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

export const DEFAULT_CAMERA = { yaw: 0.55, pitch: 0.18, distScale: 1.0, target: [0, 0, 0] };

// Orbit camera. distance is stored relative to the "fit" distance of the
// volume's bounding sphere (distScale = 1 frames the whole sphere).
// pose: optional { eye, target, up } that overrides yaw/pitch for the view (orbit sequences about the
// camera's own up/right axes need roll and pass over the poles, which yaw/pitch cannot represent).
// It is never stored; set() clears it, and any manual orbit/pan/zoom first bakes it into yaw/pitch
// (dropping roll).
export class OrbitCamera {
  constructor(state) { this.set(state || DEFAULT_CAMERA); this.radius = 100; this.fovDeg = 35; }
  set(s) {
    this.yaw = s.yaw; this.pitch = s.pitch; this.distScale = s.distScale; this.target = [...s.target];
    this.pose = null;
  }
  bake() {
    const P = this.pose;
    if (!P) return;
    const d = sub(P.eye, P.target), len = Math.hypot(d[0], d[1], d[2]) || 1;
    this.yaw = Math.atan2(d[0], d[2]);
    this.pitch = Math.max(-1.55, Math.min(1.55, Math.asin(Math.max(-1, Math.min(1, d[1] / len)))));
    this.target = [...P.target];
    this.pose = null;
  }
  get() { return { yaw: this.yaw, pitch: this.pitch, distScale: this.distScale, target: [...this.target] }; }
  fitDistance() { return this.radius / Math.sin((this.fovDeg * Math.PI / 180) / 2) * 1.05; }
  distance() { return this.fitDistance() * this.distScale; }
  eye() {
    if (this.pose) return [...this.pose.eye];
    const d = this.distance(), cp = Math.cos(this.pitch);
    return [this.target[0] + d * cp * Math.sin(this.yaw), this.target[1] + d * Math.sin(this.pitch),
      this.target[2] + d * cp * Math.cos(this.yaw)];
  }
  view() { return this.pose ? lookAt(this.pose.eye, this.pose.target, this.pose.up) : lookAt(this.eye(), this.target, [0, 1, 0]); }
  proj(aspect) {
    const d = this.distance();
    const near = Math.max(0.1, d - this.radius * 4), far = d + this.radius * 4;
    return perspective(this.fovDeg * Math.PI / 180, aspect, Math.max(near, d * 0.01), far);
  }
  rotate(dx, dy) {
    this.bake();
    this.yaw -= dx * 0.006;
    this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + dy * 0.006));
  }
  pan(dx, dy, viewportH) {
    this.bake();
    const v = this.view();
    const right = [v[0], v[4], v[8]], up = [v[1], v[5], v[9]];
    const unitsPerPx = 2 * this.distance() * Math.tan(this.fovDeg * Math.PI / 360) / viewportH;
    for (let i = 0; i < 3; i++) this.target[i] += (-dx * right[i] + dy * up[i]) * unitsPerPx;
  }
  zoom(delta) { this.zoomBy(Math.exp(delta * 0.0012)); }
  // multiply the distance by f (> 1 = further away)
  zoomBy(f) { this.bake(); this.distScale = Math.max(0.05, Math.min(20, this.distScale * f)); }
}

// Pointer input with multi-pointer tracking: one pointer orbits (right / middle button or Shift pans),
// two pointers pinch to zoom and drag their midpoint to pan. Every pointer keeps its own last position
// and the two-finger baseline is rebuilt whenever the set of pointers changes, so adding or lifting a
// finger never makes the camera jump.
export function attachOrbit(el, cam, onChange, onReset) {
  const pts = new Map();   // pointerId -> { x, y } (last position)
  let mode = null;         // 'rot' | 'pan' | 'pinch' | null
  let pinch = null;        // { ids: [a, b], dist, mx, my }
  const startPinch = () => {
    const ids = [...pts.keys()].slice(0, 2), a = pts.get(ids[0]), b = pts.get(ids[1]);
    pinch = { ids, dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
    mode = 'pinch';
  };
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('pointerdown', (e) => {
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { el.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
    if (pts.size >= 2) startPinch();
    else mode = (e.button === 2 || e.button === 1 || e.shiftKey) ? 'pan' : 'rot';
  });
  el.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p || !mode) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (mode === 'pinch') {
      if (!pinch.ids.includes(e.pointerId)) return;   // a third finger is tracked but ignored
      const a = pts.get(pinch.ids[0]), b = pts.get(pinch.ids[1]);
      const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      cam.zoomBy(pinch.dist / dist);                        // fingers apart = closer
      cam.pan(mx - pinch.mx, my - pinch.my, el.clientHeight);
      pinch.dist = dist; pinch.mx = mx; pinch.my = my;
    } else if (mode === 'rot') cam.rotate(dx, dy);
    else cam.pan(dx, dy, el.clientHeight);
    onChange();
  });
  const end = (e) => {
    if (!pts.delete(e.pointerId)) return;
    try { el.releasePointerCapture(e.pointerId); } catch (_) { /* not captured */ }
    if (pts.size >= 2) startPinch();
    else if (pts.size === 1) { mode = 'rot'; pinch = null; }   // the remaining finger orbits from where it is now
    else { mode = null; pinch = null; }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('lostpointercapture', end);
  el.addEventListener('wheel', (e) => { e.preventDefault(); cam.zoom(e.deltaY); onChange(); }, { passive: false });
  el.addEventListener('dblclick', () => { onReset(); });
  // older iOS Safari: keep its own pinch gesture from zooming the page over the canvas
  el.addEventListener('gesturestart', (e) => e.preventDefault());
  return { pointers: () => pts.size };
}
