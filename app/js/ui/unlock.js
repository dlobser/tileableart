/* Tileable Art: the one-time unlock for downloads above the free size.
 *
 * Downloads up to CONFIG.unlock.freeMaxSize are free. Larger ones need an unlock key. A visitor gets one by paying
 * once through the Stripe Payment Link (CONFIG.unlock.checkoutUrl), or by entering a key or a gift code. Keys are
 * issued and checked by a small Worker (CONFIG.unlock.apiUrl, source and setup in /worker); this page only keeps
 * the key it was given, in localStorage. While either address is empty nothing is locked.
 *
 * It is a courtesy lock, not copy protection: every texture is drawn in the visitor's own browser.
 *
 * To see it without Stripe, run the dev server and open  http://localhost:8124/?unlock=test
 * (a pretend checkout where no money moves; the gift code there is TESTGIFT).
 */
import { el, toast } from './dom.js';

const STORE = 'ta-unlock';
const SESSION_RE = /^cs_(live|test)_[A-Za-z0-9]{8,250}$/;
const KEY_RE = /^TA-[0-9A-Z]{5}(?:-[0-9A-Z]{5}){3}$/;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

const MESSAGES = {
  invalid: 'That key or code was not recognised. Check it for typos and try again.',
  unpaid: 'Stripe has not marked this payment as complete yet. Some payment methods take a minute: try again shortly.',
  not_found: 'Stripe could not find that checkout. If you have paid, try again in a moment.',
  wrong_product: 'That payment was for something else, so it cannot unlock Tileable Art.',
  rate_limited: 'Too many tries in a short time. Wait a minute and try again.',
  network: 'The unlock service could not be reached. Check your connection and try again.',
  server: 'Something went wrong on our side. Try again in a minute.',
};

export class Unlock {
  constructor(config) {
    const cfg = config.unlock || {};
    this.test = LOCAL && new URLSearchParams(location.search).get('unlock') === 'test';
    this.price = cfg.price || '$5';
    this.freeMaxSize = cfg.freeMaxSize || 512;
    this.checkoutUrl = this.test ? '/__unlock/checkout' : String(cfg.checkoutUrl || '').trim();
    this.apiUrl = (this.test ? '/__unlock' : String(cfg.apiUrl || '').trim()).replace(/\/+$/, '');
    this.contact = String(config.contactEmail || '').trim();
    this.storeKey = this.test ? STORE + '-test' : STORE;
    this.key = '';
    this.state = '';              // '' | 'confirming' | 'failed'  (a purchase being confirmed)
    this.pending = null;          // checkout session waiting to be confirmed
    this.failure = '';
    this.listeners = new Set();
    this.dialog = null;
    this._read();

    // The pricing sentences in the page only apply while the unlock is switched on.
    document.documentElement.classList.toggle('paid', this.active);
    document.documentElement.classList.toggle('free', !this.active);
    for (const n of document.querySelectorAll('[data-price]')) n.textContent = this.price;

    // The checkout opens in its own tab, so the texture being worked on stays put. That tab stores the key and
    // this one hears about it here.
    window.addEventListener('storage', (e) => {
      if (e.key !== this.storeKey) return;
      const before = this.unlocked;
      this._read();
      this._changed();
      if (!before && this.unlocked) toast('Unlocked. Thank you!', 3600);
    });
  }

  /** The paid unlock is switched on (both addresses are set). */
  get active() { return !!(this.checkoutUrl && this.apiUrl); }
  get unlocked() { return !!this.key; }
  /** Largest download allowed right now. */
  get maxSize() { return !this.active || this.unlocked ? Infinity : this.freeMaxSize; }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  _changed() {
    for (const fn of this.listeners) { try { fn(this); } catch (e) { console.error(e); } }
    if (this.dialog && this.dialog.open) this._render();
  }

  _read() {
    let key = '';
    try {
      const saved = JSON.parse(localStorage.getItem(this.storeKey) || 'null');
      if (saved && typeof saved.key === 'string' && KEY_RE.test(saved.key)) key = saved.key;
    } catch { /* private mode, or a damaged entry */ }
    this.key = key;
  }

  _store(key) {
    this.key = key;
    try { localStorage.setItem(this.storeKey, JSON.stringify({ key, at: Date.now() })); }
    catch { /* private mode: unlocked until this page is closed */ }
    this._changed();
  }

  /** Finish a purchase when the visitor has just come back from the checkout (…?session_id=cs_…). */
  async init() {
    if (!this.active) return;
    const url = new URL(location.href);
    const session = url.searchParams.get('session_id');
    if (session === null) return;
    url.searchParams.delete('session_id');
    try { history.replaceState(history.state, '', url.pathname + url.search + url.hash); } catch { /* file: pages */ }
    if (!SESSION_RE.test(session)) return;
    this.pending = session;
    await this._confirm();
  }

  async _confirm() {
    this.state = 'confirming';
    this.showDialog();
    const r = await this._call({ session: this.pending });
    if (r.ok) {
      this.pending = null;
      this.state = '';
      this._store(r.key);
    } else {
      this.state = 'failed';
      this.failure = r.error;
      this._render();
    }
  }

