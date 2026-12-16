// Module A: outline -> Teddy-inflated closed mesh.  See ARCHITECTURE.md for the contract.
import { RNG } from '../core/rng.js';
import { makeMesh, computeNormals } from '../core/mesh.js';
import { composeMatrix, applyMatrixToMesh } from '../core/transform.js';
import { resolveOutline as resolveOutlineImpl, cleanLoop } from './outline.js';
import { CDT } from './cdt.js';
import { buildFront, flatTriangulation, fallbackFront } from './teddy.js';
import { polygonArea, bounds2 } from './geom.js';
import { applyDeform, hasDeform, normalizeDeform, makeDeformer, deformExtent, DEFORM_DEFAULTS, DEFORM_LIMITS } from './deform.js';

export { applyDeform, hasDeform, normalizeDeform, makeDeformer, deformExtent, DEFORM_DEFAULTS, DEFORM_LIMITS };

export const INFLATE_DEFAULTS = Object.freeze({ puff: 1, maxThickness: null, back: 'mirror', extrude: 0, edgeLen: 0.03, jitter: 0.3 });

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export function resolveOutline(outline, opts = {}) {
  try {
    return resolveOutlineImpl(outline, opts);
  } catch (e) {
    const r = Math.max(num(opts && opts.edgeLen, 0.03), 1e-3);
    const out = [];
    for (let k = 0; k < 6; k++) out.push([r * Math.cos((k / 6) * Math.PI * 2), r * Math.sin((k / 6) * Math.PI * 2)]);
    return out;
  }
}

/** CDT of a simple polygon (either winding). -> { points, triangles } with CCW triangles. */
export function triangulatePolygon(points) {
  const pts = (Array.isArray(points) ? points : []).filter((p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]);
  const n = pts.length;
  if (n < 3) return { points: pts, triangles: [] };
  const ccw = polygonArea(pts) >= 0;
  const order = ccw ? pts.map((_, i) => i) : pts.map((_, i) => n - 1 - i);
  const xs = order.map((i) => pts[i][0]), ys = order.map((i) => pts[i][1]);
  let tv;
  try { tv = new CDT(xs, ys, n).tv; } catch (e) { tv = []; for (let i = 1; i < n - 1; i++) tv.push(0, i, i + 1); }
  const triangles = [];
  for (let i = 0; i < tv.length; i += 3) triangles.push([order[tv[i]], order[tv[i + 1]], order[tv[i + 2]]]);
  return { points: pts, triangles };
}

function normalizeInflate(inflate) {
  const i = inflate || {};
  const edgeLen = num(i.edgeLen, INFLATE_DEFAULTS.edgeLen);
  const maxT = num(i.maxThickness, null);
  return {
    puff: Math.max(0, num(i.puff, INFLATE_DEFAULTS.puff)),
    maxThickness: maxT !== null && maxT > 0 ? maxT : null,
    back: i.back === 'flat' ? 'flat' : 'mirror',
    extrude: Math.max(0, num(i.extrude, 0)),
    edgeLen: edgeLen > 0 ? edgeLen : INFLATE_DEFAULTS.edgeLen,
    jitter: Math.min(1, Math.max(0, num(i.jitter, INFLATE_DEFAULTS.jitter))),
  };
}

