/*
 * app.js — the page: wires the subject editor, the engine, the engraver, the
 * player and the visualizer together. Holds no music theory of its own.
 */
(function () {
  'use strict';
  var F = window.Fugue, C = F.Core, T = F.Theme, INK = '#2A2420';
  function $(id) { return document.getElementById(id); }
  function el(tag, props, parent) {
    var e = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k in e) e[k] = props[k]; else e.setAttribute(k, props[k]);
    });
    if (parent) parent.appendChild(e);
    return e;
  }
  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function calm() { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }

  // ── Small controls ─────────────────────────────────────────────────────
  /** − value + over a list of allowed values. */
  function stepper(host, name, values, value, onChange) {
    function step(d) {
      var i = values.indexOf(value) + d;
      if (i < 0 || i >= values.length) return;
      set(values[i]); onChange(value);
    }
    var less = el('button', { type: 'button', textContent: '−', 'aria-label': 'Decrease ' + name }, host);
    var out = el('output', { 'aria-label': cap(name), 'aria-live': 'polite' }, host);
    var more = el('button', { type: 'button', textContent: '+', 'aria-label': 'Increase ' + name }, host);
    less.onclick = function () { step(-1); };
    more.onclick = function () { step(1); };
    function set(v) {
      value = v; out.textContent = v;
      less.disabled = v === values[0]; more.disabled = v === values[values.length - 1];
    }
    set(value);
    return { set: set, get: function () { return value; } };
  }
  function range(a, b) { var r = []; for (; a <= b; a++) r.push(a); return r; }

  /** Buttons with data-v, one pressed at a time. */
  function segmented(host, value, onChange) {
    var btns = [].slice.call(host.querySelectorAll('button'));
    function set(v) { value = v; btns.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.v === v)); }); }
    btns.forEach(function (b) { b.onclick = function () { if (b.dataset.v !== value) { set(b.dataset.v); onChange(value); } }; });
    set(value);
    return { get: function () { return value; } };
  }

  /** A number field and a slider showing the same value; free typing is settled on change. */
  function numberPair(num, slider, onChange) {
    var value = +num.value;
    function set(v) { value = clamp(Math.round(v), +num.min, +num.max); num.value = value; slider.value = value; }
    function take(v) { set(v); onChange(value); }
    slider.addEventListener('input', function () { take(+slider.value); });
    num.addEventListener('input', function () {
      var v = parseInt(num.value, 10);
      if (v >= +num.min && v <= +num.max) { value = v; slider.value = v; onChange(v); }
    });
    num.addEventListener('change', function () { var v = parseInt(num.value, 10); take(isFinite(v) ? v : value); });
    return { set: set, get: function () { return value; } };
  }

  /** Page sideways when the playback cursor leaves a staff that is wider than its panel. */
  function followSideways(host) {
    var c = host.querySelector('.fg-cursor'), x = c ? +c.getAttribute('x') : 0, w = host.clientWidth;
    if (x < host.scrollLeft || x > host.scrollLeft + w - 50) host.scrollLeft = Math.max(0, x - w * 0.2);
  }

  // ── State ──────────────────────────────────────────────────────────────
  var player = F.Audio.createPlayer();
  var key = C.keyById('C'), meter = C.makeMeter(4, 4);
  var score = null, layout = null, viz = null;

  function defaultTempo(m) { return { half: 66, quarter: 80, 'dotted quarter': 69, 'dotted eighth': 63 }[m.tempoBeatName] || 80; }

  // ═══════════════════════════════════════════════════════════════════════
  // 1 · SUBJECT
  // ═══════════════════════════════════════════════════════════════════════
  var EXAMPLES = [
    ['C major · leaping subject', 'C', 4, 4, 'C4:4 G4:4 E4:8 F4:8 G4:8 A4:8 G4:8 F4:8 E4:8 D4:8 C4:4 r:4'],
    ['G minor · running sixteenths', 'Gm', 4, 4, 'r:8 G4:8 Bb4:8 D5:8 Eb5:8 D5:16 C5:16 Bb4:8 A4:8 Bb4:16 A4:16 G4:16 F#4:16 G4:8 D4:8 G4:4 r:4'],
    ['D minor · Art of Fugue theme', 'Dm', 4, 4, 'D4:2 A4:2 F4:2 D4:2 C#4:2 D4:4 E4:4 F4:2 G4:8 F4:8 E4:8 D4:8'],
    ['D major · gigue in 6/8', 'D', 6, 8, 'D5:8 C#5:8 D5:8 A4:8 B4:8 C#5:8 D5:8 E5:8 F#5:8 E5:4 r:8'],
    ['F major · in three', 'F', 3, 4, 'F4:4 A4:8 G4:8 F4:8 E4:8 F4:4 C5:4 Bb4:8 A4:8'],
    ['A minor · in 5/8', 'Am', 5, 8, 'A3:8 C4:8 E4:8 D4:8 C4:8 B3:8 G#3:8 A3:4.'],
    ['E♭ major · alla breve', 'Eb', 2, 2, 'Eb4:2 Bb4:2 Ab4:4 G4:4 F4:4 Eb4:4'],
    ['C major · bass subject', 'C', 4, 4, 'C3:8 D3:8 E3:8 C3:8 G3:4 F3:8 E3:8 D3:4 C3:4 r:2']
  ];
  /** "G4:8 Bb4:4. r:8" -> { notes, ticks } */
  function parseLine(str) {
    var t = 0, notes = [];
    str.split(' ').forEach(function (tok) {
      var p = tok.split(':'), dur = 64 / parseFloat(p[1]) * (/\.$/.test(p[1]) ? 1.5 : 1);
      var m = /^([A-G])(#*|b*)(\d)$/.exec(p[0]);
      if (m) {
        var step = 'CDEFGAB'.indexOf(m[1]) + 7 * +m[3];
        notes.push({ t: t, dur: dur, step: step, acc: m[2].length * (m[2][0] === 'b' ? -1 : 1), staff: step >= 28 ? 0 : 1 });
      }
      t += dur;
    });
    return { notes: notes, ticks: t };
  }

  var loading = false;
  var editorHost = $('editor');
  var editor = F.SubjectEditor.create(editorHost, {
    meter: meter, key: key, measures: 2, notes: [],
    onChange: function () { if (!loading) subjectChanged(); },
    onNote: function (n) { stopPreview(); player.ping(n.midi, clamp(n.dur / 16 * 0.6, 0.18, 1.2)); }
  });

  // Key
  ['major', 'minor'].forEach(function (mode) {
    var g = el('optgroup', { label: cap(mode) }, $('key'));
    C.KEYS.forEach(function (k) { if (k.mode === mode) el('option', { value: k.id, textContent: k.name }, g); });
  });
  $('key').value = 'C';
  $('key').onchange = function () {
    key = C.keyById(this.value);
    stopPreview();
    editor.setKey(key, { transpose: $('key-moves').checked });
  };

  // Meter and length
  function meterChanged() { meter = C.makeMeter(num.get(), den.get()); stopPreview(); editor.setMeter(meter); }
  var num = stepper($('num'), 'beats in a measure', range(2, 16), 4, meterChanged);
  var den = stepper($('den'), 'beat note value', [2, 4, 8, 16], 4, meterChanged);
  var bars = stepper($('bars'), 'subject length in measures', range(1, 8), 2, function (n) { stopPreview(); editor.setMeasures(n); });

  // Examples
  EXAMPLES.forEach(function (x, i) { el('option', { value: i, textContent: x[0] }, $('examples')); });
  $('examples').onchange = function () {
    var x = EXAMPLES[this.value];
    this.value = '';
    if (!x) return;
    var line = parseLine(x[4]);
    stopPreview();
    key = C.keyById(x[1]); meter = C.makeMeter(x[2], x[3]);
    $('key').value = x[1]; num.set(x[2]); den.set(x[3]);
    bars.set(clamp(Math.ceil(line.ticks / meter.measure), 1, 8));
    loading = true;
    editor.setKey(key); editor.setMeter(meter); editor.setMeasures(bars.get()); editor.setNotes(line.notes);
    loading = false;
    subjectChanged();
  };

  // Palette
  var toolButtons = [];
  function toolButton(host, html, title, change, isOn) {
    var b = el('button', { type: 'button', className: 'tool', innerHTML: html, title: title, 'aria-label': title }, $(host));
    b.onclick = function () { editor.setTool(change(editor.getTool())); showTool(); editorHost.focus({ preventScroll: true }); };
    toolButtons.push([b, isOn]);
    return b;
  }
  function showTool() {
    var t = editor.getTool();
    toolButtons.forEach(function (x) { x[0].setAttribute('aria-pressed', String(!!x[1](t))); });
  }
  ['note', 'rest'].forEach(function (kind) {
    C.DURATIONS.forEach(function (d) {
      toolButton(kind === 'note' ? 'pal-notes' : 'pal-rests', F.Notation.icon(kind, d.ticks), d.name + ' ' + kind,
        function () { return { kind: kind, ticks: d.ticks }; },
        function (t) { return t.kind === kind && t.ticks === d.ticks; });
    });
  });
  toolButton('pal-dot', F.Notation.icon('dot'), 'Dotted: half as long again',
    function (t) { return { dotted: !t.dotted }; }, function (t) { return t.dotted; });
  [['auto', 'key', 'Follow the key signature'], ['sharp', 0, 'Sharp'], ['flat', 0, 'Flat'], ['natural', 0, 'Natural']].forEach(function (a) {
    var b = toolButton('pal-acc', a[1] || F.Notation.icon(a[0]), a[2],
      function (t) { return a[0] === 'auto' ? { accidental: 'auto' } : { accidental: a[0], kind: 'note', ticks: t.ticks }; },
      function (t) { return t.accidental === a[0]; });
    if (a[1]) b.classList.add('text');
  });
  toolButton('pal-erase', F.Notation.icon('eraser'), 'Eraser: click a note to remove it',
    function () { return { kind: 'erase' }; }, function (t) { return t.kind === 'erase'; });
  showTool();

  ['undo', 'redo', 'clear'].forEach(function (id) {
    $(id).onclick = function () { stopPreview(); editor[id](); editorHost.focus({ preventScroll: true }); };
  });

  // Hear the subject
  var hear = $('hear'), previewing = false;
  function stopPreview() { player.stopPreview(); endPreview(); }
  function endPreview() {
    if (!previewing) return;
    previewing = false;
    editor.setCursor(null); editor.setActive(null);
    showHear();
  }
  function showHear() {
    hear.classList.toggle('on', previewing);
    hear.lastChild.textContent = previewing ? 'Stop' : 'Hear the subject';
  }
  function followPreview() {
    if (!previewing) return;
    var t = player.getPreviewTick();
    if (t === null) { endPreview(); return; }
    editor.setCursor(t); editor.setActive(t); followSideways(editorHost);
    requestAnimationFrame(followPreview);
  }
  hear.onclick = function () {
    if (previewing) { stopPreview(); return; }
    var sameBeat = score && score.meter.tempoBeat === meter.tempoBeat;
    player.preview(editor.getNotes(), { meter: meter, bpm: sameBeat ? tempo.get() : defaultTempo(meter) });
    previewing = true; showHear(); followPreview();
  };

  // ═══════════════════════════════════════════════════════════════════════
  // 2 · FUGUE
  // ═══════════════════════════════════════════════════════════════════════
  var ELEMENTS = [
    ['tonalAnswer', 'Tonal answer', 'the reply adjusts a note or two to stay in the key'],
    ['countersubject', 'Countersubject', 'a companion melody that returns with the subject'],
    ['episodes', 'Sequential episodes', 'links that spin a fragment through nearby keys'],
    ['stretto', 'Stretto', 'entries overlap, each before the last has finished'],
    ['inversion', 'Inversion', 'the subject turned upside down'],
    ['augmentation', 'Augmentation', 'the subject in notes twice as long'],
    ['diminution', 'Diminution', 'the subject in notes half as long'],
    ['pedal', 'Pedal point', 'a long held bass note near the end'],
    ['picardy', 'Picardy third', 'a minor-key fugue closes on a major chord']
  ];
  var boxes = {};
  ELEMENTS.forEach(function (x) {
    var l = el('label', { className: 'element' }, $('elements'));
    boxes[x[0]] = el('input', { type: 'checkbox', checked: !!F.Engine.DEFAULT_ELEMENTS[x[0]] }, l);
    boxes[x[0]].onchange = function () { updateMinimum(); };
    var s = el('span', { textContent: x[1] }, l);
    el('small', { textContent: x[2] }, s);
  });

  var voices = segmented($('voices'), '3', updateMinimum);
  // `wanted` is what the user asked for, kept while a long subject forces more.
  var wanted = 24;
  var measures = numberPair($('measures'), $('measures-range'), function (v) { wanted = v; roomHint(); });
  function chosenElements() {
    var out = {};
    ELEMENTS.forEach(function (x) { out[x[0]] = boxes[x[0]].checked; });
    return out;
  }
  // How long the fugue must be before everything ticked finds a place in it.
  var roomy = null;
  function roomHint() {
    var note = $('min-note'), old = note.querySelector('.room');
    if (old) old.remove();
    if (!roomy || roomy <= measures.get() || roomy > +$('measures').max) return;
    var s = el('span', { className: 'room', textContent: ' · everything ticked fits in ' + roomy + ' — ' }, note);
    el('button', { type: 'button', className: 'linkish', textContent: 'use ' + roomy }, s).onclick = function () {
      wanted = roomy; measures.set(roomy); roomHint();
    };
  }
  function updateMinimum() {
    var notes = editor.getNotes();
    var min = clamp(F.Engine.minMeasures({ subject: notes, meter: meter, voices: +voices.get() }), 1, 128);
    $('measures').min = $('measures-range').min = min;
    measures.set(wanted);
    $('min-note').textContent = notes.length ? 'minimum ' + min + ' for this subject in ' + voices.get() + ' voices' : 'the minimum depends on the subject';
    roomy = notes.length ? F.Engine.roomyMeasures({ subject: notes, meter: { num: meter.num, den: meter.den }, key: key, voices: +voices.get(), elements: chosenElements() }) : null;
    roomHint();
  }
  function subjectChanged() {
    stopPreview();
    var empty = !editor.getNotes().length;
    hear.disabled = $('clear').disabled = empty;
    $('undo').disabled = !editor.canUndo(); $('redo').disabled = !editor.canRedo();
    if (!empty) $('error').hidden = true;
    updateMinimum();
  }

  var generateBtn = $('generate');
  generateBtn.onclick = function () {
    stopPreview(); player.stop();
    $('error').hidden = true;
    generateBtn.disabled = true; generateBtn.textContent = 'Composing…';
    setTimeout(function () {                 // let the button repaint first
      try { compose(); }
      catch (e) { $('error').textContent = e.message; $('error').hidden = false; }
      generateBtn.disabled = false; generateBtn.textContent = 'Generate fugue';
    }, 30);
  };
  function compose() {
    var pinned = $('seed').value.trim() === '' ? NaN : Math.floor(+$('seed').value);
    var elements = chosenElements();
    var next = F.Engine.generate({
      subject: editor.getNotes(), meter: { num: meter.num, den: meter.den }, key: key,
      voices: +voices.get(), measures: measures.get(), elements: elements,
      seed: isFinite(pinned) ? clamp(pinned, 0, 4294967295) : Math.floor(Math.random() * 4294967296)
    });
    showFugue(next);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 3 · THE FUGUE
  // ═══════════════════════════════════════════════════════════════════════
  function showFugue(next) {
    var newBeat = !score || score.meter.tempoBeat !== next.meter.tempoBeat;
    score = next;
    $('result').hidden = false;
    $('result-title').textContent = 'Fugue in ' + score.key.name + ', for ' + ['', '', 'two', 'three', 'four'][score.voices.length] + ' voices';
    var sd = $('result-seed');
    var pinned = $('seed').value.trim() !== '';
    sd.textContent = 'seed ' + score.seed + (pinned ? '' : ' · ');
    if (!pinned) el('button', { type: 'button', className: 'linkish', textContent: 'keep this seed', title: 'Copy it to the seed field above' }, sd)
      .onclick = function () { $('seed').value = score.seed; this.replaceWith('kept'); };
    var w = $('warnings');
    w.textContent = ''; w.hidden = !score.warnings.length;
    score.warnings.forEach(function (s) { el('li', { textContent: s }, w); });

    $('beat-unit').textContent = score.meter.tempoBeatName;
    if (newBeat) { tempo.set(defaultTempo(score.meter)); player.setTempo(tempo.get()); }
    player.load(score);
    if (!viz) {
      viz = F.Visualizer.create($('viz'), {
        getTick: player.getTick, isPlaying: function () { return player.getState() === 'playing'; }, onSeek: seek
      });
      viz.setMode(vizMode.get());
    }
    viz.resize(); viz.setScore(score);
    drawScore(); scoreHost.scrollTop = scoreHost.scrollLeft = 0;
    showState();
    $('result').scrollIntoView({ behavior: calm() ? 'auto' : 'smooth', block: 'start' });
  }

  // ── Transport ──────────────────────────────────────────────────────────
  ['piano', 'harpsichord', 'organ'].forEach(function (fam) {
    var g = el('optgroup', { label: fam === 'organ' ? 'Baroque organ' : cap(fam) }, $('instrument'));
    F.Audio.INSTRUMENTS.forEach(function (i) { if (i.family === fam) el('option', { value: i.id, textContent: i.name }, g); });
  });
  $('instrument').onchange = function () { player.setInstrument(this.value); };
  var tempo = numberPair($('bpm'), $('bpm-range'), function (v) { player.setTempo(v); });
  $('volume').oninput = function () { player.setVolume(this.value / 100); };
  $('expression').oninput = function () { player.setExpression(this.value / 100); $('expression-out').textContent = this.value + ' %'; };

  function play() { endPreview(); player.play(); }
  $('play').onclick = play;
  $('pause').onclick = function () { player.pause(); };
  $('stop').onclick = function () { player.stop(); };
  function seek(tick) { player.seek(tick); sync(); }
  function showState() {
    var s = player.getState();
    $('play').setAttribute('aria-pressed', String(s === 'playing'));
    $('pause').setAttribute('aria-pressed', String(s === 'paused'));
    sync();
  }
  player.on('state', function (s) {
    showState();
    if (s === 'stopped' && $('follow').checked) scoreHost.scrollTo({ top: 0, left: 0, behavior: calm() ? 'auto' : 'smooth' });
  });

  // Space plays and pauses, except where it already means something.
  document.addEventListener('keydown', function (e) {
    if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.altKey || e.metaKey || !score) return;
    var a = document.activeElement;
    if (editorHost.contains(a) || a.closest('select, input:not([type=range]), textarea, button:not(#play):not(#pause)')) return;
    e.preventDefault();
    if (player.getState() === 'playing') player.pause(); else play();
  });
  // …and must not also click the focused Play or Pause button when it comes up.
  [$('play'), $('pause')].forEach(function (b) { b.addEventListener('keyup', function (e) { if (e.code === 'Space') e.preventDefault(); }); });

  // ── Score ──────────────────────────────────────────────────────────────
  var scoreHost = $('score');
  var vizMode = segmented($('viz-mode'), 'voice', function (m) { viz.setMode(m); });
  var scoreMode = segmented($('score-mode'), 'open', drawScore);
  $('colour').onchange = drawScore;
  $('follow').onchange = function () { shownSystem = -1; sync(); };

  // For each number of voices: which staff and which voice of it a part goes to.
  var KEYBOARD = { 2: [[0, 0], [1, 0]], 3: [[0, 0], [0, 1], [1, 0]], 4: [[0, 0], [0, 1], [1, 0], [1, 1]] };
  var SHORT = { subject: 'Subject', answer: 'Answer', countersubject: 'CS', motif: 'Motif', pedal: 'Pedal',
    inversion: 'Inv.', augmentation: 'Aug.', diminution: 'Dim.' };
  function markText(e) {
    if (e.variant) return SHORT[e.variant] + (e.stretto ? ' (stretto)' : '');
    if (e.stretto && (e.kind === 'subject' || e.kind === 'answer')) return 'Stretto';
    return SHORT[e.kind];
  }

  var drawnWidth = 0;
  function innerWidth() {
    var cs = getComputedStyle(scoreHost);
    return Math.floor(scoreHost.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
  }
  function drawScore() {
    if (!score) return;
    var open = scoreMode.get() === 'open', colour = $('colour').checked, vs = score.voices, place, staves;
    function part(v, stem) { return { notes: v.notes, color: colour ? T.voices[v.colorIndex].ink : INK, stem: stem }; }
    if (open) {
      place = vs.map(function (v, i) { return [i, 0]; });
      staves = vs.map(function (v) { return { clef: v.clef, label: v.name, short: v.short, voices: [part(v, 'auto')] }; });
    } else {
      place = KEYBOARD[vs.length];
      staves = [{ clef: 'treble', voices: [] }, { clef: 'bass', voices: [] }];
      vs.forEach(function (v, i) { staves[place[i][0]].voices.push(part(v, 'auto')); });
      staves.forEach(function (s) { if (s.voices.length > 1) { s.voices[0].stem = 'up'; s.voices[1].stem = 'down'; } });
    }
    var lastKey = '';
    drawnWidth = innerWidth();
    layout = F.Notation.render(scoreHost, {
      meter: score.meter, keyFifths: score.key.fifths, totalTicks: score.totalTicks, staves: staves,
      system: 'wrap', width: drawnWidth - 1,   // the engraver rounds up
      staffSpace: drawnWidth < 760 ? 6.5 : 8, brace: open ? 'bracket' : 'brace', measureNumbers: true,
      marks: score.entries.map(function (e) {
        return { t: e.t, end: e.end, staff: place[e.voice][0], voice: place[e.voice][1], text: markText(e), color: T.roles[T.roleKey(e)].ink };
      }),
      sections: score.sections.map(function (s) {
        var text = s.key !== lastKey && s.name.indexOf(s.key) < 0 ? s.name + ' · ' + s.key : s.name;
        lastKey = s.key;
        return { t: s.t, text: text };
      })
    });
    var lg = $('legend');
    lg.textContent = '';
    if (!open && colour) vs.forEach(function (v) {
      var s = el('span', {}, lg);
      el('i', {}, s).style.background = T.voices[v.colorIndex].ink;
      s.appendChild(document.createTextNode(v.name));
    });
    pointers = vs.map(function () { return 0; });
    shownTick = shownSystem = -1; shownIds = '';
    sync();
  }

  // ── Following the music ────────────────────────────────────────────────
  var pointers = [], shownTick = -1, shownIds = '', shownSystem = -1;
  /** Bring cursor, lit notes and readout to the player's position. Cheap when nothing moved. */
  function sync() {
    if (!score || !layout) return;
    var tick = player.getTick(), state = player.getState(), idle = state === 'stopped' && tick === 0;
    if (tick === shownTick && !idle) return;
    if (idle && shownTick === 0) return;
    var back = tick < shownTick, ids = [];
    shownTick = tick;
    layout.setCursor(idle ? null : tick);
    if (!idle) score.voices.forEach(function (v, i) {
      var p = back ? 0 : pointers[i], ns = v.notes;
      while (p < ns.length && ns[p].t + ns[p].dur <= tick) p++;
      pointers[i] = p;
      if (p < ns.length && ns[p].t <= tick) ids.push(ns[p].id);
    });
    if (!idle && layout.width > drawnWidth && $('follow').checked) followSideways(scoreHost);
    if (ids.join() !== shownIds) { shownIds = ids.join(); layout.setActive(ids); }

    var at = Math.min(tick, score.totalTicks - 1);
    var sec = score.sections.filter(function (s) { return s.t <= at; }).pop();
    var text = 'm. ' + (Math.floor(at / score.meter.measure) + 1) + ' of ' + score.measures;
    if (sec) text += ' · ' + sec.name + (sec.name.indexOf(sec.key) < 0 ? ' · ' + sec.key : '');
    if ($('readout').textContent !== text) $('readout').textContent = text;

    var sys = layout.xOfTick(at).system;
    if (sys !== shownSystem) {
      shownSystem = sys;
      if ($('follow').checked && !idle) reveal(layout.systems[sys]);
    }
  }
  function reveal(s) {
    var pad = parseFloat(getComputedStyle(scoreHost).paddingTop), top = s.top + pad, h = scoreHost.clientHeight;
    // Leave it alone while the system is comfortably in view.
    if (top >= scoreHost.scrollTop && s.bottom + pad <= scoreHost.scrollTop + h) return;
    scoreHost.scrollTo({ top: Math.max(0, top - 12), behavior: calm() ? 'auto' : 'smooth' });
  }
  (function frame() {
    if (player.getState() === 'playing') sync();
    requestAnimationFrame(frame);
  })();

  scoreHost.addEventListener('click', function (e) {
    var p = layout && layout.locate(e.clientX, e.clientY);
    if (p) seek(Math.min(p.tick, score.totalTicks - 1));
  });

  // ── Resizing ───────────────────────────────────────────────────────────
  var timer = 0, editorWidth = editorHost.clientWidth;
  window.addEventListener('resize', function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      if (editorHost.clientWidth !== editorWidth) { editorWidth = editorHost.clientWidth; editor.refresh(); }
      if (score && innerWidth() !== drawnWidth) drawScore();
    }, 150);
  });

  subjectChanged();
})();
