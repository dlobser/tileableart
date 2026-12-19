// Thing -> meshes (+ painted texture). The one entry point the editor, worker and CLI use.
//
//   normalize -> per part buildPartMesh -> per group (merge ? mergeMeshesIso : concat)
//             -> unwrapMeshes -> computeTangents -> computeAO (+ aoColor) + buildShadowCatchers
//             -> bakeTexture -> bakeVertexColors -> LODs (planLODs + materializeLOD)
//   (geometry + unwrap + tangents, AO and LOD topology are cacheable across builds via `cache`)
//
// Hidden parts (part.hidden === true, the outliner's eye) are left out of every stage, exactly as if
// they were not in the Thing, but keep their index: mesh.partIds still index thing.parts.
//
// Blending rules (what the editor should tell the user; see also stats.groups / stats.warnings):
//   - Parts become one output mesh per `group`. A group is MERGED (SDF smooth union + isosurface)
//     if ANY of its parts has merge:true; otherwise it is RAW (the parts' own meshes, concatenated,
//     overlapping, no blending, subtract parts ignored). merge:false on one part of a merged group
//     does nothing: give that part its own group to keep it separate.
//   - Only parts in the same merged group blend. Parts in different groups never blend.
//   - Each part's blend radius is part.blend ?? settings.blend (subtract parts: part.blend ??
//     0.4 x voxelSize, so carves stay crisp). Two parts join with the LARGER of their two radii.
//   - The fillet is ~blend/4 deep: a blend below about one voxel (settings.voxelSize, or the
//     coarser cell the merge had to fall back to) has no visible effect; about two voxels reads.
//   - Fine detail (part.detail): when a fused set's voxel had to be raised (grid size cap), the area
//     around each such part (its joins included) is meshed at the requested settings.voxelSize in a
//     nested fine grid (iso/merge.js); stats.groups[].detailVoxelSize is the cell used there, and the
//     blend warnings judge detail parts against it. part.detailVoxel asks for another cell for that
//     part's area (finer, even when the voxel was not raised, or coarser and cheaper);
//     stats.groups[].detailVoxels[partId] = { asked, voxel } says what each detail part got.
//
// Pure JS. Namespace imports (instead of named ones) so a module that is missing an export
// fails at call time with a readable message rather than at link time.

import * as teddy from '../teddy/index.js';
import * as iso from '../iso/index.js';
import * as unwrap from '../surface/unwrap.js';
import * as paint from '../surface/paint.js';
import * as aoMod from '../surface/ao.js';
import { computeTangents } from '../surface/tangents.js';
import { bakeVertexColors } from '../surface/vertexbake.js';
import { planLODs, materializeLOD } from '../surface/lod.js';
import { RNG } from '../core/rng.js';
import { computeNormals, mergeMeshes, vertexCount, triangleCount } from '../core/mesh.js';
import { hexToRgb } from '../core/color.js';
import { normalizeThing, DEFAULT_GROUP, fuseSetOf } from './defaults.js';
import { applySpinesToMeshes, spinesKey } from '../deform/spine.js';

export { normalizeThing, DEFAULT_SETTINGS, DEFAULT_INFLATE, DEFAULT_AO_SETTINGS, DEFAULT_DUMMY, VERTEX_COLOR_MODES, MAX_LODS } from './defaults.js';

const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : 0);

function need(mod, name, modName) {
  const f = mod && mod[name];
  if (typeof f !== 'function') throw new Error(`${modName} does not export ${name}()`);
  return f;
}

/**
 * RNG for one part. Derived only from (thing.seed, part.id) so editing, adding or reordering
 * other parts never changes this part's random choices, and the editor's fast preview
 * (which inflates parts one at a time) matches the full build exactly.
 */
export function partRng(seed, partId) {
  return new RNG(seed).fork(String(partId));
}

/** RNG for a named pipeline stage (merge:<group>, paint, ...). */
export function stageRng(seed, label) {
  return new RNG(seed).fork(String(label));
}

/** A part the user hid (eye icon): left out of every build stage, as if it were not there. */
export const isHidden = (p) => !!(p && p.hidden === true);

/**
 * Parts by fuse set (in first-appearance order): one entry per output mesh. groupsMap is
 * settings.groups (see defaults.js fuseSetOf); without it every group is its own set.
 * Hidden parts are left out (a set whose parts are all hidden has no entry).
 * Returns [{ name, merged, indices:[partIndex] }].
 */
