"""Run: python test_engine.py  (no Premiere needed)"""
import os, sys, tempfile
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "com.areka.noir", "py"))
import ng_engine as g

img = np.random.default_rng(1).random((90, 160, 3), np.float32)
node = lambda **kw: dict({"id": 1, "on": True}, **kw)
close = lambda a, b, t=2e-3: np.abs(a - b).max() < t

assert close(g.apply_graph(img, [[node()]]), img), "empty node must not change the picture"
assert g.apply_graph(img, [[node(wheels={"gain": [0, 0, .5]})]]).mean() > img.mean()
assert close(g.apply_graph(img, [[node(sat=0)]]).std(axis=2), 0)
assert close(g.apply_graph(img, [[node(curves={"y": [[0, 1], [1, 0]]})]]), 1 - img)
two = [[node(wheels={"offset": [0, 0, .4]}), node(wheels={"offset": [0, 0, .4]})]]
mid = img * 0 + 0.3
assert close(g.apply_graph(mid, two), 0.5), "parallel branches add their changes"
win = {"type": "ellipse", "cx": .5, "cy": .5, "rx": .2, "ry": .3, "soft": 0}
out = g.apply_graph(img, [[node(sat=0, window=win)]])
assert close(out[0, 0], img[0, 0]) and out[45, 80].std() < 1e-3, "window limits the grade"
moved = g.window_mask(win, 160, 90, [0.3, 0, 1, 0])
assert moved[45, 128] > .9 and moved[45, 80] < .1, "tracking moves the window"
red = np.zeros((2, 2, 3), np.float32); red[0] = [.8, .1, .1]; red[1] = [.1, .1, .8]
q = {"on": True, "hue": 0, "hueWidth": 40, "satLo": .2, "satHi": 1, "lumLo": 0, "lumHi": 1, "soft": .05}
k = g.qualifier(red, q)
assert k[0, 0] > .9 and k[1, 0] < .1, "qualifier picks red only"
print("ALL OK")
