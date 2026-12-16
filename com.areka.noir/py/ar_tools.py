"""ArekaNoir toolkit worker (no torch): beats, speed ramp, camera shake render, stabilizer, layers, subtitles.

One JSON request per stdin line, JSON lines on stdout. The idea of each tool follows the public feature list of
kerf (MIT) and the subtitle flow of auto-subs (MIT); the code here is written for ArekaNoir.
"""
import json, math, os, re, subprocess, sys, tempfile, uuid
import cv2
import imageio_ffmpeg
import numpy as np

FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
NOWIN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def emit(**o):
    sys.__stdout__.write(json.dumps(o) + "\n")
    sys.__stdout__.flush()


def ff(*args, cwd=None):
    p = subprocess.run([FFMPEG, "-y", "-loglevel", "error", *map(str, args)], capture_output=True, text=True,
                       errors="replace", stdin=subprocess.DEVNULL, cwd=cwd, creationflags=NOWIN)
    if p.returncode:
        raise RuntimeError("ffmpeg failed: " + p.stderr[-400:])


def probe(path):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise RuntimeError("could not open file: " + path)
    w, h = int(cap.get(3)), int(cap.get(4))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    cap.release()
    return w, h, fps


def uid():
    return uuid.uuid4().hex[:6]


# ------------------------------------------------------------------ curves (value + speed graph)
PRESETS = {"linear": (0, 0, 1, 1), "ease_in": (.42, 0, 1, 1), "ease_out": (0, 0, .58, 1),
           "ease_in_out": (.42, 0, .58, 1), "snappy": (.2, .9, .1, 1)}


def bezier(spec):
    """'ease_in', 'x1,y1,x2,y2' (CSS cubic-bezier) or a list of equally spaced samples -> f(x) on [0,1]."""
    if isinstance(spec, (list, tuple)):
        ys = np.asarray(spec, np.float64)
        xs = np.linspace(0, 1, len(ys))
        return lambda x: float(np.interp(x, xs, ys))
    x1, y1, x2, y2 = PRESETS.get(spec) or [float(v) for v in str(spec).split(",")]
    bx = lambda t: 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3
    by = lambda t: 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3

    def f(x):
        lo, hi = 0.0, 1.0
        for _ in range(40):
            mid = (lo + hi) / 2
            lo, hi = (mid, hi) if bx(mid) < x else (lo, mid)
        return by((lo + hi) / 2)
    return f


def speed_curve(preset, curve, lo, hi):
    """source progress u in 0..1 -> speed in %."""
    c = bezier(curve if preset == "custom" else {"speedramp": "ease_in_out", "ease_in_out": "ease_in_out"}.get(preset, preset))
    c0 = c
    c = lambda x: min(1.0, max(0.0, c0(x)))                       # speed stays between min and max, so overshoot is clipped
    bump = lambda u: c(2 * u) if u < .5 else c(2 - 2 * u)
    if preset == "speedramp":
        return lambda u: hi - (hi - lo) * bump(u)               # fast, slow in the middle, fast
    if preset == "ease_in_out":
        return lambda u: lo + (hi - lo) * bump(u)
    if preset == "ease_out":
        return lambda u: hi - (hi - lo) * c(u)
    return lambda u: lo + (hi - lo) * c(u)


def ramp_expr(dur, speed, n=32):
    b = [dur * k / n for k in range(n + 1)]
    s = [max(1.0, speed((k + .5) / n)) / 100 for k in range(n)]
    o = [0.0]
    for k in range(n):
        o.append(o[-1] + (b[k + 1] - b[k]) / s[k])
    e = "%.5f+(T-%.5f)/%.5f" % (o[n - 1], b[n - 1], s[n - 1])
    for k in range(n - 2, -1, -1):
        e = "if(lt(T,%.5f),%.5f+(T-%.5f)/%.5f,%s)" % (b[k + 1], o[k], b[k], s[k], e)
    return e, o[n]


