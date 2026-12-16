// ArekaNoir toolkit host script (Premiere Pro 2023). ES3 only.
// Every function returns "OK|..." or "ERR|...".

function arJson(v) {                           // ExtendScript has no JSON object
  var i, o;
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return isFinite(v) ? String(v) : 'null';
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '') + '"';
  if (v instanceof Array) { o = []; for (i = 0; i < v.length; i++) o.push(arJson(v[i])); return '[' + o.join(',') + ']'; }
  o = []; for (i in v) if (v.hasOwnProperty(i)) o.push(arJson(i) + ':' + arJson(v[i]));
  return '{' + o.join(',') + '}';
}
function arSeq() { return app.project.activeSequence; }
function arMotion(item) {
  var c = item.components;
  for (var i = 0; i < c.numItems; i++) if (c[i].matchName === 'AE.ADBE Motion') return c[i];
  return null;
}
// Motion params: 0 Position, 1 Scale, 2 Scale Width, 3 Uniform, 4 Rotation, 5 Anchor Point
function arSelected() {
  var seq = arSeq(), out = [];
  if (!seq) return out;
  for (var t = 0; t < seq.videoTracks.numTracks; t++) {
    var clips = seq.videoTracks[t].clips;
    for (var i = 0; i < clips.numItems; i++) if (clips[i].isSelected()) out.push({ item: clips[i], track: t });
  }
  return out;
}
function arT(sec) { var t = new Time(); t.seconds = sec; return t; }
function arFps(seq) {
  try { var f = seq.getSettings().videoFrameRate; if (f && f.seconds > 0) return 1 / f.seconds; } catch (e) {}
  return 30;
}
function arSourceSize(item, seq) {            // "1920 x 1080" from the project metadata, else the sequence size
  try {
    var xml = item.projectItem.getProjectMetadata(), m = /<premierePrivateProjectMetaData:Column\.Intrinsic\.VideoInfo>([^<]*)</.exec(xml);
    if (!m) m = /VideoInfo[^>]*>\s*(\d+)\s*x\s*(\d+)/.exec(xml);
    var n = (m && m[2]) ? [m[1], m[2]] : (m ? /(\d+)\s*x\s*(\d+)/.exec(m[1]) : null);
    if (n) return [parseFloat(n[n.length - 2]), parseFloat(n[n.length - 1])];
  } catch (e) {}
  return [seq.frameSizeHorizontal, seq.frameSizeVertical];
}

// ---------- info for the panel
// ---------- import a file and lay it on a free track above `from`
function arFindMedia(bin, path) {
  var want = path.replace(/\\/g, '/').toLowerCase();
  for (var i = 0; i < bin.children.numItems; i++) {
    var c = bin.children[i], m = '';
    try { m = c.getMediaPath(); } catch (e) {}
    if (m && m.replace(/\\/g, '/').toLowerCase() === want) return c;
    if (c.type === 2) { var f = arFindMedia(c, path); if (f) return f; }
  }
  return null;
}
function arFree(track, a, b) {
  for (var i = 0; i < track.clips.numItems; i++) {
    var c = track.clips[i];
    if (c.start.seconds < b - 0.001 && c.end.seconds > a + 0.001) return false;
  }
  return true;
}
function arImportItem(path) {
  var item = arFindMedia(app.project.rootItem, path);
  if (!item) { app.project.importFiles([path], true, app.project.rootItem, false); item = arFindMedia(app.project.rootItem, path); }
  return item;
}
// path, start (s), duration (s; 0 = keep), first track index to try (0-based), still? (stretch to duration)
function arPlaceAdjustment(start, dur) {       // the script API cannot make one: reuse the person's own
  try {
    var seq = arSeq(), found = null;
    (function walk(bin) {
      for (var i = 0; i < bin.children.numItems && !found; i++) {
        var c = bin.children[i];
        if (/adjustment/i.test(c.name) && c.type !== 2) found = c;
        else if (c.type === 2) walk(c);
      }
    })(app.project.rootItem);
    if (!found) return 'ERR|There is no Adjustment Layer in the project yet. Create one once: File > New > Adjustment Layer, then click again.';
    var idx = -1, end = start + dur;
    for (var t = seq.videoTracks.numTracks - 1; t >= 0; t--) if (arFree(seq.videoTracks[t], start, end)) { idx = t; break; }
    if (idx < 0) return 'ERR|No empty video track.';
    seq.videoTracks[idx].overwriteClip(found, start);
    var tr = seq.videoTracks[idx];
    for (var i = 0; i < tr.clips.numItems; i++) if (Math.abs(tr.clips[i].start.seconds - start) < 0.05) tr.clips[i].end = arT(end);
    return 'OK|' + (idx + 1);
  } catch (e) { return 'ERR|' + e; }
}

