# Unlock Worker

This is a small Cloudflare Worker that confirms purchases of the $5 unlock for large downloads on tileableart.com. The site is static and cannot check a Stripe payment by itself, because that needs a secret Stripe key, so the Worker does that one check and hands the buyer a signed unlock key. Keys are signed rather than stored, so there is no database: the Worker checks a key by its signature alone.

The Worker has one endpoint, `POST /redeem`, which takes `{ "session": "cs_..." }` (a Stripe Checkout Session id) or `{ "code": "..." }` (an unlock key or a gift code). `GET /` answers with one line of text, which is handy as a health check.

## 1. Stripe setup

Do all of this in **test mode** first (the "Test mode" / sandbox switch in the Stripe Dashboard). Test mode and live mode have separate products, Payment Links and keys.

1. **Product.** In Product catalog, create a product, for example "Tileable Art unlock", with a one-time price of $5.
2. **Payment Link.** Create a Payment Link for that product. Under **After payment**, choose to redirect customers to your website and enter:

   ```text
   https://tileableart.com/?session_id={CHECKOUT_SESSION_ID}
   ```

   Stripe replaces `{CHECKOUT_SESSION_ID}` with the buyer's Checkout Session id when it redirects them back. Type it exactly, with the curly braces.
3. **Payment Link id.** Open the Payment Link in the Dashboard. Its id starts with `plink_` and appears in the page address (`dashboard.stripe.com/.../payment-links/plink_...`). You need it for `PAYMENT_LINK_ID`, so the Worker only accepts purchases made through this link. The public URL of the link (`https://buy.stripe.com/...`) is what goes into the site config.
4. **Restricted key.** In Developers, API keys, create a **restricted key**. Give it **Read** access to **Checkout Sessions** and nothing else. It starts with `rk_test_` (or `rk_live_` later). This is the Worker's `STRIPE_KEY`. Do not use your full secret key (`sk_live_...`): the Worker only ever reads sessions, and a restricted key limits the damage if it leaks.

## 2. Settings the Worker reads

| Name | Kind | What it is |
| --- | --- | --- |
| `STRIPE_KEY` | secret | The restricted key from step 4. |
| `SIGNING_SECRET` | secret | A long random string (see section 4). At least 16 characters, or the Worker refuses to issue keys. |
| `GIFT_CODES` | secret, optional | Gift codes for friends, separated by commas, spaces or new lines. See section 6. |
| `PAYMENT_LINK_ID` | plain variable, optional | `plink_...`. When set, sessions from any other Payment Link are refused. |
| `ALLOWED_ORIGINS` | plain variable | Sites allowed to call the Worker from a browser, comma-separated. Default `https://tileableart.com,https://www.tileableart.com`. `http://localhost` and `http://127.0.0.1` on any port are always allowed, for testing. |
| `REDEEM_LIMITER` | rate limiting binding, optional | Limits attempts per client IP. Only the CLI route below declares it; without it there is no limit and everything else works the same. |

Secrets are typed into the Cloudflare dashboard or into the CLI's own prompt. Never put them in a file in this repository: the repository is public.

## 3. Deploying the Worker

Pick one of the two routes and stick with it. If you deploy with the CLI, plain variables come from `cloudflare.config.ts` and a later CLI deploy replaces variables you changed in the dashboard. Secrets are not in that file and are kept.

### (a) Dashboard

1. In the Cloudflare dashboard, go to Workers & Pages and create a new Worker from the "Hello World" template. Name it `tileableart-unlock` and deploy it.
2. Open the Worker, choose **Edit code**, replace everything in the editor with the contents of `worker/src/index.js`, and deploy.
3. In the Worker's **Settings**, under **Variables and Secrets**, add:
   - `STRIPE_KEY` as type **Secret**
   - `SIGNING_SECRET` as type **Secret**
   - `GIFT_CODES` as type **Secret** (optional)
   - `PAYMENT_LINK_ID` as type **Text** (optional)
   - `ALLOWED_ORIGINS` as type **Text** (optional; the default covers tileableart.com)
4. Note the Worker's URL, for example `https://tileableart-unlock.YOUR-SUBDOMAIN.workers.dev`.

After a code change, paste the new `src/index.js` again.

### (b) Cloudflare CLI (`cf`)

Cloudflare now recommends its `cf` CLI for new Worker projects, configured by `cloudflare.config.ts` (already in this folder). `cf` is in beta, so check `cf --help` if a command below has changed. It needs Node.js 22.18 or later.

**This route was written from Cloudflare's documentation and has not been run.** `cf deploy --dry-run` below will tell you whether `cloudflare.config.ts` needs adjusting. Route (a) needs no tooling and is the safer first choice.

Install `cf` once:

```powershell
npm install --global cf
```

`cloudflare.config.ts` imports `cf/config`, and the `cf` docs say the project must have `cf` as a development dependency and a `package.json` with `"type": "module"`. The repository does not include those, so create them locally in `worker/` (keep `worker/node_modules/` out of git; `package.json` and the lock file can be committed or ignored, as you prefer):

```powershell
cd worker
```

```powershell
npm init -y
```

```powershell
npm pkg set type=module
```

```powershell
npm install --save-dev cf
```

Sign in (`cf` keeps its own login and does not reuse a Wrangler login):

```powershell
cf auth login
```

Check that the project builds, without sending anything to Cloudflare:

```powershell
cf deploy --dry-run
```

If you want `PAYMENT_LINK_ID`, uncomment it in `cloudflare.config.ts` and fill in your `plink_...` id first. The rate limiter's `namespace` (`7301`) must be unique among the rate limiters in your account; change it if another Worker already uses it.

Deploy:

```powershell
cf deploy
```

