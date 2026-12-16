// Node Grade host script (Premiere Pro 2023). ES3 only.
// Every function returns "OK|..." or "ERR|...".

function ngMotion(item) {
  var c = item.components;
  for (var i = 0; i < c.numItems; i++) {
    if (c[i].matchName === 'AE.ADBE Motion') return c[i];
  }
  return null;
}

// Motion params are fixed order: 0 Position, 1 Scale, 2 Scale Width, 3 Uniform, 4 Rotation
function ngSelected() {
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

function ngGetClip() {
  try {
    var sel = ngSelected();
    if (sel.length !== 1) return 'ERR|Select exactly one video clip in the timeline.';
    var item = sel[0].item, seq = app.project.activeSequence;
    var media = item.projectItem ? item.projectItem.getMediaPath() : '';
    if (!media) return 'ERR|This clip has no video file (text/graphic/nest).';
    if (item.getSpeed && item.getSpeed() !== 1) return 'ERR|Clip speed must be 100%. Export or nest clips whose speed was changed first.';
    var p = ngMotion(item).properties;
    var pos = p[0].getValue();
    var animated = (p[0].isTimeVarying() || p[1].isTimeVarying() || p[4].isTimeVarying()) ? 1 : 0;
    return 'OK|' + [media, item.start.seconds, item.end.seconds, item.inPoint.seconds, item.outPoint.seconds,
      sel[0].track, seq.frameSizeHorizontal, seq.frameSizeVertical,
      pos[0], pos[1], p[1].getValue(), p[4].getValue(), animated, app.project.path, ngFps(seq)].join('\t');
  } catch (e) { return 'ERR|' + e; }
}

function ngFindMedia(bin, path) {
  var want = path.replace(/\\/g, '/').toLowerCase();
  for (var i = 0; i < bin.children.numItems; i++) {
    var c = bin.children[i];
    var m = '';
    try { m = c.getMediaPath(); } catch (e) {}
    if (m && m.replace(/\\/g, '/').toLowerCase() === want) return c;
    if (c.type === 2) { var f = ngFindMedia(c, path); if (f) return f; }
  }
  return null;
}

function ngTrackFree(track, start, end) {
  for (var i = 0; i < track.clips.numItems; i++) {
    var c = track.clips[i];
    if (c.start.seconds < end - 0.001 && c.end.seconds > start + 0.001) return false;
  }
  return true;
}

function ngInsert(path, start, end, srcTrack, x, y, scale, rot) {
  try {
    var seq = app.project.activeSequence, idx = -1;
    for (var t = srcTrack + 1; t < seq.videoTracks.numTracks; t++) {
      if (ngTrackFree(seq.videoTracks[t], start, end)) { idx = t; break; }
    }
    if (idx < 0) return 'ERR|No empty track above the clip. Add a video track first.';
    var item = ngFindMedia(app.project.rootItem, path);
    if (!item) {
      app.project.importFiles([path], true, app.project.rootItem, false);
      item = ngFindMedia(app.project.rootItem, path);
    }
    if (!item) return 'ERR|Failed to import the render.';
    var track = seq.videoTracks[idx];
    track.overwriteClip(item, start);
    for (var i = 0; i < track.clips.numItems; i++) {
      var c = track.clips[i];
      if (Math.abs(c.start.seconds - start) < 0.05) {
        var p = ngMotion(c).properties;
        p[0].setValue([x, y], true);
        p[1].setValue(scale, true);
        p[4].setValue(rot, true);
      }
    }
    return 'OK|' + (idx + 1);
  } catch (e) { return 'ERR|' + e; }
}

function ngFps(seq) {
  try { var f = seq.getSettings().videoFrameRate; if (f && f.seconds > 0) return 1 / f.seconds; } catch (e) {}
  return 30;
}
