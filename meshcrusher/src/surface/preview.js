// Headless software rasteriser for checking results without a GPU.
//
//   renderPreview(meshes, image, { width = 640, height = 480, yaw = 35, pitch = 20, wireframe = false,
//                                  ssaa = auto(2 when <= 1.2 MPix), fov = 26, background = true, texture = true })
//     -> { width, height, data: Uint8ClampedArray RGBA }
//
// Mild perspective camera orbiting the bounds centre (yaw around +Y, positive pitch looks down),
// auto-framed to the projected silhouette. Z-buffer, perspective-correct UVs, bilinear texture
// sampling (sRGB-aware), key + fill + ambient lighting, two-sided. Falls back to vertex colours when
// image is null or a mesh has no uvs. wireframe:true overlays the triangle edges.
//
// Ambient occlusion: options.ao = 'on' (default: mesh.aoColor, else grey mesh.ao, when present,
// multiplies the surface colour) | 'off' (ignored) | 'only' (unlit occlusion colour, for checking the AO
// itself; textures ignored).
// options.catchers: shadow catcher meshes (buildShadowCatchers) drawn alpha-blended in their colour
// (catcher.colors, black by default), alpha = 1 - ao.
// options.dummies: dummy planes (Thing.dummies) drawn as faint translucent rectangles (not framed).
// options.vertexColors: true -> the surface colour is mesh.vcolors (linear, falls back to mesh.colors),
//   no texture and no extra AO (vcolors already contain the occlusion): "what a vertex-colour-only
//   shader shows".
// options.normalMap: 'on' (default) | 'off'. With image.normalMap + mesh.tangents + uvs the shading
//   normal is perturbed: n = normalize(x T + y B + z N), B = cross(N, T) * w, (x,y,z) = rgb * 2 - 1
//   sampled like the albedo (row 0 = top = v 1). See tangents.js for the convention.
// options.light: [yaw, pitch] degrees: world-space key light direction (yaw around +Y from +Z, pitch
//   up from the horizon), with less fill/ambient - a raking light to judge relief / normal maps.

import { srgbToLinear, linearToSrgb } from '../core/color.js';
import { dummyFrame } from './ao.js';

const TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) TO_LIN[i] = srgbToLinear(i / 255);
const TO_SRGB = new Uint8Array(4097);
for (let i = 0; i <= 4096; i++) TO_SRGB[i] = Math.round(linearToSrgb(i / 4096) * 255);
// soft shoulder above 0.8 so bright, saturated colours don't clip into a different hue
const shoulder = (v) => (v <= 0.8 ? v : 0.8 + 0.2 * (1 - Math.exp(-(v - 0.8) / 0.2)));
const enc = (v) => { v = shoulder(v); return TO_SRGB[v <= 0 ? 0 : v >= 1 ? 4096 : (v * 4096 + 0.5) | 0]; };

