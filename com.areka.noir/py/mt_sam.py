"""Mask Tracker backend (SAM 2 + optical flow).

`serve` keeps one process alive: the panel writes one JSON request per line on
stdin and reads JSON lines on stdout. torch and the model load only once.
"""
import json, math, os, shutil, subprocess, sys, tempfile, uuid
import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(HERE, "sam2.1_t.pt")
CACHE = {}


def emit(**obj):
    sys.__stdout__.write(json.dumps(obj) + "\n")
    sys.__stdout__.flush()


def device():
    import torch
    return 0 if torch.cuda.is_available() else "cpu"


def image_model():
    if "sam" not in CACHE:
        from ultralytics import SAM
        CACHE["sam"] = SAM(MODEL)
    return CACHE["sam"]


IMAGE_EXT = (".png", ".jpg", ".jpeg", ".bmp", ".webp", ".tif", ".tiff")


def is_image(path):
    return path.lower().endswith(IMAGE_EXT)


def read_image(path):
    img = cv2.imdecode(np.fromfile(path, np.uint8), cv2.IMREAD_COLOR)   # unicode-safe
    if img is None:
        raise RuntimeError("could not open image: " + path)
    return img


def open_at(path, start):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise RuntimeError("could not open video: " + path)
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    for _ in range(int(round(start * fps))):      # grab() is frame accurate, set() often is not
        if not cap.grab():
            raise RuntimeError("start point is beyond the video duration")
    return cap, fps


def shrink(frame, max_w):
    h, w = frame.shape[:2]
    k = min(1.0, max_w / w)
    if k == 1.0:
        return frame
    return cv2.resize(frame, (int(w * k) // 2 * 2, int(h * k) // 2 * 2), interpolation=cv2.INTER_AREA)


def split_points(points, w, h):                   # [[x0..1, y0..1, label], ...]
    return [[p[0] * w, p[1] * h] for p in points], [int(p[2]) for p in points]


def segment(img, points):
    pts, labels = split_points(points, img.shape[1], img.shape[0])
    res = image_model()(img, points=[pts], labels=[labels], device=device(), imgsz=1024, verbose=False)[0]
    if res.masks is None:
        raise RuntimeError("no object at that point")
    m = res.masks.data[0].cpu().numpy().astype(np.uint8)
    m = cv2.resize(m, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_NEAREST) > 0
    if not m.any():
        raise RuntimeError("no object at that point")
    return m


def centroid(mask):
    ys, xs = np.nonzero(mask)
    return np.array([xs.mean(), ys.mean()]), float(len(xs))


def similarity_step(prev, cur, mask):
    """Translation + rotation + uniform scale of the pixels inside `mask`."""
    area = max(1, int(mask.sum()))
    grow = max(1, int(math.sqrt(area) * 0.02))
    roi = cv2.dilate(mask.astype(np.uint8) * 255, np.ones((grow * 2 + 1,) * 2, np.uint8))
    p0 = cv2.goodFeaturesToTrack(prev, maxCorners=250, qualityLevel=0.005,
                                 minDistance=max(3, int(math.sqrt(area) / 30)), mask=roi, blockSize=5)
    if p0 is None or len(p0) < 6:
        return None
    lk = dict(winSize=(21, 21), maxLevel=4,
              criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01))
    p1, ok1, _ = cv2.calcOpticalFlowPyrLK(prev, cur, p0, None, **lk)
    back, ok2, _ = cv2.calcOpticalFlowPyrLK(cur, prev, p1, None, **lk)
    good = (ok1[:, 0] == 1) & (ok2[:, 0] == 1) & (np.linalg.norm((back - p0)[:, 0], axis=1) < 1.0)
    if good.sum() < 6:
        return None
    M, inliers = cv2.estimateAffinePartial2D(p0[good], p1[good], method=cv2.RANSAC,
                                             ransacReprojThreshold=2.0)
    if M is None or inliers.sum() < 5:
        return None
    return M


def cmd_preview(r):
    if is_image(r["video"]):
        frame, fps = read_image(r["video"]), 30.0
    else:
        cap, fps = open_at(r["video"], r["start"])
        ok, frame = cap.read()
        cap.release()
        if not ok:
            raise RuntimeError("could not read frame")
    h, w = frame.shape[:2]
    img = shrink(frame, 960)
    if any(p[2] == 1 for p in r["points"]):
        m = segment(img, r["points"])
        shown = img.copy()
        tint = np.array([241, 102, 99])                                   # BGR of #6366f1
        inside = ~m if r.get("invert") else m
        shown[inside] = (img[inside] * 0.45 + tint * 0.55).astype(np.uint8)
        cv2.drawContours(shown, cv2.findContours(m.astype(np.uint8), cv2.RETR_EXTERNAL,
                                                 cv2.CHAIN_APPROX_SIMPLE)[0], -1, (255, 255, 255), 2)
        img = shown
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 90])
    out = os.path.join(tempfile.gettempdir(), "mt_preview.jpg")
    buf.tofile(out)                                                      # safe for non-ASCII paths
    return dict(type="preview", path=out, width=w, height=h, fps=fps)