export function groupParts(parts, groupsMap) {
  const map = new Map();
  parts.forEach((p, i) => {
    if (isHidden(p)) return;
    const g = fuseSetOf(p, groupsMap);
    if (!map.has(g)) map.set(g, { name: g, indices: [] });
    map.get(g).indices.push(i);
  });
  const groups = [...map.values()];
  for (const g of groups) g.merged = g.indices.some((i) => parts[i].merge !== false);
  return groups;
}

function fillColor(mesh, hex, partIndex) {
  const V = vertexCount(mesh);
  const [r, g, b] = hexToRgb(hex);
  const colors = new Float32Array(V * 3);
  for (let i = 0; i < V; i++) { colors[i * 3] = r; colors[i * 3 + 1] = g; colors[i * 3 + 2] = b; }
  const partIds = new Uint16Array(V).fill(Math.min(65535, partIndex));
  return { ...mesh, colors, partIds };
}

const cloneJSON = (o) => JSON.parse(JSON.stringify(o));

function errMsg(e) {
  return e && e.message ? e.message : String(e);
}

// ---- build cache -----------------------------------------------------------------------------
// The caller keeps a plain object between builds and passes it as `cache`. We store:
//   cache.geometry = { key, meshes (unwrapped, private copies), stats... }
//   cache.ao       = { key, ao: Float32Array[] per mesh, catchers }
// Keys are the JSON of everything that affects the stage, so equality is exact (no hash collisions).

/**
 * Everything that affects geometry + UVs (+ vertex colours): parts, voxel/blend/jank/decimate, texture size,
 * seed, and the spines that change something (a Thing without effective spines keeps its old key).
 */
export function geometryKey(thing) {
  const sk = spinesKey(thing);
  return mergeKey(thing) + (sk ? '|spines|' + sk : '');
}

/** geometryKey without the spines: what the parts -> fused meshes stage depends on. */
export function mergeKey(thing) {
  const s = thing.settings || {};
  return JSON.stringify({
    seed: thing.seed,
    voxelSize: s.voxelSize, blend: s.blend, groups: s.groups, jank: s.jank, decimate: s.decimate, decimateDetail: s.decimateDetail, textureSize: s.textureSize,
    parts: (thing.parts || []).map((p) => ({
      id: p.id, outline: p.outline, transform: p.transform, inflate: p.inflate, deform: p.deform,
      op: p.op, group: p.group, merge: p.merge, blend: p.blend, color: p.color,
      ...(isHidden(p) ? { hidden: true } : {}), // only when hidden, so visible documents keep their old key
      ...(p.detail === true ? { detail: true } : {}), // fine detail: likewise only when on
      ...(p.detail === true && p.detailVoxel > 0 ? { detailVoxel: p.detailVoxel } : {}),
    })),
  });
}

/** Geometry key + AO settings that change the result + dummies. */
export function aoKey(geoKey, thing) {
  const a = thing.settings.ao || {};
  return geoKey + '|ao|' + JSON.stringify({
    enabled: a.enabled, strength: a.strength, radius: a.radius, samples: a.samples, seed: thing.seed,
    color: a.color, bounce: a.bounce,
    dummies: (thing.dummies || []).map((d) => ({ name: d.name, id: d.id, position: d.position, rotation: d.rotation, size: d.size, occlude: d.occlude, catchShadow: d.catchShadow, color: d.color })),
  });
}

/** Geometry key + LOD settings: the LOD topology depends on nothing else. */
export function lodKey(geoKey, thing) {
  return geoKey + '|lods|' + JSON.stringify((thing.settings.lods || []).map((l) => ({ ratio: l.ratio, textured: l.textured })));
}

const MESH_ARRAYS = ['positions', 'indices', 'normals', 'uvs', 'colors', 'partIds', 'ao', 'aoColor', 'tangents', 'vcolors'];
/** Copy with private typed arrays (so later stages can't corrupt cached data). */
function copyMesh(m) {
  const out = { ...m };
  for (const k of MESH_ARRAYS) if (m[k] && typeof m[k].slice === 'function') out[k] = m[k].slice();
  return out;
}

// ---- blending report -----------------------------------------------------------------------------

const fmtM = (v) => `${Math.round(v * 10000) / 10000} m`;

