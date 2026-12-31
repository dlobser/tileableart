/*
 * core.js — shared music-theory primitives and the data contract every other
 * module is written against. Classic script (works from file://) that also
 * loads in Node for tests. Everything hangs off the global `Fugue`.
 *
 * ── TIME ────────────────────────────────────────────────────────────────
 * Integer ticks. A whole note is 64 ticks (quarter 16, eighth 8, sixteenth 4,
 * thirty-second 2). Tick 0 is the first barline.
 *
 * ── PITCH ───────────────────────────────────────────────────────────────
 * A pitch is spelled, not just a MIDI number:
 *     { step, acc }
 * `step` is a diatonic index, octave * 7 + letter, with letter C=0 … B=6, so
 * C4 (middle C) = 28, D4 = 29, B3 = 27. `acc` is the absolute accidental,
 * -2 … +2 (flat negative). MIDI = Core.midiOf(pitch); C4 = 60.
 *
 * ── SCORE (what Fugue.Engine.generate returns) ──────────────────────────
 * @typedef {Object} Score
 * @property {Meter}     meter       see makeMeter
 * @property {Key}       key         home key, see makeKey
 * @property {number}    totalTicks  length of the piece (whole measures)
 * @property {number}    measures
 * @property {Voice[]}   voices      index 0 is the HIGHEST voice
 * @property {Entry[]}   entries     every thematic statement
 * @property {Section[]} sections    form, in order, covering 0 … totalTicks
 * @property {Harmony[]} harmony     one per beat: the inferred chord
 * @property {string[]}  warnings
 * @property {number}    seed
 *
 * @typedef {Object} Voice
 * @property {number} index
 * @property {string} name    'Soprano' | 'Alto' | 'Tenor' | 'Bass' | 'Upper' | 'Lower'
 * @property {string} short   'S' | 'A' | 'T' | 'B' …
 * @property {'treble'|'bass'} clef   clef for an open-score staff
 * @property {number} colorIndex      index into Theme.voices (0 … 3)
 * @property {Note[]} notes   sorted by t, never overlapping (one line per voice);
 *                            a gap between notes is a rest
 *
 * @typedef {Object} Note
 * @property {number} id     unique within the score
 * @property {number} t      onset, ticks
 * @property {number} dur    length, ticks (may cross barlines; the engraver ties it)
 * @property {number} step   spelled pitch
 * @property {number} acc
 * @property {number} midi
 * @property {number} voice  voice index
 * @property {'subject'|'answer'|'countersubject'|'motif'|'pedal'|'free'|'cadence'} role
 * @property {number} entry  id of the Entry this note belongs to, or -1
 *
 * @typedef {Object} Entry
 * @property {number} id
 * @property {'subject'|'answer'|'countersubject'|'motif'|'pedal'} kind
 * @property {null|'inversion'|'augmentation'|'diminution'} variant
 * @property {boolean} stretto   part of a stretto (overlapping entries)
 * @property {number} voice
 * @property {number} t          first onset
 * @property {number} end        end of last note
 * @property {string} key        e.g. 'G major'
 * @property {string} label      human label, e.g. 'Subject', 'Answer', 'Countersubject',
 *                               'Subject · inverted', 'Subject · augmented', 'Episode motif'
 * @property {number} ref        id of the entry this one imitates, or -1
 * @property {number} section    index into sections
 *
 * @typedef {Object} Section
 * @property {number} id
 * @property {'exposition'|'episode'|'entry'|'stretto'|'coda'} type
 * @property {string} name   'Exposition', 'Episode 1', 'Middle entry', 'Stretto', 'Coda' …
 * @property {number} t
 * @property {number} end
 * @property {string} key    local key name
 *
 * @typedef {Object} Harmony
 * @property {number} t
 * @property {number} len
 * @property {string} key    local key name
 * @property {string} roman  'I', 'V7', 'ii°' …
 *
 * ── SUBJECT (what the editor produces, what the engine consumes) ────────
 * @typedef {Object} SubjectNote
 * @property {number} t     onset ticks from the first barline of the subject
 * @property {number} dur   ticks
 * @property {number} step
 * @property {number} acc
 * @property {0|1}    staff 0 = treble staff, 1 = bass staff (display only)
 * Rests are simply the gaps between notes.
 */
