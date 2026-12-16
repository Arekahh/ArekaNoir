// Mask Tracker host script (Premiere Pro 2023). ES3 only.
// Every function returns "OK|..." or "ERR|...".

function mtMotion(item) {
  var c = item.components;
  for (var i = 0; i < c.numItems; i++) {
    if (c[i].matchName === 'AE.ADBE Motion') return c[i];
  }
  return null;
}

// Motion params are fixed order: 0 Position, 1 Scale, 2 Scale Width, 3 Uniform, 4 Rotation
function mtSelected() {
  var seq = app.project.activeSequence, out = [];
  if (!seq) return out;
  for (var t = 0; t < seq.videoTracks.numTracks; t++) {
    var clips = seq.videoTracks[t].clips;
    for (var i = 0; i < clips.numItems; i++) {
      if (clips[i].isSelected()) out.push({ item: clips[i], track: t });
    }
  }
  return out;
}

function mtGetClip() {
  try {
    var sel = mtSelected();
    if (sel.length !== 1) return 'ERR|Select exactly one video clip in the timeline.';
    var item = sel[0].item, seq = app.project.activeSequence;
    var media = item.projectItem ? item.projectItem.getMediaPath() : '';
    if (!media) return 'ERR|This clip has no video file (text/graphic/nest).';
    var still = /\.(png|jpe?g|bmp|webp|tiff?)$/i.test(media);
    if (!still && item.getSpeed && item.getSpeed() !== 1) return 'ERR|Clip speed must be 100%. Export or nest clips whose speed was changed first.';
    var p = mtMotion(item).properties;
    var pos = p[0].getValue();
    var animated = (p[0].isTimeVarying() || p[1].isTimeVarying() || p[4].isTimeVarying()) ? 1 : 0;
    return 'OK|' + [media, item.start.seconds, item.end.seconds, item.inPoint.seconds, item.outPoint.seconds,
      sel[0].track, seq.frameSizeHorizontal, seq.frameSizeVertical,
      pos[0], pos[1], p[1].getValue(), p[4].getValue(), animated, app.project.path].join('\t');
  } catch (e) { return 'ERR|' + e; }
}

function mtFindMedia(bin, path) {
  var want = path.replace(/\\/g, '/').toLowerCase();
  for (var i = 0; i < bin.children.numItems; i++) {
    var c = bin.children[i];
    var m = '';
    try { m = c.getMediaPath(); } catch (e) {}
    if (m && m.replace(/\\/g, '/').toLowerCase() === want) return c;
    if (c.type === 2) { var f = mtFindMedia(c, path); if (f) return f; }
  }
  return null;
}

function mtTrackFree(track, start, end) {
  for (var i = 0; i < track.clips.numItems; i++) {
    var c = track.clips[i];
    if (c.start.seconds < end - 0.001 && c.end.seconds > start + 0.001) return false;
  }
  return true;
}

function mtInsertMatte(path, start, end, srcTrack, x, y, scale, rot) {
  try {
    var seq = app.project.activeSequence, idx = -1;
    for (var t = srcTrack + 1; t < seq.videoTracks.numTracks; t++) {
      if (mtTrackFree(seq.videoTracks[t], start, end)) { idx = t; break; }
    }
    if (idx < 0) return 'ERR|No empty track above the clip. Add a video track first.';
    var item = mtFindMedia(app.project.rootItem, path);
    if (!item) {
      app.project.importFiles([path], true, app.project.rootItem, false);
      item = mtFindMedia(app.project.rootItem, path);
    }
    if (!item) return 'ERR|Failed to import the matte.';
    var track = seq.videoTracks[idx];
    track.overwriteClip(item, start);
    for (var i = 0; i < track.clips.numItems; i++) {
      var c = track.clips[i];
      if (Math.abs(c.start.seconds - start) < 0.05) {
        var p = mtMotion(c).properties;
        p[0].setValue([x, y], true);
        p[1].setValue(scale, true);
        p[4].setValue(rot, true);
        if (/\.(png|jpe?g)$/i.test(path)) { var e = new Time(); e.seconds = end; c.end = e; }  // still: stretch to the source clip
      }
    }
    return 'OK|' + (idx + 1);
  } catch (e) { return 'ERR|' + e; }
}

// data rows: time(s), x(px), y(px), scale, angle(deg) of the tracked object in the sequence.
// The target is treated as glued to the object: its offset turns and grows with it.
function mtApplyMotion(data, usePos, useRot, useScale) {
  try {
    var sel = mtSelected();
    if (sel.length !== 1) return 'ERR|Select exactly one target clip (text/sticker) in the timeline.';
    var item = sel[0].item, seq = app.project.activeSequence;
    var W = seq.frameSizeHorizontal, H = seq.frameSizeVertical;
    var p = mtMotion(item).properties;
    var rows = data.split(';'), use = [], i, j;
    for (i = 0; i < rows.length; i++) {
      var f = rows[i].split(',');
      var t = parseFloat(f[0]);
      if (t >= item.start.seconds - 0.001 && t < item.end.seconds - 0.001) {
        use.push({ key: item.inPoint.seconds + t - item.start.seconds,
          x: parseFloat(f[1]), y: parseFloat(f[2]), s: parseFloat(f[3]), a: parseFloat(f[4]) });
      }
    }
    if (!use.length) return 'ERR|The target clip does not overlap in time with the tracked clip.';

    var first = new Time();
    first.seconds = use[0].key;
    function base(param) { return param.isTimeVarying() ? param.getValueAtTime(first) : param.getValue(); }
    var pos = base(p[0]), scale = base(p[1]), scaleW = base(p[2]), uniform = p[3].getValue(), rot = base(p[4]);
    var offX = pos[0] * W - use[0].x, offY = pos[1] * H - use[0].y;

    var params = [];
    if (usePos) params.push(p[0]);
    if (useRot) params.push(p[4]);
    if (useScale) { params.push(p[1]); if (!uniform) params.push(p[2]); }
    for (j = 0; j < params.length; j++) {
      params[j].setTimeVarying(false);
      params[j].setTimeVarying(true);
    }
    function key(param, time, value) {
      param.addKey(time);
      param.setValueAtKey(time, value, true);
    }
    for (i = 0; i < use.length; i++) {
      var u = use[i], time = new Time();
      time.seconds = u.key;
      var k = u.s / use[0].s, da = u.a - use[0].a;
      if (usePos) {
        var r = useRot ? da * Math.PI / 180 : 0, g = useScale ? k : 1;
        key(p[0], time, [(u.x + g * (offX * Math.cos(r) - offY * Math.sin(r))) / W,
                         (u.y + g * (offX * Math.sin(r) + offY * Math.cos(r))) / H]);
      }
      if (useRot) key(p[4], time, rot + da);
      if (useScale) {
        key(p[1], time, scale * k);
        if (!uniform) key(p[2], time, scaleW * k);
      }
    }
    return 'OK|' + use.length;
  } catch (e) { return 'ERR|' + e; }
}
