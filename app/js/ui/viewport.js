/* Tileable Art: the preview viewport. Pan by dragging, zoom with the wheel or a pinch, double-click to reset. */
import { clamp } from '../engine/util.js';
import { debounce } from './dom.js';

const MIN_TILES = 0.2;      // most zoomed in: a fifth of a tile across the short side
const MAX_TILES = 8;        // most zoomed out
const DEFAULTS = { tiled: 2, single: 1.12 };

export class Viewport {
  /**
   * @param engine
   * @param {HTMLElement} stage   element that contains the canvas
   * @param {{ onChange?: () => void, onInteract?: () => void }} opts
   */
  constructor(engine, stage, opts = {}) {
    this.engine = engine;
    this.stage = stage;
    this.canvas = engine.canvas;
    this.onChange = opts.onChange || (() => {});
    this.onInteract = opts.onInteract || (() => {});
    this.pointers = new Map();
    this.pinch = null;

    new ResizeObserver(() => { engine.resize(); this.onChange(); }).observe(stage);
    engine.resize();

    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this._down(e));
    c.addEventListener('pointermove', (e) => this._move(e));
    c.addEventListener('pointerup', (e) => this._up(e));
    c.addEventListener('pointercancel', (e) => this._up(e));
    c.addEventListener('wheel', (e) => this._wheel(e), { passive: false });
    c.addEventListener('dblclick', () => this.reset());
    c.addEventListener('keydown', (e) => this._key(e));

    this._sharpen = debounce(() => this._pickPreviewSize(), 220);
  }

  get dpr() { return this.canvas.width / Math.max(1, this.canvas.clientWidth); }

  /** Zoom relative to "one preview pixel per screen pixel". */
  get zoom() { return this.engine.tilePx / 1024; }

  reset() {
    const mode = this.engine.view.mode;
    this.engine.setView({ cx: 0.5, cy: 0.5, tiles: DEFAULTS[mode] || 2 });
    this._changed();
  }

  setMode(mode) {
    this.engine.setView({ mode, cx: 0.5, cy: 0.5, tiles: DEFAULTS[mode] || 2 });
    this._changed();
  }

  /** Zoom by a factor (>1 zooms in) around a point given in CSS pixels relative to the canvas (default: centre). */
  zoomBy(factor, px, py) {
    const v = this.engine.view, cv = this.canvas, dpr = this.dpr;
    const mx = (px === undefined ? cv.clientWidth / 2 : px) * dpr;
    const my = (py === undefined ? cv.clientHeight / 2 : py) * dpr;
    const before = this.engine.tilePx;
    const tiles = clamp(v.tiles / factor, MIN_TILES, MAX_TILES);
    const after = Math.min(cv.width, cv.height) / tiles;
    const ux = (mx - cv.width / 2) / before + v.cx;
    const uy = (cv.height / 2 - my) / before + v.cy;
    this.engine.setView({
      tiles,
      cx: ux - (mx - cv.width / 2) / after,
      cy: uy - (cv.height / 2 - my) / after,
    });
    this._changed();
  }

  panBy(dxCss, dyCss) {
    const v = this.engine.view, k = this.dpr / this.engine.tilePx;
    this.engine.setView({ cx: v.cx - dxCss * k, cy: v.cy + dyCss * k });
    this._changed();
  }

  _changed() {
    // keep the centre within one period so the numbers never grow without bound
    const v = this.engine.view;
    if (v.mode === 'tiled' && (Math.abs(v.cx) > 64 || Math.abs(v.cy) > 64)) {
      v.cx -= Math.floor(v.cx); v.cy -= Math.floor(v.cy);
    }
    this.onChange();
    this._sharpen();
  }

  /** Render the preview at 2048 px per tile when zoomed in far enough to need it. */
  _pickPreviewSize() {
    const e = this.engine;
    if (!e.active || e.exporting) return;
    const want = e.tilePx > 1350 && e.caps.maxTextureSize >= 4096 ? 2048 : 1024;
    if (want !== e.previewSize) {
      e.previewSize = want;
      e.setPost({}, { interactive: false });
    }
  }

  _pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  _down(e) {
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, this._pos(e));
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinch = { dist: Math.hypot(a[0] - b[0], a[1] - b[1]) };
    }
    this.canvas.classList.add('grabbing');
    this.onInteract();
    if (e.button === 1) e.preventDefault();
  }

  _move(e) {
    const prev = this.pointers.get(e.pointerId);
    if (!prev) return;
    const pos = this._pos(e);
    this.pointers.set(e.pointerId, pos);
    if (this.pointers.size === 1) {
      this.panBy(pos[0] - prev[0], pos[1] - prev[1]);
    } else if (this.pointers.size === 2 && this.pinch) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      // pan by half the movement of this finger (the midpoint moves half as far), then scale about the midpoint
      this.panBy((pos[0] - prev[0]) / 2, (pos[1] - prev[1]) / 2);
      if (this.pinch.dist > 0 && dist > 0) this.zoomBy(dist / this.pinch.dist, mx, my);
      this.pinch.dist = dist;
    }
  }

  _up(e) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    if (this.pointers.size < 2) this.pinch = null;
    if (!this.pointers.size) this.canvas.classList.remove('grabbing');
  }

  _wheel(e) {
    e.preventDefault();
    const [px, py] = this._pos(e);
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    const d = clamp(e.deltaY * unit, -400, 400);
    this.zoomBy(Math.exp(-d * (e.ctrlKey ? 0.01 : 0.0016)), px, py);
    this.onInteract();
  }

  _key(e) {
    const step = 40 * (e.shiftKey ? 4 : 1);
    switch (e.key) {
      case 'ArrowLeft': this.panBy(step, 0); break;
      case 'ArrowRight': this.panBy(-step, 0); break;
      case 'ArrowUp': this.panBy(0, step); break;
      case 'ArrowDown': this.panBy(0, -step); break;
      case '+': case '=': this.zoomBy(1.25); break;
      case '-': case '_': this.zoomBy(0.8); break;
      case '0': this.reset(); break;
      default: return;
    }
    e.preventDefault();
    this.onInteract();
  }
}
