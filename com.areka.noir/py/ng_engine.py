"""Node Grade engine. One long-running process: JSON request per stdin line.

The same apply_graph() renders the preview, the final video and the LUT, so what
the panel shows is what gets written to disk.
"""
import base64, colorsys, json, math, os, subprocess, sys, tempfile, uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import cv2
import imageio_ffmpeg
import numpy as np

FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
NOWINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
LUMA = np.array([0.2126, 0.7152, 0.0722], np.float32)


def emit(**obj):
    sys.__stdout__.write(json.dumps(obj) + "\n")
    sys.__stdout__.flush()


# ---------------------------------------------------------------- video I/O
def probe(path):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise RuntimeError("could not open video: " + path)
    ok, frame = cap.read()
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    cap.release()
    if not ok:
        raise RuntimeError("could not read video")
    return frame.shape[1], frame.shape[0], fps


def matrix_for(h):
    return "bt709" if h >= 720 else "bt601"


def reader(path, start, frames, w, h, src_h, fps):
    """Yield float32 RGB 0..1 frames, decoded by ffmpeg with an explicit matrix."""
    seek = max(0.0, start - 0.5 / fps)
    cmd = [FFMPEG, "-loglevel", "error", "-ss", "%.6f" % seek, "-i", path, "-frames:v", str(frames),
           "-vf", "scale=%d:%d:in_color_matrix=%s:flags=bicubic+accurate_rnd+full_chroma_int,format=rgb48le"
           % (w, h, matrix_for(src_h)), "-f", "rawvideo", "-"]
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, creationflags=NOWINDOW)
    try:
        size = w * h * 6
        while True:
            buf = p.stdout.read(size)
            if len(buf) < size:
                break
            yield np.frombuffer(buf, np.uint16).reshape(h, w, 3).astype(np.float32) / 65535.0
    finally:
        p.stdout.close()
        p.kill()
        p.wait()


# ---------------------------------------------------------------- colour
def curve_lut(points, n=1024):
    """Monotone cubic (Fritsch-Carlson) through the control points; panel.js draws the same."""
    pts = sorted(points)
    x = np.array([p[0] for p in pts], np.float64)
    y = np.array([p[1] for p in pts], np.float64)
    h = np.maximum(np.diff(x), 1e-6)
    d = np.diff(y) / h
    m = np.concatenate([[d[0]], (d[:-1] + d[1:]) / 2, [d[-1]]])
    for i in range(len(d)):
        if d[i] == 0:
            m[i] = m[i + 1] = 0
            continue
        a, b = m[i] / d[i], m[i + 1] / d[i]
        if a < 0:
            m[i] = a = 0
        if b < 0:
            m[i + 1] = b = 0
        s = a * a + b * b
        if s > 9:
            t = 3 / math.sqrt(s)
            m[i], m[i + 1] = t * a * d[i], t * b * d[i]
    q = np.linspace(0, 1, n)
    k = np.clip(np.searchsorted(x, q) - 1, 0, len(x) - 2)
    t = np.clip((q - x[k]) / h[k], 0, 1)
    t2, t3 = t * t, t * t * t
    out = ((2 * t3 - 3 * t2 + 1) * y[k] + (t3 - 2 * t2 + t) * h[k] * m[k]
           + (-2 * t3 + 3 * t2) * y[k + 1] + (t3 - t2) * h[k] * m[k + 1])
    out = np.where(q < x[0], y[0], np.where(q > x[-1], y[-1], out))
    return np.clip(out, 0, 1).astype(np.float32)


def wheel(w):
    """[x, y, master] -> per channel offsets. x/y is the dot in the wheel; hue has zero sum."""
    x, y, master = w
    r, a = min(1.0, math.hypot(x, y)), math.atan2(y, x)
    # vectorscope layout: red near 104 deg, green 224, blue 344
    return np.array([master + r * math.cos(a - math.radians(d)) for d in (104, 224, 344)], np.float32)


def apply_curve(x, lut):
    i = np.clip(x, 0, 1) * (len(lut) - 1)
    return lut[(i + 0.5).astype(np.int32)]