def cmd_ramp(r):
    """Bake a speed-ramped copy of the clip's source range."""
    _, _, fps = probe(r["video"])
    fps = r.get("fps") or fps
    expr, out_dur = ramp_expr(r["dur"], speed_curve(r["preset"], r.get("curve", "ease_in_out"), float(r["min"]), float(r["max"])))
    os.makedirs(r["outdir"], exist_ok=True)
    out = os.path.join(r["outdir"], "ramp_%s.mov" % uid())
    vf = "setpts=PTS-STARTPTS,setpts='(%s)/TB',fps=%.4f" % (expr, fps)
    ff("-ss", "%.4f" % r["start"], "-t", "%.4f" % r["dur"], "-i", r["video"], "-vf", vf, "-an",
       "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", out)
    return dict(type="ramp", file=out, duration=out_dur)


def cmd_curve(r):
    """Sample an easing curve so the panel can draw it and the host can write keyframes."""
    f = bezier(r["curve"])
    n = int(r.get("n", 16))
    return dict(type="curve", values=[f(i / n) for i in range(n + 1)])


# ------------------------------------------------------------------ beats
def decode_audio(path, start=0.0, dur=None, sr=22050):
    cmd = [FFMPEG, "-loglevel", "error", "-ss", "%.3f" % start]
    if dur:
        cmd += ["-t", "%.3f" % dur]
    cmd += ["-i", path, "-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"]
    p = subprocess.run(cmd, capture_output=True, stdin=subprocess.DEVNULL, creationflags=NOWIN)
    a = np.frombuffer(p.stdout, np.float32)
    if len(a) < sr:
        raise RuntimeError("audio is too short or missing")
    return a


def beat_times(a, sr=22050, hop=512):
    """Spectral-flux onsets, tempo from autocorrelation (70-180 BPM), beat grid on the best phase."""
    n = 2048
    win = np.hanning(n).astype(np.float32)
    count = (len(a) - n) // hop
    flux, prev = np.zeros(count, np.float32), None
    for i in range(0, count, 2048):
        idx = np.arange(i, min(count, i + 2048))
        fr = np.stack([a[j * hop:j * hop + n] for j in idx]) * win
        spec = np.log1p(np.abs(np.fft.rfft(fr, axis=1)))
        d = np.diff(spec, axis=0, prepend=spec[:1] if prev is None else prev)
        flux[idx] = np.maximum(0, d).sum(1)
        prev = spec[-1:]
    flux = (flux - flux.mean()) / (flux.std() + 1e-9)
    fps = sr / hop
    lo, hi = int(fps * 60 / 180), int(fps * 60 / 70)
    ac = np.array([flux[:len(flux) - l] @ flux[l:] for l in range(lo, hi + 1)])
    k = lo + int(np.argmax(ac))
    period = float(k)
    if 0 < k - lo < len(ac) - 1:                                  # parabolic refinement
        y0, y1, y2 = ac[k - lo - 1:k - lo + 2]
        den = y0 - 2 * y1 + y2
        period += 0.5 * (y0 - y2) / den if den else 0
    nb = int(len(flux) / period)
    phase = int(np.argmax([flux[np.minimum(len(flux) - 1, (i + np.arange(nb) * period).astype(int))].sum()
                           for i in range(int(period))]))
    lag = (hop + n / 2) / sr
    return [(phase + j * period) / fps + lag for j in range(int((len(flux) - phase) / period) + 1)], 60 * fps / period


def cmd_beats(r):
    a = decode_audio(r["audio"], r.get("start", 0.0), r.get("dur"))
    times, bpm = beat_times(a)
    return dict(type="beats", bpm=round(float(bpm), 1), times=[round(float(t), 4) for t in times])


