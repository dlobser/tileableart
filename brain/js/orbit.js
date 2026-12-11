// Orbit image sequences: per-frame camera about a pivot, and a store-only ZIP writer.
//
// Angles: frame i of N is at total * ease(u), u = i / N with "seamless loop" (the last frame does not
// repeat the first; the sequence loops when total is a multiple of 360) or u = i / (N - 1) without
// (the last frame lands exactly on the total angle).
//
// The orbit is a rigid rotation about an axis through the pivot: the camera position AND its look-at
// target rotate, so the framing relative to the pivot is preserved.
//  - vertical: world +Y through the pivot. Representable by the orbit camera itself: yaw += a and
//    target = pivot + R(a)(target - pivot) (R written so that it matches the camera's yaw convention).
//  - camera up / camera right: the start view's up / right vector through the pivot. These need roll
//    and cross the poles, so the frame camera is an explicit pose { eye, target, up } (see camera.js).
import { OrbitCamera } from './camera.js';
import { crc32 } from './png.js';

export const ORBIT_AXES = [['vertical', 'Vertical (turntable)'], ['up', 'Camera up'], ['right', 'Camera right (tumble)']];
export const ORBIT_PIVOTS = [['target', 'Camera target'], ['centre', 'Volume centre'], ['custom', 'Custom (mm)']];
export const ORBIT_EASES = [['linear', 'Linear'], ['inout', 'Ease in-out']];

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

// Rodrigues rotation of v about unit axis k by angle a (radians)
export function rotate(v, k, a) {
  const c = Math.cos(a), s = Math.sin(a), d = (k[0] * v[0] + k[1] * v[1] + k[2] * v[2]) * (1 - c);
  return [
    v[0] * c + (k[1] * v[2] - k[2] * v[1]) * s + k[0] * d,
    v[1] * c + (k[2] * v[0] - k[0] * v[2]) * s + k[1] * d,
    v[2] * c + (k[0] * v[1] - k[1] * v[0]) * s + k[2] * d,
  ];
}

export function frameFraction(i, n, loop) {
  return loop ? i / Math.max(1, n) : (n > 1 ? i / (n - 1) : 0);
}

export function angleAt(i, g) {
  const u = frameFraction(i, g.orbFrames, g.orbLoop);
  const e = g.orbEase === 'inout' ? 0.5 - 0.5 * Math.cos(Math.PI * u) : u;
  return g.orbTotal * e;
}

// degrees between consecutive frames for Linear easing
export function degPerFrame(g) {
  return g.orbTotal / (g.orbLoop ? Math.max(1, g.orbFrames) : Math.max(1, g.orbFrames - 1));
}

// pivot in world units (voxels) for a given start camera state
export function pivotWorld(g, start, spacing) {
  if (g.orbPivot === 'centre') return [0, 0, 0];
  if (g.orbPivot === 'custom') return [g.orbPX / spacing, g.orbPY / spacing, g.orbPZ / spacing];
  return [...start.target];
}

// axis (unit, world) for the start camera
export function axisFor(g, startCam) {
  if (g.orbAxis === 'vertical') return [0, 1, 0];
  const v = startCam.view(), k = g.orbAxis === 'right' ? [v[0], v[4], v[8]] : [v[1], v[5], v[9]];
  const l = Math.hypot(k[0], k[1], k[2]);   // the view matrix is float32: renormalise
  return [k[0] / l, k[1] / l, k[2] / l];
}

// camera for orbit angle deg (degrees) relative to the start state; deg === 0 is exactly the start
// -> { state, pose } (pose null when the orbit camera represents it directly)
export function orbitCamera(g, start, base, spacing, deg) {
  if (deg === 0) return { state: { ...start, target: [...start.target] }, pose: null };
  const a = deg * Math.PI / 180;
  const sc = new OrbitCamera(start); sc.radius = base.radius; sc.fovDeg = base.fovDeg;
  const p = pivotWorld(g, start, spacing), k = axisFor(g, sc);
  const target = add(p, rotate(sub(start.target, p), k, a));
  if (g.orbAxis === 'vertical') return { state: { ...start, yaw: start.yaw + a, target }, pose: null };
  const v = sc.view();
  return {
    state: { ...start, target: [...start.target] },
    pose: { eye: add(p, rotate(sub(sc.eye(), p), k, a)), target, up: rotate([v[1], v[5], v[9]], k, a) },
  };
}