def primaries(img, n):
    x = img.copy()
    temp, tint = n.get("temp", 0) / 100.0, n.get("tint", 0) / 100.0
    if temp or tint:
        x *= np.array([1 + 0.2 * temp, 1 - 0.2 * tint, 1 - 0.2 * temp], np.float32)
    w = n.get("wheels", {})
    lift, gamma = wheel(w.get("lift", [0, 0, 0])) * 0.25, wheel(w.get("gamma", [0, 0, 0]))
    gain, offset = wheel(w.get("gain", [0, 0, 0])) * 0.5, wheel(w.get("offset", [0, 0, 0])) * 0.25
    if lift.any():
        x += lift * (1 - x)
    if gain.any():
        x *= 1 + gain
    if offset.any():
        x += offset
    if gamma.any():
        x = np.power(np.maximum(x, 0), 1.0 / np.maximum(1 + gamma * 0.75, 0.1), dtype=np.float32)
    contrast, pivot = n.get("contrast", 1.0), n.get("pivot", 0.435)
    if contrast != 1:
        x = (x - pivot) * contrast + pivot
    sat = n.get("sat", 1.0)
    if sat != 1:
        y = (x @ LUMA)[..., None]
        x = y + (x - y) * sat
    x = np.clip(x, 0, 1)
    curves = n.get("curves", {})
    identity = [[0, 0], [1, 1]]
    if curves.get("y", identity) != identity:
        lut = curve_lut(curves["y"])
        x = apply_curve(x, lut)
    for c, key in enumerate("rgb"):
        if curves.get(key, identity) != identity:
            x[..., c] = apply_curve(x[..., c], curve_lut(curves[key]))
    return x


def band(v, lo, hi, soft):
    s = max(soft, 1e-4)
    a = np.clip((v - (lo - s)) / s, 0, 1) if lo > 0 else 1.0
    b = np.clip(((hi + s) - v) / s, 0, 1) if hi < 1 else 1.0
    return a * b


def qualifier(img, q):
    hsv = cv2.cvtColor(np.clip(img, 0, 1), cv2.COLOR_RGB2HLS)    # H 0..360, L, S
    hue, lum, sat = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    key = band(sat, q["satLo"], q["satHi"], q["soft"]) * band(lum, q["lumLo"], q["lumHi"], q["soft"])
    if q["hueWidth"] < 360:
        dist = np.abs((hue - q["hue"] + 180) % 360 - 180)
        key = key * np.clip((q["hueWidth"] / 2 + q["soft"] * 180 - dist) / max(q["soft"] * 180, 0.1), 0, 1)
    key = np.asarray(key, np.float32) * np.ones(img.shape[:2], np.float32)
    return 1 - key if q.get("invert") else key


def window_mask(win, w, h, pose=None):
    """pose = [dx, dy, scale, angle] from the tracker, dx/dy as fractions of the frame."""
    m = np.zeros((h, w), np.uint8)
    if win["type"] == "poly":
        if len(win["points"]) < 3:
            return np.ones((h, w), np.float32)
        pts = np.array([[p[0] * w, p[1] * h] for p in win["points"]], np.float64)
        centre = pts.mean(axis=0)
    else:
        centre = np.array([win["cx"] * w, win["cy"] * h])
        rx, ry = win["rx"] * w, win["ry"] * h
        if win["type"] == "ellipse":
            t = np.linspace(0, 2 * math.pi, 180, endpoint=False)
            pts = np.stack([rx * np.cos(t), ry * np.sin(t)], 1)
        else:
            pts = np.array([[-rx, -ry], [rx, -ry], [rx, ry], [-rx, ry]])
        a = math.radians(win.get("angle", 0))
        pts = pts @ np.array([[math.cos(a), math.sin(a)], [-math.sin(a), math.cos(a)]]) + centre
    if pose:
        dx, dy, s, a = pose
        a = math.radians(a)
        rot = np.array([[math.cos(a), math.sin(a)], [-math.sin(a), math.cos(a)]])
        pts = (pts - centre) * s @ rot + centre + [dx * w, dy * h]
    cv2.fillPoly(m, [np.round(pts * 16).astype(np.int32)], 255, cv2.LINE_AA, 4)
    out = m.astype(np.float32) / 255
    soft = win.get("soft", 0) * h
    if soft > 0.3:
        out = cv2.GaussianBlur(out, (0, 0), soft)
    return 1 - out if win.get("invert") else out


