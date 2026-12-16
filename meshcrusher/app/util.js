// Small DOM + status helpers shared by every app module. No three.js here.

export const $ = (sel, root = document) => root.querySelector(sel);

/** el('div', { class: 'x', onclick: fn, title: 't' }, [children | 'text']) */
export function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  if (tag === 'button' && !(attrs && attrs.type)) e.type = 'button'; // never submit forms by accident
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), guard(v));
    else if (k === 'text') e.textContent = v;
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of [].concat(children)) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

// ---- status strip + log --------------------------------------------------------------------

const logEntries = [];
let statusEl = null, logEl = null, countEl = null;
let errorCount = 0;

export function initStatus() {
  statusEl = document.getElementById('status-text');
  logEl = document.getElementById('log');
  countEl = document.getElementById('log-count');
  const toggle = document.getElementById('log-toggle');
  if (toggle && logEl) {
    toggle.addEventListener('click', () => {
      logEl.classList.toggle('open');
      if (logEl.classList.contains('open')) { errorCount = 0; updateCount(); logEl.scrollTop = logEl.scrollHeight; }
    });
  }
  window.addEventListener('error', (e) => log('Uncaught: ' + (e.message || e.error), 'error'));
  window.addEventListener('unhandledrejection', (e) => log('Unhandled: ' + ((e.reason && e.reason.message) || e.reason), 'error'));
}

function updateCount() {
  if (!countEl) return;
  countEl.textContent = errorCount ? String(errorCount) : '';
  countEl.style.display = errorCount ? '' : 'none';
}

/** level: 'info' | 'warn' | 'error' | 'ok' */
export function log(msg, level = 'info') {
  const text = String(msg);
  const time = new Date().toLocaleTimeString();
  logEntries.push({ time, text, level });
  if (logEntries.length > 500) logEntries.shift();
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)('[meshcrusher]', text);
  if (logEl) {
    logEl.append(el('div', { class: 'log-' + level }, [el('span', { class: 'log-time', text: time }), ' ', text]));
    while (logEl.childNodes.length > 500) logEl.firstChild.remove();
    logEl.scrollTop = logEl.scrollHeight;
  }
  if (level === 'error' || level === 'warn') {
    if (!logEl || !logEl.classList.contains('open')) { if (level === 'error') errorCount++; updateCount(); }
    setStatus(text, level);
  }
}

export function setStatus(msg, level = 'info') {
  if (!statusEl) return;
  statusEl.textContent = String(msg);
  statusEl.className = 'status-' + level;
}

/** Wrap an event handler (sync or async) so a throw lands in the status strip. */
export function guard(fn, label = '') {
  return function guarded(...args) {
    try {
      const r = fn.apply(this, args);
      if (r && typeof r.then === 'function') r.catch((e) => reportError(e, label));
      return r;
    } catch (e) {
      reportError(e, label);
      return undefined;
    }
  };
}

export function reportError(e, label = '') {
  const msg = (label ? label + ': ' : '') + ((e && e.message) || String(e));
  log(msg, 'error');
  if (e && e.stack) console.error(e.stack);
}

// ---- misc ----------------------------------------------------------------------------------

export function debounce(fn, ms) {
  let t = null;
  const d = (...args) => { clearTimeout(t); t = setTimeout(() => { t = null; fn(...args); }, ms); };
  d.cancel = () => { clearTimeout(t); t = null; };
  d.flush = (...args) => { clearTimeout(t); t = null; fn(...args); };
  return d;
}

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const clone = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
export const round = (v, d = 4) => { const k = Math.pow(10, d); return Math.round(v * k) / k; };

export function downloadBlob(data, filename, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function sanitizeName(s) {
  return String(s || '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 100) || 'thing';
}

/** True when keyboard focus is in a text-ish control (so global shortcuts should not fire). */
export function isTyping(e) {
  const t = (e && e.target) || document.activeElement;
  if (!t || !t.tagName) return false;
  const tag = t.tagName.toLowerCase();
  if (tag === 'textarea' || tag === 'select' || t.isContentEditable) return true;
  if (tag === 'input') {
    const type = (t.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'range', 'color'].includes(type);
  }
  return false;
}

/** Optional module loader: never throws, logs once (to the console only when quiet). */
const modCache = new Map();
export function loadOptional(path, label = path, { quiet = false } = {}) {
  if (!modCache.has(path)) {
    modCache.set(path, import(path).then(
      (m) => m,
      (e) => {
        if (quiet) console.info('[meshcrusher]', `${label} unavailable: ${e.message || e}`);
        else log(`${label} unavailable: ${e.message || e}`, 'warn');
        return null;
      },
    ));
  }
  return modCache.get(path);
}
