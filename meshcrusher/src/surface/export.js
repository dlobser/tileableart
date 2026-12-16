// Model export: glTF 2.0 binary (.glb) with an embedded PNG atlas, and Wavefront OBJ + MTL.
//
//   exportGLB(meshes, image, { name = 'thing', catchers = [], ao = true, lods = [], vertexColors }) -> Uint8Array
//     One buffer; per mesh POSITION / NORMAL / TEXCOORD_0 (+ indices, uint16 when they fit, else
//     uint32); POSITION min/max; one node per mesh (mesh.name) under a root node named `name`. glTF UVs
//     are top-left origin, so v -> 1 - v. Same axes as ours (right-handed, Y up): no conversion.
//     Material '<name>_paint': baseColorTexture = embedded PNG (when image), metallic 0, roughness 0.9.
//     image === null -> no texture; COLOR_0 (linear float RGB) from mesh.colors instead.
//
//   Normal map (image.normalMap = { width, height, data RGBA }, tangent space, OpenGL/glTF "+Y up"):
//     embedded as a second PNG, material.normalTexture, and every mesh using it gets TANGENT (VEC4 float)
//     = mesh.tangents unchanged (computed when missing). Convention (see tangents.js): tangent = dP/du,
//     w such that B = cross(N, T) * w points along increasing INTERNAL v = decreasing glTF v = towards the
//     top of the image, which is what glTF's "+Y up" normal texture expects. No normalMap -> no TANGENT,
//     no normalTexture: byte-identical to the output without this feature.
//
//   Vertex colours: a mesh with `mesh.vcolors` (linear RGB, bakeVertexColors) gets COLOR_0 = vcolors as
//     VEC4 UNSIGNED_SHORT normalized (a = 1). mesh.vcolorsMode 'paint' (albedo baked into the vertex
//     colours) or a mesh without uvs next to a textured one -> material '<name>_vcolor' (no base colour
//     texture: COLOR_0 IS the colour; '<name>_vcolor_normal' when it still has uvs and a normal map), so
//     a standard viewer never multiplies the paint twice. Option vertexColors: 'none' drops COLOR_0
//     from object meshes; 'ao' | 'paint' re-bakes vcolors for the export (intoTexture = !ao).
//     Meshes without vcolors keep the legacy AO behaviour below.
//
//   LODs (options.lods = Mesh[][] from the pipeline, one array per level, same order as meshes): node
//     names become '<group>_LOD0', '<group>_LOD1', ... (siblings under the root, Unity naming). LOD
//     meshes without uvs use the '<name>_vcolor' material.
//
//   Ambient occlusion, legacy (options { ao = true, catchers = [] }):
//     A mesh with `mesh.ao` (and ao !== false) and no vcolors gets COLOR_0 = VEC4 UNSIGNED_SHORT
//     normalized, rgb = ao (linear grey, 1 = open), a = 1. glTF multiplies COLOR_0 into the base colour,
//     so the textured material shows the AO. Without a texture, rgb = linear(mesh.colors) * ao instead.
//     Pass ao:false when the AO was already multiplied into the texture (settings.ao.intoTexture).
//     `catchers` (from buildShadowCatchers) become extra nodes under the root with their own
//     material `<name>_shadow`: untextured, metallic 0, roughness 1, alphaMode BLEND, single-sided;
//     COLOR_0 = VEC4 UNSIGNED_SHORT normalized, a = 1 - ao (= shadow amount). Black shadows (default):
//     baseColorFactor [0,0,0,1], rgb = 1. Coloured shadows (any catcher.colors not black):
//     baseColorFactor [1,1,1,1], rgb = linear(catcher.colors). Catchers: POSITION / NORMAL / COLOR_0.
//   exportOBJ(meshes, { name = 'thing', vertexColors = false, ao = true }) -> { obj, mtl }
//     `o` per mesh, v / vt / vn, mtllib + usemtl, texture referenced as `${name}.png`.

import { encodePNG } from './png.js';
import { srgbToLinear } from '../core/color.js';
import { computeTangents } from './tangents.js';
import { bakeVertexColors } from './vertexbake.js';

const VC_OVERRIDES = ['ao', 'paint', 'none'];

const FLOAT = 5126, UINT = 5125, USHORT = 5123;
const clamp01 = (v) => (v > 0 ? (v < 1 ? v : 1) : 0);
const u16 = (v) => Math.round(clamp01(v) * 65535);
const ARRAY_BUFFER = 34962, ELEMENT_ARRAY_BUFFER = 34963;

