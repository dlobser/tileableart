// Brush-stroke normal map: paint relief height field (texel space) -> tangent-space normal map.
//
// Conventions (glTF / OpenGL, "+Y up"):
//   RGBA8, flat = (128, 128, 255, 255). R = component along the tangent T (direction of increasing u),
//   G = component along the bitangent B = cross(N, T) * w (direction of increasing v = up in the image,
//   since image row 0 is v = 1), B = component along the smooth vertex normal N. Rows are flipped like the
//   albedo (row 0 = top of image = v 1).
//   T / w come from mesh.tangents (Float32Array(4V), xyz + handedness) when present, else from
//   vertexTangentsFallback(): per-vertex Lengyel tangents (uv-area-weighted sum of each triangle's dP/du,
//   identical to tangents.js computeTangents,
//   Gram-Schmidt against the vertex normal, w = sign(dot(cross(N, T), dP/dv))). Per texel the
//   interpolated T is re-orthonormalised against the interpolated N, which is what a shader does.
//
// Frame correctness: the height gradient is taken in WORLD space, not in texel space. Per texel
//   dH/du, dH/dv are central differences of the height field inside the texel's own chart (one-sided at
//   the chart border, never across into a neighbouring chart in the atlas), and the triangle's in-plane
//   gradients of the u and v functions (grad u, grad v: world vectors, 1/m) turn them into the world-space
//   surface gradient   grad H = dH/du * grad u + dH/dv * grad v.
//   That accounts for each chart's own UV->world Jacobian (texel density, rotation, mirroring, and the
//   shear of faces tilted against the chart's projection plane). The perturbed normal
//   n' = normalize(N - grad_t H) (grad_t = component tangent to N) is then expressed in the texel's
//   tangent frame. Because the height is a function of world position (strokes are evaluated in 3D) and
//   the gradient is reconstructed in world space, a stroke crossing a chart seam shades continuously
//   whatever the two charts' orientations are.

const tmp = new Float64Array(3);

/** per-vertex fallback tangents (Float32Array(4V)) for gathered geometry G (pos, nrm, uv, idx) */
export function vertexTangentsFallback(G) {
  const { V, T, pos: P, nrm: NR, uv: UV, idx: I } = G;
  const acc = new Float64Array(V * 6); // T xyz, B xyz
  for (let t = 0; t < T; t++) {
    const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
    const e1x = P[b * 3] - P[a * 3], e1y = P[b * 3 + 1] - P[a * 3 + 1], e1z = P[b * 3 + 2] - P[a * 3 + 2];
    const e2x = P[c * 3] - P[a * 3], e2y = P[c * 3 + 1] - P[a * 3 + 1], e2z = P[c * 3 + 2] - P[a * 3 + 2];
    const d1u = UV[b * 2] - UV[a * 2], d1v = UV[b * 2 + 1] - UV[a * 2 + 1];
    const d2u = UV[c * 2] - UV[a * 2], d2v = UV[c * 2 + 1] - UV[a * 2 + 1];
    const r = d1u * d2v - d2u * d1v;
    if (!(Math.abs(r) > 1e-14)) continue;
    // same weighting as tangents.js computeTangents: (dP/du, dP/dv) * |uv area|
    const sg = r > 0 ? 1 : -1;
    const tx = (e1x * d2v - e2x * d1v) * sg, ty = (e1y * d2v - e2y * d1v) * sg, tz = (e1z * d2v - e2z * d1v) * sg;
    const bx = (e2x * d1u - e1x * d2u) * sg, by = (e2y * d1u - e1y * d2u) * sg, bz = (e2z * d1u - e1z * d2u) * sg;
    if (!Number.isFinite(tx + ty + tz + bx + by + bz)) continue;
    for (const v of [a, b, c]) {
      acc[v * 6] += tx; acc[v * 6 + 1] += ty; acc[v * 6 + 2] += tz;
      acc[v * 6 + 3] += bx; acc[v * 6 + 4] += by; acc[v * 6 + 5] += bz;
    }
  }
  const out = new Float32Array(V * 4);
  for (let v = 0; v < V; v++) {
    const nx = NR[v * 3], ny = NR[v * 3 + 1], nz = NR[v * 3 + 2];
    let tx = acc[v * 6], ty = acc[v * 6 + 1], tz = acc[v * 6 + 2];
    const d = tx * nx + ty * ny + tz * nz;
    tx -= nx * d; ty -= ny * d; tz -= nz * d;
    let l = Math.hypot(tx, ty, tz);
    if (!(l > 1e-12)) { // no UV info: any tangent
      const ax = Math.abs(nx) < 0.9 ? 1 : 0, az = ax ? 0 : 1;
      const dd = ax * nx + az * nz;
      tx = ax - nx * dd; ty = -ny * dd; tz = az - nz * dd; l = Math.hypot(tx, ty, tz) || 1;
    }
    tx /= l; ty /= l; tz /= l;
    const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
    const w = cx * acc[v * 6 + 3] + cy * acc[v * 6 + 4] + cz * acc[v * 6 + 5] < 0 ? -1 : 1;
    out[v * 4] = tx; out[v * 4 + 1] = ty; out[v * 4 + 2] = tz; out[v * 4 + 3] = w;
  }
  return out;
}