// ---------- anchor (the picture stays put)
function arAnchor(ax, ay) {
  try {
    var sel = arSelected(), seq = arSeq(), n = 0;
    if (!sel.length) return 'ERR|Select a clip first.';
    for (var i = 0; i < sel.length; i++) {
      var it = sel[i].item, p = arMotion(it).properties, sz = arSourceSize(it, seq);
      var a = p[5].getValue(), pos = p[0].getValue(), s = p[1].getValue() / 100, r = p[4].getValue() * Math.PI / 180;
      var dx = (ax - a[0]) * sz[0] * s, dy = (ay - a[1]) * sz[1] * s;
      var W = seq.frameSizeHorizontal, H = seq.frameSizeVertical;
      p[5].setValue([ax, ay], true);
      p[0].setValue([pos[0] + (dx * Math.cos(r) - dy * Math.sin(r)) / W, pos[1] + (dx * Math.sin(r) + dy * Math.cos(r)) / H], true);
      n++;
    }
    return 'OK|' + n;
  } catch (e) { return 'ERR|' + e; }
}

// ---------- keyframes: rows "t,dx,dy,rot,scale" (t = sequence seconds; dx/dy px; rot deg added; scale % or -1)
// ---------- ease selected keyframes: resample between neighbouring keys along an eased curve
// samples = "0,0.01,...,1" (the eased progress at equal steps)
// ---------- align & distribute. mode: 9 positions, left/right/top/bottom, dist_h, dist_v, grid, pip
function arAlign(mode, scale, margin) {
  try {
    var sel = arSelected(), seq = arSeq(), W = seq.frameSizeHorizontal, H = seq.frameSizeVertical, i, n = sel.length;
    if (!n) return 'ERR|Select a clip first.';
    var m = margin / 100 * Math.min(W, H);
    sel.sort(function (a, b) { return a.item.start.seconds - b.item.start.seconds; });
    function size(it, s) { var z = arSourceSize(it, seq); return [z[0] * s / 100, z[1] * s / 100]; }
    function fit(it) { var z = arSourceSize(it, seq); return 100 * Math.min(W / z[0], H / z[1]); }
    var cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols);
    for (i = 0; i < n; i++) {
      var it = sel[i].item, p = arMotion(it).properties, s = scale > 0 ? scale : fit(it), sz = size(it, s), x, y;
      var name = mode;
      if (mode === 'pip') { name = 'bottom_right'; if (!(scale > 0)) s = 30; sz = size(it, s); }
      if (mode === 'left') name = 'middle_left'; if (mode === 'right') name = 'middle_right';
      if (mode === 'top') name = 'top_center'; if (mode === 'bottom') name = 'bottom_center';
      if (mode === 'dist_h') { var cw = (W - m * (n + 1)) / n; s = scale > 0 ? scale : 100 * Math.min(cw / arSourceSize(it, seq)[0], 1); sz = size(it, s); x = m + i * (cw + m) + cw / 2; y = H / 2; }
      else if (mode === 'dist_v') { var ch = (H - m * (n + 1)) / n; s = scale > 0 ? scale : 100 * Math.min(ch / arSourceSize(it, seq)[1], 1); sz = size(it, s); x = W / 2; y = m + i * (ch + m) + ch / 2; }
      else if (mode === 'grid') {
        var gw = (W - m * (cols + 1)) / cols, gh = (H - m * (rows + 1)) / rows, z = arSourceSize(it, seq);
        s = scale > 0 ? scale : 100 * Math.min(gw / z[0], gh / z[1]);
        x = m + (i % cols) * (gw + m) + gw / 2; y = m + Math.floor(i / cols) * (gh + m) + gh / 2;
      } else {
        var col = /left/.test(name) ? 0 : /right/.test(name) ? 2 : 1, row = /^top/.test(name) ? 0 : /^bottom/.test(name) ? 2 : 1;
        x = [m + sz[0] / 2, W / 2, W - m - sz[0] / 2][col]; y = [m + sz[1] / 2, H / 2, H - m - sz[1] / 2][row];
      }
      var a = p[5].getValue(), z2 = arSourceSize(it, seq);   // keep the anchor's offset from the picture centre
      p[1].setValue(s, true);
      p[0].setValue([x / W, y / H], true);
    }
    return 'OK|' + n;
  } catch (e) { return 'ERR|' + e; }
}

