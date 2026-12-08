/* Tileable Art: site configuration. Everything you are likely to want to change lives here. */

export const CONFIG = {
  siteName: 'Tileable Art',
  siteUrl: 'https://tileableart.com/',

  /* The one-time unlock. Downloads up to `freeMaxSize` are free; larger ones need it.
   * Setup (Stripe Payment Link + a small Cloudflare Worker) is described in worker/README.md.
   * While `checkoutUrl` or `apiUrl` is empty nothing is locked and the page says nothing about a price.
   * To try the locked site before Stripe exists: node app/dev/serve.mjs, then http://localhost:8124/?unlock=test */
  unlock: {
    price: '$5',           // shown on the buttons; the amount actually charged is set on the Stripe Payment Link
    freeMaxSize: 512,
    checkoutUrl: '',       // the Stripe Payment Link:  https://buy.stripe.com/...
    apiUrl: '',            // the unlock Worker:        https://<name>.<account>.workers.dev
  },

  /* Optional tip jar (Ko-fi, Buy Me a Coffee, PayPal.me ...). When set, a link appears in the footer. */
  supportUrl: '',
  supportLabel: 'Find this useful? Buy me a coffee',

  /* A way to reach you. When set it appears on the privacy page and in the unlock dialog ("Stuck? Write to ..."),
   * which is where a buyer who lost their key will look. Stripe also asks for a customer contact. */
  contactEmail: '',

  /* Technique used first when someone drops in an image (a generator id), and the texture shown before that. */
  imageStart: 'image-stamps',

  exportSizes: [256, 512, 1024, 2048, 4096, 8192],
  defaultExportSize: 2048,
  previewSize: 1024,

  /* Library entries tried in order for the texture shown on first load (generator id, optional preset name). */
  startWith: [['bricks', 'Red brick wall'], ['stones'], ['wood'], ['noise']],
};

/* "Our other tools": shown in the header link and the section at the bottom of the page. */
export const OTHER_TOOLS = [
  {
    name: 'AI Book Generator', url: 'https://theaibookgenerator.com', featured: true,
    tag: 'Illustrated books, cover to cover',
    desc: 'Describe a story and it writes the pages, draws every picture with the same cast and lays it all out as a book ready to print. Does novels too, a chapter at a time.',
    grad: 'linear-gradient(135deg, #3a2a1c, #1b2a2a)',
  },
  {
    name: 'MovieMaker', url: 'https://dlobser.github.io/moviemaker/', featured: true,
    tag: 'Screenplay to previz',
    desc: 'Feed it a screenplay, get back images and video for every scene. A whole previz reel for organising a shoot.',
    grad: 'linear-gradient(135deg, #2c1f2e, #1b2433)',
  },
  {
    name: 'Particle Painter', url: 'https://dlobser.github.io/particle-drawing/', featured: true,
    tag: '3D drawing and animation in particles',
    desc: 'Draw with a pen tablet in 3D space. Every line stays an editable curve, rendered as dense GPU particles or ribbons, then animated, smeared and pushed around by forces.',
    grad: 'linear-gradient(135deg, #1d2b3a, #2b1d2d)',
  },
  {
    name: 'Forge', url: 'https://candyforbrains.neocities.org/forge/', featured: true,
    tag: 'Node-based shaders',
    desc: 'Wire nodes together, GLSL falls out the other end. Live preview, no compile button.',
    grad: 'linear-gradient(135deg, #2e2416, #162a26)',
  },
  {
    name: 'TREE', url: 'https://candyforbrains.neocities.org/tree/', featured: true,
    tag: 'Node-based branching sculptures',
    desc: 'Grow flowers, insects and other branching things from a node graph, watch them animate, then export a watertight STL for the printer.',
    grad: 'linear-gradient(135deg, #1c2e1e, #2a2616)',
  },
  {
    name: 'Cartoon Show Maker', url: 'https://dlobser.github.io/showmaker/',
    tag: 'AI-written, voiced and animated puppet shows',
    desc: 'Type a situation, get a short cartoon: script, voices, backdrops, sound effects and music.',
  },
  {
    name: 'vNovel', url: 'https://dlobser.github.io/vnovel/',
    tag: 'Node-based visual novels',
    desc: 'Branching stories built as a graph. Wire the choices, let the AI fill in prose and pictures.',
  },
  {
    name: 'Lotus Lamp', url: 'https://candyforbrains.neocities.org/lotus/',
    tag: 'Parametric lamps for 3D printing',
    desc: 'A lotus described entirely by math. Drag sliders, then export an STL and print a lamp.',
  },
  {
    name: 'ffmpeg helper', url: 'https://dlobser.github.io/moviemaker/ffmpeghelp/',
    tag: 'Video, audio and image converter',
    desc: 'ffmpeg in a browser tab: convert, compress, trim, make GIFs and sprite sheets. Nothing gets uploaded.',
  },
  {
    name: 'Singing Bowl', url: 'https://candyforbrains.neocities.org/singingbowl/',
    tag: 'MIDI player',
    desc: 'A MIDI player made of singing bowls: shimmering struck metal instead of a piano.',
  },
  {
    name: 'Star Hopper', url: 'https://star-hopper.objectnormal.workers.dev/',
    tag: 'Orbital dogfights, solo or with friends',
    desc: 'Pilot a little ship around a little planet and its moon, and coast on real orbits.',
  },
];
