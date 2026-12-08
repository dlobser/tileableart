/* Tileable Art: words and pictures for the cards under the studio, keyed by generator id.
 * A generator without an entry here still gets a card, built from its own name and description. */

const svg = (inner) => `<svg viewBox="0 0 48 48" width="46" height="46" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

/** "From your image" techniques. */
export const IMAGE_COPY = {
  default: {
    icon: svg('<rect x="6" y="6" width="36" height="36" rx="2"/><path d="M6 24h36M24 6v36"/>'),
  },
  'image-stamps': {
    k: 'Scatter',
    icon: svg('<rect x="6" y="6" width="36" height="36" rx="2"/><circle cx="19" cy="19" r="7.5"/><circle cx="30" cy="31" r="6.5"/><path d="M42 12.5a6.5 6.5 0 0 0 0 13M6 12.5a6.5 6.5 0 0 1 0 13"/>'),
    text: 'Soft-edged pieces of your image are stamped all over the tile, and any stamp that crosses an edge comes back in on the other side. Random rotation and scale hide the repeat.',
    best: 'Gravel, foliage, organic surfaces',
    grad: 'linear-gradient(135deg, #f6ebe2, #e9efe4)',
  },
  'image-stochastic': {
    k: 'Blend',
    icon: svg('<rect x="6" y="6" width="36" height="36" rx="2"/><path d="M6 30 18 6l12 24L42 6M6 30h36M12 42l6-12 6 12 6-12 6 12"/>'),
    text: 'Three shifted copies of the image are mixed on a triangle grid, with the contrast put back afterwards so nothing goes blurry or grey. The repeat all but disappears.',
    best: 'Fine, even textures',
    grad: 'linear-gradient(135deg, #e8f0ee, #f1ece4)',
  },
  'image-blend': {
    k: 'Keep the picture',
    icon: svg('<rect x="6" y="6" width="36" height="36" rx="2"/><path d="M24 6c-3 6 3 12 0 18s3 12 0 18M6 24c6-3 12 3 18 0s12 3 18 0" stroke-dasharray="3 3"/>'),
    text: 'Your image stays as it is. Only the borders are dissolved into each other along an irregular seam, so the left edge meets the right and the top meets the bottom.',
    best: 'Images you want to stay recognisable',
    grad: 'linear-gradient(135deg, #f3ece6, #e7f1ef)',
  },
  'image-symmetry': {
    k: 'Kaleidoscope',
    icon: svg('<rect x="6" y="6" width="36" height="36" rx="2"/><path d="M24 6v36M6 24h36M6 6l36 36M42 6 6 42"/><circle cx="24" cy="24" r="8"/>'),
    text: 'A slice of the image is mirrored and rotated into a wallpaper pattern. Reflections always meet themselves, so the result is seamless by construction.',
    best: 'Ornament, fabric prints, abstract art',
    grad: 'linear-gradient(135deg, #efe8f0, #e6eef3)',
  },
  'image-quilt': {
    k: 'Patchwork',
    icon: svg('<rect x="6" y="6" width="36" height="36" rx="2"/><path d="M18 6c2 4-2 8 0 12s-2 8 0 12-2 8 0 12M30 6c-2 5 2 9 0 13s2 9 0 14 2 6 0 9M6 18c5 2 9-2 13 0s8-2 12 0 7-2 11 0M6 31c4-2 8 2 12 0s9 2 13 0 7 2 11 0"/>'),
    text: 'The image is cut into overlapping patches that are matched to their neighbours and stitched along the least visible path. Whole shapes survive, in a new arrangement.',
    best: 'Pebbles, bricks, leaves, weaves',
    grad: 'linear-gradient(135deg, #f1eee2, #e9eaf2)',
  },
};

/** "From scratch" cards, in display order. `gen` is a generator id, `preset` an optional preset name for the picture. */
export const TOOL_CARDS = [
  { gen: 'noise', k: 'Procedural', title: 'Noise Lab', text: 'Layered noise with octaves, ridges and cells. Warp one noise with another, stretch it, slide through its third dimension for endless variations.' },
  { gen: 'bricks', k: 'Space filling', title: 'Bricks & Tiles', text: 'Running bond, herringbone, basket weave and irregular layouts that pack rectangles until the tile is full. Mortar, chips, colour variation.' },
  { gen: 'stones', k: 'Packing', title: 'Stones & Cells', text: 'Cobbles, flagstones, pebbles and cracked earth from relaxed cell patterns. Every stone gets its own shape, shade and bevel.' },
  { gen: 'particles', k: 'Simulation', title: 'Particles', text: 'Thousands of particles wander through a noise field and draw as they go, tapering and changing colour: grass, fur, brush strokes, scratches.' },
  { gen: 'reaction', k: 'Simulation', title: 'Reaction Diffusion', text: 'Two imaginary chemicals react and spread until spots, stripes and mazes emerge, the way animal coats do.' },
  { gen: 'packing', k: 'Space filling', title: 'Shape Packing', text: 'Circles, squares and stars dropped at random and never overlapping, each one smaller than the last, until the plane is full.' },
  { gen: 'weave', k: 'Thread by thread', title: 'Woven Cloth', text: 'Linen, denim, tweed and tartan built from individual warp and weft threads, with the weave structure deciding which one is on top.' },
  { gen: 'wood', k: 'Material', title: 'Wood', text: 'Growth rings, grain and knots for oak, walnut, pine and weathered planks.' },
  { gen: 'maze', k: 'Paths', title: 'Mazes & Curves', text: 'Mazes that wrap around the edges, space-filling curves, circuit boards and contour maps.' },
  { gen: 'japanese', k: 'Pattern', title: 'Classic Patterns', text: 'Seigaiha waves, hemp leaves, quatrefoils, Truchet arcs, checks and stripes, all sharp at any size.' },
];

/** Library textures that make convincing stand-in photos for "try a sample": [label, name pattern]. */
export const SAMPLE_PICKS = [
  ['Pebbles', /pebble|cobble/i],
  ['Bark', /bark/i],
  ['Grass', /grass|lawn|meadow/i],
  ['Rock', /granite|rock|sandstone/i],
  ['Bricks', /brick/i],
  ['Moss', /moss/i],
];
