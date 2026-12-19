// Document store: one Thing, a multi-selection, undo/redo via JSON snapshots.
//
//   store.update('label', (draft) => { draft.parts[0].color = '#fff'; }, { coalesce: 'color:p1' })
//
// Listeners get (kind, info): kind = 'doc' | 'select' | 'spine' | 'saved'.
//   'doc'    info: { label, structural, partIds?, replaced?, ...opts.info }
//   'select' info: { ids, primary }
//   'spine'  info: { spineId, points: ['spineId:index', ...] }
//
// Spine selection (src/deform/spine.js) is separate from the part selection, so the parts a spine
// should be assigned to can stay selected while it is edited: spineId = the spine shown / inspected,
// spinePts = selected control points of ANY spine, keyed 'spineId:index'. Not part of undo snapshots;
// keys that no longer exist are pruned after every document change.
//
// Selection: an ordered list of ids (parts 'p…' and dummy planes 'd…'); the last one is the
// primary (last clicked). It is saved in undo snapshots but is never allowed to reference an
// id that no longer exists in the document.

import { normalizeThing, nextPartId, materializeGroups } from '../src/pipeline/defaults.js';
import { migrateRangeKeys } from '../src/surface/paintRules.js';
import { clone, log } from './util.js';

const MAX_UNDO = 200;

/**
 * Group renames carry spine targets along: a group name that vanished from the parts, whose former
 * parts all moved to ONE group name that did not exist before, was renamed (the inspector's group
 * field edits every selected part). Mutates and returns next.
 */
export function followGroupRenames(prev, next) {
  if (!prev || !next || !Array.isArray(next.spines) || !next.spines.length) return next;
  const gOf = (p) => (p && typeof p.group === 'string' && p.group.trim()) || 'main';
  const before = new Map(), now = new Map();
  for (const p of prev.parts || []) before.set(p.id, gOf(p));
  const nowGroups = new Set();
  for (const p of next.parts || []) { if (!p) continue; now.set(p.id, gOf(p)); nowGroups.add(gOf(p)); }
  const oldGroups = new Set(before.values());
  const renames = new Map();
  for (const g of oldGroups) {
    if (nowGroups.has(g)) continue;
    const moved = new Set();
    for (const [id, og] of before) if (og === g && now.has(id)) moved.add(now.get(id));
    if (moved.size === 1) { const h = [...moved][0]; if (!oldGroups.has(h)) renames.set(g, h); }
  }
  if (!renames.size) return next;
  for (const sp of next.spines) {
    if (!sp || !sp.targets || !Array.isArray(sp.targets.groups)) continue;
    sp.targets.groups = [...new Set(sp.targets.groups.map((g) => renames.get(g) || g))];
  }
  return next;
}
const COALESCE_MS = 1200;

// ---- Addendum 2 fields (touchups, dummies, settings.ao) --------------------------------------
// src/pipeline's normalizeThing may or may not fill these yet; the editor normalises them itself
// (idempotent, so it agrees with the pipeline once that lands).

