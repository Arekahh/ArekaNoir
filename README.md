<p align="center"><img src="com.areka.noir/img/ArekaNoir_Wordmark.svg" width="320" alt="ArekaNoir" /></p>

<p align="center"><b>Node color grading, SAM 2 masking and tracking, fast editing tools, offline subtitles and layer separation, all inside Adobe Premiere Pro.</b><br/>
Free, open source, runs locally on your own machine.</p>

![NodeGrade](docs/img/nodegrade.png)

## Features

| Tab | What it does |
|---|---|
| **NodeGrade** | DaVinci-style node graph (serial, parallel, layer), lift/gamma/gain/offset wheels, curves, qualifier, power windows with tracking, auto grade, match a reference image, LUT export |
| **MaskTracker** | Click an object, get a clean mask (SAM 2). Works on video and still images. Tracks position, rotation and scale onto text or stickers |
| **Tools** | Anchor, add layers, Null controller, align, speed ramp, curve editor, zoom with pivot, stabilizer, beat markers, auto beat effects, camera shake, FX presets |
| **Subtitle** | Offline Whisper subtitles from a clip, audio-only clips or chosen audio tracks. Style presets, editable preview, one click onto a caption track |
| **Separate** | Split any image (anime art, logos, people) into transparent layers. Paste images straight into the timeline |

## Install (Windows, 2 minutes)

1. Close Premiere Pro.
2. Download this repository (green **Code** button, then **Download ZIP**) and unzip it.
3. Double-click **`INSTALL.bat`**. It installs Python if needed, picks the GPU or CPU build of PyTorch, installs everything, downloads the models and registers the panel.
4. Open Premiere Pro and go to **Window > Extensions > ArekaNoir**.

To remove it, run `UNINSTALL.bat`.

Requirements: Windows 10/11, Premiere Pro 2023 or newer (CEP panels), about 6 GB of free disk space. An NVIDIA GPU is optional but makes masking, tracking and subtitles much faster.

## Quick tutorials

### Node color grading
1. Select a clip in the timeline, open **NodeGrade** and click **Load selected clip**.
2. Click **Auto grade** for a starting point, or build your own tree with **+ Serial / + Parallel / + Layer** (`Alt+S`, `Alt+P`, `Alt+L`).
3. Tweak with the wheels, curves, qualifier or a power window. `Ctrl+D` bypasses a node, `Ctrl+Z` undoes.
4. **Render to timeline** puts the graded clip on a track above, or **Export LUT**.

### Masking and tracking
Open **MaskTracker**, load a clip, left-click the object (right-click to exclude parts), then **Create mask**. For tracking, switch to the Tracking tab, run **Track**, select a text or sticker clip and **Paste to selected clip**.

![MaskTracker](docs/img/masktracker.png)

### Subtitles
1. Choose the source: the selected clip (video or audio-only) or one or more **Audio tracks**.
2. Pick a style preset (Standard, Short-form, One word, Cinematic) or save your own.
3. **Generate subtitles**, fix any words in the editable list, then **Place on timeline**.

![Subtitle](docs/img/subtitle.png)

If the tab says faster-whisper is missing, it shows the exact `pip` command for the Python that Premiere is using.

### Tools

![Tools](docs/img/tools.png)

- **Graphs**: pick an easing family (Bezier, Sine, Quad, Cubic, Quart, Quint, Expo, Circ, Back, Elastic, Bounce, each In/Out/In-Out), drag the bezier handles, save your own presets, then **Ease keyframes** on any animated property (Motion, Opacity, Transform or any effect). Speed ramp can use the same curve.

![Graphs](docs/img/graphs.png)

- **Beats**: detect the beat of a clip, an audio-only clip or a whole audio track and drop markers. **Auto beat effects** adds scale, X/Y, swing, spin and flash pulses on every beat.

![Beats](docs/img/beats.png)

- **Shakes** and **Zoom** can target either Motion or the Transform effect, and zoom can pivot on any of nine points.
- **Null** works like After Effects: create a Null, parent clips to it, animate the Null, press Sync.
- **Separate** splits an image into layers and can paste images from your clipboard without any permission prompt.

![Shakes](docs/img/shakes.png)

## Honest limits
- Premiere has no parenting or expressions. The Null controller bakes keyframes onto its children each time you press Sync.
- X/Y flip beat effects are not possible through Motion.
- Some Premiere scripting calls are not verified on every version yet (see `docs/DEVELOPMENT.md`). If something fails, the status line tells you what happened, please open an issue with that text.

## Development
See [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md). Run `python3 test_engine.py` to test the grading engine.

## License
MIT, see [`LICENSE`](LICENSE). Third-party packages and credits: [`NOTICE.md`](NOTICE.md). Ultralytics (AGPL-3.0) is installed by the user and not bundled.
