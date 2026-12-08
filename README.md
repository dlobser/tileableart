# Tileable Art

[tileableart.com](https://tileableart.com/): a seamless texture generator that runs entirely in the browser.

* **From an image**: drop in any picture, crop it if you like, and get it back tileable (stamps, stochastic tiling, edge blend, symmetry, quilting).
* **From scratch**: procedural tools and a library of materials and patterns, all generated live, none stored.
* **Post effects**: brightness, contrast, saturation, hue, levels and a blur that wraps around the tile, so it never makes a seam.
* **Export**: any power of two from 256 to 8192 px, colour, normal and height maps, PNG / JPG / WebP.

Static site, plain ES modules, WebGL 2, no build step, no dependencies. Hosted on GitHub Pages from the repository root.

## Layout

```
index.html, privacy.html        the site (root, so GitHub Pages serves it at /)
robots.txt, sitemap.xml
worker/                         the unlock service (Cloudflare Worker): Stripe check, unlock keys, gift codes
app/css/style.css
app/js/config.js                everything you are likely to change: the unlock, export sizes, "Our Other Tools"
app/js/copy.js                  words for the technique and tool cards
app/js/main.js, app/js/ui/      the page and its panels
app/js/engine/                  the renderer (tiled export, PNG encoder, GLSL noise library)
app/js/generators/              one module per technique or material family; index.js lists them
app/thumbs/                     pre-rendered library thumbnails (made by app/dev/thumbs.mjs, see below)
app/dev/                        test tools (not linked from the site)
```

## Run it locally

```
node app/dev/serve.mjs          then open http://localhost:8124
node app/dev/serve.mjs --lan    the same, and other devices on your network can open it too (to try it on a phone)
```

Any static file server works; the page must be served over http (ES modules do not load from `file:`).

## Library thumbnails

The library shows a stored picture for every preset, so it appears at once instead of being drawn while you wait.
The pictures live in `app/thumbs/` and are made by a script (needs Node 22+ and Chrome or Edge; no npm packages):

```
node app/dev/thumbs.mjs                     every preset
node app/dev/thumbs.mjs --only bricks,wood  only these generators
```

**Run it after adding or changing a preset, or changing how a generator draws**, and commit the result. Each picture
is matched to its preset by a hash of the preset's settings, so a preset you edit simply goes back to being drawn
live until the script has been run again: nothing breaks, it is only slower. Techniques for the visitor's own image
are always drawn live.

## The $5 unlock

Downloads at 256 and 512 px are free. Larger sizes need a one-time unlock, bought through a Stripe Payment Link and
confirmed by a small Cloudflare Worker that hands the buyer an unlock key. The Worker also accepts gift codes, which
you can change at any time without touching the site.

* Setup, step by step: [`worker/README.md`](worker/README.md).
* The site's side is two lines in `app/js/config.js`: `unlock.checkoutUrl` (the Payment Link) and `unlock.apiUrl`
  (the Worker). **While either is empty nothing is locked** and the page does not mention a price.
* `unlock.price` is only the text on the buttons; the amount charged is set on the Payment Link.
  `unlock.freeMaxSize` is the largest free download.
* Set `contactEmail` in the config: it appears in the unlock dialog and on the privacy page, and it is where a buyer
  who lost their key will write.

To see the locked site and the whole purchase flow before Stripe exists, run the dev server and open
`http://localhost:8124/?unlock=test`. The checkout there is a pretend one, no money moves, and the gift code is
`TESTGIFT`.

The lock is a courtesy, not copy protection: every texture is drawn in the visitor's own browser, so someone
determined can get around it.

## Adding a texture generator

Read `app/dev/GENERATORS.md`. In short: write a module in `app/js/generators/`, add its file name to `MODULES` in
`app/js/generators/index.js`, and its presets appear in the library.

Check that it really tiles (needs Node 22+ and Chrome or Edge installed; no npm packages):

```
node app/dev/shoot.mjs --mod materials/natural.js --sheet     one module, every preset
node app/dev/shoot.mjs --mod all --sheet                      everything
```

The report lists, for every preset, how well the texture repeats across its edges (`periodic`), whether tiled
rendering matches single-pass rendering (`tiled`, which is what keeps 8K exports free of internal seams), and saves
a contact sheet to look at.
