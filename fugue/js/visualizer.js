/*
 * visualizer.js — a canvas view that shows how the parts of a fugue relate
 * while it plays. Two regions: the form map (the whole piece at a glance) and
 * the scroll (pitch against time, flowing right to left through a "now" line).
 *
 *   var viz = Fugue.Visualizer.create(host, { getTick, isPlaying, onSeek });
 *   viz.setScore(score | null); viz.setMode('voice' | 'theme');
 *   viz.setWindow(measures | null); viz.resize(); viz.redraw(); viz.destroy();
 *
 * Nearly everything on screen is a pure function of the current tick, so
 * scrubbing and playing look the same; only three things have a life of their
 * own and need frames to settle: the glide after a jump (`glide`), the voice
 * names easing to their pitch, and `live` (how much playback shimmer to show).
 *
 * The vertical axis is DIATONIC (staff steps, chromatic inflections nudged),
 * not semitones: a subject and its answer then have the same silhouette and
 * an inversion is an exact mirror image, which is the point of the picture.
 */
(function (root) {
  'use strict';
  var F = root.Fugue = root.Fugue || {};

  var SERIF = "'Palatino Linotype', 'Book Antiqua', Palatino, Georgia, serif";
  var SANS = 'system-ui, -apple-system, "Segoe UI", sans-serif';
  var BG_TOP = '#0E1020', BG_BOTTOM = '#171A33', TEXT = '#ECEBF5', MUTED = '#A3A7C2';
  var MAIN = { subject: true, answer: true };
  var NOW_AT = 0.3;                    // where the now line sits, as a fraction of the width
  var DASH = [3, 5], NO_DASH = [];
  var NUM_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function ramp(x, a, b) { return clamp((x - a) / (b - a), 0, 1); }
  function smooth(x) { return x * x * (3 - 2 * x); }

  /** Index of the first note in `notes` (sorted, non-overlapping) that ends after `tick`. */
  function firstEndingAfter(notes, tick) {
    var lo = 0, hi = notes.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (notes[mid].t + notes[mid].dur > tick) hi = mid; else lo = mid + 1;
    }
    return lo;
  }
  /** Index of the last item with .t <= tick (0 when none). */
  function lastStartedAt(items, tick) {
    var lo = 0, hi = items.length - 1, best = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (items[mid].t <= tick) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
  }

  /** How strongly an entry is "sounding" at a tick: 0…1 with soft edges. */
  function activation(e, tick) {
    return smooth(ramp(tick, e.t - 3, e.t + 4)) * (1 - smooth(ramp(tick, e.end - 1, e.end + 14)));
  }

  function rrect(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function fillR(ctx, x, y, w, h, r) { ctx.beginPath(); rrect(ctx, x, y, w, h, r); ctx.fill(); }
  function strokeR(ctx, x, y, w, h, r) { ctx.beginPath(); rrect(ctx, x, y, w, h, r); ctx.stroke(); }

  function tracking(ctx, px) { if ('letterSpacing' in ctx) ctx.letterSpacing = px + 'px'; }

  // ── What is happening, in words ────────────────────────────────────────
  function listNames(names) {
    if (names.length < 2) return names[0] || '';
    return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }
  function capital(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  function entryPhrase(e, vname) {
    var where = ' in the ' + vname(e.voice);
    if (e.variant === 'inversion') return e.kind + ' upside down' + where;
    if (e.variant === 'augmentation') return e.kind + ' at half speed' + where;
    if (e.variant === 'diminution') return e.kind + ' at double speed' + where;
    return e.kind + where;
  }

  /** One-line descriptions for every span between entry/section boundaries: [{t, text}]. */
  function describe(score, groups) {
    var vname = function (i) { return score.voices[i].name.toLowerCase() + (/^(Upper|Lower)$/.test(score.voices[i].name) ? ' voice' : ''); };
    var cuts = { 0: 1 };
    score.entries.forEach(function (e) { cuts[e.t] = 1; cuts[e.end] = 1; });
    score.sections.forEach(function (s) { cuts[s.t] = 1; });
    score.voices.forEach(function (v) { if (v.notes.length) cuts[v.notes[0].t] = 1; });
    var ts = Object.keys(cuts).map(Number).filter(function (t) { return t < score.totalTicks; })
      .sort(function (a, b) { return a - b; });

    return ts.map(function (t) {
      var sec = score.sections[lastStartedAt(score.sections, t)] || { type: '', t: 0, end: 0 };
      var on = score.entries.filter(function (e) { return e.t <= t && e.end > t; });
      var pick = function (k) { return on.filter(function (e) { return e.kind === k; }); };
      var mains = on.filter(function (e) { return MAIN[e.kind]; });
      var cs = pick('countersubject'), pedal = pick('pedal')[0], motifs = pick('motif');
      var overPedal = pedal ? ' over a ' + (/pedal/i.test(pedal.label) ? pedal.label.toLowerCase() : 'pedal') : '';
      var group = groups.filter(function (g) { return g.t <= t && g.end > t; })[0];
      var text;

      if (group) {
        text = 'Stretto: ' + (group.voices.length > 1
          ? NUM_WORDS[group.voices.length] + ' voices chase the subject — ' + listNames(group.voices.map(vname))
          : 'the subject overlaps itself in the ' + vname(group.voices[0])) + overPedal;
      } else if (mains.length) {
        text = listNames(mains.map(function (e) { return entryPhrase(e, vname); }));
        var entered = score.voices.filter(function (v) { return v.notes.length && v.notes[0].t <= t; }).length;
        if (cs.length) {
          text += (cs[0].voice > mains[0].voice ? ' over' : ' beneath') + ' the countersubject in the ' + vname(cs[0].voice);
        } else if (entered === 1) text += ', alone';
        text = capital(text + overPedal);
      } else if (sec.type === 'episode' || motifs.length) {
        var seen = {}, vs = [];
        score.entries.forEach(function (e) {
          if (e.kind === 'motif' && e.t < sec.end && e.end > sec.t && !seen[e.voice]) { seen[e.voice] = 1; vs.push(e.voice); }
        });
        vs.sort();
        text = 'Episode: ' + (vs.length > 1
          ? 'a motif from the subject passed ' + (vs.length > 2 ? 'among ' : 'between ') + listNames(vs.map(vname))
          : vs.length ? 'a motif from the subject spun out in the ' + vname(vs[0])
            : 'free sequences lead to a new key') + overPedal;
      } else if (cs.length) {
        text = 'Countersubject in the ' + vname(cs[0].voice) + overPedal;
      } else if (sec.type === 'coda') {
        text = 'Coda: the voices gather for the final cadence' + overPedal;
      } else if (pedal) {
        text = 'Free counterpoint' + overPedal;
      } else if (sec.type === 'exposition') {
        // Nothing has sounded yet when the subject opens with a rest.
        text = score.voices.some(function (v) { return v.notes.length && v.notes[0].t <= t; })
          ? 'A short link before the next entry' : 'The subject is about to enter';
      } else text = 'Free counterpoint between entries';
      return { t: t, text: text };
    });
  }

  /** Clusters of overlapping stretto entries: [{t, end, a, b, voices, entries}]; a…b is where they overlap. */
  function strettoGroups(score) {
    var es = score.entries.filter(function (e) { return e.stretto && MAIN[e.kind]; })
      .sort(function (a, b) { return a.t - b.t; });
    var out = [], g = null;
    es.forEach(function (e) {
      if (g && e.t < g.end) {
        if (g.entries.length === 1) { g.a = e.t; g.b = Math.min(g.end, e.end); }
        else g.b = Math.max(g.b, Math.min(g.end, e.end));
        g.entries.push(e); g.end = Math.max(g.end, e.end);
      } else { g = { t: e.t, end: e.end, a: 0, b: 0, entries: [e], voices: [] }; out.push(g); }
    });
    out = out.filter(function (x) { return x.entries.length > 1; });
    out.forEach(function (x) {
      x.entries.forEach(function (e) { if (x.voices.indexOf(e.voice) < 0) x.voices.push(e.voice); });
    });
    return out;
  }

  // ════════════════════════════════════════════════════════════════════════
  function create(host, opts) {
    opts = opts || {};
    var getTick = opts.getTick || function () { return 0; };
    var isPlaying = opts.isPlaying || function () { return false; };
    var onSeek = opts.onSeek || function () {};
    var Theme = F.Theme;
    var doc = host.ownerDocument, win = doc.defaultView;

    var canvas = doc.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:pan-y;';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Fugue visualizer');
    if (win.getComputedStyle(host).position === 'static') host.style.position = 'relative';
    if (!host.clientHeight) host.style.minHeight = '460px';
    host.appendChild(canvas);
    var ctx = canvas.getContext('2d', { alpha: false });
    var bgC = doc.createElement('canvas'), edgeC = doc.createElement('canvas'), mapC = doc.createElement('canvas'), nowC = doc.createElement('canvas');
    var calm = !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);

    // State
    var score = null, mode = 'voice', windowSetting = null;
    var W = 0, H = 0, dpr = 1, dirty = true, raf = 0, dead = false;
    var tick = 0, view = 0, glide = 0, live = 0, lastNow = 0;
    var nameY = [], drag = null, hoverX = -1, pendingSeek = null;
    var L = null;                       // layout: everything that depends on size and score
    var items = [], groups = [], lines = [];
    var sprites = {};

    function glowSprite(color) {
      if (sprites[color]) return sprites[color];
      var c = doc.createElement('canvas'); c.width = c.height = 128;
      var g = c.getContext('2d'), r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      r.addColorStop(0, color); r.addColorStop(0.25, color + '88'); r.addColorStop(0.6, color + '22'); r.addColorStop(1, color + '00');
      g.fillStyle = r; g.fillRect(0, 0, 128, 128);
      return (sprites[color] = c);
    }
    function voiceColor(v) { return Theme.voices[score.voices[v].colorIndex].glow; }
    function roleColor(x) { return (Theme.roles[Theme.roleKey(x)] || Theme.roles.free).glow; }

    // ── Score ────────────────────────────────────────────────────────────
    function setScore(s) {
      score = s && s.voices && s.voices.length ? s : null;
      items = []; groups = []; lines = []; nameY = []; glide = 0; drag = null; pendingSeek = null;
      if (score) {
        groups = strettoGroups(score);
        lines = describe(score, groups);
        var byId = {};
        items = score.entries.map(function (e) {
          var it = {
            e: e, t: e.t, end: e.end, main: !!MAIN[e.kind], motif: e.kind === 'motif', color: roleColor(e), voiceColor: voiceColor(e.voice),
            notes: score.voices[e.voice].notes.filter(function (n) { return n.entry === e.id; }),
            ref: null, prev: null, tag: '', tagW: 0, tagY: 0, ribbon: null, spine: null, x: 0, act: 0
          };
          byId[e.id] = it;
          return it;
        }).filter(function (it) { return it.notes.length; });
        items.forEach(function (it) {
          var r = byId[it.e.ref];
          it.ref = r && r !== it && r.notes.length ? r : null;
        });
        groups.forEach(function (g) {
          for (var i = 1; i < g.entries.length; i++) byId[g.entries[i].id].prev = byId[g.entries[i - 1].id];
        });
        // Entries drawn last sit on top: motifs, countersubjects, then the subject itself.
        items.sort(function (a, b) { return (a.main - b.main) || (a.t - b.t); });
      }
      layout();
    }

    // ── Layout ───────────────────────────────────────────────────────────
    function measureText(font, text, track) {
      ctx.font = font; tracking(ctx, track || 0);
      var w = ctx.measureText(text).width;
      tracking(ctx, 0);
      return w;
    }
    function sizeCanvas(c, w, h) { c.width = Math.max(1, Math.round(w * dpr)); c.height = Math.max(1, Math.round(h * dpr)); }

    function resize() {
      if (dead) return;
      var w = host.clientWidth, h = host.clientHeight;
      if (w < 40 || h < 40) return;
      var d = Math.min(2, win.devicePixelRatio || 1);
      if (w === W && h === H && d === dpr) return;
      W = w; H = h; dpr = d;
      sizeCanvas(canvas, W, H);
      layout();
    }

    function layout() {
      dirty = true; L = null;
      if (!W) return;
      paintBackground();
      if (!score) return;
      var V = score.voices.length, meter = score.meter;
      L = {};
      // Form map
      L.mapX = 30; L.mapW = W - L.mapX - 16;
      L.laneH = V === 2 ? 14 : V === 3 ? 12 : 10;
      L.bandY = 12; L.bandH = 20; L.laneY = L.bandY + L.bandH + 5;
      L.mapBottom = L.laneY + V * L.laneH + 6;
      // Scroll
      L.capY = L.mapBottom + 10;
      L.stageY = L.capY + 48;
      L.legendY = H - 13;
      L.numY = H - 32;
      L.top = L.stageY + 22; L.bottom = Math.max(L.top + 60, L.numY - 12);
      L.left = 78;
      L.nowX = Math.max(L.left + 60, Math.round(W * NOW_AT));
      var ticks = windowSetting ? windowSetting * meter.measure : Math.max(meter.measure, 300) * clamp(W / 1100, 0.6, 1.35);
      L.px = W / ticks;

      var lo = Infinity, hi = -Infinity;
      score.voices.forEach(function (v) {
        v.notes.forEach(function (n) { var p = pos(n); if (p < lo) lo = p; if (p > hi) hi = p; });
      });
      if (lo > hi) { lo = 24; hi = 36; }
      if (hi - lo < 12) { var pad = (12 - hi + lo) / 2; lo -= pad; hi += pad; }
      L.lo = lo - 0.8; L.hi = hi + 1.6;
      L.row = (L.bottom - L.top) / (L.hi - L.lo);
      L.noteH = clamp(L.row * 1.02, 5, 15);
      L.freeH = Math.max(2.5, L.noteH * 0.46);

      // Per-note vertical centre, indexed the same way as voice.notes.
      L.ys = score.voices.map(function (v) {
        var a = new Float32Array(v.notes.length);
        for (var i = 0; i < a.length; i++) a[i] = yOf(pos(v.notes[i]));
        return a;
      });
      var g = ctx.createLinearGradient(0, L.stageY, 0, L.numY);
      g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(0.12, 'rgba(255,255,255,0.75)');
      g.addColorStop(0.88, 'rgba(255,255,255,0.75)'); g.addColorStop(1, 'rgba(255,255,255,0)');
      L.nowGrad = g;

      items.forEach(buildRibbon);
      placeTags();
      fitLines();
      buildLegend();
      paintNowGlow();
      paintMap();
    }

    function pos(n) {
      return n.step + 0.36 * (n.acc - F.Core.sigAcc(score.key.fifths, F.Core.mod(n.step, 7)));
    }
    function yOf(p) { return L.bottom - (p - L.lo) * L.row; }

    /** Ribbon geometry in pixels, relative to the entry's onset. */
    function buildRibbon(it) {
      var xs = [], ys = [], i;
      it.notes.forEach(function (n) {
        var x0 = (n.t - it.t) * L.px, w = n.dur * L.px, y = yOf(pos(n));
        if (w > 44) { xs.push(x0 + 16, x0 + w - 16); ys.push(y, y); }
        else { xs.push(x0 + w / 2); ys.push(y); }
      });
      var last = it.notes[it.notes.length - 1];
      xs.unshift(-7); ys.unshift(ys[0]);
      xs.push((last.t + last.dur - it.t) * L.px + 5); ys.push(ys[ys.length - 1]);
      var n = xs.length, m = new Array(n), d = [];
      // Monotone cubic: no overshoot, so the ribbon never suggests a pitch that is not there.
      for (i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(0.01, xs[i + 1] - xs[i]));
      m[0] = m[n - 1] = 0;
      for (i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : 2 * d[i - 1] * d[i] / (d[i - 1] + d[i]);
      var half = L.noteH / 2 + (it.main ? clamp(L.row * 0.75, 4, 9) : it.e.kind === 'pedal' ? 3 : clamp(L.row * 0.45, 3, 5));
      it.half = half;
      var trace = function (path, off, back) {
        for (var k = 1; k < n; k++) {
          var a = back ? n - k : k - 1, b = back ? n - 1 - k : k, h = (xs[b] - xs[a]) / 3;
          path.bezierCurveTo(xs[a] + h, ys[a] + m[a] * h + off, xs[b] - h, ys[b] - m[b] * h + off, xs[b], ys[b] + off);
        }
      };
      var p = new win.Path2D(), e = xs[n - 1];
      p.moveTo(xs[0], ys[0] - half);
      trace(p, -half, false);
      p.bezierCurveTo(e + half * 0.9, ys[n - 1] - half, e + half * 0.9, ys[n - 1] + half, e, ys[n - 1] + half);
      trace(p, half, true);
      p.bezierCurveTo(xs[0] - half * 0.9, ys[0] + half, xs[0] - half * 0.9, ys[0] - half, xs[0], ys[0] - half);
      p.closePath();
      it.ribbon = p;
      var s = new win.Path2D();
      s.moveTo(xs[0], ys[0]); trace(s, 0, false);
      it.spine = s; it.halo = null;
      it.y0 = ys[0];
    }

    /** The soft light around a subject: many strokes, so painted once, at half size, and kept. */
    function haloFor(it, color) {
      if (it.halo && it.halo.color === color) return it.halo;
      var pad = it.half * 3, lo = Infinity, hi = -Infinity;
      it.notes.forEach(function (n) { var y = yOf(pos(n)); lo = Math.min(lo, y); hi = Math.max(hi, y); });
      var h = { color: color, x: -pad - 8, y: lo - pad, w: (it.end - it.t) * L.px + pad * 2 + 16, h: hi - lo + pad * 2, canvas: doc.createElement('canvas') };
      var scale = Math.min(0.5, 3000 / h.w);
      h.canvas.width = Math.ceil(h.w * scale); h.canvas.height = Math.ceil(h.h * scale);
      var g = h.canvas.getContext('2d');
      g.scale(h.canvas.width / h.w, h.canvas.height / h.h); g.translate(-h.x, -h.y);
      g.lineCap = g.lineJoin = 'round'; g.strokeStyle = color; g.globalAlpha = 0.022;
      for (var k = 0; k < 12; k++) { g.lineWidth = it.half * (5.4 - k * 0.3); g.stroke(it.spine); }
      return (it.halo = h);
    }

    var TAG_FONT = '600 9.5px ' + SERIF, TAG_H = 15;
    /** Pick each tag's text and a height where it hides as little music as possible. */
    function placeTags() {
      var placed = [];
      items.slice().sort(function (a, b) { return (b.main - a.main) || (a.t - b.t); }).forEach(function (it) {
        var e = it.e, voice = score.voices[e.voice].name, room = it.main ? Infinity : (it.end - it.t) * L.px + 26;
        var label = it.motif ? (e.variant ? e.label : 'Motif') : e.label;
        var forms = it.motif ? [label + ' · ' + voice, label] : [label + ' · ' + voice + ' · ' + e.key, label + ' · ' + voice, label];
        for (var f = 0; f < forms.length; f++) {
          it.tag = forms[f].toUpperCase();
          it.tagW = measureText(TAG_FONT, it.tag, 0.9) + 14;
          if (it.tagW <= room) break;
        }
        if (it.tagW > room && it.motif) { it.tag = ''; return; }
        var x0 = it.t * L.px - 6, x1 = x0 + it.tagW, up = Infinity, down = -Infinity;
        it.notes.forEach(function (n) {
          if (n.t * L.px < x1 && (n.t + n.dur) * L.px > x0) { var y = yOf(pos(n)); up = Math.min(up, y); down = Math.max(down, y); }
        });
        var best = Infinity;
        for (var k = 0; k < 14; k++) {
          var below = k % 2, step = k >> 1;
          var y = below ? down + it.half + 3 + step * 8 : up - it.half - TAG_H - 3 - step * 8;
          var cost = step * 0.9 + below * 1.2;
          if (y < L.top - 14 || y + TAG_H > L.bottom + 8) cost += 60;
          for (var v = 0; v < score.voices.length; v++) {
            var ns = score.voices[v].notes;
            for (var i = firstEndingAfter(ns, x0 / L.px); i < ns.length && ns[i].t * L.px < x1; i++) {
              var h = (ns[i].entry >= 0 ? L.noteH : L.freeH) / 2 + 1;
              if (L.ys[v][i] + h > y && L.ys[v][i] - h < y + TAG_H) cost += ns[i].entry >= 0 ? 2.5 : 1;
            }
          }
          for (var q = 0; q < placed.length; q++) {
            var o = placed[q];
            if (o.x0 < x1 + 4 && o.x1 > x0 - 4 && o.y < y + TAG_H + 2 && o.y + TAG_H + 2 > y) cost += 25;
          }
          if (cost < best) { best = cost; it.tagY = y; }
        }
        it.tagY = clamp(it.tagY, L.top - 14, L.bottom - TAG_H + 8);
        placed.push({ x0: x0, x1: x1, y: it.tagY });
      });
    }

    /** Fit each description to the caption width once, instead of every frame. */
    function fitLines() {
      var max = W - 40;
      lines.forEach(function (l) {
        for (l.size = 14; l.size > 11; l.size--) if (measureText('italic ' + l.size + 'px ' + SERIF, l.text) <= max) break;
        l.font = 'italic ' + l.size + 'px ' + SERIF;
        l.shown = l.text;
        while (measureText(l.font, l.shown) > max && l.shown.length > 8) l.shown = l.shown.slice(0, -5).replace(/[\s,·—]+$/, '') + '…';
      });
    }

    function buildLegend() {
      var voices = score.voices.map(function (v) { return { text: v.name, color: Theme.voices[v.colorIndex].glow, ring: false }; });
      var present = {}, roles = [];
      items.forEach(function (it) { present[Theme.roleKey(it.e)] = true; });
      Object.keys(Theme.roles).forEach(function (k) { if (present[k]) roles.push({ text: Theme.roles[k].label, color: Theme.roles[k].glow, ring: mode === 'voice' }); });
      if (mode === 'theme') roles.push({ text: 'Free', color: Theme.roles.free.glow, ring: false });
      var font = '11px ' + SANS, w = function (list) {
        return list.reduce(function (s, l) { l.w = measureText(font, l.text) + 27; return s + l.w; }, 0);
      };
      var list = mode === 'theme' ? roles : voices.concat(roles);
      if (mode === 'voice' && w(list) > W - 30) list = voices;
      var total = w(list), scale = Math.min(1, (W - 30) / total);
      L.legend = list; L.legendFont = font; L.legendScale = scale; L.legendX = W - 16 - (total - 14) * scale;
      L.legendSplit = mode === 'voice' && list.length > voices.length ? voices.length : -1;
    }

    /** Soft light trailing the now line, faded on all four sides. */
    function paintNowGlow() {
      sizeCanvas(nowC, 90, L.numY - L.stageY);
      var g = nowC.getContext('2d'), h = nowC.height, a = g.createLinearGradient(0, 0, nowC.width, 0);
      a.addColorStop(0, 'rgba(150,165,255,0)'); a.addColorStop(0.83, 'rgba(150,165,255,0.13)'); a.addColorStop(1, 'rgba(150,165,255,0)');
      g.fillStyle = a; g.fillRect(0, 0, nowC.width, h);
      g.globalCompositeOperation = 'destination-in';
      a = g.createLinearGradient(0, 0, 0, h);
      a.addColorStop(0, 'rgba(0,0,0,0)'); a.addColorStop(0.3, '#000'); a.addColorStop(0.7, '#000'); a.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = a; g.fillRect(0, 0, nowC.width, h);
    }

    // ── Cached backdrops ─────────────────────────────────────────────────
    function paintBackground() {
      sizeCanvas(bgC, W, H); sizeCanvas(edgeC, W, H);
      var g = bgC.getContext('2d', { alpha: false }), a;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      a = g.createLinearGradient(0, 0, 0, H); a.addColorStop(0, BG_TOP); a.addColorStop(1, BG_BOTTOM);
      g.fillStyle = a; g.fillRect(0, 0, W, H);
      a = g.createRadialGradient(W * NOW_AT, H * 0.62, 0, W * NOW_AT, H * 0.62, W * 0.55);
      a.addColorStop(0, 'rgba(88,98,190,0.16)'); a.addColorStop(1, 'rgba(88,98,190,0)');
      g.fillStyle = a; g.fillRect(0, 0, W, H);
      a = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.5, W / 2, H / 2, Math.max(W, H) * 0.72);
      a.addColorStop(0, 'rgba(5,6,16,0)'); a.addColorStop(1, 'rgba(5,6,16,0.55)');
      g.fillStyle = a; g.fillRect(0, 0, W, H);
      // The same backdrop, opaque only at the sides: laid over the scroll so music dissolves at the edges.
      g = edgeC.getContext('2d');
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'source-over';
      g.drawImage(bgC, 0, 0);
      g.setTransform(dpr, 0, 0, dpr, 0, 0); g.globalCompositeOperation = 'destination-in';
      a = g.createLinearGradient(0, 0, W, 0);
      a.addColorStop(0, '#000'); a.addColorStop(58 / W, 'rgba(0,0,0,0.92)'); a.addColorStop(112 / W, 'rgba(0,0,0,0)');
      a.addColorStop(1 - 70 / W, 'rgba(0,0,0,0)'); a.addColorStop(1, 'rgba(0,0,0,0.95)');
      g.fillStyle = a; g.fillRect(0, 0, W, H);
    }

    function mapXOf(t) { return L.mapX + t / score.totalTicks * L.mapW; }
    function blockRect(it) {                    // geometry of an entry in the form map → L.bx, by, bw, bh
      var y = L.laneY + it.e.voice * L.laneH, h = L.laneH - 2;
      var f = it.main ? 1 : it.e.kind === 'pedal' ? 0.34 : it.motif ? 0.5 : 0.7;
      L.bx = mapXOf(it.t) + 0.5; L.bw = Math.max(2, mapXOf(it.end) - L.bx - 0.5);
      L.bh = h * f; L.by = it.e.kind === 'pedal' ? y + 1 + h - L.bh : y + 1 + (h - L.bh) / 2;
    }
    var BLOCK_TEXT = { subject: 'S', answer: 'A', countersubject: 'CS', inversion: 'INV', augmentation: 'AUG', diminution: 'DIM' };
    function drawBlock(g, it, alpha) {
      blockRect(it);
      g.globalAlpha = alpha; g.fillStyle = it.color;
      fillR(g, L.bx, L.by, L.bw, L.bh, 3);
      var s = BLOCK_TEXT[Theme.roleKey(it.e)];
      if (s && L.bh >= 7 && L.bw > s.length * 6 + 6) {
        g.globalAlpha = Math.min(1, alpha + 0.2); g.fillStyle = '#12142A';
        g.font = '700 7.5px ' + SANS; g.textAlign = 'left'; g.textBaseline = 'middle';
        g.fillText(s, L.bx + 4, L.by + L.bh / 2 + 0.5);
      }
    }
    function shortSection(name) {
      return name.replace(/^Exposition/, 'Expo.').replace(/^Episode/, 'Ep.').replace(/^Middle entr(y|ies)/, 'Entry').replace(/^Stretto/, 'Str.');
    }

    function paintMap() {
      sizeCanvas(mapC, W, L.mapBottom + 4);
      var g = mapC.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      L.secText = score.sections.map(function (s) {
        var w = mapXOf(s.end) - mapXOf(s.t) - 12;
        var full = measureText('12px ' + SERIF, s.name), key = measureText('10px ' + SANS, s.key);
        if (full + key + 8 <= w) return { name: s.name, key: s.key, kx: full + 8 };
        if (full <= w) return { name: s.name, key: '' };
        var sh = shortSection(s.name);
        return { name: measureText('12px ' + SERIF, sh) <= w ? sh : '', key: '' };
      });
      score.sections.forEach(function (s, i) {
        var x = mapXOf(s.t), w = mapXOf(s.end) - x;
        g.globalAlpha = 1; g.fillStyle = i % 2 ? 'rgba(160,170,240,0.055)' : 'rgba(160,170,240,0.10)';
        fillR(g, x + 0.5, L.bandY, w - 1, L.mapBottom - L.bandY, 5);
        drawSectionText(g, i, 0.62);
      });
      groups.forEach(function (gr) {
        g.globalAlpha = 0.14; g.fillStyle = Theme.roles.subject.glow;
        g.fillRect(mapXOf(gr.a), L.laneY - 1, mapXOf(gr.b) - mapXOf(gr.a), L.mapBottom - L.laneY - 3);
      });
      score.voices.forEach(function (v, i) {
        var y = L.laneY + i * L.laneH + L.laneH / 2, a = null, b = 0;
        g.globalAlpha = 0.85; g.fillStyle = voiceColor(i);
        g.font = '600 9.5px ' + SANS; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(v.short, L.mapX - 12, y + 0.5);
        g.globalAlpha = 0.3; g.strokeStyle = voiceColor(i); g.lineWidth = 1; g.beginPath();
        var flush = function () { if (a !== null) { g.moveTo(mapXOf(a), y); g.lineTo(mapXOf(b), y); } };
        v.notes.forEach(function (n) {
          if (a === null || n.t > b) { flush(); a = n.t; }
          b = n.t + n.dur;
        });
        flush(); g.stroke();
      });
      items.forEach(function (it) { drawBlock(g, it, 0.62); });
    }
    function drawSectionText(g, i, alpha) {
      var s = L.secText[i], x = mapXOf(score.sections[i].t) + 7, y = L.bandY + L.bandH / 2 + 1;
      g.textAlign = 'left'; g.textBaseline = 'middle'; g.fillStyle = TEXT; g.globalAlpha = alpha;
      g.font = '12px ' + SERIF; g.fillText(s.name, x, y);
      if (s.key) { g.globalAlpha = alpha * 0.72; g.font = '10px ' + SANS; g.fillText(s.key, x + s.kx, y + 0.5); }
    }

    // ── Drawing ──────────────────────────────────────────────────────────
    function draw() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(bgC, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!score || !L) { drawEmpty(); return; }
      var i, it;
      L.t0 = view - L.nowX / L.px; L.t1 = view + (W - L.nowX) / L.px;
      for (i = 0; i < items.length; i++) {
        it = items[i];
        it.x = xOf(it.t); it.act = activation(it.e, view);
        it.vis = it.end > L.t0 - 8 && it.t < L.t1 + 8;
      }
      ctx.save();
      ctx.beginPath(); ctx.rect(0, L.stageY, W, L.numY - L.stageY + 8); ctx.clip();
      drawGrid(); drawStretto(); drawRibbons(); drawThreads(); drawNotes(); drawArcs(); drawTags();
      ctx.globalAlpha = 1;
      var ew = 114, sy = L.stageY, sh = L.numY + 8 - sy;
      ctx.drawImage(edgeC, 0, sy * dpr, ew * dpr, sh * dpr, 0, sy, ew, sh);
      ctx.drawImage(edgeC, (W - 72) * dpr, sy * dpr, 72 * dpr, sh * dpr, W - 72, sy, 72, sh);
      ctx.restore();
      drawStubs(); drawNames(); drawMap(); drawCaption(); drawLegend();
      ctx.globalAlpha = 1;
    }
    function xOf(t) { return L.nowX + (t - view) * L.px; }

    function drawGrid() {
      var M = score.meter.measure, beats = score.meter.beats, x, k, b;
      ctx.fillStyle = '#AEB8FF'; ctx.textBaseline = 'middle';
      // Octave lines at each C
      ctx.font = '9px ' + SANS; ctx.textAlign = 'right';
      for (k = Math.ceil(L.lo / 7) * 7; k <= L.hi; k += 7) {
        var y = Math.round(yOf(k)) + 0.5;
        ctx.globalAlpha = 0.09; ctx.fillRect(0, y - 0.5, W, 1);
        ctx.globalAlpha = 0.35; ctx.fillText('C' + (k / 7), W - 8, y - 6);
      }
      var m0 = Math.max(0, Math.floor(L.t0 / M)), m1 = Math.min(score.measures, Math.ceil(L.t1 / M));
      var every = Math.max(1, Math.ceil(26 / (M * L.px)));
      ctx.textAlign = 'left'; ctx.font = '10px ' + SANS;
      for (k = m0; k <= m1; k++) {
        x = xOf(k * M);
        if (k === score.measures) {
          ctx.globalAlpha = 0.3; ctx.fillRect(x, L.top - 8, 1, L.bottom - L.top + 14); ctx.fillRect(x + 4, L.top - 8, 2.5, L.bottom - L.top + 14);
          break;
        }
        ctx.globalAlpha = 0.17; ctx.fillRect(x - 0.5, L.top - 8, 1, L.bottom - L.top + 22);
        if (k % every === 0) { ctx.globalAlpha = 0.62; ctx.fillText(String(k + 1), x + 5, L.numY); }
        if (M * L.px / beats.length > 14) {
          ctx.globalAlpha = 0.055;
          for (b = 1; b < beats.length; b++) ctx.fillRect(x + beats[b].t * L.px - 0.5, L.top - 8, 1, L.bottom - L.top + 14);
        }
      }
      ctx.globalAlpha = 1; ctx.drawImage(nowC, L.nowX - 75, L.stageY, 90, L.numY - L.stageY);
    }

    function drawStretto() {
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        if (g.end < L.t0 || g.t > L.t1) continue;
        var a = xOf(g.a), b = xOf(g.b), on = ramp(view, g.t - 8, g.t + 8) * (1 - ramp(view, g.end, g.end + 16));
        ctx.fillStyle = ctx.strokeStyle = Theme.roles.subject.glow;
        ctx.globalAlpha = 0.045 + 0.03 * on; ctx.fillRect(a, L.top - 8, b - a, L.bottom - L.top + 14);
        ctx.globalAlpha = 0.45 + 0.4 * on; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(a + 0.5, L.top - 2); ctx.lineTo(a + 0.5, L.top - 8.5); ctx.lineTo(b - 0.5, L.top - 8.5); ctx.lineTo(b - 0.5, L.top - 2); ctx.stroke();
        ctx.font = TAG_FONT; tracking(ctx, 1.6); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        ctx.fillText('STRETTO', b - 4, L.top - 15);
        tracking(ctx, 0);
      }
    }

    function drawRibbons() {
      ctx.lineJoin = ctx.lineCap = 'round';
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it.vis) continue;
        var past = view > it.end ? 1 - 0.45 * ramp(view, it.end, it.end + 60) : 1;
        var weight = it.main ? 1 : it.motif ? 0.6 : 0.62, a = it.act;
        ctx.save();
        ctx.translate(it.x, 0);
        var body = mode === 'voice' ? it.voiceColor : it.color;
        ctx.strokeStyle = body; ctx.fillStyle = body;
        if (it.main) {
          var halo = haloFor(it, body);
          ctx.globalAlpha = (0.32 + 0.68 * a) * past;
          ctx.drawImage(halo.canvas, halo.x, halo.y, halo.w, halo.h);
        }
        ctx.globalAlpha = (0.13 + 0.12 * a) * weight * past; ctx.fill(it.ribbon);
        ctx.strokeStyle = it.color; ctx.lineWidth = it.main ? 1.25 : 0.9;
        ctx.globalAlpha = (0.42 + 0.5 * a) * weight * past; ctx.stroke(it.ribbon);
        ctx.restore();
      }
    }

    function drawThreads() {
      var gap = score.meter.measure / 2;
      ctx.lineWidth = 1.1;
      for (var v = 0; v < score.voices.length; v++) {
        var ns = score.voices[v].notes, ys = L.ys[v], i = Math.max(0, firstEndingAfter(ns, L.t0) - 1);
        ctx.strokeStyle = voiceColor(v); ctx.globalAlpha = 0.42; ctx.beginPath();
        for (; i < ns.length - 1 && ns[i].t < L.t1; i++) {
          var a = ns[i], b = ns[i + 1], e = a.t + a.dur;
          if (b.t - e > gap) continue;
          var x0 = xOf(e) - 3, x1 = xOf(b.t) + 2, c = (x1 - x0) * 0.5;
          ctx.moveTo(x0, ys[i]); ctx.bezierCurveTo(x0 + c, ys[i], x1 - c, ys[i + 1], x1, ys[i + 1]);
        }
        ctx.stroke();
      }
    }

    function noteColor(n, vcol) {
      if (mode === 'voice') return vcol;
      if (n.entry < 0) return Theme.roles.free.glow;
      return L.entryColor[n.entry] || Theme.roles.free.glow;
    }

    function drawNotes() {
      if (!L.entryColor) { L.entryColor = {}; items.forEach(function (it) { L.entryColor[it.e.id] = it.color; }); }
      for (var v = 0; v < score.voices.length; v++) {
        var ns = score.voices[v].notes, ys = L.ys[v], vcol = voiceColor(v);
        for (var i = firstEndingAfter(ns, L.t0); i < ns.length && ns[i].t < L.t1; i++) {
          var n = ns[i], thematic = n.entry >= 0, end = n.t + n.dur;
          var x = xOf(n.t), w = Math.max(2, n.dur * L.px - 1.6), h = thematic ? L.noteH : L.freeH, y = ys[i];
          var col = noteColor(n, vcol), r = Math.min(h / 2, 5);
          // Lit while sounding, with a short afterglow.
          var lit = view >= n.t ? 1 - ramp(view, end - 1, end + 5) : 0;
          var past = view > end ? ramp(view, end, end + 50) : 0;
          ctx.fillStyle = col;
          if (lit > 0) {
            if (!thematic) h += 2.5 * lit;
            ctx.globalAlpha = 0.10 * lit; fillR(ctx, x - 9, y - h / 2 - 9, w + 18, h + 18, r + 9);
            ctx.globalAlpha = 0.16 * lit; fillR(ctx, x - 5, y - h / 2 - 5, w + 10, h + 10, r + 5);
            ctx.globalAlpha = 0.24 * lit; fillR(ctx, x - 2, y - h / 2 - 2, w + 4, h + 4, r + 2);
          }
          ctx.globalAlpha = Math.max(lit, (thematic ? 0.92 : 0.5) * (1 - 0.48 * past));
          fillR(ctx, x, y - h / 2, w, h, r);
          if (lit > 0) {
            ctx.fillStyle = '#FFFFFF'; ctx.globalAlpha = 0.62 * lit;
            fillR(ctx, x + 1.5, y - h * 0.26, Math.max(1, w - 3), h * 0.52, r);
          } else if (thematic && h > 7) {
            ctx.fillStyle = '#FFFFFF'; ctx.globalAlpha = 0.22 * (1 - past);
            fillR(ctx, x + 2, y - h / 2 + 1.2, Math.max(1, w - 4), 1.4, 0.7);
          }
        }
      }
      // The now line, then a bloom where each new note crosses it.
      ctx.globalAlpha = 0.8; ctx.fillStyle = L.nowGrad; ctx.fillRect(L.nowX - 0.75, L.stageY, 1.5, L.numY - L.stageY);
      if (live < 0.01) return;
      ctx.globalCompositeOperation = 'lighter';
      for (v = 0; v < score.voices.length; v++) {
        ns = score.voices[v].notes;
        i = lastStartedAt(ns, view);
        if (!ns.length || ns[i].t > view) continue;
        var age = (view - ns[i].t) / 14, k = Math.exp(-age * 2.6) * live;
        if (k < 0.02) continue;
        var big = ns[i].entry >= 0, size = (big ? 46 : 26) * (0.7 + 0.6 * Math.min(1, age));
        ctx.globalAlpha = k * (big ? 0.95 : 0.6);
        ctx.drawImage(glowSprite(noteColor(ns[i], voiceColor(v))), L.nowX - size, L.ys[v][i] - size, size * 2, size * 2);
      }
      ctx.globalCompositeOperation = 'source-over';
    }

    /** A dashed arc that leaves (x0,y0) upward and arrives at (x1,y1) from the left. */
    function arc(x0, y0, x1, y1, alpha, color, down) {
      if (alpha < 0.02) return;
      var span = Math.abs(x1 - x0), top = down ? y0 : Math.max(L.stageY + 6, Math.min(y0, y1) - clamp(span * 0.2, 16, 64));
      ctx.strokeStyle = color; ctx.fillStyle = color; ctx.globalAlpha = alpha; ctx.lineWidth = 1.3;
      ctx.setLineDash(DASH); ctx.lineDashOffset = calm ? 0 : -view * 0.7;
      ctx.beginPath(); ctx.moveTo(x0, y0);
      ctx.bezierCurveTo(x0 + span * (down ? 0.5 : 0.12), top, x1 - Math.max(18, span * 0.18), down ? y1 - (y1 - y0) * 0.35 : top, x1 - 5, y1);
      ctx.stroke();
      ctx.setLineDash(NO_DASH);
      ctx.beginPath(); ctx.arc(x1 - 5, y1, 2.6, 0, 6.2832); ctx.fill();
      if (!down) { ctx.beginPath(); ctx.arc(x0, y0, 1.8, 0, 6.2832); ctx.fill(); }
    }

    // Up to two off-screen originals are named at the left edge; slots are reused each frame.
    var stubs = [{ ref: null, a: 0, x: 0, w: 0 }, { ref: null, a: 0, x: 0, w: 0 }], stubN = 0;
    function stubFor(ref, alpha) {
      for (var s = 0; s < stubN; s++) if (stubs[s].ref === ref) { stubs[s].a = Math.max(stubs[s].a, alpha); return stubs[s]; }
      if (stubN >= (W < 760 ? 1 : 2)) return null;
      var o = stubs[stubN++], prev = stubN > 1 ? stubs[0] : null;
      if (!ref.stub) ref.stub = '← ' + ref.e.label + ', m. ' + (Math.floor(ref.t / score.meter.measure) + 1);
      o.ref = ref; o.a = alpha; o.w = measureText('italic 11.5px ' + SERIF, ref.stub) + 16;
      o.x = prev ? prev.x + prev.w + 8 : 12;
      return o;
    }

    function drawArcs() {
      stubN = 0;
      var M = score.meter.measure;
      for (var i = items.length - 1; i >= 0; i--) {
        var it = items[i], ref = it.ref;
        if (!it.vis) continue;
        var fade = ramp(it.x, L.left, L.left + 70) * ramp(W - it.x, 0, 60), near = smooth(ramp(view, it.t - M / 2, it.t));
        var act = Math.max(it.act, near * (view < it.t ? 1 : 0)), sc = it.main ? 1 : 0.7;
        if (it.prev && it.prev.x > L.left) arc(it.prev.x + 6, it.prev.y0 - it.half, it.x, it.y0, fade * (0.4 + 0.55 * act), it.color, false);
        if (!ref) continue;
        if (ref.x > L.left) {
          if (ref !== it.prev) arc(ref.x + 6, ref.y0 - ref.half, it.x, it.y0, fade * ramp(ref.x, L.left, L.left + 40) * (0.3 + 0.6 * act) * sc, it.color, false);
        } else if (act > 0.02 && !(it.motif && it.ref.motif)) {
          var st = stubFor(ref, act);
          if (st) arc(st.x + st.w, L.stageY + 9, it.x, it.y0, fade * act * 0.75 * sc, it.color, true);
        }
      }
    }
    function drawStubs() {
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      for (var s = 0; s < stubN; s++) {
        var o = stubs[s];
        ctx.globalAlpha = 0.85 * o.a; ctx.fillStyle = '#14172E'; fillR(ctx, o.x, L.stageY, o.w, 18, 9);
        ctx.globalAlpha = 0.6 * o.a; ctx.strokeStyle = o.ref.color; ctx.lineWidth = 1; strokeR(ctx, o.x + 0.5, L.stageY + 0.5, o.w - 1, 17, 8.5);
        ctx.globalAlpha = o.a; ctx.fillStyle = o.ref.color; ctx.font = 'italic 11.5px ' + SERIF; ctx.fillText(o.ref.stub, o.x + 8, L.stageY + 9.5);
      }
    }

    function drawTags() {
      ctx.font = TAG_FONT; tracking(ctx, 0.9); ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.lineWidth = 1;
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it.vis || !it.tag) continue;
        var x = it.x - 6, a = (it.main ? 0.85 : 0.62) + 0.3 * it.act;
        // While a statement is still running its tag waits at the left edge.
        if (!it.motif && x < L.left + 26) { x = L.left + 26; a *= ramp(xOf(it.end) - x, it.tagW * 0.4, it.tagW); }
        if (view > it.end) a *= 1 - 0.5 * ramp(view, it.end, it.end + 40);
        if (a < 0.02) continue;
        a = Math.min(1, a);
        ctx.fillStyle = '#11142A'; ctx.globalAlpha = a * 0.82; fillR(ctx, x, it.tagY, it.tagW, TAG_H, 7.5);
        if (it.act > 0 && it.main) { ctx.fillStyle = it.color; ctx.globalAlpha = 0.2 * it.act; fillR(ctx, x, it.tagY, it.tagW, TAG_H, 7.5); }
        ctx.strokeStyle = it.color; ctx.globalAlpha = a * (it.main ? 0.75 : 0.35); strokeR(ctx, x + 0.5, it.tagY + 0.5, it.tagW - 1, TAG_H - 1, 7);
        ctx.fillStyle = it.color; ctx.globalAlpha = a; ctx.fillText(it.tag, x + 7, it.tagY + TAG_H / 2 + 0.5);
      }
      tracking(ctx, 0);
    }

    function nameTarget(v) {
      var ns = score.voices[v].notes;
      return ns.length ? L.ys[v][lastStartedAt(ns, view)] : (L.top + L.bottom) / 2;
    }
    var order = [];
    /** Ease the voice names toward their current pitch; true while still moving. */
    function stepNames(dt) {
      var V = score.voices.length, moving = false, k = calm ? 1 : 1 - Math.exp(-dt / 110), v, i;
      if (nameY.length !== V) { nameY = []; order = []; for (v = 0; v < V; v++) { nameY.push(nameTarget(v)); order.push(v); } }
      for (v = 0; v < V; v++) {
        var d = nameTarget(v) - nameY[v];
        if (Math.abs(d) > 0.3) { nameY[v] += d * k; moving = true; }
      }
      // Insertion sort by height so close names can be nudged apart when drawn.
      for (i = 1; i < V; i++) {
        for (var j = i; j > 0 && nameY[order[j]] < nameY[order[j - 1]]; j--) { var t = order[j]; order[j] = order[j - 1]; order[j - 1] = t; }
      }
      return moving;
    }
    function drawNames() {
      var floor = -Infinity, V = order.length;
      ctx.font = '13px ' + SERIF; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      for (var i = 0; i < V; i++) {
        var v = order[i], ns = score.voices[v].notes;
        var y = Math.min(Math.max(nameY[v], floor + 15), L.bottom - (V - 1 - i) * 15);
        floor = y;
        var k = ns.length ? firstEndingAfter(ns, view) : 0;
        var on = k < ns.length && ns[k].t <= view, entered = ns.length && ns[0].t <= view;
        ctx.fillStyle = voiceColor(v);
        ctx.globalAlpha = on ? 1 : entered ? 0.6 : 0.35;
        ctx.beginPath(); ctx.arc(15, y, on ? 3.2 : 2.2, 0, 6.2832); ctx.fill();
        ctx.fillText(score.voices[v].name, 23, y + 0.5);
      }
    }

    function drawMap() {
      var h = L.mapBottom + 4, i, x;
      ctx.globalAlpha = 1; ctx.drawImage(mapC, 0, 0, W, h);
      i = lastStartedAt(score.sections, view);
      var s = score.sections[i];
      if (s) {
        x = mapXOf(s.t);
        ctx.globalAlpha = 0.10; ctx.fillStyle = '#C9D0FF'; fillR(ctx, x + 0.5, L.bandY, mapXOf(s.end) - x - 1, L.mapBottom - L.bandY, 5);
        drawSectionText(ctx, i, 1);
      }
      // What the scroll below is showing
      x = Math.max(L.mapX, mapXOf(L.t0));
      ctx.globalAlpha = 0.22; ctx.strokeStyle = '#DDE2FF'; ctx.lineWidth = 1;
      strokeR(ctx, x + 0.5, L.laneY - 2.5, Math.min(L.mapX + L.mapW, mapXOf(L.t1)) - x - 1, L.mapBottom - L.laneY + 1, 4);
      for (i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.act < 0.02) continue;
        blockRect(it);
        ctx.fillStyle = it.color; ctx.globalAlpha = 0.22 * it.act;
        fillR(ctx, L.bx - 2.5, L.by - 2.5, L.bw + 5, L.bh + 5, 5);
        drawBlock(ctx, it, 0.62 + 0.38 * it.act);
      }
      x = mapXOf(view);
      ctx.globalAlpha = 0.95; ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(x - 0.75, L.bandY - 2, 1.5, L.mapBottom - L.bandY + 4);
      ctx.beginPath(); ctx.moveTo(x - 4.5, L.bandY - 8); ctx.lineTo(x + 4.5, L.bandY - 8); ctx.lineTo(x, L.bandY - 1); ctx.fill();
      if (hoverX >= 0 && !drag) {
        var t = clamp((hoverX - L.mapX) / L.mapW, 0, 1) * score.totalTicks;
        var sec = score.sections[lastStartedAt(score.sections, t)];
        var text = 'm. ' + Math.min(score.measures, Math.floor(t / score.meter.measure) + 1) + (sec ? ' · ' + sec.name : '');
        var w = measureText('11px ' + SANS, text) + 16, hx = clamp(hoverX, L.mapX, L.mapX + L.mapW), bx = clamp(hx - w / 2, 4, W - w - 4);
        ctx.globalAlpha = 0.4; ctx.fillStyle = '#FFFFFF'; ctx.fillRect(hx - 0.5, L.bandY, 1, L.mapBottom - L.bandY);
        ctx.globalAlpha = 0.96; ctx.fillStyle = '#262B4F'; fillR(ctx, bx, L.mapBottom + 3, w, 19, 6);
        ctx.globalAlpha = 1; ctx.fillStyle = TEXT; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(text, bx + 8, L.mapBottom + 13);
      }
    }

    var cap = { sec: null, har: null, name: '', key: '', roman: '', nameW: 0, keyW: 0, m: -1, mText: '' };
    function drawCaption() {
      var sec = score.sections[lastStartedAt(score.sections, view)], har = score.harmony.length ? score.harmony[lastStartedAt(score.harmony, view)] : null;
      var y = L.capY + 18, x = 18, big = W < 760 ? 20 : 25;
      var nameFont = big + 'px ' + SERIF, keyFont = 'italic ' + (big > 20 ? 16 : 14) + 'px ' + SERIF, romFont = '600 ' + (big > 20 ? 16 : 14) + 'px ' + SERIF;
      if (sec !== cap.sec || har !== cap.har || cap.W !== W) {
        cap.sec = sec; cap.har = har; cap.W = W;
        cap.name = sec ? sec.name : '';
        cap.key = sec && sec.type === 'episode' && sec.key !== score.key.name ? '— toward ' + sec.key : '— ' + (har ? har.key : sec ? sec.key : score.key.name);
        cap.roman = har && har.roman ? '·  ' + har.roman : '';
        cap.nameW = measureText(nameFont, cap.name); cap.keyW = measureText(keyFont, cap.key);
      }
      var m = Math.min(score.measures, Math.floor(view / score.meter.measure) + 1);
      if (m !== cap.m || cap.total !== score.measures) { cap.m = m; cap.total = score.measures; cap.mText = 'm. ' + m + ' of ' + score.measures; }
      var fresh = sec && sec.t > 0 ? 0.35 + 0.65 * ramp(view, sec.t, sec.t + 10) : 1;
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = TEXT;
      ctx.globalAlpha = fresh; ctx.font = nameFont; ctx.fillText(cap.name, x, y);
      ctx.fillStyle = MUTED; ctx.font = keyFont; ctx.fillText(cap.key, x + cap.nameW + 9, y);
      ctx.globalAlpha = 1; ctx.fillStyle = '#D9DCF5'; ctx.font = romFont; ctx.fillText(cap.roman, x + cap.nameW + cap.keyW + 18, y);
      ctx.textAlign = 'right'; ctx.fillStyle = MUTED; ctx.font = '12px ' + SANS; ctx.fillText(cap.mText, W - 16, y);
      if (lines.length) {
        var l = lines[lastStartedAt(lines, view)];
        ctx.textAlign = 'left'; ctx.fillStyle = '#C6C9E2'; ctx.font = l.font;
        ctx.globalAlpha = l.t > 0 ? 0.4 + 0.6 * ramp(view, l.t, l.t + 6) : 1;
        ctx.fillText(l.shown, x, y + 20);
      }
    }

    function drawLegend() {
      var x = 0;
      ctx.save();
      ctx.translate(L.legendX, L.legendY); ctx.scale(L.legendScale, L.legendScale);
      ctx.font = L.legendFont; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.lineWidth = 1.4;
      for (var i = 0; i < L.legend.length; i++) {
        var l = L.legend[i];
        if (i === L.legendSplit) { ctx.globalAlpha = 0.25; ctx.fillStyle = TEXT; ctx.fillRect(x - 8, -6, 1, 12); }
        ctx.globalAlpha = 0.9; ctx.fillStyle = ctx.strokeStyle = l.color;
        if (l.ring) strokeR(ctx, x, -3.5, 9, 7, 3); else fillR(ctx, x, -3.5, 9, 7, 3);
        ctx.globalAlpha = 0.85; ctx.fillStyle = '#B9BDD6'; ctx.fillText(l.text, x + 13, 0.5);
        x += l.w;
      }
      ctx.restore();
    }

    /** No score yet: one contour, imitated by four voices, waiting. */
    function drawEmpty() {
      var shape = [0, 4, 2, 3, 4, 5, 4, 3, 2, 1, 0], cy = H * 0.5;
      ctx.lineCap = ctx.lineJoin = 'round';
      for (var v = 0; v < 4; v++) {
        var x0 = W * (0.06 + v * 0.13), dx = W * 0.042, base = cy + [-62, -14, 44, 96][v] * Math.min(1, H / 460), u = 7;
        ctx.strokeStyle = Theme.voices[v].glow;
        ctx.beginPath();
        for (var i = 0; i < shape.length; i++) {
          var x = x0 + i * dx, y = base - shape[i] * u;
          if (!i) ctx.moveTo(x, y);
          else { var py = base - shape[i - 1] * u; ctx.bezierCurveTo(x - dx / 2, py, x - dx / 2, y, x, y); }
        }
        ctx.globalAlpha = 0.045; ctx.lineWidth = 26; ctx.stroke();
        ctx.globalAlpha = 0.07; ctx.lineWidth = 14; ctx.stroke();
        ctx.globalAlpha = 0.4; ctx.lineWidth = 1.5; ctx.stroke();
      }
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      var ty = Math.max(46, H * 0.17);
      ctx.globalAlpha = 0.95; ctx.fillStyle = TEXT; ctx.font = (W < 700 ? 22 : 27) + 'px ' + SERIF;
      ctx.fillText('Your fugue will unfold here', W / 2, ty);
      ctx.globalAlpha = 0.85; ctx.fillStyle = MUTED; ctx.font = 'italic 14px ' + SERIF;
      ctx.fillText('One idea, imitated voice by voice', W / 2, ty + 28);
      ctx.globalAlpha = 1;
    }

    // ── Loop ─────────────────────────────────────────────────────────────
    function frame(now) {
      if (dead) return;
      raf = win.requestAnimationFrame(frame);
      var dt = clamp(now - lastNow, 0, 100); lastNow = now;
      step(dt);
    }
    function step(dt) {
      if (!W) return;
      if (!score) { if (dirty) { dirty = false; draw(); } return; }
      if (pendingSeek !== null) { var p = pendingSeek; pendingSeek = null; onSeek(p); }
      var playing = !!isPlaying();
      var t = clamp(drag ? drag.tick : +getTick() || 0, 0, score.totalTicks - 0.01), jump = t - tick;
      if (t !== tick) {
        // A leap (seek, stop) glides; ordinary progress and dragging do not.
        if (!calm && !drag && Math.abs(jump) > 24) { var span = 1.2 * W / L.px; glide = clamp(glide - jump, -span, span); }
        tick = t; dirty = true;
      }
      if (drag) glide = 0;
      if (glide) { glide *= Math.exp(-dt / 90); if (Math.abs(glide) < 0.05) glide = 0; dirty = true; }
      view = clamp(tick + glide, 0, score.totalTicks - 0.01);
      var target = playing && !calm ? 1 : 0;
      if (live !== target) { live += (target - live) * (1 - Math.exp(-dt / 160)); if (Math.abs(live - target) < 0.01) live = target; dirty = true; }
      if (stepNames(dt)) dirty = true;
      if (!dirty && !playing) return;
      dirty = false;
      draw();
    }

    // ── Pointer ──────────────────────────────────────────────────────────
    function local(ev) { var r = canvas.getBoundingClientRect(); return { x: (ev.clientX - r.left) * (W / r.width), y: (ev.clientY - r.top) * (H / r.height) }; }
    function seekTo(t) {
      drag.tick = clamp(t, 0, score.totalTicks - 0.01);
      pendingSeek = drag.tick; dirty = true;            // sent once per frame, not once per pointer event
    }
    function mapTick(x) { return clamp((x - L.mapX) / L.mapW, 0, 1) * score.totalTicks; }
    function onDown(ev) {
      if (!score || !L || ev.button > 0) return;
      var p = local(ev), map = p.y < L.mapBottom + 4;
      if (!map && p.y < L.stageY) return;
      drag = { map: map, x: p.x, from: view, tick: view, moved: false, id: ev.pointerId };
      try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic pointer */ }
      if (map) seekTo(mapTick(p.x));
      else canvas.style.cursor = 'grabbing';
    }
    function onMove(ev) {
      if (!score || !L) return;
      var p = local(ev);
      if (drag) {
        if (ev.pointerId !== drag.id) return;
        if (Math.abs(p.x - drag.x) > 4) drag.moved = true;
        if (drag.map) seekTo(mapTick(p.x));
        else if (drag.moved) seekTo(drag.from - (p.x - drag.x) / L.px);
        return;
      }
      var over = p.y < L.mapBottom + 4;
      canvas.style.cursor = over ? 'pointer' : p.y >= L.stageY ? 'grab' : 'default';
      var hx = over ? p.x : -1;
      if (hx !== hoverX) { hoverX = hx; dirty = true; }
    }
    function onUp(ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      if (!drag.map && !drag.moved && ev.type === 'pointerup') seekTo(drag.from + (drag.x - L.nowX) / L.px);
      drag = null; dirty = true; canvas.style.cursor = 'grab';
      if (pendingSeek !== null) { var p = pendingSeek; pendingSeek = null; onSeek(p); }
    }
    function onLeave() { if (hoverX >= 0) { hoverX = -1; dirty = true; } }
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('pointerleave', onLeave);

    var ro = win.ResizeObserver ? new win.ResizeObserver(resize) : null;
    if (ro) ro.observe(host);
    win.addEventListener('resize', resize);          // also catches devicePixelRatio changes
    resize();
    raf = win.requestAnimationFrame(frame);

    return {
      setScore: setScore,
      setMode: function (m) { mode = m === 'theme' ? 'theme' : 'voice'; if (L) buildLegend(); dirty = true; },
      setWindow: function (n) { windowSetting = n > 0 ? +n : null; layout(); },
      resize: resize,
      /** Draw now, without waiting for the next animation frame. */
      redraw: function () { dirty = true; step(16); },
      destroy: function () {
        dead = true; win.cancelAnimationFrame(raf);
        if (ro) ro.disconnect();
        win.removeEventListener('resize', resize);
        if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
      }
    };
  }

  F.Visualizer = { create: create };
  if (typeof module !== 'undefined' && module.exports) module.exports = F;
})(typeof window !== 'undefined' ? window : globalThis);