function vertexNormals(m) {
  const P = m.positions, I = m.indices;
  const n = new Float32Array(P.length);
  for (let t = 0; t + 2 < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    if (c >= P.length || a >= P.length || b >= P.length) continue;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const i of [a, b, c]) { n[i] += nx; n[i + 1] += ny; n[i + 2] += nz; }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]);
    if (l > 1e-12) { n[i] /= l; n[i + 1] /= l; n[i + 2] /= l; } else { n[i] = 0; n[i + 1] = 1; n[i + 2] = 0; }
  }
  return n;
}

/** normals must be unit length for validators; fix zero / NaN ones */
function cleanNormals(src) {
  const n = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i], y = src[i + 1], z = src[i + 2];
    const l = Math.hypot(x, y, z);
    if (l > 1e-8 && Number.isFinite(l)) { n[i] = x / l; n[i + 1] = y / l; n[i + 2] = z / l; } else { n[i + 1] = 1; }
  }
  return n;
}

const safeName = (s, fallback) => (typeof s === 'string' && s.length ? s : fallback);

export function exportGLB(meshes, image, { name = 'thing', catchers = [], ao: writeAO = true, lods = [], vertexColors } = {}) {
  const list = (Array.isArray(meshes) ? meshes : [meshes]).filter((m) => m && m.positions);
  const catcherList = (Array.isArray(catchers) ? catchers : [catchers]).filter((m) => m && m.positions && m.indices && m.indices.length >= 3);
  const lodLists = (Array.isArray(lods) ? lods : []).filter((L) => Array.isArray(L));
  const vcMode = VC_OVERRIDES.includes(vertexColors) ? vertexColors : null;
  // coloured shadow catchers (settings.ao.color / bounce) need a white base colour + rgb in COLOR_0
  const catcherTinted = catcherList.some((c) => c.colors && c.colors.some((v) => v > 1e-6));
  const chunks = []; // { bytes, target }
  let byteLength = 0;
  const bufferViews = [], accessors = [];
  const addView = (bytes, target) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); byteLength += pad; }
    const view = { buffer: 0, byteOffset: byteLength, byteLength: bytes.byteLength };
    if (target) view.target = target;
    chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    byteLength += bytes.byteLength;
    bufferViews.push(view);
    return bufferViews.length - 1;
  };
  const addAccessor = (arr, type, componentType, count, target, extra = {}) => {
    const view = addView(arr, target);
    accessors.push({ bufferView: view, componentType, count, type, ...extra });
    return accessors.length - 1;
  };

  const base = safeName(name, 'thing');
  const hasImage = !!(image && image.data && image.width > 0 && image.height > 0);
  const nm = image && image.normalMap;
  const hasNormal = !!(nm && nm.data && nm.width > 0 && nm.height > 0 && nm.data.length >= nm.width * nm.height * 4);
  const gltfMeshes = [], nodes = [{ name: base, children: [] }];
  const materials = [{
    name: base + '_paint',
    pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.9, baseColorFactor: [1, 1, 1, 1] },
    doubleSided: false,
  }];
  // lazily created materials
  const matIndex = {};
  let usesAlbedo = false, usesNormal = false;
  const getMat = (kind) => {
    if (kind === 'paint') { if (hasImage) usesAlbedo = true; if (hasNormal) usesNormal = true; return 0; }
    if (matIndex[kind] !== undefined) return matIndex[kind];
    const m = {
      name: base + (kind === 'vcolorNormal' ? '_vcolor_normal' : kind === 'vcolor' ? '_vcolor' : '_shadow'),
      pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: kind === 'shadow' ? 1 : 0.9, baseColorFactor: [1, 1, 1, 1] },
      doubleSided: false,
    };
    if (kind === 'vcolorNormal') usesNormal = true;
    materials.push(m);
    matIndex[kind] = materials.length - 1;
    return matIndex[kind];
  };

  const writeColor4 = (V, fn) => {
    const col = new Uint16Array(V * 4);
    const c = [0, 0, 0, 1];
    for (let i = 0; i < V; i++) { fn(i, c); for (let k = 0; k < 4; k++) col[i * 4 + k] = u16(c[k]); }
    return addAccessor(col, 'VEC4', USHORT, V, ARRAY_BUFFER, { normalized: true });
  };

  // decide material + colour source for an object mesh
  const planMesh = (m) => {
    const V = (m.positions.length / 3) | 0;
    const hasUV = !!(m.uvs && m.uvs.length >= V * 2);
    let vc = m.vcolors && m.vcolors.length >= V * 3 ? m.vcolors : null;
    let mode = vc ? (m.vcolorsMode || 'ao') : null;
    if (vcMode === 'none') { vc = null; mode = null; } else if (vcMode && vcMode !== mode) {
      [vc] = bakeVertexColors([m], image, { mode: vcMode, intoTexture: !writeAO, assign: false });
      mode = vc ? vcMode : null;
    }
    if (!hasUV && !vc && vcMode !== 'none' && hasImage) {
      // untextured mesh next to textured ones (e.g. a vertex-colour LOD without a bake): colours x ao
      [vc] = bakeVertexColors([m], null, { mode: 'paint', intoTexture: !writeAO, assign: false });
      mode = 'paint';
    }
    // the albedo lives in COLOR_0 for 'paint' colours and for meshes without uvs: vertex-colour material
    const vertexMat = (mode === 'paint' && hasImage) || (!hasUV && hasImage);
    const normal = hasNormal && hasUV;
    const mat = vertexMat ? getMat(normal ? 'vcolorNormal' : 'vcolor') : getMat('paint');
    return { V, hasUV, vc, mat, normal, vertexMat, legacy: !vc && vcMode !== 'none' && !m.vcolors };
  };

  const writeMesh = (m, nodeName, material, colorMode, plan = null) => {
    const V = (m.positions.length / 3) | 0;
    const I = m.indices || new Uint32Array(0);
    if (V === 0 || I.length < 3) { nodes[0].children.push(nodes.length); nodes.push({ name: nodeName }); return; }
    const pos = new Float32Array(m.positions.subarray(0, V * 3));
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < V; i++) for (let k = 0; k < 3; k++) {
      let v = pos[i * 3 + k];
      if (!Number.isFinite(v)) { v = 0; pos[i * 3 + k] = 0; }
      if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v;
    }
    const attributes = {};
    attributes.POSITION = addAccessor(pos, 'VEC3', FLOAT, V, ARRAY_BUFFER, { min, max });
    const nrm = m.normals && m.normals.length >= V * 3 ? cleanNormals(m.normals.subarray(0, V * 3)) : vertexNormals(m);
    attributes.NORMAL = addAccessor(nrm, 'VEC3', FLOAT, V, ARRAY_BUFFER);
    const AO = m.ao && m.ao.length >= V ? m.ao : null;
    if (colorMode === 'catcher') {
      // default: rgb = 1 on a black base colour, alpha = shadow amount. Coloured shadows (ao.color /
      // bounce): white base colour, rgb = linear shadow colour.
      const C = m.colors && m.colors.length >= V * 3 ? m.colors : null;
      attributes.COLOR_0 = writeColor4(V, (i, c) => {
        if (catcherTinted && C) { c[0] = srgbToLinear(clamp01(C[i * 3])); c[1] = srgbToLinear(clamp01(C[i * 3 + 1])); c[2] = srgbToLinear(clamp01(C[i * 3 + 2])); } else c[0] = c[1] = c[2] = 1;
        c[3] = AO ? 1 - AO[i] : 0;
      });
    } else {
      const usesTex = (hasImage && !plan.vertexMat) || plan.normal;
      if (usesTex && plan.hasUV) {
        const uv = new Float32Array(V * 2);
        for (let i = 0; i < V; i++) { uv[i * 2] = m.uvs[i * 2]; uv[i * 2 + 1] = 1 - m.uvs[i * 2 + 1]; }
        attributes.TEXCOORD_0 = addAccessor(uv, 'VEC2', FLOAT, V, ARRAY_BUFFER);
      }
      if (plan.normal) {
        // TANGENT is written exactly as mesh.tangents (see tangents.js: the internal frame IS glTF's
        // once v is flipped in TEXCOORD_0)
        let T = m.tangents && m.tangents.length >= V * 4 ? m.tangents : null;
        if (!T) T = computeTangents({ positions: m.positions, indices: m.indices, normals: nrm, uvs: m.uvs });
        const tan = new Float32Array(V * 4);
        for (let i = 0; i < V; i++) {
          let x = T[i * 4], y = T[i * 4 + 1], z = T[i * 4 + 2];
          const l = Math.hypot(x, y, z);
          if (l > 1e-8 && Number.isFinite(l)) { x /= l; y /= l; z /= l; } else { x = 1; y = 0; z = 0; }
          tan[i * 4] = x; tan[i * 4 + 1] = y; tan[i * 4 + 2] = z; tan[i * 4 + 3] = T[i * 4 + 3] < 0 ? -1 : 1;
        }
        attributes.TANGENT = addAccessor(tan, 'VEC4', FLOAT, V, ARRAY_BUFFER);
      }
      if (plan.vc) {
        const vc = plan.vc;
        attributes.COLOR_0 = writeColor4(V, (i, c) => { c[0] = vc[i * 3]; c[1] = vc[i * 3 + 1]; c[2] = vc[i * 3 + 2]; c[3] = 1; });
      } else if (plan.legacy) {
        const useAO = writeAO && AO;
        if (!hasImage && m.colors && m.colors.length >= V * 3) {
          if (useAO) {
            attributes.COLOR_0 = writeColor4(V, (i, c) => { for (let k = 0; k < 3; k++) c[k] = srgbToLinear(clamp01(m.colors[i * 3 + k] || 0)) * AO[i]; c[3] = 1; });
          } else {
            const col = new Float32Array(V * 3);
            for (let i = 0; i < V * 3; i++) col[i] = srgbToLinear(Math.min(1, Math.max(0, m.colors[i] || 0)));
            attributes.COLOR_0 = addAccessor(col, 'VEC3', FLOAT, V, ARRAY_BUFFER);
          }
        } else if (useAO) {
          attributes.COLOR_0 = writeColor4(V, (i, c) => { c[0] = c[1] = c[2] = AO[i]; c[3] = 1; });
        }
      }
    }
    // indices (clamped into range; uint16 when possible)
    const n = I.length - (I.length % 3);
    let idxArr;
    let ct;
    if (V <= 65535) {
      idxArr = new Uint16Array(n); ct = USHORT;
    } else { idxArr = new Uint32Array(n); ct = UINT; }
    for (let i = 0; i < n; i++) idxArr[i] = Math.min(V - 1, I[i]);
    const indices = addAccessor(idxArr, 'SCALAR', ct, n, ELEMENT_ARRAY_BUFFER);
    gltfMeshes.push({ name: nodeName, primitives: [{ attributes, indices, material, mode: 4 }] });
    nodes[0].children.push(nodes.length);
    nodes.push({ name: nodeName, mesh: gltfMeshes.length - 1 });
  };

  const writeObject = (m, nodeName) => { const plan = planMesh(m); writeMesh(m, nodeName, plan.mat, 'paint', plan); };
  list.forEach((m, mi) => {
    const nmM = safeName(m.name, `mesh${mi}`);
    if (!lodLists.length) { writeObject(m, nmM); return; }
    // LOD chain per group: <group>_LOD0, <group>_LOD1, ... (siblings, Unity-style naming)
    writeObject(m, nmM + '_LOD0');
    lodLists.forEach((L, li) => { const lm = L[mi]; if (lm && lm.positions) writeObject(lm, nmM + '_LOD' + (li + 1)); });
  });
  if (catcherList.length) {
    const sm = getMat('shadow');
    materials[sm].pbrMetallicRoughness.baseColorFactor = catcherTinted ? [1, 1, 1, 1] : [0, 0, 0, 1];
    materials[sm].alphaMode = 'BLEND';
    catcherList.forEach((m, ci) => writeMesh(m, safeName(m.name, `shadow${ci}`), sm, 'catcher'));
  }

  const json = {
    asset: { version: '2.0', generator: 'MeshCrusher' },
    scene: 0,
    scenes: [{ name: base + '_scene', nodes: [0] }],
    nodes,
    materials,
    buffers: [],
    bufferViews,
    accessors,
  };
  if (gltfMeshes.length) json.meshes = gltfMeshes;
  if ((hasImage && usesAlbedo) || usesNormal) {
    json.images = [];
    json.textures = [];
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }];
    const addTex = (img, label) => {
      const view = addView(encodePNG(img), 0);
      json.images.push({ name: base + label, bufferView: view, mimeType: 'image/png' });
      json.textures.push({ sampler: 0, source: json.images.length - 1 });
      return json.textures.length - 1;
    };
    if (hasImage && usesAlbedo) materials[0].pbrMetallicRoughness.baseColorTexture = { index: addTex(image, '_albedo'), texCoord: 0 };
    if (usesNormal) {
      const ni = addTex(nm, '_normal');
      for (const m of materials) if (m === materials[0] ? hasNormal && usesNormalOnPaint() : m.name.endsWith('_vcolor_normal')) m.normalTexture = { index: ni, texCoord: 0 };
    }
  }
  function usesNormalOnPaint() { return gltfMeshes.some((gm) => gm.primitives[0].material === 0 && gm.primitives[0].attributes.TANGENT !== undefined); }
  // pad BIN to 4
  const binPad = (4 - (byteLength % 4)) % 4;
  if (binPad) { chunks.push(new Uint8Array(binPad)); byteLength += binPad; }
  json.buffers.push({ byteLength });
  if (!bufferViews.length) { delete json.bufferViews; delete json.accessors; }
  if (byteLength === 0) delete json.buffers;

  let jsonStr = JSON.stringify(json);
  const jsonBytesRaw = new TextEncoder().encode(jsonStr);
  const jsonLen = Math.ceil(jsonBytesRaw.length / 4) * 4;
  const total = 12 + 8 + jsonLen + (byteLength ? 8 + byteLength : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
  out.set(jsonBytesRaw, 20);
  for (let i = 20 + jsonBytesRaw.length; i < 20 + jsonLen; i++) out[i] = 0x20; // pad with spaces
  if (byteLength) {
    let o = 20 + jsonLen;
    dv.setUint32(o, byteLength, true);
    dv.setUint32(o + 4, 0x004e4942, true); // 'BIN\0'
    o += 8;
    for (const c of chunks) { out.set(c, o); o += c.length; }
  }
  return out;
}

