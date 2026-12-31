/*
 * fugue.js — the composition engine.  Fugue.Engine.generate(options) -> Score
 *
 * How a fugue is made here, in the order the code does it:
 *
 *  1. THEMES.  The subject is stored as scale degrees so it can be restated in
 *     any key. From it come the answer (the subject a fifth up, "tonal" when
 *     the head leans on the dominant: those notes are answered a fourth up
 *     instead, so tonic answers dominant), the inversion (mirrored so tonic
 *     and dominant swap), augmentation and diminution.
 *  2. COUNTERSUBJECT.  A small two-voice problem — the answer against one free
 *     line — is solved once, with fifths discouraged so the pair still works
 *     when the voices swap places. That line becomes a theme of its own.
 *  3. FORM.  Exposition (each voice enters in turn, subject and answer
 *     alternating), then episodes and middle entries in related keys sized to
 *     the requested length, then a stretto or final entry, cadence and coda.
 *     Everything thematic is written into the score first, as fixed notes.
 *  4. HARMONY.  A chord is inferred for every beat from the fixed notes alone,
 *     by dynamic programming over the diatonic chords of the local key
 *     (chord tones should fit; progressions should make functional sense).
 *  5. COUNTERPOINT.  Every remaining gap gets a rhythm that complements what
 *     the other voices are doing (someone keeps the motor running), then its
 *     pitches are chosen voice by voice with a Viterbi search that prices
 *     melodic shape, dissonance treatment, parallel fifths and octaves,
 *     crossing, range and leading-tone behaviour.
 *
 * The data shapes are documented at the top of core.js.
 */
