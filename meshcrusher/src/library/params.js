// Generator plumbing: param schema shorthands, a param reader that lets the seed decide when a
// param is left at null / 'random', and defineGenerator().
//
// Reader rule: every P.* call ALWAYS draws from the rng (even when the user fixed the value), so
// pinning one slider never reshuffles the random choices made for the others.

import { makeKit } from './build.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** number param; default null = "let the seed decide" */
export const num = (min, max, step = 0.01, def = null) => ({ type: 'number', default: def, min, max, step });
export const int = (min, max, def = null) => ({ type: 'number', default: def, min, max, step: 1 });
/** choice param; 'random' (default) lets the seed decide */
export const choice = (options, def = 'random') => ({ type: 'choice', options: def === 'random' ? ['random', ...options] : options.slice(), default: def });
export const yesno = (def = 'random') => choice(['yes', 'no'], def);
export const bool = (def = false) => ({ type: 'bool', default: def });

export function reader(p, rng, schema) {
  const opts = (key) => ((schema[key] && schema[key].options) || []).filter((o) => o !== 'random');
  return {
    rng,
    raw: (key) => p[key],
    /** uniform in [lo, hi] (defaults to the schema range) unless the param is set */
    num(key, lo, hi) {
      const s = schema[key] || {};
      const a = lo ?? s.min ?? 0, b = hi ?? s.max ?? 1;
      const r = rng.range(a, b);
      const v = p[key];
      if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return r;
      return clamp(Number(v), s.min ?? -Infinity, s.max ?? Infinity);
    },
    int(key, lo, hi) {
      const s = schema[key] || {};
      const a = Math.round(lo ?? s.min ?? 0), b = Math.round(hi ?? s.max ?? 1);
      const r = rng.int(Math.min(a, b), Math.max(a, b));
      const v = p[key];
      if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return r;
      return Math.round(clamp(Number(v), s.min ?? -Infinity, s.max ?? Infinity));
    },
    /** choice; weights: { option: weight } */
    pick(key, weights = null) {
      const o = opts(key);
      // weights: unlisted options get weight 0 (all-zero -> uniform)
      const ws = weights ? o.map((x) => [x, Math.max(0, weights[x] ?? 0)]) : null;
      const r = ws && ws.some((e) => e[1] > 0) ? rng.weighted(ws.filter((e) => e[1] > 0)) : rng.pick(o);
      const v = p[key];
      return o.includes(v) ? v : r;
    },
    /** 'yes'/'no'/'random' (or true/false) */
    yes(key, prob = 0.5) {
      const r = rng.chance(prob);
      const v = p[key];
      if (v === true || v === 'yes') return true;
      if (v === false || v === 'no') return false;
      return r;
    },
  };
}

/** Common params every generator gets. */
export const COMMON_PARAMS = {
  wobble: num(0, 0.05, 0.001, 0.012),
};

/**
 * defineGenerator({ id, name, category, params, settings?, build(P, rng, k) -> Thing })
 * build receives the param reader P, the rng, and a kit bound to rng + the wobble param.
 */
export function defineGenerator(def) {
  const params = { ...def.params, ...COMMON_PARAMS };
  return {
    id: def.id,
    name: def.name,
    category: def.category,
    description: def.description || '',
    params,
    generate(pp = {}, rng) {
      const P = reader(pp, rng, params);
      const wob = Number.isFinite(Number(pp.wobble)) && pp.wobble !== null ? clamp(Number(pp.wobble), 0, 0.05) : params.wobble.default;
      const k = makeKit(rng, { wobble: wob });
      return def.build(P, rng, k, pp);
    },
  };
}
