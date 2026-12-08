/* Tests for the unlock Worker and the dev-server mock. Run: node worker/test.mjs */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { handle } from './src/index.js';

const SECRET = 'test-signing-secret-0123456789';
const ENV = { SIGNING_SECRET: SECRET, STRIPE_KEY: 'sk_test_stub', GIFT_CODES: 'friends2026' };
const PAID = 'cs_test_a1B2c3D4e5F6g7H8';
const KEY_RE = /^TA-[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/;

// Stub Stripe: records calls; ids decide the answer.
let stripeCalls = 0;
function stripe({ status = 200, link = null } = {}) {
  return async (url, init) => {
    stripeCalls++;
    if (!init.headers.Authorization.startsWith('Bearer ')) throw new Error('no auth header');
    const id = url.split('/').pop();
    const body = status !== 200 ? { error: { message: 'stub error' } }
      : id.includes('unpaid') ? { id, payment_status: 'unpaid', payment_link: link }
      : id.includes('missing') ? null
      : { id, payment_status: 'paid', payment_link: link };
    if (body === null) return new Response('{"error":{}}', { status: 404 });
    return new Response(JSON.stringify(body), { status });
  };
}

const post = (body, headers = {}) => new Request('https://w.example/redeem', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});
async function call(body, env = ENV, deps = { fetch: stripe() }, headers) {
  const res = await handle(post(body, headers), env, deps);
  return { status: res.status, headers: res.headers, json: await res.json() };
}

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
function eq(actual, expected, what = 'value') {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// Silence the Worker's diagnostic console.error lines during expected-failure tests.
const realError = console.error;
let logged = [];
console.error = (...a) => logged.push(a.join(' '));

let purchaseKey;
await test('paid session gives a key', async () => {
  const r = await call({ session: PAID });
  eq(r.status, 200, 'status'); eq(r.json.ok, true, 'ok'); eq(r.json.kind, 'purchase', 'kind');
  assert(KEY_RE.test(r.json.key), `key shape: ${r.json.key}`);
  purchaseKey = r.json.key;
});
await test('same session gives the same key twice', async () => {
  eq((await call({ session: PAID })).json.key, purchaseKey, 'key');
});
await test('different session gives a different key', async () => {
  assert((await call({ session: PAID + 'x' })).json.key !== purchaseKey, 'keys should differ');
});
await test('unpaid session', async () => {
  const r = await call({ session: 'cs_test_unpaid12345678' });
  eq([r.status, r.json], [200, { ok: false, error: 'unpaid' }]);
});
await test('session not found', async () => {
  const r = await call({ session: 'cs_live_missing12345678' });
  eq([r.status, r.json], [200, { ok: false, error: 'not_found' }]);
});
await test('malformed session ids rejected without calling Stripe', async () => {
  stripeCalls = 0;
  for (const s of ['cs_test_short', 'pi_test_12345678', 'cs_test_abc/../../v1/charges', 'cs_test_12345678 ', '']) {
    const r = await call({ session: s });
    eq([r.status, r.json], [400, { ok: false, error: 'bad_request' }], s);
  }
  eq(stripeCalls, 0, 'Stripe calls');
});
await test('wrong payment link', async () => {
  const env = { ...ENV, PAYMENT_LINK_ID: 'plink_right' };
  eq((await call({ session: PAID }, env, { fetch: stripe({ link: 'plink_other' }) })).json, { ok: false, error: 'wrong_product' });
  eq((await call({ session: PAID }, env, { fetch: stripe({ link: null }) })).json, { ok: false, error: 'wrong_product' }, 'no link');
  eq((await call({ session: PAID }, env, { fetch: stripe({ link: 'plink_right' }) })).json.ok, true, 'right link');
});
await test('key round-trips through {code}', async () => {
  const r = await call({ code: purchaseKey });
  eq(r.json, { ok: true, key: purchaseKey, kind: 'key' });
});
await test('key accepted with lowercase, spaces, missing dashes, O/I/L confusions', async () => {
  const body = purchaseKey.slice(3).replace(/-/g, '');
  const confused = body.replace(/0/g, 'O').replace(/1/g, (_, i) => (i % 2 ? 'I' : 'l'));
  const variants = [
    purchaseKey.toLowerCase(),
    `  ${purchaseKey.replace(/-/g, ' ')}  `,
    'TA' + body,
    'ta-' + confused,
    'TA ' + body.match(/.{1,4}/g).join(' - '),
  ];
  for (const v of variants) eq((await call({ code: v })).json, { ok: true, key: purchaseKey, kind: 'key' }, v);
});
await test('key with one character changed is invalid', async () => {
  const chars = purchaseKey.split('');
  for (let i = 3; i < chars.length; i++) {
    if (chars[i] === '-') continue;
    const c = chars.slice(); c[i] = c[i] === 'Z' ? 'Y' : 'Z';
    eq((await call({ code: c.join('') })).json, { ok: false, error: 'invalid' }, `position ${i}`);
  }
});
await test('key signed with a different secret is invalid', async () => {
  const other = (await call({ session: PAID }, { ...ENV, SIGNING_SECRET: 'another-secret-abcdefghij' })).json.key;
  assert(other !== purchaseKey, 'keys should differ');
  eq((await call({ code: other })).json, { ok: false, error: 'invalid' });
});
await test('gift code matches case-insensitively, several codes configured', async () => {
  const env = { ...ENV, GIFT_CODES: 'alpha, Bravo\nCHARLIE  delta' };
  for (const c of ['ALPHA', ' bravo ', 'Charlie', 'delta']) {
    const r = await call({ code: c }, env);
    eq([r.json.ok, r.json.kind], [true, 'gift'], c);
    assert(KEY_RE.test(r.json.key), 'key shape');
    eq((await call({ code: r.json.key }, env)).json.kind, 'key', 'gift key verifies');
  }
  eq((await call({ code: 'echo' }, env)).json, { ok: false, error: 'invalid' }, 'unknown code');
  eq((await call({ code: 'alph' }, env)).json, { ok: false, error: 'invalid' }, 'prefix');
});
await test('no gift codes configured gives invalid', async () => {
  const { GIFT_CODES, ...env } = ENV;
  eq((await call({ code: 'friends2026' }, env)).json, { ok: false, error: 'invalid' });
  eq((await call({ code: 'friends2026' }, { ...env, GIFT_CODES: ' , ' })).json, { ok: false, error: 'invalid' }, 'blank list');
});
await test('gift keys differ from each other', async () => {
  const keys = new Set();
  for (let i = 0; i < 5; i++) keys.add((await call({ code: 'FRIENDS2026' })).json.key);
  eq(keys.size, 5, 'distinct keys');
});
await test('missing or short signing secret gives 500 config', async () => {
  for (const s of [undefined, '', 'short-secret']) {
    const r = await call({ code: 'friends2026' }, { ...ENV, SIGNING_SECRET: s });
    eq([r.status, r.json], [500, { ok: false, error: 'config' }], String(s));
  }
});
await test('Stripe 401 gives 500 config and logs without the key', async () => {
  logged = [];
  const r = await call({ session: PAID }, ENV, { fetch: stripe({ status: 401 }) });
  eq([r.status, r.json], [500, { ok: false, error: 'config' }]);
  assert(logged.length && !logged.join().includes(ENV.STRIPE_KEY), 'should log a hint without the key');
});
await test('other Stripe failure gives 500 stripe', async () => {
  eq((await call({ session: PAID }, ENV, { fetch: stripe({ status: 500 }) })).json, { ok: false, error: 'stripe' });
  eq((await call({ session: PAID }, ENV, { fetch: async () => { throw new Error('offline'); } })).json, { ok: false, error: 'stripe' }, 'network');
});
await test('malformed bodies give 400', async () => {
  for (const body of ['not json', '[]', '{}', '{"code":5}', '{"code":"   "}']) {
    const res = await handle(new Request('https://w.example/redeem', { method: 'POST', body }), ENV, { fetch: stripe() });
    eq(res.status, 400, body);
  }
});
await test('CORS: allowed origin echoed, with Vary', async () => {
  const r = await call({ code: purchaseKey }, ENV, undefined, { Origin: 'https://tileableart.com' });
  eq([r.status, r.headers.get('Access-Control-Allow-Origin'), r.headers.get('Vary')], [200, 'https://tileableart.com', 'Origin']);
  const custom = await call({ code: purchaseKey }, { ...ENV, ALLOWED_ORIGINS: 'https://a.example, https://b.example' }, undefined, { Origin: 'https://b.example' });
  eq(custom.headers.get('Access-Control-Allow-Origin'), 'https://b.example', 'custom list');
});
await test('CORS: localhost and 127.0.0.1 on any port allowed', async () => {
  for (const o of ['http://localhost:8124', 'http://127.0.0.1:5500', 'http://localhost']) {
    eq((await call({ code: purchaseKey }, ENV, undefined, { Origin: o })).headers.get('Access-Control-Allow-Origin'), o, o);
  }
});
await test('CORS: other origins refused with 403', async () => {
  for (const o of ['https://evil.example', 'https://tileableart.com.evil.example', 'http://tileableart.com', 'https://localhost:8124']) {
    const r = await call({ code: purchaseKey }, ENV, undefined, { Origin: o });
    eq([r.status, r.headers.get('Access-Control-Allow-Origin')], [403, null], o);
  }
});
await test('no Origin header (curl) allowed', async () => {
  eq((await call({ code: purchaseKey })).status, 200);
});
await test('OPTIONS preflight', async () => {
  const res = await handle(new Request('https://w.example/redeem', { method: 'OPTIONS', headers: { Origin: 'https://www.tileableart.com' } }), ENV);
  eq(res.status, 204, 'status');
  eq(res.headers.get('Access-Control-Allow-Origin'), 'https://www.tileableart.com', 'origin');
  assert(/POST/.test(res.headers.get('Access-Control-Allow-Methods')), 'methods');
  assert(/content-type/i.test(res.headers.get('Access-Control-Allow-Headers')), 'headers');
});
await test('wrong method gives 405', async () => {
  for (const m of ['GET', 'PUT', 'DELETE']) eq((await handle(new Request('https://w.example/redeem', { method: m }), ENV)).status, 405, m);
});
await test('GET / health check and unknown path', async () => {
  const res = await handle(new Request('https://w.example/'), ENV);
  eq([res.status, res.headers.get('Content-Type').startsWith('text/plain')], [200, true]);
  eq((await handle(new Request('https://w.example/other', { method: 'POST' }), ENV)).status, 404, 'unknown path');
});
await test('rate limit binding: 429 when exceeded, keyed by client IP', async () => {
  const seen = [];
  const env = { ...ENV, REDEEM_LIMITER: { limit: async ({ key }) => { seen.push(key); return { success: seen.length < 2 }; } } };
  const h = { 'CF-Connecting-IP': '203.0.113.9' };
  eq((await call({ code: purchaseKey }, env, undefined, h)).status, 200, 'first');
  const r = await call({ code: purchaseKey }, env, undefined, h);
  eq([r.status, r.json], [429, { ok: false, error: 'rate_limited' }], 'second');
  eq(seen, ['203.0.113.9', '203.0.113.9'], 'keys');
});

console.error = realError;

// ---------- dev server + mock ----------
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8137;
const server = spawn(process.execPath, [path.join(repo, 'app', 'dev', 'serve.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'pipe'] });
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dev server did not start')), 10000);
    server.stdout.on('data', d => { if (String(d).includes('dev server')) { clearTimeout(timer); resolve(); } });
    server.on('exit', code => reject(new Error(`dev server exited with ${code}`)));
  });
  const base = `http://127.0.0.1:${PORT}`;
  const redeem = body => fetch(`${base}/__unlock/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://localhost:${PORT}` }, body: JSON.stringify(body),
  }).then(async r => ({ status: r.status, cors: r.headers.get('access-control-allow-origin'), json: await r.json() }));

  await test('mock: /__unlock/checkout serves the test checkout page', async () => {
    const r = await fetch(`${base}/__unlock/checkout`);
    const html = await r.text();
    eq(r.status, 200, 'status');
    assert(html.includes('<title>Test checkout</title>'), 'title');
    assert(/href="\/\?unlock=test&session_id=cs_test_paid[A-Za-z0-9]{16}"/.test(html), 'pay link');
    assert(/href="\/\?unlock=test&session_id=cs_test_unpaid[A-Za-z0-9]{16}"/.test(html), 'unpaid link');
  });
  await test('mock: paid test session redeems', async () => {
    const r = await redeem({ session: 'cs_test_paidAbCdEfGh12345678' });
    eq([r.status, r.json.ok, r.json.kind, r.cors], [200, true, 'purchase', `http://localhost:${PORT}`]);
    eq((await redeem({ code: r.json.key })).json.kind, 'key', 'key verifies');
  });
  await test('mock: unpaid and unknown sessions', async () => {
    eq((await redeem({ session: 'cs_test_unpaidAbCdEfGh12345678' })).json.error, 'unpaid');
    eq((await redeem({ session: 'cs_test_otherAbCdEfGh12345678' })).json.error, 'not_found');
  });
  await test('mock: TESTGIFT redeems', async () => {
    const r = await redeem({ code: 'testgift' });
    eq([r.status, r.json.ok, r.json.kind], [200, true, 'gift']);
  });
  await test('mock: static files still served', async () => {
    eq((await fetch(`${base}/index.html`)).status, 200);
  });
} catch (e) {
  failed++; console.log(`FAIL dev server: ${e.message}`);
} finally {
  const exited = new Promise(r => server.once('exit', r));
  if (server.exitCode === null && server.signalCode === null) { server.kill(); await exited; }
}

console.log(failed ? `\n${failed} test(s) failed` : '\nall tests passed');
// exitCode rather than process.exit(): exiting with fetch sockets still open trips a libuv assertion on Windows.
process.exitCode = failed ? 1 : 0;
