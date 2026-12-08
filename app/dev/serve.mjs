/* Tileable Art: tiny static dev server (no dependencies).
 *   node app/dev/serve.mjs [port]        -> serves the repository root on this computer only, default port 8124
 *   node app/dev/serve.mjs [port] --lan  -> also answers other devices on your network (to try the site on a phone)
 * Paths under /__unlock/ go to a local mock of the unlock Worker (app/dev/unlock-mock.mjs).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.xml': 'application/xml', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json',
};

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The unlock mock needs worker/; load it only when asked for, so the server still runs without that folder.
let unlockMockLoad;
function unlockMock(req, res) {
  unlockMockLoad ??= import('./unlock-mock.mjs').then(m => m.unlockMock, () => null);
  return unlockMockLoad.then(fn => {
    if (fn) return fn(req, res);
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('unlock mock unavailable (worker/ folder missing)');
  });
}

/** Start a static server. `localFiles: true` also serves any local image via /__local?path=... (tests only). */
export function startServer({ root = ROOT, port = 0, host = undefined, localFiles = false } = {}) {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/__unlock/')) {
        unlockMock(req, res).catch(e => {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(String(e));
        });
        return;
      }
      let file;
      if (localFiles && url.pathname === '/__local') {
        file = path.resolve(url.searchParams.get('path') || '');
        if (!/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file)) { res.writeHead(403); res.end('images only'); return; }
      } else {
        let rel = decodeURIComponent(url.pathname);
        if (rel.endsWith('/')) rel += 'index.html';
        file = path.join(root, rel);
        if (!file.startsWith(root)) { res.writeHead(403); res.end('forbidden'); return; }
      }
      fs.stat(file, (err, st) => {
        if (!err && st.isDirectory()) { res.writeHead(301, { Location: url.pathname + '/' + url.search }); res.end(); return; }
        if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'Content-Length': st.size,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(file).pipe(res);
      });
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => resolve({ server, port: server.address().port }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const lan = args.includes('--lan');
  const port = +args.find(a => /^\d+$/.test(a)) || 8124;
  startServer({ port, host: lan ? undefined : '127.0.0.1' }).then(({ port: p }) => {
    console.log(`Tileable Art dev server: http://localhost:${p}/` + (lan ? '  (also reachable from your network)' : ''));
  });
}