// ---------- markers (beats)
function arMarkers(times, label, offset) {
  try {
    var seq = arSeq(), T = times.split(','), n = 0;
    for (var i = 0; i < T.length; i++) {
      var t = parseFloat(T[i]) + offset;
      if (t < 0) continue;
      var m = seq.markers.createMarker(t);
      m.name = label + ' ' + (i + 1); n++;
    }
    return 'OK|' + n;
  } catch (e) { return 'ERR|' + e; }
}
function arClearMarkers(label) {
  try {
    var seq = arSeq(), m = seq.markers.getFirstMarker(), kill = [], n = 0;
    while (m) { if (m.name.indexOf(label) === 0) kill.push(m); m = seq.markers.getNextMarker(m); }
    for (var i = 0; i < kill.length; i++) { seq.markers.deleteMarker(kill[i]); n++; }
    return 'OK|' + n;
  } catch (e) { return 'ERR|' + e; }
}

// ---------- project sorter
var AR_BINS = {
  Video: 'mp4 mov mxf avi mkv m4v mts r3d braw webm', Audio: 'wav mp3 aac m4a aif aiff flac ogg',
  Images: 'png jpg jpeg tif tiff gif bmp webp heic exr dpx', Graphics: 'mogrt psd ai aep svg eps', Captions: 'srt vtt scc xml'
};
function arSort() {
  try {
    var root = app.project.rootItem, i, k, moved = 0, bins = {}, names = ['Video', 'Audio', 'Images', 'Graphics', 'Captions', 'Sequences', 'Other'];
    function bin(name) {
      if (bins[name]) return bins[name];
      for (var j = 0; j < root.children.numItems; j++) if (root.children[j].type === 2 && root.children[j].name === name) return (bins[name] = root.children[j]);
      return (bins[name] = root.createBin(name));
    }
    var items = [];
    for (i = 0; i < root.children.numItems; i++) if (root.children[i].type !== 2) items.push(root.children[i]);
    for (i = 0; i < items.length; i++) {
      var it = items[i], target = 'Other', ext = '', mp = '';
      try { mp = it.getMediaPath(); } catch (e) {}
      if (!mp && it.type !== 1) target = 'Sequences';
      else if (mp) {
        ext = mp.replace(/^.*\./, '').toLowerCase();
        for (k in AR_BINS) if ((' ' + AR_BINS[k] + ' ').indexOf(' ' + ext + ' ') >= 0) { target = k; break; }
      } else target = 'Sequences';
      it.moveBin(bin(target)); moved++;
    }
    return 'OK|' + moved;
  } catch (e) { return 'ERR|' + e; }
}

// ---------- frame export
function arFrame(path) {
  try {
    var seq = arSeq();
    seq.exportFramePNG(seq.getPlayerPosition(), path);
    return 'OK|' + path;
  } catch (e) { return 'ERR|' + e; }
}

