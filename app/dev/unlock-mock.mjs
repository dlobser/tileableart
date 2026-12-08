/* Local stand-in for the unlock Worker, used by app/dev/serve.mjs.
 * Runs the real worker code (worker/src/index.js) with a throwaway environment and a fake Stripe, so the
 * whole unlock flow can be tried on localhost without a Stripe account or a deployed Worker.
 *   GET  /__unlock/checkout  -> a fake checkout page
 *   POST /__unlock/redeem    -> the Worker's /redeem
 * Gift code for local testing: TESTGIFT
 */
import crypto from 'node:crypto';
import { handle } from '../../worker/src/index.js';

const MOCK_ENV = { SIGNING_SECRET: 'dev-only-signing-secret', STRIPE_KEY: 'sk_test_mock', GIFT_CODES: 'TESTGIFT' };

// Fake Stripe: the session id prefix decides the outcome.
async function fakeStripe(url) {
  const id = decodeURIComponent(new URL(url).pathname.split('/').pop());
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (id.startsWith('cs_test_paid')) return json(200, { id, object: 'checkout.session', payment_status: 'paid', payment_link: null });
  if (id.startsWith('cs_test_unpaid')) return json(200, { id, object: 'checkout.session', payment_status: 'unpaid', payment_link: null });
  return json(404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such checkout.session' } });
}

function randomAlnum(n) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.randomBytes(n), b => chars[b % chars.length]).join('');
}

function checkoutPage() {
  const paid = `/?unlock=test&session_id=cs_test_paid${randomAlnum(16)}`;
  const unpaid = `/?unlock=test&session_id=cs_test_unpaid${randomAlnum(16)}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Test checkout</title><link rel="icon" href="data:,">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}
a{display:inline-block;margin:.5rem 1rem .5rem 0;padding:.6rem 1.2rem;border-radius:6px;text-decoration:none;border:1px solid #888;color:#222}
a.pay{background:#2a6;border-color:#2a6;color:#fff}</style></head>
<body><h1>Test checkout</h1>
<p>This is the local test checkout from the dev server. No money moves and nothing is sent to Stripe.</p>
<p><a class="pay" href="${paid}">Pay (test)</a><a href="${unpaid}">Leave unpaid</a></p>
</body></html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Handles any request under /__unlock/. Returns true when it handled the request. */
export async function unlockMock(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/__unlock/')) return false;

  if (url.pathname === '/__unlock/checkout' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : checkoutPage());
    return true;
  }

  const headers = new Headers();
  for (const name of ['content-type', 'origin', 'cf-connecting-ip']) {
    if (typeof req.headers[name] === 'string') headers.set(name, req.headers[name]);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const request = new Request(`http://localhost${url.pathname.slice('/__unlock'.length)}${url.search}`, {
    method: req.method, headers, body: hasBody ? await readBody(req) : undefined,
  });
  // Also allow the dev server's own address, so `serve.mjs --lan` works from a phone.
  const env = { ...MOCK_ENV, ALLOWED_ORIGINS: `http://${req.headers.host}` };
  const response = await handle(request, env, { fetch: fakeStripe });

  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
  return true;
}