# ------------------------------------------------------------------ camera shake (rendered: flash + RGB split)
def cmd_shake_render(r):
    w, h, fps = probe(r["video"])
    ks = min(w, h) / 1080
    z = float(r.get("zoom", 108)) / 100
    f, A, R = float(r["frequency"]), float(r["amplitude"]) * ks, float(r["rotation"])
    ev = [(a, b) for a, b in r["events"]]                         # clip-relative seconds
    env = "+".join("between(t,%.3f,%.3f)*pow(max(0,1-(t-%.3f)/%.3f),%.2f)" % (a, b, a, max(b - a, .01), 1 + 3 * float(r["decay"]))
                   for a, b in ev) or "0"
    wob = lambda ph, amp: "%f*(%s)*(sin(2*PI*%g*t+%.2f)+0.5*sin(2*PI*%g*t+%.2f))/1.5" % (amp, env, f, ph, f * 1.7, ph + 1.3)
    axis = r.get("axis", "hv")
    mx = 0 if axis in ("vertical", "scale") else 1
    my = 0 if axis in ("horizontal", "scale") else 1
    mr = 1 if axis in ("all", "custom") else 0
    vf = ("scale=trunc(iw*%.3f/2)*2:trunc(ih*%.3f/2)*2,rotate='(%s)*PI/180',"
          "crop=trunc(in_w/%.3f/2)*2:trunc(in_h/%.3f/2)*2:'(in_w-out_w)/2+%s':'(in_h-out_h)/2+%s'"
          % (z, z, wob(2, R * mr), z, z, wob(0, A * mx), wob(4, A * my)))
    if float(r.get("flash", 0)) > 0:
        fl = "+".join("between(t,%.3f,%.3f)*(1-(t-%.3f)/0.12)" % (a, a + .12, a) for a, _ in ev)
        vf += ",eq=brightness='%.2f*(%s)':eval=frame" % (float(r["flash"]) / 100, fl)
    if float(r.get("chromatic", 0)) > 0:
        c = max(1, round(float(r["chromatic"]) * ks))
        vf += ",rgbashift=rh=%d:bh=%d:enable='gt(%s,0.05)'" % (c, -c, env)
    os.makedirs(r["outdir"], exist_ok=True)
    out = os.path.join(r["outdir"], "shake_%s.mov" % uid())
    ff("-ss", "%.4f" % r["start"], "-t", "%.4f" % r["dur"], "-i", r["video"], "-vf", vf, "-an",
       "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", out)
    return dict(type="shake", file=out)


# ------------------------------------------------------------------ stabilizer
def has_filter(name):
    p = subprocess.run([FFMPEG, "-hide_banner", "-filters"], capture_output=True, text=True, errors="replace",
                       stdin=subprocess.DEVNULL, creationflags=NOWIN)
    return " " + name + " " in p.stdout


def cmd_stabilize(r):
    os.makedirs(r["outdir"], exist_ok=True)
    tag = uid()
    out = os.path.join(r["outdir"], "stab_%s.mov" % tag)
    smooth = max(1, int(round(float(r.get("smooth", 50)) / 100 * 30)))       # percent -> frames
    enc = ["-an", "-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", out]
    src = ["-ss", "%.4f" % r["start"], "-t", "%.4f" % r["dur"], "-i", r["video"]]
    if has_filter("vidstabdetect"):
        trf = "stab_%s.trf" % tag                                           # relative name: no drive colon in filters
        ff(*src, "-vf", "vidstabdetect=shakiness=5:accuracy=15:result=" + trf, "-f", "null", "-", cwd=r["outdir"])
        ff(*src, "-vf", "vidstabtransform=input=%s:smoothing=%d:optzoom=1,unsharp=5:5:0.6:3:3:0.3" % (trf, smooth), *enc, cwd=r["outdir"])
        method = "vidstab"
    else:
        ff(*src, "-vf", "deshake=rx=64:ry=64:edge=mirror", *enc)
        method = "deshake"
    return dict(type="stabilize", file=out, method=method)


# ------------------------------------------------------------------ generated layers
def hexbgr(h):
    h = h.lstrip("#")
    return [int(h[i:i + 2], 16) for i in (4, 2, 0)]