def read_frames(r, max_w):
    cap, fps = open_at(r["video"], r["start"])
    total = max(1, int(round(r["dur"] * fps)))
    size = None
    try:
        for _ in range(total):
            ok, frame = cap.read()
            if not ok:
                break
            size = size or (frame.shape[1], frame.shape[0])
            yield shrink(frame, max_w), size, fps, total
    finally:
        cap.release()


def sam_masks(r, imgsz):
    """Run the SAM 2 video predictor over the clip; yields (bgr, bool mask, size, fps, n)."""
    from ultralytics.models.sam import SAM2VideoPredictor
    tmp = tempfile.mkdtemp(prefix="mt_")
    try:
        seg, writer, n = os.path.join(tmp, "segment.mp4"), None, 0
        for img, size, fps, _ in read_frames(r, 1280 if imgsz >= 1024 else 960):
            if writer is None:
                small = (img.shape[1] // 2 * 2, img.shape[0] // 2 * 2)
                writer = cv2.VideoWriter(seg, cv2.VideoWriter_fourcc(*"mp4v"), fps, small)
                meta = (size, fps)
            writer.write(img[:small[1], :small[0]])
            n += 1
            if n % 30 == 0:
                emit(type="progress", label="Reading video", i=n, n=0)
        if not n:
            raise RuntimeError("no frames in the clip range")
        writer.release()
        pts, labels = split_points(r["points"], small[0], small[1])
        predictor = SAM2VideoPredictor(overrides=dict(
            model=MODEL, task="segment", mode="predict", imgsz=imgsz, conf=0.25,
            device=device(), verbose=False, save=False))
        for res in predictor(source=seg, points=[pts], labels=[labels], stream=True):
            bgr = res.orig_img
            m = np.zeros(bgr.shape[:2], bool)
            if res.masks is not None and len(res.masks.data):
                raw = res.masks.data[0].cpu().numpy().astype(np.float32)
                m = cv2.resize(raw, (bgr.shape[1], bgr.shape[0]), interpolation=cv2.INTER_LINEAR) > 0.5
            yield bgr, m, meta[0], meta[1], n
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def cmd_track(r):
    if is_image(r["video"]):
        raise RuntimeError("Tracking needs a video. Use Masking for still images.")
    """Per frame: [time, x, y, scale, angle_deg]; x/y are 0..1 of the source frame."""
    precise = r.get("engine") == "sam"
    rows, lost, angle, scale = [], 0, 0.0, 1.0
    prev_gray = prev_mask = anchor = first = None
    prev_area = 0.0

    def fast():
        mask = None
        for img, size, fps, total in read_frames(r, 960):
            if mask is None:
                mask = segment(img, r["points"])
                yield img, mask, size, fps, total
            else:
                yield img, None, size, fps, total

    source = sam_masks(r, 768) if precise else fast()
    count, total = 0, 0
    for i, (img, mask, size, fps, total) in enumerate(source):
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        ok = True
        if i == 0:
            if not mask.any():
                raise RuntimeError("object not found in the first frame")
            anchor, prev_area = centroid(mask)
            first = mask
        else:
            M = similarity_step(prev_gray, gray, prev_mask)
            if M is not None:
                scale *= math.hypot(M[0, 0], M[1, 0])
                angle += math.degrees(math.atan2(M[1, 0], M[0, 0]))
                anchor = M[:, :2] @ anchor + M[:, 2]
            if precise:
                if mask.any():
                    c, area = centroid(mask)
                    if M is None:
                        scale *= math.sqrt(area / prev_area) if prev_area else 1.0
                    anchor, prev_area = c, area
                else:
                    ok = False
            else:
                ok = M is not None
                # carry the object outline along, so new corners are picked on the object only
                mask = prev_mask if M is None else cv2.warpAffine(
                    prev_mask.astype(np.uint8), M, (img.shape[1], img.shape[0]),
                    flags=cv2.INTER_NEAREST) > 0
                if M is not None:
                    total_t = np.array([[math.cos(math.radians(angle)), -math.sin(math.radians(angle))],
                                        [math.sin(math.radians(angle)), math.cos(math.radians(angle))]]) * scale
                    c0, _ = centroid(first)
                    T = np.hstack([total_t, (anchor - total_t @ c0).reshape(2, 1)])
                    mask = cv2.warpAffine(first.astype(np.uint8), T, (img.shape[1], img.shape[0]),
                                          flags=cv2.INTER_NEAREST) > 0   # no cumulative blur
        if ok:
            rows.append([i / fps, anchor[0] / img.shape[1], anchor[1] / img.shape[0], scale, angle])
        else:
            lost += 1
        prev_gray, prev_mask = gray, (mask if mask.any() else prev_mask)
        count = i + 1
        if count % 3 == 0 or count == total:
            emit(type="progress", label="Tracking", i=count, n=total)
    if not rows:
        raise RuntimeError("tracking failed on every frame")
    return dict(type="track", width=size[0], height=size[1], count=count, lost=lost, frames=rows)


def cmd_mask_image(r):
    """Still image: one SAM pass, written as a transparent PNG (cutout) or a black/white PNG (matte)."""
    img = read_image(r["video"])
    h, w = img.shape[:2]
    small = shrink(img, int(r.get("quality", 768)) * 5 // 4)
    m = segment(small, r["points"]).astype(np.float32)
    m = cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR)
    m = (m > 0.5).astype(np.uint8) * 255
    expand, feather = int(r.get("expand", 0)), float(r.get("feather", 1))
    if expand:
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (abs(expand) * 2 + 1,) * 2)
        m = cv2.dilate(m, k) if expand > 0 else cv2.erode(m, k)
    if feather > 0:
        m = cv2.GaussianBlur(m, (0, 0), feather)
    if r.get("invert"):
        m = 255 - m
    os.makedirs(r["outdir"], exist_ok=True)
    tag = uuid.uuid4().hex[:8]
    cut = r.get("output") == "cutout"
    out = os.path.join(r["outdir"], ("cutout_%s.png" if cut else "matte_%s.png") % tag)
    pic = np.dstack([img, m]) if cut else m
    cv2.imencode(".png", pic)[1].tofile(out)
    return dict(type="mask", file=out, output=r.get("output"), count=1, lost=0, width=w, height=h, still=True)


