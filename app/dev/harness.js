/* Tileable Art: generator test harness (runs in the browser; driven by shoot.mjs or opened by hand).
 *
 * Query parameters
 *   mod      module path under app/js/generators/ (e.g. materials/wood.js), or "all" for the whole registry
 *   gen      generator id inside the module (default: the first one)
 *   preset   preset index or name (default: none = generator defaults)
 *   params   JSON object merged over the preset
 *   post     JSON object of post settings
 *   size     tile size in pixels (default 512; sheet mode default 192)
 *   ss       supersampling 1 | 2 | 4 (default 2)
 *   map      color | normal | height | lit
 *   image    source image: synthetic:pebbles | synthetic:bricks | synthetic:grass | synthetic:bark |
 *            synthetic:cutout, or a URL served by the dev server
 *   sheet    1 = contact sheet of every preset (of the generator, or of all generators in the module)
 *   tiles    how many repeats to show in the screenshot (default 2)
 *
 * window.__result gets { ok, errors, periodic, tiled, seam, ms, ... } when finished.
 */
import { Engine } from '../js/engine/engine.js';
import { mulberry32 } from '../js/engine/util.js';

const q = new URLSearchParams(location.search);
const result = { ok: false, errors: [], warnings: [] };
window.addEventListener('error', e => result.errors.push('window.onerror: ' + (e.message || e.error)));
window.addEventListener('unhandledrejection', e => result.errors.push('unhandledrejection: ' + ((e.reason && (e.reason.stack || e.reason.message)) || e.reason)));

// ------------------------------------------------------------------ synthetic "photos" (deliberately NOT tileable)
function lighting(cx, w, h, strength = 0.55) {
  const g = cx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, `rgba(255,244,220,${strength * 0.35})`);
  g.addColorStop(0.5, 'rgba(0,0,0,0)');
  g.addColorStop(1, `rgba(0,0,20,${strength})`);
  cx.fillStyle = g;
  cx.fillRect(0, 0, w, h);
}

function grain(cx, w, h, rnd, amount = 18) {
  const img = cx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (rnd() - 0.5) * amount;
    d[i] += n; d[i + 1] += n; d[i + 2] += n;
  }
  cx.putImageData(img, 0, 0);
}