def node_output(img, node, index, show):
    """-> (graded image, matte or None)"""
    graded = primaries(img, node)
    matte = None
    if node.get("qual", {}).get("on"):
        matte = qualifier(img, node["qual"])
    win = node.get("window", {})
    if win.get("type", "none") != "none":
        track = win.get("track") or []
        pose = track[min(index, len(track) - 1)] if track else None
        wm = window_mask(win, img.shape[1], img.shape[0], pose)
        matte = wm if matte is None else matte * wm
    if matte is not None:
        graded = img + (graded - img) * matte[..., None]
    return graded, matte


def apply_graph(img, graph, index=0, show=None):
    """graph = flat list of nodes (free layout), or a list of serial stages."""
    if graph and isinstance(graph[0], dict):
        run, matte = evaluator(img, graph, index)
        out = next((n for n in graph if n["type"] == "out"), None)
        x = run(out["from"][0]) if out and out["from"] else img
        if show:
            run(show)
            return x, matte.get(show)
        return x
    x, shown = img, None
    for stage in graph:
        total = None
        for node in stage:
            if not node.get("on", True):
                continue
            out, matte = node_output(x, node, index, show)
            if show == node.get("id"):
                shown = matte
            # parallel mixer: add up what every branch changed
            total = out if total is None else total + (out - x)
        if total is not None:
            x = np.clip(total, 0, 1)
    return (x, shown) if show else x


def evaluator(img, graph, index):
    """run(id) -> picture leaving that node. -1 is the source."""
    nodes = {n["id"]: n for n in graph}
    memo, matte = {-1: img}, {}

    def chain(i):
        seen = [i]
        while i in nodes and nodes[i]["from"]:
            i = nodes[i]["from"][0]
            seen.append(i)
        return seen + [-1]

    def run(i):
        if i in memo:
            return memo[i]
        n = nodes.get(i)
        if n is None:
            return img
        memo[i] = img                                   # guards against a loop
        src = [s for s in n["from"] if s == -1 or s in nodes]
        x = run(src[0]) if src else img
        if n["type"] == "parallel" and src:             # add up each branch's change
            others = [chain(s) for s in src[1:]]
            base = run(next(c for c in chain(src[0]) if all(c in o for o in others)))
            x = np.clip(base + sum(run(s) - base for s in src), 0, 1)
        elif n["type"] == "layer":                      # later inputs sit on top, cut by their matte
            for s in src[1:]:
                top, k = run(s), matte.get(s)
                if nodes.get(s, {}).get("on", True):
                    x = top if k is None else x + (top - x) * k[..., None]
        elif n["type"] == "grade" and n.get("on", True):
            x, matte[i] = node_output(x, n, index, None)
            x = np.clip(x, 0, 1)
        memo[i] = x
        return x

    return run, matte


# ---------------------------------------------------------------- commands
CACHE = {}


def preview_frame(r):
    key = (r["video"], round(r["time"], 4))
    if CACHE.get("key") != key:
        W, H, fps = probe(r["video"])
        k = min(1.0, 640 / W)
        w, h = int(W * k) // 2 * 2, int(H * k) // 2 * 2
        frame = next(reader(r["video"], r["time"], 1, w, h, H, fps), None)
        if frame is None:
            raise RuntimeError("could not read frame")
        CACHE.update(key=key, frame=frame, info=(W, H, fps))
    return CACHE["frame"], CACHE["info"]