// ---------- FX presets (values + keyframes of every effect except Motion / Opacity)
function arFxCopy() {
  try {
    var sel = arSelected();
    if (sel.length !== 1) return 'ERR|Select exactly one source clip.';
    var it = sel[0].item, out = [], c = it.components, i, j, k;
    for (i = 0; i < c.numItems; i++) {
      var comp = c[i];
      if (comp.matchName === 'AE.ADBE Motion' || comp.matchName === 'AE.ADBE Opacity') continue;
      var props = [];
      for (j = 0; j < comp.properties.numItems; j++) {
        var pr = comp.properties[j], e = { n: pr.displayName }, keys = [];
        try {
          if (pr.isTimeVarying()) {
            var ks = pr.getKeys();
            for (k = 0; k < ks.length; k++) keys.push({ t: ks[k].seconds - it.inPoint.seconds, v: pr.getValueAtKey(ks[k]) });
            e.k = keys;
          } else e.v = pr.getValue();
        } catch (x) { continue; }
        props.push(e);
      }
      out.push({ name: comp.displayName, props: props });
    }
    return 'OK|' + arJson(out);
  } catch (e) { return 'ERR|' + e; }
}
function arFxApply(json) {
  try {
    var chain = eval('(' + json + ')'), sel = arSelected(), n = 0, i, a, j, k;
    if (!sel.length) return 'ERR|Select a target clip.';
    app.enableQE();
    var seq = arSeq(), qseq = qe.project.getActiveSequence();
    for (i = 0; i < sel.length; i++) {
      var it = sel[i].item, q = qseq.getVideoTrackAt(sel[i].track), qc = null;
      for (j = 0; j < q.numItems; j++) { var cand = q.getItemAt(j); if (cand && Math.abs(cand.start.secs - it.start.seconds) < 0.05) { qc = cand; break; } }
      if (!qc) continue;
      for (a = 0; a < chain.length; a++) {
        var fx = qe.project.getVideoEffectByName(chain[a].name);
        if (!fx) continue;
        var before = it.components.numItems;
        qc.addVideoEffect(fx);
        var comp = it.components[before];
        if (!comp) continue;
        for (j = 0; j < chain[a].props.length; j++) {
          var d = chain[a].props[j], pr = null;
          for (k = 0; k < comp.properties.numItems; k++) if (comp.properties[k].displayName === d.n) { pr = comp.properties[k]; break; }
          if (!pr) continue;
          try {
            if (d.k) {
              pr.setTimeVarying(true);
              for (k = 0; k < d.k.length; k++) { var tm = arT(it.inPoint.seconds + d.k[k].t); pr.addKey(tm); pr.setValueAtKey(tm, d.k[k].v, true); }
            } else pr.setValue(d.v, true);
          } catch (x) {}
        }
      }
      n++;
    }
    return 'OK|' + n;
  } catch (e) { return 'ERR|' + e; }
}

// ---------- captions
function arCaptions(path, start) {
  try {
    var seq = arSeq(), item = arImportItem(path);
    if (!item) return 'ERR|Failed to import the SRT.';
    seq.createCaptionTrack(item, start, 0);       // 0 = subtitle format
    return 'OK|1';
  } catch (e) { return 'ERR|' + e; }
}

// start times of every clip on the selected clip's track (cut points), or on V1 when nothing is selected
function arCuts() {
  try {
    var sel = arSelected(), seq = arSeq(), t = sel.length ? sel[0].track : 0, out = [], cl = seq.videoTracks[t].clips;
    for (var i = 0; i < cl.numItems; i++) out.push(cl[i].start.seconds);
    return 'OK|' + out.join(',');
  } catch (e) { return 'ERR|' + e; }
}

// ============================================================ v2.2

// ---------- info (video + audio selection) for the panel
function arInfo() {
  try {
    var seq = arSeq();
    if (!seq) return 'ERR|Open a sequence first.';
    var sel = arSelected(), list = [], i;
    function row(it, track, kind) {
      var media = '';
      try { media = it.projectItem.getMediaPath(); } catch (e) {}
      return [kind, media, it.start.seconds, it.end.seconds, it.inPoint.seconds, it.outPoint.seconds, track, it.name].join(',');
    }
    for (i = 0; i < sel.length; i++) list.push(row(sel[i].item, sel[i].track, 'v'));
    for (var t = 0; t < seq.audioTracks.numTracks; t++) {
      var cl = seq.audioTracks[t].clips;
      for (i = 0; i < cl.numItems; i++) if (cl[i].isSelected()) list.push(row(cl[i], t, 'a'));
    }
    return 'OK|' + [seq.frameSizeHorizontal, seq.frameSizeVertical, arFps(seq), seq.getPlayerPosition().seconds,
      app.project.path, seq.name, seq.videoTracks.numTracks, seq.audioTracks.numTracks].join('\t') + '\t' + list.join(';');
  } catch (e) { return 'ERR|' + e; }
}

// every audio track with its clips: "track|name|muted#media,start,end,in,out@media,..."
function arAudioTracks() {
  try {
    var seq = arSeq(), out = [];
    for (var t = 0; t < seq.audioTracks.numTracks; t++) {
      var tr = seq.audioTracks[t], cl = tr.clips, rows = [];
      for (var i = 0; i < cl.numItems; i++) {
        var m = '';
        try { m = cl[i].projectItem.getMediaPath(); } catch (e) {}
        if (m) rows.push([m, cl[i].start.seconds, cl[i].end.seconds, cl[i].inPoint.seconds, cl[i].outPoint.seconds].join(','));
      }
      var muted = 0; try { muted = tr.isMuted() ? 1 : 0; } catch (e) {}
      out.push((t + 1) + '|' + tr.name + '|' + muted + '#' + rows.join('@'));
    }
    return 'OK|' + out.join('\n');
  } catch (e) { return 'ERR|' + e; }
}

