// Subtitle tab: pick a source, choose a style preset, generate, review/edit the lines, then place them.
(function () {
  'use strict';
  var K = window.ArekaKit; if (!K) return;
  var h = K.h, jsx = K.jsx, q = K.q, ask = K.ask, fs = K.fs, path = K.path;
  var S = K.screen('sb'), main = S.main, bar = main.querySelector('.statusbar');

  // ---- state
  var source = 'selected', tracks = [], lines = [], srtPath = '';
  var KEY = 'areka.subpresets';
  var BUILT = {
    'Standard':      { per: 0, maxc: 42, maxl: 2, cs: 'none',  np: false, mind: 0.8 },
    'Short-form':    { per: 3, maxc: 20, maxl: 1, cs: 'upper', np: true,  mind: 0.3 },
    'One word':      { per: 1, maxc: 20, maxl: 1, cs: 'upper', np: true,  mind: 0.2 },
    'Cinematic':     { per: 0, maxc: 36, maxl: 2, cs: 'none',  np: false, mind: 1.0 }
  };

  function chips(items, val, on) {
    var box = h('div', { class: 'seg', role: 'group' });
    items.forEach(function (it) {
      var b = h('button', { text: it[1], 'aria-pressed': String(it[0] === val), on: { click: function () {
        Array.prototype.forEach.call(box.children, function (c) { c.setAttribute('aria-pressed', 'false'); });
        b.setAttribute('aria-pressed', 'true'); on(it[0]);
      } } });
      box.appendChild(b);
    });
    return box;
  }

  // ---- source
  var trackBox = h('div', { class: 'chips', 'aria-label': 'Audio tracks' });
  var srcHint = h('div', { class: 'hint' });
  function refreshTracks() {
    return K.audioTracks().then(function (list) {
      tracks = list.filter(function (t) { return t.clips.length; });
      tracks.forEach(function (t) { if (t.on === undefined) t.on = !t.muted; });
      drawTracks();
    }).catch(function () {});
  }
  function drawTracks() {
    trackBox.textContent = '';
    if (!tracks.length) trackBox.appendChild(h('span', { class: 'hint', text: 'No audio tracks with clips.' }));
    tracks.forEach(function (t) {
      trackBox.appendChild(h('button', { class: 'chip', 'aria-pressed': String(!!t.on), title: t.clips.length + ' clip(s)' + (t.muted ? ', muted' : ''),
        text: 'A' + t.n + ' (' + t.clips.length + ')', on: { click: function () { t.on = !t.on; drawTracks(); } } }));
    });
    trackBox.hidden = source === 'selected';
    srcHint.textContent = source === 'selected' ? 'Uses the clip you select in the timeline (video or audio-only).'
      : 'Toggle the audio tracks to transcribe. Times are placed in sequence time.';
  }
  var srcSeg = chips([['selected', 'Selected clip'], ['tracks', 'Audio tracks']], 'selected', function (v) { source = v; drawTracks(); });

  // ---- settings
  function sel(opts, v) { var s = h('select'); opts.forEach(function (o) { s.appendChild(h('option', { value: o[0], text: o[1] })); }); s.value = v; return s; }
  var model = sel([['tiny', 'Tiny (fastest)'], ['base', 'Base'], ['small', 'Small (balanced)'], ['medium', 'Medium'], ['large-v3', 'Large v3 (best, heavy)']], 'small');
  var lang = sel([['', 'Auto-detect'], ['id', 'Indonesian'], ['en', 'English'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['pt', 'Portuguese'], ['ru', 'Russian'], ['ar', 'Arabic'], ['hi', 'Hindi']], '');
  var per = sel([['0', 'Natural sentences'], ['1', '1 word'], ['2', '2 words'], ['3', '3 words'], ['5', '5 words'], ['8', '8 words']], '0');
  var cs = sel([['none', 'As spoken'], ['upper', 'UPPERCASE'], ['lower', 'lowercase'], ['title', 'Title Case']], 'none');
  function num(min, max, val, step) { return h('input', { type: 'number', min: min, max: max, step: step || 1, value: val }); }
  var maxc = num(10, 80, 42), maxl = num(1, 4, 2), mind = num(0.1, 3, 0.8, 0.1), shift = num(-2, 2, 0, 0.05);
  var censor = h('input', { type: 'text', placeholder: 'word1, word2 (becomes w***)' }), prompt = h('input', { type: 'text', placeholder: 'Names / jargon, comma separated' });
  function tog(label, on) { var i = h('input', { type: 'checkbox' }); i.checked = on; return { i: i, el: h('label', { class: 'check' }, [i, ' ' + label]) }; }
  var np = tog('Remove punctuation', false), vad = tog('Skip silence (VAD)', true), tr = tog('Translate to English', false);
  function row(label, el) { return h('label', { class: 'frow' }, [h('span', { text: label }), el]); }

  function apply(p) {
    per.value = String(p.per); maxc.value = p.maxc; maxl.value = p.maxl; cs.value = p.cs; np.i.checked = p.np; mind.value = p.mind;
  }
  function current() { return { per: +per.value, maxc: +maxc.value, maxl: +maxl.value, cs: cs.value, np: np.i.checked, mind: +mind.value }; }
  function loadUser() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } }
  var presetBox = h('div', { class: 'chips' }), pname = h('input', { type: 'text', placeholder: 'Save current as...' });
  function drawPresets() {
    presetBox.textContent = '';
    var u = loadUser();
    Object.keys(BUILT).forEach(function (n) { presetBox.appendChild(h('button', { class: 'chip', text: n, on: { click: function () { apply(BUILT[n]); } } })); });
    Object.keys(u).forEach(function (n) {
      presetBox.appendChild(h('button', { class: 'chip user', text: n, title: 'Shift+click to delete', on: { click: function (e) {
        if (e.shiftKey) { var a = loadUser(); delete a[n]; try { localStorage.setItem(KEY, JSON.stringify(a)); } catch (x) {} drawPresets(); } else apply(u[n]); } } }));
    });
  }
  var saveBtn = h('button', { text: 'Save', on: { click: function () {
    var n = pname.value.trim(); if (!n) return; var u = loadUser(); u[n] = current();
    try { localStorage.setItem(KEY, JSON.stringify(u)); } catch (e) {} pname.value = ''; drawPresets();
  } } });

  var advanced = h('details', { class: 'adv' }, [h('summary', { text: 'Advanced' }),
    h('div', { class: 'form' }, [row('Max characters / line', maxc), row('Max lines', maxl), row('Min duration (s)', mind), row('Time shift (s)', shift),
      row('Censor words', censor), row('Custom vocabulary', prompt), vad.el, tr.el])]);

  // ---- results editor
  var results = h('div', { class: 'results', hidden: '' }), list = h('div', { class: 'srt' }), count = h('div', { class: 'hint' });
  var find = h('input', { type: 'text', placeholder: 'Find' }), repl = h('input', { type: 'text', placeholder: 'Replace with' });
  function fmt(t) { var ms = Math.round(t * 1000), hh = Math.floor(ms / 3600000), mm = Math.floor(ms / 60000) % 60, ss = Math.floor(ms / 1000) % 60; return (hh ? hh + ':' : '') + (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss + '.' + ('00' + (ms % 1000)).slice(-3).slice(0, 1); }
  function ts(s) { var m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s); return +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000; }
  function srtTime(t) { var ms = Math.round(t * 1000), p = function (n, l) { return ('000' + n).slice(-l); }; return p(Math.floor(ms / 3600000), 2) + ':' + p(Math.floor(ms / 60000) % 60, 2) + ':' + p(Math.floor(ms / 1000) % 60, 2) + ',' + p(ms % 1000, 3); }
  function parseSrt(txt) {
    return txt.replace(/\r/g, '').split(/\n\n+/).map(function (b) {
      var l = b.split('\n').filter(Boolean), i = l.findIndex(function (x) { return x.indexOf('-->') >= 0; });
      if (i < 0) return null; var t = l[i].split('-->');
      return { a: ts(t[0]), b: ts(t[1]), text: l.slice(i + 1).join('\n') };
    }).filter(Boolean);
  }
  function drawLines() {
    list.textContent = '';
    lines.forEach(function (ln, i) {
      var ta = h('textarea', { rows: String(Math.max(1, ln.text.split('\n').length)), 'aria-label': 'Line ' + (i + 1) }); ta.value = ln.text;
      ta.addEventListener('input', function () { ln.text = ta.value; });
      list.appendChild(h('div', { class: 'ln' }, [h('span', { class: 'tc', text: fmt(ln.a) }), ta,
        h('button', { class: 'x', 'aria-label': 'Delete line ' + (i + 1), text: '×', on: { click: function () { lines.splice(i, 1); drawLines(); } } })]));
    });
    count.textContent = lines.length + (lines.length === 1 ? ' line' : ' lines');
  }
  function writeEdited() {
    var out = lines.map(function (ln, i) { return (i + 1) + '\n' + srtTime(ln.a) + ' --> ' + srtTime(ln.b) + '\n' + ln.text; }).join('\n\n') + '\n';
    var f = srtPath.replace(/\.srt$/i, '') + '_edited.srt'; fs.writeFileSync(f, out); return f;
  }
  var placeBtn = h('button', { class: 'primary', text: 'Place on timeline', on: { click: function () {
    S.run('Placing captions...', function () {
      if (!lines.length) throw new Error('Nothing to place.');
      var f = writeEdited();
      return jsx('arCaptions(' + q(f) + ',0)').then(function () { return 'Caption track added (' + lines.length + ' lines). SRT: ' + f; },
        function (e) { return 'Could not place automatically (' + e.message + '). Import this SRT manually: ' + f; });
    });
  } } });
  var saveSrt = h('button', { text: 'Save SRT only', on: { click: function () { S.run('Saving...', function () { return Promise.resolve('Saved: ' + writeEdited()); }); } } });
  var doRepl = h('button', { text: 'Replace all', on: { click: function () {
    if (!find.value) return; lines.forEach(function (l) { l.text = l.text.split(find.value).join(repl.value); }); drawLines();
  } } });
  results.appendChild(h('div', { class: 'card' }, [h('h3', { text: 'Review & edit' }), count, list,
    h('div', { class: 'row2b' }, [find, repl, doRepl]), h('div', { class: 'bar' }, [placeBtn, saveSrt])]));

  // ---- segments
  function segments() {
    if (source === 'selected') {
      var c = K.anySelected(); if (!c) throw new Error('Select a clip in the timeline (video or audio-only), or switch to Audio tracks.');
      return [{ video: c.media, start: c.inSec, dur: c.outSec - c.inSec, offset: c.start }];
    }
    var use = tracks.filter(function (t) { return t.on; }); if (!use.length) throw new Error('Toggle at least one audio track.');
    var seg = []; use.forEach(function (t) { t.clips.forEach(function (c) { seg.push({ video: c.media, start: c.inSec, dur: c.outSec - c.inSec, offset: c.start }); }); });
    seg.sort(function (a, b) { return a.offset - b.offset; }); return seg;
  }
  var go = h('button', { class: 'primary big', text: 'Generate subtitles', on: { click: function () {
    S.run('Preparing...', function () {
      var seg = segments();
      return ask({ cmd: 'subs', segments: seg, model: model.value, lang: lang.value, translate: tr.i.checked, per_words: +per.value, max_chars: +maxc.value, max_lines: +maxl.value,
        case: cs.value, no_punct: np.i.checked, censor: censor.value, min_dur: +mind.value, shift: +shift.value, vad: vad.i.checked, prompt: prompt.value, outdir: K.outdir() })
        .then(function (o) {
          srtPath = o.file; lines = parseSrt(fs.readFileSync(o.file, 'utf8')); drawLines(); results.hidden = false;
          return lines.length + ' lines, language ' + o.lang + (o.gpu ? ' (GPU)' : ' (CPU)') + '. Review below, then place.';
        });
    });
  } } });

  var left = h('section', { class: 'card' }, [h('h3', { text: 'Subtitles (local, offline)' }),
    h('div', { class: 'step', text: '1  Source' }), srcSeg, trackBox, srcHint,
    h('div', { class: 'step', text: '2  Style' }), presetBox, h('div', { class: 'form' }, [row('Words per line', per), row('Letters', cs), np.el]),
    h('div', { class: 'row2b' }, [pname, saveBtn]),
    h('div', { class: 'step', text: '3  Recognition' }), h('div', { class: 'form' }, [row('Language', lang), row('Model', model)]), advanced, go]);
  main.insertBefore(left, bar); main.insertBefore(results, bar);
  drawPresets(); drawTracks();
  document.getElementById('swSubs').addEventListener('click', refreshTracks);
  refreshTracks();
})();
