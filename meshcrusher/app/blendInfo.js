// Plain-language explanations of how parts fuse ("blend") — pure functions, no DOM.
//
// The rules (src/pipeline groupParts / mergeMeshesIso):
//   * parts become ONE output mesh per `group`;
//   * a group is FUSED (SDF smooth-union + re-mesh) if ANY of its parts has merge on, otherwise its
//     parts are just put together raw ("separate");
//   * the fillet radius is part.blend, or settings.blend when part.blend is null (subtract parts
//     default to 0.4 x voxel size);
//   * a fillet smaller than about one voxel (settings.voxelSize, possibly raised automatically for
//     big groups) has no visible effect;
//   * a part with fine detail on (part.detail) is fused at the requested voxel size even when the group's
//     grid was raised (stats.groups[].detailVoxelSize), or at its own part.detailVoxel
//     (stats.groups[].detailVoxels[id]): its fillets are judged against that;
//   * fusing is only visible in a FULL build — Preview always shows the raw, un-fused parts.

import { fmtLen } from './controls.js';
import { fuseSetOf, isIsolated } from '../src/pipeline/defaults.js';

export const groupOf = (p) => (p && typeof p.group === 'string' && p.group) || 'main';
/** The fuse set (= output mesh) a part belongs to: its group when that is isolated, else 'main'. */
export const fuseOf = (p, thing) => fuseSetOf(p, thing && thing.settings ? thing.settings.groups : undefined);
/** True when the group fuses on its own. */
export const groupIsolated = (thing, name) => isIsolated(thing && thing.settings ? thing.settings.groups : undefined, name);

/** Map fuseSetName -> { name, parts: Part[], merged, mergeOn: number } (first-appearance order). */
export function analyzeGroups(thing) {
  const map = new Map();
  for (const p of (thing && thing.parts) || []) {
    const g = fuseOf(p, thing);
    if (!map.has(g)) map.set(g, { name: g, parts: [], merged: false, mergeOn: 0 });
    const e = map.get(g);
    e.parts.push(p);
    if (p.merge !== false) { e.merged = true; e.mergeOn++; }
  }
  return map;
}

/** Effective fillet radius (m) for a part in a fused group. */
export function effectiveBlend(part, settings) {
  const s = settings || {};
  if (part.blend != null && Number.isFinite(part.blend)) return part.blend;
  if (part.op === 'subtract') return 0.4 * (s.voxelSize || 0.02);
  return Number.isFinite(s.blend) ? s.blend : 0.03;
}

/** Shared blend of a group's parts: number | null (all default) | 'mixed'. */
export function groupBlend(parts) {
  if (!parts.length) return null;
  const v0 = parts[0].blend ?? null;
  for (const p of parts) if ((p.blend ?? null) !== v0) return 'mixed';
  return v0;
}

/**
 * Explanation for one part.
 *   buildGroups: optional stats.groups from the last full build ([{ name, voxelSize, ... }]) to
 *   report the voxel size actually used (it is raised automatically for big groups).
 * -> { state: 'fused'|'separate'|'alone'|'tooSmall', text, fixes: [{ id, label, title }] }
 */