// ---------- more video tracks when none is free (QE DOM)
function arEnsureTrack(need) {
  try {
    var seq = arSeq();
    if (seq.videoTracks.numTracks >= need) return true;
    app.enableQE();
    var q = qe.project.getActiveSequence();
    q.addTracks(need - seq.videoTracks.numTracks, seq.videoTracks.numTracks, 0);
    return arSeq().videoTracks.numTracks >= need;
  } catch (e) { return false; }
}
function arPlace(path, start, dur, fromTrack, still) {
  try {
    var seq = arSeq(), item = arImportItem(path), idx = -1, t;
    if (!item) return 'ERR|Failed to import file: ' + path;
    var end = start + (dur > 0 ? dur : 5);
    for (var pass = 0; pass < 2 && idx < 0; pass++) {
      for (t = fromTrack; t < seq.videoTracks.numTracks; t++) if (arFree(seq.videoTracks[t], start, end)) { idx = t; break; }
      if (idx < 0 && pass === 0) { arEnsureTrack(Math.max(seq.videoTracks.numTracks, fromTrack) + 1); seq = arSeq(); }
    }
    if (idx < 0) return 'ERR|No empty video track, and Premiere refused to add one. Add a track manually (right-click the track header > Add Track).';
    var track = seq.videoTracks[idx];
    track.overwriteClip(item, start);
    for (var i = 0; i < track.clips.numItems; i++) {
      var c = track.clips[i];
      if (Math.abs(c.start.seconds - start) < 0.05) { if (still && dur > 0) c.end = arT(end); break; }
    }
    return 'OK|' + (idx + 1);
  } catch (e) { return 'ERR|' + e; }
}
// put a rendered file where the original video clip is (same track), keeping its Motion; the original is removed
function arReplace(path, track, start, still) {
  try {
    var seq = arSeq(), tr = seq.videoTracks[track], orig = null, i;
    for (i = 0; i < tr.clips.numItems; i++) if (Math.abs(tr.clips[i].start.seconds - start) < 0.05) { orig = tr.clips[i]; break; }
    if (!orig) return 'ERR|Original clip not found on V' + (track + 1) + '.';
    var item = arImportItem(path);
    if (!item) return 'ERR|Failed to import the file.';
    var p = arMotion(orig).properties, keep = [p[0].getValue(), p[1].getValue(), p[4].getValue()], ok = !p[0].isTimeVarying() && !p[1].isTimeVarying() && !p[4].isTimeVarying();
    orig.remove(false, false);                       // the linked audio stays
    tr.overwriteClip(item, start);
    for (i = 0; i < tr.clips.numItems; i++) {
      var c = tr.clips[i];
      if (Math.abs(c.start.seconds - start) < 0.05) {
        if (ok) { var q = arMotion(c).properties; q[0].setValue(keep[0], true); q[1].setValue(keep[1], true); q[4].setValue(keep[2], true); }
        break;
      }
    }
    return 'OK|' + (track + 1) + (ok ? '' : '|animated-motion-not-followed');
  } catch (e) { return 'ERR|' + e; }
}

// ---------- transform targets: the clip's Motion, or a Transform effect (added when missing)
function arTransform(item, create) {
  var c = item.components, i;
  for (i = 0; i < c.numItems; i++) if (c[i].matchName === 'AE.ADBE Geometry2') return c[i];
  if (!create) return null;
  app.enableQE();
  var seq = arSeq(), q = qe.project.getActiveSequence(), found = null, t, j;
  for (t = 0; t < seq.videoTracks.numTracks && !found; t++) {
    for (j = 0; j < seq.videoTracks[t].clips.numItems; j++) if (seq.videoTracks[t].clips[j] === item) { found = t; break; }
  }
  var qt = q.getVideoTrackAt(found || 0);
  for (j = 0; j < qt.numItems; j++) {
    var qi = qt.getItemAt(j);
    if (qi && Math.abs(qi.start.secs - item.start.seconds) < 0.05) { qi.addVideoEffect(qe.project.getVideoEffectByName('Transform')); break; }
  }
  c = item.components;
  for (i = 0; i < c.numItems; i++) if (c[i].matchName === 'AE.ADBE Geometry2') return c[i];
  return null;
}
// -> {pos, scale, scaleW, uniform, rot, anchor, norm} ; Transform lists: Anchor, Position, Uniform, Scale, ScaleW, Skew, SkewAxis, Rotation
function arTarget(item, which) {
  if (which === 'transform') {
    var tc = arTransform(item, true);
    if (!tc) throw new Error('Could not add the Transform effect. Add it to the clip manually.');
    var q = tc.properties, pv = q[1].getValue();
    return { pos: q[1], scale: q[3], scaleW: q[4], uniform: q[2], rot: q[7], anchor: q[0], norm: (Math.abs(pv[0]) <= 3 && Math.abs(pv[1]) <= 3) };
  }
  var p = arMotion(item).properties;
  return { pos: p[0], scale: p[1], scaleW: p[2], uniform: p[3], rot: p[4], anchor: p[5], norm: true };
}