function synthetic(kind) {
  const w = 1200, h = 900;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const cx = cv.getContext('2d');
  const rnd = mulberry32(12345);
  if (kind === 'bricks') {
    cx.fillStyle = '#8d8478';
    cx.fillRect(0, 0, w, h);
    const bh = 62;
    for (let row = 0, y = -10; y < h; row++, y += bh) {
      let x = -rnd() * 160;
      while (x < w) {
        const bw = 150 + rnd() * 60;
        const l = 38 + rnd() * 14, hue = 8 + rnd() * 16;
        cx.fillStyle = `hsl(${hue}, ${45 + rnd() * 20}%, ${l}%)`;
        cx.fillRect(x + 5, y + 5, bw - 10, bh - 10);
        cx.fillStyle = 'rgba(255,255,255,0.08)';
        cx.fillRect(x + 5, y + 5, bw - 10, 5);
        cx.fillStyle = 'rgba(0,0,0,0.18)';
        cx.fillRect(x + 5, y + bh - 11, bw - 10, 6);
        x += bw;
      }
    }
  } else if (kind === 'grass') {
    cx.fillStyle = '#2f4a1d';
    cx.fillRect(0, 0, w, h);
    for (let i = 0; i < 26000; i++) {
      const x = rnd() * w, y = rnd() * h, len = 14 + rnd() * 40, a = -Math.PI / 2 + (rnd() - 0.5) * 1.5;
      cx.strokeStyle = `hsl(${78 + rnd() * 50}, ${40 + rnd() * 35}%, ${22 + rnd() * 34}%)`;
      cx.lineWidth = 1 + rnd() * 2.2;
      cx.beginPath();
      cx.moveTo(x, y);
      cx.quadraticCurveTo(x + Math.cos(a) * len * 0.5 + (rnd() - 0.5) * 14, y + Math.sin(a) * len * 0.5, x + Math.cos(a) * len, y + Math.sin(a) * len);
      cx.stroke();
    }
  } else if (kind === 'bark') {
    cx.fillStyle = '#4a3a2c';
    cx.fillRect(0, 0, w, h);
    for (let i = 0; i < 520; i++) {
      let x = rnd() * w;
      cx.strokeStyle = `hsl(${22 + rnd() * 14}, ${20 + rnd() * 25}%, ${14 + rnd() * 34}%)`;
      cx.lineWidth = 2 + rnd() * 9;
      cx.beginPath();
      cx.moveTo(x, -20);
      for (let y = 0; y <= h + 20; y += 30) { x += (rnd() - 0.5) * 16; cx.lineTo(x, y); }
      cx.stroke();
    }
  } else if (kind === 'cutout') {
    cx.clearRect(0, 0, w, h);
    cx.translate(w / 2, h / 2);
    const g = cx.createLinearGradient(-300, 0, 300, 0);
    g.addColorStop(0, '#3f7d2c');
    g.addColorStop(1, '#a4c639');
    cx.fillStyle = g;
    cx.beginPath();
    cx.moveTo(-380, 0);
    cx.bezierCurveTo(-180, -300, 180, -300, 400, 0);
    cx.bezierCurveTo(180, 300, -180, 300, -380, 0);
    cx.fill();
    cx.strokeStyle = '#2c5a1f';
    cx.lineWidth = 8;
    cx.beginPath();
    cx.moveTo(-380, 0);
    cx.lineTo(400, 0);
    cx.stroke();
    return cv;
  } else {
    // pebbles
    cx.fillStyle = '#4b453d';
    cx.fillRect(0, 0, w, h);
    for (let i = 0; i < 2400; i++) {
      const x = rnd() * w, y = rnd() * h, r = 12 + rnd() * rnd() * 46;
      const l = 30 + rnd() * 45, hue = 20 + rnd() * 30, sat = 6 + rnd() * 22;
      const g = cx.createRadialGradient(x - r * 0.3, y - r * 0.35, r * 0.1, x, y, r);
      g.addColorStop(0, `hsl(${hue}, ${sat}%, ${l + 14}%)`);
      g.addColorStop(0.75, `hsl(${hue}, ${sat}%, ${l}%)`);
      g.addColorStop(1, `hsl(${hue}, ${sat}%, ${l - 16}%)`);
      cx.fillStyle = g;
      cx.beginPath();
      cx.ellipse(x, y, r, r * (0.6 + rnd() * 0.4), rnd() * Math.PI, 0, Math.PI * 2);
      cx.fill();
    }
  }
  lighting(cx, w, h);
  grain(cx, w, h, rnd);
  return cv;
}

async function loadImage(spec) {
  if (!spec || spec.startsWith('synthetic')) return synthetic((spec || '').split(':')[1] || 'pebbles');
  const res = await fetch(spec);
  if (!res.ok) throw new Error(`Could not load image ${spec}: HTTP ${res.status}`);
  return await res.blob();
}

// ------------------------------------------------------------------ checks
function maxDiff(a, b) {
  let max = 0, sum = 0, over = 0, mask = null;
  for (let i = 0; i < a.length; i += 4) {
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a[i + c] - b[i + c]);
      if (d > worst) worst = d;
      sum += d;
    }
    if (worst > max) max = worst;
    if (worst > 3) { over++; if (!mask) mask = new Uint8Array(a.length >> 2); mask[i >> 2] = 1; }
  }
  // `over`: how many pixels differ by more than 3. `cluster`: the largest group of them that touch. Rounding flips
  // are lone pixels scattered along hard edges; a seam or a cut-off feature is a line or a blob of them.
  return { max, mean: +(sum / (a.length * 0.75)).toFixed(3), over, cluster: mask ? largestCluster(mask, over) : 0 };
}

