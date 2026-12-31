/*
 * notation.js — SVG sheet-music engraver.
 *
 *   Fugue.Notation.render(container, spec) -> layout
 *   Fugue.Notation.icon(kind, ticks)       -> SVG markup for palette buttons
 *
 * All glyphs are authored here as paths in staff-space units (1 = distance
 * between two staff lines, y down). Calligraphic shapes (clefs, brace) are
 * described as a pen centre-line with a varying width and turned into outlines
 * by `brush`. Spacing is time-proportional: within a system every measure has
 * the same width and x is linear in the tick.
 */
(function (root) {
  'use strict';
  var F = root.Fugue = root.Fugue || {};
  var C = F.Core;
  var INK = '#2A2420';
  var SERIF = "Georgia, 'Times New Roman', serif";

  function r2(v) { return Math.round(v * 100) / 100; }
  function r3(v) { return Math.round(v * 1000) / 1000; }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ── Glyphs ─────────────────────────────────────────────────────────────

  /** Outline of a pen stroke through pts [x, y, width], smoothly interpolated. */
  function brush(pts, n) {
    n = n || 12;
    var L = [], R = [], last = pts.length - 1;
    function at(i, k) { return pts[Math.max(0, Math.min(last, i))][k]; }
    function chord(i) { return Math.max(1e-6, Math.hypot(at(i + 1, 0) - at(i, 0), at(i + 1, 1) - at(i, 1))); }
    // Tangents of the natural cubic spline over chord length: curvature stays
    // continuous, which is what makes a drawn curve look engraved.
    var T = [0, 1, 2].map(function (k) {
      var a = [], b = [], c = [], r = [], i, w;
      for (i = 0; i <= last; i++) {
        var hp = i ? chord(i - 1) : 0, hn = i < last ? chord(i) : 0;
        a[i] = i ? 1 / hp : 0; c[i] = i < last ? 1 / hn : 0; b[i] = 2 * (a[i] + c[i]);
        r[i] = 3 * ((i ? (at(i, k) - at(i - 1, k)) / (hp * hp) : 0) + (i < last ? (at(i + 1, k) - at(i, k)) / (hn * hn) : 0));
      }
      for (i = 1; i <= last; i++) { w = a[i] / b[i - 1]; b[i] -= w * c[i - 1]; r[i] -= w * r[i - 1]; }
      var x = [];
      x[last] = r[last] / b[last];
      for (i = last - 1; i >= 0; i--) x[i] = (r[i] - c[i] * x[i + 1]) / b[i];
      return x;
    });
    function tan(i, k) { return T[k][i]; }
    for (var i = 0; i < last; i++) {
      var h = chord(i);
      for (var j = (i ? 1 : 0); j <= n; j++) {
        var u = j / n, u2 = u * u, u3 = u2 * u, p = [], d = [];
        for (var k = 0; k < 3; k++) {
          var a0 = at(i, k), a1 = at(i + 1, k), t0 = tan(i, k) * h, t1 = tan(i + 1, k) * h;
          p[k] = (2 * u3 - 3 * u2 + 1) * a0 + (u3 - 2 * u2 + u) * t0 + (3 * u2 - 2 * u3) * a1 + (u3 - u2) * t1;
          d[k] = (6 * u2 - 6 * u) * a0 + (3 * u2 - 4 * u + 1) * t0 + (6 * u - 6 * u2) * a1 + (3 * u2 - 2 * u) * t1;
        }
        var len = Math.hypot(d[0], d[1]) || 1, w = Math.max(0.01, p[2]) / 2;
        var nx = -d[1] / len * w, ny = d[0] / len * w;
        L.push(r3(p[0] + nx) + ' ' + r3(p[1] + ny));
        R.push(r3(p[0] - nx) + ' ' + r3(p[1] - ny));
      }
    }
    return 'M' + L.concat(R.reverse()).join('L') + 'Z';
  }
  function disc(x, y, rx, ry) {
    ry = ry || rx;
    return 'M' + r3(x - rx) + ' ' + r3(y) + 'a' + rx + ' ' + ry + ' 0 1 0 ' + 2 * rx + ' 0a' + rx + ' ' + ry + ' 0 1 0 ' + -2 * rx + ' 0Z';
  }
  /** Rotated ellipse; ccw flips the winding so it can cut a hole. */
  function ell(rx, ry, deg, ccw) {
    var a = deg * Math.PI / 180, x = r3(rx * Math.cos(a)), y = r3(rx * Math.sin(a)), s = ccw ? 0 : 1;
    return 'M' + -x + ' ' + -y + 'A' + rx + ' ' + ry + ' ' + deg + ' 1 ' + s + ' ' + x + ' ' + y +
      'A' + rx + ' ' + ry + ' ' + deg + ' 1 ' + s + ' ' + -x + ' ' + -y + 'Z';
  }

  var G = {
    headBlack: ell(0.64, 0.45, -24),
    headHalf: ell(0.65, 0.46, -24) + ell(0.56, 0.235, -33, true),
    headWhole: ell(0.86, 0.5, 0) + ell(0.42, 0.33, 58, true),

    // origin: left edge, on the G line
    treble: brush([
      [1.50, 0.44, 0.05], [1.12, 0.26, 0.16], [1.06, -0.24, 0.22], [1.60, -0.68, 0.33],
      [2.26, -0.20, 0.38], [2.16, 0.56, 0.27], [1.42, 0.95, 0.13], [0.60, 0.68, 0.27],
      [0.20, -0.22, 0.43], [0.62, -1.28, 0.38], [1.34, -2.10, 0.31], [1.86, -3.02, 0.30],
      [1.72, -4.10, 0.12], [1.26, -3.76, 0.20], [1.13, -2.70, 0.16],
      [1.36, -1.20, 0.14], [1.60, 0.10, 0.14], [1.82, 1.50, 0.14], [1.56, 2.34, 0.14],
      [1.02, 2.46, 0.12], [0.66, 2.16, 0.14]
    ]) + disc(0.88, 1.98, 0.36, 0.35),

    // origin: left edge, on the F line
    bass: brush([
      [0.20, -0.10, 0.10], [0.24, -0.52, 0.12], [0.62, -0.90, 0.13], [1.15, -0.95, 0.17], [1.66, -0.66, 0.34],
      [1.84, -0.06, 0.45], [1.70, 0.70, 0.36], [1.25, 1.42, 0.22], [0.62, 1.98, 0.12], [-0.02, 2.36, 0.05]
    ]) + disc(0.53, -0.02, 0.38, 0.38) + disc(2.52, -0.5, 0.215) + disc(2.52, 0.5, 0.215),

    sharp: 'M.26 -1.2H.36V1.42H.26ZM.64 -1.42H.74V1.2H.64Z' +
      'M0 -.33L1 -.70V-.39L0 -.02ZM0 .39L1 .02V.33L0 .70Z',
    natural: 'M0 -1.38H.1V.74H0ZM.57 -.74H.67V1.38H.57Z' +
      'M0 -.36L.67 -.62V-.32L0 -.06ZM0 .36L.67 .10V.40L0 .66Z',
    flat: 'M0 -1.76H.1V-.30C.26 -.47 .44 -.54 .60 -.53C.80 -.52 .91 -.38 .90 -.18C.88 .20 .46 .42 0 .74Z' +
      'M.1 .50C.38 .28 .60 .04 .60 -.20C.60 -.32 .54 -.38 .45 -.37C.32 -.36 .18 -.26 .1 -.12Z',
    dsharp: 'M0 -.5H.32L.33 -.28L.5 -.1L.67 -.28L.68 -.5H1V-.18L.78 -.17L.6 0L.78 .17L1 .18V.5H.68L.67 .28L.5 .1L.33 .28L.32 .5H0V.18L.22 .17L.4 0L.22 -.17L0 -.18Z',

    // origin: horizontal centre, middle line
    restQuarter: 'M-.30 -1.48C-.27 -1.50 -.23 -1.49 -.20 -1.45L.44 -.68C.48 -.63 .47 -.58 .43 -.53C.20 -.27 .10 -.10 .14 .08' +
      'C.18 .26 .34 .46 .53 .70C.57 .76 .52 .81 .46 .78C.22 .66 -.02 .66 -.07 .84C-.12 1.02 .02 1.22 .20 1.40C.25 1.46 .20 1.51 .14 1.48' +
      'C-.20 1.30 -.50 1.02 -.50 .74C-.50 .46 -.20 .36 .12 .46L-.41 -.17C-.45 -.22 -.44 -.27 -.40 -.32C-.17 -.57 -.05 -.76 -.09 -.96C-.12 -1.12 -.23 -1.27 -.31 -1.38C-.34 -1.42 -.33 -1.46 -.30 -1.48Z',
    restHalf: 'M-.58 -.54H.58V0H-.58Z',   // sits on y = 0
    restWhole: 'M-.58 0H.58V.54H-.58Z',   // hangs from y = 0

    // origin: stem end; "up" flags fall from the top of an upward stem
    flagUp: 'M-.05 0H.05C.10 .52 .30 .82 .60 1.16C.98 1.60 1.14 2.00 1.06 2.50C1.02 2.78 .92 3.02 .80 3.22C.77 3.26 .71 3.23 .73 3.18C.90 2.72 .92 2.28 .70 1.88C.52 1.56 .28 1.26 .05 1.16L-.05 1.12Z',
    flagUpS: 'M-.05 0H.05C.09 .34 .28 .56 .56 .84C.94 1.20 1.10 1.52 1.05 1.92C1.02 2.14 .95 2.32 .86 2.46C.83 2.50 .77 2.47 .79 2.42C.88 2.08 .82 1.78 .62 1.50C.44 1.26 .24 1.02 .05 .92L-.05 .88Z'
  };
  G.dflat = G.flat;
  var ACC = {
    '1': { d: G.sharp, w: 1.0 }, '-1': { d: G.flat, w: 0.9 }, '0': { d: G.natural, w: 0.67 },
    '2': { d: G.dsharp, w: 1.0 }, '-2': { d: G.flat, w: 1.72, twice: 0.82 }
  };

  /** Rest with n hooks (8th = 1 …); origin horizontal centre, middle line. */
  function restHooks(n) {
    var top = n < 3 ? -0.5 : -1.5, bottom = top + n + 0.5, d = '';
    function sx(y) { return 0.42 - (y - top) * 0.27; }
    // same winding as the hooks, so the overlaps stay filled
    d += 'M' + r3(sx(top - 0.2) - 0.01) + ' ' + r3(top - 0.2) + 'L' + r3(sx(bottom) - 0.08) + ' ' + bottom +
      'Q' + r3(sx(bottom) - 0.01) + ' ' + r3(bottom + 0.06) + ' ' + r3(sx(bottom) + 0.06) + ' ' + bottom + 'L' + r3(sx(top - 0.2) + 0.09) + ' ' + r3(top - 0.2) + 'Z';
    for (var i = 0; i < n; i++) {
      var y = top + i, e = sx(y), x = e - 0.62;
      d += disc(x, y - 0.03, 0.235);
      d += 'M' + r3(x - 0.17) + ' ' + r3(y + 0.10) + 'C' + r3(x + 0.12) + ' ' + r3(y + 0.36) + ' ' + r3(e - 0.16) + ' ' + r3(y + 0.18) + ' ' + r3(e + 0.09) + ' ' + r3(y - 0.2) +
        'L' + r3(e + 0.03) + ' ' + r3(y - 0.2) + 'C' + r3(e - 0.16) + ' ' + r3(y + 0.02) + ' ' + r3(x + 0.3) + ' ' + r3(y + 0.14) + ' ' + r3(x + 0.12) + ' ' + r3(y + 0.02) + 'Z';
    }
    return d;
  }
  var HOOKS = {};
  [1, 2, 3, 4].forEach(function (n) { HOOKS[n] = restHooks(n); });

  function flagsOf(val) { return val >= 16 ? 0 : val >= 8 ? 1 : val >= 4 ? 2 : val >= 2 ? 3 : 4; }
  function put(d, x, y, ss, extra) {
    return '<path d="' + d + '" transform="translate(' + r2(x) + ' ' + r2(y) + ') scale(' + ss + (extra || '') + ')"/>';
  }
  function putAcc(acc, x, y, ss) {   // x = left edge
    var a = ACC[acc]; if (!a) return '';
    return put(a.d, x, y, ss) + (a.twice ? put(a.d, x + a.twice * ss, y, ss) : '');
  }
  function rect(x, y, w, h) { return '<rect x="' + r2(x) + '" y="' + r2(y) + '" width="' + r2(w) + '" height="' + r2(h) + '"/>'; }
  function headHalfWidth(val) { return val >= 64 ? 0.86 : 0.6; }

  /** Head, stem, flags and dots. o: {x, y, val, dots, dir, tip, flags, dotX, dotY} in px. */
  function drawNote(o, ss) {
    var s = '', up = o.dir < 0;
    s += put(o.val >= 64 ? G.headWhole : o.val >= 32 ? G.headHalf : G.headBlack, o.x, o.y, ss);
    if (o.val < 64) {
      var sw = 0.125 * ss, cx = o.x + (up ? 0.545 : -0.545) * ss, y0 = o.y + (up ? -0.16 : 0.16) * ss;
      s += rect(cx - sw / 2, Math.min(y0, o.tip), sw, Math.abs(o.tip - y0));
      for (var i = 0; i < o.flags; i++) {
        s += put(o.flags === 1 ? G.flagUp : G.flagUpS, cx, o.tip + (up ? 1 : -1) * i * 0.75 * ss, ss, up ? '' : ' -' + ss);
      }
    }
    for (var k = 0; k < o.dots; k++) {
      s += '<circle cx="' + r2(o.dotX + k * 0.6 * ss) + '" cy="' + r2(o.dotY) + '" r="' + r2(0.2 * ss) + '"/>';
    }
    return s;
  }
  /** Rest glyph centred on x; y = middle line of the staff (or its shifted equivalent). */
  function drawRest(x, y, val, dots, ss) {
    var s = val >= 64 ? put(G.restWhole, x, y - ss, ss) : val >= 32 ? put(G.restHalf, x, y, ss) :
      val >= 16 ? put(G.restQuarter, x, y, ss) : put(HOOKS[flagsOf(val)], x, y, ss);
    for (var k = 0; k < dots; k++) s += '<circle cx="' + r2(x + (1 + k * 0.6) * ss) + '" cy="' + r2(y - 0.5 * ss) + '" r="' + r2(0.2 * ss) + '"/>';
    return s;
  }

  // ── Splitting durations into notation values ───────────────────────────
  // [ticks, undotted value, dots], largest first
  var VALUES = [];
  [64, 32, 16, 8, 4, 2, 1].forEach(function (v) {
    if (v > 1) VALUES.push([v * 1.5, v, 1]);
    VALUES.push([v, v, 0]);
  });

  function legalNote(m, pos, v) {
    var len = v[0], base = v[1], end = pos + len;
    var bi = m.beatIndexAt(pos), b = m.beats[bi], off = pos - b.t;
    var endsOnBeat = end === m.measure || m.beats[m.beatIndexAt(end)].t === end;
    if (off === 0 && endsOnBeat) return true;
    if (off + len <= b.len) {
      if (v[2]) return off % base === 0 || off + len === b.len;
      return off % len === 0 || off % (len / 2) === 0;
    }
    if (b.ternary) return false;
    var nb = m.beats[m.beatIndexAt(end - 1)];
    if (nb.ternary) return false;
    if (off === 0 && len === b.len * 1.5) return true;                      // dotted quarter – eighth
    if (off * 2 === b.len && (len === b.len || len === b.len * 1.5)) {      // eighth – quarter(.) syncopation
      return groupOf(m, pos) === groupOf(m, end - 1);
    }
    return false;
  }
  function legalRest(m, pos, v) {
    var len = v[0], end = pos + len, b = m.beats[m.beatIndexAt(pos)], off = pos - b.t;
    var endsOnBeat = end === m.measure || m.beats[m.beatIndexAt(end)].t === end;
    if (v[2] && !(b.ternary && off === 0 && endsOnBeat)) return false;
    if (off === 0 && endsOnBeat) return len <= b.len || (m.groupStarts.indexOf(pos) >= 0 && groupOf(m, pos) === groupOf(m, end - 1));
    return off + len <= b.len && off % len === 0;
  }
  function groupOf(m, pos) {
    var g = 0;
    for (var i = 0; i < m.groupStarts.length; i++) if (m.groupStarts[i] <= pos) g = i;
    return g;
  }
  /** Split [t, t + dur) at barlines and into notation values: [{t, len, val, dots}]. */
  function split(m, t, dur, isRest) {
    var out = [], end = t + dur, legal = isRest ? legalRest : legalNote;
    while (t < end) {
      var pos = t % m.measure, room = Math.min(end - t, m.measure - pos), pick = null;
      for (var i = 0; i < VALUES.length; i++) {
        if (VALUES[i][0] <= room && legal(m, pos, VALUES[i])) { pick = VALUES[i]; break; }
      }
      if (!pick) pick = [room, 1, 0];   // sub-tick remainder from bad input
      out.push({ t: t, len: pick[0], val: pick[1], dots: pick[2] });
      t += pick[0];
    }
    return out;
  }

  // ── Per-voice analysis ─────────────────────────────────────────────────
  function analyseVoice(voice, vi, meter, total, dirRule) {
    var M = meter.measure, nMeas = Math.round(total / M);
    var bars = [];
    for (var i = 0; i < nMeas; i++) bars.push({ notes: [], rests: [], beams: [] });
    function put1(p) { var b = bars[Math.floor(p.t / M)]; if (b) (p.note ? b.notes : b.rests).push(p); }
    function rest(a, b) {
      while (a < b) {
        var ms = Math.floor(a / M) * M;
        if (a === ms && b >= ms + M) { put1({ t: a, len: M, val: 64, dots: 0, full: true }); a = ms + M; continue; }
        var e = Math.min(b, ms + M);
        split(meter, a, e - a, true).forEach(put1);
        a = e;
      }
    }
    var notes = voice.notes.slice().sort(function (a, b) { return a.t - b.t; }), at = 0;
    notes.forEach(function (n) {
      var t = Math.round(n.t), dur = Math.min(Math.round(n.dur), total - t);
      if (dur <= 0) return;
      if (t > at) rest(at, t);
      var ps = split(meter, t, dur, false);
      ps.forEach(function (p, k) {
        p.note = n; p.v = vi; p.first = k === 0; p.next = ps[k + 1] || null; p.prev = ps[k - 1] || null;
        p.step = n.step; p.acc = n.acc;
        put1(p);
      });
      at = Math.max(at, t + dur);
    });
    if (at < total) rest(at, total);

    // Beam groups
    bars.forEach(function (bar) {
      var g = [];
      function flush() { if (g.length > 1) { bar.beams.push(g); g.forEach(function (p) { p.beam = g; }); } g = []; }
      bar.notes.forEach(function (p) {
        var prev = g[g.length - 1];
        if (p.val > 8) { flush(); return; }
        if (prev && (prev.t + prev.len !== p.t || meter.beatIndexAt(prev.t) !== meter.beatIndexAt(p.t))) flush();
        g.push(p);
      });
      flush();
    });
    bars.forEach(function (bar) { bar.dirRule = dirRule; });
    return bars;
  }

  // ── Colour ─────────────────────────────────────────────────────────────
  function hot(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m || hex.toUpperCase() === INK) return '#C4321C';
    var n = parseInt(m[1], 16), r = (n >> 16) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn, h = 0, s = 0;
    if (d) {
      s = d / (1 - Math.abs(2 * l - 1));
      h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    }
    return 'hsl(' + Math.round(h * 60) + ' ' + Math.round(Math.min(1, s * 1.3) * 100) + '% ' + Math.round(Math.min(0.56, l + 0.13) * 100) + '%)';
  }

  var CSS =
    '.fg-score{display:block;color:' + INK + ';fill:currentColor;overflow:visible}' +
    '.fg-score text{user-select:none;-webkit-user-select:none}' +
    '.fg-n{fill:var(--c);stroke:none}' +
    '.fg-n.fg-on{fill:var(--h);stroke:var(--h);stroke-width:.05px;filter:drop-shadow(0 0 2.5px var(--h)) drop-shadow(0 0 7px var(--h))}' +
    '.fg-n.fg-sel{filter:drop-shadow(0 0 2px rgba(155,44,44,.85))}' +
    '.fg-n.fg-doomed{fill:#9B2C2C;opacity:.45}' +
    '.fg-cursor{fill:#9B2C2C;opacity:.55;pointer-events:none}' +
    '.fg-ghost{fill:#9B2C2C;opacity:.45;pointer-events:none}' +
    '.fg-ghost.fg-no{fill:#6E655D;opacity:.4}';

  var CLEFS = {
    treble: { bottom: 30, d: G.treble, y: 3, shift: 0, top: -1.4, bot: 5.6 },
    bass: { bottom: 18, d: G.bass, y: 1, shift: -14, top: 0, bot: 3.5 }
  };
  var SIG_SHARP = [38, 35, 39, 36, 33, 37, 34], SIG_FLAT = [34, 37, 33, 36, 32, 35, 31];

  // ── Render ─────────────────────────────────────────────────────────────
  function render(container, spec) {
    var meter = spec.meter, M = meter.measure, ss = spec.staffSpace || 8;
    var fifths = Math.max(-7, Math.min(7, spec.keyFifths || 0));
    var nMeas = Math.max(1, Math.ceil((spec.totalTicks || M) / M - 1e-9)), total = nMeas * M;
    var staves = spec.staves, nS = staves.length, single = spec.system === 'single';
    var width = Math.max(120, spec.width || 800);

    // 1. Analyse every voice once.
    // The shortest value in each measure sets how much room that measure needs,
    // so a few bars of 32nds do not spread the whole piece out.
    var shortIn = [];
    for (var sm = 0; sm < nMeas; sm++) shortIn.push(16);
    var data = staves.map(function (st) {
      var multi = st.voices.length > 1;
      var vs = st.voices.map(function (v, i) {
        var rule = v.stem === 'up' ? -1 : v.stem === 'down' ? 1 : multi ? (i === 0 ? -1 : 1) : 0;
        var bars = analyseVoice(v, i, meter, total, rule);
        bars.forEach(function (b, bi) {
          b.notes.concat(b.rests).forEach(function (p) { if (!p.full && bi < nMeas) shortIn[bi] = Math.min(shortIn[bi], p.len); });
        });
        return bars;
      });
      return { clef: CLEFS[st.clef] || CLEFS.treble, voices: vs, multi: multi, spec: st };
    });

    // 2. Horizontal metrics.
    var padLeft = 2.5 * ss;
    var minW = shortIn.map(function (sh) {
      return padLeft + M * (spec.pxPerTick || ss * Math.max(0.3, Math.min(0.85, 2.1 / sh)));
    });
    var labelSize = Math.max(10, 1.5 * ss);
    function labelWidth(first) {
      var w = 0;
      staves.forEach(function (s) { var t = first ? s.label : s.short; if (t) w = Math.max(w, String(t).length * labelSize * 0.54 + ss); });
      return w;
    }
    var braceW = spec.brace === 'none' || !spec.brace ? 0.3 * ss : 1.7 * ss;
    var nAcc = Math.abs(fifths), accW = fifths > 0 ? 1.02 : 0.92;
    var tsW = (Math.max(String(meter.num).length, String(meter.den).length) * 1.6 + 0.9) * ss;
    function header(first) {
      var h = { left: 0.5 * ss + labelWidth(first) + braceW };
      h.clef = h.left + 0.7 * ss;
      h.key = h.clef + 3.3 * ss;
      h.time = h.key + (nAcc ? nAcc * accW + 0.7 : 0) * ss;
      h.music = h.time + (first ? tsW : 0);
      return h;
    }
    var H0 = header(true), H1 = header(false), rightPad = 0.6 * ss;
    var counts = [];
    if (single) counts = [nMeas];
    else {
      // Fill each line greedily, then narrow the lines as far as the same number
      // of systems allows, so the last one is not left with a single measure.
      var room = function (si) { return width - rightPad - (si ? H1 : H0).music; };
      var breakAt = function (shrink) {
        var out = [], n = 0, sum = 0;
        for (var mi = 0; mi < nMeas; mi++) {
          if (n && sum + minW[mi] > room(out.length) - shrink) { out.push(n); n = 0; sum = 0; }
          n++; sum += minW[mi];
        }
        if (n) out.push(n);
        return out;
      };
      counts = breakAt(0);
      var lo = 0, hi = Math.max(0, room(1));
      for (var it = 0; it < 14 && counts.length > 1; it++) {
        var mid = (lo + hi) / 2, tryC = breakAt(mid);
        if (tryC.length === counts.length) { lo = mid; counts = tryC; } else hi = mid;
      }
    }

    // 3. Lay out systems.
    var systems = [], body = '', yCursor = 0, m0 = 0, maxW = 0;
    var noteIds = [], noteIdx = new Map();
    function indexOfNote(id) {
      var i = noteIdx.get(id);
      if (i === undefined) { i = noteIds.length; noteIds.push(id); noteIdx.set(id, i); }
      return i;
    }
    counts.forEach(function (cnt, si) {
      var H = si ? H1 : H0;
      var need = 0, k0;
      for (k0 = 0; k0 < cnt; k0++) need += minW[m0 + k0];
      var stretch = single ? 1 : Math.max(1, (width - rightPad - H.music) / need);
      // off[k] is where measure k of this system begins, past the header; pp[k] its pixels per tick.
      var off = [0], pp = [];
      for (k0 = 0; k0 < cnt; k0++) {
        var wk = minW[m0 + k0] * stretch;
        off.push(off[k0] + wk); pp.push((wk - padLeft) / M);
      }
      var sys = {
        index: si, startTick: m0 * M, endTick: (m0 + cnt) * M, m0: m0, cnt: cnt, H: H, off: off, pp: pp,
        right: H.music + off[cnt], staffY: []
      };
      sys.x = function (t) {
        var k = Math.max(0, Math.min(sys.cnt - 1, Math.floor(t / M) - sys.m0));
        return sys.H.music + sys.off[k] + padLeft + (t - (sys.m0 + k) * M) * sys.pp[k];
      };
      maxW = Math.max(maxW, sys.right + rightPad);
      body += drawSystem(sys, si === counts.length - 1);
      systems.push(sys);
      m0 += cnt;
    });
    var W = Math.ceil(single ? Math.max(maxW, width) : maxW), HT = Math.ceil(yCursor);

    function skyline(sys) {
      var n = Math.ceil(sys.right / ss) + 30, up = new Float64Array(n), dn = new Float64Array(n);
      dn.fill(4 * ss);
      function rng(x0, x1, f) { for (var i = Math.max(0, Math.floor(x0 / ss)); i <= x1 / ss && i < n; i++) f(i); }
      return {
        up: up, dn: dn,
        add: function (x0, x1, y0, y1) { rng(x0, x1, function (i) { if (y0 < up[i]) up[i] = y0; if (y1 > dn[i]) dn[i] = y1; }); },
        top: function (x0, x1) { var v = 0; rng(x0, x1, function (i) { v = Math.min(v, up[i]); }); return v; },
        bot: function (x0, x1) { var v = 4 * ss; rng(x0, x1, function (i) { v = Math.max(v, dn[i]); }); return v; }
      };
    }

    function drawSystem(sys, isLast) {
      var parts = [], skies = [];
      staves.forEach(function (st, i) {
        var sky = skyline(sys);
        skies.push(sky);
        parts.push(drawStaff(sys, i, sky, isLast));
      });

      // Thematic labels, then form labels, stacked outside whatever is there.
      var fs = Math.max(9.5, 1.38 * ss);
      (spec.marks || []).slice().sort(function (a, b) { return a.t - b.t; }).forEach(function (mk) {
        if (mk.end <= sys.startTick || mk.t >= sys.endTick || !skies[mk.staff]) return;
        var starts = mk.t >= sys.startTick, ends = mk.end <= sys.endTick;
        var x0 = starts ? sys.x(mk.t) - 0.6 * ss : sys.H.music + 0.6 * ss;
        var x1 = ends ? sys.x(mk.end - 1e-6) - 1.1 * ss : sys.right - 0.3 * ss;
        if (x1 < x0 + ss) x1 = x0 + ss;
        var tw = starts ? String(mk.text).length * fs * 0.53 : 0;
        var inline = x1 - x0 > tw + 1.6 * ss, below = mk.voice > 0, sky = skies[mk.staff];
        var tx = Math.max(sys.H.music, Math.min(x0, sys.right - tw));   // keep the text inside the system
        var span = Math.max(x1, tx + tw), h = (inline ? 0.9 : 1.5) * fs, y;
        if (below) y = sky.bot(tx, span) + 0.55 * ss; else y = sky.top(tx, span) - 0.55 * ss - h;
        sky.add(tx, span, y, y + h);
        var yl = inline ? y + h * 0.5 : below ? y + 0.1 * fs : y + h - 0.1 * fs;
        var yt = inline ? y + h * 0.5 + 0.32 * fs : below ? y + h - 0.15 * fs : y + 0.8 * fs;
        var tick = (below ? -1 : 1) * 0.45 * ss;
        var lx = inline && starts ? x0 + tw + 0.5 * ss : x0;
        parts[mk.staff] += '<g fill="' + esc(mk.color || INK) + '">' +
          (starts ? '<text x="' + r2(tx) + '" y="' + r2(yt) + '" font-family="' + SERIF + '" font-size="' + r2(fs) + '">' + esc(mk.text) + '</text>' : '') +
          '<path fill="none" stroke="' + esc(mk.color || INK) + '" stroke-width="' + r2(0.12 * ss) + '" opacity=".75" d="' +
          (starts && !inline ? 'M' + r2(lx) + ' ' + r2(yl + tick) + 'V' + r2(yl) : 'M' + r2(lx) + ' ' + r2(yl)) +
          'H' + r2(x1) + (ends ? 'v' + r2(tick) : '') + '"/></g>';
      });
      var fsS = Math.max(11, 1.75 * ss);
      (spec.sections || []).forEach(function (sc) {
        if (sc.t < sys.startTick || sc.t >= sys.endTick) return;
        var x = sys.x(sc.t) - 0.6 * ss, tw = String(sc.text).length * fsS * 0.5;
        var y = skies[0].top(x, x + tw) - 0.8 * ss;
        skies[0].add(x, x + tw, y - fsS * 0.8, y + 0.2 * fsS);
        parts[0] += '<text x="' + r2(x) + '" y="' + r2(y) + '" font-family="' + SERIF + '" font-style="italic" font-size="' + r2(fsS) + '">' + esc(sc.text) + '</text>';
      });
      if (spec.measureNumbers !== false) {
        for (var k = 0; k < (single ? sys.cnt : 1); k++) {
          var nx = k ? sys.H.music + sys.off[k] : sys.H.left, nfs = Math.max(8.5, 1.2 * ss);
          if (sys.m0 + k === 0) continue;
          var ny = skies[0].top(nx, nx + 2 * ss) - 0.6 * ss;
          skies[0].add(nx, nx + 2 * ss, ny - nfs, ny);
          parts[0] += '<text x="' + r2(nx) + '" y="' + r2(ny) + '" font-family="' + SERIF + '" font-size="' + r2(nfs) + '" opacity=".62">' + (sys.m0 + k + 1) + '</text>';
        }
      }

      // Vertical placement from the skylines.
      var i, b, mn = 0, mx = 0;
      for (b = 0; b < skies[0].up.length; b++) mn = Math.min(mn, skies[0].up[b]);
      var y = Math.round(yCursor + Math.max((spec.minTop || 1.5) * ss, -mn + 0.6 * ss)) + 0.5;
      sys.staffY.push(y);
      for (i = 1; i < nS; i++) {
        var need = (4 + (spec.minStaffGap || (spec.brace === 'brace' ? 5 : 3.6))) * ss;
        for (b = 0; b < skies[i].up.length; b++) need = Math.max(need, skies[i - 1].dn[b] - skies[i].up[b] + 0.8 * ss);
        y += Math.round(need);
        sys.staffY.push(y);
      }
      for (b = 0; b < skies[nS - 1].dn.length; b++) mx = Math.max(mx, skies[nS - 1].dn[b]);
      sys.top = sys.staffY[0]; sys.bottom = y + 4 * ss;
      sys.boxTop = yCursor;
      yCursor = y + Math.max(mx + 0.6 * ss, (4 + (spec.minBottom || 1.5)) * ss);
      sys.boxBottom = yCursor;
      if (!isLast) yCursor += 2 * ss;

      var s = '<g>' + rect(sys.H.left - 0.08 * ss, sys.top - 0.06 * ss, 0.16 * ss, sys.bottom - sys.top + 0.12 * ss);
      if (spec.brace === 'brace' && nS > 1) s += '<path d="' + bracePath(sys.H.left - 0.35 * ss, sys.top, sys.bottom, ss) + '"/>';
      if (spec.brace === 'bracket' && nS > 1) s += bracket(sys.H.left - 0.95 * ss, sys.top, sys.bottom, ss);
      staves.forEach(function (st, k) {
        var lab = sys.index ? st.short : st.label;
        if (lab) s += '<text x="' + r2(sys.H.left - braceW - 0.35 * ss) + '" y="' + r2(sys.staffY[k] + 2 * ss + labelSize * 0.34) + '" text-anchor="end" font-family="' + SERIF + '" font-size="' + r2(labelSize) + '">' + esc(lab) + '</text>';
        s += '<g transform="translate(0 ' + r2(sys.staffY[k]) + ')">' + parts[k] + '</g>';
      });
      return s + '</g>';
    }

    // Everything on one staff; y = 0 is its top line.
    function drawStaff(sys, si, sky, isLast) {
      var D = data[si], clef = D.clef, top = clef.bottom + 8, H = sys.H, s = '', i, k;
      function Y(step) { return (top - step) * ss / 2; }
      for (i = 0; i < 5; i++) s += rect(H.left, i * ss - 0.055 * ss, sys.right - H.left, 0.11 * ss);
      s += put(clef.d, H.clef, clef.y * ss, ss);
      sky.add(H.clef, H.clef + 2.6 * ss, clef.top * ss, clef.bot * ss);
      for (i = 0; i < nAcc; i++) {
        var sg = (fifths > 0 ? SIG_SHARP : SIG_FLAT)[i] + clef.shift;
        s += putAcc(fifths > 0 ? 1 : -1, H.key + i * accW * ss, Y(sg), ss);
        sky.add(H.key + i * accW * ss, H.key + (i + 1) * accW * ss, Y(sg) - 1.5 * ss, Y(sg) + ss);
      }
      if (!sys.index) {
        [meter.num, meter.den].forEach(function (n, r) {
          s += '<text transform="translate(' + r2(H.time + (tsW - 0.9 * ss) / 2 + 0.1 * ss) + ' ' + r2((2 * r + 1.96) * ss) + ') scale(1.12 1)" text-anchor="middle" font-family="\'Times New Roman\', Georgia, serif" font-weight="bold" font-size="' + r2(2.84 * ss) + '">' + n + '</text>';
        });
      }
      for (k = 1; k <= sys.cnt; k++) {
        var bx = H.music + sys.off[k];
        if (isLast && k === sys.cnt) s += rect(bx - 1.0 * ss, 0, 0.16 * ss, 4 * ss) + rect(bx - 0.5 * ss, 0, 0.5 * ss, 4 * ss);
        else s += rect(bx - 0.08 * ss, 0, 0.16 * ss, 4 * ss);
      }

      for (var m = sys.m0; m < sys.m0 + sys.cnt; m++) s += drawMeasure(m);
      return s;

      function drawMeasure(m) {
        var bars = D.voices.map(function (v) { return v[m]; });
        var out = '', all = [], byT = new Map();
        bars.forEach(function (bar) { bar.notes.forEach(function (p) { all.push(p); }); });
        all.sort(function (a, b) { return a.t - b.t || a.v - b.v; });

        // Accidentals (shared by all voices on the staff)
        var state = {};
        all.forEach(function (p) {
          p.x = p.cx = sys.x(p.t); p.y = Y(p.step); p.showAcc = false; p.accShift = 0;
          var cur = state[p.step] !== undefined ? state[p.step] : C.sigAcc(fifths, C.mod(p.step, 7));
          if (p.first && cur !== p.acc) { p.showAcc = true; state[p.step] = p.acc; }
          if (!byT.has(p.t)) byT.set(p.t, []);
          byT.get(p.t).push(p);
        });
        byT.forEach(function (ps) {
          var a = ps[0], b = ps[1];
          if (b && a.v !== b.v) {
            var d = a.step - b.step;
            var same = a.dots === b.dots && (a.val < 32 ? b.val < 32 : a.val === b.val);
            if (d === 1 || (d === 0 && !same)) b.x += (headHalfWidth(a.val) + headHalfWidth(b.val) - 0.1) * ss;
            else if (d < 0) b.x += (headHalfWidth(a.val) + headHalfWidth(b.val) + 0.12) * ss;
            if (a.showAcc && b.showAcc && Math.abs(d) < 6) b.accShift = (ACC[a.acc] || ACC[1]).w + 0.12;
          }
          var right = 0; ps.forEach(function (p) { right = Math.max(right, p.x + headHalfWidth(p.val) * ss); });
          ps.forEach(function (p) { p.dotX = (b && Math.abs(a.step - b.step) < 3 ? right : p.x + headHalfWidth(p.val) * ss) + 0.45 * ss; });
        });

        // Stem directions and lengths
        var mid = clef.bottom + 4;
        all.forEach(function (p) {
          var rule = bars[p.v].dirRule;
          p.dir = rule || (p.step >= mid ? 1 : -1);
          p.flags = flagsOf(p.val);
        });
        bars.forEach(function (bar) {
          bar.beams.forEach(function (g) {
            if (!bar.dirRule) {
              var far = 0;
              g.forEach(function (p) { if (Math.abs(p.step - mid) > Math.abs(far)) far = p.step - mid; });
              g.forEach(function (p) { p.dir = far >= 0 ? 1 : -1; });
            }
            out += drawBeam(g, m);
          });
        });
        all.forEach(function (p) {
          if (p.val >= 64 || p.beam) return;
          var len = 3.5 + (p.flags > 2 ? 0.75 * (p.flags - 2) : 0);
          var beyond = p.dir < 0 ? p.step - mid : mid - p.step;      // stem points away from the staff
          if (!p.flags && beyond > 0) len = Math.max(2.75, 3.5 - beyond * 0.15);
          p.tip = p.y + p.dir * len * ss;
          if (p.dir < 0) p.tip = Math.min(p.tip, 2 * ss); else p.tip = Math.max(p.tip, 2 * ss);
        });

        // Notes
        all.forEach(function (p) {
          var voice = D.spec.voices[p.v], col = voice.color || INK, hw = headHalfWidth(p.val);
          for (var ls = top + 2; ls <= p.step; ls += 2) out += ledger(p.x, Y(ls), hw);
          for (ls = clef.bottom - 2; ls >= p.step; ls -= 2) out += ledger(p.x, Y(ls), hw);
          p.dotY = p.y + (C.mod(p.step - clef.bottom, 2) === 0 ? (D.multi && p.v > 0 ? 0.5 : -0.5) * ss : 0);
          var g = '';
          if (p.showAcc) {
            var aw = ACC[p.acc] ? ACC[p.acc].w : 1, ax = p.cx - (hw + 0.2 + aw + p.accShift) * ss;
            g += putAcc(p.acc, ax, p.y, ss);
            sky.add(ax, ax + aw * ss, p.y - 1.4 * ss, p.y + 1.4 * ss);
          }
          g += drawNote({ x: p.x, y: p.y, val: p.val, dots: p.dots, dir: p.dir, tip: p.tip, flags: p.beam ? 0 : p.flags, dotX: p.dotX, dotY: p.dotY }, ss);
          sky.add(p.x - hw * ss, p.x + hw * ss, Math.min(p.y - 0.5 * ss, p.val < 64 ? p.tip : p.y), Math.max(p.y + 0.5 * ss, p.val < 64 ? p.tip : p.y));
          if (p.next || p.prev) {
            var side = D.multi ? (p.v ? 1 : -1) : -p.dir;
            if (p.next) {
              var over = p.next.t >= sys.endTick;
              if (!over || p.t < sys.endTick) {
                // tie direction follows the first piece so that chains agree
                p.tieSide = p.prev && p.prev.tieSide ? p.prev.tieSide : side;
                g += tie(p.x + (hw + 0.02) * ss, over ? sys.right - 0.2 * ss : sys.x(p.next.t) - (headHalfWidth(p.next.val) + 0.02) * ss, p.y, p.tieSide);
              }
            }
            if (p.prev && p.prev.t < sys.startTick && p.t === sys.startTick) {
              g += tie(H.music + 0.2 * ss, p.x - (hw + 0.02) * ss, p.y, p.prev.tieSide || side);
            }
          }
          out += '<g class="fg-n" data-n="' + indexOfNote(p.note.id) + '" style="--c:' + esc(col) + ';--h:' + hot(col) + '">' + g + '</g>';
        });

        // Rests
        var silent = bars.map(function (b) { return !b.notes.length; });
        var allSilent = silent.every(Boolean);
        bars.forEach(function (bar, v) {
          if (allSilent ? v > 0 : (D.multi && silent[v])) return;
          bar.rests.forEach(function (p) {
            var x = p.full ? H.music + (sys.off[m - sys.m0] + sys.off[m - sys.m0 + 1]) / 2 : sys.x(p.t), c = 2;
            if (D.multi && !allSilent) {
              var hh = p.val >= 64 ? [1, -0.3] : p.val >= 32 ? [0.6, 0.1] : p.val >= 16 ? [1.5, 1.5] : [p.val >= 4 ? 0.8 : 1.8, p.val >= 8 ? 1.1 : 2.1];
              var lim = v ? -Infinity : Infinity;
              all.forEach(function (o) {
                if (o.v === v || o.t >= p.t + p.len || o.t + o.len <= p.t) return;
                lim = v ? Math.max(lim, o.y / ss + 0.5) : Math.min(lim, o.y / ss - 0.5);
              });
              c = v ? 3 : 1;
              if (v) while (c - hh[0] < lim + 0.15 && c < 9) c++;
              else while (c + hh[1] > lim - 0.15 && c > -5) c--;
              sky.add(x - 0.6 * ss, x + 0.6 * ss, (c - hh[0]) * ss, (c + hh[1]) * ss);
            }
            if (p.val >= 32) {   // a displaced half / whole rest still needs its line
              var ly = p.val >= 64 ? c - 1 : c;
              if (ly < 0 || ly > 4) out += ledger(x, ly * ss, 0.62);
            }
            var rc = D.spec.voices[v].color || INK;
            out += '<g fill="' + esc(D.multi && !allSilent ? rc : INK) + '">' + drawRest(x, c * ss, p.val, p.dots, ss) + '</g>';
          });
        });
        return out;
      }

      function ledger(x, y, hw) { return rect(x - (hw + 0.36) * ss, y - 0.075 * ss, 2 * (hw + 0.36) * ss, 0.15 * ss); }

      function tie(x0, x1, y, side) {
        if (x1 - x0 < 0.8 * ss) { var c0 = (x0 + x1) / 2; x0 = c0 - 0.45 * ss; x1 = c0 + 0.45 * ss; }
        var w = x1 - x0, h = Math.min(1.1, 0.35 + w / ss * 0.055) * ss, yb = y + side * 0.42 * ss, t = 0.2 * ss;
        var a = x0 + w * 0.25, b = x1 - w * 0.25, o = side * h * 1.33, i2 = side * (h * 1.33 - t);
        sky.add(x0, x1, Math.min(yb, yb + side * h), Math.max(yb, yb + side * h));
        return '<path d="M' + r2(x0) + ' ' + r2(yb) + 'C' + r2(a) + ' ' + r2(yb + o) + ' ' + r2(b) + ' ' + r2(yb + o) + ' ' + r2(x1) + ' ' + r2(yb) +
          'C' + r2(b) + ' ' + r2(yb + i2) + ' ' + r2(a) + ' ' + r2(yb + i2) + ' ' + r2(x0) + ' ' + r2(yb) + 'Z"/>';
      }

      function drawBeam(g, m) {
        var dir = g[0].dir, n = g.length, s = '', maxF = 0;
        g.forEach(function (p) { p.sx = p.x + (dir < 0 ? 0.545 : -0.545) * ss; maxF = Math.max(maxF, p.flags); });
        var f = g[0], l = g[n - 1], w = l.sx - f.sx, dy = (l.y - f.y) * 0.5;
        // an inner note nearer the beam than both ends calls for a flat beam
        for (var i = 1; i < n - 1; i++) {
          if (dir < 0 ? g[i].y < Math.min(f.y, l.y) : g[i].y > Math.max(f.y, l.y)) dy = 0;
        }
        var lim = Math.min(1.1 * ss, w * 0.2);
        dy = Math.max(-lim, Math.min(lim, dy));
        var slope = w ? dy / w : 0, need = (maxF >= 4 ? 4.4 : maxF === 3 ? 3.65 : maxF === 2 ? 3.15 : 2.9) * ss;
        var y0 = dir < 0 ? Infinity : -Infinity;
        g.forEach(function (p) {
          var v = p.y + dir * need - slope * (p.sx - f.sx);
          y0 = dir < 0 ? Math.min(y0, v) : Math.max(y0, v);
        });
        // ledger-line groups reach back to the middle line
        var cen = y0 + dy / 2, adj = dir < 0 ? Math.min(0, 2 * ss - cen) : Math.max(0, 2 * ss - cen);
        y0 += adj;
        function by(x) { return y0 + slope * (x - f.sx); }
        g.forEach(function (p) { p.tip = by(p.sx); });
        var th = 0.5 * ss, half = 0.0625 * ss;
        function bar(xa, xb, lev) {
          var o = -dir * lev * 0.75 * ss, t = -dir * th;
          s += '<path d="M' + r2(xa) + ' ' + r2(by(xa) + o) + 'L' + r2(xb) + ' ' + r2(by(xb) + o) + 'L' + r2(xb) + ' ' + r2(by(xb) + o + t) + 'L' + r2(xa) + ' ' + r2(by(xa) + o + t) + 'Z"/>';
        }
        bar(f.sx - half, l.sx + half, 0);
        for (var lev = 1; lev < maxF; lev++) {
          for (var a = 0; a < n; a++) {
            if (g[a].flags <= lev) continue;
            var b = a; while (b + 1 < n && g[b + 1].flags > lev) b++;
            if (b > a) bar(g[a].sx - half, g[b].sx + half, lev);
            else {
              var off = g[a].t % M - meter.beats[meter.beatIndexAt(g[a].t)].t;
              var toRight = a === 0 || (a < n - 1 && off % (2 * g[a].val) === 0);
              var nb = toRight ? g[a + 1].sx : g[a - 1].sx, len = Math.min(1.1 * ss, Math.abs(nb - g[a].sx) * 0.55);
              if (toRight) bar(g[a].sx - half, g[a].sx + len, lev); else bar(g[a].sx - len, g[a].sx + half, lev);
            }
            a = b;
          }
        }
        sky.add(f.sx, l.sx, Math.min(by(f.sx), by(l.sx)), Math.max(by(f.sx), by(l.sx)));
        return '<g fill="' + esc(D.spec.voices[f.v].color || INK) + '">' + s + '</g>';
      }
    }

    // 4. Mount.
    container.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" class="fg-score" width="' + W + '" height="' + HT + '" viewBox="0 0 ' + W + ' ' + HT + '" role="img" aria-label="Sheet music">' +
      '<style>' + CSS + '</style>' + body + '<g class="fg-ghost"></g><rect class="fg-cursor" width="' + r2(Math.max(1.5, 0.22 * ss)) + '" height="0" x="0" y="0" visibility="hidden"/></svg>';
    var svg = container.firstChild, ghostG = svg.querySelector('.fg-ghost'), cursor = svg.querySelector('.fg-cursor');
    var els = noteIds.map(function () { return []; });
    svg.querySelectorAll('.fg-n').forEach(function (e) { els[+e.getAttribute('data-n')].push(e); });
    var active = new Set(), cw = Math.max(1.5, 0.22 * ss), curSys = null;

    function sysAt(tick) {
      for (var i = 0; i < systems.length; i++) if (tick < systems[i].endTick) return systems[i];
      return systems[systems.length - 1];
    }
    function mark(id, on) {
      var i = noteIdx.get(id); if (i === undefined) return;
      els[i].forEach(function (e) { e.classList.toggle('fg-on', on); });
    }

    var layout = {
      svg: svg, width: W, height: HT,
      systems: systems.map(function (s) {
        return { index: s.index, top: s.boxTop, bottom: s.boxBottom, startTick: s.startTick, endTick: s.endTick };
      }),
      xOfTick: function (tick) { var s = sysAt(tick); return { system: s.index, x: s.x(tick) }; },
      yOfStep: function (sys, staff, step) {
        return systems[sys].staffY[staff] + (data[staff].clef.bottom + 8 - step) * ss / 2;
      },
      locate: function (clientX, clientY) {
        var r = svg.getBoundingClientRect();
        if (!r.width || clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) return null;
        var x = (clientX - r.left) * W / r.width, y = (clientY - r.top) * HT / r.height;
        var s = systems[0], best = Infinity;
        systems.forEach(function (o) { var d = Math.max(o.boxTop - y, y - o.boxBottom, 0); if (d < best) { best = d; s = o; } });
        var staff = 0; best = Infinity;
        s.staffY.forEach(function (sy, i) { var d = Math.abs(y - sy - 2 * ss); if (d < best) { best = d; staff = i; } });
        var k = 0;
        while (k < s.cnt - 1 && x - s.H.music >= s.off[k + 1]) k++;
        var off = (x - s.H.music - s.off[k] - padLeft) / s.pp[k];
        var tick = (s.m0 + k) * M + Math.max(0, Math.min(M, off));
        var bottom = data[staff].clef.bottom, step = Math.round(bottom + 8 - (y - s.staffY[staff]) / (ss / 2));
        return { system: s.index, staff: staff, tick: tick, step: Math.max(bottom - 6, Math.min(bottom + 14, step)) };
      },
      setCursor: function (tick) {
        if (tick === null || tick === undefined || !isFinite(tick)) { cursor.setAttribute('visibility', 'hidden'); curSys = null; return; }
        tick = Math.max(0, Math.min(total, tick));
        var s = sysAt(tick), x = s.x(tick), into = tick % M;
        // glide over the barline instead of jumping across its padding
        if (into > M - 2 && tick - into + M < s.endTick) {
          var a = s.x(tick - into + M - 2); x = a + (s.x(tick - into + M) - a) * (into - M + 2) / 2;
        }
        if (curSys !== s) {
          cursor.setAttribute('y', r2(s.top - 1.2 * ss)); cursor.setAttribute('height', r2(s.bottom - s.top + 2.4 * ss));
          cursor.setAttribute('visibility', 'visible'); curSys = s;
        }
        cursor.setAttribute('x', r2(x - cw / 2));
      },
      setActive: function (ids) {
        var next = new Set(ids || []);
        active.forEach(function (id) { if (!next.has(id)) mark(id, false); });
        next.forEach(function (id) { if (!active.has(id)) mark(id, true); });
        active = next;
      },
      elementsOf: function (id) { var i = noteIdx.get(id); return i === undefined ? [] : els[i].slice(); },
      /** Editor preview: {t, staff, step, ticks, dotted, acc (number|null = none shown), rest, ok}, or null. */
      setGhost: function (g) {
        if (!g) { ghostG.innerHTML = ''; return; }
        var s = sysAt(g.t), x = s.x(g.t), sy = s.staffY[g.staff], b = data[g.staff].clef.bottom, h = '', y;
        if (g.rest) h = drawRest(x, sy + 2 * ss, g.ticks, g.dotted ? 1 : 0, ss);
        else {
          y = sy + (b + 8 - g.step) * ss / 2;
          var hw = headHalfWidth(g.ticks), fl = flagsOf(g.ticks), dir = g.step >= b + 4 ? 1 : -1, ls;
          for (ls = b + 10; ls <= g.step; ls += 2) h += rect(x - (hw + 0.36) * ss, sy + (b + 8 - ls) * ss / 2 - 0.075 * ss, 2 * (hw + 0.36) * ss, 0.15 * ss);
          for (ls = b - 2; ls >= g.step; ls -= 2) h += rect(x - (hw + 0.36) * ss, sy + (b + 8 - ls) * ss / 2 - 0.075 * ss, 2 * (hw + 0.36) * ss, 0.15 * ss);
          var tip = y + dir * (3.5 + (fl > 2 ? 0.75 : 0)) * ss, mid = sy + 2 * ss;
          tip = dir < 0 ? Math.min(tip, mid) : Math.max(tip, mid);
          if (ACC[g.acc]) h += putAcc(g.acc, x - (hw + 0.2 + ACC[g.acc].w) * ss, y, ss);
          h += drawNote({ x: x, y: y, val: g.ticks, dots: g.dotted ? 1 : 0, dir: dir, tip: tip, flags: fl, dotX: x + (hw + 0.45) * ss, dotY: y - (C.mod(g.step - b, 2) === 0 ? 0.5 * ss : 0) }, ss);
        }
        ghostG.setAttribute('class', 'fg-ghost' + (g.ok === false ? ' fg-no' : ''));
        ghostG.innerHTML = h;
      },
      destroy: function () { if (svg.parentNode) svg.parentNode.removeChild(svg); els = []; noteIdx.clear(); active.clear(); }
    };
    return layout;
  }

  function bracePath(x, y0, y1, ss) {
    var h = y1 - y0, pts = [[0, 0, 0.05], [-0.50, 0.07, 0.30], [-0.62, 0.20, 0.48], [-0.44, 0.35, 0.40], [-0.50, 0.44, 0.22], [-1.10, 0.5, 0.05]];
    var up = pts.map(function (p) { return [x + p[0] * ss, y0 + p[1] * h, p[2] * ss]; });
    var dn = pts.map(function (p) { return [x + p[0] * ss, y1 - p[1] * h, p[2] * ss]; });
    return brush(up, 10) + brush(dn, 10);
  }
  function bracket(x, y0, y1, ss) {
    var w = 0.45 * ss, e = 0.35 * ss;
    function tip(y, d) {
      return '<path d="M' + r2(x) + ' ' + r2(y) + 'V' + r2(y - d * 0.35 * ss) + 'C' + r2(x + 0.9 * ss) + ' ' + r2(y - d * 0.4 * ss) + ' ' + r2(x + 1.35 * ss) + ' ' + r2(y - d * 0.65 * ss) + ' ' + r2(x + 1.7 * ss) + ' ' + r2(y - d * 1.05 * ss) +
        'C' + r2(x + 1.45 * ss) + ' ' + r2(y - d * 0.35 * ss) + ' ' + r2(x + 1.0 * ss) + ' ' + r2(y) + ' ' + r2(x + w) + ' ' + r2(y + d * 0.05 * ss) + 'Z"/>';
    }
    return rect(x, y0 - e, w, y1 - y0 + 2 * e) + tip(y0 - e, 1) + tip(y1 + e, -1);
  }

  // ── Palette icons ──────────────────────────────────────────────────────
  function icon(kind, ticks) {
    var ss = 7, s = '';
    if (kind === 'note') {
      var fl = flagsOf(ticks), x = ticks >= 64 ? 14 : fl ? 10.5 : 12.5, y = ticks >= 64 ? 18 : 29.5;
      s = drawNote({ x: x, y: y, val: ticks, dots: 0, dir: -1, tip: 5 - (fl > 2 ? 2 : 0), flags: fl }, ss);
    } else if (kind === 'rest') {
      var line = ticks >= 32 ? rect(7, 17.6, 14, 0.9) : '';
      s = line + (ticks >= 64 ? put(G.restWhole, 14, 18, 8) : ticks >= 32 ? put(G.restHalf, 14, 18, 8) :
        ticks >= 16 ? put(G.restQuarter, 14, 18, 8.5) : put(HOOKS[flagsOf(ticks)], 14, ticks >= 8 ? 16 : ticks >= 4 ? 13.5 : 16.5, 7.5));
    } else if (kind === 'sharp') s = put(G.sharp, 9, 18, 10);
    else if (kind === 'flat') s = put(G.flat, 9.5, 22, 10);
    else if (kind === 'natural') s = put(G.natural, 10.6, 18, 10);
    else if (kind === 'dot') s = put(G.headBlack, 11, 18, 9) + '<circle cx="22" cy="18" r="2.2"/>';
    else if (kind === 'eraser') {
      s = '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">' +
        '<path d="M5.6 20.9L15.4 9.6a2 2 0 0 1 2.8-.2l4.6 4a2 2 0 0 1 .2 2.8L13.6 26.9H9.3l-3.5-3.1a2 2 0 0 1-.2-2.9Z"/><path d="M10.4 15.4L17.8 21.7M9.3 26.9H23.5"/></g>';
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 36" width="28" height="36" fill="currentColor" aria-hidden="true">' + s + '</svg>';
  }

  F.Notation = { render: render, icon: icon, split: split };
  if (typeof module !== 'undefined' && module.exports) module.exports = F;
})(typeof window !== 'undefined' ? window : globalThis);