export function explainPart(part, thing, { buildGroups = null } = {}) {
  const s = (thing && thing.settings) || {};
  const groups = analyzeGroups(thing);
  const g = groups.get(fuseOf(part, thing)) || { name: fuseOf(part, thing), parts: [part], merged: part.merge !== false, mergeOn: part.merge !== false ? 1 : 0 };
  const others = g.parts.length - 1;
  const fixes = [];
  if (!g.merged) {
    fixes.push({ id: 'fuseGroup', label: `Fuse '${g.name}'`, title: `Turn merge on for all ${g.parts.length} part(s) of '${g.name}'` });
    return {
      state: 'separate',
      text: `Separate: '${g.name}' is not fused (no part in it has merge on), so blend is ignored${others ? ` — its ${g.parts.length} parts are just put together` : ''}.`,
      fixes,
    };
  }
  if (others === 0) {
    return {
      state: 'alone',
      text: `Alone in its group '${g.name}' — nothing to blend with. Put it in the same group as the part it should melt into (group field, or select both + "Fuse selected").`,
      fixes,
    };
  }
  const blend = effectiveBlend(part, s);
  const built = buildGroups && buildGroups.find && buildGroups.find((x) => x && x.name === g.name);
  const voxel = builtVoxel(part, built, s);
  const raised = voxel > (s.voxelSize || 0.02) * 1.01;
  const fd = fineDetailNote(part, built, s);
  const detailNote = fd ? ' ' + fd : '';
  const mergeNote = part.merge === false ? ` Its own merge is off, which does nothing here: '${g.name}' fuses because ${g.mergeOn} other part${g.mergeOn > 1 ? 's have' : ' has'} merge on. To keep it apart, give it its own group ("Separate selected").` : '';
  // the fillet is about blend/4 deep: <= 1 voxel invisible, 1-2 voxels subtle, >= 2 voxels reads
  const addFixes = () => {
    const want = Math.round(voxel * 2 * 1000) / 1000;
    fixes.push({ id: 'raiseBlend', label: `Blend → ${fmtLen(want)}`, title: `Set this part's blend to 2 × the voxel size (${fmtLen(want)}), the smallest blend that reads clearly` });
    const wantVoxel = Math.max(0.004, Math.round((blend / 2) * 1000) / 1000);
    if (!raised && wantVoxel < (s.voxelSize || 0.02) && blend > 0) fixes.push({ id: 'lowerVoxel', label: `Voxel → ${fmtLen(wantVoxel)}`, title: `Lower the Thing's voxel size to ${fmtLen(wantVoxel)} (finer detail, slower builds)` });
    if (raised && part.detail !== true) fixes.push({ id: 'fineDetail', label: 'Fine detail', title: `Turn on fine detail for this part: the area around it (and its joins) is fused at the ${fmtLen(s.voxelSize || 0.02)} you asked for instead of the raised ${fmtLen(voxel)} (Full build)` });
  };
  if (part.op !== 'subtract' && blend < voxel * 0.999) {
    addFixes();
    return {
      state: 'tooSmall',
      text: `Blend ${fmtLen(blend)} is below the ${fmtLen(voxel)} voxel size${raised ? ' (raised automatically for this big group)' : ''} — no visible effect. A blend needs about 2 × the voxel size (${fmtLen(voxel * 2)}) to read: raise blend or lower voxel size.${detailNote}${mergeNote}`,
      fixes,
    };
  }
  const src = part.blend != null ? 'own blend' : part.op === 'subtract' ? 'carve default' : 'Thing default';
  const subtle = part.op !== 'subtract' && blend < voxel * 1.999;
  if (subtle) addFixes();
  return {
    state: subtle ? 'subtle' : 'fused',
    text: `${part.op === 'subtract' ? 'Carves out of' : 'Fused with'} ${others} other part${others > 1 ? 's' : ''} in '${g.name}', fillet ${fmtLen(blend)} (${src}; touching parts join with the larger of their two blends).${subtle ? ` Only ${(blend / voxel).toFixed(1)} × the ${fmtLen(voxel)} voxel size: the join will be subtle — about ${fmtLen(voxel * 2)} reads clearly.` : ''}${detailNote}${mergeNote}`,
    fixes,
  };
}

/**
 * Voxel size a part was actually fused at in the last build: the group's (possibly raised) voxel, or
 * the fine detail cell for a part with fine detail on when the merge made a detail grid for it.
 */
export function builtVoxel(part, built, settings) {
  const req = (settings && settings.voxelSize) || 0.02;
  if (!built) return req;
  const per = part && part.detail === true && built.detailVoxels ? built.detailVoxels[part.id] : null;
  if (per && Number.isFinite(per.voxel)) return per.voxel;
  if (part && part.detail === true && Number.isFinite(built.detailVoxelSize)) return built.detailVoxelSize;
  return Number.isFinite(built.voxelSize) ? built.voxelSize : req;
}