/**
 * Static per-geometry data for the height -> normal conversion:
 *   gu, gv: Float32Array(3T) world-space in-plane gradients of u and v per triangle, pre-scaled by S / 2
 *           so that grad H = (H[x+1] - H[x-1]) * gu + (H[y+1] - H[y-1]) * gv
 *   chart:  Int32Array(T) chart id (connected components of triangles sharing vertex indices: unwrap
 *           duplicates vertices along chart seams, so charts share none)
 *   tan:    Float32Array(4V) tangent frame (mesh.tangents where given, else the fallback)
 */
export function prepareNormalData(G, S) {
  const { V, T, pos: P, uv: UV, idx: I } = G;
  const gu = new Float32Array(T * 3), gv = new Float32Array(T * 3);
  const h = S / 2;
  for (let t = 0; t < T; t++) {
    const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
    const e1x = P[b * 3] - P[a * 3], e1y = P[b * 3 + 1] - P[a * 3 + 1], e1z = P[b * 3 + 2] - P[a * 3 + 2];
    const e2x = P[c * 3] - P[a * 3], e2y = P[c * 3 + 1] - P[a * 3 + 1], e2z = P[c * 3 + 2] - P[a * 3 + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const n2 = nx * nx + ny * ny + nz * nz;
    const d1u = UV[b * 2] - UV[a * 2], d1v = UV[b * 2 + 1] - UV[a * 2 + 1];
    const d2u = UV[c * 2] - UV[a * 2], d2v = UV[c * 2 + 1] - UV[a * 2 + 1];
    const uvA = Math.abs(d1u * d2v - d2u * d1v);
    const e2 = Math.max(e1x * e1x + e1y * e1y + e1z * e1z, e2x * e2x + e2y * e2y + e2z * e2z);
    if (!(n2 > e2 * e2 * 1e-10) || !(uvA > 1e-14) || !Number.isFinite(n2)) continue; // degenerate: flat
    // grad f = ((fb - fa) (e2 x n) + (fc - fa) (n x e1)) / |n|^2
    const ax = e2y * nz - e2z * ny, ay = e2z * nx - e2x * nz, az = e2x * ny - e2y * nx;   // e2 x n
    const bx = ny * e1z - nz * e1y, by = nz * e1x - nx * e1z, bz = nx * e1y - ny * e1x;   // n x e1
    const k = h / n2;
    gu[t * 3] = (d1u * ax + d2u * bx) * k; gu[t * 3 + 1] = (d1u * ay + d2u * by) * k; gu[t * 3 + 2] = (d1u * az + d2u * bz) * k;
    gv[t * 3] = (d1v * ax + d2v * bx) * k; gv[t * 3 + 1] = (d1v * ay + d2v * by) * k; gv[t * 3 + 2] = (d1v * az + d2v * bz) * k;
  }
  // charts: union-find over vertex indices
  const parent = new Int32Array(V);
  for (let i = 0; i < V; i++) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let t = 0; t < T; t++) {
    const a = find(I[t * 3]), b = find(I[t * 3 + 1]), c = find(I[t * 3 + 2]);
    if (b !== a) parent[b] = a;
    if (c !== a && find(c) !== a) parent[find(c)] = a;
  }
  const chart = new Int32Array(T);
  for (let t = 0; t < T; t++) chart[t] = find(I[t * 3]);
  let tan = vertexTangentsFallback(G);
  if (G.tan) {
    // mesh-supplied tangents override the fallback per vertex (G.tanOk marks vertices that had them)
    for (let v = 0; v < V; v++) if (G.tanOk[v]) for (let k = 0; k < 4; k++) tan[v * 4 + k] = G.tan[v * 4 + k];
  }
  return { gu, gv, chart, tan };
}