/** Static facts about a group (before meshing): what merges it, which radii its parts use. */
function groupInfo(g, parts, settings) {
  const ps = g.indices.map((i) => parts[i]);
  return {
    name: g.name,
    merged: g.merged,
    parts: g.indices.length,
    addParts: ps.filter((p) => p.op !== 'subtract').length,
    subtractParts: ps.filter((p) => p.op === 'subtract').length,
    mergedBy: g.merged ? ps.filter((p) => p.merge !== false).map((p) => p.id) : [],
    voxelSize: null,
    blend: g.merged ? settings.blend : null, // default radius for parts without their own blend
    ...(g.merged && ps.some((p) => p.detail === true) ? { detailParts: ps.filter((p) => p.detail === true).map((p) => p.id) } : {}),
    partBlends: g.merged ? ps.filter((p) => p.blend != null || p.op === 'subtract').map((p) => ({
      id: p.id, name: p.name, op: p.op,
      blend: p.blend != null ? p.blend : 0.4 * settings.voxelSize, explicit: p.blend != null,
    })) : [],
  };
}

function bboxOf(m) {
  const P = m.positions, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  return { lo, hi };
}
const boxesNear = (a, b, pad) => [0, 1, 2].every((k) => a.lo[k] - pad <= b.hi[k] && b.lo[k] - pad <= a.hi[k]);

/**
 * Human-readable warnings about blending that will not do what the settings suggest.
 * Each: { code, level: 'warn'|'info', group, parts: [partId], message }.
 */
export function blendWarnings(thing, partMeshes, groups, groupStats) {
  const { parts, settings } = thing;
  const out = [];
  const nm = (p) => `'${p.name}'`;
  const add = (code, level, group, ps, message) => out.push({ code, level, group, parts: ps.map((p) => p.id), message });
  for (const g of groups) {
    const ps = g.indices.map((i) => parts[i]);
    const st = groupStats.find((x) => x.name === g.name) || {};
    const adds = ps.filter((p) => p.op !== 'subtract'), subs = ps.filter((p) => p.op === 'subtract');
    if (!g.merged) {
      const withBlend = ps.filter((p) => p.blend != null && p.op !== 'subtract');
      if (withBlend.length) add('raw-group-blend', 'warn', g.name, withBlend, `group '${g.name}' is raw (no part has merge on) so blend is ignored (${withBlend.map(nm).join(', ')})`);
      if (subs.length) add('raw-group-subtract', 'warn', g.name, subs, `group '${g.name}' is raw (no part has merge on) so subtract part${subs.length > 1 ? 's' : ''} ${subs.map(nm).join(', ')} ${subs.length > 1 ? 'are' : 'is'} ignored`);
      continue;
    }
    const voxel = Number.isFinite(st.voxelSize) ? st.voxelSize : settings.voxelSize;
    // fine detail parts were meshed (with their joins) on the finer detail grid
    const fine = Number.isFinite(st.detailVoxelSize) ? st.detailVoxelSize : null;
    const per = st.detailVoxels || null; // { [partId]: { asked, voxel } } when the merge reported it
    const voxelOf = (p) => (p.detail === true && per && per[p.id] ? per[p.id].voxel : fine != null && p.detail === true ? fine : voxel);
    if (voxel > settings.voxelSize * 1.01) {
      const det = ps.filter((p) => p.detail === true);
      add('voxel-raised', 'info', g.name, [], `group '${g.name}' was meshed at voxel ${fmtM(voxel)} instead of ${fmtM(settings.voxelSize)} (grid size cap): blends and details below that are lost${fine != null ? `, except around the ${det.length} fine detail part${det.length > 1 ? 's' : ''} (meshed at ${fmtM(fine)})` : ': tick "fine detail" on small detailed parts to keep them at the requested size'}`);
    }
    const offParts = ps.filter((p) => p.merge === false);
    if (offParts.length) {
      const on = ps.filter((p) => p.merge !== false);
      for (const p of offParts) {
        add('merge-off-in-merged-group', 'warn', g.name, [p], `part ${nm(p)} has merge:false but group '${g.name}' is merged because ${on.slice(0, 3).map(nm).join(', ')}${on.length > 3 ? ' ...' : ''} ${on.length > 1 ? 'have' : 'has'} merge:true (a group is merged if ANY part has merge on): give ${nm(p)} its own group to keep it separate`);
      }
    }
    if (adds.length === 1 && !subs.length) {
      add('merge-single-part', 'info', g.name, adds, `part ${nm(adds[0])} has merge:true but its group '${g.name}' contains only this part: there is nothing to blend with (the merge only re-meshes it)`);
    }
    if (adds.length >= 2) {
      // default radius
      const usesDefault = adds.filter((p) => p.blend == null);
      if (usesDefault.length) {
        const k = settings.blend;
        // judged at the coarse voxel unless every part using the default is a fine detail part
        const voxel = Math.max(...usesDefault.map(voxelOf));
        if (k < voxel) add('blend-below-voxel', 'warn', g.name, [], `default blend ${fmtM(k)} (settings.blend) is below the voxel size ${fmtM(voxel)} in group '${g.name}' and will have no visible effect`);
        else if (k < 2 * voxel) add('blend-subtle', 'info', g.name, [], `default blend ${fmtM(k)} (settings.blend) is only ${(k / voxel).toFixed(1)} voxels in group '${g.name}' (voxel ${fmtM(voxel)}): joins will be subtle; about ${fmtM(2 * voxel)} or more reads clearly`);
      }
      for (const p of adds) {
        if (p.blend == null) continue;
        const k = p.blend;
        const voxel = voxelOf(p);
        if (k < voxel) add('blend-below-voxel', 'warn', g.name, [p], `blend ${fmtM(k)} on ${nm(p)} is below the voxel size ${fmtM(voxel)} and will have no visible effect`);
        else if (k < 2 * voxel) add('blend-subtle', 'info', g.name, [p], `blend ${fmtM(k)} on ${nm(p)} is only ${(k / voxel).toFixed(1)} voxels (voxel ${fmtM(voxel)}): the fillet will be subtle; about ${fmtM(2 * voxel)} or more reads clearly`);
      }
    }
    const crisp = subs.filter((p) => (p.blend != null ? p.blend : 0.4 * settings.voxelSize) < voxelOf(p));
    if (crisp.length) {
      add('carve-crisp', 'info', g.name, crisp, `${crisp.length} carve${crisp.length > 1 ? 's' : ''} in group '${g.name}' (${crisp.slice(0, 3).map(nm).join(', ')}${crisp.length > 3 ? ' ...' : ''}) use${crisp.length > 1 ? '' : 's'} a blend below the voxel size, so carved edges stay crisp (by design for subtract parts); give the part a blend of ${fmtM(2 * voxel)} or more to round them`);
    }
  }
  // parts with an explicit blend that touch parts of another group: they can never blend
  const boxes = partMeshes.map((m) => (m ? bboxOf(m) : null));
  parts.forEach((p, i) => {
    if (p.blend == null || p.op === 'subtract' || !boxes[i]) return;
    const near = [];
    parts.forEach((q, j) => {
      if (j === i || fuseSetOf(q, settings.groups) === fuseSetOf(p, settings.groups) || q.op === 'subtract' || !boxes[j]) return;
      if (boxesNear(boxes[i], boxes[j], p.blend)) near.push(q);
    });
    for (const q of near.slice(0, 3)) {
      add('cross-group', 'warn', fuseSetOf(p, settings.groups), [p, q], `parts ${nm(p)} and ${nm(q)} are in groups that do not fuse together ('${p.group}', '${q.group}') and can never blend: turn off isolate on the group, or put them in the same group`);
    }
  });
  return out;
}