/**
 * One sentence on what fine detail did for a part in the last Full build ('' when the part has no
 * fine detail or its group was not fused in that build): the cell used, the one asked for when it was
 * capped, or that it was not needed because the group's voxel was already as fine.
 */
export function fineDetailNote(part, built, settings) {
  if (!part || part.detail !== true || !built || !Number.isFinite(built.voxelSize)) return '';
  const coarse = built.voxelSize;
  const per = built.detailVoxels ? built.detailVoxels[part.id] : null;
  const asked = per ? per.asked : part.detailVoxel > 0 ? part.detailVoxel : ((settings && settings.voxelSize) || 0.02);
  if (!(coarse > asked * 1.01)) return `Fine detail: not needed — '${built.name}' was already meshed at ${fmtLen(coarse)}, at or below the ${fmtLen(asked)} asked for.`;
  const got = per && Number.isFinite(per.voxel) ? per.voxel : Number.isFinite(built.detailVoxelSize) ? built.detailVoxelSize : null;
  if (got == null || !(got < coarse * 0.99)) return `Fine detail: not applied in the last build (${fmtLen(asked)} asked for; see the build notes), meshed at ${fmtLen(coarse)}.`;
  return `Fine detail: fused at ${fmtLen(got)}${got > asked * 1.05 ? ` (${fmtLen(asked)} asked for, capped)` : ''} (the rest of '${built.name}' at ${fmtLen(coarse)}).`;
}

/** Distinct colours for the "show groups" overlay (index = group order). */
export const GROUP_PALETTE = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#bfef45', '#fabed4', '#469990', '#dcbeff', '#9a6324', '#fffac8', '#800000', '#aaffc3', '#808000', '#ffd8b1', '#000075'];
export const groupColor = (i) => GROUP_PALETTE[((i % GROUP_PALETTE.length) + GROUP_PALETTE.length) % GROUP_PALETTE.length];

/** Compact key of everything that changes how parts blend (for "edited blending in Preview" hints). */
export function blendKey(thing) {
  const s = (thing && thing.settings) || {};
  const parts = (thing && thing.parts) || [];
  return JSON.stringify([s.voxelSize, s.blend, s.groups || null, parts.map((p) => [p.id, groupOf(p), p.merge !== false, p.blend ?? null, p.op, p.detail === true, p.detail === true ? p.detailVoxel ?? null : null])]);
}

/** A free group name based on `base` ('group1', 'knob2', ...). */
export function uniqueGroupName(thing, base = 'group') {
  const used = new Set(((thing && thing.parts) || []).map(groupOf));
  used.add('main'); // 'main' is the shared fuse set: a group made here must be a group of its own
  const clean = String(base || 'group').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'group';
  if (!used.has(clean) && !/^group$/.test(clean)) return clean;
  let n = 1;
  while (used.has(clean + n)) n++;
  return clean + n;
}

/** Try to find a part referred to in a build note: quoted names ("leg 2", 'knob') or part ids. */
export function partFromNote(text, thing) {
  const parts = (thing && thing.parts) || [];
  const quoted = [...String(text).matchAll(/["'“”‘’]([^"'“”‘’]{1,80})["'“”‘’]/g)].map((m) => m[1]);
  for (const q of quoted) {
    const p = parts.find((x) => x.name === q) || parts.find((x) => x.id === q);
    if (p) return { kind: 'part', id: p.id };
  }
  for (const q of quoted) {
    const inGroup = parts.filter((x) => fuseOf(x, thing) === q || groupOf(x) === q);
    if (inGroup.length) return { kind: 'group', ids: inGroup.map((p) => p.id), name: q };
  }
  const m = String(text).match(/\b(p\d+)\b/);
  if (m) { const p = parts.find((x) => x.id === m[1]); if (p) return { kind: 'part', id: p.id }; }
  return null;
}
