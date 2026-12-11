// Small DOM helpers for a compact control panel. Every control is bound via get/set
// closures and exposes refresh() so it can re-read its value after external changes.

export function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
}

export function section(parent, title, open = true) {
  const body = h('div', { class: 'sec-body' });
  const head = h('div', { class: 'sec-head' }, h('span', { class: 'caret' }, '▾'), title);
  const sec = h('div', { class: 'sec' + (open ? '' : ' closed') }, head, body);
  head.addEventListener('click', () => sec.classList.toggle('closed'));
  parent.append(sec);
  return body;
}

function fmt(v, step) {
  if (Math.abs(v) >= 10000) return String(Math.round(v));
  if (step < 0.001 && v !== 0 && Math.abs(v) < 0.01) return Number(v).toPrecision(2);
  const d = step >= 1 ? 0 : Math.min(3, Math.ceil(-Math.log10(step)));
  return Number(v).toFixed(d);
}

// opts: {min,max,step,log,int,title}
export function slider(parent, label, opts, get, set) {
  const { min, max, log } = opts;
  const step = opts.step || (opts.int ? 1 : 0.01);
  const R = 1000;
  const toPos = (v) => log ? R * Math.log(Math.max(v, min) / min) / Math.log(max / min) : v;
  const fromPos = (p) => log ? min * Math.pow(max / min, p / R) : p;
  const range = h('input', { type: 'range', min: log ? 0 : min, max: log ? R : max, step: log ? 1 : step });
  const num = h('input', { type: 'number', step: opts.int ? 1 : 'any', class: 'num' });
  const row = h('div', { class: 'row', title: opts.title || '' }, h('span', { class: 'lbl' }, label), range, num);
  const clean = (v) => { v = Math.max(opts.hardMin ?? min, Math.min(opts.hardMax ?? max, v)); return opts.int ? Math.round(v) : v; };
  range.addEventListener('input', () => { const v = clean(fromPos(+range.value)); num.value = fmt(v, step); set(v); });
  num.addEventListener('change', () => { const v = clean(+num.value); if (!Number.isFinite(v)) return; range.value = toPos(v); num.value = fmt(v, step); set(v); });
  parent.append(row);
  const c = { el: row, refresh() { const v = get(); const mixed = v === undefined; range.value = toPos(mixed ? min : v); num.value = mixed ? '' : fmt(v, step); row.classList.toggle('mixed', !!c.mixed?.()); } };
  c.refresh();
  return c;
}

export function select(parent, label, options, get, set) {
  const sel = h('select', {}, options.map((o) => h('option', { value: Array.isArray(o) ? o[0] : o }, Array.isArray(o) ? o[1] : o)));
  sel.addEventListener('change', () => set(sel.value));
  const row = h('label', { class: 'row' }, h('span', { class: 'lbl' }, label), sel);
  parent.append(row);
  const c = { el: row, sel, refresh() { sel.value = get(); } };
  c.refresh();
  return c;
}

export function color(parent, label, get, set) {
  const inp = h('input', { type: 'color' });
  inp.addEventListener('input', () => set(inp.value));
  const row = h('label', { class: 'row' }, h('span', { class: 'lbl' }, label), inp);
  parent.append(row);
  const c = { el: row, refresh() { inp.value = get(); } };
  c.refresh();
  return c;
}

export function checkbox(parent, label, get, set) {
  const inp = h('input', { type: 'checkbox' });
  inp.addEventListener('change', () => set(inp.checked));
  const row = h('label', { class: 'row' }, h('span', { class: 'lbl' }, label), inp);
  parent.append(row);
  const c = { el: row, refresh() { inp.checked = !!get(); } };
  c.refresh();
  return c;
}

export function buttons(parent, defs) {
  const row = h('div', { class: 'btns' }, defs.map(([txt, fn, title]) => h('button', { onclick: fn, title: title || '' }, txt)));
  parent.append(row);
  return row;
}
