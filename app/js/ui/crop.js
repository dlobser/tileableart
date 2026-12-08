/* Tileable Art: the crop box over the dropped image.
 *
 * Shows the whole picture with a rectangle that can be moved and resized; the part inside it is what the
 * techniques work from. Every change is reported straight away, so the texture follows the drag, and the box
 * stays where it is afterwards: the crop can be changed again at any time.
 */
import { el, debounce } from './dom.js';
import { clamp } from '../engine/util.js';

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const WHOLE = { x: 0, y: 0, w: 1, h: 1 };

export class CropEditor {
  /**
   * @param {HTMLElement} root
   * @param {{ onChange: (rect: { x: number, y: number, w: number, h: number }, opts: { interactive: boolean }) => void }} opts
   */
  constructor(root, opts) {
    this.root = root;
    this.onChange = opts.onChange;
    this.rect = { ...WHOLE };       // in fractions of the whole picture
    this.W = 1;                     // size of the whole picture in its own pixels
    this.H = 1;
    this.square = false;
    this.imageId = -1;
    this._raf = 0;

    this.canvas = el('canvas', { class: 'crop-img', 'aria-hidden': 'true' });
    this.shade = el('div', { class: 'crop-shade' });
    this.box = el('div', {
      class: 'crop-box', tabIndex: 0, role: 'group',
      'aria-label': 'Crop area. Drag it to move, drag an edge or corner to resize, or use the arrow keys (hold Shift to resize).',
    }, HANDLES.map(h => el('i', { class: 'crop-h', dataset: { h } })));
    this.frame = el('div', { class: 'crop-frame' }, this.canvas, el('div', { class: 'crop-dim' }, this.shade), this.box);
    this.squareBtn = el('button', { type: 'button', class: 'btn', text: 'Square', 'aria-pressed': 'false', title: 'Keep the crop square' });
    this.wholeBtn = el('button', { type: 'button', class: 'btn', text: 'Whole image', title: 'Use the whole image again' });
    root.append(this.frame, el('div', { class: 'row crop-tools' }, this.squareBtn, this.wholeBtn));

    this.frame.addEventListener('pointerdown', (e) => this._down(e));
    this.box.addEventListener('keydown', (e) => this._key(e));
    this.box.addEventListener('dblclick', () => this._set({ ...WHOLE }, false));
    this.wholeBtn.addEventListener('click', () => this._set({ ...WHOLE }, false));
    this.squareBtn.addEventListener('click', () => {
      this.square = !this.square;
      this.squareBtn.setAttribute('aria-pressed', String(this.square));
      if (this.square) this._set(this._squared(this.rect), false);
    });
    this._settle = debounce(() => this.onChange({ ...this.rect }, { interactive: false }), 300);
    if ('ResizeObserver' in window) new ResizeObserver(() => this._fit()).observe(root);
  }

  /** Follow the source image: pick up a new picture, leave a crop that is being edited alone. */
  sync(source) {
    if (!source.has || !source.preview) { this.imageId = -1; return; }
    if (source.imageId === this.imageId) return;
    this.imageId = source.imageId;
    const pv = source.preview;
    this.canvas.width = pv.width;
    this.canvas.height = pv.height;
    this.canvas.getContext('2d').drawImage(pv, 0, 0);
    this.W = source.fullWidth;
    this.H = source.fullHeight;
    this.rect = { ...source.crop };
    this.square = false;
    this.squareBtn.setAttribute('aria-pressed', 'false');
    this._fit();
    this._paint();
  }

  /** Size the picture to the room there is, keeping its shape. */
  _fit() {
    const room = this.root.clientWidth - 12;          // the handles overhang the picture a little
    if (room <= 0) return;                            // hidden: fitted when it is shown
    const tall = Math.max(120, Math.min(240, window.innerHeight * 0.26));
    const k = Math.min(room / this.W, tall / this.H);
    this.frame.style.width = Math.max(24, Math.round(this.W * k)) + 'px';
    this.frame.style.height = Math.max(24, Math.round(this.H * k)) + 'px';
  }

  _paint() {
    const r = this.rect, pct = (v) => (v * 100).toFixed(3) + '%';
    for (const n of [this.box, this.shade]) {
      n.style.left = pct(r.x);
      n.style.top = pct(r.y);
      n.style.width = pct(r.w);
      n.style.height = pct(r.h);
    }
    this.wholeBtn.disabled = r.x <= 0 && r.y <= 0 && r.w >= 1 && r.h >= 1;
  }

  /** Smallest crop, in fractions: big enough to grab, and at least 16 pixels of the picture. */
  _min() {
    return [Math.min(1, Math.max(0.05, 16 / this.W)), Math.min(1, Math.max(0.05, 16 / this.H))];
  }

  _set(rect, interactive) {
    this.rect = rect;
    this._paint();
    if (interactive) {
      if (!this._raf) this._raf = requestAnimationFrame(() => { this._raf = 0; this.onChange({ ...this.rect }, { interactive: true }); });
    } else {
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      this.onChange({ ...this.rect }, { interactive: false });
    }
  }