// color / bounce: Addendum 3 (coloured occlusion); src/surface/ao.js DEFAULT_AO overrides these once it has them
export const FALLBACK_AO = Object.freeze({ enabled: true, strength: 1, radius: 0.35, samples: 48, intoTexture: false, color: '#000000', bounce: 0 });
let aoDefaults = { ...FALLBACK_AO };
/** Called with DEFAULT_AO from src/surface/ao.js when that module is available. */
export function setAoDefaults(d) { if (d && typeof d === 'object') aoDefaults = { ...FALLBACK_AO, ...d }; }
export function getAoDefaults() { return aoDefaults; }

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
const hexRe = /^#[0-9a-f]{6}$/i;
function hex(c, d) {
  if (typeof c !== 'string') return d;
  const s = c.trim();
  if (hexRe.test(s)) return s.toLowerCase();
  if (/^#?[0-9a-f]{6}$/i.test(s)) return ('#' + s.replace('#', '')).toLowerCase();
  if (/^#?[0-9a-f]{3}$/i.test(s)) { const h = s.replace('#', ''); return ('#' + h[0] + h[0] + h[1] + h[1] + h[2] + h[2]).toLowerCase(); }
  return d;
}
function vec(v, d) {
  const out = d.slice();
  if (Array.isArray(v)) for (let i = 0; i < d.length; i++) out[i] = num(Number(v[i]), d[i]);
  return out;
}

export function normalizeAo(ao) {
  const a = ao && typeof ao === 'object' ? ao : {};
  const d = aoDefaults;
  const out = { ...a };
  for (const [k, def] of Object.entries(d)) {
    if (typeof def === 'boolean') out[k] = typeof a[k] === 'boolean' ? a[k] : def;
    else if (typeof def === 'number') out[k] = num(a[k], def);
    else if (!(k in a)) out[k] = def;
  }
  out.enabled = out.enabled !== false;
  out.intoTexture = !!out.intoTexture;
  out.strength = clampN(num(out.strength, d.strength), 0, 2);
  // same ranges as src/pipeline/defaults.js normalizeAO, so both normalisers agree
  out.radius = clampN(num(out.radius, d.radius), 0.005, 10);
  out.samples = Math.round(clampN(num(out.samples, d.samples), 4, 512));
  out.color = hex(out.color, '#000000');
  out.bounce = clampN(num(out.bounce, 0), 0, 1);
  return out;
}

export function normalizeTouchups(list) {
  const out = [];
  const used = new Set();
  if (!Array.isArray(list)) return out;
  for (const t of list) {
    if (!t || typeof t !== 'object' || !Array.isArray(t.points)) continue;
    const points = [];
    for (const p of t.points) {
      if (!p) continue;
      const x = Number(p[0]), y = Number(p[1]), z = Number(p[2]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) points.push([x, y, z]);
    }
    if (!points.length) continue;
    let id = typeof t.id === 'string' && t.id ? t.id : '';
    if (!id || used.has(id)) { let n = out.length + 1; while (used.has('t' + n)) n++; id = 't' + n; }
    used.add(id);
    out.push({
      ...t,
      id,
      group: typeof t.group === 'string' && t.group ? t.group : null,
      color: hex(t.color, '#aa3322'),
      radius: clampN(num(Number(t.radius), 0.02), 0.0005, 10),
      opacity: clampN(num(Number(t.opacity), 0.9), 0, 1),
      points,
    });
  }
  return out;
}

export function normalizeDummies(list, parts = []) {
  const out = [];
  if (!Array.isArray(list)) return out;
  const partIds = new Set(parts.map((p) => p.id));
  const used = new Set();
  const fresh = () => { let n = 1; while (used.has('d' + n) || partIds.has('d' + n)) n++; return 'd' + n; };
  for (const d of list) {
    if (!d || typeof d !== 'object') continue;
    let id = typeof d.id === 'string' && d.id ? d.id : '';
    if (!id || used.has(id) || partIds.has(id)) id = fresh();
    used.add(id);
    const size = vec(d.size, [1, 1]).map((s) => clampN(Math.abs(s), 0.001, 1000));
    out.push({
      ...d,
      id,
      name: typeof d.name === 'string' && d.name ? d.name : 'plane',
      position: vec(d.position, [0, 0, 0]),
      rotation: vec(d.rotation, [0, 0, 0]),
      size,
      occlude: d.occlude !== false,
      catchShadow: !!d.catchShadow,
    });
  }
  return out;
}

/**
 * Addendum 3 part / outline fields the pipeline's normalizeThing may not keep yet
 * (outline.tension). Copied back from the input part at the same position (normalizeThing keeps
 * the order of the object-typed input parts).
 */
function keepOutlineExtras(src, t) {
  const inParts = (src && Array.isArray(src.parts) ? src.parts : []).filter((p) => p && typeof p === 'object');
  t.parts.forEach((p, i) => {
    const o = inParts[i] && inParts[i].outline;
    if (!o || typeof o !== 'object' || !p.outline) return;
    if (typeof o.tension === 'number' && Number.isFinite(o.tension) && !(typeof p.outline.tension === 'number')) {
      p.outline.tension = clampN(o.tension, 0, 1.5);
    }
  });
}

/** paint option keys the painter no longer has (dropped on load so the editor shows no dead control) */
const REMOVED_PAINT_KEYS = ['impasto'];

/**
 * Drops REMOVED_PAINT_KEYS from settings.paint, each rule's paint and each part's paintOverride.paint, and
 * converts the old per-stroke size ranges (strokeLengthMin/Max, strokeWidthMin/Max) to the nearest
 * strokeLengthVariation / strokeWidthVariation (paintRules.js migrateRangeKeys).
 */
function dropRemovedPaintKeys(t) {
  const RANGE = ['strokeLengthMin', 'strokeLengthMax', 'strokeWidthMin', 'strokeWidthMax'];
  const has = (p) => !!p && typeof p === 'object' && [...REMOVED_PAINT_KEYS, ...RANGE].some((k) => k in p);
  const strip = (p) => { const q = migrateRangeKeys({ ...p }); for (const k of REMOVED_PAINT_KEYS) delete q[k]; return q; };
  if (has(t.settings.paint)) t.settings.paint = strip(t.settings.paint);
  if (Array.isArray(t.settings.paintRules)) t.settings.paintRules = t.settings.paintRules.map((r) => (has(r.paint) ? { ...r, paint: strip(r.paint) } : r));
  for (const p of t.parts) {
    const o = p.paintOverride;
    if (o && typeof o === 'object' && has(o.paint)) p.paintOverride = { ...o, paint: strip(o.paint) };
  }
}

/** normalizeThing + the editor's own normalisation of touchups / dummies / settings.ao. */
export function normalizeDoc(thing) {
  const t = normalizeThing(thing);
  keepOutlineExtras(thing, t);
  // paint rules (Addendum 3): objects only, each with a unique id (the editor addresses rules by id)
  if (t.settings.paintRules !== undefined) {
    const rules = Array.isArray(t.settings.paintRules) ? t.settings.paintRules.filter((r) => r && typeof r === 'object' && !Array.isArray(r)) : [];
    const seen = new Set();
    for (const r of rules) {
      if (typeof r.id !== 'string' || !r.id || seen.has(r.id)) { let n = 1; while (seen.has('r' + n) || rules.some((q) => q.id === 'r' + n)) n++; r.id = 'r' + n; }
      seen.add(r.id);
    }
    t.settings.paintRules = rules;
  }
  dropRemovedPaintKeys(t);
  t.settings.ao = normalizeAo(t.settings.ao);
  // which groups fuse on their own (see defaults.js): a document without the map keeps every group isolated
  t.settings.groups = materializeGroups(t.parts, t.settings.groups);
  t.touchups = normalizeTouchups(t.touchups);
  t.dummies = normalizeDummies(t.dummies, t.parts);
  return t;
}

export function emptyThing(name = 'untitled') {
  return normalizeDoc({ name, seed: Math.floor(Math.random() * 1e6), settings: {}, parts: [], touchups: [], dummies: [] });
}

export function nextDummyId(thing) {
  const ids = new Set([...(thing?.parts || []), ...(thing?.dummies || [])].map((p) => p && p.id));
  let n = 1;
  while (ids.has('d' + n)) n++;
  return 'd' + n;
}

export function nextTouchupId(thing) {
  const ids = new Set((thing?.touchups || []).map((t) => t && t.id));
  let n = 1;
  while (ids.has('t' + n)) n++;
  return 't' + n;
}

export class Store {
  constructor(thing) {
    this.doc = normalizeDoc(thing || emptyThing());
    this.undoStack = [];
    this.redoStack = [];
    this.selection = [];    // ordered ids, last = primary
    this.spineId = null;    // spine shown in the 3D view / inspector
    this.spinePts = new Set(); // selected spine control points 'spineId:index'
    this.version = 0;       // bumps on every doc change
    this.savedVersion = 0;  // version at last save/load
    this.listeners = new Set();
    this._lastCoalesce = null;
  }

  get thing() { return this.doc; }
  get dirty() { return this.version !== this.savedVersion; }
  markSaved() { this.savedVersion = this.version; this._emit('saved', {}); }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(kind, info) {
    for (const fn of [...this.listeners]) {
      try { fn(kind, info); } catch (e) { log(`listener failed (${kind}): ${e.message || e}`, 'error'); console.error(e); }
    }
  }

  _snapshot() { return JSON.stringify({ doc: this.doc, sel: this.selection }); }

  /** Drop selected ids that no longer exist. Returns true if the selection changed. */
  _pruneSelection() {
    const next = this.selection.filter((id) => this.exists(id));
    if (next.length === this.selection.length) return false;
    this.selection = next;
    return true;
  }

  _selInfo() { return { ids: this.selection.slice(), primary: this.primaryId }; }

  /**
   * Apply a mutation to a draft copy of the document. The mutator may return a replacement
   * Thing. Options: coalesce (string key: consecutive edits with the same key within ~1 s
   * become one undo step; with gesture: true they merge regardless of time until endGesture()),
   * structural (parts added/removed/reordered), select (id | id[] | null),
   * info (extra fields merged into the 'doc' event info).
   */
  update(label, mutator, opts = {}) {
    const draft = clone(this.doc);
    const ret = mutator(draft);
    const next = normalizeDoc(followGroupRenames(this.doc, ret && typeof ret === 'object' ? ret : draft));
    const nowT = performance.now();
    // gesture: true = the edits belong to one drag (ended by endGesture), so a pause mid-drag
    // never splits it into two undo steps
    const c = opts.coalesce && this._lastCoalesce && this._lastCoalesce.key === opts.coalesce &&
      (opts.gesture || nowT - this._lastCoalesce.t < COALESCE_MS);
    if (!c) {
      this.undoStack.push(this._snapshot());
      if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    }
    this._lastCoalesce = opts.coalesce ? { key: opts.coalesce, t: nowT } : null;
    this.redoStack.length = 0;
    this.doc = next;
    this.version++;
    const before = this.selection.join('\n');
    if (opts.select !== undefined) this.selection = this._cleanIds(opts.select);
    this._pruneSelection();
    const selChanged = before !== this.selection.join('\n');
    const spineChanged = opts.spine !== undefined ? this._setSpineState(opts.spine) : this._pruneSpine();
    this._emit('doc', { ...(opts.info || {}), label, structural: !!opts.structural, partIds: opts.partIds || null });
    if (selChanged) this._emit('select', this._selInfo());
    if (spineChanged) this._emit('spine', this._spineInfo());
  }

  /** Replace the whole document (load / generate / new). Undoable unless resetHistory. */
  replace(thing, label = 'replace', { resetHistory = false, saved = false } = {}) {
    if (resetHistory) { this.undoStack.length = 0; this.redoStack.length = 0; }
    else { this.undoStack.push(this._snapshot()); this.redoStack.length = 0; }
    this._lastCoalesce = null;
    this.doc = normalizeDoc(thing);
    this.version++;
    if (saved) this.savedVersion = this.version;
    this.selection = [];
    const sp = this.spineId !== null || this.spinePts.size > 0;
    this.spineId = null;
    this.spinePts = new Set();
    this._emit('doc', { label, structural: true, replaced: true });
    this._emit('select', this._selInfo());
    if (sp) this._emit('spine', this._spineInfo());
  }

  _restore(snap, label) {
    const { doc, sel } = JSON.parse(snap);
    this.doc = normalizeDoc(doc);
    this.version++;
    const before = this.selection.join('\n');
    this.selection = this._cleanIds(Array.isArray(sel) ? sel : sel ? [sel] : []);
    this._lastCoalesce = null;
    const spineChanged = this._pruneSpine();
    this._emit('doc', { label, structural: true });
    if (before !== this.selection.join('\n')) this._emit('select', this._selInfo());
    if (spineChanged) this._emit('spine', this._spineInfo());
  }

  undo() {
    if (!this.undoStack.length) return false;
    this.redoStack.push(this._snapshot());
    this._restore(this.undoStack.pop(), 'undo');
    return true;
  }

  redo() {
    if (!this.redoStack.length) return false;
    this.undoStack.push(this._snapshot());
    this._restore(this.redoStack.pop(), 'redo');
    return true;
  }

  /** Break coalescing so the next edit starts a fresh undo step (call on pointerup etc). */
  endGesture() { this._lastCoalesce = null; }

  // ---- selection -----------------------------------------------------------------------------

  _cleanIds(ids) {
    const arr = ids == null ? [] : Array.isArray(ids) ? ids : [ids];
    const seen = new Set();
    const out = [];
    for (const id of arr) {
      if (!id || seen.has(id) || !this.exists(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  /** Replace the selection. ids: id | id[] | null. The last id becomes the primary. */
  setSelection(ids) {
    const next = this._cleanIds(ids);
    if (next.join('\n') === this.selection.join('\n')) return;
    this.selection = next;
    this._emit('select', this._selInfo());
  }

  /** Select exactly one id (or clear with null). */
  select(id) { this.setSelection(id ? [id] : []); }

  /** Ctrl/Shift-click: remove if selected, else append (and make it primary). */
  toggleSelect(id) {
    if (!id || !this.exists(id)) return;
    if (this.selection.includes(id)) this.setSelection(this.selection.filter((x) => x !== id));
    else this.setSelection([...this.selection, id]);
  }

  /** Add ids (keeping order; already-selected ones move to the end, the last becomes primary). */
  addToSelection(ids) {
    const add = this._cleanIds(ids);
    if (!add.length) return;
    const set = new Set(add);
    this.setSelection([...this.selection.filter((x) => !set.has(x)), ...add]);
  }

  isSelected(id) { return this.selection.includes(id); }

  // ---- spine selection -------------------------------------------------------------------------

  getSpine(id) { return (this.doc.spines || []).find((s) => s.id === id) || null; }
  get activeSpine() { return this.spineId ? this.getSpine(this.spineId) : null; }
  /** Selected spine points as [{ spineId, index }] (document order). */
  get spinePointList() {
    const out = [];
    for (const s of this.doc.spines || []) s.points.forEach((_, i) => { if (this.spinePts.has(s.id + ':' + i)) out.push({ spineId: s.id, index: i }); });
    return out;
  }
  _spineInfo() { return { spineId: this.spineId, points: [...this.spinePts] }; }
  _validSpineKey(k) {
    const i = k.lastIndexOf(':');
    const s = i > 0 ? this.getSpine(k.slice(0, i)) : null;
    const n = Number(k.slice(i + 1));
    return !!s && Number.isInteger(n) && n >= 0 && n < s.points.length;
  }
  /** Drop a vanished active spine / point keys. Returns true if anything changed. */
  _pruneSpine() {
    let ch = false;
    if (this.spineId && !this.getSpine(this.spineId)) { this.spineId = null; ch = true; }
    for (const k of [...this.spinePts]) if (!this._validSpineKey(k)) { this.spinePts.delete(k); ch = true; }
    return ch;
  }
  /** state: { spineId?, points? } (points: keys). Returns true if it changed. */
  _setSpineState(state) {
    const before = JSON.stringify(this._spineInfo());
    if (state && state.spineId !== undefined) this.spineId = state.spineId || null;
    if (state && state.points !== undefined) this.spinePts = new Set((state.points || []).filter((k) => typeof k === 'string'));
    this._pruneSpine();
    return JSON.stringify(this._spineInfo()) !== before;
  }
  /** Show / inspect a spine (null = none). Keeps only that spine's selected points (unless points is given). */
  selectSpine(id, { points } = {}) {
    const keep = points !== undefined ? points : [...this.spinePts].filter((k) => id && k.startsWith(id + ':'));
    if (this._setSpineState({ spineId: id, points: keep })) this._emit('spine', this._spineInfo());
  }
  /**
   * Replace (add: add to, toggle: toggle, remove: take out of) the selected spine points; keys
   * 'spineId:index'. spineId (optional) also makes that spine the shown / inspected one, keeping the
   * points of other spines (the "Spine points" mode selects across spines).
   */
  setSpinePoints(keys, { add = false, toggle = false, remove = false, spineId } = {}) {
    let next;
    if (toggle) { next = new Set(this.spinePts); for (const k of keys) { if (next.has(k)) next.delete(k); else next.add(k); } }
    else if (remove) { next = new Set(this.spinePts); for (const k of keys) next.delete(k); }
    else if (add) next = new Set([...this.spinePts, ...keys]);
    else next = new Set(keys);
    const state = { points: [...next] };
    if (spineId !== undefined) state.spineId = spineId;
    if (this._setSpineState(state)) this._emit('spine', this._spineInfo());
  }
  get selectedIds() { return this.selection.slice(); }
  get primaryId() { return this.selection.length ? this.selection[this.selection.length - 1] : null; }
  /** Primary PART id: the most recently selected part (dummies are skipped). */
  get selectedId() {
    for (let i = this.selection.length - 1; i >= 0; i--) if (this.getPart(this.selection[i])) return this.selection[i];
    return null;
  }
  get selected() { const id = this.selectedId; return id ? this.getPart(id) : null; }
  /** Selected parts in document order. */
  get selectedParts() { const s = new Set(this.selection); return this.doc.parts.filter((p) => s.has(p.id)); }
  /** Selected dummy planes in document order. */
  get selectedDummies() { const s = new Set(this.selection); return (this.doc.dummies || []).filter((d) => s.has(d.id)); }

  // ---- lookup --------------------------------------------------------------------------------

  exists(id) { return !!(this.getPart(id) || this.getDummy(id)); }
  getPart(id) { return this.doc.parts.find((p) => p.id === id) || null; }
  getDummy(id) { return (this.doc.dummies || []).find((d) => d.id === id) || null; }
  partIndex(id) { return this.doc.parts.findIndex((p) => p.id === id); }
  nextId(draft = this.doc) {
    // part ids must not collide with dummy ids either
    const used = new Set((draft.dummies || []).map((d) => d.id));
    let id = nextPartId(draft);
    if (used.has(id)) { let n = 1; const pids = new Set(draft.parts.map((p) => p.id)); while (pids.has('p' + n) || used.has('p' + n)) n++; id = 'p' + n; }
    return id;
  }
  nextDummyId(draft = this.doc) { return nextDummyId(draft); }

  /** Update one part by id (no-op if gone). */
  updatePart(id, label, fn, opts = {}) {
    if (!this.getPart(id)) return;
    this.update(label, (d) => {
      const p = d.parts.find((q) => q.id === id);
      if (p) fn(p, d);
    }, { partIds: [id], ...opts });
  }

  /** Update several parts by id in one undo step. */
  updateParts(ids, label, fn, opts = {}) {
    const set = new Set(ids);
    if (!this.doc.parts.some((p) => set.has(p.id))) return;
    this.update(label, (d) => {
      for (const p of d.parts) if (set.has(p.id)) fn(p, d);
    }, { partIds: [...set], ...opts });
  }

  /** Update one dummy plane by id (no-op if gone). */
  updateDummy(id, label, fn, opts = {}) {
    if (!this.getDummy(id)) return;
    this.update(label, (d) => {
      const q = (d.dummies || []).find((x) => x.id === id);
      if (q) fn(q, d);
    }, opts);
  }

  groups() {
    const s = new Set();
    for (const p of this.doc.parts) s.add(p.group || 'main');
    return [...s];
  }
}