(function (root) {
  'use strict';
  var F = root.Fugue = root.Fugue || {};

  var TPW = 64, TPQ = 16;
  var LET_SEMI = [0, 2, 4, 5, 7, 9, 11];
  var LET_NAME = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
  // Position of each letter (C..B) in the order of sharps F C G D A E B.
  var SHARP_IDX = [1, 3, 5, 0, 2, 4, 6];
  // Line-of-fifths position of each natural letter as a major-key tonic.
  var LOF = [0, 2, 4, -1, 1, 3, 5];

  function mod(a, n) { return ((a % n) + n) % n; }
  function isPow2(x) { return x > 0 && (x & (x - 1)) === 0; }

  function natMidi(step) { return 12 * (Math.floor(step / 7) + 1) + LET_SEMI[mod(step, 7)]; }
  function midiOf(p) { return natMidi(p.step) + p.acc; }
  function letterOf(step) { return mod(step, 7); }

  /** Accidental the key signature `fifths` (+sharps / -flats, any size) puts on `letter`. */
  function sigAcc(fifths, letter) { return Math.floor((fifths + 6 - SHARP_IDX[letter]) / 7); }

  function accStr(a) { return a === 0 ? '' : a > 0 ? '♯♯'.slice(0, a) : '♭♭'.slice(0, -a); }
  function pitchName(p, withOctave) {
    return LET_NAME[mod(p.step, 7)] + accStr(p.acc) + (withOctave ? Math.floor(p.step / 7) : '');
  }

  // ── Keys ───────────────────────────────────────────────────────────────
  var keyCache = {};
  /**
   * @typedef {Object} Key
   * @property {number} letter  tonic letter 0..6
   * @property {number} acc     tonic accidental
   * @property {'major'|'minor'} mode
   * @property {number} fifths  key signature: +n sharps, -n flats (minor = natural minor)
   * @property {number} pc      tonic pitch class 0..11
   * @property {string} name    'F♯ minor'
   * @property {string} id      'F#m' style id, stable for <select> values
   */
  function makeKey(letter, acc, mode) {
    var id = LET_NAME[letter] + (acc > 0 ? '#'.repeat(acc) : 'b'.repeat(-acc)) + (mode === 'minor' ? 'm' : '');
    if (keyCache[id]) return keyCache[id];
    var fm = LOF[letter] + 7 * acc;
    var k = {
      letter: letter, acc: acc, mode: mode,
      fifths: mode === 'major' ? fm : fm - 3,
      pc: mod(LET_SEMI[letter] + acc, 12),
      name: LET_NAME[letter] + accStr(acc) + ' ' + mode,
      id: id
    };
    keyCache[id] = k;
    return k;
  }
  /** Key whose tonic lies dSteps letters / dSemis semitones above `key`'s. */
  function relKey(key, dSteps, dSemis, mode) {
    var letter = mod(key.letter + dSteps, 7);
    var pc = mod(key.pc + dSemis, 12);
    var acc = mod(pc - LET_SEMI[letter] + 6, 12) - 6;
    return makeKey(letter, acc, mode || key.mode);
  }
  function keyById(id) {
    var m = /^([A-G])([#b]*)(m?)$/.exec(id);
    if (!m) return makeKey(0, 0, 'major');
    var acc = m[2].length * (m[2][0] === 'b' ? -1 : 1);
    return makeKey(LET_NAME.indexOf(m[1]), acc, m[3] ? 'minor' : 'major');
  }
  // The thirty conventional keys, for the key picker.
  var KEYS = [];
  (function () {
    var maj = [[0, 0], [4, 0], [1, 0], [5, 0], [2, 0], [6, 0], [3, 1], [0, 1], [3, 0], [6, -1], [2, -1], [5, -1], [1, -1], [4, -1], [0, -1]];
    var min = [[5, 0], [2, 0], [6, 0], [3, 1], [0, 1], [4, 1], [1, 1], [5, 1], [1, 0], [4, 0], [0, 0], [3, 0], [6, -1], [2, -1], [5, -1]];
    maj.forEach(function (k) { KEYS.push(makeKey(k[0], k[1], 'major')); });
    min.forEach(function (k) { KEYS.push(makeKey(k[0], k[1], 'minor')); });
  })();

  // ── Meter ──────────────────────────────────────────────────────────────
  /**
   * @typedef {Object} Meter
   * @property {number} num
   * @property {number} den          2, 4, 8 or 16
   * @property {number} pulse        ticks of one denominator unit
   * @property {number} measure      ticks per measure
   * @property {{t:number,len:number,ternary:boolean}[]} beats  felt beats within one measure
   *           (denominator 2/4: one per pulse; 8/16: pulses grouped in 3s when the
   *           numerator divides by 3, otherwise in 2s with a closing 3)
   * @property {number[]} groupStarts  ticks of the secondary accents (starts of beat groups)
   * @property {number} unit         phrase unit: half a measure when it divides evenly, else a measure
   * @property {boolean} compound
   * @property {number} tempoBeat    ticks of the note value that BPM counts
   * @property {string} tempoBeatName 'half' | 'quarter' | 'dotted quarter' | 'dotted eighth'
   * @property {function(number):number} weight   metric weight of a tick (absolute or in-measure):
   *           4 downbeat, 3 group start, 2 beat, 1 half-beat (third of a ternary beat), 0.5, 0
   * @property {function(number):number} beatIndexAt  index into beats for a tick
   */
  var meterCache = {};
  function makeMeter(num, den) {
    var id = num + '/' + den;
    if (meterCache[id]) return meterCache[id];
    var pulse = TPW / den, measure = num * pulse;
    var compound = den >= 8 && num % 3 === 0 && num >= 6;
    var beats = [], i, t = 0;
    if (den <= 4) {
      for (i = 0; i < num; i++) beats.push({ t: i * pulse, len: pulse, ternary: false });
    } else {
      var sizes = [];
      if (num % 3 === 0) { for (i = 0; i < num / 3; i++) sizes.push(3); }
      else { var n = num; while (n > 3 || n === 2) { sizes.push(2); n -= 2; } if (n === 3) sizes.push(3); }
      sizes.forEach(function (s) { beats.push({ t: t, len: s * pulse, ternary: s === 3 }); t += s * pulse; });
    }
    // Group the beats into 2s and 3s for secondary accents.
    var nb = beats.length, gs = [], g = [];
    if (nb <= 3) g = [nb];
    else if (nb % 3 === 0) { for (i = 0; i < nb / 3; i++) g.push(3); }
    else if (nb % 2 === 0) { for (i = 0; i < nb / 2; i++) g.push(2); }
    else { var r = nb; while (r > 3) { g.push(2); r -= 2; } g.push(r); }
    var bi = 0;
    g.forEach(function (s) { gs.push(beats[bi].t); bi += s; });
    var uniform = beats.every(function (b) { return b.len === beats[0].len; });
    var half = measure / 2;
    var unit = (nb >= 4 && nb % 2 === 0 && uniform && gs.indexOf(half) >= 0) ? half : measure;

    var beatOf = new Int16Array(measure);
    beats.forEach(function (b, idx) { for (var k = b.t; k < b.t + b.len; k++) beatOf[k] = idx; });
    var isGroup = {}; gs.forEach(function (x) { isGroup[x] = true; });

    var tempoBeat = den === 2 ? 32 : den === 4 ? 16 : den === 8 ? (compound ? 24 : 16) : (compound ? 12 : 16);
    var names = { 32: 'half', 16: 'quarter', 24: 'dotted quarter', 12: 'dotted eighth' };

    var m = {
      num: num, den: den, pulse: pulse, measure: measure, beats: beats, groupStarts: gs,
      unit: unit, compound: compound, tempoBeat: tempoBeat, tempoBeatName: names[tempoBeat],
      weight: function (tick) {
        var x = mod(Math.round(tick), measure);
        if (x === 0) return 4;
        if (isGroup[x]) return 3;
        var b = beats[beatOf[x]], off = x - b.t;
        if (off === 0) return 2;
        var sub = b.ternary ? b.len / 3 : b.len / 2;
        if (off % sub === 0) return 1;
        if (sub % 2 === 0 && off % (sub / 2) === 0) return 0.5;
        return 0;
      },
      beatIndexAt: function (tick) { return beatOf[mod(Math.floor(tick), measure)]; }
    };
    meterCache[id] = m;
    return m;
  }

  // ── Note values offered in the palette ─────────────────────────────────
  var DURATIONS = [
    { id: 'whole', name: 'Whole', ticks: 64 },
    { id: 'half', name: 'Half', ticks: 32 },
    { id: 'quarter', name: 'Quarter', ticks: 16 },
    { id: 'eighth', name: '8th', ticks: 8 },
    { id: 'sixteenth', name: '16th', ticks: 4 },
    { id: 'thirtysecond', name: '32nd', ticks: 2 }
  ];

  /**
   * Move subject notes from one key to another, keeping their scale degrees:
   * the tonic moves to the nearest new tonic and chromatic inflections follow.
   */
  function transposeSubject(notes, from, to) {
    var d = mod(to.letter - from.letter, 7); if (d > 3) d -= 7;
    return notes.map(function (n) {
      var alt = n.acc - sigAcc(from.fifths, mod(n.step, 7));
      var deg = mod(n.step - from.letter, 7);
      if (from.mode === 'minor' && to.mode === 'major' && alt === 1 && (deg === 5 || deg === 6)) alt = 0;
      var step = n.step + d;
      var acc = Math.max(-2, Math.min(2, sigAcc(to.fifths, mod(step, 7)) + alt));
      var o = {}; for (var k in n) o[k] = n[k];
      o.step = step; o.acc = acc;
      return o;
    });
  }

  // ── Colours shared by the score and the visualizer ─────────────────────
  // `ink` reads on cream paper, `glow` on the dark visualizer.
  var Theme = {
    voices: [
      { ink: '#A66F00', glow: '#FFD166' },   // highest voice — gold
      { ink: '#C2385A', glow: '#FF8FA3' },   // rose
      { ink: '#0F8A7E', glow: '#5EEAD4' },   // teal
      { ink: '#3F51B5', glow: '#93A8FF' }    // lowest voice — periwinkle
    ],
    roles: {
      subject: { ink: '#A66F00', glow: '#FFD166', label: 'Subject' },
      answer: { ink: '#C2610F', glow: '#FFA94D', label: 'Answer' },
      countersubject: { ink: '#0F8A7E', glow: '#5EEAD4', label: 'Countersubject' },
      inversion: { ink: '#6D3FC0', glow: '#C4A7FF', label: 'Inversion' },
      augmentation: { ink: '#1D6FB8', glow: '#7CC7FF', label: 'Augmentation' },
      diminution: { ink: '#4E8A12', glow: '#B4F07A', label: 'Diminution' },
      motif: { ink: '#B03A78', glow: '#F0A6CA', label: 'Episode motif' },
      pedal: { ink: '#7A6033', glow: '#C9B38A', label: 'Pedal point' },
      free: { ink: '#5B6272', glow: '#8B93A7', label: 'Free counterpoint' },
      cadence: { ink: '#5B6272', glow: '#8B93A7', label: 'Cadence' }
    },
    /** Theme-colour key for a note or entry: its variant if it has one, else its kind/role. */
    roleKey: function (x) { return (x && x.variant) || (x && (x.kind || x.role)) || 'free'; }
  };

  F.Core = {
    TPW: TPW, TPQ: TPQ, LET_SEMI: LET_SEMI, LET_NAME: LET_NAME,
    mod: mod, isPow2: isPow2, natMidi: natMidi, midiOf: midiOf, letterOf: letterOf,
    sigAcc: sigAcc, accStr: accStr, pitchName: pitchName,
    makeKey: makeKey, relKey: relKey, keyById: keyById, KEYS: KEYS,
    makeMeter: makeMeter, DURATIONS: DURATIONS, transposeSubject: transposeSubject
  };
  F.Theme = Theme;

  if (typeof module !== 'undefined' && module.exports) module.exports = F;
})(typeof window !== 'undefined' ? window : globalThis);
