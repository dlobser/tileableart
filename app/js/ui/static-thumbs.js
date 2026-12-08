/* Tileable Art: pre-rendered library thumbnails (written by `node app/dev/thumbs.mjs` into app/thumbs/).
 *
 * Each stored picture is keyed by a hash of what it shows: generator id + preset parameters + preset post
 * settings. A preset someone edits later therefore simply stops matching its stored picture and is drawn live
 * again (as everything was before), until the build script is run once more. The build page imports thumbHash
 * from this file, so the build and the site can never disagree on the key.
 */
import { THUMBS } from '../../thumbs/manifest.js';

export const THUMB_SIZE = THUMBS.size;

/** cyrb53: a fast 53-bit string hash. Returned as hex. */
function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/** Stable id of what a thumbnail shows: generator + preset parameters + preset post settings. */
export function thumbHash(entry) {
  const { def, preset } = entry;
  return cyrb53(def.id + '|' + JSON.stringify(preset.params || {}) + '|' + JSON.stringify(preset.post || {}));
}

/** { url, color } for an entry with an up-to-date stored thumbnail, else null. */
export function staticThumb(entry) {
  if (!entry || !entry.def || entry.def.kind === 'image') return null;
  const item = THUMBS.items[thumbHash(entry)];
  if (!item) return null;
  return { url: new URL('../../thumbs/' + item[0], import.meta.url).href, color: '#' + item[1] };
}