// rows "t,dx,dy,rot,scale%" (t = sequence seconds, dx/dy px, rot deg added, scale % of the clip's own scale or -1)
// which = 'motion' | 'transform'; pivot = [fx, fy] source fractions the scale grows around, or -1 for the anchor
var AR_BASE = null;
function arWriteKeys(data, usePos, useRot, useScale, which, pivX, pivY, keep) {
  try {
    var sel = arSelected(), seq = arSeq();
    if (sel.length !== 1) return 'ERR|Select exactly one video clip.';
    var item = sel[0].item, T = arTarget(item, which || 'motion'), W = seq.frameSizeHorizontal, H = seq.frameSizeVertical, i, j;
    var rows = data.split(';'), use = [];
    for (i = 0; i < rows.length; i++) {
      var f = rows[i].split(','), t = parseFloat(f[0]);
      if (t >= item.start.seconds - 0.001 && t <= item.end.seconds + 0.001)
        use.push({ key: item.inPoint.seconds + t - item.start.seconds, dx: parseFloat(f[1]), dy: parseFloat(f[2]), r: parseFloat(f[3]), s: parseFloat(f[4]) });
    }
    if (!use.length) return 'ERR|Time is outside the selected clip.';
    var base = (keep && AR_BASE) ? AR_BASE : [T.pos.getValue(), T.rot.getValue(), T.scale.getValue()];
    AR_BASE = base;
    var sz = arSourceSize(item, seq), an = T.anchor.getValue(), rot0 = base[1] * Math.PI / 180;
    var ax = pivX >= 0 ? (pivX - an[0]) * sz[0] : 0, ay = pivY >= 0 ? (pivY - an[1]) * sz[1] : 0;   // pivot offset from the anchor, source px
    if (T.norm === false) { an = [an[0], an[1]]; }
    var params = [];
    if (usePos || (useScale && pivX >= 0)) params.push(T.pos);
    if (useRot) params.push(T.rot);
    if (useScale) params.push(T.scale);
    for (j = 0; j < params.length; j++) if (!params[j].isTimeVarying()) params[j].setTimeVarying(true);
    function key(param, time, value) { param.addKey(time); param.setValueAtKey(time, value, true); }
    var kx = T.norm ? W : 1, ky = T.norm ? H : 1;
    for (i = 0; i < use.length; i++) {
      var u = use[i], tm = arT(u.key), dx = usePos ? u.dx : 0, dy = usePos ? u.dy : 0;
      if (useScale && u.s > 0 && pivX >= 0) {                  // keep the chosen point still while scale changes
        var k = (base[2] / 100) * (1 - u.s / 100), px = k * ax, py = k * ay;
        dx += px * Math.cos(rot0) - py * Math.sin(rot0); dy += px * Math.sin(rot0) + py * Math.cos(rot0);
      }
      if (usePos || (useScale && pivX >= 0)) key(T.pos, tm, [base[0][0] + dx / kx, base[0][1] + dy / ky]);
      if (useRot) key(T.rot, tm, base[1] + u.r);
      if (useScale && u.s > 0) key(T.scale, tm, base[2] * u.s / 100);
    }
    return 'OK|' + use.length;
  } catch (e) { return 'ERR|' + e; }
}