/** outline -> closed Mesh in part-local space (front bulges to +Z). */
export function inflateOutline(outline, inflate = {}, rng) {
  const r = rng instanceof RNG || (rng && typeof rng.next === 'function') ? rng : new RNG(1);
  const opt = normalizeInflate(inflate);
  const rOutline = r.fork('outline'), rFront = r.fork('front'), rBack = r.fork('back'), rWall = r.fork('wall'), rWob = r.fork('wobble');

  let poly = resolveOutline(outline, { edgeLen: opt.edgeLen, jitter: opt.jitter, rng: rOutline });
  poly = cleanLoop(poly);
  if (polygonArea(poly) < 0) poly.reverse();
  const n = poly.length;
  const b = bounds2(poly);
  const size = Math.max(b.maxX - b.minX, b.maxY - b.minY, 1e-6);
  let per = 0;
  for (let i = 0; i < n; i++) { const q = poly[(i + 1) % n]; per += Math.hypot(q[0] - poly[i][0], q[1] - poly[i][1]); }
  // density caps: <= ~4000 outline samples and roughly <= 50k front vertices
  const eL = Math.max(opt.edgeLen, per / 4000, size / 400, Math.sqrt((Math.abs(polygonArea(poly)) * 2.2) / (0.43 * 50000)));

  const eps = Math.max(1e-5, size * 1e-4);
  const M = opt.maxThickness;
  const shapeZ = (h) => {
    let z = opt.puff * h;
    if (M) z = z / Math.pow(1 + Math.pow(z / M, 4), 0.25);
    return z;
  };

  let front = buildFront(poly, { eL, jitter: opt.jitter, rng: rFront, shapeZ });
  if (!front || !front.tris.length) front = fallbackFront(poly, { eL, jitter: opt.jitter, rng: rFront });
  const { X, Y, H, tris } = front;
  const V = X.length;

  // front z
  const zf = new Float64Array(V);
  const wob = opt.jitter * 0.12 * eL;
  for (let i = n; i < V; i++) {
    let z = shapeZ(H[i]);
    if (wob > 0) z += Math.max(-0.3 * z, Math.min(0.3 * z, wob * (rOutline.next() * 2 - 1)));
    zf[i] = Math.max(z, eps);
  }

  const P = []; // positions
  const I = []; // indices
  const push = (x, y, z) => { P.push(x, y, z); return P.length / 3 - 1; };
  // front vertices: 0..V-1
  for (let i = 0; i < V; i++) push(X[i], Y[i], i < n ? 0 : zf[i]);
  for (let t = 0; t < tris.length; t += 3) I.push(tris[t], tris[t + 1], tris[t + 2]);

  const d = opt.extrude;
  // back boundary ring
  let ring = new Array(n);
  for (let i = 0; i < n; i++) ring[i] = i;
  if (d > 0) {
    const rows = Math.max(1, Math.min(8, Math.round(d / (eL * 3))));
    const zs = [0];
    for (let k = 1; k < rows; k++) zs.push(-d * Math.min(Math.max((k + opt.jitter * 0.35 * (rWall.next() * 2 - 1)) / rows, (k - 0.45) / rows), (k + 0.45) / rows));
    zs.push(-d);
    let prev = ring;
    for (let k = 1; k <= rows; k++) {
      const cur = new Array(n);
      const zj = k < rows ? opt.jitter * 0.25 * (d / rows) : 0;
      for (let i = 0; i < n; i++) cur[i] = push(poly[i][0], poly[i][1], zs[k] + zj * (rWall.next() * 2 - 1));
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const a = prev[i], bb = prev[j], c = cur[i], e = cur[j];
        // outward winding: (top_i, bot_i, bot_j) and (top_i, bot_j, top_j)
        if (rWall.next() < 0.5) I.push(a, c, e, a, e, bb);
        else I.push(a, c, bb, bb, c, e);
      }
      prev = cur;
    }
    ring = prev;
  }
  const zBase = -d;
  if (opt.back === 'mirror') {
    const map = new Array(V);
    for (let i = 0; i < n; i++) map[i] = ring[i];
    for (let i = n; i < V; i++) {
      let z = zf[i];
      if (wob > 0) z = Math.max(eps, z + Math.max(-0.3 * z, Math.min(0.3 * z, wob * (rBack.next() * 2 - 1))));
      map[i] = push(X[i], Y[i], zBase - z);
    }
    for (let t = 0; t < tris.length; t += 3) I.push(map[tris[t]], map[tris[t + 2]], map[tris[t + 1]]);
  } else {
    const flat = flatTriangulation(poly, { eL, jitter: opt.jitter, rng: rBack });
    const map = new Array(flat.X.length);
    for (let i = 0; i < n; i++) map[i] = ring[i];
    for (let i = n; i < flat.X.length; i++) map[i] = push(flat.X[i], flat.Y[i], zBase);
    const ft = flat.tris;
    for (let t = 0; t < ft.length; t += 3) I.push(map[ft[t]], map[ft[t + 2]], map[ft[t + 1]]);
  }

  const mesh = makeMesh(new Float32Array(P), new Uint32Array(I));
  mesh.teddyMode = front.mode;
  computeNormals(mesh);
  return mesh;
}

/** Part -> closed Mesh in part-local space: inflated, then bent / twisted / flared (part.deform). */
export function inflatePart(part, rng) {
  const p = part || {};
  const inflate = { ...INFLATE_DEFAULTS, ...(p.inflate || {}) };
  const mesh = inflateOutline(p.outline, inflate, rng || new RNG(1));
  if (hasDeform(p.deform)) applyDeform(mesh, p.deform);
  return mesh;
}

/** Part -> world-space Mesh. */
export function buildPartMesh(part, rng) {
  const p = part || {};
  const r = rng || new RNG(1);
  const mesh = inflatePart(p, r);
  applyMatrixToMesh(mesh, composeMatrix(p.transform || {}));
  computeNormals(mesh);
  if (p.name) mesh.name = p.name;
  return mesh;
}