/** Parts -> one mesh per fuse set (merge / concat), before spines and unwrap. Pure function of the Thing. */
function buildMerged(thing, progress, errors, timings) {
  const { parts, settings, seed } = thing;

  // ---- per part --------------------------------------------------------------------------
  let ts = now();
  const buildPartMesh = need(teddy, 'buildPartMesh', 'src/teddy/index.js');
  const partMeshes = new Array(parts.length).fill(null);
  progress('parts', 0, parts.length);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (isHidden(part)) { progress('parts', i + 1, parts.length); continue; } // hidden: never built
    try {
      const m = buildPartMesh(part, partRng(seed, part.id));
      if (!m || !m.positions || !m.indices || m.indices.length < 3) throw new Error('empty mesh');
      if (!m.normals) computeNormals(m);
      partMeshes[i] = m;
    } catch (e) {
      errors.push({ stage: 'part', partId: part.id, partName: part.name, message: errMsg(e) });
      if (typeof console !== 'undefined') console.warn(`[meshcrusher] part ${part.id} (${part.name}) failed: ${errMsg(e)}`);
    }
    progress('parts', i + 1, parts.length);
  }
  timings.parts = now() - ts;

  // ---- per group -------------------------------------------------------------------------
  ts = now();
  const groups = groupParts(parts, settings.groups);
  const groupStats = [];
  let meshes = [];
  progress('merge', 0, groups.length);
  groups.forEach((g, gi) => {
    const live = g.indices.filter((i) => partMeshes[i]);
    const adds = live.filter((i) => parts[i].op !== 'subtract');
    const gInfo = groupInfo(g, parts, settings);
    if (!adds.length) {
      groupStats.push({ ...gInfo, skipped: true, triangles: 0 });
      progress('merge', gi + 1, groups.length);
      return;
    }
    let mesh = null;
    let voxelUsed = null;
    let detail = null; // fine-detail report of the merge (iso mesh.detail)
    const gt = now();
    if (g.merged) {
      try {
        const mergeMeshesIso = need(iso, 'mergeMeshesIso', 'src/iso/index.js');
        const inputs = live.map((i) => ({
          mesh: partMeshes[i],
          op: parts[i].op,
          color: hexToRgb(parts[i].color),
          partId: i,
          // A carve blended as widely as the union eats thin walls, so subtract parts
          // default to a tight blend unless the part sets its own.
          ...(parts[i].blend != null
            ? { blend: parts[i].blend }
            : parts[i].op === 'subtract' ? { blend: 0.4 * settings.voxelSize } : {}),
          ...(parts[i].detail === true ? { detail: true, name: parts[i].name || parts[i].id } : {}),
          ...(parts[i].detail === true && parts[i].detailVoxel > 0 ? { detailVoxel: parts[i].detailVoxel } : {}),
        }));
        mesh = mergeMeshesIso(inputs, {
          voxelSize: settings.voxelSize,
          blend: settings.blend,
          decimate: settings.decimate,
          decimateDetail: settings.decimateDetail,
          jank: settings.jank,
          maxCells: 4e6, // keeps peak memory around 200 MB so builds are safe in a browser worker
          detailMaxCells: 2e6, // fine detail regions: about 60 MB more on top
          rng: stageRng(seed, 'merge:' + g.name),
        });
        if (!mesh || !mesh.positions || !mesh.indices || mesh.indices.length < 3) throw new Error('merge produced an empty mesh');
        voxelUsed = Number.isFinite(mesh.voxelSize) ? mesh.voxelSize : settings.voxelSize;
        if (mesh.detail) detail = mesh.detail;
      } catch (e) {
        errors.push({ stage: 'merge', group: g.name, message: errMsg(e) + ' (fell back to raw part meshes)' });
        if (typeof console !== 'undefined') console.warn(`[meshcrusher] merge of group ${g.name} failed: ${errMsg(e)}`);
        mesh = null;
      }
    }
    if (!mesh) {
      // concatenation (unmerged group, or merge fallback): subtract parts are ignored
      mesh = mergeMeshes(adds.map((i) => {
        const m = partMeshes[i];
        if (!m.normals) computeNormals(m);
        return fillColor(m, parts[i].color, i);
      }));
    }
    if (!mesh.normals) computeNormals(mesh);
    if (!mesh.colors) {
      // iso stage without colours (should not happen per contract): paint with first part colour
      const filled = fillColor(mesh, parts[adds[0]].color, adds[0]);
      mesh.colors = filled.colors;
      if (!mesh.partIds) mesh.partIds = filled.partIds;
    }
    mesh.name = g.name;
    meshes.push(mesh);
    groupStats.push({
      ...gInfo, voxelSize: voxelUsed,
      ...(detail ? {
        detailVoxelSize: detail.regions ? detail.voxelSize : null, detailRegions: detail.regions, detailCells: detail.cells, detailNotes: detail.warnings.slice(),
        detailVoxels: Object.fromEntries((detail.parts || []).filter((r) => parts[r.partId]).map((r) => [parts[r.partId].id, { asked: r.asked, voxel: r.voxelSize }])),
      } : {}),
      triangles: triangleCount(mesh), ms: Math.round(now() - gt),
    });
    progress('merge', gi + 1, groups.length);
  });
  timings.merge = now() - ts;
  const warnings = blendWarnings(thing, partMeshes, groups, groupStats);
  for (const st of groupStats) {
    for (const msg of st.detailNotes || []) {
      warnings.push({ code: 'detail', level: 'warn', group: st.name, parts: st.detailParts || [], message: `group '${st.name}': ${msg}` });
    }
  }
  const hidden = parts.filter(isHidden);
  if (hidden.length) {
    warnings.push({
      code: 'hidden-parts', level: 'info', group: null, parts: hidden.map((p) => p.id),
      message: `${hidden.length} hidden part${hidden.length > 1 ? 's' : ''} left out of the build${hidden.length <= 3 ? ` (${hidden.map((p) => `'${p.name}'`).join(', ')})` : ''}`,
    });
  }
  return {
    meshes, groupStats, warnings,
    partsBuilt: partMeshes.filter(Boolean).length,
    partTriangles: partMeshes.reduce((a, m) => a + (m ? triangleCount(m) : 0), 0),
  };
}