// ---------- every animated property of the selected clip (any effect), for the curve picker
function arListKeyed() {
  try {
    var sel = arSelected();
    if (sel.length !== 1) return 'ERR|Select exactly one video clip.';
    var c = sel[0].item.components, out = [], i, j;
    for (i = 0; i < c.numItems; i++) {
      for (j = 0; j < c[i].properties.numItems; j++) {
        var p = c[i].properties[j], n = 0;
        try { if (p.isTimeVarying()) n = p.getKeys().length; } catch (e) {}
        if (n > 1) out.push([i, j, c[i].displayName, p.displayName, n].join('|'));
      }
    }
    return 'OK|' + out.join('\n');
  } catch (e) { return 'ERR|' + e; }
}
var AR_EASED = {};   // "clip@param" -> [a, b] segments already baked, so easing again starts from the real keyframes
function arEaseParams(list, samples, scope, head) {
  try {
    var sel = arSelected(), item, S = samples.split(','), n = S.length - 1, done = 0, P = list.split(';'), pi, k, i;
    if (sel.length !== 1) return 'ERR|Select exactly one video clip.';
    item = sel[0].item;
    for (pi = 0; pi < P.length; pi++) {
      var ij = P[pi].split(','), par = item.components[+ij[0]].properties[+ij[1]], id = item.start.seconds + '@' + P[pi];
      if (!par.isTimeVarying()) continue;
      var reg = AR_EASED[id] || [], keys = (par.getKeys() || []).slice(), ts = [];
      for (k = 0; k < keys.length; k++) ts.push(keys[k].seconds);
      var hs = item.inPoint.seconds + head - item.start.seconds, segs = [];
      // segments to ease: whole property, or only the one around the playhead
      for (k = 0; k < ts.length - 1; k++) segs.push([ts[k], ts[k + 1]]);
      if (scope === 'around') {
        var hit = null, r;
        for (r = 0; r < reg.length; r++) if (hs >= reg[r][0] - 1e-4 && hs <= reg[r][1] + 1e-4) hit = reg[r];
        for (k = 0; k < segs.length && !hit; k++) if (hs >= segs[k][0] - 1e-4 && hs <= segs[k][1] + 1e-4) hit = segs[k];
        segs = hit ? [hit] : [];
      } else segs = reg.concat(segs);
      var todo = [];                                           // merge: drop segments contained in an earlier baked one
      for (k = 0; k < segs.length; k++) {
        var inside = false;
        for (i = 0; i < todo.length; i++) if (segs[k][0] >= todo[i][0] - 1e-4 && segs[k][1] <= todo[i][1] + 1e-4) inside = true;
        if (!inside) todo.push(segs[k]);
      }
      for (k = 0; k < todo.length; k++) {
        var a = todo[k][0], b = todo[k][1], va = par.getValueAtKey(arT(a)), vb = par.getValueAtKey(arT(b));
        for (i = ts.length - 1; i >= 0; i--) if (ts[i] > a + 1e-4 && ts[i] < b - 1e-4) { try { par.removeKey(arT(ts[i])); } catch (e) {} }   // clear an older bake
        for (i = 1; i < n; i++) {
          var e = parseFloat(S[i]), tm = arT(a + (b - a) * i / n), out;
          if (typeof va === 'object') { out = []; for (var d = 0; d < va.length; d++) out.push(va[d] + (vb[d] - va[d]) * e); }
          else out = va + (vb - va) * e;
          par.addKey(tm); par.setValueAtKey(tm, out, true);
        }
        var found = false;
        for (i = 0; i < reg.length; i++) if (Math.abs(reg[i][0] - a) < 1e-4 && Math.abs(reg[i][1] - b) < 1e-4) found = true;
        if (!found) reg.push([a, b]);
      }
      AR_EASED[id] = reg;
      if (todo.length) done++;
    }
    return done ? 'OK|' + done : 'ERR|No keyframe segment was eased (check the playhead: it must be between two keyframes).';
  } catch (e) { return 'ERR|' + e; }
}

