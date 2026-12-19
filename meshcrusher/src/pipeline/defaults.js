// Default values for Thing settings and Part fields, plus normalizeThing() which turns any
// half-filled / hand-written / generator-produced Thing into a complete, self-consistent one.
// Pure JS (runs in node, workers and the browser). Never mutates its input.
import { normalizeDeform } from '../teddy/deform.js';
import { normalizeSpines } from '../deform/spine.js';

export const THING_FORMAT = 'meshcrusher/1';

export const DEFAULT_SETTINGS = Object.freeze({
  voxelSize: 0.02,
  blend: 0.03,
  jank: 0.5,
  decimate: 0.7,
  decimateDetail: 0.6,
  textureSize: 1024,
  paint: Object.freeze({}), // painter fills its own defaults (src/surface/paint.js)
});

// Mirrors DEFAULT_AO in src/surface/ao.js (kept here too so normalizeThing has no surface dependency).
export const DEFAULT_AO_SETTINGS = Object.freeze({ enabled: true, strength: 1, radius: 0.35, samples: 48, intoTexture: false, color: '#000000', bounce: 0 });

/** What goes into exported COLOR_0 (see src/surface/vertexbake.js). */
export const VERTEX_COLOR_MODES = Object.freeze(['ao', 'paint', 'none']);
export const DEFAULT_VERTEX_COLORS = 'ao';
/** Automatic LODs: at most this many entries, ratio = fraction of LOD0 triangles kept. */
export const MAX_LODS = 4;
export const LOD_RATIO_MIN = 0.02, LOD_RATIO_MAX = 0.95;

export const DEFAULT_DUMMY = Object.freeze({
  position: Object.freeze([0, 0, 0]),
  rotation: Object.freeze([-90, 0, 0]), // horizontal, normal (local +Z) facing up: a floor at y = 0
  size: Object.freeze([3, 3]),
  occlude: true,
  catchShadow: false,
  color: '#808080', // colour this plane contributes to AO bounce
});

export const DEFAULT_TOUCHUP = Object.freeze({ group: null, color: '#000000', radius: 0.02, opacity: 0.9 });

export const DEFAULT_INFLATE = Object.freeze({
  puff: 1,
  maxThickness: null,
  back: 'mirror',
  extrude: 0,
  edgeLen: 0.03,
  jitter: 0.3,
});

export const DEFAULT_COLOR = '#b08050';
export const DEFAULT_GROUP = 'main';

/**
 * Groups organise parts; a FUSE SET is what becomes one output mesh (and one fused skin).
 *   settings.groups = { [groupName]: { isolate: boolean } }
 * A group that is not isolated shares the fuse set of 'main', so its parts melt into everything
 * else that is not isolated. An isolated group is its own fuse set. 'main' is never isolated.
 * A Thing WITHOUT settings.groups is from before the toggle (or straight from a generator): there
 * every group is isolated, which is how groups always behaved.
 */
export function isIsolated(groupsMap, name) {
  if (!name || name === DEFAULT_GROUP) return false;
  if (!groupsMap || typeof groupsMap !== 'object') return true;
  const g = groupsMap[name];
  return !!(g && g.isolate);
}
const groupNameOf = (part) => (part && typeof part.group === 'string' && part.group) || DEFAULT_GROUP;
/** Name of the fuse set (= output mesh) a part belongs to. */
export function fuseSetOf(part, groupsMap) {
  const g = groupNameOf(part);
  return isIsolated(groupsMap, g) ? g : DEFAULT_GROUP;
}
/**
 * The groups map a document keeps. Without one (an old document, generator output): every
 * existing group isolated (unchanged behaviour). With one: only isolated entries of groups that
 * still have parts, so a group name that is made again later (Group, rename) starts un-isolated.
 */