/**
 * Geometry stages: parts -> groups (merge / concat) -> spines -> unwrap. Pure function of the Thing.
 * The fused meshes before the spines are kept in cache.merged (keyed by mergeKey), so editing a spine
 * re-runs only the warp, the unwrap and what follows.
 */
function buildGeometry(thing, progress, errors, timings, cache = null) {
  const mKey = mergeKey(thing);
  let merged;
  if (cache && cache.merged && cache.merged.key === mKey) {
    const c = cache.merged;
    merged = { ...c.merged, meshes: c.merged.meshes.map(copyMesh), groupStats: c.merged.groupStats.map(cloneJSON), warnings: c.merged.warnings.map(cloneJSON) };
    errors.push(...c.errors.map((e) => ({ ...e })));
    timings.parts = 0; timings.merge = 0;
    progress('parts', thing.parts.length, thing.parts.length);
    progress('merge', merged.groupStats.length, merged.groupStats.length);
  } else {
    const mErrors = [];
    merged = buildMerged(thing, progress, mErrors, timings);
    errors.push(...mErrors);
    if (cache) cache.merged = { key: mKey, merged: { ...merged, meshes: merged.meshes.map(copyMesh), groupStats: merged.groupStats.map(cloneJSON), warnings: merged.warnings.map(cloneJSON) }, errors: mErrors.map((e) => ({ ...e })) };
  }
  const { settings } = thing;
  let { meshes } = merged;
  const { groupStats, warnings } = merged;

  // ---- spine deformers: warp the fused meshes (before the unwrap, so paint follows the bent surface) --
  let ts = now();
  let spinesWarped = 0;
  try {
    spinesWarped = applySpinesToMeshes(meshes, thing);
  } catch (e) {
    errors.push({ stage: 'spines', message: errMsg(e) });
    if (typeof console !== 'undefined') console.warn(`[meshcrusher] spines failed: ${errMsg(e)}`);
  }
  timings.spines = now() - ts;

  // ---- unwrap ----------------------------------------------------------------------------
  ts = now();
  let unwrapped = false;
  if (meshes.length) {
    progress('unwrap', 0, 1);
    try {
      const unwrapMeshes = need(unwrap, 'unwrapMeshes', 'src/surface/unwrap.js');
      const out = unwrapMeshes(meshes, { textureSize: settings.textureSize });
      if (!Array.isArray(out) || out.length !== meshes.length) throw new Error('unwrapMeshes returned the wrong number of meshes');
      out.forEach((m, i) => { m.name = meshes[i].name; if (!m.normals) computeNormals(m); });
      meshes = out;
      unwrapped = true;
    } catch (e) {
      errors.push({ stage: 'unwrap', message: errMsg(e) });
      if (typeof console !== 'undefined') console.warn(`[meshcrusher] unwrap failed: ${errMsg(e)}`);
    }
    progress('unwrap', 1, 1);
  }
  timings.unwrap = now() - ts;

  // ---- tangents (normal-map frame; needs the uvs) ----------------------------------------------
  ts = now();
  if (unwrapped) {
    for (const m of meshes) {
      try { computeTangents(m); } catch (e) { errors.push({ stage: 'tangents', group: m.name, message: errMsg(e) }); }
    }
  }
  timings.tangents = now() - ts;

  return {
    meshes, unwrapped, groupStats, warnings, spinesWarped,
    partsBuilt: merged.partsBuilt,
    partTriangles: merged.partTriangles,
  };
}