Then set the secrets. Each command asks for the secret type (choose secret text) and then the value, which is masked as you type:

```powershell
cf workers secrets update STRIPE_KEY --worker tileableart-unlock
```

```powershell
cf workers secrets update SIGNING_SECRET --worker tileableart-unlock
```

```powershell
cf workers secrets update GIFT_CODES --worker tileableart-unlock
```

Until both `STRIPE_KEY` and `SIGNING_SECRET` are set, `/redeem` answers HTTP 500 with `"error": "config"`.

To see the Worker's logs (for example the hints it prints when the Stripe key is wrong), turn on Workers Logs for the Worker in the dashboard, then:

```powershell
cf observability tail --worker tileableart-unlock
```

Commands and config come from these Cloudflare docs pages: [First Worker](https://developers.cloudflare.com/cf/get-started/first-worker/), [cloudflare.config.ts](https://developers.cloudflare.com/cf/projects/cloudflare-config/), [Config explorer](https://developers.cloudflare.com/cf/projects/config-explorer/) (rate limit binding), [Wrangler to cf reference](https://developers.cloudflare.com/cf/wrangler/reference/) (secrets, tail), [Develop, build, and deploy](https://developers.cloudflare.com/cf/projects/) (`--dry-run`), and [Rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).

## 4. Generating a signing secret

This PowerShell line makes a random 32-byte secret and puts it on the clipboard, so you can paste it into the dashboard or the `cf` prompt without it appearing on screen:

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b) | Set-Clipboard
```

You do not need to keep a copy. The Worker holds it, and you would only ever replace it (section 8), never re-enter it.

## 5. Connecting the site

In `app/js/config.js`, set:

- `unlock.checkoutUrl` to the Payment Link URL (`https://buy.stripe.com/...`)
- `unlock.apiUrl` to the Worker's URL (`https://tileableart-unlock.YOUR-SUBDOMAIN.workers.dev`)

While either is empty, the site locks nothing and every size downloads freely. Push the change to publish it.

## 6. Gift codes

`GIFT_CODES` holds one or more codes, for example `YOUR-GIFT-CODE` or `CODE-ONE, CODE-TWO`. Matching ignores case and surrounding spaces. Each time someone enters a gift code, they get a fresh unlock key of their own.

To change the codes, set `GIFT_CODES` again, in the dashboard (Settings, Variables and Secrets) or with:

```powershell
cf workers secrets update GIFT_CODES --worker tileableart-unlock
```

To stop all gift redemptions, delete the secret:

```powershell
cf workers secrets delete GIFT_CODES --worker tileableart-unlock
```

No change to the site is needed. Changing or deleting a code stops new redemptions of the old code right away. It does not take back keys already issued from it: those keys keep working, because they are checked by signature only. The only way to cancel issued keys is to rotate `SIGNING_SECRET`, which cancels every key, including paid ones (section 8).

## 7. Testing

**Locally, no Stripe or Cloudflare needed.** Run the dev server from the repository root:

```powershell
node app/dev/serve.mjs
```

Open `http://localhost:8124/?unlock=test`. In this mode the site uses a local mock of the Worker (`app/dev/unlock-mock.mjs`) that runs the real Worker code with a fake Stripe and a throwaway signing secret. Buying goes to a "Test checkout" page with **Pay (test)** and **Leave unpaid** links. The gift code `TESTGIFT` works. Keys from the mock are not valid on the real Worker.

**Against the real Worker, Stripe test mode.** With the test-mode Payment Link, test restricted key and test `PAYMENT_LINK_ID` in place:

1. Check the Worker answers: open its URL in a browser; you should see one line of text.
2. Buy through the test Payment Link with card `4242 4242 4242 4242`, any future expiry date and any CVC. You should come back to the site with the unlock applied.
3. Reload the return page: you should get the same key again.
4. Enter the key on the site in another browser: it should unlock there too.
5. Try a gift code.

**Going live.** Create the live product and Payment Link (or copy the test ones to live mode) with the same redirect URL, create a live restricted key, then update `STRIPE_KEY`, `PAYMENT_LINK_ID` and `unlock.checkoutUrl` to the live values. A test-mode key cannot read live sessions: Stripe answers "not found", and buyers see that their payment was not found. Keys issued during testing stay valid; if you do not want that, rotate `SIGNING_SECRET` once just before going live.

## 8. Lost keys and rotating the signing secret

**A buyer lost their key.** A purchase always produces the same key, so you can recreate it. Find the payment in the Stripe Dashboard and its Checkout Session id (it starts `cs_live_`; look in the payment's event log for the `checkout.session.completed` event). Then either send the buyer this link, which unlocks their browser the same way the original redirect did:

```text
https://tileableart.com/?session_id=cs_live_...
```

or fetch the key yourself and send it to them:

```powershell
Invoke-RestMethod -Method Post -Uri https://tileableart-unlock.YOUR-SUBDOMAIN.workers.dev/redeem -ContentType 'application/json' -Body '{"session":"cs_live_..."}'
```

If you cannot find the session, you can redeem a gift code the same way (`-Body '{"code":"YOUR-GIFT-CODE"}'`) and send them the key that comes back.

**Rotating `SIGNING_SECRET`.** Set a new value the same way you set the first one. Every key ever issued, paid or gift, stops working at once. Buyers can recover by opening their `?session_id=` link again (or you can do it for them as above), because the same session yields a new key under the new secret. Only do this if the secret has leaked.

## 9. Tests

From the repository root:

```powershell
node worker/test.mjs
```

It calls the Worker code directly with a stub Stripe, then starts the dev server on port 8137 to check the mock, and stops it again. It needs no network access and no credentials. It prints one line per test and exits non-zero if any test fails.
