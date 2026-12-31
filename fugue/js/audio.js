/*
 * audio.js — Fugue.Audio: synthesised period instruments, an expressive
 * performance layer, and the playback transport. Web Audio only, no samples.
 *
 *   PERFORMANCE  score -> events (velocity, gate, timing drift) + a tempo warp
 *   VOICES       one note = a few partial bands / organ ranks, each with its own envelope
 *   ENGINE       panning, headroom, reverb, limiter, soft clip
 *   TRANSPORT    look-ahead scheduler; the same code drives live playback and offline tests
 *
 * Several ideas come from the user's singing-bowl synth: higher partials speak
 * sooner and die faster, low notes ring longer, every note varies a little,
 * and headroom follows the number of sounding notes.
 */
(function (root) {
  'use strict';
  var F = root.Fugue = root.Fugue || {};

  var INSTRUMENTS = [
    { id: 'piano', name: 'Piano', family: 'piano' },
    { id: 'harpsichord', name: 'Harpsichord (8′ + 4′)', family: 'harpsichord' },
    { id: 'organ-gedackt', name: 'Chamber organ — Gedackt 8′', family: 'organ' },
    { id: 'organ-principal', name: 'Organ — Principal 8′ + Octave 4′', family: 'organ' },
    { id: 'organ-plenum', name: 'Organ — Organo pleno', family: 'organ' },
    { id: 'organ-reed', name: 'Organ — Trompete 8′', family: 'organ' }
  ];
  var FAMILY = {};
  INSTRUMENTS.forEach(function (i) { FAMILY[i.id] = i.family; });

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function lerp(a, b, x) { return a + (b - a) * x; }
  function hz(midi) { return 440 * Math.pow(2, (midi - 69) / 12); }
  function rng(seed) {
    return function () {
      seed = seed + 0x6D2B79F5 | 0;
      var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // PERFORMANCE
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Monotonic map tick -> "performance beats" (beats at the nominal tempo),
   * sampled once per tick. A slower local tempo makes a tick last longer.
   */
  function makeWarp(perf, x) {
    var n = Math.max(1, Math.ceil(perf.totalTicks)), cum = new Float64Array(n + 1), i, k;
    var len = new Float64Array(n).fill(1 / perf.tempoBeat);
    // An agogic breath: the last half-beat before a new section broadens a little.
    var half = Math.max(2, Math.round(perf.tempoBeat / 2));
    perf.breaths.forEach(function (t) {
      for (k = 0; k < half; k++) {
        i = t - half + k;
        if (i >= 0 && i < n) len[i] *= 1 + 0.32 * x * (k + 1) / half;
      }
    });
    if (perf.rit) {
      for (i = Math.max(0, perf.rit.from); i < n; i++) {
        var p = clamp((i + 0.5 - perf.rit.from) / Math.max(1, perf.rit.to - perf.rit.from), 0, 1);
        len[i] = 1 / perf.tempoBeat / (1 - 0.3 * x * p * p * (3 - 2 * p));
      }
    }
    for (i = 0; i < n; i++) cum[i + 1] = cum[i] + len[i];
    return {
      at: function (tick) {
        if (tick <= 0) return tick * len[0];
        if (tick >= n) return cum[n] + (tick - n) * len[n - 1];
        var j = Math.floor(tick);
        return cum[j] + (tick - j) * len[j];
      },
      tick: function (beats) {
        if (beats <= 0) return beats / len[0];
        if (beats >= cum[n]) return n + (beats - cum[n]) / len[n - 1];
        var lo = 0, hi = n;
        while (hi - lo > 1) { var m = (lo + hi) >> 1; if (cum[m] <= beats) lo = m; else hi = m; }
        return lo + (beats - cum[lo]) / len[lo];
      }
    };
  }

  var ROLE_LEVEL = { subject: 0.80, answer: 0.80, countersubject: 0.61, motif: 0.60, pedal: 0.48, cadence: 0.72, free: 0.43 };

  /**
   * Score -> { events, breaths, rit, totalTicks, tempoBeat }. Every event holds
   * the fully expressive reading; the transport blends it with a dead-pan one.
   * opts.plain: a single line on its own (editor preview), with no ritardando.
   */
  function buildPerformance(score, opts) {
    opts = opts || {};
    var meter = score.meter, V = score.voices.length, rand = rng((score.seed || 1) * 7919 | 0);
    var entries = {}, sections = score.sections || [], events = [];
    (score.entries || []).forEach(function (e) { entries[e.id] = e; });

    // The final chord: the last note of each voice, where they strike together.
    var end = 0, finalOnset = -1;
    score.voices.forEach(function (v) {
      var n = v.notes[v.notes.length - 1];
      if (n) end = Math.max(end, n.t + n.dur);
    });
    score.voices.forEach(function (v) {
      var n = v.notes[v.notes.length - 1];
      if (n && n.t + n.dur >= end) finalOnset = Math.max(finalOnset, n.t);
    });

    function sectionAt(t) {
      for (var i = sections.length - 1; i >= 0; i--) if (t >= sections[i].t) return sections[i];
      return null;
    }
    function terrace(sec, t) {
      if (!sec) return 0;
      if (sec.type === 'exposition') {
        var seen = {}, c = 0;
        (score.entries || []).forEach(function (e) {
          if ((e.kind === 'subject' || e.kind === 'answer') && e.t <= t && !seen[e.voice]) { seen[e.voice] = 1; c++; }
        });
        return lerp(-0.08, 0.03, V > 1 ? clamp((c - 1) / (V - 1), 0, 1) : 1);
      }
      if (sec.type === 'episode') return -0.08;
      if (sec.type === 'stretto') return lerp(-0.04, 0.11, clamp((t - sec.t) / Math.max(1, sec.end - sec.t), 0, 1));
      if (sec.type === 'coda') return 0.08;
      return 0;
    }

    score.voices.forEach(function (v, vi) {
      var notes = v.notes, drift = 0, mean = 0, prev = null;
      notes.forEach(function (n, i) {
        var next = notes[i + 1], e = entries[n.entry], role = n.role || 'free';
        var theme = role === 'subject' || role === 'answer';
        var last = !next && n.t === finalOnset && !opts.plain;

        // ── Dynamics
        var vel = ROLE_LEVEL[role] === undefined ? 0.43 : ROLE_LEVEL[role];
        if (e && e.variant) vel += 0.03;
        if (role !== 'pedal') {
          if (e) {
            var p = clamp((n.t - e.t) / Math.max(1, e.end - e.t), 0, 1);
            var arch = p < 0.6 ? Math.sin(Math.PI / 2 * p / 0.6) : Math.cos(Math.PI / 2 * (p - 0.6) / 0.4);
            vel += (theme ? 0.13 : 0.08) * (arch - 0.5);
            if (n.t === e.t) vel += 0.07;
          } else {
            // Free lines swell gently towards their own high points.
            mean = i ? mean + (n.midi - mean) * 0.15 : n.midi;
            vel += clamp((n.midi - mean) * 0.012, -0.06, 0.06);
          }
          var w = meter.weight(n.t);
          vel += w >= 4 ? 0.05 : w >= 3 ? 0.03 : w >= 2 ? 0.01 : w >= 1 ? -0.012 : -0.028;
          vel += (rand() - 0.5) * 0.03;
        }
        vel += terrace(sectionAt(n.t), n.t);

        // ── Articulation: the "ordinary touch"
        var d = n.dur;
        var gate = d <= 4 ? 0.93 : d <= 8 ? 0.78 : d < 16 ? 0.85 : d === 16 ? 0.88 : d <= 32 ? 0.94 : 0.975;
        var gap = next ? next.t - (n.t + n.dur) : 1;
        var leap = next && gap <= 0 ? Math.abs(next.midi - n.midi) : 0;
        var organ = theme ? gate * 0.95 : leap <= 2 && gap <= 0 ? lerp(gate, 1, 0.5) : gate;
        var trim = (leap > 2 ? (leap > 7 ? 0.88 : 0.93) : 1) * (gap > 0 ? 0.93 : 1);
        gate *= trim; organ *= trim;
        // Where level can't speak, importance is said with length.
        organ *= 1 + 0.10 * (vel - 0.6);
        if (last) gate = organ = 1;

        // ── Timing: slow wander, a few milliseconds wide, so it never sounds random
        drift = clamp(drift * 0.82 + (rand() - 0.5) * 0.009, -0.009, 0.009);

        var ev = {
          t: n.t, dur: n.dur, midi: n.midi, voice: vi, id: n.id,
          vel: clamp(vel, 0.12, 1), gate: clamp(gate, 0.3, 1), gateOrgan: clamp(organ, 0.3, 1),
          drift: last || opts.plain ? 0 : drift,
          pan: V > 1 ? lerp(-0.42, 0.42, vi / (V - 1)) : 0,
          lowest: V > 1 && vi === V - 1,
          last: last, roll: 0, next: null, same: false
        };
        if (prev && prev.t + prev.dur >= n.t) { prev.next = ev; prev.same = prev.midi === n.midi; }
        prev = ev;
        events.push(ev);
      });
    });

    var chord = events.filter(function (e) { return e.last; }).sort(function (a, b) { return a.midi - b.midi; });
    chord.forEach(function (e, i) { e.roll = chord.length > 1 ? 0.13 * i / (chord.length - 1) : 0; });
    events.sort(function (a, b) { return a.t - b.t || b.voice - a.voice; });

    var total = Math.max(score.totalTicks || 0, end), rit = null, breaths = [];
    if (!opts.plain && finalOnset > 0) {
      var span = clamp(meter.measure, 32, 96);
      rit = { from: Math.round(Math.max(0, finalOnset - span)), to: finalOnset };
    }
    sections.forEach(function (s, i) { if (i && (!rit || s.t <= rit.from)) breaths.push(s.t); });
    return { events: events, breaths: breaths, rit: rit, totalTicks: total, tempoBeat: meter.tempoBeat, finalOnset: finalOnset };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // VOICES
  // ═══════════════════════════════════════════════════════════════════════

  // Spectra: amplitude of harmonic h for a string or pipe with fundamental f.
  var PRINCIPAL = [0, 1, 0.72, 0.55, 0.38, 0.2, 0.14, 0.09, 0.07, 0.045, 0.03, 0.02, 0.014];
  var GEDACKT = [0, 1, 0.05, 0.3, 0.025, 0.085, 0.012, 0.03, 0.006, 0.01];
  var SPECTRA = {
    piano: { n: 32, amp: function (h, f) {
      return Math.pow(h, -1.05) * (0.35 + 0.65 * Math.abs(Math.sin(Math.PI * h * 0.12))) /
        (1 + Math.pow(h * f / 2000, 1.7)) * (h * f) * (h * f) / (h * f * h * f + 6400);
    } },
    pluck8: { n: 48, amp: function (h, f) {
      return (0.08 + Math.abs(Math.sin(Math.PI * h * 0.137))) * Math.pow(h, -0.75) / (1 + Math.pow(h * f / 4500, 2));
    } },
    pluck4: { n: 32, amp: function (h, f) {
      return (0.08 + Math.abs(Math.sin(Math.PI * h * 0.18))) * Math.pow(h, -0.8) / (1 + Math.pow(h * f / 5500, 2));
    } },
    principal: { n: 12, amp: function (h, f) { return PRINCIPAL[h] / (1 + Math.pow(h * f / 6000, 2)); } },
    gedackt: { n: 9, amp: function (h, f) { return GEDACKT[h] / (1 + Math.pow(h * f / 3500, 2)); } },
    reed: { n: 40, amp: function (h, f) {
      var x = (h * f - 1250) / 750;
      return Math.pow(h, -0.65) * (1 + 1.8 * Math.exp(-x * x)) / (1 + Math.pow(h * f / 3800, 2.4));
    } }
  };

  /**
   * PeriodicWave holding harmonics h0..h1 of a spectrum. The whole spectrum is
   * normalised to unit power, so bands of one note keep their proportions.
   * Phases are scattered: aligned partials would add up to a spike at the attack.
   */
  function wave(E, name, f, h0, h1) {
    var bucket = Math.round(Math.log2(f / 440) * 2), key = name + '|' + bucket + '|' + h0;
    if (E.waves[key]) return E.waves[key];
    var s = SPECTRA[name], fc = 440 * Math.pow(2, bucket / 2), n = Math.min(h1, s.n), sum = 0, h;
    for (h = 1; h <= s.n; h++) sum += Math.pow(s.amp(h, fc), 2);
    var re = new Float32Array(n + 1), im = new Float32Array(n + 1), r = rng(name.length * 131 + 17);
    for (h = 1; h <= n; h++) {
      var ph = r() * 2 * Math.PI;
      if (h < h0) continue;
      var a = s.amp(h, fc) / Math.sqrt(sum);
      re[h] = a * Math.cos(ph); im[h] = a * Math.sin(ph);
    }
    return (E.waves[key] = E.ctx.createPeriodicWave(re, im, { disableNormalization: true }));
  }

  // Organ stops. r: multiple of the 8' pitch; g: level; b: harmonics [from, to].
  // `fold`: mixture ranks break back an octave when they climb too high.
  var STOPS = {
    'organ-gedackt': { level: 0.30, atk: 0.050, chiff: 0.13, ranks: [
      { r: 1, w: 'gedackt', g: 1, b: [1, 2] }, { r: 1, w: 'gedackt', g: 1, b: [3, 9] }] },
    'organ-principal': { level: 0.25, atk: 0.045, chiff: 0.05, ranks: [
      { r: 1, w: 'principal', g: 1, b: [1, 2] }, { r: 1, w: 'principal', g: 1, b: [3, 12] },
      { r: 2, w: 'principal', g: 0.5, b: [1, 12] }] },
    'organ-plenum': { level: 0.21, atk: 0.040, chiff: 0.035, ranks: [
      { r: 0.5, w: 'principal', g: 0.75, b: [1, 12], pedal: true },
      { r: 1, w: 'principal', g: 1, b: [1, 12] }, { r: 2, w: 'principal', g: 0.68, b: [1, 12] },
      { r: 3, w: 'principal', g: 0.38, b: [1, 8] }, { r: 4, w: 'principal', g: 0.40, b: [1, 8] },
      { r: 6, w: 'principal', g: 0.24, b: [1, 6], fold: true }, { r: 8, w: 'principal', g: 0.20, b: [1, 6], fold: true }] },
    'organ-reed': { level: 0.22, atk: 0.034, chiff: 0.02, ranks: [
      { r: 1, w: 'reed', g: 1, b: [1, 5] }, { r: 1, w: 'reed', g: 1, b: [6, 40] },
      { r: 2, w: 'principal', g: 0.22, b: [1, 12] }] }
  };

  /**
   * Start one note at time t. Returns { release(t), stop(t) }. The envelope
   * nodes shape attack and decay; a separate gate node does the release, so a
   * key can lift at any moment without disturbing the other automation.
   *   n: { midi, vel, dur (expected seconds), lowest }
   */
  function startVoice(E, dest, inst, n, t) {
    var ctx = E.ctx, R = E.rand, sources = [], done = false;
    var gate = ctx.createGain();
    gate.connect(dest);
    var f0 = hz(n.midi), vel = n.vel, detune = (R() * 2 - 1) * 2.5;
    var atkVar = 0.75 + R() * 0.5, tauVar = 0.8 + R() * 0.4;
    var ring = Math.pow(2, (60 - n.midi) / 24);            // low notes ring longer
    var key = Math.pow(2, (60 - n.midi) / 60);             // and may be a little stronger
    var nyq = ctx.sampleRate / 2, releaseTau;

    /** One oscillator with its own envelope. tau 0 = sustained. */
    function osc(out, w, f, h0, h1, level, atk, tau, cents) {
      if (f * h0 > nyq * 0.9) return;
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.setPeriodicWave(wave(E, w, f, h0, h1));
      o.frequency.value = f;
      o.detune.value = detune + (cents || 0);
      level *= 0.9 + R() * 0.2;
      atk = Math.max(0.0015, Math.min(atk, n.dur * 0.6));
      g.gain.value = 0;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + atk);
      if (tau) g.gain.setTargetAtTime(0, t + atk, tau);
      o.connect(g); g.connect(out);
      o.start(t);
      sources.push(o);
    }
    /** A short filtered puff of noise: hammer, plectrum or pipe chiff. */
    function puff(freq, q, level, atk, tau) {
      var s = ctx.createBufferSource(), b = ctx.createBiquadFilter(), g = ctx.createGain();
      s.buffer = E.noise;
      b.type = 'bandpass'; b.frequency.value = Math.min(freq, nyq * 0.8); b.Q.value = q;
      g.gain.value = 0;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + atk);
      g.gain.setTargetAtTime(0, t + atk, tau);
      s.connect(b); b.connect(g); g.connect(gate);
      s.start(t, R() * 0.5); s.stop(t + atk + tau * 9);
      sources.push(s);
    }

    if (inst === 'piano') {
      var lvl = 0.62 * key * (0.12 + 0.88 * Math.pow(vel, 1.5));
      var bright = 0.3 + 1.0 * Math.pow(vel, 1.4);         // a harder hammer excites more upper partials
      var lp = ctx.createBiquadFilter();
      lp.type = 'lowpass'; lp.Q.value = 0.3;
      var open = Math.min(nyq * 0.9, 700 + f0 * (3 + 11 * vel));
      lp.frequency.value = open;
      lp.frequency.setValueAtTime(open, t);
      lp.frequency.setTargetAtTime(Math.max(f0 * 2.2, open * 0.35), t + 0.02, 0.7 * ring * tauVar);
      lp.connect(gate);
      var tau = 1.5 * ring * tauVar, atk = 0.007 * atkVar * (1.3 - 0.5 * vel);
      // Two strings a hair apart, one fading faster: the piano's two-stage decay.
      [[-0.55, 0.62, 0.5], [0.55, 0.5, 1.6]].forEach(function (s) {
        osc(lp, 'piano', f0, 1, 2, lvl * s[1], atk, tau * s[2], s[0]);
        osc(lp, 'piano', f0, 3, 7, lvl * s[1] * (0.55 + 0.6 * bright), atk * 0.7, tau * s[2] * 0.5, s[0] + 1.5);
        osc(lp, 'piano', f0, 8, 32, lvl * s[1] * bright, atk * 0.45, tau * s[2] * 0.22, s[0] + 5);
      });
      puff(clamp(f0 * 3, 300, 2400), 0.8, lvl * 0.16 * vel, 0.002, 0.012);
      releaseTau = 0.036;
    } else if (inst === 'harpsichord') {
      // The plectrum hardly knows how fast it was pushed: level nearly fixed.
      var hl = 0.34 * key * (0.93 + 0.1 * vel), hb = 0.8 + 0.4 * vel;
      var ht = 1.15 * ring * tauVar, ha = 0.003 * atkVar;
      osc(gate, 'pluck8', f0, 1, 3, hl, ha, ht);
      osc(gate, 'pluck8', f0, 4, 12, hl * hb, ha * 0.75, ht * 0.55, 0.6);
      osc(gate, 'pluck8', f0, 13, 48, hl * hb * 1.1, ha * 0.5, ht * 0.24, 1.2);
      osc(gate, 'pluck4', f0 * 2, 1, 4, hl * 0.42, ha, ht * 0.62, -1.2);
      osc(gate, 'pluck4', f0 * 2, 5, 32, hl * 0.42 * hb, ha * 0.6, ht * 0.28, -0.7);
      puff(3800, 0.7, hl * 0.13 * hb, 0.0015, 0.006);
      releaseTau = 0.017;
    } else {
      var S = STOPS[inst] || STOPS['organ-principal'], N = S.ranks.length;
      var speech = S.atk * atkVar * clamp(1.24 - 0.4 * vel, 0.8, 1.2) * Math.pow(ring, 0.35);
      S.ranks.forEach(function (k, i) {
        if (k.pedal && !n.lowest) return;
        var r = k.r;
        if (k.fold) while (f0 * r > 4200) r /= 2;
        var up = i / Math.max(1, N - 1);                   // 0 = foundation, 1 = top
        osc(gate, k.w, f0 * r, k.b[0], k.b[1], S.level * key * k.g * (1 + 0.35 * up * (vel - 0.6)),
          speech * (0.4 + 0.6 * (1 - up)), 0, (R() * 2 - 1) * 1.2);
      });
      puff(clamp(f0 * 4, 700, 5500), 1.4, S.level * S.chiff * (0.7 + 0.5 * vel), 0.008, 0.022 * atkVar);
      releaseTau = 0.027;
    }

    var left = sources.length;
    sources.forEach(function (s) {
      s.onended = function () { s.disconnect(); if (--left === 0) { done = true; gate.disconnect(); } };
    });
    return {
      release: function (at) {
        if (done) return;
        gate.gain.setTargetAtTime(0, at, releaseTau);
        this.stop(at + releaseTau * 10);
      },
      stop: function (at) {
        if (!done) sources.forEach(function (s) { try { s.stop(at); } catch (e) { /* already ended */ } });
      }
    };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ENGINE — the room and the mix stage
  // ═══════════════════════════════════════════════════════════════════════

  var SPACES = {
    room: { t60: 0.75, pre: 0.006, bright: 0.55, dark: 0.14, wet: 0.20 },
    church: { t60: 3.0, pre: 0.022, bright: 0.42, dark: 0.07, wet: 0.40 }
  };

  /** Decaying noise that darkens as it fades; channels are independent. */
  function impulse(ctx, S, rand) {
    var sr = ctx.sampleRate, n = Math.ceil(sr * (S.pre + S.t60 * 1.05));
    var buf = ctx.createBuffer(2, n, sr), pre = Math.round(S.pre * sr);
    for (var c = 0; c < 2; c++) {
      var d = buf.getChannelData(c), lp = 0, low = 0, e = 0, i;
      for (i = pre; i < n; i++) {
        var t = (i - pre) / sr, k = S.dark + (S.bright - S.dark) * Math.exp(-3 * t / S.t60);
        lp += (rand() * 2 - 1 - lp) * k;
        low += (lp - low) * 0.012;                          // keep the bass out of the tail
        var fadeIn = 1 - Math.exp(-t / 0.004), fadeOut = Math.min(1, (n - i) / (0.05 * sr));
        // Dividing by sqrt(k) keeps the darkening from also being an extra decay.
        d[i] = (lp - low) / Math.sqrt(k) * Math.exp(-6.91 * t / S.t60) * fadeIn * fadeOut;
      }
      for (i = 0; i < n; i++) e += d[i] * d[i];
      for (i = 0, e = 1 / Math.sqrt(e); i < n; i++) d[i] *= e;
    }
    return buf;
  }

  function createEngine(ctx) {
    var E = { ctx: ctx, waves: {}, rand: rng(20250321), epoch: 0 };
    var irs = {}, spaces = {};

    var nb = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), nd = nb.getChannelData(0);
    for (var i = 0; i < nd.length; i++) nd[i] = E.rand() * 2 - 1;
    E.noise = nb;

    var mix = ctx.createGain(), comp = ctx.createDynamicsCompressor(), trim = ctx.createGain();
    var shaper = ctx.createWaveShaper(), volume = ctx.createGain();
    comp.threshold.value = -9; comp.knee.value = 8; comp.ratio.value = 4;
    comp.attack.value = 0.004; comp.release.value = 0.22;
    // The node adds its own make-up gain; take most of it back, and halve the
    // signal so the curve below can span -2…+2.
    trim.gain.value = 0.5 * 0.66;
    var N = 4097, curve = new Float32Array(N);
    for (i = 0; i < N; i++) {
      var x = (i / (N - 1) * 2 - 1) * 2, a = Math.abs(x);
      curve[i] = a <= 0.6 ? x : (x < 0 ? -1 : 1) * (0.6 + 0.4 * Math.tanh((a - 0.6) * 2.5));
    }
    shaper.curve = curve;
    volume.gain.value = 1;
    mix.connect(comp); comp.connect(trim); trim.connect(shaper); shaper.connect(volume); volume.connect(ctx.destination);

    function space(name) {
      if (spaces[name]) return spaces[name];
      var conv = ctx.createConvolver(), out = ctx.createGain();
      conv.normalize = false;
      conv.buffer = irs[name] || (irs[name] = impulse(ctx, SPACES[name], rng(99)));
      out.gain.value = SPACES[name].wet;
      conv.connect(out); out.connect(mix);
      return (spaces[name] = { input: conv, out: out });
    }

    /** Fade the reverb tail out and start with a clean room next time. */
    E.flushReverb = function (t) {
      Object.keys(spaces).forEach(function (k) {
        var s = spaces[k];
        s.out.gain.setValueAtTime(SPACES[k].wet, t);
        s.out.gain.linearRampToValueAtTime(0, t + 0.025);
        if (!ctx.startRendering) setTimeout(function () { s.input.disconnect(); s.out.disconnect(); }, 250);
      });
      spaces = {};
      E.epoch++;
    };
    E.setVolume = function (v) { volume.gain.setTargetAtTime(Math.pow(v, 1.5), ctx.currentTime, 0.015); };

    /**
     * A session is everything that sounds between a play and the next pause:
     * killing it silences sounding and scheduled notes with one short fade.
     */
    E.session = function () {
      var strips = {}, voices = [], count = 0, epoch = E.epoch, level = 1;
      function strip(name) {
        if (strips[name]) return strips[name];
        var head = ctx.createGain(), kill = ctx.createGain();
        head.gain.value = level;
        head.connect(kill); kill.connect(mix); kill.connect(space(name).input);
        return (strips[name] = { head: head, kill: kill, pans: {} });
      }
      function sounding(d, t) {
        count = Math.max(0, count + d);
        // Headroom: incoherent sources sum as the root of their number. The
        // 0.8 leaves a full texture slightly grander than a lone voice.
        level = 1 / Math.sqrt(1 + 0.8 * Math.max(0, count - 1));
        for (var k in strips) strips[k].head.gain.setTargetAtTime(level, t, 0.25);
      }
      return {
        epoch: epoch,
        start: function (inst, n, t) {
          var s = strip(FAMILY[inst] === 'organ' ? 'church' : 'room'), pan = n.pan || 0, p = s.pans[pan];
          if (!p) { p = s.pans[pan] = ctx.createStereoPanner(); p.pan.value = pan; p.connect(s.head); }
          sounding(1, t);
          var v = startVoice(E, p, inst, n, t);
          v.until = Infinity;
          if (voices.length > 64) voices = voices.filter(function (o) { return o.until > ctx.currentTime; });
          voices.push(v);
          return {
            release: function (at) { v.release(at); v.until = at + 0.5; sounding(-1, at); }
          };
        },
        kill: function (t) {
          for (var k in strips) {
            strips[k].kill.gain.setValueAtTime(1, t);
            strips[k].kill.gain.linearRampToValueAtTime(0, t + 0.02);
          }
          voices.forEach(function (v) { v.stop(t + 0.03); });
          this.dispose(200);
        },
        dispose: function (ms) {
          if (!ctx.startRendering) setTimeout(function () { for (var k in strips) strips[k].kill.disconnect(); }, ms);
        }
      };
    };
    return E;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // TRANSPORT
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Schedules a performance on an engine. Knows nothing about timers: call
   * pump(until) with an absolute context time and everything due before it is
   * scheduled in order. Position is a list of segments, so a tempo change takes
   * effect at the edge of what is already scheduled and nothing jumps.
   */
  function createRun(E, perf, o, tick, time) {
    var session = E.session(), warp = makeWarp(perf, o.expression);
    var segs = [{ time: time, beats: warp.at(tick), bpm: o.bpm, warp: warp, expression: o.expression }];
    var edge = time, idx = 0, held = [], endTime = time, evs = perf.events;

    function seg() { return segs[segs.length - 1]; }
    function timeOfBeats(b) { var s = seg(); return s.time + (b - s.beats) * 60 / s.bpm; }
    function timeOf(tk) { return timeOfBeats(warp.at(tk)); }
    function onsetOf(ev) {
      return timeOf(ev.t) + (ev.drift + (FAMILY[o.instrument] === 'organ' ? 0 : ev.roll)) * o.expression;
    }

    function noteOn(ev, at) {
      var x = o.expression, organ = FAMILY[o.instrument] === 'organ';
      var g = lerp(0.985, organ ? ev.gateOrgan : ev.gate, x);
      var off = timeOf(ev.t + ev.dur * g) + ev.drift * x;
      if (ev.next) off = Math.min(off, onsetOf(ev.next) - (ev.same ? 0.045 : 0));
      if (ev.last) off += 0.4 * x;                          // the final chord lingers
      var now = E.ctx.currentTime;
      at = Math.max(at, now, segs[0].time);
      off = Math.max(off, at + Math.min(0.035, (timeOf(ev.t + ev.dur) - onsetOf(ev)) * 0.5));
      if (off < now + 0.02) return;                         // hopelessly late (tab was asleep)
      var s = seg();
      held.push({
        voice: session.start(o.instrument, { midi: ev.midi, vel: lerp(0.66, ev.vel, x), dur: off - at, lowest: ev.lowest, pan: ev.pan }, at),
        off: s.beats + (off - s.time) * s.bpm / 60
      });
    }

    while (idx < evs.length && evs[idx].t < tick - 1e-6) {
      // Joining mid-note: sound whatever should still be ringing here.
      var ev = evs[idx++];
      if (timeOf(ev.t + ev.dur * 0.9) > time + 0.09) noteOn(ev, time);
    }

    return {
      pump: function (until) {
        for (;;) {
          var h = -1, tOff = Infinity, tOn = idx < evs.length ? timeOf(evs[idx].t) : Infinity;
          held.forEach(function (v, i) { var b = timeOfBeats(v.off); if (b < tOff) { tOff = b; h = i; } });
          if (Math.min(tOn, tOff) > until) break;
          if (tOff <= tOn) {
            if (h < 0) break;
            var at = Math.max(tOff, E.ctx.currentTime);
            held.splice(h, 1)[0].voice.release(at);
            endTime = Math.max(endTime, at);
          } else { noteOn(evs[idx], onsetOf(evs[idx])); idx++; }
        }
        edge = Math.max(edge, until);
      },
      /** Tempo or expression changed: continue from the edge of the scheduled music. */
      retime: function () {
        var s = seg(), t = Math.max(edge, s.time), b = s.beats + (t - s.time) * s.bpm / 60;
        if (s.expression !== o.expression) {
          var w = makeWarp(perf, o.expression), old = warp;
          b = w.at(old.tick(b));
          held.forEach(function (v) { v.off = w.at(old.tick(v.off)); });
          warp = w;
        }
        var ns = { time: t, beats: b, bpm: o.bpm, warp: warp, expression: o.expression };
        if (t === s.time) segs[segs.length - 1] = ns; else segs.push(ns);
      },
      tickAt: function (t) {
        while (segs.length > 1 && segs[1].time <= t) segs.shift();
        var s = segs[0];
        return clamp(s.warp.tick(s.beats + (Math.max(t, s.time) - s.time) * s.bpm / 60), 0, perf.totalTicks);
      },
      finishedAt: function () {
        return idx >= evs.length && !held.length ? Math.max(endTime + 0.15, timeOf(perf.totalTicks)) : Infinity;
      },
      kill: function (t) { session.kill(t); },
      dispose: function () { session.dispose(1500); }
    };
  }

  // One context for the page, made on the first call that needs sound.
  var shared = null;
  function context() {
    if (!shared) {
      var AC = root.AudioContext || root.webkitAudioContext;
      if (!AC) throw new Error('This browser has no Web Audio support.');
      shared = new AC({ latencyHint: 'interactive' });
    }
    if (shared.state !== 'running' && shared.state !== 'closed') shared.resume().catch(function () {});
    return shared;
  }

  /** Context time of the sample leaving the speakers right now. */
  function heardTime(ctx) {
    var now = ctx.currentTime;
    if (ctx.getOutputTimestamp && ctx.state === 'running') {
      var s = ctx.getOutputTimestamp();
      if (s && s.contextTime > 0 && s.performanceTime > 0) {
        var h = s.contextTime + (performance.now() - s.performanceTime) / 1000;
        if (h <= now + 0.03 && h > now - 0.6) return h - 0.006;   // 6 ms: limiter look-ahead
      }
    }
    return now - (ctx.outputLatency || ctx.baseLatency || 0) - 0.006;
  }

  /** Play / pause / stop / seek for one performance. `o` = live { bpm, instrument, expression }. */
  function createDeck(getEngine, o) {
    var perf = null, run = null, state = 'stopped', pos = 0, last = 0, timer = 0;
    var handlers = { state: [], end: [] };

    function emit(name, arg) { handlers[name].slice().forEach(function (fn) { fn(arg); }); }
    function setState(s) { if (s !== state) { state = s; emit('state', s); } }
    function pump() {
      if (!run) return;
      var ctx = getEngine().ctx;
      // Background tabs run timers about once a second, so look further ahead there.
      run.pump(ctx.currentTime + (typeof document !== 'undefined' && document.hidden ? 1.6 : 0.15));
      if (heardTime(ctx) >= run.finishedAt()) {
        run.dispose(); halt();
        pos = 0;
        setState('stopped');
        emit('end');
      }
    }
    function halt() {
      run = null;
      clearInterval(timer); timer = 0;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', pump);
    }
    function begin() {
      var E = getEngine();
      last = pos;
      run = createRun(E, perf, o, pos, E.ctx.currentTime + 0.06);
      timer = setInterval(pump, 25);
      document.addEventListener('visibilitychange', pump);
      pump();
    }
    function silence(tail) {
      if (!run) return;
      var E = getEngine(), t = E.ctx.currentTime;
      run.kill(t);
      if (tail) E.flushReverb(t);
      halt();
    }

    var deck = {
      load: function (p) { deck.stop(); perf = p; pos = 0; },
      play: function () {
        if (!perf || state === 'playing') return;
        if (pos >= perf.totalTicks) pos = 0;
        begin(); setState('playing');
      },
      pause: function () {
        if (state !== 'playing') return;
        pos = deck.tick(); silence(true); setState('paused');
      },
      stop: function () { silence(true); pos = 0; setState('stopped'); },
      seek: function (tick) {
        if (!perf) return;
        tick = clamp(+tick || 0, 0, perf.totalTicks);
        if (state === 'playing') { silence(false); pos = tick; begin(); }
        else pos = tick;
      },
      retime: function () { if (run) run.retime(); },
      tick: function () {
        if (!run) return pos;
        return (last = Math.max(last, run.tickAt(heardTime(getEngine().ctx))));
      },
      state: function () { return state; },
      on: function (name, fn) {
        if (!handlers[name]) throw new Error('Unknown event: ' + name);
        handlers[name].push(fn);
        return function () { handlers[name] = handlers[name].filter(function (f) { return f !== fn; }); };
      }
    };
    return deck;
  }

  function createPlayer() {
    var engine = null, volume = 0.85, pings = null;
    var o = { bpm: 80, instrument: 'piano', expression: 0.8 };
    var po = { bpm: 80, instrument: 'piano', expression: 0.8 };   // the preview's own tempo
    function getEngine() {
      var ctx = context();
      if (!engine) { engine = createEngine(ctx); engine.setVolume(volume); }
      return engine;
    }
    var main = createDeck(getEngine, o), pre = createDeck(getEngine, po);

    return {
      load: function (score) { main.load(buildPerformance(score)); },
      play: function () { pre.stop(); main.play(); },
      pause: main.pause,
      stop: main.stop,
      seek: main.seek,
      setTempo: function (bpm) {
        bpm = clamp(+bpm || o.bpm, 20, 240);
        if (bpm !== o.bpm) { o.bpm = bpm; main.retime(); }
      },
      setInstrument: function (id) {
        if (!FAMILY[id]) throw new Error('Unknown instrument: ' + id);
        o.instrument = po.instrument = id;
      },
      setVolume: function (v) { volume = clamp(+v || 0, 0, 1); if (engine) engine.setVolume(volume); },
      setExpression: function (x) {
        x = clamp(+x || 0, 0, 1);
        if (x !== o.expression) { o.expression = po.expression = x; main.retime(); pre.retime(); }
      },
      getTick: main.tick,
      getState: main.state,
      on: main.on,

      preview: function (notes, opt) {
        opt = opt || {};
        main.pause(); pre.stop();
        if (!notes || !notes.length) return;
        var line = notes.map(function (n, i) {
          return { id: i, t: n.t, dur: n.dur, midi: n.midi === undefined ? F.Core.midiOf(n) : n.midi, role: 'subject', entry: 0 };
        }).sort(function (a, b) { return a.t - b.t; });
        var end = line.reduce(function (m, n) { return Math.max(m, n.t + n.dur); }, 0);
        po.bpm = clamp(+opt.bpm || o.bpm, 20, 240);
        pre.load(buildPerformance({
          meter: opt.meter || F.Core.makeMeter(4, 4), totalTicks: end, seed: 1, sections: [],
          entries: [{ id: 0, kind: 'subject', variant: null, voice: 0, t: line[0].t, end: end }],
          voices: [{ notes: line }]
        }, { plain: true }));
        pre.play();
      },
      stopPreview: pre.stop,
      getPreviewTick: function () { return pre.state() === 'playing' ? pre.tick() : null; },
      ping: function (midi, seconds) {
        var E = getEngine(), t = E.ctx.currentTime + 0.01, d = Math.max(0.05, seconds || 0.35);
        if (!pings || pings.epoch !== E.epoch) pings = E.session();
        pings.start(o.instrument, { midi: midi, vel: 0.65, dur: d, lowest: false, pan: 0 }, t).release(t + d);
      }
    };
  }

  // ── Offline rendering, through the same run / session / engine code ─────
  /**
   * opts: { instrument, seconds, bpm, expression, sampleRate, from (tick),
   *         killAt (s): silence everything there, as pause does }
   */
  function renderOffline(score, opts) {
    var sr = opts.sampleRate || 44100, secs = opts.seconds || 8;
    var ctx = new root.OfflineAudioContext(2, Math.ceil(sr * secs), sr);
    var E = createEngine(ctx), perf = buildPerformance(score, opts);
    var run = createRun(E, perf, {
      bpm: opts.bpm || 80, instrument: opts.instrument || 'piano',
      expression: opts.expression === undefined ? 1 : opts.expression
    }, opts.from || 0, 0.05);
    // Pump in small steps while rendering, as the live timer does.
    var stop = opts.killAt || secs;
    function step(t) {
      if (t >= stop) return;
      ctx.suspend(t).then(function () {
        run.pump(Math.min(stop, t + 0.15));
        step(t + 0.1);
        if (opts.killAt && t + 0.1 >= stop) { run.kill(stop); E.flushReverb(stop); }
        ctx.resume();
      });
    }
    run.pump(Math.min(stop, 0.15));
    step(0.1);
    return ctx.startRendering();
  }

  F.Audio = {
    INSTRUMENTS: INSTRUMENTS,
    createPlayer: createPlayer,
    _test: { buildPerformance: buildPerformance, makeWarp: makeWarp, renderOffline: renderOffline }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = F;
})(typeof window !== 'undefined' ? window : globalThis);