def cmd_mask(r):
    if is_image(r["video"]):
        return cmd_mask_image(r)
    import imageio_ffmpeg
    quality = int(r.get("quality", 768))
    expand, feather = int(r.get("expand", 0)), float(r.get("feather", 1))
    os.makedirs(r["outdir"], exist_ok=True)
    tag = uuid.uuid4().hex[:8]
    matte = os.path.join(r["outdir"], "matte_%s.mp4" % tag)
    out, count, lost, fps, size = None, 0, 0, 30.0, None
    for img, mask, size, fps, total in sam_masks(r, quality):
        W, H = size[0] + size[0] % 2, size[1] + size[1] % 2
        if out is None:
            out = imageio_ffmpeg.write_frames(matte, (W, H), pix_fmt_in="gray", pix_fmt_out="yuv420p",
                                              fps=fps, codec="libx264", macro_block_size=1,
                                              output_params=["-preset", "veryfast", "-crf", "12"],
                                              quality=None)
            out.send(None)
        lost += 0 if mask.any() else 1
        soft = cv2.resize(mask.astype(np.float32), size, interpolation=cv2.INTER_LINEAR)
        m = (soft > 0.5).astype(np.uint8) * 255
        if expand:
            k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (abs(expand) * 2 + 1,) * 2)
            m = cv2.dilate(m, k) if expand > 0 else cv2.erode(m, k)
        if feather > 0:
            m = cv2.GaussianBlur(m, (0, 0), feather)
        if r.get("invert"):
            m = 255 - m
        full = np.zeros((H, W), np.uint8)
        full[:size[1], :size[0]] = m
        out.send(full)
        count += 1
        if count % 3 == 0 or count == total:
            emit(type="progress", label="Masking", i=count, n=total)
    out.close()

    result = matte
    if r.get("output") == "cutout":
        emit(type="progress", label="Writing transparent video", i=0, n=0)
        result = os.path.join(r["outdir"], "cutout_%s.mov" % tag)
        # alpha is merged on the decoded YUV of the source, so colours are not converted
        seek = max(0.0, r["start"] - 0.5 / fps)
        graph = ("[0:v]setpts=PTS-STARTPTS,format=yuva444p10le[v];"
                 "[1:v]setpts=PTS-STARTPTS,crop=%d:%d:0:0,format=gray[a];[v][a]alphamerge[o]" % size)
        cmd = [imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-loglevel", "error",
               "-ss", "%.6f" % seek, "-i", r["video"], "-i", matte,
               "-filter_complex", graph, "-map", "[o]", "-frames:v", str(count), "-r", str(fps),
               "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
               "-vendor", "apl0", "-an", result]
        p = subprocess.run(cmd, capture_output=True, text=True, errors="replace",
                           stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if p.returncode != 0:
            raise RuntimeError("ffmpeg failed: " + p.stderr[-300:])
        os.remove(matte)
    return dict(type="mask", file=result, output=r.get("output"), count=count, lost=lost,
                width=size[0], height=size[1])


def cmd_separate(r):
    """Segment everything (SAM 2), then turn the overlapping masks into non-overlapping RGBA layers.

    Smaller regions win the overlap, so eyes stay on top of the face, the face on top of the head, and so on.
    """
    img = read_image(r["video"])
    h, w = img.shape[:2]
    small = shrink(img, int(r.get("quality", 1024)))
    emit(type="progress", label="Separating parts", i=0, n=0)
    res = image_model()(small, device=device(), imgsz=int(r.get("quality", 1024)), verbose=False)[0]
    if res.masks is None:
        raise RuntimeError("no parts detected")
    raw = [cv2.resize(m.cpu().numpy().astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) > 0 for m in res.masks.data]
    min_area = float(r.get("min_area", 0.002)) * w * h
    raw = [m for m in raw if m.sum() >= min_area]
    raw.sort(key=lambda m: m.sum())                       # smallest first
    taken, parts = np.zeros((h, w), bool), []
    for m in raw:
        own = m & ~taken
        if own.sum() < min_area:                          # almost fully covered by smaller parts
            continue
        if any((own & p).sum() > 0.85 * own.sum() for p in parts):
            continue
        parts.append(own)
        taken |= own
        if len(parts) >= int(r.get("max_layers", 14)):
            break
    rest = ~taken
    if rest.sum() >= min_area:
        parts.append(rest)                                # background / whatever no part claimed
    os.makedirs(r["outdir"], exist_ok=True)
    tag, files = uuid.uuid4().hex[:6], []
    soft = float(r.get("feather", 1))
    for i, p in enumerate(parts):
        a = p.astype(np.uint8) * 255
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        a = cv2.morphologyEx(a, cv2.MORPH_OPEN, k)        # drop single-pixel specks
        if soft > 0:
            a = cv2.GaussianBlur(a, (0, 0), soft)
        name = "part_%s_%02d.png" % (tag, i + 1) if i < len(parts) - (1 if rest.sum() >= min_area else 0) else "part_%s_rest.png" % tag
        out = os.path.join(r["outdir"], name)
        cv2.imencode(".png", np.dstack([img, a]))[1].tofile(out)
        files.append(dict(file=out, area=round(float(p.mean()), 4)))
    emit(type="progress", label="Done", i=1, n=1)
    return dict(type="separate", files=files, width=w, height=h)


COMMANDS = {"preview": cmd_preview, "track": cmd_track, "mask": cmd_mask, "separate": cmd_separate}


def handle(req):
    try:
        emit(**COMMANDS[req["cmd"]](req))
    except Exception as exc:
        msg = str(exc)
        if "out of memory" in msg.lower():
            import torch
            torch.cuda.empty_cache()
            msg = "Out of GPU memory. Choose Fast quality or trim the clip."
        emit(type="error", message=msg)


def main():
    sys.stdout = sys.stderr          # library chatter must not mix with the protocol
    if sys.argv[1:] == ["setup"]:
        image_model()
        import torch
        emit(type="setup", cuda=bool(torch.cuda.is_available()))
        return
    import torch
    image_model()
    emit(type="ready", gpu=torch.cuda.get_device_name(0) if torch.cuda.is_available() else "")
    for line in iter(sys.stdin.readline, ""):
        if line.strip():
            handle(json.loads(line))


if __name__ == "__main__":
    main()