/**
 * Build a Thing.
 * @param {object} thingIn
 * @param {{ texture?: boolean, onProgress?: Function, cache?: object }} options
 *   cache: a plain object the caller keeps between builds; geometry + unwrap (and AO) are reused
 *          when only paint settings / touch-ups / AO settings / dummies changed.
 * @returns {{ meshes: Mesh[], image: {width,height,data}|null, catchers: Mesh[], stats: object, thing: Thing }}
 */
export function buildThing(thingIn, { texture = true, onProgress, cache } = {}) {
  const t0 = now();
  const timings = {};
  const errors = [];
  const progress = (stage, done, total) => {
    if (typeof onProgress === 'function') {
      try { onProgress({ stage, done, total }); } catch { /* never let UI callbacks kill a build */ }
    }
  };
  const useCache = !!(cache && typeof cache === 'object');
  const cacheStats = { geometry: 'miss', ao: 'miss', lods: 'off' };

  let ts = now();
  const thing = normalizeThing(thingIn);
  const { settings, seed } = thing;
  timings.normalize = now() - ts;

  // ---- geometry (parts -> groups -> unwrap), cacheable --------------------------------------
  const geoKey = geometryKey(thing);
  let geo;
  const hit = useCache && cache.geometry && cache.geometry.key === geoKey;
  if (hit) {
    cacheStats.geometry = 'hit';
    const c = cache.geometry;
    geo = { ...c.geo, meshes: c.geo.meshes.map(copyMesh), groupStats: c.geo.groupStats.map(cloneJSON), warnings: c.geo.warnings.map(cloneJSON) };
    errors.push(...c.errors.map((e) => ({ ...e })));
    for (const k of ['parts', 'merge', 'spines', 'unwrap', 'tangents']) timings[k] = 0;
    progress('parts', thing.parts.length, thing.parts.length);
    progress('merge', geo.groupStats.length, geo.groupStats.length);
    progress('unwrap', 1, 1);
  } else {
    const geoErrors = [];
    geo = buildGeometry(thing, progress, geoErrors, timings, useCache ? cache : null);
    errors.push(...geoErrors);
    if (useCache) {
      cache.geometry = {
        key: geoKey,
        geo: { ...geo, meshes: geo.meshes.map((m) => { const c = copyMesh(m); delete c.ao; delete c.aoColor; delete c.vcolors; return c; }), groupStats: geo.groupStats.map(cloneJSON), warnings: geo.warnings.map(cloneJSON) },
        errors: geoErrors.map((e) => ({ ...e })),
      };
      delete cache.ao; // AO and LODs depend on geometry
      delete cache.lods;
    }
  }
  const meshes = geo.meshes;
  const unwrapped = geo.unwrapped;

  // ---- ambient occlusion + shadow catchers (before the bake: the painter may read mesh.ao) --
  ts = now();
  let catchers = [];
  const aoSet = settings.ao;
  if (aoSet.enabled && meshes.length) {
    const key = aoKey(geoKey, thing);
    if (useCache && cache.ao && cache.ao.key === key && cache.ao.ao.length === meshes.length) {
      cacheStats.ao = 'hit';
      meshes.forEach((m, i) => {
        if (cache.ao.ao[i]) m.ao = cache.ao.ao[i].slice();
        if (cache.ao.aoColor[i]) m.aoColor = cache.ao.aoColor[i].slice();
      });
      catchers = cache.ao.catchers.map(copyMesh);
      progress('ao', 1, 1);
    } else {
      progress('ao', 0, 1);
      try {
        const opts = { dummies: thing.dummies, radius: aoSet.radius, samples: aoSet.samples, strength: aoSet.strength, color: aoSet.color, bounce: aoSet.bounce };
        aoMod.computeAO(meshes, { ...opts, rng: stageRng(seed, 'ao') });
        catchers = aoMod.buildShadowCatchers(meshes, thing.dummies, { ...opts, rng: stageRng(seed, 'ao:catchers') });
        if (useCache) cache.ao = { key, ao: meshes.map((m) => (m.ao ? m.ao.slice() : null)), aoColor: meshes.map((m) => (m.aoColor ? m.aoColor.slice() : null)), catchers: catchers.map(copyMesh) };
      } catch (e) {
        for (const m of meshes) { delete m.ao; delete m.aoColor; }
        catchers = [];
        errors.push({ stage: 'ao', message: errMsg(e) });
        if (typeof console !== 'undefined') console.warn(`[meshcrusher] ao failed: ${errMsg(e)}`);
      }
      progress('ao', 1, 1);
    }
  } else {
    cacheStats.ao = 'off';
  }
  timings.ao = now() - ts;

  // ---- paint -----------------------------------------------------------------------------
  ts = now();
  let image = null;
  if (texture && unwrapped && meshes.length) {
    progress('paint', 0, 1);
    try {
      const bakeTexture = need(paint, 'bakeTexture', 'src/surface/paint.js');
      image = bakeTexture(meshes, thing, { size: settings.textureSize, rng: stageRng(seed, 'paint') });
      if (!image || !image.data || !image.width || !image.height) throw new Error('bakeTexture returned no image');
    } catch (e) {
      image = null;
      errors.push({ stage: 'paint', message: errMsg(e) });
      if (typeof console !== 'undefined') console.warn(`[meshcrusher] paint failed: ${errMsg(e)}`);
    }
    progress('paint', 1, 1);
  }
  timings.paint = now() - ts;

  // ---- vertex colours (exported COLOR_0) ---------------------------------------------------------
  ts = now();
  const intoTexture = !!(aoSet.enabled && aoSet.intoTexture && image);
  try {
    bakeVertexColors(meshes, image, { mode: settings.vertexColors, intoTexture });
  } catch (e) {
    for (const m of meshes) { delete m.vcolors; delete m.vcolorsMode; }
    errors.push({ stage: 'vertexColors', message: errMsg(e) });
  }
  timings.vertexColors = now() - ts;

  // ---- LODs: topology cached on (geometry, lod settings), attributes re-materialised every build --
  ts = now();
  let lods = [];
  const lodSet = settings.lods || [];
  if (lodSet.length && meshes.length) {
    progress('lods', 0, 1);
    try {
      const key = lodKey(geoKey, thing);
      let plans;
      if (useCache && cache.lods && cache.lods.key === key && cache.lods.plans.length === meshes.length) {
        cacheStats.lods = 'hit';
        plans = cache.lods.plans;
      } else {
        cacheStats.lods = 'miss';
        plans = meshes.map((m) => planLODs(m, lodSet, { textureSize: settings.textureSize, minTriangles: 24 }));
        if (useCache) cache.lods = { key, plans };
      }
      // untextured LODs show vertex colours only: they always get the 'paint' bake (x occlusion)
      const needPaint = lodSet.some((l, li) => plans.some((pm) => pm[li] && !pm[li].textured));
      const paintV = needPaint
        ? (settings.vertexColors === 'paint' ? meshes.map((m) => m.vcolors || null) : bakeVertexColors(meshes, image, { mode: 'paint', intoTexture, assign: false }))
        : null;
      lods = lodSet.map((l, li) => meshes.map((m, mi) => {
        const plan = plans[mi] && plans[mi][li];
        if (!plan) return copyMesh(m);
        let src = m;
        if (!plan.textured && paintV && paintV[mi]) src = { ...m, vcolors: paintV[mi], vcolorsMode: 'paint' };
        const lm = materializeLOD(src, plan);
        lm.name = m.name;
        if (plan.textured) { try { computeTangents(lm); } catch { /* keep the copied tangents */ } }
        return lm;
      }));
    } catch (e) {
      lods = [];
      errors.push({ stage: 'lods', message: errMsg(e) });
      if (typeof console !== 'undefined') console.warn(`[meshcrusher] lods failed: ${errMsg(e)}`);
    }
    progress('lods', 1, 1);
  }
  timings.lods = now() - ts;
  timings.total = now() - t0;
  for (const k of Object.keys(timings)) timings[k] = Math.round(timings[k] * 10) / 10;

  const stats = {
    parts: thing.parts.length,
    hiddenParts: thing.parts.filter(isHidden).length, // left out of the build (part.hidden)
    partsBuilt: geo.partsBuilt,
    groups: geo.groupStats,
    warnings: geo.warnings,
    meshes: meshes.length,
    triangles: meshes.reduce((a, m) => a + triangleCount(m), 0),
    vertices: meshes.reduce((a, m) => a + vertexCount(m), 0),
    partTriangles: geo.partTriangles,
    unwrapped,
    spinesWarped: geo.spinesWarped || 0, // output meshes the spine deformers changed
    textured: !!image,
    catchers: catchers.length,
    vertexColors: meshes.some((m) => m.vcolors) ? settings.vertexColors : 'none',
    lods: lods.map((L, li) => ({
      ratio: lodSet[li].ratio, textured: L.some((m) => m.lod && m.lod.textured),
      triangles: L.reduce((a, m) => a + triangleCount(m), 0),
      perMesh: L.map((m) => triangleCount(m)),
      achievedRatio: Math.round(L.reduce((a, m) => a + triangleCount(m), 0) / Math.max(1, meshes.reduce((a, m) => a + triangleCount(m), 0)) * 1000) / 1000,
    })),
    cache: cacheStats,
    timings,
    errors,
  };
  progress('done', 1, 1);
  return { meshes, lods, image, catchers, stats, thing };
}

/**
 * Fast preview helper: inflate parts in LOCAL space (no transform), one mesh per part, with the
 * same RNG stream buildThing uses. Returns [{ id, mesh } | { id, error }].
 */
export function buildPreviewParts(seed, parts) {
  const inflatePart = need(teddy, 'inflatePart', 'src/teddy/index.js');
  return parts.map((p) => {
    try {
      const m = inflatePart(p, partRng(seed, p.id));   // includes part.deform (bend / twist / flare)
      if (!m || !m.positions || !m.indices) throw new Error('empty mesh');
      if (!m.normals) computeNormals(m);
      return { id: p.id, mesh: m };
    } catch (e) {
      return { id: p.id, error: errMsg(e) };
    }
  });
}