/** Size of the largest 8-connected group of set pixels in a square mask. */
function largestCluster(mask, count) {
  const n = Math.round(Math.sqrt(mask.length));
  if (count > mask.length * 0.05) return count;            // plainly different pictures: no need to look closer
  let best = 0;
  const stack = [];
  for (let start = 0; start < mask.length; start++) {
    if (mask[start] !== 1) continue;
    let size = 0;
    mask[start] = 2; stack.push(start);
    while (stack.length) {
      const i = stack.pop(); size++;
      const x = i % n, y = (i - x) / n;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= n || yy >= n) continue;
        const j = yy * n + xx;
        if (mask[j] === 1) { mask[j] = 2; stack.push(j); }
      }
    }
    if (size > best) best = size;
  }
  return best;
}

/** Wrap-around difference vs. typical neighbouring-pixel difference. ~1 = seamless, >>1 = visible seam. */
function seamMetrics(px, N) {
  const d = (i, j) => Math.abs(px[i] - px[j]) + Math.abs(px[i + 1] - px[j + 1]) + Math.abs(px[i + 2] - px[j + 2]);
  let seamX = 0, intX = 0, seamY = 0, intY = 0;
  for (let y = 0; y < N; y++) {
    seamX += d((y * N + N - 1) * 4, (y * N) * 4);
    for (let x = 0; x < N - 1; x++) intX += d((y * N + x) * 4, (y * N + x + 1) * 4);
  }
  for (let x = 0; x < N; x++) {
    seamY += d(((N - 1) * N + x) * 4, x * 4);
    for (let y = 0; y < N - 1; y++) intY += d((y * N + x) * 4, ((y + 1) * N + x) * 4);
  }
  seamX /= N * 3; seamY /= N * 3; intX /= N * (N - 1) * 3; intY /= N * (N - 1) * 3;
  return { x: +((seamX + 0.3) / (intX + 0.3)).toFixed(2), y: +((seamY + 0.3) / (intY + 0.3)).toFixed(2) };
}

/**
 * Exact periodicity: the strip just outside the tile must equal the strip on the opposite side.
 * Returns the largest channel difference (0..255) along x and y. Anything above ~3 is a real seam.
 */
function periodicity(engine, N, ss, map) {
  const s = Math.max(2, Math.min(8, Math.floor(N * 0.125) - 4));   // stay inside the engine's padding limit
  const a = engine.renderRect({ x0: 0, y0: 0, w: s, h: N, size: N, ss, map });
  const b = engine.renderRect({ x0: N, y0: 0, w: s, h: N, size: N, ss, map });
  const c = engine.renderRect({ x0: 0, y0: 0, w: N, h: s, size: N, ss, map });
  const d = engine.renderRect({ x0: 0, y0: N, w: N, h: s, size: N, ss, map });
  return { x: maxDiff(a, b).max, y: maxDiff(c, d).max };
}

function stats(px) {
  let sum = 0, sum2 = 0, n = 0;
  for (let i = 0; i < px.length; i += 4) {
    const l = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    sum += l; sum2 += l * l; n++;
  }
  const mean = sum / n;
  return { mean: +mean.toFixed(1), std: +Math.sqrt(Math.max(0, sum2 / n - mean * mean)).toFixed(1) };
}

function drawTiled(cx, px, N, ox, oy, tiles, scale = 1) {
  const tmp = document.createElement('canvas');
  tmp.width = tmp.height = N;
  tmp.getContext('2d').putImageData(new ImageData(px, N, N), 0, 0);
  for (let j = 0; j < tiles; j++) for (let i = 0; i < tiles; i++) cx.drawImage(tmp, ox + i * N * scale, oy + j * N * scale, N * scale, N * scale);
}