def cmd_preview(r):
    img, (W, H, fps) = preview_frame(r)
    show = r.get("highlight")
    res = apply_graph(img, r["graph"], r.get("index", 0), show)
    out, matte = res if show else (res, None)
    if show and matte is not None:
        out = np.where(matte[..., None] > 0, out * matte[..., None] + 0.18 * (1 - matte[..., None]), 0.18)
    if r.get("bypass"):
        out = img
    path = os.path.join(tempfile.gettempdir(), "ng_preview.jpg")
    ok, buf = cv2.imencode(".jpg", (np.clip(out, 0, 1)[..., ::-1] * 255 + 0.5).astype(np.uint8),
                           [cv2.IMWRITE_JPEG_QUALITY, 93])
    buf.tofile(path)
    thumbs = {}
    if r["graph"] and isinstance(r["graph"][0], dict):
        run, _ = evaluator(img, r["graph"], r.get("index", 0))
        for i in [-1] + [n["id"] for n in r["graph"] if n["type"] != "out"]:
            small = cv2.resize(run(i), (176, max(2, 176 * H // W)), interpolation=cv2.INTER_AREA)
            _, t = cv2.imencode(".jpg", (np.clip(small, 0, 1)[..., ::-1] * 255 + 0.5).astype(np.uint8))
            thumbs[str(i)] = base64.b64encode(t.tobytes()).decode("ascii")
    return dict(type="preview", path=path, width=W, height=H, fps=fps, thumbs=thumbs)


def cmd_pick(r):
    """Hue of the picture as it enters the selected node, at the clicked point."""
    img, _ = preview_frame(r)
    if isinstance(r["graph"][0], dict):
        node = next(n for n in r["graph"] if n["id"] == r["node"])
        x = evaluator(img, r["graph"], r.get("index", 0))[0](node["from"][0] if node["from"] else -1)
    before = []
    for stage in ([] if isinstance(r["graph"][0], dict) else r["graph"]):
        if any(n.get("id") == r["node"] for n in stage):
            break
        before.append(stage)
    if not isinstance(r["graph"][0], dict):
        x = apply_graph(img, before, r.get("index", 0))
    h, w = x.shape[:2]
    px, py = int(r["x"] * (w - 1)), int(r["y"] * (h - 1))
    patch = x[max(0, py - 2):py + 3, max(0, px - 2):px + 3].reshape(-1, 3).mean(0)
    hue, lum, sat = colorsys.rgb_to_hls(*[float(v) for v in patch])
    return dict(type="pick", hue=round(hue * 360), lum=lum, sat=sat)


def cmd_track(r):
    """Follow what is under the window at the first frame: rows [dx, dy, scale, angle]."""
    W, H, fps = probe(r["video"])
    k = min(1.0, 960 / W)
    w, h = int(W * k) // 2 * 2, int(H * k) // 2 * 2
    n = max(1, int(round(r["dur"] * fps)))
    win = dict(r["window"], invert=False, soft=0, track=None)
    first = window_mask(win, w, h) > 0.5
    if not first.any():
        raise RuntimeError("window is empty")
    ys, xs = np.nonzero(first)
    c0 = np.array([xs.mean(), ys.mean()])
    anchor, scale, angle, rows, lost, prev = c0.copy(), 1.0, 0.0, [], 0, None
    mask = first
    for i, frame in enumerate(reader(r["video"], r["start"], n, w, h, H, fps)):
        gray = cv2.cvtColor((frame * 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
        if prev is not None:
            M = similarity_step(prev, gray, mask)
            if M is None:
                lost += 1
            else:
                scale *= math.hypot(M[0, 0], M[1, 0])
                angle += math.degrees(math.atan2(M[1, 0], M[0, 0]))
                anchor = M[:, :2] @ anchor + M[:, 2]
                a = math.radians(angle)
                A = np.array([[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]]) * scale
                T = np.hstack([A, (anchor - A @ c0).reshape(2, 1)])
                mask = cv2.warpAffine(first.astype(np.uint8), T, (w, h), flags=cv2.INTER_NEAREST) > 0
                if not mask.any():
                    mask = first
        rows.append([(anchor[0] - c0[0]) / w, (anchor[1] - c0[1]) / h, scale, angle])
        prev = gray
        if (i + 1) % 5 == 0:
            emit(type="progress", label="Tracking window", i=i + 1, n=n)
    return dict(type="track", rows=rows, lost=lost)


def similarity_step(prev, cur, mask):
    area = max(1, int(mask.sum()))
    p0 = cv2.goodFeaturesToTrack(prev, maxCorners=300, qualityLevel=0.005,
                                 minDistance=max(3, int(math.sqrt(area) / 30)),
                                 mask=mask.astype(np.uint8) * 255, blockSize=5)
    if p0 is None or len(p0) < 6:
        return None
    lk = dict(winSize=(21, 21), maxLevel=4,
              criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01))
    p1, ok1, _ = cv2.calcOpticalFlowPyrLK(prev, cur, p0, None, **lk)
    back, ok2, _ = cv2.calcOpticalFlowPyrLK(cur, prev, p1, None, **lk)
    good = (ok1[:, 0] == 1) & (ok2[:, 0] == 1) & (np.linalg.norm((back - p0)[:, 0], axis=1) < 1.0)
    if good.sum() < 6:
        return None
    M, inliers = cv2.estimateAffinePartial2D(p0[good], p1[good], method=cv2.RANSAC, ransacReprojThreshold=2.0)
    return None if M is None or inliers.sum() < 5 else M


def cmd_render(r):
    W, H, fps = probe(r["video"])
    W, H = W // 2 * 2, H // 2 * 2
    n = max(1, int(round(r["dur"] * fps)))
    os.makedirs(r["outdir"], exist_ok=True)
    out_path = os.path.join(r["outdir"], "grade_%s.mov" % uuid.uuid4().hex[:8])
    m = matrix_for(H)
    color = "bt709" if m == "bt709" else "smpte170m"
    writer = imageio_ffmpeg.write_frames(
        out_path, (W, H), pix_fmt_in="rgb48le", pix_fmt_out="yuv422p10le", fps=fps,
        codec="prores_ks", macro_block_size=1, quality=None,
        output_params=["-profile:v", "3", "-vendor", "apl0",
                       "-vf", "scale=out_color_matrix=%s:flags=accurate_rnd+full_chroma_int,format=yuv422p10le" % m,
                       "-colorspace", color, "-color_primaries", color, "-color_trc", "bt709"])
    writer.send(None)

    def work(index, frame):
        return (apply_graph(frame, r["graph"], index) * 65535 + 0.5).astype(np.uint16)

    done = 0
    workers = max(1, min(6, (os.cpu_count() or 2) - 1))
    pending = deque()

    def flush(limit):
        nonlocal done
        while len(pending) > limit:
            writer.send(pending.popleft().result())
            done += 1
            if done % 3 == 0 or done == n:
                emit(type="progress", label="Render", i=done, n=n)

    try:
        with ThreadPoolExecutor(workers) as pool:
            for i, frame in enumerate(reader(r["video"], r["start"], n, W, H, H, fps)):
                pending.append(pool.submit(work, i, frame))
                flush(workers)
            flush(0)
    finally:
        writer.close()
    if not done:
        raise RuntimeError("no frames in the clip range")
    return dict(type="render", file=out_path, count=done)


def cmd_lut(r):
    """Colour-only export: windows are spatial and cannot live inside a LUT."""
    size = 33
    g = np.linspace(0, 1, size, dtype=np.float32)
    b, gg, rr = np.meshgrid(g, g, g, indexing="ij")               # red changes fastest (.cube order)
    lattice = np.stack([rr, gg, b], -1).reshape(size * size, size, 3).copy()
    graph, skipped = [], 0
    flat = isinstance(r["graph"][0], dict)
    if flat:
        graph = [dict(n) for n in r["graph"]]
        for n in graph:
            if n.get("window", {}).get("type", "none") != "none":
                n["on"], skipped = False, skipped + 1
    for stage in ([] if flat else r["graph"]):
        nodes = []
        for node in stage:
            if node.get("window", {}).get("type", "none") != "none":
                skipped += 1
            else:
                nodes.append(node)
        graph.append(nodes)
    out = apply_graph(lattice, graph).reshape(-1, 3)
    os.makedirs(r["outdir"], exist_ok=True)
    path = os.path.join(r["outdir"], "grade_%s.cube" % uuid.uuid4().hex[:8])
    with open(path, "w", encoding="ascii") as f:
        f.write("LUT_3D_SIZE %d\n" % size)
        f.writelines("%.6f %.6f %.6f\n" % tuple(v) for v in out)
    return dict(type="lut", file=path, skipped=skipped)


COMMANDS = {"pick": cmd_pick, "preview": cmd_preview, "track": cmd_track, "render": cmd_render, "lut": cmd_lut}


def main():
    sys.stdout = sys.stderr
    sys.modules.setdefault("ng_engine", sys.modules[__name__])
    import ng_auto
    COMMANDS["auto"] = ng_auto.command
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