/**
 * Tangent-space normals for chart texels in the rectangle [x0, x1] x [y0, y1] (texel coords, y = v * S,
 * inclusive, clamped), written into `out` (flipped RGBA8, like the albedo). Texels outside the charts are
 * left alone (dilate afterwards).
 *   H: Float32Array(S*S) relief height (m), strength: number or Float32Array(S*S) (normal strength per texel)
 */
export function normalsRect(G, R, ND, H, strength, S, out, x0 = 0, y0 = 0, x1 = S - 1, y1 = S - 1) {
  const { tri, b1, b2 } = R;
  const { gu, gv, chart, tan } = ND;
  const NR = G.nrm, I = G.idx;
  const perTexel = typeof strength !== 'number';
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(S - 1, x1); y1 = Math.min(S - 1, y1);
  for (let y = y0; y <= y1; y++) {
    const row = (S - 1 - y) * S;
    for (let x = x0; x <= x1; x++) {
      const ti = y * S + x;
      const t = tri[ti];
      if (t < 0) continue;
      const di = (row + x) * 4;
      const ch = chart[t];
      const h0 = H[ti];
      // central differences inside the chart, one-sided at its border
      let dx = 0, dy = 0;
      {
        const l = x > 0 && tri[ti - 1] >= 0 && chart[tri[ti - 1]] === ch;
        const r = x < S - 1 && tri[ti + 1] >= 0 && chart[tri[ti + 1]] === ch;
        if (l && r) dx = H[ti + 1] - H[ti - 1]; else if (r) dx = 2 * (H[ti + 1] - h0); else if (l) dx = 2 * (h0 - H[ti - 1]);
        const d = y > 0 && tri[ti - S] >= 0 && chart[tri[ti - S]] === ch;
        const u = y < S - 1 && tri[ti + S] >= 0 && chart[tri[ti + S]] === ch;
        if (d && u) dy = H[ti + S] - H[ti - S]; else if (u) dy = 2 * (H[ti + S] - h0); else if (d) dy = 2 * (h0 - H[ti - S]);
      }
      const st = perTexel ? strength[ti] : strength;
      const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
      const u = b1[ti], v = b2[ti], w = 1 - u - v;
      let nx = NR[a * 3] * w + NR[b * 3] * u + NR[c * 3] * v;
      let ny = NR[a * 3 + 1] * w + NR[b * 3 + 1] * u + NR[c * 3 + 1] * v;
      let nz = NR[a * 3 + 2] * w + NR[b * 3 + 2] * u + NR[c * 3 + 2] * v;
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1; nx /= nl; ny /= nl; nz /= nl;
      // world-space surface gradient of the relief
      let hx = (dx * gu[t * 3] + dy * gv[t * 3]) * st;
      let hy = (dx * gu[t * 3 + 1] + dy * gv[t * 3 + 1]) * st;
      let hz = (dx * gu[t * 3 + 2] + dy * gv[t * 3 + 2]) * st;
      const hn = hx * nx + hy * ny + hz * nz;
      hx -= nx * hn; hy -= ny * hn; hz -= nz * hn;
      let px = nx - hx, py = ny - hy, pz = nz - hz;
      const pl = Math.sqrt(px * px + py * py + pz * pz) || 1; px /= pl; py /= pl; pz /= pl;
      // tangent frame
      let tx = tan[a * 4] * w + tan[b * 4] * u + tan[c * 4] * v;
      let ty = tan[a * 4 + 1] * w + tan[b * 4 + 1] * u + tan[c * 4 + 1] * v;
      let tz = tan[a * 4 + 2] * w + tan[b * 4 + 2] * u + tan[c * 4 + 2] * v;
      const hw = tan[a * 4 + 3] * w + tan[b * 4 + 3] * u + tan[c * 4 + 3] * v;
      const td = tx * nx + ty * ny + tz * nz;
      tx -= nx * td; ty -= ny * td; tz -= nz * td;
      let tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (!(tl > 1e-9)) { orthoAny(nx, ny, nz); tx = tmp[0]; ty = tmp[1]; tz = tmp[2]; tl = 1; }
      tx /= tl; ty /= tl; tz /= tl;
      const sg = hw < 0 ? -1 : 1;
      const bx = (ny * tz - nz * ty) * sg, by = (nz * tx - nx * tz) * sg, bz = (nx * ty - ny * tx) * sg;
      const cx = px * tx + py * ty + pz * tz;
      const cy = px * bx + py * by + pz * bz;
      const cz = px * nx + py * ny + pz * nz;
      out[di] = Math.round((cx * 0.5 + 0.5) * 255);
      out[di + 1] = Math.round((cy * 0.5 + 0.5) * 255);
      out[di + 2] = Math.round((cz * 0.5 + 0.5) * 255);
      out[di + 3] = 255;
    }
  }
}

