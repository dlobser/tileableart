/*
 * editor.js — click-to-place fugue-subject editor on a grand staff.
 *
 *   Fugue.SubjectEditor.create(host, options) -> editor
 *
 * The model is one melodic line: SubjectNote[] ({t, dur, step, acc, staff}),
 * sorted and never overlapping; rests are the gaps. Drawing and hit-testing
 * are delegated to Fugue.Notation.
 */
(function (root) {
  'use strict';
  var F = root.Fugue = root.Fugue || {};
  var C = F.Core;
  var BOTTOM = [30, 18];               // bottom-line step of the treble / bass staff
  var FORCED = { sharp: 1, flat: -1, natural: 0 };
  var HINT = 'Choose a note value, then click on the staff to write your subject';

  function create(host, options) {
    options = options || {};
    var meter = options.meter || C.makeMeter(4, 4), key = options.key || C.makeKey(0, 0, 'major');
    var measures = clampMeasures(options.measures || 2);
    var tool = { kind: 'note', ticks: 16, dotted: false, accidental: 'auto' };
    var nextId = 1, notes = adopt(options.notes || []);
    // What the user last wrote, untrimmed: shortening the meter or the measure count
    // hides the tail, and lengthening it again brings the tail back.
    var master = copy(notes);
    var undoStack = [], redoStack = [], selected = null, layout = null, cursorTick = null;
    var pointer = null, doomed = null, notifying = false;

    if (!host.hasAttribute('tabindex')) host.tabIndex = 0;
    if (!host.hasAttribute('aria-label')) host.setAttribute('aria-label', 'Fugue subject editor');
    host.style.overflowX = 'auto';
    host.style.overflowY = 'hidden';
    var box = document.createElement('div');
    host.appendChild(box);

    function clampMeasures(n) { return Math.max(1, Math.min(8, Math.round(n) || 1)); }
    function total() { return measures * meter.measure; }
    function sig(step) { return C.sigAcc(key.fifths, C.mod(step, 7)); }
    function plain(list) {
      return list.map(function (n) { return { t: n.t, dur: n.dur, step: n.step, acc: n.acc, staff: n.staff }; });
    }
    /** Copy external notes into the model: ids, staff, order, no overlaps, inside the measures. */
    function adopt(list) {
      return fit(list.map(function (n) {
        return { id: nextId++, t: n.t, dur: n.dur, step: n.step, acc: n.acc || 0, staff: n.staff === 0 || n.staff === 1 ? n.staff : n.step >= 28 ? 0 : 1 };
      }));
    }
    function fit(list) {
      var end = total(), out = list.slice().sort(function (a, b) { return a.t - b.t; });
      out.forEach(function (n, i) {
        var lim = i + 1 < out.length ? Math.min(end, out[i + 1].t) : end;
        if (n.t + n.dur > lim) n.dur = lim - n.t;
      });
      return out.filter(function (n) { return n.dur > 0 && n.t >= 0; });
    }
    function copy(list) { return list.map(function (n) { return Object.assign({}, n); }); }
    function byId(id) { for (var i = 0; i < notes.length; i++) if (notes[i].id === id) return notes[i]; return null; }

    // ── Changes ──────────────────────────────────────────────────────────
    function remember() { undoStack.push(copy(master)); if (undoStack.length > 200) undoStack.shift(); redoStack = []; }
    function edited() { master = copy(notes); changed(); }
    function changed() {
      if (selected !== null && !byId(selected)) selected = null;
      draw();
      if (options.onChange && !notifying) {
        notifying = true;
        try { options.onChange(plain(notes)); } finally { notifying = false; }
      }
    }
    function clearSpan(a, b) {
      notes = notes.filter(function (n) { return n.t < a || n.t >= b; });
      notes.forEach(function (n) { if (n.t < a && n.t + n.dur > a) n.dur = a - n.t; });
    }
    function sound(n) { if (options.onNote) options.onNote({ midi: C.midiOf(n), dur: n.dur }); }
    function remove(id) {
      if (!byId(id)) return;
      remember();
      notes = notes.filter(function (n) { return n.id !== id; });
      edited();
    }
    function travel(from, to) {
      if (!from.length) return;
      to.push(copy(master));
      master = from.pop();
      notes = fit(copy(master));
      changed();
    }

    // ── Pointer ──────────────────────────────────────────────────────────
    /** Nearest grid position; the grid restarts at every barline. */
    function snap(tick) {
      var M = meter.measure, g = Math.min(tool.ticks, 8, meter.pulse);
      var m = Math.min(measures - 1, Math.floor(tick / M)), off = tick - m * M;
      var a = Math.round(off / g) * g;
      if (a >= M || (M - off < Math.abs(a - off))) {
        if (m < measures - 1) return (m + 1) * M;
        a = (Math.ceil(M / g) - 1) * g;
      }
      return m * M + a;
    }
    function target(e) {
      var p = layout && layout.locate(e.clientX, e.clientY);
      if (!p) return null;
      var t = snap(p.tick), dur = tool.ticks * (tool.dotted ? 1.5 : 1);
      return {
        t: t, dur: dur, step: p.step, staff: p.staff, ok: t + dur <= total(),
        acc: tool.accidental in FORCED ? FORCED[tool.accidental] : sig(p.step)
      };
    }
    function noteUnder(e) {
      var p = layout && layout.locate(e.clientX, e.clientY);
      if (!p) return null;
      var px = layout.xOfTick(p.tick).x, best = null, bd = Infinity, ss = staffSpace();
      notes.forEach(function (n) {
        if (n.staff !== p.staff) return;
        var dy = Math.abs(n.step - p.step), dx = Math.abs(layout.xOfTick(n.t).x - px) / ss;
        var inside = p.tick >= n.t && p.tick < n.t + n.dur;
        if (dy > 2 || (dx > 1.3 && !(inside && dy <= 1))) return;
        var d = dy * 0.5 + Math.min(dx, 2);
        if (d < bd) { bd = d; best = n; }
      });
      if (best) return best;
      // a click on a stem, flag or accidental counts too
      var g = e.target && e.target.closest && e.target.closest('.fg-n');
      if (g) for (var i = 0; i < notes.length; i++) if (layout.elementsOf(notes[i].id).indexOf(g) >= 0) return notes[i];
      return null;
    }
    function setDoomed(id) {
      if (doomed === id) return;
      if (doomed !== null) layout.elementsOf(doomed).forEach(function (x) { x.classList.remove('fg-doomed'); });
      doomed = id;
      if (id !== null) layout.elementsOf(id).forEach(function (x) { x.classList.add('fg-doomed'); });
    }
    function hover() {
      if (!layout) return;
      if (!pointer) { layout.setGhost(null); setDoomed(null); return; }
      if (tool.kind === 'erase') {
        layout.setGhost(null);
        var n = noteUnder(pointer);
        setDoomed(n ? n.id : null);
        return;
      }
      setDoomed(null);
      var p = target(pointer);
      layout.setGhost(p && {
        t: p.t, staff: p.staff, step: p.step, ticks: tool.ticks, dotted: tool.dotted, rest: tool.kind === 'rest', ok: p.ok,
        acc: tool.accidental in FORCED || p.acc !== sig(p.step) ? p.acc : null
      });
      host.style.cursor = p && !p.ok ? 'not-allowed' : 'crosshair';
    }
    function onMove(e) { if (e.pointerType !== 'touch') { pointer = { clientX: e.clientX, clientY: e.clientY, target: e.target }; hover(); } }
    function onLeave() { pointer = null; hover(); }
    function onClick(e) {
      host.focus({ preventScroll: true });
      if (tool.kind === 'erase') { var x = noteUnder(e); if (x) remove(x.id); return; }
      var p = target(e);
      if (!p || !p.ok) return;
      if (tool.kind === 'rest') {
        var hit = notes.some(function (n) { return n.t < p.t + p.dur && n.t + n.dur > p.t; });
        if (!hit) return;
        remember(); clearSpan(p.t, p.t + p.dur); edited();
        return;
      }
      remember();
      clearSpan(p.t, p.t + p.dur);
      var n = { id: nextId++, t: p.t, dur: p.dur, step: p.step, acc: p.acc, staff: p.staff };
      notes.push(n);
      notes.sort(function (a, b) { return a.t - b.t; });
      selected = n.id;
      edited();
      sound(n);
    }
    function onContext(e) {
      e.preventDefault();
      host.focus({ preventScroll: true });
      var n = noteUnder(e);
      if (n) remove(n.id);
    }
    function onKey(e) {
      var k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && (k === 'z' || k === 'y')) {
        e.preventDefault();
        if (k === 'y' || e.shiftKey) api.redo(); else api.undo();
        return;
      }
      if (mod || e.altKey) return;
      var n = selected === null ? null : byId(selected);
      if (!n) return;
      if (k === 'arrowup' || k === 'arrowdown') {
        e.preventDefault();
        var step = n.step + (k === 'arrowup' ? 1 : -1), b = BOTTOM[n.staff];
        if (step < b - 6 || step > b + 14) return;
        remember();
        n.step = step; n.acc = sig(step);
        edited(); sound(n);
      } else if (k === 'delete' || k === 'backspace') {
        e.preventDefault();
        var i = notes.indexOf(n);
        remove(n.id);
        // keep going backwards through the line, as in a text field
        selected = notes.length ? notes[Math.max(0, i - 1)].id : null;
        markSelected();
      }
    }

    // ── Drawing ──────────────────────────────────────────────────────────
    function staffSpace() { return options.staffSpace || 10.5; }
    function markSelected() {
      if (!layout) return;
      layout.svg.querySelectorAll('.fg-sel').forEach(function (x) { x.classList.remove('fg-sel'); });
      if (selected !== null) layout.elementsOf(selected).forEach(function (x) { x.classList.add('fg-sel'); });
    }
    function draw() {
      var ss = staffSpace(), w = host.clientWidth || 800, cs = window.getComputedStyle(host);
      w -= (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      doomed = null;
      layout = F.Notation.render(box, {
        meter: meter, keyFifths: key.fifths, totalTicks: total(), system: 'single', width: Math.floor(w), staffSpace: ss,
        brace: 'brace', measureNumbers: true,
        pxPerTick: Math.max(0.42 * ss, Math.min(0.62 * ss, (w - 22 * ss) / total())),   // fit the host when the notes stay clickable minStaffGap: 7, minTop: 4.2, minBottom: 4.2,   // steady staves while editing
        staves: [
          { clef: 'treble', voices: [{ notes: notes.filter(function (n) { return n.staff === 0; }) }] },
          { clef: 'bass', voices: [{ notes: notes.filter(function (n) { return n.staff === 1; }) }] }
        ]
      });
      if (!notes.length) {
        var t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        var y = (layout.yOfStep(0, 0, 30) + layout.yOfStep(0, 1, 26)) / 2;
        t.setAttribute('x', Math.min(w, layout.width) / 2 + 2 * ss); t.setAttribute('y', y + 5);
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('style', "font:italic 15px Georgia,'Times New Roman',serif;opacity:.5;pointer-events:none");
        t.textContent = HINT;
        layout.svg.insertBefore(t, layout.svg.querySelector('.fg-ghost'));
      }
      markSelected();
      if (cursorTick !== null) layout.setCursor(cursorTick);
      hover();
    }

    host.addEventListener('pointermove', onMove);
    host.addEventListener('pointerleave', onLeave);
    host.addEventListener('click', onClick);
    host.addEventListener('contextmenu', onContext);
    host.addEventListener('keydown', onKey);

    var api = {
      setTool: function (t) { Object.assign(tool, t); hover(); if (tool.kind === 'erase') host.style.cursor = 'pointer'; },
      getTool: function () { return Object.assign({}, tool); },
      setMeter: function (m) { meter = m; notes = fit(copy(master)); changed(); },
      setMeasures: function (n) { measures = clampMeasures(n); notes = fit(copy(master)); changed(); },
      setKey: function (k, opt) {
        var from = key;
        function convert(list) {
          if (opt && opt.transpose) return C.transposeSubject(list, from, k);
          return list.map(function (n) { return Object.assign({}, n, { acc: C.sigAcc(k.fifths, C.mod(n.step, 7)) }); });
        }
        // the history moves along, so undo never brings back notes of another key
        notes = convert(notes); master = convert(master); undoStack = undoStack.map(convert); redoStack = redoStack.map(convert);
        key = k;
        changed();
      },
      setNotes: function (list) { remember(); notes = adopt(list || []); selected = null; edited(); },
      getNotes: function () { return plain(notes); },
      clear: function () { if (notes.length) { remember(); notes = []; edited(); } },
      undo: function () { travel(undoStack, redoStack); },
      redo: function () { travel(redoStack, undoStack); },
      canUndo: function () { return undoStack.length > 0; },
      canRedo: function () { return redoStack.length > 0; },
      setCursor: function (t) { cursorTick = t === undefined ? null : t; layout.setCursor(cursorTick); },
      setActive: function (tick) {   // highlight the note sounding at `tick`
        layout.setActive(tick === null || tick === undefined ? [] : notes.filter(function (n) { return n.t <= tick && tick < n.t + n.dur; }).map(function (n) { return n.id; }));
      },
      refresh: draw,
      destroy: function () {
        host.removeEventListener('pointermove', onMove); host.removeEventListener('pointerleave', onLeave);
        host.removeEventListener('click', onClick); host.removeEventListener('contextmenu', onContext);
        host.removeEventListener('keydown', onKey);
        if (box.parentNode) box.parentNode.removeChild(box);
      }
    };
    draw();
    return api;
  }

  F.SubjectEditor = { create: create };
  if (typeof module !== 'undefined' && module.exports) module.exports = F;
})(typeof window !== 'undefined' ? window : globalThis);