// ---------- Null (After Effects style): a transparent controller clip + children that follow it
var AR_NULLS = {};
function arNullKey(c) { return c.start.seconds + ''; }
function arNullClip(track, start) {
  var tr = arSeq().videoTracks[track];
  for (var i = 0; i < tr.clips.numItems; i++) if (Math.abs(tr.clips[i].start.seconds - start) < 0.05) return tr.clips[i];
  return null;
}
// null = clip on (track,start); children = "track,start;track,start" ; captures their current motion as the base pose
function arNullParent(nTrack, nStart, kids) {
  try {
    var N = arNullClip(nTrack, nStart), seq = arSeq(), L = kids.split(';'), i, reg = [];
    if (!N) return 'ERR|Null not found. Select the Null clip and try again.';
    var np = arMotion(N).properties;
    var base = { pos: np[0].getValue(), rot: np[4].getValue(), scale: np[1].getValue() };
    for (i = 0; i < L.length; i++) {
      var a = L[i].split(','), c = arNullClip(+a[0], +a[1]);
      if (!c || c === N) continue;
      var p = arMotion(c).properties;
      if (p[0].isTimeVarying() || p[1].isTimeVarying() || p[4].isTimeVarying()) continue;   // animated children: left alone
      reg.push({ track: +a[0], start: +a[1], pos: p[0].getValue(), rot: p[4].getValue(), scale: p[1].getValue() });
    }
    if (!reg.length) return 'ERR|No child clips (animated clips are skipped).';
    AR_NULLS[nTrack + '@' + nStart] = { base: base, kids: reg };
    return 'OK|' + reg.length;
  } catch (e) { return 'ERR|' + e; }
}
// bake the null's motion (every frame over its length) into the children
function arNullSync(nTrack, nStart) {
  try {
    var reg = AR_NULLS[nTrack + '@' + nStart], seq = arSeq(), N = arNullClip(nTrack, nStart);
    if (!reg || !N) return 'ERR|This Null has no children yet. Click "Make selected clips children of Null" first (this info is lost when Premiere is closed).';
    var np = arMotion(N).properties, W = seq.frameSizeHorizontal, H = seq.frameSizeVertical, fps = arFps(seq), n = 0;
    var t0 = N.start.seconds, t1 = N.end.seconds, step = 1 / fps, ts = [], t;
    var nKeyed = np[0].isTimeVarying() || np[1].isTimeVarying() || np[4].isTimeVarying();
    if (!nKeyed) return 'ERR|The Null has no keyframes yet. Animate the Null (Position/Scale/Rotation) with keyframes first.';
    for (t = t0; t < t1 - 1e-4; t += step) ts.push(t);
    if (ts.length > 1500) { step = (t1 - t0) / 1500; ts = []; for (t = t0; t < t1 - 1e-4; t += step) ts.push(t); }
    for (var k = 0; k < reg.kids.length; k++) {
      var kd = reg.kids[k], c = arNullClip(kd.track, kd.start);
      if (!c) continue;
      var p = arMotion(c).properties, i;
      var params = [p[0], p[1], p[4]];
      for (i = 0; i < 3; i++) { if (params[i].isTimeVarying()) { try { params[i].setTimeVarying(false); } catch (e) {} } params[i].setTimeVarying(true); }
      for (i = 0; i < ts.length; i++) {
        var tt = ts[i];
        if (tt < c.start.seconds || tt >= c.end.seconds) continue;
        var local = arT(N.inPoint.seconds + tt - t0), tm = arT(c.inPoint.seconds + tt - c.start.seconds);
        var npos = np[0].getValueAtTime(local), nrot = np[4].getValueAtTime(local), nsc = np[1].getValueAtTime(local);
        var dr = (nrot - reg.base.rot) * Math.PI / 180, ks = nsc / reg.base.scale;
        var ox = (kd.pos[0] - reg.base.pos[0]) * W, oy = (kd.pos[1] - reg.base.pos[1]) * H;
        var rx = ks * (ox * Math.cos(dr) - oy * Math.sin(dr)), ry = ks * (ox * Math.sin(dr) + oy * Math.cos(dr));
        p[0].addKey(tm); p[0].setValueAtKey(tm, [npos[0] + rx / W, npos[1] + ry / H], true);
        p[1].addKey(tm); p[1].setValueAtKey(tm, kd.scale * ks, true);
        p[4].addKey(tm); p[4].setValueAtKey(tm, kd.rot + (nrot - reg.base.rot), true);
      }
      n++;
    }
    return 'OK|' + n;
  } catch (e) { return 'ERR|' + e; }
}
function arNullRelease(nTrack, nStart) {
  try {
    var reg = AR_NULLS[nTrack + '@' + nStart], n = 0;
    if (!reg) return 'ERR|This Null has no children yet.';
    for (var k = 0; k < reg.kids.length; k++) {
      var kd = reg.kids[k], c = arNullClip(kd.track, kd.start);
      if (!c) continue;
      var p = arMotion(c).properties, params = [p[0], p[1], p[4]], i;
      for (i = 0; i < 3; i++) { try { params[i].setTimeVarying(false); } catch (e) {} }
      p[0].setValue(kd.pos, true); p[1].setValue(kd.scale, true); p[4].setValue(kd.rot, true); n++;
    }
    delete AR_NULLS[nTrack + '@' + nStart];
    return 'OK|' + n;
  } catch (e) { return 'ERR|' + e; }
}
