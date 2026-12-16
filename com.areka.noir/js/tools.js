(function () {
  'use strict';
  var req = (typeof require === 'function') ? require : window.cep_node.require;
  var fs = req('fs'), path = req('path'), cp = req('child_process'), os = req('os');
  var cs = new CSInterface();
  var root = cs.getSystemPath('extension').replace(/^file:\/+(?=[A-Za-z]:)/, '').replace(/^file:\/\//, '');
  var python = 'python';
  try { python = fs.readFileSync(path.join(root, 'python.txt'), 'utf8').trim() || python; } catch (e) {}

  // ---------- tiny helpers
  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in (attrs || {})) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'on') for (var ev in attrs.on) e.addEventListener(ev, attrs.on[ev]);
      else if (k === 'class') e.className = attrs[k];
      else e.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function jsx(call) {
    return new Promise(function (resolve, reject) {
      cs.evalScript(call, function (res) {
        var s = String(res);
        if (s.indexOf('OK|') === 0) resolve(s.slice(3));
        else reject(new Error(s.indexOf('ERR|') === 0 ? s.slice(4) : 'Premiere: ' + s));
      });
    });
  }
  function q(s) { return JSON.stringify(s); }

  // ---------- toolkit worker (no AI libraries, starts fast)
  var worker = null, pending = null, onProgress = null;
  function startWorker() {
    var env = {}; for (var k in process.env) env[k] = process.env[k];
    env.PYTHONIOENCODING = 'utf-8';
    var child = cp.spawn(python, ['-u', path.join(root, 'py', 'ar_tools.py')], { env: env, windowsHide: true });
    var buf = '', err = ''; worker = child;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stderr.on('data', function (d) { err = (err + d).slice(-500); });
    child.stdin.on('error', function () {});
    child.stdout.on('data', function (d) {
      buf += d; var lines = buf.split('\n'); buf = lines.pop();
      lines.forEach(function (line) {
        var o; try { o = JSON.parse(line); } catch (e) { return; }
        if (o.type === 'progress') { if (onProgress) onProgress(o); }
        else if (o.type !== 'ready' && pending) { var p = pending; pending = null; if (o.type === 'error') p.reject(new Error(o.message)); else p.resolve(o); }
      });
    });
    function gone(why) { if (worker !== child) return; worker = null; if (pending) { var p = pending; pending = null; p.reject(new Error(why)); } }
    child.on('error', function (e) { gone('Python could not be started: ' + e.message); });
    child.on('close', function () { gone('Tool engine stopped: ' + err); });
  }
  function ask(r) {
    return new Promise(function (resolve, reject) {
      if (!worker) startWorker();
      pending = { resolve: resolve, reject: reject };
      worker.stdin.write(JSON.stringify(r) + '\n');
    });
  }
  window.addEventListener('beforeunload', function () { if (worker) worker.kill(); });

  // ---------- panel state
  var info = null;                         // from arInfo()
  function outdir() { return path.join(info && info.project ? path.dirname(info.project) : path.join(os.tmpdir()), 'ArekaNoir'); }
  function readInfo() {
    return jsx('arInfo()').then(function (s) {
      var f = s.split('\t'), all = (f[8] || '').split(';').filter(Boolean).map(function (c) {
        var a = c.split(',');
        return { kind: a[0], media: a[1], start: +a[2], end: +a[3], inSec: +a[4], outSec: +a[5], track: +a[6], name: a.slice(7).join(',') };
      });
      info = { W: +f[0], H: +f[1], fps: +f[2], head: +f[3], project: f[4], seq: f[5], vTracks: +f[6], aTracks: +f[7],
        clips: all.filter(function (c) { return c.kind === 'v'; }), aclips: all.filter(function (c) { return c.kind === 'a'; }) };
      return info;
    });
  }
  function selectedClip() {
    if (!info || info.clips.length !== 1) throw new Error('Select exactly one video clip in the timeline.');
    var c = info.clips[0];
    if (!c.media) throw new Error('This clip has no media file (text/graphic/nest).');
    return c;
  }
  function anySelected() {              // video or audio clip with media (beats, subtitles)
    var all = (info ? info.clips.concat(info.aclips) : []).filter(function (c) { return c.media; });
    if (all.length < 1) throw new Error('Select a clip (video or audio-only) in the timeline.');
    return all[0];
  }
  function audioTracks() {
    return jsx('arAudioTracks()').then(function (s) {
      return s.split('\n').filter(Boolean).map(function (ln) {
        var p = ln.split('#'), h = p[0].split('|');
        return { n: +h[0], name: h[1], muted: h[2] === '1', clips: (p[1] || '').split('@').filter(Boolean).map(function (r) {
          var a = r.split(','); return { media: a[0], start: +a[1], end: +a[2], inSec: +a[3], outSec: +a[4] };
        }) };
      });
    });
  }

  // ---------- a screen: status line + busy lock
  function screen(id) {
    var main = document.getElementById(id), state = { busy: false };
    var bar = h('progress', { hidden: '', 'aria-label': 'Progress' });
    var status = h('div', { class: 'status', role: 'status', 'aria-live': 'polite', text: 'Ready.' });
    main.appendChild(h('div', { class: 'statusbar' }, [bar, status]));
    var s = {
      main: main, root: main,
      say: function (m, kind) { status.textContent = m; status.className = 'status' + (kind ? ' ' + kind : ''); },
      run: function (label, task, usesPython) {
        if (state.busy) { s.say('Wait, something is still running.'); return; }
        state.busy = true; s.say(label); bar.hidden = false; bar.removeAttribute('value');
        onProgress = function (o) { if (o.n) { bar.max = o.n; bar.value = o.i; s.say(o.label + ' ' + Math.round(100 * o.i / o.n) + '%'); } else s.say(o.label + '...'); };
        return readInfo().then(task).then(function (m) { s.say(m, 'ok'); }, function (e) { s.say(e.message, 'err'); })
          .then(function () { state.busy = false; bar.hidden = true; onProgress = null; });
      }
    };
    return s;
  }

  // ---------- ui builders
  function field(label, input, out) {
    var id = 'tl-' + Math.random().toString(36).slice(2, 8);
    input.id = id;
    return h('div', { class: 'field' }, [h('label', { for: id, text: label }), input, out || h('span')]);
  }
  function slider(label, min, max, val, step, unit) {
    var i = h('input', { type: 'range', min: min, max: max, step: step || 1, value: val }), o = h('output', { text: String(val) + (unit || '') });
    i.addEventListener('input', function () { o.textContent = i.value + (unit || ''); });
    var r = { input: i, out: o, val: function () { return +i.value; }, set: function (v) { i.value = v; o.textContent = v + (unit || ''); } };
    r.row = field(label, i, o);
    return r;
  }
  function select(opts, val) {
    var s = h('select'); opts.forEach(function (o) { s.appendChild(h('option', { value: o[0], text: o[1] })); }); if (val !== undefined) s.value = val; return s;
  }
  function btn(text, fn, primary) { return h('button', { class: primary ? 'primary' : '', text: text, on: { click: fn } }); }
  function check(label, on) { var i = h('input', { type: 'checkbox' }); i.checked = !!on; return { input: i, row: h('label', { class: 'check' }, [i, ' ' + label]), val: function () { return i.checked; } }; }
  window.ArekaKit = { h:h, jsx:jsx, q:q, ask:ask, screen:screen, readInfo:readInfo, audioTracks:audioTracks, anySelected:anySelected, outdir:outdir, field:field, slider:slider, select:select, btn:btn, check:check, getInfo:function(){return info;}, fs:fs, path:path, cp:cp, os:os };
  var SVG = 'http://www.w3.org/2000/svg';
  function icon(d) {
    var s = document.createElementNS(SVG, 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
    d.split('|').forEach(function (p) { var e = document.createElementNS(SVG, 'path'); e.setAttribute('d', p); s.appendChild(e); });
    return s;
  }
  var IC = {
    v: 'M12 3v18|M8 7l4-4 4 4|M8 17l4 4 4-4', hz: 'M3 12h18|M7 8l-4 4 4 4|M17 8l4 4-4 4',
    hv: 'M12 3v18|M3 12h18|M9 6l3-3 3 3|M9 18l3 3 3-3|M6 9l-3 3 3 3|M18 9l3 3-3 3',
    scale: 'M5 5h14v14H5z|M9 9h6v6H9z', all: 'M12 3v18|M3 12h18|M5 5l14 14|M19 5L5 19', custom: 'M4 18c4-14 6 6 8-6s5 4 8-8',
    spin: 'M20 12a8 8 0 1 1-3-6.2|M20 4v5h-5', swing: 'M5 17l7-12 7 12|M8 19h8', flash: 'M13 2L4 14h7l-1 8 9-12h-7z',
    xb: 'M3 12h18|M14 7l5 5-5 5', yb: 'M12 3v18|M7 14l5 5 5-5', sb: 'M8 8h8v8H8z|M4 4h16v16H4z', so: 'M4 20L20 4|M12 4h8v8',
    none: 'M5 5h14v14H5z', null: 'M5 5h14v14H5z|M9 12h6|M12 9v6', adj: 'M4 7h16|M4 17h16|M9 4v6|M15 14v6', solid: 'M5 5h14v14H5z',
    bars: 'M3 6h18v2H3z|M3 16h18v2H3z', vig: 'M3 5h18v14H3z|M8 9h8v6H8z', thirds: 'M3 3h18v18H3z|M9 3v18|M15 3v18|M3 9h18|M3 15h18', grad: 'M4 4h16v16H4z|M4 12h16',
    pip: 'M3 5h18v14H3z|M13 12h6v5h-6z', grid: 'M4 4h7v7H4z|M13 4h7v7h-7z|M4 13h7v7H4z|M13 13h7v7h-7z',
    left: 'M5 3v18|M9 7h10v4H9z|M9 14h6v4H9z', right: 'M19 3v18|M5 7h10v4H5z|M9 14h6v4H9z', top: 'M3 5h18|M7 9v10h4V9z|M14 9v6h4V9z', bottom: 'M3 19h18|M7 5v10h4V5z|M14 9v6h4V9z',
    dh: 'M4 4v16|M20 4v16|M10 8h4v8h-4z', dv: 'M4 4h16|M4 20h16|M8 10h8v4H8z'
  };
  function tile(name, ic, fn, pressed) {
    var b = h('button', { class: 'tile', 'aria-label': name, title: name, on: { click: fn } }, [icon(IC[ic] || ic), h('span', { text: name })]);
    if (pressed !== undefined) b.setAttribute('aria-pressed', String(!!pressed));
    return b;
  }
  function choice(items, val, onchange) {          // exclusive tiles, like kerf's shake picker
    var box = h('div', { class: 'tiles' }), cur = val, btns = {};
    items.forEach(function (it) {
      btns[it[0]] = tile(it[1], it[2], function () {
        cur = it[0]; for (var k in btns) btns[k].setAttribute('aria-pressed', String(k === cur));
        if (onchange) onchange(cur);
      }, it[0] === val);
      box.appendChild(btns[it[0]]);
    });
    return { el: box, val: function () { return cur; } };
  }

  // =====================================================================  TOOLS (sub tabs)
  var T = screen('tl'), tools = {}, order = [], panes = {}, subs = {};
  (function () {
    var main = document.getElementById('tl'), bar = main.querySelector('.statusbar');
    var nav = h('nav', { class: 'sub', role: 'tablist', 'aria-label': 'Tool groups' });
    [['tools', 'Tools'], ['graphs', 'Graphs'], ['motion', 'Motion'], ['beats', 'Beats'], ['shakes', 'Shakes'], ['edit', 'Edit']].forEach(function (p) {
      var b = h('button', { role: 'tab', text: p[1], 'aria-selected': 'false', on: { click: function () { showSub(p[0]); } } });
      subs[p[0]] = b; nav.appendChild(b);
      panes[p[0]] = h('div', { class: 'pane', role: 'tabpanel', hidden: '' });
    });
    main.insertBefore(nav, bar);
    for (var k in panes) main.insertBefore(panes[k], bar);
    window.__showSub = showSub;
  })();
  function showSub(name) {
    for (var k in panes) { panes[k].hidden = k !== name; subs[k].setAttribute('aria-selected', String(k === name)); }
    try { localStorage.setItem('areka.sub', name); } catch (e) {}
  }
  function card(pane, id, title, body, wide) {
    var c = h('section', { class: 'card' + (wide ? ' wide' : ''), 'data-tool': id, 'data-pane': pane });
    var mv = h('span', { class: 'mv', hidden: '' }, [
      h('button', { 'aria-label': 'Move up', text: '▲', on: { click: function () { move(id, -1); } } }),
      h('button', { 'aria-label': 'Move down', text: '▼', on: { click: function () { move(id, 1); } } }),
      h('button', { 'aria-label': 'Hide', text: '✕', on: { click: function () { setHidden(id, true); } } })]);
    c.appendChild(h('h3', null, [h('span', { text: title }), mv]));
    body.forEach(function (b) { c.appendChild(b); });
    tools[id] = c; order.push(id); panes[pane].appendChild(c);
    return c;
  }
  function targetPicker() {               // Motion or Transform effect
    var s = select([['motion', 'Motion (built into clip)'], ['transform', 'Transform effect']], 'motion');
    return { row: field('Target', s), val: function () { return s.value; } };
  }
  function pivotPicker(label) {            // 3x3 dots: which point of the picture stays still
    var cur = 4, box = h('div', { class: 'dots', role: 'group', 'aria-label': label }), b = [];
    for (var i = 0; i < 9; i++) (function (i) {
      var d = h('button', { class: 'dot', 'aria-label': 'Point ' + (i + 1), 'aria-pressed': String(i === 4), on: { click: function () {
        cur = i; b.forEach(function (x, j) { x.setAttribute('aria-pressed', String(j === cur)); });
      } } }, [h('i')]);
      b.push(d); box.appendChild(d);
    })(i);
    return { el: box, val: function () { return [(cur % 3) / 2, Math.floor(cur / 3) / 2]; } };
  }

  // --- curve state, shared by every card that eases something
  var CV = { family: 'bezier', dir: 'inout', bez: [0.42, 0, 0.58, 1], amplitude: 1, period: 0.3, overshoot: 1 };
  function cvSpec() { return { family: CV.family, dir: CV.dir, bez: CV.bez, amplitude: CV.amplitude, period: CV.period, overshoot: CV.overshoot }; }
  function cvSamples(n) { return Easing.samples(cvSpec(), n); }
  var cvListeners = [];
  function cvChanged() { cvListeners.forEach(function (f) { f(); }); }
  function pulseShape(n, hold) {           // 1 -> 0 following the current curve, mirrored so "out" decays naturally
    var s = cvSamples(n), o = []; for (var i = 0; i <= n; i++) o.push(1 - s[i]); return o;
  }

  // ------------------------------------------------------------------ TOOLS pane
  card('tools', 'anchor', 'Anchor', [h('div', { class: 'hint', text: 'Select a clip, click a position. The picture does not move.' }), (function () {
    var box = h('div', { class: 'dots big' });
    for (var i = 0; i < 9; i++) (function (i) {
      box.appendChild(h('button', { class: 'dot', 'aria-label': 'Anchor position ' + (i + 1), on: { click: function () {
        T.run('Moving anchor...', function () { return jsx('arAnchor(' + (i % 3) / 2 + ',' + Math.floor(i / 3) / 2 + ')').then(function (n) { return n + ' clips: anchor moved, picture unchanged.'; }); });
      } } }, [h('i')]));
    })(i);
    return box;
  })()]);

  (function () {                            // Add layer: tiles act at once
    var color = h('input', { type: 'color', value: '#000000', 'aria-label': 'Color' }), color2 = h('input', { type: 'color', value: '#ffffff', 'aria-label': 'Color 2' });
    var op = slider('Opacity', 0, 100, 100, 1, '%'), dur = slider('Duration', 1, 60, 5, 1, ' s'), asp = slider('Bars aspect', 1.33, 2.76, 2.39, 0.01);
    function add(kind) {
      return function () {
        T.run('Creating layer...', function () {
          var d = dur.val();
          if (kind === 'adjustment') return jsx('arPlaceAdjustment(' + info.head + ',' + d + ')').then(function (t) { return 'Adjustment on V' + t + '.'; });
          return ask({ cmd: 'layer', kind: kind, width: info.W, height: info.H, color: color.value, color2: color2.value, opacity: op.val(), aspect: asp.val(), outdir: outdir() })
            .then(function (o) { return jsx('arPlace(' + q(o.file) + ',' + info.head + ',' + d + ',' + (info.clips[0] ? info.clips[0].track + 1 : 0) + ',true)'); })
            .then(function (t) { return 'Layer on V' + t + '.'; });
        });
      };
    }
    card('tools', 'layer', 'Add layer', [
      h('div', { class: 'tiles' }, [['Solid', 'solid', 'solid'], ['Adjustment', 'adj', 'adjustment'], ['Bars', 'bars', 'bars'], ['Vignette', 'vig', 'vignette'], ['Thirds', 'thirds', 'thirds'], ['Gradient', 'grad', 'gradient']]
        .map(function (x) { return tile(x[0], x[1], add(x[2])); })),
      h('div', { class: 'row2' }, [field('Color', color), field('Color 2', color2)]), op.row, dur.row, asp.row]);
  })();

  (function () {                            // Null, After Effects style
    var nullPos = null;
    function nullClip() {
      var c = info.clips[0]; if (!c) throw new Error('Select the Null clip in the timeline.'); return c;
    }
    card('tools', 'null', 'Null', [
      h('div', { class: 'hint', text: 'Null = a transparent control clip. Parent other clips to the Null, then animate the Null (Position/Scale/Rotation keyframes) and all its children follow. Premiere has no parenting, so the motion is "baked" into the children.' }),
      btn('1. Create Null at playhead', function () {
        T.run('Creating Null...', function () {
          var d = info.clips[0] ? info.clips[0].end - Math.max(info.head, info.clips[0].start) : 10;
          return ask({ cmd: 'layer', kind: 'null', width: info.W, height: info.H, outdir: outdir() })
            .then(function (o) { return jsx('arPlace(' + q(o.file) + ',' + info.head + ',' + Math.max(1, d) + ',' + (info.vTracks - 1) + ',true)'); })
            .then(function (t) { return 'Null on V' + t + '. Click the clip to name or animate it.'; });
        });
      }, true),
      btn('2. Parent selected clips to Null', function () {
        T.run('Applying parent...', function () {
          if (info.clips.length < 2) throw new Error('Select the Null AND its child clips (Ctrl+click). The clip on the topmost track is treated as the Null.');
          var cl = info.clips.slice().sort(function (a, b) { return b.track - a.track; }), n = cl[0], kids = cl.slice(1);
          nullPos = [n.track, n.start];
          return jsx('arNullParent(' + n.track + ',' + n.start + ',' + q(kids.map(function (k) { return k.track + ',' + k.start; }).join(';')) + ')')
            .then(function (c) { return c + ' clips parented to the Null on V' + (n.track + 1) + '.'; });
        });
      }),
      btn('3. Sync (bake Null motion)', function () {
        T.run('Baking motion...', function () {
          var n = nullPos || (info.clips[0] ? [info.clips[0].track, info.clips[0].start] : null);
          if (!n) throw new Error('Select the Null clip.');
          return jsx('arNullSync(' + n[0] + ',' + n[1] + ')').then(function (c) { return 'Null motion written to ' + c + ' clips. Edit the Null and Sync again if needed.'; });
        });
      }),
      btn('Release parent', function () {
        T.run('Releasing...', function () {
          var n = nullPos || (info.clips[0] ? [info.clips[0].track, info.clips[0].start] : null);
          if (!n) throw new Error('Select the Null clip.');
          return jsx('arNullRelease(' + n[0] + ',' + n[1] + ')').then(function (c) { return c + ' clips restored to their original position.'; });
        });
      })]);
  })();

  (function () {                            // Align & distribute
    var scale = slider('Scale (0 = fit)', 0, 100, 0, 1, '%'), mar = slider('Margin', 0, 20, 4, 1, '%');
    function go(mode) { return function () { T.run('Arranging...', function () { return jsx('arAlign(' + q(mode) + ',' + scale.val() + ',' + mar.val() + ')').then(function (n) { return n + ' clips arranged.'; }); }); }; }
    card('tools', 'align', 'Align', [h('div', { class: 'hint', text: 'Select several clips (ordered by start time).' }),
      h('div', { class: 'tiles' }, [['Left', 'left', 'left'], ['Right', 'right', 'right'], ['Top', 'top', 'top'], ['Bottom', 'bottom', 'bottom'], ['Distribute H', 'dh', 'dist_h'], ['Distribute V', 'dv', 'dist_v'], ['Grid', 'grid', 'grid'], ['PiP', 'pip', 'pip']]
        .map(function (x) { return tile(x[0], x[1], go(x[2])); })), scale.row, mar.row]);
  })();

  card('tools', 'quick', 'Quick mask', [h('div', { class: 'hint', text: 'Uses SAM 2 (click an object; more accurate than U²-Net). Works on video and images; the result is an alpha clip on the track above.' }),
    btn('Open MaskTracker', function () { window.ArekaShow('mask'); }, true)]);
  card('tools', 'sort', 'Project sorter', [h('div', { class: 'hint', text: 'Bin: Video, Audio, Images, Graphics, Captions, Sequences, Other.' }),
    btn('Tidy project', function () { T.run('Tidying...', function () { return jsx('arSort()').then(function (n) { return n + ' items moved to bins.'; }); }); }, true)]);
  card('tools', 'frame', 'Frame export', [btn('Save playhead frame to Desktop', function () {
    T.run('Saving frame...', function () {
      var f = path.join(os.homedir(), 'Desktop', (info.seq || 'frame').replace(/[^\w\- ]/g, '_') + ' ' + info.head.toFixed(2) + 's.png');
      return jsx('arFrame(' + q(f) + ')').then(function () { return 'Saved: ' + f; });
    });
  }, true)]);

  // ------------------------------------------------------------------ GRAPHS pane (easing library + bezier editor + presets)
  var keyedList = [];
  (function () {
    var main = h('canvas', { class: 'bezier', width: 320, height: 240, 'aria-label': 'Curve graph' }), g = main.getContext('2d'), drag = -1;
    var fam = h('div', { class: 'chips', role: 'group', 'aria-label': 'Easing family' }), dir = h('div', { class: 'seg', role: 'group', 'aria-label': 'Direction' });
    var amp = slider('Amplitude', 1, 3, 1, 0.05), per = slider('Period', 0.1, 1, 0.3, 0.01), ovs = slider('Overshoot', 0, 3, 1, 0.05);
    var extra = h('div', null, [amp.row, per.row, ovs.row]), thumbs = h('div', { class: 'thumbs' }), readout = h('div', { class: 'hint mono' });
    var BX = 30, BY = 25, BW = 260, BH = 190;                  // plot box inside the canvas (room for overshoot)
    function X(v) { return BX + v * BW; } function Y(v) { return BY + BH - v * BH; }
    function plot(c2, f, w, hgt, color, lw) {
      c2.beginPath(); for (var i = 0; i <= 80; i++) { var x = i / 80, y = f(x); c2[i ? 'lineTo' : 'moveTo'](4 + x * (w - 8), hgt - 4 - (y * 0.62 + 0.19) * (hgt - 8)); }
      c2.strokeStyle = color; c2.lineWidth = lw; c2.stroke();
    }
    function draw() {
      var f = Easing.make(cvSpec());
      g.clearRect(0, 0, 320, 240); g.strokeStyle = '#2A2A2E'; g.lineWidth = 1;
      for (var i = 0; i <= 4; i++) { g.beginPath(); g.moveTo(X(i / 4), Y(0)); g.lineTo(X(i / 4), Y(1)); g.moveTo(X(0), Y(i / 4)); g.lineTo(X(1), Y(i / 4)); g.stroke(); }
      g.strokeStyle = '#6B6A70'; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(X(0), Y(0)); g.lineTo(X(1), Y(1)); g.stroke(); g.setLineDash([]);
      g.strokeStyle = '#6E9BF0'; g.lineWidth = 3; g.beginPath();
      for (i = 0; i <= 120; i++) { var x = i / 120, y = Math.max(-0.3, Math.min(1.5, f(x))); g[i ? 'lineTo' : 'moveTo'](X(x), Y(y)); } g.stroke();
      if (CV.family === 'bezier') {
        var b = CV.bez; g.strokeStyle = '#6B6A70'; g.lineWidth = 1; g.beginPath(); g.moveTo(X(0), Y(0)); g.lineTo(X(b[0]), Y(b[1])); g.moveTo(X(1), Y(1)); g.lineTo(X(b[2]), Y(b[3])); g.stroke();
        [[b[0], b[1]], [b[2], b[3]]].forEach(function (d) { g.beginPath(); g.arc(X(d[0]), Y(d[1]), 7, 0, 6.3); g.fillStyle = '#2D6BE2'; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke(); });
      }
      readout.textContent = CV.family === 'bezier' ? 'cubic-bezier(' + CV.bez.map(function (v) { return v.toFixed(2); }).join(', ') + ')' : Easing.LABEL[CV.family] + ' ' + CV.dir;
    }
    function pos(e) { var r = main.getBoundingClientRect(); return [((e.clientX - r.left) / r.width * 320 - BX) / BW, 1 - ((e.clientY - r.top) / r.height * 240 - BY) / BH]; }
    main.addEventListener('pointerdown', function (e) {
      if (CV.family !== 'bezier') return;
      var m = pos(e), d0 = Math.hypot(m[0] - CV.bez[0], m[1] - CV.bez[1]), d1 = Math.hypot(m[0] - CV.bez[2], m[1] - CV.bez[3]);
      drag = d0 < d1 ? 0 : 2; main.setPointerCapture(e.pointerId); mv(e);
    });
    function mv(e) { if (drag < 0) return; var m = pos(e); CV.bez[drag] = Math.max(0, Math.min(1, m[0])); CV.bez[drag + 1] = Math.max(-1, Math.min(2, m[1])); draw(); drawThumbs(); cvChanged(); }
    main.addEventListener('pointermove', mv); main.addEventListener('pointerup', function () { drag = -1; });
    function sync() {
      Array.prototype.forEach.call(fam.children, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-f') === CV.family)); });
      Array.prototype.forEach.call(dir.children, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-d') === CV.dir)); b.disabled = CV.family === 'bezier'; });
      extra.hidden = !(CV.family === 'elastic' || CV.family === 'back'); amp.row.hidden = CV.family !== 'elastic'; per.row.hidden = CV.family !== 'elastic'; ovs.row.hidden = CV.family !== 'back';
      amp.set(CV.amplitude); per.set(CV.period); ovs.set(CV.overshoot); draw();
    }
    function pick(f, d) { CV.family = f; if (d) CV.dir = d; sync(); drawThumbs(); cvChanged(); }
    Easing.FAMILIES.forEach(function (f) { fam.appendChild(h('button', { class: 'chip', 'data-f': f, text: Easing.LABEL[f], on: { click: function () { pick(f); } } })); });
    [['in', 'In'], ['out', 'Out'], ['inout', 'In-Out']].forEach(function (d) { dir.appendChild(h('button', { 'data-d': d[0], text: d[1], on: { click: function () { CV.dir = d[0]; sync(); drawThumbs(); cvChanged(); } } })); });
    [[amp, 'amplitude'], [per, 'period'], [ovs, 'overshoot']].forEach(function (p) { p[0].input.addEventListener('input', function () { CV[p[1]] = p[0].val(); draw(); drawThumbs(); cvChanged(); }); });
    function drawThumbs() {                // the whole library at a glance, like Easify's grid
      thumbs.textContent = '';
      Easing.FAMILIES.filter(function (f) { return f !== 'bezier'; }).forEach(function (f) {
        ['in', 'out', 'inout'].forEach(function (d) {
          var c = h('canvas', { width: 64, height: 44 }), c2 = c.getContext('2d'), sel = CV.family === f && CV.dir === d;
          plot(c2, Easing.make({ family: f, dir: d, amplitude: CV.amplitude, period: CV.period, overshoot: CV.overshoot }), 64, 44, sel ? '#6E9BF0' : '#8d8c93', sel ? 2.5 : 1.5);
          var b = h('button', { class: 'th', 'aria-label': Easing.LABEL[f] + ' ' + d, 'aria-pressed': String(sel), on: { click: function () { pick(f, d); } } }, [c, h('span', { text: Easing.LABEL[f] + (d === 'in' ? 'In' : d === 'out' ? 'Out' : 'InOut') })]);
          thumbs.appendChild(b);
        });
      });
    }
    // presets (built in + the user's own)
    var KEY = 'areka.curves', pname = h('input', { type: 'text', placeholder: 'Your preset name' }), plist = h('div', { class: 'chips' });
    var BUILT = [['Ease', { family: 'bezier', bez: [0.25, 0.1, 0.25, 1] }], ['Snappy', { family: 'bezier', bez: [0.2, 0.9, 0.1, 1] }], ['Whip', { family: 'bezier', bez: [0.9, 0, 0.1, 1] }], ['Pop', { family: 'back', dir: 'out', overshoot: 1.2 }], ['Wobble', { family: 'elastic', dir: 'out', amplitude: 1, period: 0.35 }], ['Drop', { family: 'bounce', dir: 'out' }]];
    function load() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } }
    function store(o) { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) {} }
    function apply(sp) { for (var k in sp) CV[k] = sp[k]; if (sp.bez) CV.bez = sp.bez.slice(); pick(CV.family, CV.dir); }
    function renderPresets() {
      plist.textContent = '';
      BUILT.forEach(function (p) { plist.appendChild(h('button', { class: 'chip', text: p[0], on: { click: function () { apply(p[1]); } } })); });
      var u = load();
      Object.keys(u).forEach(function (n) {
        plist.appendChild(h('button', { class: 'chip user', text: n, title: 'Click: apply. Shift+click: delete.', on: { click: function (e) { if (e.shiftKey) { var a = load(); delete a[n]; store(a); renderPresets(); } else apply(u[n]); } } }));
      });
    }
    window.__curveApi = { spec: cvSpec };
    card('graphs', 'curve', 'Curve', [main, readout, fam, dir, extra, thumbs,
      h('div', { class: 'hint', text: 'Custom presets: set the curve, name it, then Save. Shift+click a custom preset to delete it.' }), plist, field('Name', pname),
      btn('Save this curve as a preset', function () {
        var n = pname.value.trim(); if (!n) { T.say('Enter a preset name first.', 'err'); return; }
        var u = load(); u[n] = JSON.parse(JSON.stringify(cvSpec())); store(u); renderPresets(); T.say('Preset "' + n + '" saved.', 'ok');
      })], true);
    pick('bezier', 'inout'); renderPresets();
  })();

  (function () {                            // ease any animated property, anywhere
    var box = h('div', { class: 'keyed' }), scope = select([['around', 'Segment around playhead'], ['all', 'All keyframe segments']], 'around');
    function render() {
      box.textContent = '';
      if (!keyedList.length) { box.appendChild(h('div', { class: 'hint', text: 'Not loaded yet. Click "Load animated properties".' })); return; }
      keyedList.forEach(function (k, i) {
        var cb = h('input', { type: 'checkbox' }); cb.checked = k.on; cb.addEventListener('change', function () { k.on = cb.checked; });
        box.appendChild(h('label', { class: 'check' }, [cb, h('span', { text: k.comp + ' › ' + k.prop + ' (' + k.n + ' keys)' })]));
      });
    }
    function loadKeyed() {
      return jsx('arListKeyed()').then(function (s) {
        keyedList = s.split('\n').filter(Boolean).map(function (ln) { var a = ln.split('|'); return { ci: +a[0], pi: +a[1], comp: a[2], prop: a[3], n: +a[4], on: a[2] === 'Motion' || true }; });
        render(); return keyedList.length + ' animated properties.';
      });
    }
    render();
    card('graphs', 'ease', 'Ease keyframes', [
      h('div', { class: 'hint', text: 'Works on keyframes in Motion, Opacity, Transform or any effect. Put the playhead between two keyframes, then click Ease.' }),
      btn('Load animated properties', function () { T.run('Reading keyframes...', loadKeyed); }), box, field('Scope', scope),
      btn('Ease selected keyframes', function () {
        T.run('Easing keyframes...', function () {
          var go = function () {
            var chosen = keyedList.filter(function (k) { return k.on; });
            if (!chosen.length) throw new Error('No animated properties.');
            var c = selectedClip();
            return jsx('arEaseParams(' + q(chosen.map(function (k) { return k.ci + ',' + k.pi; }).join(';')) + ',' + q(cvSamples(32).map(function (v) { return v.toFixed(5); }).join(',')) + ',' + q(scope.value) + ',' + (info.head - 0) + ')')
              .then(function (n) { return n + ' properties eased. Repeating on the same segment does not stack.'; });
          };
          return keyedList.length ? go() : loadKeyed().then(go);
        });
      }, true)]);
  })();

  (function () {                            // speed ramp with the shared curve
    var mn = slider('Slowest', 5, 400, 30, 1, '%'), mx = slider('Fastest', 20, 800, 300, 1, '%');
    var sp = select([['speedramp', 'Speed ramp (fast-slow-fast)'], ['ease_in_out', 'Slow at the edges, fast in the middle'], ['ease_in', 'Speeding up'], ['ease_out', 'Slowing down'], ['custom', 'Use the curve above']], 'speedramp');
    var rep = check('Replace original clip (do not stack on the track above)', true);
    card('graphs', 'ramp', 'Speed ramp', [h('div', { class: 'hint', text: 'The clip is re-rendered with changing speed. The clip audio is not rendered.' }), field('Type', sp), mn.row, mx.row, rep.row,
      btn('Ramp selected clip', function () {
        T.run('Rendering speed ramp...', function () {
          var c = selectedClip();
          var spec = sp.value === 'custom' ? cvSamples(64) : sp.value === 'speedramp' ? 'ease_in_out' : sp.value;
          return ask({ cmd: 'ramp', video: c.media, start: c.inSec, dur: c.outSec - c.inSec, preset: sp.value, curve: spec, min: mn.val(), max: mx.val(), fps: info.fps, outdir: outdir() })
            .then(function (o) { return place(o.file, c, o.duration, rep.val()).then(function (m) { return m + ' (' + o.duration.toFixed(2) + ' s).'; }); });
        });
      }, true)]);
  })();
  // put a rendered clip back: replace the original or stack it above
  function place(file, c, dur, replace) {
    var call = replace ? 'arReplace(' + q(file) + ',' + c.track + ',' + c.start + ',false)' : 'arPlace(' + q(file) + ',' + c.start + ',' + dur + ',' + (c.track + 1) + ',false)';
    return jsx(call).then(function (r) { var p = r.split('|'); return (replace ? 'Original clip replaced on V' : 'Result on V') + p[0] + (p[1] ? ' (animated Motion was not copied)' : '') + '.'; });
  }

  // ------------------------------------------------------------------ MOTION pane
  (function () {                            // zoom around a chosen point
    var dir = select([['in', 'Zoom in'], ['out', 'Zoom out'], ['inout', 'In then out']], 'in'), amt = slider('Amount', 101, 400, 120, 1, '%'), dur = slider('Duration', 0.1, 4, 0.6, 0.05, ' s');
    var at = select([['playhead', 'Start at playhead'], ['start', 'Clip start'], ['end', 'End at clip end']], 'playhead'), tg = targetPicker(), pv = pivotPicker('Zoom to point');
    card('motion', 'zoom', 'Zoom', [h('div', { class: 'hint', text: 'The chosen point becomes the zoom center (not just the middle). Easing follows the curve in the Graphs tab.' }), h('div', { class: 'row2' }, [pv.el, h('div', null, [field('Direction', dir), field('Position', at)])]), amt.row, dur.row, tg.row,
      btn('Apply zoom', function () {
        T.run('Writing zoom keyframes...', function () {
          var c = selectedClip(), d = Math.min(dur.val(), c.end - c.start), t0 = at.value === 'start' ? c.start : at.value === 'end' ? c.end - d : Math.max(c.start, Math.min(info.head, c.end - d));
          var v = cvSamples(12), rows = [], b = amt.val(), N = 12;
          function leg(from, to, start, len) { for (var i = 0; i <= N; i++) rows.push([start + len * i / N, 0, 0, 0, from + (to - from) * v[i]]); }
          if (dir.value === 'inout') { leg(100, b, t0, d / 2); leg(b, 100, t0 + d / 2, d / 2); } else if (dir.value === 'in') leg(100, b, t0, d); else leg(b, 100, t0, d);
          var pvt = pv.val();
          return jsx('arWriteKeys(' + q(rows.map(function (r) { return r.map(function (x) { return x.toFixed(4); }).join(','); }).join(';')) + ',0,0,1,' + q(tg.val()) + ',' + pvt[0] + ',' + pvt[1] + ',0)')
            .then(function (n) { return n + ' Scale keyframes (' + (tg.val() === 'transform' ? 'Transform' : 'Motion') + ').'; });
        });
      }, true)]);
  })();
  (function () {
    var sm = slider('Smoothness', 5, 100, 50, 1, '%'), rep = check('Replace original clip', true);
    card('motion', 'stab', 'Stabilizer', [sm.row, rep.row, btn('Stabilize selected clip', function () {
      T.run('Stabilizing (2 passes)...', function () {
        var c = selectedClip();
        return ask({ cmd: 'stabilize', video: c.media, start: c.inSec, dur: c.outSec - c.inSec, smooth: sm.val(), outdir: outdir() })
          .then(function (o) { return place(o.file, c, c.end - c.start, rep.val()).then(function (m) { return m + ' Method: ' + o.method + '.'; }); });
      });
    }, true)]);
  })();

  // ------------------------------------------------------------------ BEATS pane: detect, markers, beat effects
  var lastBeats = null;
  function trackBeats(tr) {                  // sequence-time beats from every clip on an audio track
    var chain = Promise.resolve([]);
    tr.clips.forEach(function (c) {
      chain = chain.then(function (acc) {
        return ask({ cmd: 'beats', audio: c.media, start: c.inSec, dur: c.outSec - c.inSec }).then(function (o) { return acc.concat(o.times.map(function (t) { return t + c.start; })).concat([]); });
      });
    });
    return chain;
  }
  var beatSource = null;
  function getBeats(force) {
    if (lastBeats && !force) return Promise.resolve(lastBeats);
    var v = beatSource.sel.value;
    if (v === 'sel') {
      var c = anySelected();
      return ask({ cmd: 'beats', audio: c.media, start: c.inSec, dur: c.outSec - c.inSec }).then(function (o) { lastBeats = { times: o.times.map(function (t) { return t + c.start; }), bpm: o.bpm }; return lastBeats; });
    }
    if (v === 'file') {
      if (!beatSource.file.value.trim()) throw new Error('Choose a song file first.');
      return ask({ cmd: 'beats', audio: beatSource.file.value.trim() }).then(function (o) { lastBeats = { times: o.times, bpm: o.bpm }; return lastBeats; });
    }
    var tr = beatSource.tracks[+v.slice(1)];
    return trackBeats(tr).then(function (ts) { ts.sort(function (a, b) { return a - b; }); lastBeats = { times: ts, bpm: 0 }; return lastBeats; });
  }
  (function () {
    var sel = select([['sel', 'Selected clip (video or audio-only)'], ['file', 'Song file...']], 'sel'), file = h('input', { type: 'text', placeholder: 'Song path' });
    var every = slider('Every N beats', 1, 16, 1), off = slider('Offset', -0.5, 0.5, 0, 0.01, ' s');
    beatSource = { sel: sel, file: file, tracks: [] };
    function refreshTracks() {
      return audioTracks().then(function (list) {
        var keep = sel.value; beatSource.tracks = list.filter(function (t) { return t.clips.length; });
        while (sel.options.length > 2) sel.remove(2);
        beatSource.tracks.forEach(function (t, i) { sel.appendChild(h('option', { value: 'a' + i, text: 'Audio ' + t.n + ' (' + t.clips.length + ' clips)' })); });
        sel.value = Array.prototype.some.call(sel.options, function (o) { return o.value === keep; }) ? keep : 'sel';
      }).catch(function () {});
    }
    window.__refreshBeatTracks = refreshTracks;
    var info2 = h('div', { class: 'hint' });
    card('beats', 'beats', 'Beat markers', [h('div', { class: 'hint', text: 'Works from an audio-only clip (no picture), or from all clips on an audio track.' }), field('Source', sel), field('File', file),
      btn('Choose file...', function () { var r = window.cep.fs.showOpenDialog(false, false, 'Choose song', '', ['mp3', 'wav', 'm4a', 'aac', 'flac']); if (r.data && r.data.length) { file.value = r.data[0]; sel.value = 'file'; } }),
      every.row, off.row, info2,
      btn('Detect & add markers', function () {
        T.run('Detecting tempo...', function () {
          lastBeats = null;
          return getBeats(true).then(function (b) {
            var ts = b.times.filter(function (t, i) { return i % every.val() === 0; });
            info2.textContent = (b.bpm ? b.bpm + ' BPM, ' : '') + b.times.length + ' beats detected (also used by the beat effects and Shake).';
            return jsx('arMarkers(' + q(ts.join(',')) + ',"Beat",' + off.val() + ')').then(function (n) { return (b.bpm ? b.bpm + ' BPM, ' : '') + n + ' markers.'; });
          });
        });
      }, true),
      btn('Clear Beat markers', function () { T.run('Clearing...', function () { return jsx('arClearMarkers("Beat")').then(function (n) { return n + ' markers cleared.'; }); }); })]);
  })();

  (function () {                            // beat effects: keyframes on each beat
    var fx = choice([['scale', 'Scale beat', 'sb'], ['xb', 'X beat', 'xb'], ['yb', 'Y beat', 'yb'], ['swing', 'Swing', 'swing'], ['spin', 'Spin', 'spin'], ['over', 'Scale over', 'so'], ['flash', 'Flash', 'flash']], 'scale');
    var amt = slider('Strength', 1, 60, 12, 1), every = slider('Every N beats', 1, 8, 1), rel = slider('Decay', 0.1, 1, 0.6, 0.05, ' x beat'), tg = targetPicker();
    var hint = h('div', { class: 'hint', text: 'Pulses on every beat. The decay shape follows the curve in the Graphs tab (Out/Elastic/Bounce suit beat hits).' });
    card('beats', 'pulse', 'Auto beat effects', [hint, fx.el, amt.row, every.row, rel.row, tg.row,
      btn('Apply to selected clip', function () {
        T.run('Writing beat effects...', function () {
          var c = selectedClip(), kind = fx.val(), k = Math.min(info.W, info.H) / 1080;
          return getBeats(false).then(function (b) {
            var bt = b.times.filter(function (t) { return t >= c.start - 0.01 && t < c.end; }).filter(function (t, i) { return i % every.val() === 0; });
            if (bt.length < 2) throw new Error('No beats within this clip. Detect them first in the Beat markers card.');
            if (kind === 'flash') {
              return ask({ cmd: 'shake', video: c.media, start: c.inSec, dur: c.outSec - c.inSec, events: bt.map(function (t) { return [t - c.start, t - c.start + 0.12]; }), axis: 'hv', amplitude: 0, rotation: 0, frequency: 10, decay: 0.5, zoom: 100, flash: amt.val() * 2, chromatic: 0, outdir: outdir() })
                .then(function (o) { return place(o.file, c, c.end - c.start, true).then(function (m) { return 'Flash on ' + bt.length + ' beats. ' + m; }); });
            }
            var N = bt.length > 120 ? 4 : 7, shape = pulseShape(N), rows = [], A = amt.val(), sgn = 1, spin = 0, f1 = 1 / info.fps;
            bt.forEach(function (t, bi) {
              var next = bt[bi + 1] || (t + 0.5), len = Math.min(next - t, 0.5 + 1) * rel.val() / 0.6 * 0.6 + 0.0; len = Math.max(0.08, Math.min(next - t - f1, (next - t) * rel.val() * 1.6));
              sgn = -sgn;
              if (kind === 'spin') spin += 90;
              for (var i = 0; i <= N; i++) {
                var tt = t + len * i / N, p = kind === 'spin' ? 0 : shape[i], dx = 0, dy = 0, r = 0, s = 100;
                if (kind === 'scale') s = 100 + A * p;
                if (kind === 'xb') dx = A * 4 * k * p * sgn;
                if (kind === 'yb') dy = A * 4 * k * p;
                if (kind === 'swing') r = A / 4 * p * sgn;
                if (kind === 'over') s = 100 + A * (1 - p) * 0.5;
                if (kind === 'spin') { var e = cvSamples(N)[i]; r = spin - 90 + 90 * e; }
                rows.push([tt, dx, dy, r, s]);
              }
            });
            var flags = { scale: [0, 0, 1], xb: [1, 0, 0], yb: [1, 0, 0], swing: [0, 1, 0], spin: [0, 1, 0], over: [0, 0, 1] }[kind];
            var chunks = [], size = 250; for (var i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
            var chain = Promise.resolve(0);
            chunks.forEach(function (ch, ci) {
              chain = chain.then(function (acc) {
                var data = ch.map(function (r) { return r.map(function (x) { return x.toFixed(4); }).join(','); }).join(';');
                return jsx('arWriteKeys(' + q(data) + ',' + flags.join(',') + ',' + q(tg.val()) + ',-1,-1,' + (ci ? 1 : 0) + ')').then(function (n) { return acc + (+n); });
              });
            });
            return chain.then(function (n) { return bt.length + ' beats, ' + n + ' keyframes (' + (tg.val() === 'transform' ? 'Transform' : 'Motion') + ').'; });
          });
        });
      }, true)]);
  })();

  // ------------------------------------------------------------------ SHAKES pane
  (function () {
    var axis = choice([['hv', 'HV', 'hv'], ['vertical', 'Vertical', 'v'], ['horizontal', 'Horizontal', 'hz'], ['scale', 'Scale', 'scale'], ['all', 'All', 'all'], ['custom', 'Custom', 'custom']], 'hv');
    var on = select([['playhead', 'At playhead'], ['cuts', 'At every cut'], ['beats', 'At every beat'], ['whole', 'Whole clip']], 'playhead');
    var out = select([['keyframes', 'Keyframes (editable)'], ['render', 'Render (flash + RGB split)']], 'keyframes'), tg = targetPicker();
    var amp = slider('Amplitude px', 2, 120, 28), rot = slider('Rotation °', 0, 8, 1.5, 0.1), frq = slider('Frequency Hz', 2, 24, 11), dur = slider('Duration s', 0.1, 2, 0.45, 0.05),
      dec = slider('Decay', 0, 1, 0.7, 0.05), zoom = slider('Overscan %', 100, 130, 108), fl = slider('Flash %', 0, 100, 0), chr = slider('RGB split px', 0, 20, 0);
    var pv = h('canvas', { width: 300, height: 110, 'aria-label': 'Shake preview', class: 'preview' }), pg = pv.getContext('2d'), t0 = performance.now();
    function phases(seed) { var r = seed, a = []; for (var i = 0; i < 8; i++) { r = (r * 9301 + 49297) % 233280; a.push(r / 233280 * 6.28); } return a; }
    function offs(t, a, b, ph) {
      if (t < a || t > b) return [0, 0, 0];
      var env = (b - a) > 5 ? 1 : Math.pow(1 - (t - a) / (b - a), 1 + 3 * dec.val()), f = frq.val(), w = 2 * Math.PI * f * t;
      function n(k) { return (Math.sin(w + ph[k]) + 0.5 * Math.sin(1.7 * w + ph[k + 3])) / 1.5; }
      var ax = axis.val(), mx = ax === 'vertical' || ax === 'scale' ? 0 : 1, my = ax === 'horizontal' || ax === 'scale' ? 0 : 1, mr = ax === 'all' || ax === 'custom' ? 1 : 0;
      return [amp.val() * env * n(0) * mx, amp.val() * env * n(1) * my, rot.val() * env * n(2) * mr];
    }
    (function loop() {
      var t = ((performance.now() - t0) / 1000) % (dur.val() + 0.6), o = offs(t, 0.2, 0.2 + dur.val(), phases(7)), k = 110 / 1080 * 2;
      pg.fillStyle = '#000'; pg.fillRect(0, 0, 300, 110); pg.save(); pg.translate(150 + o[0] * k, 55 + o[1] * k); pg.rotate(o[2] * Math.PI / 180);
      pg.fillStyle = '#2D6BE2'; pg.fillRect(-48, -28, 96, 56); pg.fillStyle = '#D7E5FF'; pg.fillRect(-48, -28, 48, 56); pg.restore();
      if (!document.getElementById('tl').hidden && !panes.shakes.hidden) requestAnimationFrame(loop); else setTimeout(loop, 400);
    })();
    function events() {
      var c = info.clips[0], d = dur.val();
      if (on.value === 'whole') return Promise.resolve([[c.start, c.end]]);
      if (on.value === 'playhead') return Promise.resolve([[info.head, Math.min(info.head + d, c.end)]]);
      if (on.value === 'cuts') return jsx('arCuts()').then(function (s) { return s.split(',').filter(Boolean).map(Number).filter(function (t) { return t > c.start - 0.01 && t < c.end; }).map(function (t) { return [t, Math.min(t + d, c.end)]; }); });
      return getBeats(false).then(function (b) { return b.times.filter(function (t) { return t >= c.start && t < c.end; }).map(function (t) { return [t, Math.min(t + d, c.end)]; }); });
    }
    card('shakes', 'shake', 'Camera shake', [axis.el, pv, field('When', on), field('Output', out), tg.row, amp.row, rot.row, frq.row, dur.row, dec.row, zoom.row, fl.row, chr.row,
      btn('Apply shake', function () {
        T.run('Preparing shake...', function () {
          var c = selectedClip();
          return events().then(function (ev) {
            if (!ev.length) throw new Error('No shake points in this clip.');
            if (out.value === 'render') {
              return ask({ cmd: 'shake', video: c.media, start: c.inSec, dur: c.outSec - c.inSec, events: ev.map(function (e) { return [e[0] - c.start, e[1] - c.start]; }), axis: axis.val(), amplitude: amp.val(), rotation: rot.val(), frequency: frq.val(), decay: dec.val(), zoom: zoom.val(), flash: fl.val(), chromatic: chr.val(), outdir: outdir() })
                .then(function (o) { return place(o.file, c, c.end - c.start, true); });
            }
            var rows = [], step = Math.max(1 / info.fps, 1 / (2 * frq.val())), f1 = 1 / info.fps, z = zoom.val(), k = Math.min(info.W, info.H) / 1080, ax = axis.val();
            ev.forEach(function (e, i) {
              var ph = phases(7 + i * 13), a = e[0], b = e[1];
              rows.push([Math.max(c.start, a - f1), 0, 0, 0, 100]);
              for (var t = a; t <= b + step / 2; t += step) {
                var o = offs(t, a, b, ph), s = z;
                if (ax === 'scale' || ax === 'all') s += amp.val() / 4 * Math.pow(1 - (t - a) / (b - a || 1), 1 + 3 * dec.val()) * Math.sin(2 * Math.PI * frq.val() * t + ph[5]);
                rows.push([t, o[0] * k, o[1] * k, o[2], s]);
              }
              rows.push([Math.min(c.end, b + f1), 0, 0, 0, 100]);
            });
            var data = rows.map(function (r) { return r.map(function (v) { return v.toFixed(4); }).join(','); }).join(';');
            return jsx('arWriteKeys(' + q(data) + ',' + (ax === 'scale' ? 0 : 1) + ',' + (ax === 'all' || ax === 'custom' ? 1 : 0) + ',1,' + q(tg.val()) + ',-1,-1,0)')
              .then(function (n) { return ev.length + ' shakes, ' + n + ' keyframes (' + (tg.val() === 'transform' ? 'Transform' : 'Motion') + ').'; });
          });
        });
      }, true)]);
  })();

  // ------------------------------------------------------------------ EDIT pane: FX presets
  (function () {
    var key = 'areka.fx', list = h('select', { 'aria-label': 'Saved presets' }), name = h('input', { type: 'text', placeholder: 'Preset name' });
    function all() { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; } }
    function fill() { var a = all(); list.textContent = ''; Object.keys(a).forEach(function (k) { list.appendChild(h('option', { value: k, text: k })); }); }
    fill();
    card('edit', 'fx', 'FX presets', [h('div', { class: 'hint', text: 'Copy an effect stack (values + keyframes, without Motion/Opacity) and paste it onto other clips.' }), field('Name', name),
      btn('Copy effects of selected clip', function () {
        T.run('Reading effects...', function () {
          return jsx('arFxCopy()').then(function (s) {
            var n = name.value.trim() || ('preset ' + (Object.keys(all()).length + 1)), a = all(); a[n] = s;
            try { localStorage.setItem(key, JSON.stringify(a)); } catch (e) { throw new Error('Could not save the preset.'); }
            fill(); list.value = n; return 'Preset "' + n + '" saved.';
          });
        });
      }, true), field('Choose', list),
      btn('Paste onto selected clip', function () {
        T.run('Pasting effects...', function () { var s = all()[list.value]; if (!s) throw new Error('No presets yet.'); return jsx('arFxApply(' + q(s) + ')').then(function (n) { return 'Effects pasted onto ' + n + ' clips.'; }); });
      }),
      btn('Delete preset', function () { var a = all(); delete a[list.value]; try { localStorage.setItem(key, JSON.stringify(a)); } catch (e) {} fill(); })]);
    var box = h('div'), editing = false, toggle;
    function lkey() { return 'areka.layout.' + (info && info.project ? info.project : 'default'); }
    function load() { try { return JSON.parse(localStorage.getItem(lkey())) || { order: [], hidden: [] }; } catch (e) { return { order: [], hidden: [] }; } }
    window.__layout = { load: load, save: function (l) { try { localStorage.setItem(lkey(), JSON.stringify(l)); } catch (e) {} } };
    function renderHidden() {
      box.textContent = ''; var l = load();
      if (!l.hidden.length) { box.appendChild(h('div', { class: 'hint', text: 'All cards are visible. Use ▲ ▼ ✕ in the card title.' })); return; }
      l.hidden.forEach(function (id) { box.appendChild(btn('Show: ' + tools[id].querySelector('h3 span').textContent, function () { setHidden(id, false); })); });
    }
    window.__renderHidden = renderHidden;
    toggle = btn('Edit layout', function () {
      editing = !editing; toggle.setAttribute('aria-pressed', String(editing));
      Array.prototype.forEach.call(document.querySelectorAll('#tl .mv'), function (m) { m.hidden = !editing; }); renderHidden();
    });
    toggle.setAttribute('aria-pressed', 'false');
    card('edit', 'layout', 'Layout', [h('div', { class: 'hint', text: 'Hide and reorder cards; saved per project.' }), toggle, box]);
  })();
  function applyLayout() {
    var l = window.__layout.load();
    var ids = l.order.filter(function (i) { return tools[i]; }).concat(order.filter(function (i) { return l.order.indexOf(i) < 0; }));
    ids.forEach(function (id) { var c = tools[id]; panes[c.getAttribute('data-pane')].appendChild(c); c.hidden = l.hidden.indexOf(id) >= 0 && id !== 'layout'; });
    order = ids;
  }
  function move(id, d) {
    var l = window.__layout.load(), cur = order.slice(), i = cur.indexOf(id), j = i + d;
    if (j < 0 || j >= cur.length) return;
    cur.splice(i, 1); cur.splice(j, 0, id); l.order = cur; window.__layout.save(l); applyLayout();
  }
  function setHidden(id, hide) {
    var l = window.__layout.load(), i = l.hidden.indexOf(id);
    if (hide && i < 0 && id !== 'layout') l.hidden.push(id);
    if (!hide && i >= 0) l.hidden.splice(i, 1);
    window.__layout.save(l); applyLayout(); window.__renderHidden();
  }
  var first = 'tools';
  try { first = localStorage.getItem('areka.sub') || first; } catch (e) {}
  showSub(panes[first] ? first : 'tools'); applyLayout();
  document.getElementById('swTools').addEventListener('click', function () { readInfo().then(applyLayout, function () {}); if (window.__refreshBeatTracks) window.__refreshBeatTracks(); });

  // =====================================================================  SEPARATE + PASTE (no permission prompt)
  (function () {
    var S = screen('sp'), main = S.main, bar = main.querySelector('.statusbar'), src = null, parts = [], keep = [];
    var quality = select([['512', 'Fast'], ['768', 'Balanced'], ['1024', 'Detailed (slower)']], '768');
    var maxl = slider('Max layers', 3, 30, 14), mina = slider('Smallest part %', 0.1, 5, 0.3, 0.1), grid = h('div', { class: 'layers' });
    var label = h('div', { class: 'hint', text: 'No image yet.' });
    function setSource(p, why) { src = { path: p }; label.textContent = why + ': ' + path.basename(p); }
    function imgData(p) { return 'data:image/png;base64,' + fs.readFileSync(p).toString('base64'); }
    var paste = h('div', { class: 'drop', tabindex: '0', text: 'Copy an image anywhere, then click "Paste" or press Ctrl+V in this panel. No permission prompt; it goes straight into the timeline.' });
    function saveBlob(blob, ext) {
      return blob.arrayBuffer().then(function (ab) {
        var d = outdir(); fs.mkdirSync(d, { recursive: true });
        var f = path.join(d, 'paste_' + Date.now() + '.' + ext); fs.writeFileSync(f, Buffer.from(ab)); return f;
      });
    }
    function pasteFile(f) {
      return jsx('arPlace(' + q(f) + ',' + info.head + ',5,0,true)').then(function (t) { setSource(f, 'Pasted image'); return 'Image placed on V' + t + ' (5 s). You can separate it right away below.'; });
    }
    function fromBlob(blob) {
      var ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace('+xml', '');
      if (['png', 'jpg', 'webp', 'bmp'].indexOf(ext) < 0) ext = 'png';
      return saveBlob(blob, ext).then(pasteFile);
    }
    // Windows clipboard via PowerShell: no browser permission needed. File copied in Explorer or a bitmap both work.
    function fromSystem() {
      return new Promise(function (resolve, reject) {
        var d = outdir(); fs.mkdirSync(d, { recursive: true });
        var out = path.join(d, 'paste_' + Date.now() + '.png');
        var ps = "Add-Type -AssemblyName System.Windows.Forms;Add-Type -AssemblyName System.Drawing;" +
          "$o=$env:AR_OUT;$fl=[Windows.Forms.Clipboard]::GetFileDropList();" +
          "if($fl.Count -gt 0){$f=$fl[0];if($f -match '\\.(png|jpe?g|bmp|webp|gif)$'){Write-Output ('FILE:'+$f);exit 0}}" +
          "$i=[Windows.Forms.Clipboard]::GetImage();if($i -ne $null){$i.Save($o,[Drawing.Imaging.ImageFormat]::Png);Write-Output ('FILE:'+$o);exit 0}" +
          "Write-Output 'NONE'";
        var env = Object.assign({}, process.env, { AR_OUT: out }), p;
        try { p = cp.spawn('powershell', ['-NoProfile', '-STA', '-NonInteractive', '-Command', ps], { env: env, windowsHide: true }); } catch (e) { reject(new Error('PowerShell not found. Use Ctrl+V in this panel.')); return; }
        var so = ''; p.stdout.on('data', function (b) { so += b; });
        p.on('error', function () { reject(new Error('PowerShell not found. Use Ctrl+V in this panel.')); });
        p.on('close', function () {
          var m = /FILE:(.+)/.exec(so); if (!m) reject(new Error('The clipboard has no image.')); else resolve(m[1].trim());
        });
      });
    }
    function onPasteEvent(e) {
      var t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      if (document.getElementById('sp').hidden) return;
      var items = (e.clipboardData && e.clipboardData.items) || [], blob = null, files = (e.clipboardData && e.clipboardData.files) || [];
      for (var i = 0; i < items.length; i++) if (items[i].type.indexOf('image/') === 0) { blob = items[i].getAsFile(); break; }
      if (!blob && files.length && files[0].type.indexOf('image/') === 0) blob = files[0];
      e.preventDefault();
      if (blob) S.run('Pasting image...', function () { return fromBlob(blob); });
      else S.run('Reading clipboard...', function () { return fromSystem().then(pasteFile); });
    }
    document.addEventListener('paste', onPasteEvent);
    paste.addEventListener('dragover', function (e) { e.preventDefault(); });
    paste.addEventListener('drop', function (e) {
      e.preventDefault(); var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f || f.type.indexOf('image/') !== 0) { S.say('The dropped item is not an image.', 'err'); return; }
      S.run('Adding image...', function () { return f.path ? pasteFile(f.path) : fromBlob(f); });
    });
    window.__fromSystemClipboard = fromSystem;
    var c1 = h('section', { class: 'card' }, [h('h3', { text: 'Paste image' }), paste,
      btn('Paste from clipboard', function () { S.run('Reading clipboard...', function () { return fromSystem().then(pasteFile); }); }, true)]);

    function getClipImage() {
      var cl = selectedClip();
      if (/\.(png|jpe?g|bmp|webp|tiff?)$/i.test(cl.media)) { setSource(cl.media, 'Clip image'); return Promise.resolve(); }
      var f = path.join(outdir(), 'frame_' + Date.now() + '.png'); fs.mkdirSync(outdir(), { recursive: true });
      return jsx('arFrame(' + q(f) + ')').then(function () { setSource(f, 'Playhead frame'); });
    }
    var c2 = h('section', { class: 'card' }, [h('h3', { text: 'Separate anything' }),
      h('div', { class: 'hint', text: 'The image is split into transparent PNG layers, one per part. Layers are numbered in order: the AI cuts by shape, it does not recognize anime.' }), label,
      h('div', { class: 'bar' }, [
        btn('Use selected clip', function () { S.run('Getting image...', function () { return getClipImage().then(function () { return 'Ready to separate.'; }); }); }),
        btn('Choose file...', function () { var r = window.cep.fs.showOpenDialog(false, false, 'Choose image', '', ['png', 'jpg', 'jpeg', 'webp', 'bmp']); if (r.data && r.data.length) setSource(r.data[0], 'File'); })]),
      field('Quality', quality), maxl.row, mina.row,
      btn('Separate', function () {
        S.run('Starting AI...', function () {
          if (!src) throw new Error('Choose an image first.');
          var sam = window.ArekaSAM; if (!sam) throw new Error('AI engine not ready; open the MaskTracker tab once.');
          document.dispatchEvent(new Event('areka:mask'));
          sam.onProgress = function (o) { S.say(o.label + '...'); };
          return sam.ask({ cmd: 'separate', video: src.path, quality: +quality.value, max_layers: maxl.val(), min_area: mina.val() / 100, outdir: path.join(outdir(), 'separate') })
            .then(function (o) { sam.onProgress = null; parts = o.files; keep = parts.map(function () { return true; }); render(); return parts.length + ' parts. Click an image to turn off parts you do not want added.'; },
              function (e) { sam.onProgress = null; throw e; });
        });
      }, true), grid,
      btn('Add layers to timeline', function () {
        S.run('Adding layers...', function () {
          var use = parts.filter(function (p, i) { return keep[i]; });
          if (!use.length) throw new Error('No layers selected.');
          var cl = info.clips.length === 1 ? info.clips[0] : null, start = cl ? cl.start : info.head, dur = cl ? cl.end - cl.start : 5, from = cl ? cl.track + 1 : 0, chain = Promise.resolve();
          use.slice().reverse().forEach(function (p) { chain = chain.then(function () { return jsx('arPlace(' + q(p.file) + ',' + start + ',' + dur + ',' + from + ',true)').then(function (t) { from = +t; }); }); });
          return chain.then(function () { return use.length + ' layers stacked on V' + (from - use.length + 1) + ' to V' + from + '.'; });
        });
      })]);
    function render() {
      grid.textContent = '';
      parts.forEach(function (p, i) {
        var fig = h('figure', { class: keep[i] ? '' : 'off' }, [h('img', { alt: 'Layer ' + (i + 1), src: imgData(p.file) }), h('figcaption', null, [h('span', { text: '#' + (i + 1) }), h('span', { text: (p.area * 100).toFixed(1) + '%' })])]);
        fig.querySelector('img').addEventListener('click', function () { keep[i] = !keep[i]; fig.className = keep[i] ? '' : 'off'; });
        grid.appendChild(fig);
      });
    }
    main.insertBefore(c1, bar); main.insertBefore(c2, bar);
  })();
})();
