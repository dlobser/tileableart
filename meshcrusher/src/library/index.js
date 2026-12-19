// MeshCrusher library: procedural generators that produce Thing documents (see ARCHITECTURE.md).
//
//   generators        { [id]: { id, name, category, params, generate(params, rng) -> Thing } }
//   generate(id, params = {}, seed = 1) -> Thing
//   listGenerators()  -> [{ id, name, category, params }]
//
// Params: every param has a `default`. Number params with default null (and choice params with
// default 'random') mean "let the seed decide" within a realistic range.

import { RNG, toSeed } from '../core/rng.js';
import * as kitchen from './generators/kitchen.js';
import * as living from './generators/living.js';
import * as parlour from './generators/parlour.js';
import * as farm from './generators/farm.js';
import * as building from './generators/building.js';
import * as junk from './generators/junk.js';
import * as plants from './generators/plants.js';

export * as outlines from './outlines.js';
export * as build from './build.js';

const ORDER = [
  // kitchen
  'dining_table', 'kitchen_chair', 'stool', 'base_cabinet', 'wall_cabinet', 'drawer_unit', 'oven', 'fridge', 'sink_unit',
  'kettle', 'pot', 'pan', 'mug', 'plate_stack', 'bottle', 'jar',
  // living
  'armchair', 'sofa', 'coffee_table', 'side_table', 'bookshelf', 'old_radio', 'table_lamp', 'floor_lamp', 'tv_set', 'rug',
  'tufted_armchair', 'camelback_sofa', 'carved_coffee_table',
  // farm
  'crate', 'barrel', 'bucket', 'milk_churn', 'hay_bale', 'fence_section', 'trough', 'sack', 'wheelbarrow', 'tools',
  // junk
  'junk_blob', 'junk_pile', 'junk_drawer_contents', 'random_gizmo', 'random_container', 'rubble',
  // plants
  'bare_tree', 'leafy_tree', 'pine_tree', 'vine_segment', 'berry_cluster', 'bush', 'corn_stalk', 'flower', 'fern', 'cactus', 'fractal_cactus', 'reeds', 'potted_plant',
];

const all = {};
for (const mod of [kitchen, living, parlour, building, farm, junk, plants]) {
  for (const v of Object.values(mod)) if (v && typeof v === 'object' && typeof v.generate === 'function' && v.id) all[v.id] = v;
}

export const generators = {};
for (const id of ORDER) if (all[id]) generators[id] = all[id];
for (const id of Object.keys(all)) if (!generators[id]) generators[id] = all[id];

/** Default param values for a generator. */
export function defaultParams(id) {
  const g = generators[id];
  if (!g) return {};
  const out = {};
  for (const [k, s] of Object.entries(g.params)) out[k] = s.default;
  return out;
}

/** Build a Thing: fills defaults, seeds the RNG, stamps seed / name / generator info. */
export function generate(id, params = {}, seed = 1) {
  const g = generators[id];
  if (!g) throw new Error(`MeshCrusher library: unknown generator '${id}'`);
  const full = { ...defaultParams(id) };
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && k in g.params) full[k] = v;
  const rng = new RNG(toSeed(seed) ^ hashId(id));
  const t = g.generate(full, rng);
  t.name = id;
  t.seed = typeof seed === 'number' && Number.isFinite(seed) ? Math.floor(seed) : toSeed(seed);
  t.generator = { id, params: full };
  return t;
}

export function listGenerators() {
  return Object.values(generators).map((g) => ({ id: g.id, name: g.name, category: g.category, params: g.params }));
}

function hashId(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) & 0x7fffffff;
}