  /** The largest square (in picture pixels) inside a rectangle, centred on it. */
  _squared(r) {
    const a = this.W / this.H;                        // a square of width s is s * a tall, in fractions
    const s = Math.min(r.w, r.h / a);
    return { x: r.x + (r.w - s) / 2, y: r.y + (r.h - s * a) / 2, w: s, h: s * a };
  }

  /** A square crop with one corner fixed at (ax, ay), growing towards (dx, dy) = +-1, as close to side s as fits. */
  _squareFrom(ax, ay, dx, dy, s) {
    const a = this.W / this.H, [mx, my] = this._min();
    const room = Math.min(dx > 0 ? 1 - ax : ax, (dy > 0 ? 1 - ay : ay) / a);
    s = Math.min(Math.max(s, Math.max(mx, my / a)), room);
    return { x: dx > 0 ? ax : ax - s, y: dy > 0 ? ay : ay - s * a, w: s, h: s * a };
  }

  _down(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    this.box.focus({ preventScroll: true });
    const fr = this.frame.getBoundingClientRect();
    const at = (ev) => [clamp((ev.clientX - fr.left) / fr.width, 0, 1), clamp((ev.clientY - fr.top) / fr.height, 0, 1)];
    const [px0, py0] = at(e);
    const start = { ...this.rect };
    const handle = e.target.dataset ? e.target.dataset.h : '';
    const mode = handle || (e.target === this.box ? 'move' : 'new');     // 'new' = drawing a fresh box on the picture
    const [mx, my] = this._min();
    const a = this.W / this.H;
    let moved = false;

    const move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return;
      moved = true;
      const [px, py] = at(ev);
      let r;
      if (mode === 'move') {
        r = { ...start, x: clamp(start.x + px - px0, 0, 1 - start.w), y: clamp(start.y + py - py0, 0, 1 - start.h) };
      } else if (mode === 'new') {
        if (this.square) {
          r = this._squareFrom(px0, py0, px >= px0 ? 1 : -1, py >= py0 ? 1 : -1, Math.max(Math.abs(px - px0), Math.abs(py - py0) / a));
        } else {
          const w = Math.max(mx, Math.abs(px - px0)), h = Math.max(my, Math.abs(py - py0));
          r = { x: clamp(px >= px0 ? px0 : px0 - w, 0, 1 - w), y: clamp(py >= py0 ? py0 : py0 - h, 0, 1 - h), w, h };
        }
      } else {
        let l = start.x, t = start.y, rt = start.x + start.w, b = start.y + start.h;
        if (mode.includes('w')) l = Math.min(px, rt - mx);
        if (mode.includes('e')) rt = Math.max(px, l + mx);
        if (mode.includes('n')) t = Math.min(py, b - my);
        if (mode.includes('s')) b = Math.max(py, t + my);
        r = { x: l, y: t, w: rt - l, h: b - t };
        if (this.square) {
          if (mode.length === 2) {
            // a corner: the opposite corner stays put
            const ax = mode.includes('w') ? start.x + start.w : start.x, ay = mode.includes('n') ? start.y + start.h : start.y;
            r = this._squareFrom(ax, ay, mode.includes('w') ? -1 : 1, mode.includes('n') ? -1 : 1, Math.max(r.w, r.h / a));
          } else if (mode === 'e' || mode === 'w') {
            // an edge: the other direction grows around the middle
            const s = Math.min(r.w, 1 / a), cy = start.y + start.h / 2;
            r = { x: mode === 'w' ? start.x + start.w - s : start.x, y: clamp(cy - s * a / 2, 0, 1 - s * a), w: s, h: s * a };
          } else {
            const s = Math.min(r.h / a, 1), cx = start.x + start.w / 2;
            r = { x: clamp(cx - s / 2, 0, 1 - s), y: mode === 'n' ? start.y + start.h - s * a : start.y, w: s, h: s * a };
          }
        }
      }
      this._set(r, true);
    };
    const up = () => {
      try { this.frame.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      this.frame.removeEventListener('pointermove', move);
      this.frame.removeEventListener('pointerup', up);
      this.frame.removeEventListener('pointercancel', up);
      if (moved) this._set(this.rect, false);
    };
    try { this.frame.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    this.frame.addEventListener('pointermove', move);
    this.frame.addEventListener('pointerup', up);
    this.frame.addEventListener('pointercancel', up);
  }

  _key(e) {
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!dir) return;
    e.preventDefault();
    const step = 0.01, r = { ...this.rect }, [mx, my] = this._min();
    if (e.shiftKey) {
      r.w = clamp(r.w + dir[0] * step, mx, 1 - r.x);
      r.h = clamp(r.h + dir[1] * step, my, 1 - r.y);
    } else {
      r.x = clamp(r.x + dir[0] * step, 0, 1 - r.w);
      r.y = clamp(r.y + dir[1] * step, 0, 1 - r.h);
    }
    this.rect = this.square && e.shiftKey ? this._squareFrom(r.x, r.y, 1, 1, dir[0] ? r.w : r.h / (this.W / this.H)) : r;
    this._paint();
    this.onChange({ ...this.rect }, { interactive: true });
    this._settle();
  }
}
