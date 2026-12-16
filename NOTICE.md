# Third-party notices

ArekaNoir's own code is MIT licensed (see `LICENSE`).

## Inspiration (no code copied)
The tool list (anchor, layers, beat markers, curves, camera shake, stabilizer, zoom, align, sorter, frame export,
FX presets, custom layout) follows the public feature list of **kerf** (Kamal Ivaturi, MIT, github.com/kamalivaturi/kerf).
The local subtitle workflow follows the ideas of **AutoSubs** (Tom Moroney, MIT, github.com/tmoroney/auto-subs).
Design guidance came from **ui-ux-pro-max-skill** (Next Level Builder, MIT).
All code in this repository was written from scratch for ArekaNoir. If you ever copy code from those repositories,
keep their MIT license text in your repo.

## Installed by INSTALL.bat (not part of this repository)
| Package | License | Notes |
|---|---|---|
| PyTorch, torchvision | BSD-3-Clause | |
| **Ultralytics** | **AGPL-3.0** | Loads SAM 2. It is installed by the user and only called, not bundled. If a repo or installer ever ships this package, AGPL obligations apply. |
| SAM 2.1 weights (`sam2.1_t.pt`) | Apache-2.0 (Meta) | Downloaded by Ultralytics during setup |
| OpenCV | Apache-2.0 | |
| imageio-ffmpeg | BSD-2-Clause | Ships an FFmpeg binary (LGPL/GPL), run as a separate program |
| faster-whisper | MIT | Whisper weights are MIT, downloaded from Hugging Face |
| numpy | BSD-3-Clause | |

The ArekaNoir logo is by the project owner (`com.areka.noir/img`).