  /** Ask the unlock service. Resolves to { ok: true, key } or { ok: false, error }. */
  async _call(body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch(this.apiUrl + '/redeem', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal,
      });
      let data = null;
      try { data = await res.json(); } catch { /* not JSON: treated as a server fault below */ }
      if (data && data.ok === true && typeof data.key === 'string' && KEY_RE.test(data.key)) return { ok: true, key: data.key };
      return { ok: false, error: (data && typeof data.error === 'string' && data.error) || 'server' };
    } catch {
      return { ok: false, error: 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------------ the dialog
  showDialog() {
    if (!this.dialog) {
      this.body = el('div');
      this.dialog = el('dialog', { class: 'modal', 'aria-labelledby': 'unlock-title' }, this.body);
      this.dialog.addEventListener('click', (e) => { if (e.target === this.dialog) this.dialog.close(); });
      document.body.appendChild(this.dialog);
    }
    this._render();
    if (!this.dialog.open) this.dialog.showModal();
  }

  _render() {
    const view = this.state === 'confirming' ? this._confirming()
      : this.state === 'failed' ? this._failed()
        : this.unlocked ? this._thanks() : this._offer();
    this.body.replaceChildren(...view.filter(Boolean));
  }

  _close(label = 'Close', primary = false) {
    return el('button', { type: 'button', class: primary ? 'btn primary' : 'btn', text: label, onclick: () => this.dialog.close() });
  }

  _contactLine() {
    if (!this.contact) return null;
    return el('p', { class: 'modal-small' }, 'Stuck? Write to ', el('a', { href: 'mailto:' + this.contact, text: this.contact }), '.');
  }

  _offer() {
    const free = this.freeMaxSize;
    const status = el('p', { class: 'modal-status', role: 'status', hidden: true });
    const say = (text) => { status.textContent = text; status.hidden = !text; };

    const buy = el('a', { class: 'btn primary', href: this.checkoutUrl, target: '_blank', rel: 'noopener', text: `Unlock for ${this.price}` });
    buy.addEventListener('click', () => say('The checkout opened in a new tab. This page unlocks by itself as soon as the payment goes through.'));

    const input = el('input', {
      class: 'modal-input', type: 'text', id: 'unlock-code', name: 'code', autocomplete: 'off', spellcheck: 'false',
      autocapitalize: 'characters', maxlength: '64', placeholder: 'TA-XXXXX-XXXXX-XXXXX-XXXXX',
    });
    const apply = el('button', { type: 'submit', class: 'btn', text: 'Apply' });
    const form = el('form', { class: 'modal-form' },
      el('label', { for: 'unlock-code', text: 'Have a key or a gift code?' }),
      el('div', { class: 'modal-row' }, input, apply));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = input.value.trim();
      if (!code) { input.focus(); return; }
      apply.disabled = true;
      say('Checking…');
      const r = await this._call({ code });
      apply.disabled = false;
      if (r.ok) this._store(r.key);               // the dialog redraws itself as unlocked
      else say(MESSAGES[r.error] || MESSAGES.server);
    });

    return [
      el('div', { class: 'modal-mark', 'aria-hidden': 'true', text: '1K to 8K' }),
      el('h3', { id: 'unlock-title', text: 'Unlock full resolution' }),
      el('p', { text: `Downloads at ${free} px and below are free. One payment of ${this.price} unlocks every larger size, up to 8K, with all the maps and formats. No account and no subscription.` }),
      el('div', { class: 'modal-actions' }, buy, this._close(`Stay at ${free} px`)),
      status,
      form,
      el('p', { class: 'modal-small', text: 'Payment is handled by Stripe. This site never sees your card.' }),
      this.test ? el('p', { class: 'modal-small', text: 'Test mode: the checkout is a pretend one and no money moves.' }) : null,
    ];
  }

  _confirming() {
    return [
      el('div', { class: 'modal-mark', 'aria-hidden': 'true', text: 'One moment' }),
      el('h3', { id: 'unlock-title', text: 'Confirming your payment…' }),
      el('p', { role: 'status', text: 'Checking with Stripe. This takes a second or two.' }),
    ];
  }

  _failed() {
    const retry = el('button', { type: 'button', class: 'btn primary', text: 'Try again', onclick: () => this._confirm() });
    const useKey = el('button', { type: 'button', class: 'link', text: 'Enter a key instead', onclick: () => { this.state = ''; this._render(); } });
    return [
      el('div', { class: 'modal-mark', 'aria-hidden': 'true', text: 'Not unlocked yet' }),
      el('h3', { id: 'unlock-title', text: 'The payment could not be confirmed' }),
      el('p', { role: 'status', text: MESSAGES[this.failure] || MESSAGES.server }),
      el('div', { class: 'modal-actions' }, retry, this._close()),
      el('p', { class: 'modal-small' }, useKey),
      this._contactLine(),
    ];
  }

  _thanks() {
    const code = el('code', { class: 'modal-key', text: this.key });
    const copy = el('button', { type: 'button', class: 'btn', text: 'Copy the key' });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.key);
        copy.textContent = 'Copied';
      } catch {
        // no clipboard access: select it so it can be copied by hand
        const range = document.createRange();
        range.selectNodeContents(code);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    });
    return [
      el('div', { class: 'modal-mark ok', 'aria-hidden': 'true', text: 'Unlocked' }),
      el('h3', { id: 'unlock-title', text: 'Thank you. Every size is unlocked.' }),
      el('p', { text: 'This browser can now download at any size up to 8K. If you had a texture open in another tab, it is unlocked there too.' }),
      code,
      el('p', { class: 'modal-small', text: 'Keep this key somewhere safe. Enter it on another browser or device, or after clearing your browser data, to unlock again.' }),
      el('div', { class: 'modal-actions' }, this._close('Done', true), copy),
      this._contactLine(),
    ];
  }
}