function orthoAny(nx, ny, nz) {
  const ax = Math.abs(nx) < 0.9 ? 1 : 0, az = ax ? 0 : 1;
  const d = ax * nx + az * nz;
  tmp[0] = ax - nx * d; tmp[1] = -ny * d; tmp[2] = az - nz * d;
}

/** multi-source BFS: every non-chart texel gets the RGBA of its nearest chart texel (flipped image data) */
export function dilateData(D, tri, S, fill = [128, 128, 128, 255]) {
  const N = S * S;
  const queue = new Int32Array(N);
  const mark = new Uint8Array(N);
  let head = 0, tail = 0;
  for (let y = 0; y < S; y++) {
    const row = (S - 1 - y) * S;
    for (let x = 0; x < S; x++) if (tri[y * S + x] >= 0) mark[row + x] = 1;
  }
  for (let i = 0; i < N; i++) if (mark[i]) queue[tail++] = i;
  if (tail === 0) { for (let i = 0; i < N; i++) for (let k = 0; k < 4; k++) D[i * 4 + k] = fill[k]; return; }
  while (head < tail) {
    const i = queue[head++];
    const x = i % S;
    for (let q = 0; q < 4; q++) {
      const j = q === 0 ? (x > 0 ? i - 1 : -1) : q === 1 ? (x < S - 1 ? i + 1 : -1) : q === 2 ? i - S : i + S;
      if (j < 0 || j >= N || mark[j]) continue;
      mark[j] = 1;
      D[j * 4] = D[i * 4]; D[j * 4 + 1] = D[i * 4 + 1]; D[j * 4 + 2] = D[i * 4 + 2]; D[j * 4 + 3] = D[i * 4 + 3];
      queue[tail++] = j;
    }
  }
}

/**
 * Decode a tangent-space normal-map texel back to a world-space normal (debug / tests / relit previews).
 * G-like inputs: per-vertex normals NR, tangents TAN (4V), triangle (a, b, c) with barycentrics (u, v).
 */
export function decodeWorldNormal(rgb, NR, TAN, a, b, c, u, v, out = [0, 0, 0]) {
  const w = 1 - u - v;
  let nx = NR[a * 3] * w + NR[b * 3] * u + NR[c * 3] * v;
  let ny = NR[a * 3 + 1] * w + NR[b * 3 + 1] * u + NR[c * 3 + 1] * v;
  let nz = NR[a * 3 + 2] * w + NR[b * 3 + 2] * u + NR[c * 3 + 2] * v;
  const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
  let tx = TAN[a * 4] * w + TAN[b * 4] * u + TAN[c * 4] * v;
  let ty = TAN[a * 4 + 1] * w + TAN[b * 4 + 1] * u + TAN[c * 4 + 1] * v;
  let tz = TAN[a * 4 + 2] * w + TAN[b * 4 + 2] * u + TAN[c * 4 + 2] * v;
  const hw = TAN[a * 4 + 3] * w + TAN[b * 4 + 3] * u + TAN[c * 4 + 3] * v;
  const td = tx * nx + ty * ny + tz * nz;
  tx -= nx * td; ty -= ny * td; tz -= nz * td;
  const tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl;
  const sg = hw < 0 ? -1 : 1;
  const bx = (ny * tz - nz * ty) * sg, by = (nz * tx - nx * tz) * sg, bz = (nx * ty - ny * tx) * sg;
  const cx = rgb[0] / 255 * 2 - 1, cy = rgb[1] / 255 * 2 - 1, cz = rgb[2] / 255 * 2 - 1;
  let x = tx * cx + bx * cy + nx * cz, y = ty * cx + by * cy + ny * cz, z = tz * cx + bz * cy + nz * cz;
  const l = Math.hypot(x, y, z) || 1;
  out[0] = x / l; out[1] = y / l; out[2] = z / l;
  return out;
}
