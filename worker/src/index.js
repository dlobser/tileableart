/* Tileable Art unlock Worker.
 * POST /redeem {session} confirms a Stripe Checkout Session; POST /redeem {code} checks an unlock key or a gift code.
 * Keys are signed, not stored, so there is no database: anyone holding a valid key has the unlock.
 */

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32
const DEFAULT_ORIGINS = 'https://tileableart.com,https://www.tileableart.com';
const SESSION_RE = /^cs_(live|test)_[A-Za-z0-9]{8,250}$/;
const KIND_PURCHASE = 1, KIND_GIFT = 2;
const MAC_LABEL = 'ta-unlock-v1';
const enc = new TextEncoder();

// ---------- small helpers ----------

const sha256 = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));

// Compare without an early exit so the time taken does not reveal how many bytes matched.
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function mac(secret, payload) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const msg = new Uint8Array([...enc.encode(MAC_LABEL), ...payload]);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, msg)).slice(0, 7);
}

// 12 bytes = 96 bits; base32 needs 100, so 4 zero bits pad the end.
function toBase32(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function fromBase32(text) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of text) {
    value = ((value << 5) | ALPHABET.indexOf(ch)) & 0xffff; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  // Non-zero padding would let two different texts mean the same key.
  if (value & ((1 << bits) - 1)) return null;
  return new Uint8Array(out);
}

function formatKey(bytes) {
  return 'TA-' + toBase32(bytes).match(/.{5}/g).join('-');
}

async function mintKey(kind, nonce, secret) {
  const payload = new Uint8Array([kind, ...nonce]);
  return formatKey(new Uint8Array([...payload, ...(await mac(secret, payload))]));
}

// Forgiving reader: case, spaces, dashes and O/I/L look-alikes are all accepted.
function parseKey(text) {
  const s = text.toUpperCase().replace(/[\s-]+/g, '');
  if (!/^TA[0-9A-Z]{20}$/.test(s)) return null;
  const body = s.slice(2).replace(/O/g, '0').replace(/[IL]/g, '1');
  if (/[^0-9A-HJKMNP-TV-Z]/.test(body)) return null;
  const bytes = fromBase32(body);
  return bytes && bytes.length === 12 ? bytes : null;
}

async function verifyKey(bytes, secret) {
  if (bytes[0] !== KIND_PURCHASE && bytes[0] !== KIND_GIFT) return false;
  return sameBytes(bytes.slice(5), await mac(secret, bytes.slice(0, 5)));
}

// ---------- HTTP ----------

function originAllowed(origin, env) {
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim()).includes(origin);
}

function reply(body, status, cors, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors, ...extra },
  });
}

async function redeemSession(id, env, fetchFn, cors) {
  if (!SESSION_RE.test(id)) return reply({ ok: false, error: 'bad_request' }, 400, cors);
  if (!env.STRIPE_KEY) {
    console.error('STRIPE_KEY is not set. Add it as a secret on this Worker.');
    return reply({ ok: false, error: 'config' }, 500, cors);
  }
  let res;
  try {
    res = await fetchFn(`https://api.stripe.com/v1/checkout/sessions/${id}`, {
      headers: { Authorization: `Bearer ${env.STRIPE_KEY}` },
    });
  } catch (e) {
    console.error('Could not reach Stripe:', String(e));
    return reply({ ok: false, error: 'stripe' }, 500, cors);
  }
  if (res.status === 404) return reply({ ok: false, error: 'not_found' }, 200, cors);
  if (res.status === 401 || res.status === 403) {
    console.error(`Stripe refused STRIPE_KEY (HTTP ${res.status}). Use a restricted key with Read access to Checkout Sessions, from the same mode (test or live) as the payment link.`);
    return reply({ ok: false, error: 'config' }, 500, cors);
  }
  if (!res.ok) {
    const detail = await res.json().then(j => j?.error?.message, () => '');
    console.error(`Stripe answered HTTP ${res.status} for a session lookup: ${detail || 'no message'}`);
    return reply({ ok: false, error: 'stripe' }, 500, cors);
  }
  const session = await res.json();
  if (env.PAYMENT_LINK_ID && session.payment_link !== env.PAYMENT_LINK_ID) {
    return reply({ ok: false, error: 'wrong_product' }, 200, cors);
  }
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') {
    return reply({ ok: false, error: 'unpaid' }, 200, cors);
  }
  // Nonce from the session id: reloading the return page gives the buyer the same key, not a new one.
  const nonce = (await sha256(id)).slice(0, 4);
  return reply({ ok: true, key: await mintKey(KIND_PURCHASE, nonce, env.SIGNING_SECRET), kind: 'purchase' }, 200, cors);
}

async function redeemCode(raw, env, cors) {
  const code = raw.trim().toUpperCase();
  if (!code || code.length > 200) return reply({ ok: false, error: 'bad_request' }, 400, cors);

  const keyBytes = parseKey(code);
  if (keyBytes && await verifyKey(keyBytes, env.SIGNING_SECRET)) {
    return reply({ ok: true, key: formatKey(keyBytes), kind: 'key' }, 200, cors);
  }

  // Not a valid key (even if it is shaped like one), so it may be a gift code.
  // Compare digests of every configured code, without stopping at the first match.
  const gifts = (env.GIFT_CODES || '').split(/[\s,]+/).filter(Boolean);
  const want = await sha256(code);
  let match = false;
  for (const g of gifts) match = sameBytes(want, await sha256(g.toUpperCase())) || match;
  if (!match) return reply({ ok: false, error: 'invalid' }, 200, cors);
  const nonce = crypto.getRandomValues(new Uint8Array(4));
  return reply({ ok: true, key: await mintKey(KIND_GIFT, nonce, env.SIGNING_SECRET), kind: 'gift' }, 200, cors);
}

export async function handle(request, env = {}, deps = {}) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  const cors = { Vary: 'Origin' };
  if (origin) {
    if (!originAllowed(origin, env)) return reply({ ok: false, error: 'forbidden_origin' }, 403, cors);
    cors['Access-Control-Allow-Origin'] = origin;
  }

  if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
    return new Response('Tileable Art unlock service: POST /redeem with {"session"} or {"code"}.\n', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...cors },
    });
  }
  if (url.pathname !== '/redeem') return reply({ ok: false, error: 'no_route' }, 404, cors);
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { ...cors, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' },
    });
  }
  if (request.method !== 'POST') return reply({ ok: false, error: 'method_not_allowed' }, 405, cors, { Allow: 'POST, OPTIONS' });

  // Optional binding; without it there is simply no limit.
  if (env.REDEEM_LIMITER?.limit) {
    const { success } = await env.REDEEM_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!success) return reply({ ok: false, error: 'rate_limited' }, 429, cors, { 'Retry-After': '60' });
  }

  if (!env.SIGNING_SECRET || env.SIGNING_SECRET.length < 16) {
    console.error('SIGNING_SECRET is missing or shorter than 16 characters; refusing to issue keys.');
    return reply({ ok: false, error: 'config' }, 500, cors);
  }

  let body;
  try {
    const text = await request.text();
    if (text.length > 2000) throw new Error('too long');
    body = JSON.parse(text);
  } catch {
    return reply({ ok: false, error: 'bad_request' }, 400, cors);
  }
  if (typeof body?.session === 'string') return redeemSession(body.session, env, deps.fetch || ((...a) => fetch(...a)), cors);
  if (typeof body?.code === 'string') return redeemCode(body.code, env, cors);
  return reply({ ok: false, error: 'bad_request' }, 400, cors);
}

export default { fetch: (request, env) => handle(request, env) };
