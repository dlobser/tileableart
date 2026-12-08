#!/usr/bin/env node
/* Tileable Art: render a generator in headless Chrome, check that it tiles, save a screenshot.
 * No npm packages needed (Node 22+ and an installed Chrome or Edge).
 *
 *   node app/dev/shoot.mjs --mod materials/wood.js                     first generator, default params
 *   node app/dev/shoot.mjs --mod bricks.js --preset 2 --size 768        one preset, bigger
 *   node app/dev/shoot.mjs --mod bricks.js --sheet                      contact sheet of every preset
 *   node app/dev/shoot.mjs --mod image-stamps.js --image synthetic:bricks
 *   node app/dev/shoot.mjs --mod image-stamps.js --image "C:\photos\rock.jpg"
 *   node app/dev/shoot.mjs --mod noise.js --params "{\"octaves\":7}" --map normal --out C:\tmp\n.png
 *   node app/dev/shoot.mjs --mod all --sheet                            every preset of every generator
 *
 * Options: --mod --gen --preset --params --post --size --ss --map --image --sheet --cols --tiles --out --timeout
 *
 * Prints a JSON report:
 *   periodic.x / periodic.y  largest difference (0..255) between a strip just outside the tile and the strip on
 *                            the opposite side. Must be <= 3. This is the proof the texture really repeats.
 *   tiled.max                difference between rendering in one pass and in four tiles. Must be <= 3 (this is
 *                            what makes 8K exports seamless across internal tile borders); up to three stray
 *                            pixels over that (`tiled.over`) are tolerated, since a seam would be a whole line.
 *   seam.x / seam.y          wrap-around contrast relative to ordinary neighbouring-pixel contrast (~1 is ideal).
 * Exit code 0 when everything passed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';
import { parseArgs, launchChrome, openPage, sleep } from './chrome.mjs';

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.mod) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
    process.exit(args.help ? 0 : 2);
  }
  const timeout = (+args.timeout || 120) * 1000;
  const { server, port } = await startServer({ host: '127.0.0.1', localFiles: true });
  const qs = new URLSearchParams();
  for (const k of ['mod', 'gen', 'preset', 'params', 'post', 'size', 'ss', 'map', 'cols', 'tiles', 'flatten', 'export', 'exportSize']) if (args[k] !== undefined && args[k] !== true) qs.set(k, args[k]);
  if (args.sheet) qs.set('sheet', '1');
  if (args.image && args.image !== true) {
    const img = String(args.image);
    qs.set('image', /^(synthetic|https?:|\/)/.test(img) && !/^[A-Za-z]:[\\/]/.test(img) ? img : '/__local?path=' + encodeURIComponent(path.resolve(img)));
  }
  const url = `http://127.0.0.1:${port}/app/dev/test.html?${qs}`;

  const chrome = launchChrome({ windowSize: '1400,1000', swiftshader: !!args.swiftshader });

  let exitCode = 1;
  const cleanup = async () => {
    server.close();
    await chrome.cleanup();
  };

  try {
    const { cdp, ws } = await chrome.connect();
    const { sessionId, consoleLines } = await openPage(cdp, { url });

    const start = Date.now();
    let result = null;
    while (Date.now() - start < timeout) {
      const r = await cdp.send('Runtime.evaluate', { expression: 'window.__result ? JSON.stringify(window.__result) : ""', returnByValue: true }, sessionId);
      if (r.result && r.result.value) { result = JSON.parse(r.result.value); break; }
      await sleep(150);
    }
    if (!result) {
      console.log(JSON.stringify({ ok: false, errors: [`Timed out after ${timeout / 1000}s waiting for the page`], console: consoleLines }, null, 2));
    } else {
      const shot = await cdp.send('Runtime.evaluate', { expression: 'document.getElementById("view").toDataURL("image/png")', returnByValue: true }, sessionId);
      const safe = s => String(s).replace(/[^\w.-]+/g, '_');
      const out = args.out && args.out !== true
        ? path.resolve(String(args.out))
        : path.join(os.tmpdir(), 'tileable-shots', `${safe(args.mod)}${args.gen ? '-' + safe(args.gen) : ''}${args.preset !== undefined ? '-' + safe(args.preset) : ''}${args.sheet ? '-sheet' : ''}-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(shot.result.value.split(',')[1], 'base64'));
      if (consoleLines.length) result.console = consoleLines;
      result.screenshot = out;
      console.log(JSON.stringify(result, null, 2));
      exitCode = result.ok ? 0 : 1;
    }
    try { await cdp.send('Browser.close'); } catch {}
    ws.close();
  } catch (e) {
    console.log(JSON.stringify({ ok: false, errors: [String(e.message || e)] }, null, 2));
  } finally {
    await cleanup();
  }
  process.exit(exitCode);
}

main();