def cmd_layer(r):
    W, H, kind = int(r["width"]), int(r["height"]), r["kind"]
    col, col2, op = hexbgr(r.get("color", "#000000")), hexbgr(r.get("color2", "#FFFFFF")), float(r.get("opacity", 100)) / 100
    img = np.zeros((H, W, 4), np.uint8)
    a = int(255 * op)
    if kind == "solid":
        img[..., :3], img[..., 3] = col, a
    elif kind == "gradient":
        t = np.linspace(0, 1, H, dtype=np.float32)[:, None, None]
        img[..., :3] = (np.array(col) * (1 - t) + np.array(col2) * t).astype(np.uint8)
        img[..., 3] = a
    elif kind == "vignette":
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        d = np.sqrt(((xx - W / 2) / (W / 2)) ** 2 + ((yy - H / 2) / (H / 2)) ** 2) / math.sqrt(2)
        img[..., :3] = col
        img[..., 3] = (np.clip((d - .35) / .65, 0, 1) ** 1.6 * a).astype(np.uint8)
    elif kind == "bars":
        bar = max(0, int((H - W / float(r.get("aspect", 2.39))) / 2))
        if bar:
            img[:bar, :, :3] = img[H - bar:, :, :3] = col
            img[:bar, :, 3] = img[H - bar:, :, 3] = 255
    elif kind == "thirds":
        t = max(2, W // 640)
        for k in (1, 2):
            cv2.line(img, (W * k // 3, 0), (W * k // 3, H), (*col2, 255), t)
            cv2.line(img, (0, H * k // 3), (W, H * k // 3), (*col2, 255), t)
    elif kind != "null":
        raise RuntimeError("unknown layer kind: " + kind)
    os.makedirs(r["outdir"], exist_ok=True)
    out = os.path.join(r["outdir"], "layer_%s_%s.png" % (kind, uid()))
    cv2.imencode(".png", img)[1].tofile(out)
    return dict(type="layer", file=out)


# ------------------------------------------------------------------ subtitles (faster-whisper, local)
def srt_time(t):
    ms = int(round(max(0.0, t) * 1000))
    return "%02d:%02d:%02d,%03d" % (ms // 3600000, ms // 60000 % 60, ms // 1000 % 60, ms % 1000)


def group_words(words, per):
    """Group word timings into subtitle lines of `per` words."""
    out = []
    for i in range(0, len(words), per):
        g = words[i:i + per]
        out.append([g[0]["start"], g[-1]["end"], " ".join(w["word"].strip() for w in g)])
    return out


def wrap_text(text, width, max_lines):
    if not width:
        return text
    lines, cur = [], ""
    for w in text.split():
        if cur and len(cur) + 1 + len(w) > width:
            lines.append(cur)
            cur = w
        else:
            cur = (cur + " " + w).strip()
    lines.append(cur)
    if max_lines and len(lines) > max_lines:                      # squeeze the overflow into the last allowed line
        lines = lines[:max_lines - 1] + [" ".join(lines[max_lines - 1:])]
    return "\n".join(lines)


def style_lines(lines, o):
    """Case, punctuation, censoring, wrapping, minimum length, all on [start, end, text]."""
    bad = [w.strip().lower() for w in re.split(r"[,\n]", o.get("censor", "")) if w.strip()]
    out = []
    for a, b, t in lines:
        t = " ".join(t.split())
        if o.get("no_punct"):
            t = re.sub(r"[^\w\s'-]", "", t, flags=re.UNICODE)
        for w in bad:
            t = re.sub(r"\b%s\b" % re.escape(w), w[0] + "*" * (len(w) - 1), t, flags=re.I)
        case = o.get("case", "")
        t = t.upper() if case == "upper" else t.lower() if case == "lower" else t.title() if case == "title" else t
        if not t.strip():
            continue
        out.append([a, b, wrap_text(t, int(o.get("max_chars") or 0), int(o.get("max_lines") or 0))])
    mind = float(o.get("min_dur", 0))
    for i, l in enumerate(out):                                   # no flicker: stretch short lines up to the next one
        if l[1] - l[0] < mind:
            l[1] = min(l[0] + mind, out[i + 1][0] if i + 1 < len(out) else l[0] + mind)
    return out


def cmd_subs(r):
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:                                      # not only ImportError: broken DLLs, wrong Python
        raise RuntimeError("faster-whisper could not be loaded by this Python (%s).\nPython: %s\nError: %s: %s\n"
                           "Install it into the same Python: \"%s\" -m pip install faster-whisper"
                           % (type(exc).__name__, sys.executable, type(exc).__name__, exc, sys.executable))
    gpu = False
    try:
        import ctranslate2
        gpu = ctranslate2.get_cuda_device_count() > 0
    except Exception:
        pass
    emit(type="progress", label="Loading model " + r["model"], i=0, n=0)
    try:
        model = WhisperModel(r["model"], device="cuda" if gpu else "cpu", compute_type="float16" if gpu else "int8")
    except Exception as exc:
        if not gpu:
            raise
        model = WhisperModel(r["model"], device="cpu", compute_type="int8")      # CUDA libs missing: fall back
        gpu = False
    segments = r.get("segments") or [dict(video=r["video"], start=r["start"], dur=r["dur"], offset=0.0)]
    lines, words = [], []
    for k, sg in enumerate(segments):
        emit(type="progress", label="Preparing audio %d/%d" % (k + 1, len(segments)), i=0, n=0)
        wav = os.path.join(tempfile.gettempdir(), "ar_subs_%s.wav" % uid())
        try:
            ff("-ss", "%.4f" % sg["start"], "-t", "%.4f" % sg["dur"], "-i", sg["video"], "-vn", "-ac", "1", "-ar", "16000", wav)
        except RuntimeError:
            continue                                              # a clip without an audio stream
        try:
            segs, info = model.transcribe(wav, language=r.get("lang") or None,
                                          task="translate" if r.get("translate") else "transcribe",
                                          word_timestamps=bool(r.get("per_words")), vad_filter=bool(r.get("vad", True)),
                                          initial_prompt=r.get("prompt") or None)
            total = max(info.duration, 0.1)
            for s in segs:
                emit(type="progress", label="Transcribing %d/%d" % (k + 1, len(segments)), i=int(min(s.end, total) * 10), n=int(total * 10))
                off = float(sg.get("offset", 0.0)) + float(r.get("shift", 0.0))
                if r.get("per_words"):
                    words += [dict(start=w.start + off, end=w.end + off, word=w.word) for w in (s.words or [])]
                else:
                    lines.append([s.start + off, s.end + off, s.text.strip()])
        finally:
            try:
                os.remove(wav)
            except OSError:
                pass
    if r.get("per_words"):
        words.sort(key=lambda w: w["start"])
        lines = group_words(words, int(r["per_words"]))
    lines.sort(key=lambda l: l[0])
    lines = style_lines(lines, r)
    if not lines:
        raise RuntimeError("no speech detected")
    os.makedirs(r["outdir"], exist_ok=True)
    out = os.path.join(r["outdir"], "subtitle_%s.srt" % uid())
    with open(out, "w", encoding="utf-8") as f:
        for i, (a, b, t) in enumerate(lines, 1):
            f.write("%d\n%s --> %s\n%s\n\n" % (i, srt_time(a), srt_time(b), t))
    return dict(type="subs", file=out, lines=len(lines), lang=info.language, gpu=gpu)


COMMANDS = {"ramp": cmd_ramp, "curve": cmd_curve, "beats": cmd_beats, "shake": cmd_shake_render,
            "stabilize": cmd_stabilize, "layer": cmd_layer, "subs": cmd_subs}


def main():
    sys.stdout = sys.stderr
    emit(type="ready")
    for line in iter(sys.stdin.readline, ""):
        if not line.strip():
            continue
        try:
            req = json.loads(line)
            emit(**COMMANDS[req["cmd"]](req))
        except Exception as exc:
            emit(type="error", message=str(exc) or type(exc).__name__)


if __name__ == "__main__":
    main()