async function runOne(engine, def, presetSpec, extraParams, post, N, ss, map) {
  let preset = null;
  if (presetSpec !== null && presetSpec !== undefined && presetSpec !== '') {
    preset = /^\d+$/.test(String(presetSpec)) ? def.presets[+presetSpec] : def.presets.find(p => p.name === presetSpec);
    if (!preset) throw new Error(`Preset "${presetSpec}" not found in ${def.id} (it has ${def.presets.length}: ${def.presets.map(p => p.name).join(', ')})`);
  }
  const t0 = performance.now();
  await engine.setGenerator(def.id, { ...(preset ? preset.params : {}), ...extraParams }, { ...(preset && preset.post ? preset.post : {}), ...post });
  if (engine.error) throw engine.error;
  const t1 = performance.now();
  const px = engine.renderPixels({ size: N, ss, map });
  const t2 = performance.now();
  const half = Math.max(32, N >> 1);
  const tiled = N >= 64 ? maxDiff(px, engine.renderPixels({ size: N, ss, map, tile: half })) : { max: 0, mean: 0, over: 0, cluster: 0 };
  const info = {
    gen: def.id, preset: preset ? preset.name : '(defaults)',
    ms: { update: Math.round(t1 - t0), render: Math.round(t2 - t1) },
    periodic: periodicity(engine, N, ss, map),
    tiled,
    seam: seamMetrics(px, N),
    stats: stats(px),
  };
  const glErr = engine.gl.getError();
  if (glErr) info.glError = '0x' + glErr.toString(16);
  // Stray pixels are rounding flips: two renders of the same point can differ in the last bit of a coordinate, which
  // moves a hard edge by a hair. They are few and do not touch each other; a seam shows as a line of them.
  const strays = info.tiled.max <= 3 || (info.tiled.cluster <= 4 && info.tiled.over <= Math.max(3, N * N * 0.0005));
  info.pass = info.periodic.x <= 3 && info.periodic.y <= 3 && strays && !glErr && info.stats.std > 0.5;
  return { px, info };
}

