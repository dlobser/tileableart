// Part transforms. A part's outline lives in its local XY plane; inflation is along local +-Z.
// transform = { position:[x,y,z] meters, rotation:[x,y,z] euler DEGREES applied in XYZ order
// (same as three.js Euler 'XYZ'), scale:[x,y,z] }.  World is Y up, right-handed.

const D2R = Math.PI / 180;

export function identityTransform() {
  return { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
}

/** Column-major 4x4 (three.js Matrix4.elements layout) from a transform. */
export function composeMatrix(t = {}) {
  const [px, py, pz] = t.position || [0, 0, 0];
  const [rx, ry, rz] = (t.rotation || [0, 0, 0]).map((d) => d * D2R);
  const [sx, sy, sz] = t.scale || [1, 1, 1];
  const a = Math.cos(rx), b = Math.sin(rx);
  const c = Math.cos(ry), d = Math.sin(ry);
  const e = Math.cos(rz), f = Math.sin(rz);
  // three.js Euler XYZ rotation matrix
  const r00 = c * e, r01 = -c * f, r02 = d;
  const r10 = a * f + b * e * d, r11 = a * e - b * f * d, r12 = -b * c;
  const r20 = b * f - a * e * d, r21 = b * e + a * f * d, r22 = a * c;
  return [
    r00 * sx, r10 * sx, r20 * sx, 0,
    r01 * sy, r11 * sy, r21 * sy, 0,
    r02 * sz, r12 * sz, r22 * sz, 0,
    px, py, pz, 1,
  ];
}

export function multiplyMatrices(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

export function transformPoint(m, [x, y, z]) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/** Transform positions in place; flips winding if the matrix mirrors. Drops normals (recompute). */
export function applyMatrixToMesh(mesh, m) {
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i], y = p[i + 1], z = p[i + 2];
    p[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
    p[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    p[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  const det =
    m[0] * (m[5] * m[10] - m[9] * m[6]) -
    m[4] * (m[1] * m[10] - m[9] * m[2]) +
    m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (det < 0) {
    const idx = mesh.indices;
    for (let t = 0; t < idx.length; t += 3) { const tmp = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = tmp; }
  }
  delete mesh.normals;
  return mesh;
}