// lights rotated with the camera (mm, same pivot and axis); returns new light objects
export function rotatedLights(g, lights, start, base, spacing, deg) {
  if (!deg) return lights.map((l) => ({ ...l }));
  const sc = new OrbitCamera(start); sc.radius = base.radius; sc.fovDeg = base.fovDeg;
  const p = pivotWorld(g, start, spacing).map((x) => x * spacing), k = axisFor(g, sc), a = deg * Math.PI / 180;
  return lights.map((l) => { const q = add(p, rotate(sub([l.x, l.y, l.z], p), k, a)); return { ...l, x: q[0], y: q[1], z: q[2] }; });
}

// ---------------------------------------------------------------- ZIP (store only, no ZIP64)
export const ZIP_LIMIT = 3.5 * 1024 ** 3;   // refuse to grow past this (32-bit offsets end at 4 GiB)

export class ZipWriter {
  constructor() { this.parts = []; this.dir = []; this.offset = 0; const d = new Date(); this.dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1); this.dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(); }
  get size() { return this.offset + this.dir.reduce((s, e) => s + 46 + e.name.length, 0) + 22; }
  // bytes: Uint8Array; name: ASCII
  add(name, bytes) {
    if (this.dir.length >= 65535) throw new Error('ZIP: too many files (65535 max without ZIP64)');
    const nm = new TextEncoder().encode(name);
    if (this.size + 30 + nm.length + bytes.length + 46 + nm.length > ZIP_LIMIT) throw new Error('ZIP would exceed 3.5 GB; render fewer or smaller frames, or use a browser with folder saving');
    const crc = crc32(bytes);
    const hd = new Uint8Array(30 + nm.length), dv = new DataView(hd.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0, true); dv.setUint16(8, 0, true);
    dv.setUint16(10, this.dosTime, true); dv.setUint16(12, this.dosDate, true);
    dv.setUint32(14, crc, true); dv.setUint32(18, bytes.length, true); dv.setUint32(22, bytes.length, true);
    dv.setUint16(26, nm.length, true); dv.setUint16(28, 0, true); hd.set(nm, 30);
    this.dir.push({ name: nm, crc, size: bytes.length, offset: this.offset });
    this.parts.push(hd, bytes);
    this.offset += hd.length + bytes.length;
  }
  finish() {
    const start = this.offset;
    for (const e of this.dir) {
      const c = new Uint8Array(46 + e.name.length), dv = new DataView(c.buffer);
      dv.setUint32(0, 0x02014b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 20, true); dv.setUint16(8, 0, true); dv.setUint16(10, 0, true);
      dv.setUint16(12, this.dosTime, true); dv.setUint16(14, this.dosDate, true);
      dv.setUint32(16, e.crc, true); dv.setUint32(20, e.size, true); dv.setUint32(24, e.size, true);
      dv.setUint16(28, e.name.length, true); dv.setUint16(30, 0, true); dv.setUint16(32, 0, true); dv.setUint16(34, 0, true);
      dv.setUint16(36, 0, true); dv.setUint32(38, 0, true); dv.setUint32(42, e.offset, true); c.set(e.name, 46);
      this.parts.push(c); this.offset += c.length;
    }
    const z = new Uint8Array(22), dv = new DataView(z.buffer);
    dv.setUint32(0, 0x06054b50, true); dv.setUint16(8, this.dir.length, true); dv.setUint16(10, this.dir.length, true);
    dv.setUint32(12, this.offset - start, true); dv.setUint32(16, start, true);
    this.parts.push(z);
    const blob = new Blob(this.parts, { type: 'application/zip' });
    this.parts = [];
    return blob;
  }
}

// read a store-only ZIP (tests): -> [{ name, bytes, crc, crcOk }]
export function readZip(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('no end of central directory');
  const n = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const out = [];
  for (let i = 0; i < n; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('bad central directory entry ' + i);
    const crc = dv.getUint32(p + 16, true), size = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true);
    const xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    if (dv.getUint32(off, true) !== 0x04034b50) throw new Error('bad local header ' + name);
    const ds = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
    const bytes = u8.subarray(ds, ds + size);
    out.push({ name, bytes, crc, crcOk: crc32(bytes) === crc });
    p += 46 + nl + xl + cl;
  }
  return out;
}