async function main() {
  const engine = new Engine(document.getElementById('gl'), { previewSize: 256 });
  result.caps = engine.caps;
  const mod = q.get('mod') || 'examples/ref-shader.js';
  let defs;
  if (mod === 'all') {
    const { loadGenerators } = await import('../js/generators/index.js');
    const report = await loadGenerators(engine);
    if (report.failed.length) result.warnings.push(...report.failed.map(f => `module ${f.module} failed to load: ${f.error}`));
    defs = [...engine.defs.values()];
  } else {
    const m = await import('../js/generators/' + mod);
    defs = [].concat(m.default);
    engine.register(defs);
    defs = defs.filter(d => engine.def(d.id));
  }
  if (!defs.length) throw new Error(`Module ${mod} exports no generator definitions.`);
  const genId = q.get('gen');
  const picked = genId ? defs.filter(d => d.id === genId) : defs;
  if (!picked.length) throw new Error(`Generator "${genId}" not found. Module has: ${defs.map(d => d.id).join(', ')}`);

  const sheet = q.get('sheet') === '1';
  const ss = +(q.get('ss') || 2);
  const map = q.get('map') || 'color';
  const extraParams = q.get('params') ? JSON.parse(q.get('params')) : {};
  const post = q.get('post') ? JSON.parse(q.get('post')) : {};
  const tiles = +(q.get('tiles') || 2);
  const view = document.getElementById('view');
  const cx = view.getContext('2d');

  if (q.get('flatten') !== null) engine.source.setSettings({ flatten: +q.get('flatten') });
  if (picked.some(d => d.kind === 'image') || q.get('image')) {
    await engine.setSourceImage(await loadImage(q.get('image')), q.get('image') || 'synthetic:pebbles');
    result.source = { width: engine.source.width, height: engine.source.height, hasAlpha: engine.source.hasAlpha };
  }

  if (sheet) {
    const N = +(q.get('size') || 192);
    const cells = [];
    for (const def of picked) {
      const list = def.presets.length ? def.presets.map((p, i) => i) : [null];
      for (const i of list) cells.push({ def, preset: i });
    }
    const cols = Math.min(cells.length, +(q.get('cols') || 4));
    const rows = Math.ceil(cells.length / cols);
    const cw = N * tiles, ch = N * tiles + 34, gap = 8;
    view.width = cols * (cw + gap) + gap;
    view.height = rows * (ch + gap) + gap;
    cx.fillStyle = '#101113';
    cx.fillRect(0, 0, view.width, view.height);
    result.presets = [];
    for (let k = 0; k < cells.length; k++) {
      const { def, preset } = cells[k];
      const x = gap + (k % cols) * (cw + gap), y = gap + Math.floor(k / cols) * (ch + gap);
      let label, bad = false;
      try {
        const { px, info } = await runOne(engine, def, preset, extraParams, post, N, ss, map);
        drawTiled(cx, px, N, x, y, tiles);
        result.presets.push(info);
        bad = !info.pass;
        label = `${def.id} / ${info.preset}  per ${info.periodic.x},${info.periodic.y} tile ${info.tiled.max} ${info.ms.update + info.ms.render}ms`;
      } catch (e) {
        bad = true;
        label = `${def.id} / ${preset}: ERROR`;
        result.presets.push({ gen: def.id, preset, pass: false, error: String(e.message || e) });
        result.errors.push(`${def.id} preset ${preset}: ${e.message || e}`);
      }
      cx.fillStyle = bad ? '#ff8a8a' : '#d8d8d6';
      cx.font = '12px ui-monospace, Consolas, monospace';
      cx.fillText(label.slice(0, Math.floor(cw / 7)), x, y + N * tiles + 16);
    }
    result.ok = result.errors.length === 0 && result.presets.every(p => p.pass);
  } else {
    const N = +(q.get('size') || 512);
    const { px, info } = await runOne(engine, picked[0], q.get('preset'), extraParams, post, N, ss, map);
    Object.assign(result, info);
    const scale = Math.min(1, 1536 / (N * tiles));
    view.width = Math.round(N * tiles * scale);
    view.height = Math.round(N * tiles * scale);
    drawTiled(cx, px, N, 0, 0, tiles, scale);
    result.ok = result.errors.length === 0 && info.pass;

    // Optional: run the real export path and decode the file again (export=png|png16|jpg, exportSize=N).
    const fmt = q.get('export');
    if (fmt) {
      const E = +(q.get('exportSize') || N);
      const t0 = performance.now();
      const blob = await engine.exportBlob({ size: E, map, format: fmt === 'png16' ? 'png' : fmt, bit16: fmt === 'png16', ss });
      const exp = { format: fmt, size: E, bytes: blob.size, ms: Math.round(performance.now() - t0) };
      const bmp = await createImageBitmap(blob);
      exp.decoded = [bmp.width, bmp.height];
      if (E === N && fmt !== 'png16') {
        const c2 = document.createElement('canvas');
        c2.width = c2.height = E;
        const x2 = c2.getContext('2d', { willReadFrequently: true });
        x2.drawImage(bmp, 0, 0);
        exp.diffFromPreview = maxDiff(px, x2.getImageData(0, 0, E, E).data);
      } else {
        // Seam check on the decoded file: compare its first and last columns / rows against neighbours.
        const c2 = document.createElement('canvas');
        const S = 256;
        c2.width = c2.height = S;
        const x2 = c2.getContext('2d', { willReadFrequently: true });
        x2.drawImage(bmp, 0, 0, S, S);
        exp.seamAt256 = seamMetrics(x2.getImageData(0, 0, S, S).data, S);
      }
      if (bmp.width !== E || bmp.height !== E) result.ok = false;
      bmp.close();
      result.export = exp;
    }
  }
}

main().catch(e => {
  result.errors.push(String((e && (e.message || e)) || 'unknown error'));
  console.error(e);
}).finally(() => {
  const pre = document.getElementById('result');
  pre.textContent = JSON.stringify(result, null, 2);
  if (!result.ok) pre.className = 'bad';
  window.__result = result;
});
