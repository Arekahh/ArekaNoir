(function () {
  'use strict';
  var req = (typeof require === 'function') ? require : window.cep_node.require;
  var fs = req('fs'), path = req('path'), cp = req('child_process');
  var cs = new CSInterface();
  var root = cs.getSystemPath('extension').replace(/^file:\/+(?=[A-Za-z]:)/, '').replace(/^file:\/\//, '');
  var python = 'python';
  try { python = fs.readFileSync(path.join(root, 'python.txt'), 'utf8').trim() || python; } catch (e) {}

  function $(id) { return document.getElementById('ng-' + id); }
  function copy(o) { return JSON.parse(JSON.stringify(o)); }

  // ---------- grade state ----------
  function newNode(id) {
    return {
      id: id, on: true, temp: 0, tint: 0, contrast: 1, pivot: 0.435, sat: 1,
      wheels: { lift: [0, 0, 0], gamma: [0, 0, 0], gain: [0, 0, 0], offset: [0, 0, 0] },
      curves: { y: [[0, 0], [1, 1]], r: [[0, 0], [1, 1]], g: [[0, 0], [1, 1]], b: [[0, 0], [1, 1]] },
      qual: { on: false, invert: false, hue: 25, hueWidth: 50, satLo: 0.15, satHi: 1, lumLo: 0, lumHi: 1, soft: 0.08 },
      window: { type: 'none', cx: 0.5, cy: 0.5, rx: 0.18, ry: 0.28, angle: 0, soft: 0.03, invert: false, points: [], track: null }
    };
  }
  // flat list of nodes; from = input ids, -1 is the source clip, id 0 is the output
  function place(n, x, y, from, type) { n.x = x; n.y = y; n.from = from; n.type = type || 'grade'; return n; }
  function fresh() { return [place(newNode(1), 120, 40, [-1]), place(newNode(0), 240, 40, [1], 'out')]; }
  function upgrade(old) {                   // saved grade from the serial/parallel version
    var out = [], prev = -1, x = 120, id = 1000;
    old.forEach(function (stage) {
      stage.forEach(function (n, i) { out.push(place(n, x, 40 + i * 110, [prev])); });
      prev = stage[0].id;
      if (stage.length > 1) {
        x += 120; prev = id;
        out.push(place(newNode(id++), x, 40, stage.map(function (n) { return n.id; }), 'parallel'));
      }
      x += 120;
    });
    out.push(place(newNode(0), x, 40, [prev], 'out'));
    return out;
  }
  var graph = fresh(), selected = 1, nextId = 2, channel = 'y';
  try {
    var saved = JSON.parse(localStorage.getItem('nodegrade'));
    if (saved && saved.graph) { graph = saved.graph; nextId = saved.nextId;
      if (Array.isArray(graph[0])) { graph = upgrade(graph); nextId = 2000; }
      selected = graph[0].id;
    }
  } catch (e) {}

  var history = [], lastState = null;
  function snapshot() { return JSON.stringify({ graph: graph, nextId: nextId }); }
  function commit() {                       // call after a finished edit
    var now = snapshot();
    if (now === lastState) return;
    if (lastState) history.push(lastState);
    if (history.length > 50) history.shift();
    lastState = now;
    try { localStorage.setItem('nodegrade', now); } catch (e) {}
  }
  lastState = snapshot();

  function find(id) { return graph.filter(function (n) { return n.id === id; })[0] || null; }
  function node() { return find(selected) || graph.filter(function (n) { return n.id; })[0]; }
  var thumbs = {};

  // ---------- python worker ----------
  var worker = null, pending = null, busy = false, dirty = false, clip = null;
  function say(msg, kind) { $('status').textContent = msg; $('status').className = 'status' + (kind ? ' ' + kind : ''); }
  function startWorker() {
    var env = {};
    for (var k in process.env) env[k] = process.env[k];
    env.PYTHONIOENCODING = 'utf-8';
    var child = cp.spawn(python, ['-u', path.join(root, 'py', 'ng_engine.py')], { env: env, windowsHide: true });
    var buf = '', err = '';
    worker = child;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stderr.on('data', function (d) { err = (err + d).slice(-500); });
    child.stdin.on('error', function () {});
    child.stdout.on('data', function (d) {
      buf += d;
      var lines = buf.split('\n'); buf = lines.pop();
      lines.forEach(function (line) {
        var o; try { o = JSON.parse(line); } catch (e) { return; }
        if (o.type === 'progress') {
          $('progress').max = o.n; $('progress').value = o.i; say(o.label + ' ' + o.i + '/' + o.n);
        } else if (o.type !== 'ready' && pending) {
          var p = pending; pending = null;
          if (o.type === 'error') p.reject(new Error(o.message)); else p.resolve(o);
        }
      });
    });
    function gone(reason) {
      if (worker !== child) return;
      worker = null;
      if (pending) { var p = pending; pending = null; p.reject(new Error(reason)); } else say(reason, 'err');
    }
    child.on('error', function (e) { gone('Could not start Python: ' + e.message); });
    child.on('close', function () { gone('Grading engine stopped: ' + err); });
  }
  function ask(r) {
    return new Promise(function (resolve, reject) {
      if (!worker) startWorker();
      pending = { resolve: resolve, reject: reject };
      worker.stdin.write(JSON.stringify(r) + '\n');
    });
  }
  window.addEventListener('beforeunload', function () { if (worker) worker.kill(); });

  function lock(on, long) {
    busy = on;
    $('btnLoad').disabled = on && long;
    $('btnRender').disabled = (on && long) || !clip;
    $('btnLut').disabled = on && long;
    $('btnTrack').disabled = (on && long) || !clip || node().window.type === 'none';
    $('btnCancel').hidden = !(on && long);
    $('progress').hidden = !(on && long);
  }
  function job(label, task) {                // long jobs: render, track, lut
    if (busy) { say('Please wait, preview is still rendering. Click again.'); return; }
    lock(true, true); say(label); $('progress').removeAttribute('value');
    task().then(function (m) { say(m, 'ok'); }, function (e) { say(e.message, 'err'); })
      .then(function () { lock(false); if (dirty) preview(); });
  }
  $('btnCancel').addEventListener('click', function () {
    var p = pending, old = worker; pending = null; worker = null;
    if (old) old.kill();
    if (p) p.reject(new Error('Canceled.'));
    startWorker();
  });

  function jsx(call) {
    return new Promise(function (resolve, reject) {
      cs.evalScript(call, function (res) {
        var s = String(res);
        if (s.indexOf('OK|') === 0) resolve(s.slice(3));
        else reject(new Error(s.indexOf('ERR|') === 0 ? s.slice(4) : 'Premiere: ' + s));
      });
    });
  }

  // ---------- preview ----------
  var view = $('view'), vctx = view.getContext('2d', { willReadFrequently: true });
  var overlay = $('overlay'), octx = overlay.getContext('2d');
  var bypass = false, highlight = false;
  function frameIndex() { return +$('time').value; }

  function preview() {
    if (!clip) return;
    if (busy) { dirty = true; return; }
    dirty = false; lock(true, false);
    ask({
      cmd: 'preview', video: clip.path, time: clip.inSec + frameIndex() / clip.fps, index: frameIndex(),
      graph: graph, bypass: bypass, highlight: highlight ? selected : null
    }).then(function (o) {
      clip.fps = o.fps;
      thumbs = o.thumbs || {}; if (!dragging) drawGraph();
      $('time').max = Math.max(1, Math.round((clip.outSec - clip.inSec) * o.fps)) - 1;
      return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () {
          view.width = overlay.width = img.width; view.height = overlay.height = img.height;
          vctx.drawImage(img, 0, 0); drawScope(); drawOverlay(); resolve();
        };
        img.onerror = function () { reject(new Error('Could not display preview.')); };
        img.src = 'data:image/jpeg;base64,' + fs.readFileSync(o.path).toString('base64');
      });
    }).catch(function (e) { say(e.message, 'err'); })
      .then(function () { lock(false); if (dirty) preview(); });
  }

  function drawScope() {
    var s = $('scope'), c = s.getContext('2d'), W = s.width, H = s.height;
    var d = vctx.getImageData(0, 0, view.width, view.height).data, out = c.createImageData(W, H);
    for (var y = 0; y < view.height; y += 2) for (var x = 0; x < view.width; x++) {
      var i = (y * view.width + x) * 4;
      var l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      var o = ((H - 1 - Math.round(l / 255 * (H - 1))) * W + Math.floor(x / view.width * W)) * 4;
      out.data[o] = out.data[o + 1] = out.data[o + 2] = Math.min(255, out.data[o] + 45); out.data[o + 3] = 255;
    }
    c.putImageData(out, 0, 0);
  }

  // ---------- node graph (free layout) ----------
  var NW = 92, NH = 82, dragging = false;
  function el(tag, cls, parent) { var e = document.createElement(tag); e.className = cls; parent.appendChild(e); return e; }
  function at(id) { return id === -1 ? { x: 8, y: 40 } : find(id); }
  function curvePath(a, b) { return 'M' + a[0] + ' ' + a[1] + 'C' + (a[0] + 40) + ' ' + a[1] + ' ' + (b[0] - 40) + ' ' + b[1] + ' ' + b[0] + ' ' + b[1]; }
  function outPort(id) { var n = at(id); return [n.x + NW, n.y + NH / 2]; }
  function wire(svg, d, cls) {
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d); p.setAttribute('class', cls); svg.appendChild(p); return p;
  }
  function drawWires() {
    var svg = document.querySelector('#ng-graph svg'); svg.textContent = '';
    graph.forEach(function (n) {
      n.from.forEach(function (src, i) {
        var p = wire(svg, curvePath(outPort(src), [n.x, n.y + NH / 2 + (i - (n.from.length - 1) / 2) * 8]), 'wire');
        p.addEventListener('click', function () { n.from.splice(i, 1); drawWires(); changed(true); });
      });
    });
  }
  function drawGraph() {
    var g = $('graph'), sx = g.scrollLeft, sy = g.scrollTop, number = 1;
    g.textContent = '';
    var board = el('div', 'board', g);
    var W = Math.max.apply(null, graph.map(function (n) { return n.x; })) + 260;
    var H = Math.max.apply(null, graph.map(function (n) { return n.y; })) + 180;
    board.style.width = W + 'px'; board.style.height = H + 'px';
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', W); svg.setAttribute('height', H); board.appendChild(svg);
    [{ id: -1, type: 'src' }].concat(graph).forEach(function (n) {
      var box = el('div', 'node ' + n.type + (n.on === false ? ' off' : '') + (n.id === selected ? ' sel' : ''), board);
      var pos = at(n.id); box.style.left = pos.x + 'px'; box.style.top = pos.y + 'px';
      var fixed = n.type === 'src' || n.type === 'out';
      var name = el(fixed ? 'span' : 'input', 'name', box);
      if (fixed) name.textContent = n.type === 'src' ? 'Source' : 'Output';
      else {
        name.value = n.name || ''; name.placeholder = { grade: 'Name', parallel: 'Parallel', layer: 'Layer' }[n.type];
        name.setAttribute('aria-label', 'Node name');
        name.addEventListener('change', function () { n.name = this.value; commit(); });
      }
      var key = n.type === 'out' ? n.from[0] : n.id, img = el('img', 'thumb', box);
      img.alt = ''; img.draggable = false;
      if (thumbs[key]) img.src = 'data:image/jpeg;base64,' + thumbs[key];
      if (!fixed) el('span', 'num', box).textContent = ('0' + number++).slice(-2) +
        (n.window.type !== 'none' ? ' W' : '') + (n.qual.on ? ' Q' : '');
      if (n.type !== 'src') el('i', 'port in', box).setAttribute('data-in', n.id);
      if (n.type !== 'out') el('i', 'port outp', box).addEventListener('pointerdown', function (e) { e.stopPropagation(); linkFrom(n.id, e); });
      if (n.type !== 'src') box.addEventListener('pointerdown', function (e) { if (e.target.tagName !== 'INPUT') moveNode(n, box, e); });
    });
    drawWires(); g.scrollLeft = sx; g.scrollTop = sy;
  }
  function follow(move, up) {
    dragging = true;
    function end(e) { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); dragging = false; up(e); }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', end);
  }
  function moveNode(n, box, e) {
    e.preventDefault();
    var x0 = e.clientX - n.x, y0 = e.clientY - n.y, ox = n.x, oy = n.y;
    follow(function (m) {
      n.x = Math.max(0, m.clientX - x0); n.y = Math.max(0, m.clientY - y0);
      box.style.left = n.x + 'px'; box.style.top = n.y + 'px'; drawWires();
    }, function () {
      var moved = n.x !== ox || n.y !== oy, pick = n.id && n.id !== selected;
      if (moved) commit();
      if (pick) { selected = n.id; syncAll(); preview(); } else drawGraph();
    });
  }
  function dependsOn(a, b) { return a === b || (a !== -1 && find(a).from.some(function (s) { return dependsOn(s, b); })); }
  function linkFrom(src, e) {
    e.preventDefault();
    var board = document.querySelector('#ng-graph .board'), line = wire(board.querySelector('svg'), '', 'wire temp');
    follow(function (m) {
      var r = board.getBoundingClientRect();
      line.setAttribute('d', curvePath(outPort(src), [m.clientX - r.left, m.clientY - r.top]));
    }, function (u) {
      var hit = document.elementFromPoint(u.clientX, u.clientY);
      var box = hit && hit.closest('.node'), port = box && box.querySelector('[data-in]');
      var t = port && find(+port.getAttribute('data-in'));
      line.remove();
      if (!t) return;
      if (dependsOn(src, t.id)) { say('That connection would create a loop; canceled.', 'err'); return; }
      if (t.type === 'grade' || t.type === 'out') t.from = [src];
      else if (t.from.indexOf(src) < 0) t.from.push(src);
      drawWires(); changed(true);
    });
  }
  function changed(done) { if (done) { commit(); drawGraph(); lock(busy, false); } preview(); }
  function rewire(a, b, skip) {
    graph.forEach(function (n) { if (n !== skip) n.from = n.from.map(function (s) { return s === a ? b : s; }); });
  }
  function shift(x, by) { graph.forEach(function (n) { if (n.x > x) n.x += by; }); }
  function addNode(mix) {
    var a = node(), n, id;
    if (!mix) {
      shift(a.x, 120);
      n = place(newNode(nextId++), a.x + 120, a.y, [a.id]);
      id = n.id;
      rewire(a.id, n.id, n);
    } else {
      n = place(newNode(nextId++), a.x, a.y + 110, a.from.slice(0, 1));
      id = n.id;
      var m = graph.filter(function (k) { return k.type === mix && k.from.indexOf(a.id) >= 0; })[0];
      if (m) m.from.push(n.id);
      else {
        shift(a.x, 120);
        m = place(newNode(nextId++), a.x + 120, a.y, [a.id, n.id], mix);
        rewire(a.id, m.id, m);
        graph.push(n, m); n = null;
      }
    }
    if (n) graph.push(n);
    selected = id; syncAll(); changed(true);
  }
  $('btnSerial').addEventListener('click', function () { addNode(); });
  $('btnParallel').addEventListener('click', function () { addNode('parallel'); });
  $('btnLayer').addEventListener('click', function () { addNode('layer'); });
  $('btnToggle').addEventListener('click', function () { node().on = !node().on; changed(true); });
  $('btnResetNode').addEventListener('click', function () {
    var a = node(), n = place(newNode(a.id), a.x, a.y, a.from, a.type);
    n.name = a.name; graph[graph.indexOf(a)] = n; syncAll(); changed(true);
  });
  $('btnDelete').addEventListener('click', function () {
    var a = node(), up = a.from.length ? a.from[0] : -1;
    graph.splice(graph.indexOf(a), 1);
    graph.forEach(function (n) {
      var i = n.from.indexOf(a.id);
      if (i < 0) return;
      if ((n.type === 'parallel' || n.type === 'layer') && n.from.length > 1) n.from.splice(i, 1); else n.from[i] = up;
    });
    if (graph.length === 1) graph = fresh();
    selected = graph.filter(function (n) { return n.id; })[0].id; syncAll(); changed(true);
  });
  $('btnUndo').addEventListener('click', function () {
    if (!history.length) return;
    var s = JSON.parse(history.pop());
    graph = s.graph; nextId = s.nextId; lastState = snapshot();
    if (!find(selected)) selected = node().id;
    syncAll(); preview();
  });

  // ---------- sliders ----------
  var syncers = [];
  function slider(box, id, label, min, max, step, get, set, def) {
    var row = document.createElement('div'); row.className = 'field';
    var l = document.createElement('label'), i = document.createElement('input'), o = document.createElement('output');
    l.htmlFor = id; l.textContent = label;
    i.type = 'range'; i.id = id; i.min = min; i.max = max; i.step = step;
    function show() { i.value = get(); o.textContent = +(+get()).toFixed(2); }
    i.addEventListener('input', function () { set(+i.value); o.textContent = +(+i.value).toFixed(2); changed(false); });
    i.addEventListener('change', function () { changed(true); });
    i.addEventListener('dblclick', function () { set(def); show(); changed(true); });
    row.appendChild(l); row.appendChild(i); row.appendChild(o); $(box).appendChild(row);
    syncers.push(show);
  }
  [['temp', 'Temp', -100, 100, 1, 0], ['tint', 'Tint', -100, 100, 1, 0], ['contrast', 'Contrast', 0, 2, 0.01, 1],
    ['pivot', 'Pivot', 0, 1, 0.005, 0.435], ['sat', 'Saturation', 0, 2, 0.01, 1]].forEach(function (d) {
    slider('sliders', 's_' + d[0], d[1], d[2], d[3], d[4],
      function () { return node()[d[0]]; }, function (v) { node()[d[0]] = v; }, d[5]);
  });
  [['hue', 'Hue', 0, 360, 1, 25], ['hueWidth', 'Hue width', 5, 360, 1, 50], ['satLo', 'Sat min', 0, 1, 0.01, 0.15],
    ['satHi', 'Sat max', 0, 1, 0.01, 1], ['lumLo', 'Lum min', 0, 1, 0.01, 0], ['lumHi', 'Lum max', 0, 1, 0.01, 1],
    ['soft', 'Softness', 0, 0.5, 0.01, 0.08]].forEach(function (d) {
    slider('qualSliders', 'q_' + d[0], d[1], d[2], d[3], d[4],
      function () { return node().qual[d[0]]; }, function (v) { node().qual[d[0]] = v; }, d[5]);
  });
  slider('winSliders', 'w_soft', 'Softness', 0, 0.2, 0.002,
    function () { return node().window.soft; }, function (v) { node().window.soft = v; }, 0.03);
  slider('winSliders', 'w_angle', 'Rotate', -180, 180, 1,
    function () { return node().window.angle; }, function (v) { node().window.angle = v; node().window.track = null; }, 0);

  $('qualOn').addEventListener('change', function () { node().qual.on = this.checked; changed(true); });
  $('qualInvert').addEventListener('change', function () { node().qual.invert = this.checked; changed(true); });
  $('winInvert').addEventListener('change', function () { node().window.invert = this.checked; changed(true); });
  $('winType').addEventListener('change', function () {
    node().window.type = this.value; node().window.track = null; syncAll(); changed(true);
  });
  $('btnClearPoints').addEventListener('click', function () {
    node().window.points = []; node().window.track = null; changed(true);
  });

  // ---------- colour wheels ----------
  var wheelDefs = [['lift', 'Lift'], ['gamma', 'Gamma'], ['gain', 'Gain'], ['offset', 'Offset']];
  wheelDefs.forEach(function (d) {
    var key = d[0], box = document.createElement('div'); box.className = 'wheel';
    var name = document.createElement('span'); name.textContent = d[1];
    var c = document.createElement('canvas'); c.width = c.height = 184; c.id = 'wheel_' + key;
    c.setAttribute('aria-label', d[1] + ' color balance');
    var master = document.createElement('input');
    master.type = 'range'; master.min = -1; master.max = 1; master.step = 0.005; master.id = 'master_' + key;
    master.setAttribute('aria-label', d[1] + ' master');
    box.appendChild(name); box.appendChild(c); box.appendChild(master); $('wheels').appendChild(box);
    var g = c.getContext('2d');
    function paint() {
      var w = node().wheels[key], R = 92;
      g.clearRect(0, 0, 184, 184);
      for (var a = 0; a < 360; a += 2) {          // ring: red ~104deg, green ~224, blue ~344
        g.beginPath(); g.arc(R, R, 86, -(a + 2.5) * Math.PI / 180, -a * Math.PI / 180);
        g.lineWidth = 10; g.strokeStyle = 'hsl(' + ((a - 104 + 360) % 360) + ',70%,50%)'; g.stroke();
      }
      g.beginPath(); g.arc(R, R, 80, 0, 2 * Math.PI); g.fillStyle = '#1a1a1a'; g.fill();
      g.strokeStyle = '#444'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(12, R); g.lineTo(172, R); g.moveTo(R, 12); g.lineTo(R, 172); g.stroke();
      g.beginPath(); g.arc(R + w[0] * 76, R - w[1] * 76, 8, 0, 2 * Math.PI);
      g.strokeStyle = '#fff'; g.lineWidth = 3; g.stroke();
    }
    var drag = null;
    c.addEventListener('pointerdown', function (e) { drag = [e.clientX, e.clientY]; c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var w = node().wheels[key], k = 0.6 / c.getBoundingClientRect().width;   // fine control
      var x = w[0] + (e.clientX - drag[0]) * k, y = w[1] - (e.clientY - drag[1]) * k;
      var r = Math.max(1, Math.sqrt(x * x + y * y));
      w[0] = x / r; w[1] = y / r; drag = [e.clientX, e.clientY]; paint(); changed(false);
    });
    c.addEventListener('pointerup', function () { drag = null; changed(true); });
    c.addEventListener('dblclick', function () { var w = node().wheels[key]; w[0] = w[1] = 0; paint(); changed(true); });
    master.addEventListener('input', function () { node().wheels[key][2] = +master.value; changed(false); });
    master.addEventListener('change', function () { changed(true); });
    master.addEventListener('dblclick', function () { node().wheels[key][2] = 0; master.value = 0; changed(true); });
    syncers.push(function () { master.value = node().wheels[key][2]; paint(); });
  });

  // ---------- curves (same monotone cubic as the engine) ----------
  var curve = $('curve'), cctx = curve.getContext('2d'), grab = -1;
  function spline(pts) {
    var x = pts.map(function (p) { return p[0]; }), y = pts.map(function (p) { return p[1]; });
    var h = [], d = [], m = [], i;
    for (i = 0; i < x.length - 1; i++) { h.push(Math.max(x[i + 1] - x[i], 1e-6)); d.push((y[i + 1] - y[i]) / h[i]); }
    m.push(d[0]);
    for (i = 1; i < d.length; i++) m.push((d[i - 1] + d[i]) / 2);
    m.push(d[d.length - 1]);
    for (i = 0; i < d.length; i++) {
      if (d[i] === 0) { m[i] = m[i + 1] = 0; continue; }
      var a = m[i] / d[i], b = m[i + 1] / d[i];
      if (a < 0) m[i] = a = 0;
      if (b < 0) m[i + 1] = b = 0;
      if (a * a + b * b > 9) { var t = 3 / Math.sqrt(a * a + b * b); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
    }
    return function (q) {
      if (q < x[0]) return y[0];
      if (q > x[x.length - 1]) return y[y.length - 1];
      var k = 0; while (k < x.length - 2 && q > x[k + 1]) k++;
      var u = (q - x[k]) / h[k], u2 = u * u, u3 = u2 * u;
      var v = (2 * u3 - 3 * u2 + 1) * y[k] + (u3 - 2 * u2 + u) * h[k] * m[k] + (-2 * u3 + 3 * u2) * y[k + 1] + (u3 - u2) * h[k] * m[k + 1];
      return Math.max(0, Math.min(1, v));
    };
  }
  function paintCurve() {
    var pts = node().curves[channel], f = spline(pts), W = 320;
    var color = { y: '#eee', r: '#f87171', g: '#34d399', b: '#60a5fa' }[channel];
    cctx.clearRect(0, 0, W, W); cctx.lineWidth = 1; cctx.strokeStyle = '#333';
    for (var i = 1; i < 4; i++) {
      cctx.beginPath(); cctx.moveTo(i * W / 4, 0); cctx.lineTo(i * W / 4, W); cctx.moveTo(0, i * W / 4); cctx.lineTo(W, i * W / 4); cctx.stroke();
    }
    cctx.beginPath(); cctx.strokeStyle = color; cctx.lineWidth = 2;
    for (var x = 0; x <= W; x += 2) cctx[x ? 'lineTo' : 'moveTo'](x, W - f(x / W) * W);
    cctx.stroke();
    pts.forEach(function (p) { cctx.beginPath(); cctx.arc(p[0] * W, W - p[1] * W, 5, 0, 2 * Math.PI); cctx.fillStyle = color; cctx.fill(); });
  }
  function rel(e, el) {
    var r = el.getBoundingClientRect();
    return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))];
  }
  function nearest(pts, p, tol) {
    for (var i = 0; i < pts.length; i++) if (Math.abs(pts[i][0] - p[0]) < tol && Math.abs(pts[i][1] - p[1]) < tol) return i;
    return -1;
  }
  curve.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return;
    var p = rel(e, curve); p[1] = 1 - p[1];
    var pts = node().curves[channel];
    grab = nearest(pts, p, 0.05);
    if (grab < 0) { pts.push(p); pts.sort(function (a, b) { return a[0] - b[0]; }); grab = pts.indexOf(p); }
    curve.setPointerCapture(e.pointerId); paintCurve(); changed(false);
  });
  curve.addEventListener('pointermove', function (e) {
    if (grab < 0) return;
    var p = rel(e, curve), pts = node().curves[channel];
    var lo = grab ? pts[grab - 1][0] + 0.01 : 0, hi = grab < pts.length - 1 ? pts[grab + 1][0] - 0.01 : 1;
    pts[grab] = [Math.max(lo, Math.min(hi, p[0])), 1 - p[1]]; paintCurve(); changed(false);
  });
  curve.addEventListener('pointerup', function () { if (grab >= 0) { grab = -1; changed(true); } });
  curve.addEventListener('contextmenu', function (e) {
    e.preventDefault();
    var p = rel(e, curve); p[1] = 1 - p[1];
    var pts = node().curves[channel], i = nearest(pts, p, 0.05);
    if (i >= 0 && pts.length > 2) { pts.splice(i, 1); paintCurve(); changed(true); }
  });
  syncers.push(paintCurve);
  Array.prototype.forEach.call(document.querySelectorAll('#ng-channels button'), function (b) {
    b.addEventListener('click', function () {
      channel = b.getAttribute('data-ch');
      Array.prototype.forEach.call(b.parentNode.children, function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      paintCurve();
    });
  });

  // ---------- power window editor ----------
  var tab = 'primary', winDrag = null;
  function pose() {
    var t = node().window.track;
    return t ? t[Math.min(frameIndex(), t.length - 1)] : null;
  }
  // outline in canvas pixels, matching window_mask() in the engine
  function outline() {
    var w = node().window, W = overlay.width, H = overlay.height, pts, c, i;
    if (w.type === 'poly') {
      pts = w.points.map(function (p) { return [p[0] * W, p[1] * H]; });
      c = [0, 0];
      pts.forEach(function (p) { c[0] += p[0] / pts.length; c[1] += p[1] / pts.length; });
    } else {
      c = [w.cx * W, w.cy * H];
      var rx = w.rx * W, ry = w.ry * H, a = w.angle * Math.PI / 180, base = [];
      if (w.type === 'ellipse') for (i = 0; i < 90; i++) base.push([rx * Math.cos(i / 90 * 2 * Math.PI), ry * Math.sin(i / 90 * 2 * Math.PI)]);
      else base = [[-rx, -ry], [rx, -ry], [rx, ry], [-rx, ry]];
      pts = base.map(function (p) { return [c[0] + p[0] * Math.cos(a) - p[1] * Math.sin(a), c[1] + p[0] * Math.sin(a) + p[1] * Math.cos(a)]; });
    }
    var t = pose();
    if (t) {
      var r = t[3] * Math.PI / 180;
      pts = pts.map(function (p) {
        var x = (p[0] - c[0]) * t[2], y = (p[1] - c[1]) * t[2];
        return [c[0] + x * Math.cos(r) - y * Math.sin(r) + t[0] * W, c[1] + x * Math.sin(r) + y * Math.cos(r) + t[1] * H];
      });
    }
    return pts;
  }
  function handle() { var w = node().window; return [w.cx + w.rx, w.cy + w.ry]; }
  function dot(x, y) {
    octx.beginPath(); octx.arc(x, y, overlay.width / 110, 0, 2 * Math.PI);
    octx.fillStyle = '#fff'; octx.fill(); octx.strokeStyle = '#000'; octx.lineWidth = 1; octx.stroke();
  }
  function drawOverlay() {
    octx.clearRect(0, 0, overlay.width, overlay.height);
    var w = node().window;
    if (tab !== 'window' || w.type === 'none') return;
    var pts = outline();
    if (!pts.length) return;
    octx.beginPath();
    pts.forEach(function (p, i) { octx[i ? 'lineTo' : 'moveTo'](p[0], p[1]); });
    octx.closePath();
    octx.strokeStyle = '#000'; octx.lineWidth = 3; octx.stroke();
    octx.strokeStyle = '#fff'; octx.lineWidth = 1.5; octx.stroke();
    if (w.track) return;                       // tracked: edit on a fresh window only
    if (w.type === 'poly') pts.forEach(function (p) { dot(p[0], p[1]); });
    else { var h = handle(); dot(h[0] * overlay.width, h[1] * overlay.height); }
  }
  overlay.addEventListener('pointerdown', function (e) {
    var p = rel(e, overlay), w = node().window;
    if (tab === 'qual') { sample(p); return; }
    if (tab !== 'window' || w.type === 'none' || e.button !== 0) return;
    if (w.track) { w.track = null; say('Window changed; old tracking cleared.'); }
    if (w.type === 'poly') {
      var i = nearest(w.points, p, 0.025);
      if (i < 0) { w.points.push(p); i = w.points.length - 1; }
      winDrag = { kind: 'point', i: i };
    } else if (nearest([handle()], p, 0.04) === 0) winDrag = { kind: 'size' };
    else winDrag = { kind: 'move', dx: w.cx - p[0], dy: w.cy - p[1] };
    overlay.setPointerCapture(e.pointerId); drawOverlay();
  });
  overlay.addEventListener('pointermove', function (e) {
    if (!winDrag) return;
    var p = rel(e, overlay), w = node().window;
    if (winDrag.kind === 'point') w.points[winDrag.i] = p;
    else if (winDrag.kind === 'size') { w.rx = Math.max(0.02, Math.abs(p[0] - w.cx)); w.ry = Math.max(0.02, Math.abs(p[1] - w.cy)); }
    else { w.cx = p[0] + winDrag.dx; w.cy = p[1] + winDrag.dy; }
    drawOverlay(); changed(false);
  });
  overlay.addEventListener('pointerup', function () { if (winDrag) { winDrag = null; changed(true); } });

  function sample(p) {                          // eyedropper: hue of the pixel entering this node
    if (!clip || busy) return;
    var n = node();
    lock(true, false);
    ask({ cmd: 'pick', video: clip.path, time: clip.inSec + frameIndex() / clip.fps, index: frameIndex(),
      graph: graph, node: n.id, x: p[0], y: p[1] }).then(function (o) {
      lock(false);
      if (o.sat < 0.08) { say('That color is nearly gray; click a more colorful area.', 'err'); return; }
      n.qual.on = true; n.qual.hue = o.hue; syncAll(); changed(true);
    }, function (e) { lock(false); say(e.message, 'err'); });
  }

  Array.prototype.forEach.call(document.querySelectorAll('#ng [data-tab]'), function (b) {
    b.addEventListener('click', function () {
      tab = b.getAttribute('data-tab');
      Array.prototype.forEach.call(b.parentNode.children, function (x) { x.setAttribute('aria-selected', String(x === b)); });
      Array.prototype.forEach.call(document.querySelectorAll('#ng [data-pane]'), function (p) { p.hidden = p.getAttribute('data-pane') !== tab; });
      overlay.style.cursor = tab === 'primary' || tab === 'curves' ? 'default' : 'crosshair';
      drawOverlay();
    });
  });

  function syncAll() {
    syncers.forEach(function (f) { f(); });
    $('qualOn').checked = node().qual.on;
    $('qualInvert').checked = node().qual.invert;
    $('winInvert').checked = node().window.invert;
    $('winType').value = node().window.type;
    drawGraph(); drawOverlay(); lock(busy, false);
  }

  ['bypass', 'highlight'].forEach(function (name) {
    var b = $(name === 'bypass' ? 'btnBypass' : 'btnHighlight');
    b.addEventListener('click', function () {
      if (name === 'bypass') bypass = !bypass; else highlight = !highlight;
      b.setAttribute('aria-pressed', String(name === 'bypass' ? bypass : highlight));
      preview();
    });
  });
  $('time').addEventListener('input', function () { $('timeOut').textContent = this.value; drawOverlay(); preview(); });

  // ---------- actions ----------
  $('btnLoad').addEventListener('click', function () {
    if (busy) return;
    jsx('ngGetClip()').then(function (s) {
      var f = s.split('\t');
      clip = {
        path: f[0], start: +f[1], end: +f[2], inSec: +f[3], outSec: +f[4], track: +f[5],
        x: +f[8], y: +f[9], scale: +f[10], rot: +f[11], animated: f[12] === '1', project: f[13], fps: +f[14] || 30
      };
      var frames = Math.max(1, Math.round((clip.outSec - clip.inSec) * clip.fps));
      $('time').max = frames - 1; $('time').value = 0; $('timeOut').textContent = '0';
      graph.forEach(function (n) { n.window.track = null; });   // belongs to the old clip
      syncAll(); say('Clip loaded: ' + frames + ' frames.', 'ok'); preview();
    }).catch(function (e) { say(e.message, 'err'); });
  });

  function build(specs) {
    var prev = -1;
    graph = specs.map(function (s, i) {
      var n = place(newNode(nextId++), 120 + i * 120, 40, [prev]);
      Object.keys(s).forEach(function (k) {
        if (k === 'curves' || k === 'wheels') Object.assign(n[k], s[k]); else n[k] = s[k];
      });
      prev = n.id;
      return n;
    });
    graph.push(place(newNode(0), 120 + specs.length * 120, 40, [prev], 'out'));
    selected = graph[0].id;
  }
  function auto(ref) {                        // analyses the first frame, where tracking starts
    if (!clip) { say('Load a clip first.', 'err'); return; }
    job('Analyzing image...', function () {
      return ask({ cmd: 'auto', video: clip.path, time: clip.inSec, ref: ref }).then(function (o) {
        build(o.specs);
        $('time').value = 0; $('timeOut').textContent = '0';
        var wins = graph.filter(function (n) { return n.window.type !== 'none'; });
        function done(note) {
          commit(); syncAll(); dirty = true;
          return 'Auto grade ready (' + o.found + note + '). Not right? Click Undo.';
        }
        if (!wins.length) return done('');
        say('Tracking window...');
        return ask({ cmd: 'track', video: clip.path, start: clip.inSec, dur: clip.outSec - clip.inSec, window: wins[0].window })
          .then(function (t) {
            wins.forEach(function (n) { n.window.track = t.rows; });
            return done(', window tracked' + (t.lost ? ', lost on ' + t.lost + ' frames' : ''));
          }, function (e) { return done(', tracking failed: ' + e.message); });
      });
    });
  }
  $('btnAuto').addEventListener('click', function () { auto(null); });
  $('btnAutoRef').addEventListener('click', function () {
    var r = window.cep.fs.showOpenDialog(false, false, 'Choose reference image', '', ['jpg', 'jpeg', 'png', 'bmp', 'webp']);
    if (r.data && r.data.length) auto(r.data[0]);
  });

  $('btnTrack').addEventListener('click', function () {
    var n = node();
    if (n.window.type === 'poly' && n.window.points.length < 3) { say('Pen window needs at least 3 points.', 'err'); return; }
    job('Tracking window...', function () {
      return ask({ cmd: 'track', video: clip.path, start: clip.inSec, dur: clip.outSec - clip.inSec, window: n.window })
        .then(function (o) {
          n.window.track = o.rows; commit(); dirty = true; drawOverlay();
          return 'Window tracked ' + o.rows.length + ' frames' + (o.lost ? ', lost on ' + o.lost : '') + '. Drag the Frame slider to check.';
        });
    });
  });

  function outdir() { return path.join(path.dirname(clip.project || clip.path), 'NodeGrade'); }
  $('btnRender').addEventListener('click', function () {
    job('Preparing render...', function () {
      return ask({ cmd: 'render', video: clip.path, start: clip.inSec, dur: clip.outSec - clip.inSec, graph: graph, outdir: outdir() })
        .then(function (o) {
          var a = [JSON.stringify(o.file), clip.start, clip.end, clip.track, clip.x, clip.y, clip.scale, clip.rot];
          return jsx('ngInsert(' + a.join(',') + ')').then(function (track) {
            return 'Graded clip is on V' + track + ', covering the original clip.' +
              (clip.animated ? '\nOriginal clip motion uses keyframes: match manually.' : '');
          }, function (e) { throw new Error(e.message + '\nRender file: ' + o.file); });
        });
    });
  });
  $('btnLut').addEventListener('click', function () {
    var dir = clip ? outdir() : path.join(req('os').homedir(), 'Documents', 'NodeGrade');
    job('Creating LUT...', function () {
      return ask({ cmd: 'lut', graph: graph, outdir: dir }).then(function (o) {
        return 'LUT: ' + o.file + (o.skipped ? '\n' + o.skipped + ' node(s) with a window skipped (a LUT cannot store windows).' : '');
      });
    });
  });

  document.addEventListener('keydown', function (e) {
    var t = e.target; if ((t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) || document.getElementById('ng').hidden) return;
    var k = e.key.toLowerCase(), hit = true;
    if (e.altKey && k === 's') $('btnSerial').click();
    else if (e.altKey && k === 'p') $('btnParallel').click();
    else if (e.altKey && k === 'l') $('btnLayer').click();
    else if ((e.ctrlKey || e.metaKey) && k === 'd') $('btnToggle').click();
    else if ((e.ctrlKey || e.metaKey) && k === 'z') $('btnUndo').click();
    else if (k === 'delete') $('btnDelete').click();
    else hit = false;
    if (hit) e.preventDefault();
  });
  cs.evalScript('$.evalFile(' + JSON.stringify(path.join(root, 'jsx', 'ng.jsx')) + ')');
  startWorker();
  syncAll();
})();
