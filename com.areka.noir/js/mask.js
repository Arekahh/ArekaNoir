(function () {
  'use strict';
  var req = (typeof require === 'function') ? require : window.cep_node.require;
  var fs = req('fs'), path = req('path'), cp = req('child_process');
  var cs = new CSInterface();
  var root = cs.getSystemPath('extension').replace(/^file:\/+(?=[A-Za-z]:)/, '').replace(/^file:\/\//, '');
  var python = 'python';
  try { python = fs.readFileSync(path.join(root, 'python.txt'), 'utf8').trim() || python; } catch (e) {}

  var el = {};
  ['device', 'tabMask', 'tabTrack', 'paneMask', 'paneTrack', 'btnLoad', 'preview', 'empty', 'btnUndo', 'btnReset',
    'output', 'quality', 'feather', 'featherOut', 'expand', 'expandOut', 'invert', 'btnMask', 'btnInsert',
    'optPos', 'optRot', 'optScale', 'engine', 'smooth', 'smoothOut', 'btnTrack', 'btnApply',
    'bar', 'status', 'btnCancel'].forEach(function (id) { el[id] = document.getElementById('mt-' + id); });
  var ctx = el.preview.getContext('2d');
  var clip = null, points = [], maskResult = null, trackResult = null, image = null;
  var busy = false, previewDirty = false;

  // ---------- Python worker: one process, one request at a time ----------
  var worker = null, pending = null;
  function startWorker() {
    var env = {};
    for (var k in process.env) env[k] = process.env[k];
    env.PYTHONIOENCODING = 'utf-8';
    var child = cp.spawn(python, ['-u', path.join(root, 'py', 'mt_sam.py'), 'serve'], { env: env, windowsHide: true });
    var buf = '', err = '';
    worker = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', function (d) { err = (err + d).slice(-500); });
    child.stdin.on('error', function () {});
    child.stdout.on('data', function (d) {
      buf += d;
      var lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(function (line) {
        var o;
        try { o = JSON.parse(line); } catch (e) { return; }
        if (o.type === 'ready') {
          el.device.textContent = o.gpu ? 'GPU active' : 'CPU (slow)';
          el.device.className = 'chip ' + (o.gpu ? 'ok' : 'warn');
          el.device.title = o.gpu;
          if (!busy && !clip) say('AI ready. Load a clip first.');
        } else if (o.type === 'progress') {
          progress(o);
          if (window.ArekaSAM && window.ArekaSAM.onProgress) window.ArekaSAM.onProgress(o);
        } else if (pending) {
          var p = pending; pending = null;
          if (o.type === 'error') p.reject(new Error(o.message)); else p.resolve(o);
        }
      });
    });
    function gone(reason) {
      if (worker !== child) return;          // already replaced after Cancel
      worker = null;
      el.device.textContent = 'AI stopped';
      el.device.className = 'chip warn';
      if (pending) { var p = pending; pending = null; p.reject(new Error(reason)); }
      else say(reason, 'err');
    }
    child.on('error', function (e) { gone('Could not run Python: ' + e.message); });
    child.on('close', function () { gone('AI process stopped: ' + err); });
  }
  function ask(request) {
    return new Promise(function (resolve, reject) {
      if (!worker) startWorker();
      pending = { resolve: resolve, reject: reject };
      worker.stdin.write(JSON.stringify(request) + '\n');
    });
  }
  window.addEventListener('beforeunload', function () { if (worker) worker.kill(); });

  // ---------- UI ----------
  function say(msg, kind) {
    el.status.textContent = msg;
    el.status.className = 'status' + (kind ? ' ' + kind : '');
  }
  function progress(o) {
    el.bar.hidden = false;
    if (o.n) { el.bar.max = o.n; el.bar.value = o.i; say(o.label + ' ' + o.i + '/' + o.n); }
    else { el.bar.removeAttribute('value'); say(o.label + (o.i ? ' ' + o.i : '') + '...'); }
  }
  function picked() { return points.some(function (p) { return p[2] === 1; }); }
  function refresh() {
    ['btnLoad', 'output', 'quality', 'engine'].forEach(function (id) { el[id].disabled = busy; });
    el.btnUndo.disabled = el.btnReset.disabled = busy || !points.length;
    el.btnMask.disabled = busy || !picked();
    el.btnTrack.disabled = busy || !picked() || !!(clip && clip.still);
    el.btnInsert.disabled = busy || !maskResult;
    el.btnApply.disabled = busy || !trackResult || !(el.optPos.checked || el.optRot.checked || el.optScale.checked);
    el.empty.hidden = !!image;
  }
  function run(label, task, cancellable) {
    busy = true; refresh(); say(label);
    el.bar.hidden = false; el.bar.removeAttribute('value');
    el.btnCancel.hidden = !cancellable;
    return task().then(function (msg) { say(msg, 'ok'); }, function (e) { say(e.message, 'err'); })
      .then(function () {
        busy = false; el.bar.hidden = true; el.btnCancel.hidden = true; refresh();
        if (previewDirty) updatePreview();
      });
  }
  el.btnCancel.addEventListener('click', function () {
    var p = pending, old = worker;
    pending = null; worker = null;
    if (old) old.kill();
    if (p) p.reject(new Error('Cancelled.'));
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

  function draw() {
    if (!image) return;
    el.preview.width = image.width; el.preview.height = image.height;
    ctx.drawImage(image, 0, 0);
    points.forEach(function (p) {
      ctx.beginPath();
      ctx.arc(p[0] * image.width, p[1] * image.height, image.width / 80, 0, 2 * Math.PI);
      ctx.fillStyle = p[2] ? '#34d399' : '#f87171';
      ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke();
      // plus / minus so the two kinds do not rely on colour alone
      var x = p[0] * image.width, y = p[1] * image.height, r = image.width / 160;
      ctx.beginPath(); ctx.moveTo(x - r, y); ctx.lineTo(x + r, y);
      if (p[2]) { ctx.moveTo(x, y - r); ctx.lineTo(x, y + r); }
      ctx.strokeStyle = '#10131a'; ctx.stroke();
    });
  }
  function updatePreview() {
    if (!clip) return;
    if (busy) { previewDirty = true; return; }
    previewDirty = false;
    run(picked() ? 'Computing mask...' : 'Loading frame...', function () {
      return ask({
        cmd: 'preview', video: clip.path, start: clip.inSec, points: points,
        invert: !el.paneMask.hidden && el.invert.checked
      }).then(function (o) {
        return new Promise(function (resolve, reject) {
          var img = new Image();
          img.onload = function () { image = img; draw(); resolve(); };
          img.onerror = function () { reject(new Error('Could not display the preview.')); };
          img.src = 'data:image/jpeg;base64,' + fs.readFileSync(o.path).toString('base64');
        });
      }).then(function () {
        if (picked()) return 'Colored area = selected object.';
        var sec = clip.end - clip.start;
        return 'Click the object in the frame.' + (sec > 10 ? '\nThe clip is ' + sec.toFixed(1) + ' seconds long, so this will take a while.' : '');
      });
    }, true);
  }

  function clearResults() { maskResult = null; trackResult = null; }
  function addPoint(e, label) {
    e.preventDefault();
    if (!image) return;
    var r = el.preview.getBoundingClientRect();
    points.push([(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, label]);
    clearResults(); draw(); refresh(); updatePreview();
  }
  el.preview.addEventListener('click', function (e) { addPoint(e, 1); });
  el.preview.addEventListener('contextmenu', function (e) { addPoint(e, 0); });
  el.btnUndo.addEventListener('click', function () { points.pop(); clearResults(); updatePreview(); });
  el.btnReset.addEventListener('click', function () { points = []; clearResults(); updatePreview(); });
  el.invert.addEventListener('change', function () { maskResult = null; refresh(); if (picked()) updatePreview(); });

  function tab(isMask) {
    el.paneMask.hidden = !isMask; el.paneTrack.hidden = isMask;
    el.tabMask.setAttribute('aria-selected', String(isMask));
    el.tabTrack.setAttribute('aria-selected', String(!isMask));
    refresh();
    if (picked() && el.invert.checked) updatePreview();
  }
  el.tabMask.addEventListener('click', function () { tab(true); });
  el.tabTrack.addEventListener('click', function () { tab(false); });

  ['feather', 'expand', 'smooth'].forEach(function (id) {
    el[id].addEventListener('input', function () { el[id + 'Out'].textContent = el[id].value; });
  });
  ['output', 'quality', 'feather', 'expand'].forEach(function (id) {
    el[id].addEventListener('change', function () { maskResult = null; refresh(); });
  });
  el.engine.addEventListener('change', function () { trackResult = null; refresh(); });
  ['optPos', 'optRot', 'optScale'].forEach(function (id) { el[id].addEventListener('change', refresh); });

  el.btnLoad.addEventListener('click', function () {
    clip = null; points = []; image = null; clearResults();
    el.preview.width = 16; el.preview.height = 4;
    run('Reading clip...', function () {
      return jsx('mtGetClip()').then(function (s) {
        var f = s.split('\t');
        clip = {
          path: f[0], start: +f[1], end: +f[2], inSec: +f[3], outSec: +f[4], track: +f[5],
          seqW: +f[6], seqH: +f[7], x: +f[8], y: +f[9], scale: +f[10], rot: +f[11],
          animated: f[12] === '1', project: f[13], still: /\.(png|jpe?g|bmp|webp|tiff?)$/i.test(f[0])
        };
        previewDirty = true;
        return clip.still ? 'Image loaded. Click the object, then Create mask (Tracking does not work on images).' : 'Clip loaded.';
      });
    });
  });

  el.btnMask.addEventListener('click', function () {
    maskResult = null;
    var base = path.dirname(clip.project || clip.path);
    run('Preparing mask...', function () {
      return ask({
        cmd: 'mask', video: clip.path, start: clip.inSec, dur: clip.outSec - clip.inSec, points: points,
        output: el.output.value, quality: +el.quality.value, feather: +el.feather.value,
        expand: +el.expand.value, invert: el.invert.checked, outdir: path.join(base, 'MaskTracker')
      }).then(function (o) {
        maskResult = o;
        return 'Mask ready (' + o.count + ' frames' + (o.lost ? ', lost at ' + o.lost : '') + '). Insert it into the timeline.';
      });
    }, true);
  });

  el.btnInsert.addEventListener('click', function () {
    run('Inserting into timeline...', function () {
      var a = [JSON.stringify(maskResult.file), clip.start, clip.end, clip.track, clip.x, clip.y, clip.scale, clip.rot];
      return jsx('mtInsertMatte(' + a.join(',') + ')').then(function (track) {
        var note = clip.animated ? '\nThe original clip\'s Motion uses keyframes: match it manually.' : '';
        if (maskResult.output === 'cutout') {
          return 'The cutout is on V' + track + '. Effects on that clip only affect the object.\n' +
            'To see only the cutout, turn off the original clip\'s track.' + note;
        }
        return 'The matte is on V' + track + '. Add a Track Matte Key to the original clip:\nMatte = Video ' + track +
          ', Composite Using = Matte Luma.' + note;
      });
    });
  });

  el.btnTrack.addEventListener('click', function () {
    trackResult = null;
    run('Preparing tracking...', function () {
      return ask({
        cmd: 'track', engine: el.engine.value, video: clip.path, start: clip.inSec,
        dur: clip.outSec - clip.inSec, points: points
      }).then(function (o) {
        trackResult = o;
        return 'Tracked ' + o.frames.length + '/' + o.count + ' frames.' +
          (o.lost ? ' Try Accurate mode or trim the clip.' : ' Now select the target clip, then paste.');
      });
    }, true);
  });

  function smooth(rows, win) {
    return rows.map(function (row, i) {
      var w = Math.min(win, i, rows.length - 1 - i);   // shrink at the ends so they stay put
      return row.map(function (v, c) {
        if (c === 0) return v;
        var sum = 0;
        for (var j = i - w; j <= i + w; j++) sum += rows[j][c];
        return sum / (2 * w + 1);
      });
    });
  }
  // media coordinates -> sequence pixels, using the source clip's static Motion
  function toSequence(frames) {
    var k = clip.scale / 100, a = clip.rot * Math.PI / 180;
    return frames.map(function (f) {
      var dx = (f[1] - 0.5) * trackResult.width * k, dy = (f[2] - 0.5) * trackResult.height * k;
      return [clip.start + f[0],
        clip.x * clip.seqW + dx * Math.cos(a) - dy * Math.sin(a),
        clip.y * clip.seqH + dx * Math.sin(a) + dy * Math.cos(a),
        f[3], f[4]];
    });
  }

  el.btnApply.addEventListener('click', function () {
    run('Writing keyframes...', function () {
      var rows = smooth(toSequence(trackResult.frames), +el.smooth.value).map(function (r) {
        return r.map(function (v) { return v.toFixed(5); }).join(',');
      }).join(';');
      var flags = [el.optPos, el.optRot, el.optScale].map(function (c) { return c.checked ? 1 : 0; });
      return jsx('mtApplyMotion(' + JSON.stringify(rows) + ',' + flags.join(',') + ')').then(function (n) {
        var note = clip.animated ? '\nThe original clip\'s Motion uses keyframes, so the result may drift.' : '';
        return n + ' frames pasted.' + note;
      });
    });
  });

  // used by the Separate tab: one AI process for everything
  window.ArekaSAM = { ask: function (r) { return ask(r); }, onProgress: null, isBusy: function () { return busy; } };
  cs.evalScript('$.evalFile(' + JSON.stringify(path.join(root, 'jsx', 'mt.jsx')) + ')');
  cs.evalScript('$.evalFile(' + JSON.stringify(path.join(root, 'jsx', 'ar.jsx')) + ')');
  // AI (SAM 2) only starts the first time the MaskTracker tab is opened
  document.addEventListener('areka:mask', function () { if (!worker) startWorker(); });
  refresh();
})();
