/* Tileable Art: generator registry.
 *
 * Each module default-exports one generator definition or an array of them. Modules are loaded
 * independently, so one broken file never takes the site down: it is reported and skipped.
 */

/** Load order = display order of techniques and library entries within a category. */
export const MODULES = [
  // from an image
  'image-stamps.js',
  'image-stochastic.js',
  'image-blend.js',
  'image-symmetry.js',
  'image-quilt.js',
  // procedural tools
  'noise.js',
  'bricks.js',
  'packing.js',
  'particles.js',
  'reaction.js',
  // materials and patterns
  'materials/natural.js',
  'materials/elements.js',
  'materials/surfaces.js',
  'materials/fabric.js',
  'patterns/geometric.js',
  'patterns/curves.js',
];

/** Library categories, in display order. Presets name one of these in `category`. */
export const CATEGORIES = ['Wood', 'Stone', 'Ground', 'Nature', 'Bricks & Tiles', 'Fabric', 'Paper & Leather', 'Metal', 'Patterns', 'Abstract'];

export async function loadGenerators(engine, modules = MODULES) {
  const settled = await Promise.allSettled(modules.map(m => import('./' + m)));
  const loaded = [], failed = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      try {
        engine.register([].concat(r.value.default || []));
        loaded.push(modules[i]);
      } catch (e) {
        failed.push({ module: modules[i], error: String(e.message || e) });
      }
    } else {
      failed.push({ module: modules[i], error: String((r.reason && r.reason.message) || r.reason) });
    }
  });
  if (failed.length) console.warn('Some generator modules did not load:', failed);
  return { loaded, failed };
}

/** Flat list of every preset: { key, def, preset, name, category }. Image techniques get category 'Image'. */
export function allPresets(engine) {
  const out = [];
  for (const def of engine.defs.values()) {
    def.presets.forEach((preset, i) => {
      out.push({
        key: def.id + ':' + i,
        def, preset,
        name: preset.name || def.name,
        category: def.kind === 'image' ? 'Image' : (preset.category || def.category || 'Abstract'),
      });
    });
  }
  return out;
}