(function (root) {
  'use strict';
  var F = root.Fugue = root.Fugue || {};
  if (!F.Core && typeof require === 'function') { try { require('./core.js'); } catch (e) { /* browser */ } }
  var C = F.Core;
  var mod = C.mod, midiOf = C.midiOf, sigAcc = C.sigAcc, natMidi = C.natMidi, isPow2 = C.isPow2;
  var INF = 1e15;

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function notatable(len) { return isPow2(len) || (len % 3 === 0 && isPow2(len / 3)); }
  function trans(p, dSteps, dSemis) {
    var step = p.step + dSteps;
    return { step: step, acc: midiOf(p) + dSemis - natMidi(step) };
  }

  // ════════════════════════════════════════════════════════════════════════
  // Themes: melodies as scale degrees
  // ════════════════════════════════════════════════════════════════════════
  // theme = { mode, notes: [{ t, dur, deg, alt }] }
  // deg counts diatonic steps from a tonic (may be negative or above 6);
  // alt is the chromatic deviation from the key signature's scale.

  function themeFrom(pitched, key, tonicStep) {
    return {
      mode: key.mode,
      notes: pitched.map(function (n) {
        return { t: n.t, dur: n.dur, deg: n.p.step - tonicStep, alt: n.p.acc - sigAcc(key.fifths, mod(n.p.step, 7)) };
      })
    };
  }

  // In minor, a seventh degree that leans on the tonic becomes a leading tone,
  // and a sixth that climbs into it is raised with it (melodic minor).
  function minorInflect(dn) {
    var i, n, nx, pv;
    for (i = 0; i < dn.length; i++) {
      n = dn[i];
      if (mod(n.deg, 7) !== 6 || n.alt !== 0) continue;
      nx = dn[i + 1]; pv = dn[i - 1];
      if ((nx && nx.deg === n.deg + 1) || (!nx && pv && pv.deg === n.deg + 1)) n.alt = 1;
    }
    for (i = 0; i < dn.length - 1; i++) {
      n = dn[i]; nx = dn[i + 1];
      if (mod(n.deg, 7) === 5 && n.alt === 0 && nx.deg === n.deg + 1 && nx.alt === 1) n.alt = 1;
    }
  }

  /** Spell a theme in `key` with its degree 0 on `tonicStep`, optionally shifted diatonically. */
  function realize(theme, key, tonicStep, shift) {
    shift = shift || 0;
    var cross = theme.mode !== key.mode, seq = shift % 7 !== 0;
    var dn = theme.notes.map(function (n) { return { t: n.t, dur: n.dur, deg: n.deg + shift, alt: n.alt }; });
    if (seq) dn.forEach(function (n) { n.alt = 0; });
    else if (cross && theme.mode === 'minor') {
      dn.forEach(function (n) { var d = mod(n.deg, 7); if ((d === 5 || d === 6) && n.alt === 1) n.alt = 0; });
    }
    if (key.mode === 'minor' && (cross || seq)) minorInflect(dn);
    return dn.map(function (n) {
      var step = tonicStep + n.deg;
      return { t: n.t, dur: n.dur, p: { step: step, acc: sigAcc(key.fifths, mod(step, 7)) + n.alt } };
    });
  }

  // Mirror so that tonic and dominant change places (degree d -> 4 - d), as in
  // the inverted subjects of the Art of Fugue.
  function invertTheme(theme) {
    var dn = theme.notes.map(function (n) {
      var d = mod(n.deg, 7), modal = theme.mode === 'minor' && n.alt === 1 && (d === 5 || d === 6);
      return { t: n.t, dur: n.dur, deg: 4 - n.deg, alt: modal ? 0 : -n.alt };
    });
    if (theme.mode === 'minor') minorInflect(dn);
    return { mode: theme.mode, notes: dn };
  }
  function scaleTheme(theme, num, den) {
    return { mode: theme.mode, notes: theme.notes.map(function (n) { return { t: n.t * num / den, dur: n.dur * num / den, deg: n.deg, alt: n.alt }; }) };
  }
  function sliceTheme(theme, a, b) {
    var out = [];
    theme.notes.forEach(function (n) {
      if (n.t >= a && n.t < b) out.push({ t: n.t - a, dur: Math.min(n.dur, b - n.t), deg: n.deg, alt: n.alt });
    });
    return { mode: theme.mode, notes: out };
  }
  function themeSpan(theme) {
    var a = Infinity, b = -Infinity;
    theme.notes.forEach(function (n) { a = Math.min(a, n.t); b = Math.max(b, n.t + n.dur); });
    return [a, b];
  }

  // ════════════════════════════════════════════════════════════════════════
  // Chords of a key
  // ════════════════════════════════════════════════════════════════════════
  function scalePcs(key) {
    if (key._sc) return key._sc;
    var sc = [];
    for (var d = 0; d < 7; d++) { var L = mod(key.letter + d, 7); sc.push(mod(C.LET_SEMI[L] + sigAcc(key.fifths, L), 12)); }
    return (key._sc = sc);
  }
  function chordsOf(key) {
    if (key._chords) return key._chords;
    var sc = scalePcs(key), list = [];
    function add(name, rootDeg, tones, base, extra) {
      var ch = { key: key, name: name, root: rootDeg, base: base, pcs: tones, mask: 0,
        rootPc: tones[0], thirdPc: tones[1], fifthPc: tones[2], seventhPc: tones.length > 3 ? tones[3] : -1,
        dom: false, lt: -1, subtonic: false, minorV: false, picardy: false };
      tones.forEach(function (pc) { ch.mask |= 1 << pc; });
      if (extra) for (var k in extra) ch[k] = extra[k];
      list.push(ch);
    }
    function tri(d) { return [sc[d], sc[(d + 2) % 7], sc[(d + 4) % 7]]; }
    if (key.mode === 'major') {
      var names = ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°'], base = [0, 0.15, 0.6, 0.1, 0, 0.2, 0.5];
      for (var d = 0; d < 7; d++) add(names[d], d, tri(d), base[d], (d === 4 || d === 6) ? { dom: true, lt: sc[6] } : null);
      add('V7', 4, [sc[4], sc[6], sc[1], sc[3]], 0.15, { dom: true, lt: sc[6] });
    } else {
      var lt = (sc[6] + 1) % 12;
      add('i', 0, tri(0), 0);
      add('ii°', 1, tri(1), 0.4);
      add('III', 2, tri(2), 0.3);
      add('iv', 3, tri(3), 0.1);
      add('V', 4, [sc[4], lt, sc[1]], 0, { dom: true, lt: lt });
      add('VI', 5, tri(5), 0.3);
      add('vii°', 6, [lt, sc[1], sc[3]], 0.5, { dom: true, lt: lt });
      add('VII', 6, tri(6), 0.6, { subtonic: true });
      add('v', 4, tri(4), 0.9, { minorV: true });
      add('V7', 4, [sc[4], lt, sc[1], sc[3]], 0.15, { dom: true, lt: lt });
      add('I', 0, [sc[0], (sc[2] + 1) % 12, sc[4]], 50, { picardy: true });   // tierce de Picardie
    }
    return (key._chords = list);
  }

  // Cost of moving from chord degree (row) to chord degree (column).
  var PROG = [
    /* I   */ [0.5, 0.4, 1.0, 0.1, 0.0, 0.3, 0.7],
    /* ii  */ [2.0, 0.5, 2.0, 1.5, 0.0, 1.5, 0.3],
    /* iii */ [2.0, 1.5, 0.5, 0.4, 1.8, 0.0, 2.0],
    /* IV  */ [0.5, 0.3, 1.8, 0.5, 0.0, 1.5, 0.4],
    /* V   */ [0.0, 2.2, 1.6, 2.2, 0.4, 0.4, 1.0],
    /* vi  */ [1.6, 0.0, 1.5, 0.2, 0.5, 0.5, 1.0],
    /* vii */ [0.0, 2.0, 0.8, 2.0, 0.5, 1.0, 0.5]
  ];
  function chordTrans(a, b) {
    if (a === b) return 0.45;
    var from = a.root, extra = 0, sameKey = a.key === b.key;
    if (!sameKey) {
      var idx = scalePcs(b.key).indexOf(a.rootPc);
      if (idx < 0) return 1.2;
      from = idx; extra = 0.3;
    } else if (a.root === b.root && !a.minorV && !b.minorV && !a.subtonic && !b.subtonic && !a.picardy && !b.picardy) {
      return a.seventhPc >= 0 ? 1.0 : 0.3;                 // V -> V7 is cheap, V7 -> V is a step back
    }
    var c = PROG[from][b.root];
    if (b.key.mode === 'minor') {
      if (sameKey && a.subtonic) c = b.root === 2 ? 0 : 1.4;             // VII -> III
      if (sameKey && a.minorV) c = b.root === 0 ? 1.0 : b.root === 3 ? 0.5 : b.root === 5 ? 0.4 : 1.5;
      if (b.subtonic) c = (from === 0 || from === 3) ? 0.6 : 1.5;
      if (b.minorV) c += 0.3;
    }
    if (a.seventhPc >= 0 && b.root !== 0 && b.root !== 5) c += 1.5;      // a seventh chord wants to resolve
    return c + extra;
  }

  // ════════════════════════════════════════════════════════════════════════
  // World: the score under construction
  // ════════════════════════════════════════════════════════════════════════
  function World(meter, V, ranges, total, home, rng, motor) {
    this.meter = meter; this.V = V; this.ranges = ranges; this.total = total; this.home = home;
    this.rng = rng; this.motor = motor;
    this.voices = [];
    for (var v = 0; v < V; v++) this.voices.push({ notes: [], busy: [] });
    this.entries = []; this.curSection = 0;
    this.noise = 0.9; this.avoidFifths = false;
    var beat0 = meter.beats[0].len;
    this.fastDur = beat0 >= 32 ? 8 : beat0 >= 16 ? 4 : 2;
    this.slots = [];
    var M = meter.measure, nM = Math.ceil(total / M);
    for (var m = 0; m < nM; m++) {
      for (var b = 0; b < meter.beats.length; b++) {
        var bt = meter.beats[b];
        this.slots.push({ t: m * M + bt.t, len: bt.len, w: meter.weight(bt.t), key: home, chord: null, only: null, bias: null });
      }
    }
    this.cand = {};
  }
  World.prototype.slotIdx = function (t) {
    var M = this.meter.measure, i = Math.floor(t / M) * this.meter.beats.length + this.meter.beatIndexAt(t);
    return Math.max(0, Math.min(this.slots.length - 1, i));
  };
  World.prototype.setKey = function (a, b, key) {
    for (var i = this.slotIdx(a); i < this.slots.length && this.slots[i].t < b; i++) if (this.slots[i].t >= a) this.slots[i].key = key;
  };
  World.prototype.addBias = function (slot, fn) {
    var old = slot.bias;
    slot.bias = old ? function (ch) { return old(ch) + fn(ch); } : fn;
  };
  World.prototype.addBusy = function (v, a, b) { if (b > a) this.voices[v].busy.push([a, b]); };
  World.prototype.isFree = function (v, a, b) {
    var bz = this.voices[v].busy;
    for (var i = 0; i < bz.length; i++) if (bz[i][0] < b && bz[i][1] > a) return false;
    return true;
  };
  World.prototype.started = function (v, t) {
    var bz = this.voices[v].busy;
    for (var i = 0; i < bz.length; i++) if (bz[i][0] <= t) return true;
    return false;
  };
  World.prototype.freeIntervals = function (v) {
    var bz = this.voices[v].busy.slice().sort(function (x, y) { return x[0] - y[0]; });
    if (!bz.length) return [];
    var out = [], cur = bz[0][0];
    bz.forEach(function (b) { if (b[0] > cur) out.push([cur, b[0]]); cur = Math.max(cur, b[1]); });
    if (cur < this.total) out.push([cur, this.total]);
    return out;
  };
  World.prototype.sort = function (v) { this.voices[v].notes.sort(function (a, b) { return a.t - b.t; }); };
  /** The note of voice v sounding at tick t (pitch may still be undecided), or null. */
  World.prototype.at = function (v, t) {
    var a = this.voices[v].notes, lo = 0, hi = a.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1, n = a[mid];
      if (t < n.t) hi = mid - 1; else if (t >= n.t + n.dur) lo = mid + 1; else return n;
    }
    return null;
  };

  // Choose the octave that sits a theme best in a voice.
  function fitTonic(W, v, theme, key, t0, shift, o) {
    var r = W.ranges[v], best = key.letter + 28, bestC = Infinity;
    var center = (o && o.center != null) ? o.center : r.c;
    for (var oct = 1; oct <= 7; oct++) {
      var ts = key.letter + 7 * oct, rn = realize(theme, key, ts, shift), c = 0, sum = 0;
      for (var i = 0; i < rn.length; i++) {
        var m = midiOf(rn[i].p); sum += m;
        if (m < r.lo) c += (r.lo - m) * (r.lo - m) * 0.5 + 1;
        if (m > r.hi) c += (m - r.hi) * (m - r.hi) * 0.5 + 1;
        for (var u = 0; u < W.V; u++) {
          if (u === v) continue;
          var q = W.at(u, t0 + rn[i].t);
          if (!q || !q.p || q.pedal) continue;
          var om = midiOf(q.p);
          if ((u < v && m > om) || (u > v && m < om)) c += 1.5;
        }
      }
      c += Math.abs(sum / rn.length - center) * 0.3;
      if (c < bestC) { bestC = c; best = ts; }
    }
    return best;
  }

  // Write a thematic statement into a voice as fixed notes and record the entry.
  function placeTheme(W, v, theme, key, t, info, o) {
    o = o || {};
    if (!theme.notes.length) return -1;
    var span = themeSpan(theme);
    var a = t + span[0], b = Math.min(W.total, o.cut != null ? Math.min(o.cut, t + span[1]) : t + span[1]);
    if (b <= a || !W.isFree(v, a, b)) return -1;
    var shift = o.shift || 0;
    var ts = o.tonicStep != null ? o.tonicStep : fitTonic(W, v, theme, key, t, shift, o);
    var rn = realize(theme, key, ts, shift), id = W.entries.length, first = Infinity, last = -Infinity, count = 0;
    for (var i = 0; i < rn.length; i++) {
      var n = rn[i], at = t + n.t;
      if (at >= b) break;
      var dur = Math.min(n.dur, W.total - at);
      var hole = !!(o.holes && o.holes.some(function (h) { return n.t < h[1] && n.t + n.dur > h[0]; }));
      W.voices[v].notes.push({ t: at, dur: dur, p: hole ? null : n.p, role: info.role || info.kind, entry: id, fixed: true });
      first = Math.min(first, at); last = Math.max(last, at + dur); count++;
    }
    if (!count) return -1;
    W.addBusy(v, first, last); W.sort(v);
    W.entries.push({ id: id, kind: info.kind, variant: info.variant || null, stretto: !!info.stretto, voice: v,
      t: first, end: last, key: key.name, label: info.label, ref: info.ref == null ? -1 : info.ref, section: W.curSection });
    return id;
  }

  // ════════════════════════════════════════════════════════════════════════
  // Harmony: one chord per beat, inferred from the fixed notes
  // ════════════════════════════════════════════════════════════════════════
  function inferHarmony(W) {
    var S = W.slots, n = S.length, items = [], v, i, j, k;
    for (i = 0; i < n; i++) items.push([]);
    for (v = 0; v < W.V; v++) {
      W.voices[v].notes.forEach(function (note) {
        if (!note.p || note.pedal) return;
        var pc = mod(midiOf(note.p), 12), end = note.t + note.dur, wm = W.meter.weight(note.t);
        for (var si = W.slotIdx(note.t); si < n && S[si].t < end; si++) {
          var s = S[si], ov = Math.min(end, s.t + s.len) - Math.max(note.t, s.t);
          if (ov <= 0) continue;
          var atStart = note.t <= s.t;
          items[si].push({ pc: pc, w: ov / s.len * (atStart ? 1.4 : wm >= 1 ? 1.0 : 0.6),
            passing: !atStart && note.dur <= s.len / 2 && wm < 2 });
        }
      });
    }
    var prevCost = null, prevList = null, backs = [];
    for (i = 0; i < n; i++) {
      var list = chordsOf(S[i].key), cost = new Float64Array(list.length), bk = new Int16Array(list.length);
      for (j = 0; j < list.length; j++) {
        var c = list[j], e = c.base;
        for (k = 0; k < items[i].length; k++) {
          var it = items[i][k];
          if ((c.mask >> it.pc) & 1) { if (it.pc === c.rootPc) e -= 0.15 * it.w; }
          else e += (it.passing ? 0.7 : 3.0) * it.w;
        }
        if (S[i].only) e += S[i].only(c) ? (c.picardy ? -50 : 0) : 60;
        if (S[i].bias) e += S[i].bias(c);
        if (i === 0) { cost[j] = e + (c.root === 0 ? 0 : c.root === 4 ? 0.5 : 1.5); bk[j] = -1; }
        else {
          var best = INF, bi = 0;
          for (k = 0; k < prevList.length; k++) {
            var val = prevCost[k] + chordTrans(prevList[k], c);
            if (prevList[k] === c && S[i].w >= 4) val += 0.7;     // don't hold a chord across the barline
            if (val < best) { best = val; bi = k; }
          }
          cost[j] = best + e; bk[j] = bi;
        }
      }
      backs.push(bk); prevCost = cost; prevList = list;
    }
    var idx = 0;
    for (j = 1; j < prevCost.length; j++) if (prevCost[j] < prevCost[idx]) idx = j;
    for (i = n - 1; i >= 0; i--) { S[i].chord = chordsOf(S[i].key)[idx]; idx = backs[i][idx]; }
  }

  // ════════════════════════════════════════════════════════════════════════
  // Rhythm of the free voices
  // ════════════════════════════════════════════════════════════════════════
  function fillRhythm(W) {
    var meter = W.meter, M = meter.measure, V = W.V, motor = W.motor, rng = W.rng;
    var gs = meter.groupStarts, groups = gs.map(function (g, i) { return { t: g, end: i + 1 < gs.length ? gs[i + 1] : M }; });
    var free = [], role = [], v, mi, gi;
    for (v = 0; v < V; v++) { free.push(W.freeIntervals(v)); role.push({}); }
    function overlap(list, a, b) {
      var s = 0;
      for (var i = 0; i < list.length; i++) s += Math.max(0, Math.min(b, list[i][1]) - Math.max(a, list[i][0]));
      return s;
    }
    function onsets(u, a, b) {
      var c = 0, ns = W.voices[u].notes;
      for (var i = 0; i < ns.length; i++) if (ns[i].t >= a && ns[i].t < b) c++;
      return c;
    }
    // Who keeps the motion going in each half-measure?
    var prevRunner = -1, nM = Math.ceil(W.total / M);
    for (mi = 0; mi < nM; mi++) {
      for (gi = 0; gi < groups.length; gi++) {
        var a = mi * M + groups[gi].t, b = mi * M + groups[gi].end, len = b - a, fv = [];
        for (v = 0; v < V; v++) if (overlap(free[v], a, b) >= len / 2) fv.push(v);
        if (!fv.length) continue;
        var fixedRun = false;
        for (v = 0; v < V; v++) if (onsets(v, a, b) >= 0.7 * len / motor) fixedRun = true;
        var runner = -1;
        if (!fixedRun) {
          if (fv.indexOf(prevRunner) >= 0 && rng() < 0.6) runner = prevRunner;
          else {
            var wts = fv.map(function (x) { return (x === V - 1 && fv.length > 1) ? 0.35 : 1; });
            var tot = wts.reduce(function (p, q) { return p + q; }, 0), r = rng() * tot;
            for (var q2 = 0; q2 < fv.length; q2++) { r -= wts[q2]; if (r <= 0) { runner = fv[q2]; break; } }
            if (runner < 0) runner = fv[0];
          }
          prevRunner = runner;
        } else if (fv.length > 1 && rng() < 0.1) runner = fv[0];
        for (var x = 0; x < fv.length; x++) {
          var u = fv[x];
          role[u][a] = u === runner ? 'run' : (rng() < (u === V - 1 ? 0.4 : 0.6) ? 'med' : 'slow');
        }
      }
    }
    function emit(u, t, dur) { W.voices[u].notes.push({ t: t, dur: dur, p: null, role: 'free', entry: -1, fixed: false }); }
    function splitFill(u, t, len, D, ternary) {
      if (len <= D || len <= 2) { emit(u, t, len); return; }
      if (ternary) {
        var third = len / 3;
        if (D >= 2 * third) {
          var r = rng();
          if (r < 0.3) emit(u, t, len);
          else if (r < 0.8) { emit(u, t, 2 * third); emit(u, t + 2 * third, third); }
          else { emit(u, t, third); emit(u, t + third, 2 * third); }
        } else {
          for (var k = 0; k < 3; k++) splitFill(u, t + k * third, third, D, false);
        }
        return;
      }
      var half = len / 2;
      if (len <= 2 * D && rng() < 0.22) { emit(u, t, len); return; }
      if (half >= D && len / 4 >= Math.max(4, D / 2) && rng() < 0.1) {          // dotted figure
        emit(u, t, 3 * len / 4); emit(u, t + 3 * len / 4, len / 4); return;
      }
      splitFill(u, t, half, D, false); splitFill(u, t + half, half, D, false);
    }
    function alignedFill(u, t, end, bs, D) {
      var vals = [32, 16, 8, 4, 2, 1];
      while (t < end) {
        var off = t - bs, d = 1;
        for (var i = 0; i < vals.length; i++) {
          if (vals[i] <= end - t && vals[i] <= Math.max(D, motor) && off % vals[i] === 0) { d = vals[i]; break; }
        }
        emit(u, t, d); t += d;
      }
    }
    for (v = 0; v < V; v++) {
      free[v].forEach(function (iv) {
        var t = iv[0], end = iv[1];
        while (t < end) {
          var m0 = Math.floor(t / M) * M, tm = t - m0, beat = meter.beats[meter.beatIndexAt(tm)];
          var bs = m0 + beat.t, be = bs + beat.len, g = groups[0];
          for (var i = 0; i < groups.length; i++) if (groups[i].t <= tm) g = groups[i];
          var r = role[v][m0 + g.t] || 'med', gEnd = m0 + g.end;
          var D = r === 'run' ? motor : r === 'med' ? Math.min(beat.len, motor * 2) : beat.len;
          if (t === bs) {
            if (r === 'slow' && tm === g.t && gEnd <= end && gEnd - t > beat.len && notatable(gEnd - t) && rng() < 0.4) {
              emit(v, t, gEnd - t); t = gEnd; continue;
            }
            if (r !== 'run' && !beat.ternary && tm === g.t && gEnd - t === 2 * beat.len && gEnd <= end && beat.len >= 2 * motor && rng() < 0.16) {
              emit(v, t, 3 * beat.len / 2); emit(v, t + 3 * beat.len / 2, beat.len / 2); t = gEnd; continue;   // dotted quarter + eighth
            }
            if (r === 'slow' && be + beat.len <= Math.min(end, gEnd) && notatable(2 * beat.len) && rng() < 0.3) {
              emit(v, t, 2 * beat.len); t = be + beat.len; continue;
            }
            if (be <= end) { splitFill(v, t, beat.len, D, beat.ternary); t = be; continue; }
          }
          var stop = Math.min(end, be);
          alignedFill(v, t, stop, bs, D); t = stop;
        }
      });
      W.sort(v);
    }
  }

  // ════════════════════════════════════════════════════════════════════════
  // Pitches of the free voices: Viterbi over candidate notes
  // ════════════════════════════════════════════════════════════════════════
  function candInfo(p, key) {
    var L = mod(p.step, 7), m = midiOf(p);
    return { step: p.step, acc: p.acc, midi: m, pc: mod(m, 12), deg: mod(L - key.letter, 7), alt: p.acc - sigAcc(key.fifths, L) };
  }
  function candidates(W, v, key, ch) {
    var id = v + '|' + key.id + '|' + ch.name;
    if (W.cand[id]) return W.cand[id];
    var r = W.ranges[v], out = [];
    for (var step = 7; step < 70; step++) {
      var nm = natMidi(step);
      if (nm < r.lo - 4 || nm > r.hi + 4) continue;
      var L = mod(step, 7), d = mod(L - key.letter, 7), base = sigAcc(key.fifths, L), alts = [0];
      if (key.mode === 'minor') {
        if (ch.picardy) { if (d === 2) alts = [1]; }
        else if (d === 6) alts = ch.lt >= 0 ? [1] : (ch.subtonic || ch.minorV || ch.root === 2) ? [0] : [0, 1];
        else if (d === 5) alts = (ch.dom || ch.root === 0) ? [0, 1] : [0];
      }
      for (var k = 0; k < alts.length; k++) {
        var m = nm + base + alts[k];
        out.push({ step: step, acc: base + alts[k], midi: m, pc: mod(m, 12), deg: d, alt: alts[k] });
      }
    }
    return (W.cand[id] = out);
  }

  // Price of sounding `my` (voice mv) against another voice's note o.
  function vert(W, my, mv, o, lowest, w, myCh) {
    var d = my - o.m, ad = Math.abs(d), c = 0;
    if ((o.u < mv && d > 0) || (o.u > mv && d < 0)) c += 3 + 0.5 * ad;       // voices crossed
    if (o.ped) return c;                                                      // anything may sound over a pedal
    if (d === 0) return c + 1.0;
    var ic = ad % 12;
    if (ic === 1 || ic === 2 || ic === 10 || ic === 11 || ic === 6) {
      if (myCh && o.chord) c += 0.4;                                          // both chord tones (V7, vii°)
      else c += (w >= 2 ? 5 : w >= 1 ? 2.2 : 1) * ((ic === 1 || ic === 11) ? 1.3 : 1);
    } else if (ic === 5 || ic === 7) {
      var lowV = Math.max(o.u, mv), up = lowV === mv ? o.m - my : my - o.m;
      if (mod(up, 12) === 5 && lowV === lowest) c += (w >= 2 ? 2.5 : 0.8);    // a fourth above the bass
      else c += W.avoidFifths ? (w >= 2 ? 1.4 : 0.5) : 0.25;
    } else if (ic === 0) c += W.V === 2 ? 0.9 : 0.35;
    return c;
  }

  function noteInfo(W, v, note, fixedP) {
    var t = note.t, end = t + note.dur, si = W.slotIdx(t), slot = W.slots[si], ch = slot.chord, key = slot.key;
    var Cn = fixedP ? [candInfo(fixedP, key)] : candidates(W, v, key, ch);
    var n = Cn.length, E = new Float64Array(n), nct = new Uint8Array(n), susp = new Uint8Array(n);
    var info = { note: note, t: t, end: end, C: Cn, E: E, nct: nct, susp: susp, ch: ch, key: key };
    if (fixedP) return info;
    var w = W.meter.weight(t), oth = [], lowest = v, mask = 0, u, q, m;
    for (u = 0; u < W.V; u++) {
      if (u === v) continue;
      q = W.at(u, t);
      if (!q) continue;
      if (u > lowest) lowest = u;
      if (q.p) {
        m = midiOf(q.p);
        oth.push({ u: u, m: m, ped: !!q.pedal, chord: (ch.mask >> mod(m, 12)) & 1 });
        if (!q.pedal) mask |= 1 << mod(m, 12);
      }
    }
    var later = [];
    for (var j = si + 1; j < W.slots.length && W.slots[j].t < end; j++) {
      var s = W.slots[j], os = [];
      for (u = 0; u < W.V; u++) {
        if (u === v) continue;
        q = W.at(u, s.t);
        if (q && q.p && q.t === s.t && !q.pedal) { m = midiOf(q.p); os.push({ u: u, m: m, ped: false, chord: (s.chord.mask >> mod(m, 12)) & 1 }); }
      }
      later.push({ s: s, os: os });
    }
    var r = W.ranges[v], isBass = lowest === v, long = note.dur >= slot.len, onBeat = t === slot.t;
    for (var ci = 0; ci < n; ci++) {
      var c = Cn[ci], e = W.rng() * W.noise;
      if (c.midi < r.lo) e += 1.5 + (r.lo - c.midi) * 1.5; else if (c.midi > r.hi) e += 1.5 + (c.midi - r.hi) * 1.5;
      var dc = Math.abs(c.midi - r.c); if (dc > 7) e += (dc - 7) * 0.12;
      var isCh = (ch.mask >> c.pc) & 1;
      if (!isCh) { nct[ci] = 1; e += (w >= 2 ? 4.5 : w >= 1 ? 1.4 : 0.6) + (long ? 3 : 0) + (note.dur > W.motor * 2 ? 1 : 0); }
      for (var k = 0; k < oth.length; k++) e += vert(W, c.midi, v, oth[k], lowest, w, isCh);
      for (k = 0; k < later.length; k++) {
        var inCh = (later[k].s.chord.mask >> c.pc) & 1;
        if (!inCh) { e += 2.4; susp[ci] = 1; } else susp[ci] = 0;
        for (var z = 0; z < later[k].os.length; z++) e += 0.7 * vert(W, c.midi, v, later[k].os[z], lowest, 2, inCh);
      }
      if (onBeat && isCh) {
        var has = (mask >> c.pc) & 1;
        if (c.pc === ch.lt && has) e += 3;                                    // never double the leading tone
        else if (c.pc === ch.thirdPc) e += has ? 0.3 : -0.7;                  // complete the triad
        if (note.final) {                                                     // the last chord wants every tone
          if (!has) e -= 2;
          else e += c.pc === ch.thirdPc ? 2 : c.pc === ch.fifthPc ? 1 : 0.4;
          if (v === 0 && c.pc === ch.fifthPc) e += 0.6;                       // and rarely the fifth on top
        }
        if (c.pc === ch.seventhPc) e += has ? 2 : 0.3;
        if (isBass) { if (c.pc === ch.rootPc) e -= 0.5; else if (c.pc === ch.fifthPc) e += 1.6; else if (c.pc === ch.seventhPc) e += 1.2; }
      }
      if (key.mode === 'minor' && !ch.picardy) {
        if (c.deg === 6 && c.alt === 1 && !ch.dom) e += 0.8;
        if (c.deg === 5 && c.alt === 1) e += 0.7;
      }
      E[ci] = e;
    }
    return info;
  }

  function moveClass(ds) { return ds === 0 ? 0 : ds === 1 ? 1 : ds === -1 ? 2 : ds === 2 ? 3 : ds === -2 ? 4 : ds > 0 ? 5 : 6; }
  function mel(ds, dm, last, fast, afterRest) {
    var ad = Math.abs(ds), am = Math.abs(dm), c;
    if (ad === 0) c = dm === 0 ? (fast ? 4.5 : 3.0) : 6;
    else if (ad === 1) c = am === 3 ? 9 : 0;                                  // augmented second
    else if (ad === 2) c = 0.85;
    else if (ad === 3) c = am === 6 ? 5 : 1.3;
    else if (ad === 4) c = am === 6 ? 3.5 : am === 8 ? 6 : 1.6;
    else if (ad === 5) c = 2.8;
    else if (ad === 6) c = 7;
    else if (ad === 7) c = 2.2;
    else c = 12 + ad;
    if (fast && ad >= 2) c *= ad === 2 ? 1.6 : 2.5;
    if (last >= 5) {                                                          // after a leap: turn back by step
      var up = last === 5;
      if (ad === 1 && ((up && ds < 0) || (!up && ds > 0))) c -= 0.3;
      else if ((up && ds > 0) || (!up && ds < 0)) c += ad >= 2 ? 3 : 1.2;
    } else if (last === 3 || last === 4) {
      if (ad >= 3 && ((last === 3 && ds > 0) || (last === 4 && ds < 0))) c += 1.2;
    } else if ((last === 1 && ds === 1) || (last === 2 && ds === -1)) c -= 0.15;   // scales like to continue
    if (afterRest) c *= 0.4;
    return c;
  }

  function solveRun(W, v, i0, i1) {
    var VN = W.voices[v].notes, beat0 = W.meter.beats[0].len, seq = [], i, k;
    var prev = i0 > 0 ? VN[i0 - 1] : null, next = i1 < VN.length ? VN[i1] : null;
    if (prev && prev.p && VN[i0].t - (prev.t + prev.dur) <= 2 * beat0) seq.push(noteInfo(W, v, prev, prev.p));
    var firstFree = seq.length;
    for (i = i0; i < i1; i++) seq.push(noteInfo(W, v, VN[i], null));
    var lastFree = seq.length - 1;
    if (next && next.p && next.t - seq[lastFree].end <= 2 * beat0) seq.push(noteInfo(W, v, next, next.p));

    var cost = new Float64Array(seq[0].C.length * 7).fill(INF), backs = [null];
    for (i = 0; i < seq[0].C.length; i++) cost[i * 7] = seq[0].E[i];
    var outerPair = function (u) { return (u === 0 || v === 0) && (u === W.V - 1 || v === W.V - 1); };

    for (k = 1; k < seq.length; k++) {
      var A = seq[k - 1], B = seq[k], na = A.C.length, nb = B.C.length;
      var nc = new Float64Array(nb * 7).fill(INF), bk = new Int32Array(nb * 7).fill(-1);
      var gap = B.t - A.end, afterRest = gap > 0, movers = [];
      if (!afterRest) {
        for (var u = 0; u < W.V; u++) {
          if (u === v) continue;
          var oc = W.at(u, B.t), op = W.at(u, B.t - 1);
          if (oc && op && oc !== op && oc.p && op.p && oc.t === B.t && !oc.pedal && !op.pedal) {
            var pm = midiOf(op.p), cm = midiOf(oc.p);
            if (pm !== cm) movers.push({ pm: pm, cm: cm, ps: op.p.step, cs: oc.p.step, outer: outerPair(u) });
          }
        }
      }
      var changed = A.ch !== B.ch, fast = B.note.dur <= W.fastDur && A.note.dur <= W.fastDur;
      var resolves = changed && A.ch.dom && (B.ch.root === 0 || B.ch.root === 5);
      var minor = A.key.mode === 'minor' && !A.ch.picardy;
      for (var bi = 0; bi < nb; bi++) {
        var b = B.C[bi], eb = B.E[bi];
        for (var ai = 0; ai < na; ai++) {
          var a = A.C[ai], ds = b.step - a.step, dm = b.midi - a.midi, x = eb, mi;
          for (mi = 0; mi < movers.length; mi++) {                            // parallel and hidden perfects
            if (dm === 0) break;
            var mv = movers[mi], i1c = Math.abs(a.midi - mv.pm) % 12, i2c = Math.abs(b.midi - mv.cm) % 12, same = dm * (mv.cm - mv.pm) > 0;
            if (i1c === i2c && (i1c === 0 || i1c === 7)) x += same ? (i1c === 0 ? 16 : 13) : 5;
            // Invertible counterpoint: parallel fourths become parallel fifths when the voices swap.
            else if (W.avoidFifths && same && i1c === 5 && i2c === 5) x += 12;
            else if (same && (i2c === 0 || i2c === 7) && mv.outer && Math.abs(dm) > 2) x += 1.5;
            // A theme that will be restated in other keys and modes must avoid even unequal
            // fifths (diminished -> perfect), which turn into parallels once transposed.
            else if (W.avoidFifths && same && (Math.abs(a.step - mv.ps) % 7 === 4 || Math.abs(a.step - mv.ps) % 7 === 3) && Math.abs(a.step - mv.ps) % 7 === Math.abs(b.step - mv.cs) % 7) x += 12;
          }
          if (!afterRest) {
            if (A.nct[ai] && Math.abs(ds) !== 1) x += 7;                      // dissonance leaves by step
            if (A.susp[ai] && ds !== -1) x += 6;                              // suspension resolves down
            if (B.nct[bi]) { if (Math.abs(ds) > 1) x += 4.5; if (A.nct[ai]) x += 1.2; }
            if (resolves && a.pc === A.ch.lt && ds !== 1) x += (v === 0 || v === W.V - 1) ? 2.5 : 1;
            if (changed && a.pc === A.ch.seventhPc && ds !== -1) x += 3;
          }
          if (minor) {
            if (a.deg === 6 && a.alt === 1 && ds !== 1 && !(ds === -1 && b.deg === 5 && b.alt === 1)) x += (!changed && A.ch.dom) ? 0.6 : 4;
            if (a.deg === 5 && a.alt === 1 && !(ds === 1 && b.deg === 6 && b.alt === 1)) x += 5;
            if (a.deg === 6 && a.alt === 0 && ds === 1 && b.deg === 0) x += 3;
          }
          var mc = moveClass(ds), idx = bi * 7 + mc, base = ai * 7;
          for (var m = 0; m < 7; m++) {
            var pc = cost[base + m];
            if (pc >= INF) continue;
            var val = pc + x + mel(ds, dm, m, fast, afterRest);
            if (val < nc[idx]) { nc[idx] = val; bk[idx] = base + m; }
          }
        }
      }
      cost = nc; backs.push(bk);
    }
    var best = 0;
    for (i = 1; i < cost.length; i++) if (cost[i] < cost[best]) best = i;
    for (k = seq.length - 1; k >= 0; k--) {
      if (k >= firstFree && k <= lastFree) {
        var cnd = seq[k].C[(best / 7) | 0];
        seq[k].note.p = { step: cnd.step, acc: cnd.acc };
      }
      if (k > 0) best = backs[k][best];
    }
  }
  function solveVoice(W, v) {
    var VN = W.voices[v].notes, i = 0;
    while (i < VN.length) {
      if (VN[i].p) { i++; continue; }
      var j = i;
      while (j < VN.length && !VN[j].p) j++;
      solveRun(W, v, i, j);
      i = j;
    }
  }

  // How harshly two melodies grind against each other (0 = clean).
  function pairScore(A, B, meter) {
    var seen = {}, ts = [], cost = 0, n = 0, pa = null, pb = null;
    A.concat(B).forEach(function (x) { if (!seen[x.t]) { seen[x.t] = 1; ts.push(x.t); } });
    ts.sort(function (a, b) { return a - b; });
    function find(L, t) { for (var i = 0; i < L.length; i++) if (t >= L[i].t && t < L[i].t + L[i].dur) return L[i]; return null; }
    ts.forEach(function (t) {
      var a = find(A, t), b = find(B, t);
      if (a && b) {
        n++;
        var w = meter.weight(t), ic = Math.abs(a.m - b.m) % 12;
        if (ic === 1 || ic === 2 || ic === 6 || ic === 10 || ic === 11) cost += w >= 2 ? 3 : w >= 1 ? 1.2 : 0.5;
        else if (ic === 5) cost += w >= 2 ? 1 : 0.3;
        if (pa && pb && pa !== a && pb !== b && (ic === 0 || ic === 7) && Math.abs(pa.m - pb.m) % 12 === ic && pa.m !== a.m) cost += 4;
      }
      pa = a; pb = b;
    });
    return n ? cost / n : 0;
  }
  function pitchedAt(theme, key, ts, shift, t0) {
    return realize(theme, key, ts, shift).map(function (n) { return { t: t0 + n.t, dur: n.dur, m: midiOf(n.p) }; });
  }

  // ════════════════════════════════════════════════════════════════════════
  // generate
  // ════════════════════════════════════════════════════════════════════════
  var RANGES = {
    2: [{ lo: 57, hi: 84, c: 70 }, { lo: 36, hi: 64, c: 52 }],
    3: [{ lo: 60, hi: 84, c: 72 }, { lo: 52, hi: 74, c: 63 }, { lo: 36, hi: 62, c: 50 }],
    4: [{ lo: 60, hi: 84, c: 73 }, { lo: 53, hi: 76, c: 65 }, { lo: 47, hi: 69, c: 58 }, { lo: 36, hi: 62, c: 49 }]
  };
  var NAMES = { 2: ['Upper', 'Lower'], 3: ['Soprano', 'Alto', 'Bass'], 4: ['Soprano', 'Alto', 'Tenor', 'Bass'] };
  var COLORS = { 2: [0, 3], 3: [0, 1, 3], 4: [0, 1, 2, 3] };
  var ORDERS = {
    2: [[0, 1], [1, 0]],
    3: [[0, 1, 2], [1, 0, 2], [2, 1, 0]],
    4: [[0, 1, 2, 3], [1, 0, 2, 3], [2, 1, 0, 3], [3, 2, 1, 0]]
  };
  var DEFAULT_ELEMENTS = { tonalAnswer: true, countersubject: true, episodes: true, stretto: true,
    inversion: false, augmentation: false, diminution: false, pedal: true, picardy: true };

  /**
   * @param {Object} opts
   * @param {SubjectNote[]} opts.subject
   * @param {{num:number,den:number}} opts.meter
   * @param {Key} opts.key
   * @param {number} opts.voices     2, 3 or 4
   * @param {number} opts.measures   requested length; extended if the plan cannot fit
   * @param {Object} opts.elements   see DEFAULT_ELEMENTS
   * @param {number} [opts.seed]
   * @returns {Score}
   */
  function generate(opts) {
    var el = {}, k0;
    for (k0 in DEFAULT_ELEMENTS) el[k0] = DEFAULT_ELEMENTS[k0];
    for (k0 in (opts.elements || {})) el[k0] = !!opts.elements[k0];
    var warnings = [];
    var meter = C.makeMeter(opts.meter.num, opts.meter.den);
    var K0 = C.makeKey(opts.key.letter, opts.key.acc, opts.key.mode);
    var V = Math.max(2, Math.min(4, opts.voices | 0 || 3));
    var seed = (opts.seed != null && isFinite(opts.seed)) ? (opts.seed >>> 0) : ((Math.random() * 4294967296) >>> 0);
    var rng = mulberry32(seed);
    var M = meter.measure, U = meter.unit, mU = M / U, beat0 = meter.beats[0].len;
    var R = RANGES[V];

    // ── the subject ────────────────────────────────────────────────────
    var sn = (opts.subject || []).filter(function (n) { return n && n.dur > 0 && n.t >= 0; })
      .map(function (n) { return { t: Math.round(n.t), dur: Math.round(n.dur), step: n.step, acc: n.acc || 0 }; })
      .sort(function (a, b) { return a.t - b.t; });
    for (var q = 0; q < sn.length - 1; q++) if (sn[q].t + sn[q].dur > sn[q + 1].t) sn[q].dur = sn[q + 1].t - sn[q].t;
    sn = sn.filter(function (n) { return n.dur > 0; });
    if (!sn.length) throw new Error('The subject is empty — place some notes on the staff first.');
    var lead = Math.floor(sn[0].t / U) * U;
    sn.forEach(function (n) { n.t -= lead; });
    var subjEnd = 0;
    sn.forEach(function (n) { subjEnd = Math.max(subjEnd, n.t + n.dur); });
    var P = Math.ceil(subjEnd / U) * U, pU = P / U;
    var T0 = sn[0].step - mod(sn[0].step - K0.letter, 7);
    var subjPitched = sn.map(function (n) { return { t: n.t, dur: n.dur, p: { step: n.step, acc: n.acc } }; });
    var S = themeFrom(subjPitched, K0, T0);

    // The motor: the note value that keeps running underneath everything.
    var counts = {}, shortest = Infinity, common = Infinity;
    sn.forEach(function (n) { counts[n.dur] = (counts[n.dur] || 0) + 1; shortest = Math.min(shortest, n.dur); });
    for (var dk in counts) if (counts[dk] >= Math.max(2, 0.15 * sn.length)) common = Math.min(common, +dk);
    if (!isFinite(common)) common = shortest;
    if (!isPow2(common)) common = common % 3 === 0 ? common / 3 : 4;
    var motorMax = 4; while (motorMax * 2 <= beat0 / 2) motorMax *= 2;
    var motor = Math.max(4, Math.min(motorMax, common));

    // ── related keys ───────────────────────────────────────────────────
    var major = K0.mode === 'major';
    var KD = C.relKey(K0, 4, 7);
    var KEYMAP = {
      tonic: K0, dom: KD, sub: C.relKey(K0, 3, 5),
      rel: major ? C.relKey(K0, 5, 9, 'minor') : C.relKey(K0, 2, 3, 'major'),
      alt: major ? C.relKey(K0, 1, 2, 'minor') : C.relKey(K0, 6, 10, 'major')
    };
    for (var kk in KEYMAP) if (Math.abs(KEYMAP[kk].fifths) > 8) KEYMAP[kk] = K0;

    // ── voices: who starts ─────────────────────────────────────────────
    var meanMidi = 0;
    sn.forEach(function (n) { meanMidi += midiOf(n); });
    meanMidi /= sn.length;
    var startV = 0;
    for (var v0 = 1; v0 < V; v0++) if (Math.abs(R[v0].c - meanMidi) < Math.abs(R[startV].c - meanMidi)) startV = v0;
    var order = ORDERS[V][startV];
    var fitsAsWritten = sn.every(function (n) { var m = midiOf(n); return m >= R[startV].lo - 2 && m <= R[startV].hi + 2; });

    // ── the answer ─────────────────────────────────────────────────────
    var headSpan = meter.groupStarts.length > 1 ? meter.groupStarts[1] : M;
    var mutated = [];
    var ansPitched = subjPitched.map(function (n, i) {
      var deg = mod(n.p.step - K0.letter, 7), alt = n.p.acc - sigAcc(K0.fifths, mod(n.p.step, 7));
      var leap = i === 0 || Math.abs(n.p.step - subjPitched[i - 1].p.step) >= 2;
      var mut = el.tonalAnswer && deg === 4 && alt === 0 && i < 5 && n.t < sn[0].t + headSpan && leap;
      if (mut) mutated.push([n.t, n.t + n.dur]);
      return { t: n.t, dur: n.dur, p: mut ? trans(n.p, 3, 5) : trans(n.p, 4, 7) };
    });
    var Ans = themeFrom(ansPitched, KD, T0 + 4);
    var Sinv = invertTheme(S);
    var Saug = scaleTheme(S, 2, 1);
    var dimOK = sn.every(function (n) { return n.t % 2 === 0 && n.dur % 2 === 0 && n.dur >= 4; }) && P / 2 >= beat0;
    var Sdim = dimOK ? scaleTheme(S, 1, 2) : null;
    if (el.diminution && !dimOK) warnings.push('Diminution was skipped: the subject\'s note values are too short to halve.');

    function makeWorld(total, nV, ranges) { return new World(meter, nV, ranges, total, K0, rng, motor); }

    // ── the countersubject ─────────────────────────────────────────────
    var csTheme = null, csInv = null, csTonic0 = null, firstTonic = null;
    (function () {
      var a = order[0] < order[1] ? 0 : 1, b = 1 - a;
      var W = makeWorld(2 * P, 2, a === 0 ? [R[order[0]], R[order[1]]] : [R[order[1]], R[order[0]]]);
      W.avoidFifths = true;
      firstTonic = fitsAsWritten ? T0 : fitTonic(W, a, S, K0, 0, 0, null);
      if (!el.countersubject || opts.planOnly) return;
      placeTheme(W, a, S, K0, 0, { kind: 'subject' }, { tonicStep: firstTonic });
      placeTheme(W, b, Ans, KD, P, { kind: 'answer' }, { center: R[order[1]].c });
      W.setKey(0, P, K0); W.setKey(P, 2 * P, KD);
      fillRhythm(W); inferHarmony(W); solveVoice(W, a);
      var notes = W.voices[a].notes.filter(function (n) { return n.t >= P && !n.fixed && n.p; });
      if (notes.length < 2) return;
      csTonic0 = notes[0].p.step - mod(notes[0].p.step - KD.letter, 7);
      csTheme = themeFrom(notes.map(function (n) { return { t: n.t - P, dur: Math.min(n.dur, 2 * P - n.t), p: n.p }; }), KD, csTonic0);
      csInv = invertTheme(csTheme);
    })();

    // ── stretto: find the tightest overlap that still sounds ───────────
    var stretto = null;
    if (el.stretto) {
      var bestS = null, tsS = K0.letter + 28;
      var lead0 = pitchedAt(S, K0, tsS, 0, 0);
      for (var d = beat0; d <= P - beat0; d += beat0) {
        if (d < P / 4) continue;
        for (var lv = 0; lv < 2; lv++) {
          var level = lv ? 4 : 0;
          var sc = pairScore(lead0, pitchedAt(S, K0, tsS - 7, level, d), meter) + 0.35 * d / P + (d % U ? 0.12 : 0) + (lv ? 0.05 : 0);
          if (!bestS || sc < bestS.sc) bestS = { sc: sc, d: d, level: level };
        }
      }
      if (bestS) stretto = bestS;
      else warnings.push('Stretto was skipped: the subject is too short to overlap with itself.');
    }

    // ── plan the form (in units of U) ──────────────────────────────────
    var N = Math.max(1, opts.measures | 0 || 16);
    var pedalOK = el.pedal && V >= 3;
    var expoU = V * pU;
    var tailM = pedalOK ? 3 : 2;
    var needM = Math.ceil(expoU / mU) + 2;
    if (N < needM + (tailM - 2)) tailM = 2;
    if (N < needM) {
      warnings.push('Lengthened from ' + N + ' to ' + needM + ' measures: a ' + V + '-voice exposition of this subject needs that much.');
      N = needM;
    }
    var Nu = N * mU, total = Nu * U;
    var strettoU = stretto ? Math.ceil(((V - 1) * stretto.d + P) / U) : 0;
    var fgU = stretto ? strettoU : pU;
    var eMin = mU, ePref = 2 * mU;
    var codetta = 0;
    if (V >= 3 && Nu - expoU - tailM * mU >= fgU + 2 * mU + 1 && (opts.planOnly || rng() < 0.6)) codetta = 1;
    expoU += codetta;
    var B = Nu - expoU - tailM * mU;
    var hasFinal = B >= fgU;
    if (!hasFinal && stretto && B >= pU) { stretto = null; fgU = pU; hasFinal = true; warnings.push('No room for a stretto in ' + N + ' measures; a single final entry is used instead.'); }
    if (!hasFinal && el.stretto && stretto) warnings.push('No room for a stretto in ' + N + ' measures.');
    var chosen = [], used = 0, epLens = [];
    if (hasFinal) {
      var B2 = B - fgU;
      var specials = [];
      if (el.inversion) specials.push({ kind: 'inv', key: 'tonic', ord: 1, name: 'the inversion' });
      if (el.diminution && dimOK) specials.push({ kind: 'dim', key: 'tonic', ord: 3, name: 'the diminution' });
      if (el.augmentation) specials.push({ kind: 'aug', key: 'tonic', ord: 5, name: 'the augmentation' });
      var sizeOf = function (it) { return it.kind === 'aug' ? 2 * pU : pU; };
      specials.forEach(function (sp) {
        if (used + sizeOf(sp) + (chosen.length + 2) * eMin <= B2) { chosen.push(sp); used += sizeOf(sp); }
        else warnings.push('No room for ' + sp.name + ' in ' + N + ' measures — try a longer fugue.');
      });
      var plainKeys = ['rel', 'sub', 'dom', 'alt', 'tonic'], plainOrd = [0, 2, 4, 6, 7];
      for (var pi = 0; pi < 200; pi++) {
        if (used + pU + (chosen.length + 2) * ePref > B2) break;
        var it = { kind: 'S', key: plainKeys[pi % 5], ord: pi < 5 ? plainOrd[pi] : 3 + pi };
        if (pi >= 5 && el.inversion && pi % 3 === 0) it.kind = 'inv';
        chosen.push(it); used += pU;
      }
      chosen.sort(function (a, b) { return a.ord - b.ord; });
      var E = B2 - used, nEp = chosen.length + 1, baseE = Math.floor(E / nEp), rem = E - baseE * nEp;
      for (var ei = 0; ei < nEp; ei++) epLens.push(baseE + (ei >= nEp - rem ? 1 : 0));
    } else {
      if (B > 0) epLens.push(B);
      [['inversion', 'the inversion'], ['augmentation', 'the augmentation'], ['diminution', 'the diminution']].forEach(function (x) {
        if (el[x[0]] && (x[0] !== 'diminution' || dimOK)) warnings.push('No room for ' + x[1] + ' in ' + N + ' measures — try a longer fugue.');
      });
      if (!(el.stretto && stretto)) warnings.push('No room for a final entry of the subject in ' + N + ' measures; the fugue closes straight after the exposition.');
    }
    if (opts.planOnly) return { measures: N, warnings: warnings };

    // ── write the thematic material ────────────────────────────────────
    var W = makeWorld(total, V, R);
    var sections = [], lastUse = [], epCount = 0, firstSubjectId = 0, firstCsId = -1, prevEntryVoice = -1;
    for (var lu = 0; lu < V; lu++) lastUse.push(-1);
    function section(type, name, t, end, key) {
      W.curSection = sections.length;
      sections.push({ id: sections.length, type: type, name: name, t: t, end: end, key: key.name });
    }
    function placeCS(u, form, key, t, o) {
      if (!csTheme || u < 0) return;
      var th = form === 'inv' ? csInv : csTheme;
      var opt = o || {};
      if (form !== 'A' && mutated.length) opt.holes = mutated;
      var id = placeTheme(W, u, th, key, t, { kind: 'countersubject', role: 'countersubject',
        variant: form === 'inv' ? 'inversion' : null, label: form === 'inv' ? 'Countersubject · inverted' : 'Countersubject', ref: firstCsId }, opt);
      if (firstCsId < 0 && id >= 0) firstCsId = id;
    }
    function centerStep(midi) {
      var best = 28, bd = Infinity;
      for (var s = 7; s < 63; s++) { var dd = Math.abs(natMidi(s) - midi); if (dd < bd) { bd = dd; best = s; } }
      return best;
    }
    function stepNear(letter, midi) {
      var best = letter + 28, bd = Infinity;
      for (var oct = 0; oct < 9; oct++) { var s = letter + 7 * oct, dd = Math.abs(natMidi(s) - midi); if (dd < bd) { bd = dd; best = s; } }
      return best;
    }

    // Exposition
    section('exposition', 'Exposition', 0, expoU * U, K0);
    var t = 0, curKey = K0;
    for (var e = 0; e < V; e++) {
      if (e === 2 && codetta) { W.setKey(t, t + U, K0); t += U; }
      var isAns = e % 2 === 1, key = isAns ? KD : K0, vv = order[e];
      W.setKey(t, t + P, key);
      var id = placeTheme(W, vv, isAns ? Ans : S, key, t,
        { kind: isAns ? 'answer' : 'subject', role: isAns ? 'answer' : 'subject', label: isAns ? 'Answer' : 'Subject', ref: e === 0 ? -1 : firstSubjectId },
        e === 0 ? { tonicStep: firstTonic } : null);
      if (e === 0) firstSubjectId = id;
      if (e >= 1) placeCS(order[e - 1], isAns ? 'A' : 'S', key, t, e === 1 && csTonic0 != null ? { tonicStep: csTonic0 } : null);
      lastUse[vv] = t; prevEntryVoice = vv; curKey = key;
      t += P;
    }

    function pickVoice(exclude) {
      var best = -1, bs = Infinity;
      for (var v = 0; v < V; v++) {
        if (exclude.indexOf(v) >= 0) continue;
        var s = lastUse[v] + rng() * U * 0.5;
        if (s < bs) { bs = s; best = v; }
      }
      return best < 0 ? 0 : best;
    }
    function otherVoice(exclude, prefer) {
      if (prefer >= 0 && exclude.indexOf(prefer) < 0) return prefer;
      var list = [];
      for (var v = 0; v < V; v++) if (exclude.indexOf(v) < 0) list.push(v);
      return list.length ? list[Math.floor(rng() * list.length)] : -1;
    }

    // Motifs for the episodes: the busiest fragments of subject and countersubject.
    var motifs = [];
    (function () {
      var src = [S].concat(csTheme ? [csTheme] : []);
      src.forEach(function (th, si) {
        for (var k = 0; k < pU; k++) {
          var mth = sliceTheme(th, k * U, (k + 1) * U);
          if (mth.notes.length >= 2) motifs.push({ theme: mth, n: mth.notes.length + (si === 0 && k === 0 ? 0.5 : 0), src: si });
        }
      });
      motifs.sort(function (a, b) { return b.n - a.n; });
    })();

    function doEpisode(t, len, Ka, Kb, nextV, o) {
      if (len <= 0) return;
      o = o || {};
      epCount++;
      section('episode', 'Episode ' + epCount, t, t + len, Kb);
      var nU = len / U, uA = Math.floor(nU / 2);
      W.setKey(t, t + uA * U, Ka); W.setKey(t + uA * U, t + len, Kb);
      W.addBias(W.slots[W.slotIdx(t + len - 1)], function (ch) { return ch.dom ? -0.8 : 0; });
      var pedalVoice = -1, v;
      if (o.pedal && len >= M) {
        var pl = Math.min(len, 2 * M), pv = V - 1, pa = t + len - pl;
        if (W.isFree(pv, pa, t + len)) {
          var dl = mod(K0.letter + 4, 7), ps = stepNear(dl, R[pv].c - 4);
          var pid = W.entries.length;
          W.voices[pv].notes.push({ t: pa, dur: pl, p: { step: ps, acc: sigAcc(K0.fifths, dl) }, role: 'pedal', entry: pid, fixed: true, pedal: true });
          W.addBusy(pv, pa, t + len); W.sort(pv);
          W.entries.push({ id: pid, kind: 'pedal', variant: null, stretto: false, voice: pv, t: pa, end: t + len, key: K0.name, label: 'Dominant pedal', ref: -1, section: W.curSection });
          pedalVoice = pv;
          for (var si = W.slotIdx(pa); si < W.slots.length && W.slots[si].t < t + len; si++) {
            W.addBias(W.slots[si], function (ch) { return (ch.root === 4 || ch.root === 0 || ch.root === 6) ? -0.3 : 0.9; });
          }
        }
      }
      var avail = [];
      for (v = 0; v < V; v++) if (v !== pedalVoice && W.started(v, t)) avail.push(v);
      var cand = avail.filter(function (x) { return V < 3 || nextV.indexOf(x) < 0; });
      if (!cand.length) cand = avail;
      // the voice about to enter falls silent first, so its entry is heard
      nextV.forEach(function (u) {
        if (u === pedalVoice) return;
        var rl = V >= 3 ? Math.min(len, U) : Math.min(len, beat0);
        if (W.isFree(u, t + len - rl, t + len)) W.addBusy(u, t + len - rl, t + len);
      });
      if (!el.episodes || nU < 2 || !motifs.length || !cand.length) return;
      // A long episode is built in two paragraphs, each with its own motif, direction and
      // pair of voices, so the sequence never outstays its welcome.
      var nMot = Math.max(1, Math.min(3, motifs.length));
      var segLen = nU > 4 ? Math.ceil(nU / 2) : nU;
      var prevId = firstSubjectId, dir0 = rng() < 0.75 ? -1 : 1, swap = rng() < 0.5;
      for (var j = 0; j < nU; j++) {
        var seg = Math.floor(j / segLen), j0 = seg * segLen, nSeg = Math.min(segLen, nU - j0);
        var mo = motifs[(epCount - 1 + seg) % nMot].theme;
        var X = cand[0], Y = cand.length > 1 ? cand[1] : cand[0];
        if (cand.length > 2 && ((seg % 2 === 1) !== swap)) { X = cand[1]; Y = cand[2]; }
        var dialogue = cand.length >= 2 && (nSeg >= 3 || rng() < 0.6);
        if (V === 2 && cand.length === 2 && nextV.length) { X = nextV[0] === 0 ? 1 : 0; Y = 1 - X; dialogue = true; }
        var dir = seg % 2 ? -dir0 : dir0;
        var mean = 0;
        for (var mi2 = 0; mi2 < mo.notes.length; mi2++) mean += mo.notes[mi2].deg - mo.notes[0].deg;
        mean /= mo.notes.length;
        // the last statement of the episode never falls to the voice that is about to enter
        var who = dialogue ? (((nU - 1 - j) % 2 === 0) ? X : Y) : X;
        var key = j < uA ? Ka : Kb, tj = t + j * U;
        var center = centerStep(R[who].c);                    // diatonic step at the voice's middle
        var firstStep = Math.round(center - mean - dir * (nSeg - 1) / 2 + dir * (j - j0) + 1);
        var ts0 = key.letter + 28, shift = firstStep - (ts0 + mo.notes[0].deg);
        var mid = placeTheme(W, who, mo, key, tj, { kind: 'motif', role: 'motif', label: 'Episode motif', ref: prevId }, { tonicStep: ts0, shift: shift });
        if (mid >= 0) prevId = mid;
      }
    }

    function doEntry(t, it, voices) {
      var key = KEYMAP[it.key], len = (it.kind === 'aug' ? 2 * P : P), vv = voices.voice;
      var names = { S: 'Entry in ' + key.name, inv: 'Inversion', aug: 'Augmentation', dim: 'Diminution' };
      section('entry', names[it.kind], t, t + len, key);
      W.setKey(t, t + len, key);
      if (it.kind === 'S') {
        placeTheme(W, vv, S, key, t, { kind: 'subject', role: 'subject', label: 'Subject', ref: firstSubjectId });
        placeCS(voices.cs, 'S', key, t);
        if (V === 4 && rng() < 0.4) {                        // thin the texture now and then
          var rest = otherVoice([vv, voices.cs, V - 1], -1);
          if (rest >= 0 && P > U && W.isFree(rest, t, t + P - U)) W.addBusy(rest, t, t + P - U);
        }
      } else if (it.kind === 'inv') {
        placeTheme(W, vv, Sinv, key, t, { kind: 'subject', role: 'subject', variant: 'inversion', label: 'Subject · inverted', ref: firstSubjectId });
        placeCS(voices.cs, 'inv', key, t);
      } else if (it.kind === 'aug') {
        var aid = placeTheme(W, vv, Saug, key, t, { kind: 'subject', role: 'subject', variant: 'augmentation', label: 'Subject · augmented', ref: firstSubjectId });
        var u = voices.cs;
        if (aid >= 0 && u >= 0) {                            // set the subject at normal speed against it, where it fits
          var augNotes = W.voices[vv].notes.filter(function (n) { return n.entry === aid; }).map(function (n) { return { t: n.t, dur: n.dur, m: midiOf(n.p) }; });
          var tsC = fitTonic(W, u, S, key, t, 0, null), bestOff = -1, bestSc = 1.1;
          [0, P].forEach(function (off) {
            var sc = pairScore(augNotes, pitchedAt(S, key, tsC, 0, t + off), meter);
            if (sc < bestSc) { bestSc = sc; bestOff = off; }
          });
          if (bestOff >= 0) placeTheme(W, u, S, key, t + bestOff, { kind: 'subject', role: 'subject', label: 'Subject', ref: firstSubjectId }, { tonicStep: tsC });
        }
      } else if (it.kind === 'dim') {
        placeTheme(W, vv, Sdim, key, t, { kind: 'subject', role: 'subject', variant: 'diminution', label: 'Subject · diminished', ref: firstSubjectId });
        var half = Math.ceil((P / 2) / beat0) * beat0;
        if (voices.cs >= 0) {
          placeTheme(W, voices.cs, Sdim, key, t + half, { kind: 'answer', role: 'answer', variant: 'diminution', label: 'Answer · diminished', ref: firstSubjectId }, { shift: 4 });
        }
      }
      lastUse[vv] = t; prevEntryVoice = vv; curKey = key;
    }

    function doStretto(t, ord) {
      var len = strettoU * U;
      section('stretto', 'Stretto', t, t + len, K0);
      W.setKey(t, t + len, K0);
      for (var j = 0; j < V; j++) {
        var v = ord[j], at = t + j * stretto.d;
        var cut = j < V - 2 ? at + 2 * stretto.d : null;
        if (j > 0) { var ra = Math.max(t, at - U); if (W.isFree(v, ra, at)) W.addBusy(v, ra, at); }
        placeTheme(W, v, S, K0, at, { kind: 'subject', role: 'subject', stretto: true, label: 'Subject · stretto', ref: firstSubjectId },
          { shift: j % 2 ? stretto.level : 0, cut: cut });
        lastUse[v] = at;
      }
      curKey = K0;
    }

    function doTail(t) {
      section('coda', 'Coda', t, total, K0);
      W.setKey(t, total, K0);
      var bass = V - 1, nb = meter.beats.length, cadEnd = t + M, i;
      var s0 = W.slotIdx(t), last = W.slots[s0 + nb - 1];
      last.only = function (ch) { return ch.root === 4 && ch.dom; };
      if (nb >= 3) W.addBias(W.slots[s0 + nb - 2], function (ch) { return (ch.root === 3 || ch.root === 1 || ch.root === 4) ? -0.6 : 0.4; });
      var tonicStep = stepNear(K0.letter, R[bass].lo + 6);
      if (natMidi(tonicStep) < R[bass].lo) tonicStep += 7;
      var domStep = tonicStep + 4;
      if (natMidi(domStep) > R[bass].c + 6) domStep -= 7;
      var dl = mod(domStep, 7);
      var dStart = nb >= 2 ? last.t : t;
      if (W.isFree(bass, dStart, cadEnd)) {
        W.voices[bass].notes.push({ t: dStart, dur: cadEnd - dStart, p: { step: domStep, acc: sigAcc(K0.fifths, dl) }, role: 'cadence', entry: -1, fixed: true });
        W.addBusy(bass, dStart, cadEnd);
      }
      var finalStart = total - M, tonicP = { step: tonicStep, acc: sigAcc(K0.fifths, mod(tonicStep, 7)) };
      var picardy = !major && el.picardy;
      var tonicOnly = function (ch) { return picardy ? ch.picardy : (ch.root === 0 && ch.seventhPc < 0 && !ch.picardy); };
      var plainTonic = function (ch) { return ch.root === 0 && !ch.picardy; };
      if (finalStart > cadEnd) {                             // a tonic pedal under a plagal afterthought
        var pid = W.entries.length;
        W.voices[bass].notes.push({ t: cadEnd, dur: total - cadEnd, p: tonicP, role: 'pedal', entry: pid, fixed: true, pedal: true });
        W.addBusy(bass, cadEnd, total);
        W.entries.push({ id: pid, kind: 'pedal', variant: null, stretto: false, voice: bass, t: cadEnd, end: total, key: K0.name, label: 'Tonic pedal', ref: -1, section: W.curSection });
        var c0 = W.slotIdx(cadEnd);
        W.slots[c0].only = plainTonic;
        for (i = c0 + 1; i < c0 + nb; i++) {
          W.addBias(W.slots[i], i === c0 + nb - 1
            ? function (ch) { return (ch.root === 3 || ch.root === 1) ? -0.6 : ch.dom ? -0.2 : 0.8; }
            : function (ch) { return ch.root === 3 ? -1.2 : ch.root === 1 ? -0.8 : ch.root === 0 ? -0.3 : 0.8; });
        }
      } else {
        W.voices[bass].notes.push({ t: finalStart, dur: M, p: tonicP, role: 'cadence', entry: -1, fixed: true });
        W.addBusy(bass, finalStart, total);
      }
      for (i = W.slotIdx(finalStart); i < W.slots.length; i++) W.slots[i].only = tonicOnly;
      for (var v = 0; v < V - 1; v++) {
        if (!W.isFree(v, finalStart, total)) continue;
        W.voices[v].notes.push({ t: finalStart, dur: M, p: null, role: 'cadence', entry: -1, fixed: true, final: true });
        W.addBusy(v, finalStart, total);
      }
      for (v = 0; v < V; v++) W.sort(v);
    }

    // Middle section
    var ordS = rng() < 0.5 ? [] : null, vi;
    if (ordS) for (vi = 0; vi < V; vi++) ordS.push(vi); else { ordS = []; for (vi = V - 1; vi >= 0; vi--) ordS.push(vi); }
    for (var ci = 0; ci < chosen.length; ci++) {
      var item = chosen[ci], vs = {};
      vs.voice = item.kind === 'aug' ? V - 1 : pickVoice([prevEntryVoice]);
      vs.cs = otherVoice([vs.voice], item.kind === 'aug' ? 0 : prevEntryVoice);
      var nextV = item.kind === 'dim' && vs.cs >= 0 ? [vs.voice] : [vs.voice];
      doEpisode(t, epLens[ci] * U, curKey, KEYMAP[item.key], nextV, null);
      t += epLens[ci] * U;
      doEntry(t, item, vs);
      t += (item.kind === 'aug' ? 2 * P : P);
    }
    if (hasFinal) {
      var le = epLens[chosen.length] * U, finalVoice = V - 1;
      doEpisode(t, le, curKey, K0, stretto ? [ordS[0]] : [finalVoice], { pedal: pedalOK });
      t += le;
      if (stretto) { doStretto(t, ordS); t += strettoU * U; }
      else {
        section('entry', 'Final entry', t, t + P, K0);
        W.setKey(t, t + P, K0);
        placeTheme(W, finalVoice, S, K0, t, { kind: 'subject', role: 'subject', label: 'Subject', ref: firstSubjectId });
        placeCS(otherVoice([finalVoice], 0), 'S', K0, t);
        t += P;
      }
    } else if (epLens.length) {
      doEpisode(t, epLens[0] * U, curKey, K0, [], { pedal: pedalOK });
      t += epLens[0] * U;
    }
    doTail(t);

    // ── harmony, rhythm, counterpoint ──────────────────────────────────
    fillRhythm(W);
    inferHarmony(W);
    var solveOrder = [V - 1, 0];
    for (vi = 1; vi < V - 1; vi++) solveOrder.push(vi);
    solveOrder.forEach(function (v) { solveVoice(W, v); });

    // ── assemble the score ─────────────────────────────────────────────
    var nid = 0;
    var voices = W.voices.map(function (vc, i) {
      var notes = [];
      vc.notes.forEach(function (n) {
        if (!n.p) n.p = { step: stepNear(K0.letter, R[i].c), acc: K0.acc };
        // Remote keys can ask for a triple accidental; respell it on the neighbouring letter.
        while (n.p.acc > 2) n.p = { step: n.p.step + 1, acc: midiOf(n.p) - natMidi(n.p.step + 1) };
        while (n.p.acc < -2) n.p = { step: n.p.step - 1, acc: midiOf(n.p) - natMidi(n.p.step - 1) };
        notes.push({ id: nid++, t: n.t, dur: n.dur, step: n.p.step, acc: n.p.acc, midi: midiOf(n.p), voice: i, role: n.role || 'free', entry: n.entry == null ? -1 : n.entry });
      });
      return { index: i, name: NAMES[V][i], short: NAMES[V][i][0], clef: R[i].c >= 60 ? 'treble' : 'bass', colorIndex: COLORS[V][i], notes: notes };
    });
    var harmony = W.slots.map(function (s) { return { t: s.t, len: s.len, key: s.key.name, roman: s.chord ? s.chord.name : '' }; });
    return { meter: meter, key: K0, totalTicks: total, measures: N, voices: voices, entries: W.entries, sections: sections,
      harmony: harmony, warnings: warnings, seed: seed };
  }

  /** Smallest length, in measures, that generate() can honour for these settings. */
  function minMeasures(opts) {
    try {
      var meter = C.makeMeter(opts.meter.num, opts.meter.den), U = meter.unit;
      var notes = (opts.subject || []).filter(function (n) { return n.dur > 0; });
      if (!notes.length) return 4;
      var first = Math.min.apply(null, notes.map(function (n) { return n.t; }));
      var lead = Math.floor(first / U) * U;
      var end = Math.max.apply(null, notes.map(function (n) { return n.t + n.dur; })) - lead;
      var pU = Math.ceil(end / U);
      return Math.ceil(opts.voices * pU / (meter.measure / U)) + 2;
    } catch (e) { return 4; }
  }

  /** Smallest length, in measures, at which every ticked element finds room
   *  (a stretto, a final entry, inversion, augmentation, diminution); null if
   *  none up to 200.  Plans the form without writing a note, so it is cheap. */
  function roomyMeasures(opts) {
    try {
      var o = {}, k;
      for (k in opts) o[k] = opts[k];
      o.planOnly = true; o.seed = 1;
      for (var n = minMeasures(opts); n <= 200; n++) {
        o.measures = n;
        if (!generate(o).warnings.some(function (w) { return /^No room/.test(w); })) return n;
      }
    } catch (e) { /* an empty subject, say */ }
    return null;
  }

  // ════════════════════════════════════════════════════════════════════════
  // audit — voice-leading statistics, for tests
  // ════════════════════════════════════════════════════════════════════════
  function audit(score) {
    var V = score.voices.length, res = { notes: 0, parallels: 0, strongDissonance: 0, crossings: 0, overlaps: 0, bigLeaps: 0, outOfBounds: 0 };
    function at(v, t) { var ns = score.voices[v].notes; for (var i = 0; i < ns.length; i++) if (t >= ns[i].t && t < ns[i].t + ns[i].dur) return ns[i]; return null; }
    score.voices.forEach(function (vc) {
      vc.notes.forEach(function (n, i) {
        res.notes++;
        if (n.t < 0 || n.t + n.dur > score.totalTicks) res.outOfBounds++;
        if (i) {
          var p = vc.notes[i - 1];
          if (p.t + p.dur > n.t) res.overlaps++;
          if (p.t + p.dur === n.t && Math.abs(n.midi - p.midi) > 12) res.bigLeaps++;
        }
      });
    });
    for (var a = 0; a < V; a++) for (var b = a + 1; b < V; b++) {
      score.voices[a].notes.forEach(function (n) {
        var o = at(b, n.t);
        if (!o) return;
        if (o.role === 'pedal' || n.role === 'pedal') return;
        if (n.midi < o.midi) res.crossings++;
        var ic = Math.abs(n.midi - o.midi) % 12, w = score.meter.weight(n.t);
        if (o.t === n.t && w >= 2 && (ic === 1 || ic === 2 || ic === 10 || ic === 11)) res.strongDissonance++;
        if (o.t === n.t && (ic === 0 || ic === 7)) {
          var pn = at(a, n.t - 1), po = at(b, n.t - 1);
          if (pn && po && pn !== n && po !== o && pn.midi !== n.midi && Math.abs(pn.midi - po.midi) % 12 === ic &&
            (n.midi - pn.midi) * (o.midi - po.midi) > 0) res.parallels++;
        }
      });
    }
    return res;
  }

  F.Engine = { generate: generate, minMeasures: minMeasures, roomyMeasures: roomyMeasures, audit: audit, DEFAULT_ELEMENTS: DEFAULT_ELEMENTS,
    _internals: { realize: realize, themeFrom: themeFrom, invertTheme: invertTheme, chordsOf: chordsOf } };

  if (typeof module !== 'undefined' && module.exports) module.exports = F;
})(typeof window !== 'undefined' ? window : globalThis);