const fmt = (v) => {
  if (!Number.isFinite(v)) return '0';
  const s = v.toFixed(6);
  return s.indexOf('.') >= 0 ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

export function exportOBJ(meshes, { name = 'thing', vertexColors = false, ao = true } = {}) {
  const list = (Array.isArray(meshes) ? meshes : [meshes]).filter((m) => m && m.positions);
  const nm = safeName(name, 'thing');
  const mat = nm + '_paint';
  const lines = [`# MeshCrusher export: ${nm}`, `mtllib ${nm}.mtl`];
  let vo = 1, to = 1, no = 1;
  list.forEach((m, mi) => {
    const V = (m.positions.length / 3) | 0;
    const P = m.positions;
    const N = m.normals && m.normals.length >= V * 3 ? m.normals : vertexNormals(m);
    const UV = m.uvs && m.uvs.length >= V * 2 ? m.uvs : null;
    // vertexColors: `v x y z r g b` (sRGB colours, times mesh.ao when present; grey = ao without colours)
    const A = vertexColors && ao && m.ao && m.ao.length >= V ? m.ao : null;
    let C = vertexColors && m.colors && m.colors.length >= V * 3 ? m.colors : null;
    if (A) {
      const c = new Float32Array(V * 3);
      for (let i = 0; i < V * 3; i++) c[i] = (C ? C[i] : 1) * A[(i / 3) | 0];
      C = c;
    }
    lines.push(`o ${safeName(m.name, `mesh${mi}`).replace(/\s+/g, '_')}`);
    for (let i = 0; i < V; i++) {
      let l = `v ${fmt(P[i * 3])} ${fmt(P[i * 3 + 1])} ${fmt(P[i * 3 + 2])}`;
      if (C) l += ` ${fmt(C[i * 3])} ${fmt(C[i * 3 + 1])} ${fmt(C[i * 3 + 2])}`;
      lines.push(l);
    }
    if (UV) for (let i = 0; i < V; i++) lines.push(`vt ${fmt(UV[i * 2])} ${fmt(UV[i * 2 + 1])}`);
    for (let i = 0; i < V; i++) lines.push(`vn ${fmt(N[i * 3])} ${fmt(N[i * 3 + 1])} ${fmt(N[i * 3 + 2])}`);
    lines.push(`usemtl ${mat}`, 's 1');
    const I = m.indices || [];
    for (let t = 0; t + 2 < I.length; t += 3) {
      const f = [I[t], I[t + 1], I[t + 2]].map((i) => {
        const v = Math.min(V - 1, i);
        return UV ? `${v + vo}/${v + to}/${v + no}` : `${v + vo}//${v + no}`;
      });
      lines.push(`f ${f.join(' ')}`);
    }
    vo += V; no += V; if (UV) to += V;
  });
  const mtl = [
    `# MeshCrusher material: ${nm}`,
    `newmtl ${mat}`,
    'Ka 0 0 0',
    'Kd 1 1 1',
    'Ks 0.04 0.04 0.04',
    'Ns 10',
    'd 1',
    'illum 2',
    `map_Kd ${nm}.png`,
    '',
  ].join('\n');
  return { obj: lines.join('\n') + '\n', mtl };
}
