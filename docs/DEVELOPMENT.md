# Development notes

For contributors (or another AI assistant) continuing the project.

## Target
Adobe Premiere Pro 2023 (23.x), Windows. Everything runs inside Premiere: a CEP panel (HTML/JS with `--enable-nodejs`),
an ExtendScript host (ES3: no `JSON`, use the `arJson` helpers and `eval`), and long-running Python workers that read one
JSON request per stdin line and answer with JSON lines on stdout.

## Layout
| Path | Role |
|---|---|
| `com.areka.noir/index.html`, `style.css` | Panel shell, five tabs (NodeGrade, MaskTracker, Tools, Subtitle, Separate) |
| `js/app.js` | Tab switcher, exposes `window.ArekaShow` |
| `js/grade.js` | Node color grading UI (wheels, curves, qualifier, power window, node graph, shortcuts) |
| `js/mask.js` | SAM 2 masking and tracking; exposes `window.ArekaSAM` |
| `js/tools.js` | Tools tab (Tools / Graphs / Motion / Beats / Shakes / Edit sub-tabs), Separate and paste; exposes `window.ArekaKit` |
| `js/subtitle.js` | Subtitle tab (source, presets, generate, review/edit, place) |
| `js/easing.js` | Easing library: Bezier, Sine, Quad, Cubic, Quart, Quint, Expo, Circ, Back, Elastic, Bounce (in/out/inout) |
| `jsx/ng.jsx`, `mt.jsx`, `ar.jsx` | ExtendScript hosts. All panels share one engine, hence the `ng*`, `mt*`, `ar*` prefixes. Functions return `OK|...` or `ERR|...` |
| `py/ng_engine.py`, `ng_auto.py` | Grading engine, auto grade |
| `py/mt_sam.py` | SAM 2 worker (`preview`, `track`, `mask`, `separate`) |
| `py/ar_tools.py` | Tools worker without torch: `ramp`, `curve`, `beats`, `shake`, `stabilize`, `layer`, `subs` |

## Tests
- `python3 test_engine.py` should print `ALL OK`.
- The UI was exercised with Playwright and a mocked CEP/Premiere host. That harness is not in the repo; the mock is easy to rebuild
  (fake `__adobe_cep__.evalScript`, `require('fs'|'child_process')`, and a vm-based fake Premiere DOM).

## Not verified in real Premiere
- Effect **Transform** property order (assumed: 0 Anchor, 1 Position, 2 Uniform, 3 Scale, 4 Scale Width, 5 Skew, 6 Skew Axis, 7 Rotation; pixel vs normalized position is detected at runtime).
- QE DOM calls: `addTracks`, `addVideoEffect('Transform')`.
- `removeKey`, `createCaptionTrack`, `exportFramePNG`, `clip.remove`, `clip.end` on stills.
- Null controller sync, zoom pivot, PowerShell clipboard paste, Whisper on real hardware.

## Design notes
- Easing is applied by baking dense keyframes (`arEaseParams`), with a registry so re-applying never compounds.
- The Null controller is an emulation: Premiere has no parenting, so child transforms are baked per frame relative to the Null.
- Grade graph: `graph` is a list of serial stages, each a list of parallel nodes. Parallel mixer: `out = in + sum(node_out - in)`.
  Curve and window geometry exist in both Python and JS; change both.