export function materializeGroups(parts, groupsMap) {
  const out = {};
  const used = new Set();
  for (const p of parts || []) { const g = groupNameOf(p); if (g !== DEFAULT_GROUP) used.add(g); }
  if (groupsMap && typeof groupsMap === 'object') {
    for (const [k, v] of Object.entries(groupsMap)) if (used.has(k) && v && v.isolate) out[k] = { isolate: true };
    return out;
  }
  for (const g of used) out[g] = { isolate: true };
  return out;
}

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const numOrNull = (v, d) => (v === null ? null : typeof v === 'number' && Number.isFinite(v) ? v : d);

function vec3(v, d) {
  const out = [d[0], d[1], d[2]];
  if (Array.isArray(v) || ArrayBuffer.isView(v)) for (let i = 0; i < 3; i++) out[i] = num(Number(v[i]), d[i]);
  return out;
}

function clonePlain(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(clonePlain);
  if (ArrayBuffer.isView(v)) return Array.from(v);
  const o = {};
  for (const k of Object.keys(v)) o[k] = clonePlain(v[k]);
  return o;
}

function normalizeColor(c, fallback) {
  if (typeof c !== 'string') return fallback;
  const s = c.trim();
  if (/^#?[0-9a-fA-F]{6}$/.test(s)) return (s[0] === '#' ? s : '#' + s).toLowerCase();
  if (/^#?[0-9a-fA-F]{3}$/.test(s)) {
    const h = s.replace('#', '');
    return ('#' + h[0] + h[0] + h[1] + h[1] + h[2] + h[2]).toLowerCase();
  }
  return fallback;
}

export function normalizeOutline(outline) {
  const o = outline && typeof outline === 'object' ? outline : {};
  const pts = [];
  if (Array.isArray(o.points)) {
    for (const p of o.points) {
      if (!p) continue;
      const x = Number(p[0]), y = Number(p[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
    }
  }
  const n = pts.length;
  const sharp = [];
  if (Array.isArray(o.sharp)) {
    for (const i of o.sharp) {
      const k = Math.floor(Number(i));
      if (Number.isFinite(k) && k >= 0 && k < n && !sharp.includes(k)) sharp.push(k);
    }
    sharp.sort((a, b) => a - b);
  }
  const out = { points: pts, smooth: o.smooth !== false, sharp };
  const t = Number(o.tension);
  if (o.tension != null && Number.isFinite(t)) out.tension = Math.min(1.5, Math.max(0, t));
  return out;
}

export function normalizeInflate(inflate) {
  const i = inflate && typeof inflate === 'object' ? inflate : {};
  const d = DEFAULT_INFLATE;
  return {
    ...clonePlain(i), // keep unknown extra fields (forward compatible)
    puff: num(i.puff, d.puff),
    maxThickness: numOrNull(i.maxThickness ?? null, d.maxThickness),
    back: i.back === 'flat' ? 'flat' : 'mirror',
    extrude: Math.max(0, num(i.extrude, d.extrude)),
    edgeLen: Math.max(1e-4, num(i.edgeLen, d.edgeLen)),
    jitter: Math.min(1, Math.max(0, num(i.jitter, d.jitter))),
  };
}

export function normalizeTransform(t) {
  const tr = t && typeof t === 'object' ? t : {};
  return {
    position: vec3(tr.position, [0, 0, 0]),
    rotation: vec3(tr.rotation, [0, 0, 0]),
    scale: vec3(tr.scale, [1, 1, 1]),
  };
}

export function normalizePart(part, id) {
  const p = part && typeof part === 'object' ? part : {};
  const out = {
    ...clonePlain(p),
    id,
    name: typeof p.name === 'string' && p.name ? p.name : id,
    outline: normalizeOutline(p.outline),
    transform: normalizeTransform(p.transform),
    inflate: normalizeInflate(p.inflate),
    color: normalizeColor(p.color, DEFAULT_COLOR),
    color2: p.color2 == null ? null : normalizeColor(p.color2, null),
    op: p.op === 'subtract' ? 'subtract' : 'add',
    group: typeof p.group === 'string' && p.group.trim() ? p.group.trim() : DEFAULT_GROUP,
    merge: p.merge !== false,
    blend: numOrNull(p.blend ?? null, null),
    // bend / twist / flare: only present when the part has one (see src/teddy/deform.js)
    ...(p.deform && typeof p.deform === 'object' ? { deform: normalizeDeform(p.deform) } : {}),
  };
  // hidden (the outliner's eye: left out of the build): kept only when true, absent = visible
  if (p.hidden === true) out.hidden = true; else delete out.hidden;
  // fine detail (fused at the requested voxel size even when the group's grid was coarsened): only when true
  if (p.detail === true) out.detail = true; else delete out.detail;
  // its own fine-detail voxel (m; absent = the Thing's voxelSize): only with detail on
  if (out.detail && Number.isFinite(p.detailVoxel) && p.detailVoxel > 0) out.detailVoxel = +p.detailVoxel; else delete out.detailVoxel;
  return out;
}

export function normalizeAO(ao) {
  const a = ao && typeof ao === 'object' ? ao : {};
  const d = DEFAULT_AO_SETTINGS;
  return {
    ...clonePlain(a),
    enabled: a.enabled === undefined ? d.enabled : a.enabled !== false,
    strength: Math.min(2, Math.max(0, num(a.strength, d.strength))),
    radius: Math.min(10, Math.max(0.005, num(a.radius, d.radius))),
    samples: Math.round(Math.min(512, Math.max(4, num(a.samples, d.samples)))),
    intoTexture: a.intoTexture === true,
    color: normalizeColor(a.color, d.color),
    bounce: Math.min(1, Math.max(0, num(a.bounce, d.bounce))),
  };
}

/** settings.lods: <= MAX_LODS entries { ratio (clamped), textured (bool, default true) }; junk dropped. */
export function normalizeLods(lods) {
  const out = [];
  for (const l of Array.isArray(lods) ? lods : []) {
    if (out.length >= MAX_LODS) break;
    const e = typeof l === 'number' ? { ratio: l } : l && typeof l === 'object' ? l : null;
    if (!e) continue;
    const r = Number(e.ratio);
    if (!Number.isFinite(r)) continue;
    out.push({ ...clonePlain(e), ratio: Math.min(LOD_RATIO_MAX, Math.max(LOD_RATIO_MIN, r)), textured: e.textured !== false });
  }
  return out;
}

/** Assign unique string ids with a prefix ('d1', 't3', ...) to a list of objects. */
function assignIds(list, prefix) {
  const used = new Set();
  for (const x of list) if (typeof x.id === 'string' && x.id) used.add(x.id);
  const taken = new Set();
  let counter = 1;
  for (const x of list) {
    let id = typeof x.id === 'string' && x.id ? x.id : typeof x.id === 'number' && Number.isFinite(x.id) ? String(x.id) : '';
    if (!id || taken.has(id)) {
      while (used.has(prefix + counter) || taken.has(prefix + counter)) counter++;
      id = prefix + counter++;
    }
    taken.add(id);
    x.id = id;
  }
  return list;
}

export function normalizeDummy(dm) {
  const d = dm && typeof dm === 'object' ? dm : {};
  const D = DEFAULT_DUMMY;
  const size = [D.size[0], D.size[1]];
  if (Array.isArray(d.size)) for (let i = 0; i < 2; i++) size[i] = Math.max(1e-3, num(Number(d.size[i]), D.size[i]));
  return {
    ...clonePlain(d),
    id: d.id,
    name: typeof d.name === 'string' && d.name ? d.name : '',
    position: vec3(d.position, D.position),
    rotation: vec3(d.rotation, D.rotation),
    size,
    occlude: d.occlude !== false,
    catchShadow: d.catchShadow === true,
    color: normalizeColor(d.color, D.color),
  };
}

export function normalizeDummies(list) {
  const out = (Array.isArray(list) ? list : []).filter((d) => d && typeof d === 'object').map(normalizeDummy);
  assignIds(out, 'd');
  for (const d of out) if (!d.name) d.name = d.id;
  return out;
}

/** Light validation of hand-painted touch-ups: keeps unknown fields, drops entries without points. */
export function normalizeTouchups(list) {
  const out = [];
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || typeof t !== 'object') continue;
    const pts = [];
    if (Array.isArray(t.points)) {
      for (const p of t.points) {
        if (!p) continue;
        const x = Number(p[0]), y = Number(p[1]), z = Number(p[2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) pts.push([x, y, z]);
      }
    }
    if (!pts.length) continue;
    const D = DEFAULT_TOUCHUP;
    out.push({
      ...clonePlain(t),
      group: typeof t.group === 'string' && t.group ? t.group : null,
      color: normalizeColor(t.color, D.color),
      radius: Math.max(1e-4, num(t.radius, D.radius)),
      opacity: Math.min(1, Math.max(0, num(t.opacity, D.opacity))),
      points: pts,
    });
  }
  return assignIds(out, 't');
}

/** Returns a new, fully populated Thing. Assigns ids to parts that lack one (or duplicate one). */
export function normalizeThing(thing) {
  const t = thing && typeof thing === 'object' ? thing : {};
  const s = t.settings && typeof t.settings === 'object' ? t.settings : {};
  const settings = {
    ...clonePlain(s),
    voxelSize: Math.max(1e-3, num(s.voxelSize, DEFAULT_SETTINGS.voxelSize)),
    blend: Math.max(0, num(s.blend, DEFAULT_SETTINGS.blend)),
    jank: Math.min(1, Math.max(0, num(s.jank, DEFAULT_SETTINGS.jank))),
    decimate: Math.min(0.99, Math.max(0, num(s.decimate, DEFAULT_SETTINGS.decimate))),
    decimateDetail: Math.min(1, Math.max(0, num(s.decimateDetail, DEFAULT_SETTINGS.decimateDetail))),
    textureSize: Math.round(Math.min(8192, Math.max(16, num(s.textureSize, DEFAULT_SETTINGS.textureSize)))),
    paint: s.paint && typeof s.paint === 'object' ? clonePlain(s.paint) : {},
    ao: normalizeAO(s.ao),
    vertexColors: VERTEX_COLOR_MODES.includes(s.vertexColors) ? s.vertexColors : DEFAULT_VERTEX_COLORS,
    lods: normalizeLods(s.lods),
  };

  const rawParts = Array.isArray(t.parts) ? t.parts : [];
  const used = new Set();
  for (const p of rawParts) if (p && typeof p.id === 'string' && p.id) used.add(p.id);
  const taken = new Set();
  let counter = 1;
  const fresh = () => {
    while (used.has('p' + counter) || taken.has('p' + counter)) counter++;
    return 'p' + counter++;
  };
  const parts = [];
  for (const p of rawParts) {
    if (!p || typeof p !== 'object') continue;
    let id = typeof p.id === 'string' && p.id ? p.id : typeof p.id === 'number' ? String(p.id) : '';
    if (!id || taken.has(id)) id = fresh();
    taken.add(id);
    parts.push(normalizePart(p, id));
  }

  const seedNum = Number(t.seed);
  return {
    ...clonePlain(t),
    format: THING_FORMAT,
    name: typeof t.name === 'string' && t.name ? t.name : 'thing',
    seed: Number.isFinite(seedNum) ? Math.floor(seedNum) : 1,
    settings,
    parts,
    dummies: normalizeDummies(t.dummies),
    touchups: normalizeTouchups(t.touchups),
    // spine deformers (src/deform/spine.js): dead part / group targets dropped
    spines: normalizeSpines(t.spines, parts),
  };
}

/** Next free part id ('p<n>') for a Thing. */
export function nextPartId(thing) {
  const ids = new Set((thing?.parts || []).map((p) => p && p.id));
  let n = 1;
  while (ids.has('p' + n)) n++;
  return 'p' + n;
}