export function renderPreview(meshes, image, options = {}) {
  const width = Math.max(8, Math.round(options.width ?? 640));
  const height = Math.max(8, Math.round(options.height ?? 480));
  const yaw = ((options.yaw ?? 35) * Math.PI) / 180;
  const pitch = ((options.pitch ?? 20) * Math.PI) / 180;
  const wireframe = !!options.wireframe;
  const useTex = options.texture !== false && image && image.data && image.width > 0 && image.height > 0;
  const ss = Math.max(1, Math.min(4, Math.round(options.ssaa ?? (width * height <= 1.2e6 ? 2 : 1))));
  const W = width * ss, H = height * ss;
  const fov = ((options.fov ?? 26) * Math.PI) / 180;

  const list = (Array.isArray(meshes) ? meshes : [meshes]).filter((m) => m && m.positions && m.indices && m.positions.length >= 9);
  const vertexOnly = options.vertexColors === true;
  const nmImg = !vertexOnly && options.normalMap !== 'off' && options.normalMap !== false && image && image.normalMap && image.normalMap.data && image.normalMap.width > 0 ? image.normalMap : null;
  const lightDir = Array.isArray(options.light) && options.light.length >= 2 && options.light.every((v) => Number.isFinite(+v)) ? options.light.map(Number) : null;
  const aoMode = options.ao === 'off' || options.ao === false ? 'off' : options.ao === 'only' ? 'only' : 'on';
  const catchers = (Array.isArray(options.catchers) ? options.catchers : []).filter((m) => m && m.positions && m.indices && m.positions.length >= 9);
  const dummies = (Array.isArray(options.dummies) ? options.dummies : []).filter((d) => d && typeof d === 'object');

  // ---- bounds
  const bmin = [Infinity, Infinity, Infinity], bmax = [-Infinity, -Infinity, -Infinity];
  for (const m of [...list, ...catchers]) {
    const P = m.positions;
    for (let i = 0; i < P.length; i += 3) {
      for (let k = 0; k < 3; k++) { const v = P[i + k]; if (Number.isFinite(v)) { if (v < bmin[k]) bmin[k] = v; if (v > bmax[k]) bmax[k] = v; } }
    }
  }
  const color = new Float32Array(W * H * 3);
  const zbuf = new Float32Array(W * H); // stores 1/z (0 = empty)
  // background: soft vertical gradient
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    const c = srgbToLinear(0.80 - 0.14 * t);
    const cb = srgbToLinear(0.82 - 0.13 * t);
    for (let x = 0; x < W; x++) { const o = (y * W + x) * 3; color[o] = c; color[o + 1] = c; color[o + 2] = cb; }
  }
  if (!list.length || !(bmax[0] >= bmin[0])) return downsample(color, W, H, ss, width, height);

  const center = [(bmin[0] + bmax[0]) / 2, (bmin[1] + bmax[1]) / 2, (bmin[2] + bmax[2]) / 2];
  const radius = Math.max(1e-6, Math.hypot(bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2]) / 2);
  // camera basis
  const fwd = [-Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]; // camera looks along fwd
  let right = [-fwd[2], 0, fwd[0]];
  { const l = Math.hypot(...right) || 1; right = right.map((v) => v / l); }
  if (Math.hypot(fwd[0], fwd[2]) < 1e-6) right = [1, 0, 0];
  const up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
  const dist = radius / Math.sin(fov / 2) * 1.02;
  const eye = [center[0] - fwd[0] * dist, center[1] - fwd[1] * dist, center[2] - fwd[2] * dist];

  // project all vertices once (view space), find silhouette extents for framing
  const proj = list.map((m) => {
    const P = m.positions, n = P.length / 3;
    const v = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const dx = P[i * 3] - eye[0], dy = P[i * 3 + 1] - eye[1], dz = P[i * 3 + 2] - eye[2];
      v[i * 3] = dx * right[0] + dy * right[1] + dz * right[2];
      v[i * 3 + 1] = dx * up[0] + dy * up[1] + dz * up[2];
      v[i * 3 + 2] = Math.max(1e-4, dx * fwd[0] + dy * fwd[1] + dz * fwd[2]);
    }
    return v;
  });
  let sx0 = Infinity, sx1 = -Infinity, sy0 = Infinity, sy1 = -Infinity;
  for (const v of proj) for (let i = 0; i < v.length; i += 3) {
    const x = v[i] / v[i + 2], y = v[i + 1] / v[i + 2];
    if (x < sx0) sx0 = x; if (x > sx1) sx1 = x; if (y < sy0) sy0 = y; if (y > sy1) sy1 = y;
  }
  const margin = 0.86;
  const zoom = Math.max(1e-3, options.zoom ?? 1);
  const f = zoom * Math.min((W * margin) / Math.max(sx1 - sx0, 1e-9), (H * margin) / Math.max(sy1 - sy0, 1e-9));
  let fx0 = (sx0 + sx1) / 2, fy0 = (sy0 + sy1) / 2;
  if (Array.isArray(options.target) && options.target.length === 3) {
    // frame a specific world point at the image centre (close-ups)
    const dx = options.target[0] - eye[0], dy = options.target[1] - eye[1], dz = options.target[2] - eye[2];
    const zz = Math.max(1e-4, dx * fwd[0] + dy * fwd[1] + dz * fwd[2]);
    fx0 = (dx * right[0] + dy * right[1] + dz * right[2]) / zz;
    fy0 = (dx * up[0] + dy * up[1] + dz * up[2]) / zz;
  }
  const cx = W / 2 - f * fx0, cy = H / 2 + f * fy0;

  // lights (world space)
  const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
  const key = lightDir
    ? (() => { const ly = lightDir[0] * Math.PI / 180, lp = lightDir[1] * Math.PI / 180; return [Math.sin(ly) * Math.cos(lp), Math.sin(lp), Math.cos(ly) * Math.cos(lp)]; })()
    : norm([-right[0] * 0.6 + up[0] * 0.8 - fwd[0] * 0.5, -right[1] * 0.6 + up[1] * 0.8 - fwd[1] * 0.5 + 0.4, -right[2] * 0.6 + up[2] * 0.8 - fwd[2] * 0.5]);
  const [kKey, kFill, kAmb, kSky] = lightDir ? [0.95, 0.06, 0.05, 0.06] : [0.74, 0.16, 0.13, 0.12];
  const fill = norm([right[0] * 0.8 - fwd[0] * 0.4, right[1] * 0.8 - fwd[1] * 0.4 - 0.1, right[2] * 0.8 - fwd[2] * 0.4]);

  // texture in linear float for fast bilinear
  let tex = null, TW = 0, TH = 0;
  if (useTex) {
    TW = image.width; TH = image.height;
    tex = new Float32Array(TW * TH * 3);
    const d = image.data;
    for (let i = 0; i < TW * TH; i++) { tex[i * 3] = TO_LIN[d[i * 4]]; tex[i * 3 + 1] = TO_LIN[d[i * 4 + 1]]; tex[i * 3 + 2] = TO_LIN[d[i * 4 + 2]]; }
  }
  // normal map as signed floats
  let ntex = null, NW = 0, NH = 0;
  if (nmImg) {
    NW = nmImg.width; NH = nmImg.height;
    ntex = new Float32Array(NW * NH * 3);
    const d = nmImg.data;
    for (let i = 0; i < NW * NH; i++) for (let k = 0; k < 3; k++) ntex[i * 3 + k] = d[i * 4 + k] / 127.5 - 1;
  }
  const bilinear = (T, TWd, THd, uu, vv, out) => {
    const fx = uu * TWd - 0.5, fy = (1 - vv) * THd - 0.5;
    let ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy;
    const ix1 = Math.min(TWd - 1, Math.max(0, ix + 1)), iy1 = Math.min(THd - 1, Math.max(0, iy + 1));
    ix = Math.min(TWd - 1, Math.max(0, ix)); iy = Math.min(THd - 1, Math.max(0, iy));
    const i00 = (iy * TWd + ix) * 3, i10 = (iy * TWd + ix1) * 3, i01 = (iy1 * TWd + ix) * 3, i11 = (iy1 * TWd + ix1) * 3;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    for (let k = 0; k < 3; k++) out[k] = T[i00 + k] * w00 + T[i10 + k] * w10 + T[i01 + k] * w01 + T[i11 + k] * w11;
    return out;
  };
  const nts = [0, 0, 0];

  const sxv = (v, i) => cx + f * v[i * 3] / v[i * 3 + 2];
  const syv = (v, i) => cy - f * v[i * 3 + 1] / v[i * 3 + 2];

  for (let mi = 0; mi < list.length; mi++) {
    const m = list[mi], v = proj[mi], I = m.indices, P = m.positions;
    const nV = P.length / 3;
    const N = m.normals && m.normals.length === P.length ? m.normals : smoothNormals(m);
    const UV = useTex && !vertexOnly && m.uvs && m.uvs.length >= nV * 2 ? m.uvs : null;
    const NUV = ntex && m.uvs && m.uvs.length >= nV * 2 && m.tangents && m.tangents.length >= nV * 4 ? m.uvs : null;
    const TG = NUV ? m.tangents : null;
    const Cl = m.colors && m.colors.length >= nV * 3 ? m.colors : null;
    const VC = vertexOnly && m.vcolors && m.vcolors.length >= nV * 3 ? m.vcolors : null;
    const AOC = aoMode !== 'off' && !VC && m.aoColor && m.aoColor.length >= nV * 3 ? m.aoColor : null;
    const AO = aoMode !== 'off' && !VC && !AOC && m.ao && m.ao.length >= nV ? m.ao : null;
    const vcol = new Float32Array(nV * 3);
    for (let i = 0; i < nV; i++) {
      for (let k = 0; k < 3; k++) vcol[i * 3 + k] = VC ? VC[i * 3 + k] : Cl ? srgbToLinear(Math.min(1, Math.max(0, Cl[i * 3 + k]))) : 0.55;
    }
    const sx = new Float32Array(nV), sy = new Float32Array(nV);
    for (let i = 0; i < nV; i++) { sx[i] = sxv(v, i); sy[i] = syv(v, i); }
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t], b = I[t + 1], c = I[t + 2];
      if (a >= nV || b >= nV || c >= nV) continue;
      const a0 = a, b0 = b, c0 = c;
      const ax = sx[a], ay = sy[a], bx = sx[b], by = sy[b], cx2 = sx[c], cy2 = sy[c];
      const area = (bx - ax) * (cy2 - ay) - (by - ay) * (cx2 - ax);
      if (!(Math.abs(area) > 1e-9)) continue;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx2))), x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx2)));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy2))), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy2)));
      if (x0 > x1 || y0 > y1) continue;
      const iza = 1 / v[a * 3 + 2], izb = 1 / v[b * 3 + 2], izc = 1 / v[c * 3 + 2];
      const invA = 1 / area;
      for (let y = y0; y <= y1; y++) {
        const py = y + 0.5;
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          let w0 = ((bx - px) * (cy2 - py) - (by - py) * (cx2 - px)) * invA;
          let w1 = ((cx2 - px) * (ay - py) - (cy2 - py) * (ax - px)) * invA;
          let w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const iz = w0 * iza + w1 * izb + w2 * izc;
          const o = y * W + x;
          if (iz <= zbuf[o]) continue;
          zbuf[o] = iz;
          // perspective-correct weights
          const pa = w0 * iza / iz, pb = w1 * izb / iz, pc = w2 * izc / iz;
          let nx = N[a * 3] * pa + N[b * 3] * pb + N[c * 3] * pc;
          let ny = N[a * 3 + 1] * pa + N[b * 3 + 1] * pb + N[c * 3 + 1] * pc;
          let nz = N[a * 3 + 2] * pa + N[b * 3 + 2] * pb + N[c * 3 + 2] * pc;
          const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
          let flipped = false;
          if (nx * fwd[0] + ny * fwd[1] + nz * fwd[2] > 0) { nx = -nx; ny = -ny; nz = -nz; flipped = true; }
          if (TG && aoMode !== 'only') {
            // tangent frame (interpolated, Gram-Schmidt), B = cross(N, T) * w
            let tx = TG[a * 4] * pa + TG[b * 4] * pb + TG[c * 4] * pc;
            let ty = TG[a * 4 + 1] * pa + TG[b * 4 + 1] * pb + TG[c * 4 + 1] * pc;
            let tz = TG[a * 4 + 2] * pa + TG[b * 4 + 2] * pb + TG[c * 4 + 2] * pc;
            const w = (TG[a * 4 + 3] * pa + TG[b * 4 + 3] * pb + TG[c * 4 + 3] * pc) < 0 ? -1 : 1;
            const sx = flipped ? -nx : nx, sy = flipped ? -ny : ny, sz = flipped ? -nz : nz; // geometric side
            const dt = tx * sx + ty * sy + tz * sz;
            tx -= sx * dt; ty -= sy * dt; tz -= sz * dt;
            const tl = Math.hypot(tx, ty, tz);
            if (tl > 1e-9) {
              tx /= tl; ty /= tl; tz /= tl;
              const bx = (sy * tz - sz * ty) * w, by = (sz * tx - sx * tz) * w, bz = (sx * ty - sy * tx) * w;
              const uu = NUV[a * 2] * pa + NUV[b * 2] * pb + NUV[c * 2] * pc;
              const vv = NUV[a * 2 + 1] * pa + NUV[b * 2 + 1] * pb + NUV[c * 2 + 1] * pc;
              bilinear(ntex, NW, NH, uu, vv, nts);
              let px2 = tx * nts[0] + bx * nts[1] + sx * nts[2];
              let py2 = ty * nts[0] + by * nts[1] + sy * nts[2];
              let pz2 = tz * nts[0] + bz * nts[1] + sz * nts[2];
              const pl = Math.hypot(px2, py2, pz2) || 1;
              px2 /= pl; py2 /= pl; pz2 /= pl;
              if (flipped) { px2 = -px2; py2 = -py2; pz2 = -pz2; }
              nx = px2; ny = py2; nz = pz2;
            }
          }
          let r, g, bcol;
          if (aoMode === 'only') { r = g = bcol = 0; } else if (UV) {
            const uu = UV[a * 2] * pa + UV[b * 2] * pb + UV[c * 2] * pc;
            const vv = UV[a * 2 + 1] * pa + UV[b * 2 + 1] * pb + UV[c * 2 + 1] * pc;
            const fx = uu * TW - 0.5, fy = (1 - vv) * TH - 0.5;
            let ix = Math.floor(fx), iy = Math.floor(fy);
            const tx = fx - ix, ty = fy - iy;
            const ix1 = Math.min(TW - 1, Math.max(0, ix + 1)), iy1 = Math.min(TH - 1, Math.max(0, iy + 1));
            ix = Math.min(TW - 1, Math.max(0, ix)); iy = Math.min(TH - 1, Math.max(0, iy));
            const i00 = (iy * TW + ix) * 3, i10 = (iy * TW + ix1) * 3, i01 = (iy1 * TW + ix) * 3, i11 = (iy1 * TW + ix1) * 3;
            const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
            r = tex[i00] * w00 + tex[i10] * w10 + tex[i01] * w01 + tex[i11] * w11;
            g = tex[i00 + 1] * w00 + tex[i10 + 1] * w10 + tex[i01 + 1] * w01 + tex[i11 + 1] * w11;
            bcol = tex[i00 + 2] * w00 + tex[i10 + 2] * w10 + tex[i01 + 2] * w01 + tex[i11 + 2] * w11;
          } else {
            r = vcol[a * 3] * pa + vcol[b * 3] * pb + vcol[c * 3] * pc;
            g = vcol[a * 3 + 1] * pa + vcol[b * 3 + 1] * pb + vcol[c * 3 + 1] * pc;
            bcol = vcol[a * 3 + 2] * pa + vcol[b * 3 + 2] * pb + vcol[c * 3 + 2] * pc;
          }
          const oc = o * 3;
          if (aoMode === 'only') {
            if (AOC) {
              for (let k = 0; k < 3; k++) { const av = AOC[a0 * 3 + k] * pa + AOC[b0 * 3 + k] * pb + AOC[c0 * 3 + k] * pc; color[oc + k] = 0.8 * av * av; }
              continue;
            }
            const av = AO ? AO[a0] * pa + AO[b0] * pb + AO[c0] * pc : 1;
            const gv = 0.8 * av * av; // linear; reads as grey ~ao in sRGB
            color[oc] = gv; color[oc + 1] = gv; color[oc + 2] = gv;
            continue;
          }
          const dk = Math.max(0, nx * key[0] + ny * key[1] + nz * key[2]);
          const df = Math.max(0, nx * fill[0] + ny * fill[1] + nz * fill[2]);
          const sky = 0.5 + 0.5 * ny;
          let L = kKey * dk + kFill * df + kAmb + kSky * sky;
          if (AO) L *= AO[a0] * pa + AO[b0] * pb + AO[c0] * pc;
          if (AOC) {
            r *= AOC[a0 * 3] * pa + AOC[b0 * 3] * pb + AOC[c0 * 3] * pc;
            g *= AOC[a0 * 3 + 1] * pa + AOC[b0 * 3 + 1] * pb + AOC[c0 * 3 + 1] * pc;
            bcol *= AOC[a0 * 3 + 2] * pa + AOC[b0 * 3 + 2] * pb + AOC[c0 * 3 + 2] * pc;
          }
          color[oc] = r * L; color[oc + 1] = g * L; color[oc + 2] = bcol * L;
        }
      }
    }
  }

  // ---- translucent overlays: dummy planes (faint), then shadow catchers (black, alpha = 1 - ao)
  const toView = (x, y, z) => {
    const dx = x - eye[0], dy = y - eye[1], dz = z - eye[2];
    return [dx * right[0] + dy * right[1] + dz * right[2], dx * up[0] + dy * up[1] + dz * up[2], dx * fwd[0] + dy * fwd[1] + dz * fwd[2]];
  };
  const nearZ = dist * 0.05;
  // P: world positions (flat), I: indices, A: per-vertex alpha, tint: linear rgb blended towards
  // (3 numbers, or a per-vertex linear Float32Array(3n))
  const blendTris = (P, I, A, tint) => {
    const perV = tint.length > 3;
    const n = P.length / 3;
    const vx = new Float32Array(n), vy = new Float32Array(n), vz = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const q = toView(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
      vz[i] = q[2]; vx[i] = cx + f * q[0] / Math.max(1e-4, q[2]); vy[i] = cy - f * q[1] / Math.max(1e-4, q[2]);
    }
    for (let t = 0; t + 2 < I.length; t += 3) {
      const a = I[t], b = I[t + 1], c = I[t + 2];
      if (a >= n || b >= n || c >= n) continue;
      if (vz[a] < nearZ || vz[b] < nearZ || vz[c] < nearZ) continue;
      const ax = vx[a], ay = vy[a], bx = vx[b], by = vy[b], cx2 = vx[c], cy2 = vy[c];
      const area = (bx - ax) * (cy2 - ay) - (by - ay) * (cx2 - ax);
      if (!(Math.abs(area) > 1e-9)) continue;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx2))), x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx2)));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy2))), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy2)));
      if (x0 > x1 || y0 > y1) continue;
      const iza = 1 / vz[a], izb = 1 / vz[b], izc = 1 / vz[c];
      const invA = 1 / area;
      for (let y = y0; y <= y1; y++) {
        const py = y + 0.5;
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          const w0 = ((bx - px) * (cy2 - py) - (by - py) * (cx2 - px)) * invA;
          const w1 = ((cx2 - px) * (ay - py) - (cy2 - py) * (ax - px)) * invA;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const iz = w0 * iza + w1 * izb + w2 * izc;
          const o = y * W + x;
          if (zbuf[o] > 0 && iz < zbuf[o] * 1.0005) continue; // behind (or coplanar with) an opaque surface
          const al = Math.min(1, Math.max(0, (w0 * iza * A[a] + w1 * izb * A[b] + w2 * izc * A[c]) / iz));
          if (al <= 0) continue;
          const oc = o * 3;
          for (let k = 0; k < 3; k++) {
            const tk = perV ? (w0 * iza * tint[a * 3 + k] + w1 * izb * tint[b * 3 + k] + w2 * izc * tint[c * 3 + k]) / iz : tint[k];
            color[oc + k] += (tk - color[oc + k]) * al;
          }
        }
      }
    }
  };
  for (const d of dummies) {
    const { origin, ax, ay, hx, hy } = dummyFrame(d);
    const G = 16, P = [], I = [];
    for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) {
      const u = -hx + (2 * hx * i) / G, v = -hy + (2 * hy * j) / G;
      P.push(origin[0] + ax[0] * u + ay[0] * v, origin[1] + ax[1] * u + ay[1] * v, origin[2] + ax[2] * u + ay[2] * v);
    }
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const a = j * (G + 1) + i;
      I.push(a, a + 1, a + G + 2, a, a + G + 2, a + G + 1);
    }
    const A = new Float32Array(P.length / 3).fill(d.occlude === false ? 0.08 : 0.16);
    blendTris(P, I, A, [0.30, 0.33, 0.38]);
  }
  for (const m of catchers) {
    const n = m.positions.length / 3;
    const A = new Float32Array(n);
    for (let i = 0; i < n; i++) A[i] = m.ao && m.ao.length >= n ? 1 - m.ao[i] : 0;
    let tint = [0, 0, 0];
    if (m.colors && m.colors.length >= n * 3 && m.colors.some((v) => v > 1e-6)) {
      tint = new Float32Array(n * 3);
      for (let i = 0; i < n * 3; i++) tint[i] = srgbToLinear(Math.min(1, Math.max(0, m.colors[i])));
    }
    blendTris(m.positions, m.indices, A, tint);
  }

  if (wireframe) {
    const lw = ss; // line width in supersampled pixels
    for (let mi = 0; mi < list.length; mi++) {
      const m = list[mi], v = proj[mi], I = m.indices, nV = m.positions.length / 3;
      for (let t = 0; t < I.length; t += 3) {
        for (let e = 0; e < 3; e++) {
          const a = I[t + e], b = I[t + (e + 1) % 3];
          if (a >= nV || b >= nV) continue;
          drawLine(color, zbuf, W, H, sxv(v, a), syv(v, a), 1 / v[a * 3 + 2], sxv(v, b), syv(v, b), 1 / v[b * 3 + 2], lw);
        }
      }
    }
  }
  return downsample(color, W, H, ss, width, height);
}

