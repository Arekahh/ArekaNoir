"""Auto grade: analyse a frame (and an optional reference picture) into editable node specs."""
import cv2
import numpy as np
import ng_engine as g

Q = [2, 15, 30, 50, 70, 85, 98]


def points(pairs):
    """Monotone curve points with enough spacing; no single point moves more than 0.35."""
    out = []
    for x, y in sorted((float(a), float(b)) for a, b in pairs):
        y = min(1.0, max(0.0, x + max(-0.35, min(0.35, y - x))))
        if not out or x - out[-1][0] > 0.02:
            out.append([x, max(y, out[-1][1]) if out else y])
    return out


def match(src, ref):
    a, b = np.percentile(src, Q), np.percentile(ref, Q)
    return points([(0, max(0, b[0] - a[0]))] + list(zip(a, b)) + [(1, min(1, b[-1] + 1 - a[-1]))])


def chroma(img):
    return float((img.max(2) - img.min(2)).mean())


def subject(img):
    """-> (window or None, what was found). Face first, otherwise the region that stands out."""
    h, w = img.shape[:2]
    u8 = (img * 255).astype(np.uint8)
    box, kind = None, "face"
    try:
        det = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
        faces = det.detectMultiScale(cv2.cvtColor(u8, cv2.COLOR_RGB2GRAY), 1.1, 6, minSize=(h // 10, h // 10))
        if len(faces):
            x, y, fw, fh = max(faces, key=lambda f: f[2] * f[3])
            box, k = (x, y, fw, fh), 1.5
    except (AttributeError, cv2.error):
        pass                                       # this OpenCV build has no face detector
    if box is None:
        kind, k = "salient object", 1.2
        lab = cv2.cvtColor(img, cv2.COLOR_RGB2LAB)
        edge = np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]])
        sal = cv2.GaussianBlur(np.linalg.norm(lab - np.median(edge, 0), axis=2), (0, 0), h / 40)
        yy, xx = np.mgrid[0:h, 0:w]
        sal *= np.exp(-(((xx / w - .5) / .45) ** 2 + ((yy / h - .5) / .45) ** 2))
        if sal.max() > 8:
            n, _, stats, _ = cv2.connectedComponentsWithStats((sal > sal.max() * .5).astype(np.uint8))
            if n > 1:
                s = stats[1 + int(np.argmax(stats[1:, 4]))]
                if .02 < s[4] / (w * h) < .6:
                    box = tuple(s[:4])
    if box is None:
        return None, "no clear subject"
    x, y, bw, bh = [float(v) for v in box]
    return dict(type="ellipse", cx=(x + bw / 2) / w, cy=(y + bh / 2) / h, rx=min(.48, bw * k / 2 / w),
                ry=min(.48, bh * k / 2 / h), angle=0, soft=.08, invert=False, points=[], track=None), kind


def analyse(img, ref=None):
    specs, cur = [], img

    def add(name, **kw):
        nonlocal cur
        node = dict(kw, id=1, on=True)
        cur = g.primaries(cur, node)
        specs.append(dict(kw, name=name))

    if ref is not None:
        add("Tone", curves={"y": match(cur @ g.LUMA, ref @ g.LUMA)})
        add("Color", curves={k: match(cur[..., i], ref[..., i]) for i, k in enumerate("rgb")})
        add("Saturation", sat=round(float(np.clip(chroma(ref) / max(chroma(cur), 1e-3), .4, 1.6)), 2))
    else:
        lo, med, hi = np.percentile(cur @ g.LUMA, [.5, 50, 99.5])
        add("Exposure", curves={"y": points([(0, 0), (lo, lo * .3), (med, (med + np.clip(med, .35, .55)) / 2),
                                             (hi, hi + (1 - hi) * .7), (1, 1)])})
        high, low = cur.max(2), cur.min(2)
        grey = (high - low < .2) & (high > .2) & (high < .85)
        if grey.mean() > .05:
            mean = cur[grey].mean(0)
            gain = np.clip(mean.mean() / np.maximum(mean, 1e-3), .85, 1.15)
            add("White balance", curves={k: points([(0, 0), (.5, .5 * gain[i]), (1, 1)]) for i, k in enumerate("rgb")})
        add("Contrast", contrast=1.08, sat=1.15 if chroma(cur) < .18 else 1.04)
    win, found = subject(img)
    if win:
        specs.append(dict(name="Subject", window=win, wheels={"gain": [0, 0, .08]}))
        specs.append(dict(name="Outside", window=dict(win, invert=True), wheels={"gain": [0, 0, -.15]}))
    return specs, found


def command(r):
    img, _ = g.preview_frame(r)
    ref = None
    if r.get("ref"):
        data = cv2.imdecode(np.fromfile(r["ref"], np.uint8), cv2.IMREAD_COLOR)   # unicode-safe path
        if data is None:
            raise RuntimeError("could not open the reference image")
        k = min(1.0, 640 / data.shape[1])
        data = cv2.resize(data, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
        ref = data[..., ::-1].astype(np.float32) / 255
    specs, found = analyse(img, ref)
    return dict(type="auto", specs=specs, found=found)