function drawLine(color, zbuf, W, H, x0, y0, z0, x1, y1, z1, lw) {
  const n = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))) + 1;
  if (!(n < 1e5)) return;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = Math.floor(x0 + (x1 - x0) * t), y = Math.floor(y0 + (y1 - y0) * t);
    const iz = z0 + (z1 - z0) * t;
    for (let oy = 0; oy < lw; oy++) for (let ox = 0; ox < lw; ox++) {
      const px = x + ox - (lw >> 1), py = y + oy - (lw >> 1);
      if (px < 0 || py < 0 || px >= W || py >= H) continue;
      const o = py * W + px;
      if (zbuf[o] > 0 && iz < zbuf[o] * 0.997) continue; // hidden
      const oc = o * 3;
      color[oc] *= 0.45; color[oc + 1] *= 0.45; color[oc + 2] *= 0.5;
    }
  }
}

function smoothNormals(m) {
  const P = m.positions, I = m.indices;
  const n = new Float32Array(P.length);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    if (a >= P.length || b >= P.length || c >= P.length) continue;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const i of [a, b, c]) { n[i] += nx; n[i + 1] += ny; n[i + 2] += nz; }
  }
  for (let i = 0; i < n.length; i += 3) { const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1; n[i] /= l; n[i + 1] /= l; n[i + 2] /= l; }
  return n;
}

function downsample(color, W, H, ss, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  const inv = 1 / (ss * ss);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const o = ((y * ss + sy) * W + x * ss + sx) * 3;
        r += color[o]; g += color[o + 1]; b += color[o + 2];
      }
      const d = (y * width + x) * 4;
      out[d] = enc(r * inv); out[d + 1] = enc(g * inv); out[d + 2] = enc(b * inv); out[d + 3] = 255;
    }
  }
  return { width, height, data: out };
}
