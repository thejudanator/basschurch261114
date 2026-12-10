# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

A music visualizer: one WebGL visualization driven by the audio files in the repo root: `bass_church_11_2025.ogg` (the user's own mix) and `disco.mp3`. Prev/next in the control bar cycles the two tracks; the current track's title shows big for 15 seconds on track start, then fades. Modes (Globe / Ring / Wave / Bloom) reshape the point cloud and change its shape, color and motion, and the control bar can be hidden (hide ui button, H key, or tap the canvas while hidden to bring it back). The bar is two centered rows: transport (previous / play / pause / next, inline SVG icons) on top, mode and color picks below. Colors are the original four palettes (Ember / Blackbody / Sunset / Original) and can be picked independently of the mode; switching modes resets to that mode's default color. There's still no playlist or plugin system for multiple visualizations.

## Running

The project has no build step and no dependencies. It's plain HTML and JS with raw WebGL2.

```
node server.js        # serves http://localhost:8080 (PORT env var overrides)
```

`.claude/launch.json` defines the same server as `disco` for the desktop app's preview pane. Serve over HTTP rather than `file://`: `server.js` handles Range requests so `<audio>` can seek. Audio can only start after a click or the space bar (browser autoplay policy). There are no tests or linting.

## Architecture (`main.js`)

The visualization is a spinning Fibonacci-sphere point cloud, drawn as `gl.POINTS` with additive blending and no depth test. A background pass draws first: one fullscreen triangle with an indigo gradient, an atmospheric halo that pulses with the bass, a vignette and dithering.

The spectrum reaches the globe through a **history texture** (`HIST_W` × `HIST_H`, R8):
- **Y axis = frequency.** Rows are log-spaced bands from `F_MIN` to `F_MAX`, with bass at the equator and treble at both poles (`abs(latitude)`).
- **X axis = longitude.** Each frame `sampleSpectrum()` turns the analyser's FFT bins into one column. `paint()` blends that column into a CPU-side float history using a gaussian brush (`BRUSH`, `BRUSH_RATE`). The brush is centered on whichever longitude faces the camera. The whole history also decays (`DECAY`), and the full texture is re-uploaded each frame. As the globe spins, it records the song, and the soft brush plus decay avoid a seam where new data meets old.
- Highlighted points get bigger and warmer and are pushed slightly outward.

**Pop (deformation)** is a second, live signal that isn't painted into the history. `updatePop()` reduces the spectrum to `POP_BANDS` bands. Each band drives an underdamped spring (`POP_K`, `POP_C`) whose target is mostly onset (level minus a slow average) plus a little sustained loudness. The spring output is uploaded as the `uPop[]` uniform array. The vertex shader looks it up by latitude, multiplies it by drifting sine "lumps" and slight per-point jitter, and pushes points outward by up to `POP_GAIN`. Because it applies around the whole globe and not just at the front, the shape deforms everywhere. The background halo radius follows the average swell (`popMean`).

**Motion:** `R = Rz(roll) · Rx(tilt) · Ry(spin)`, built on the CPU and passed as `uRot`. The spin happens around the globe's own Y axis, so latitude and frequency stay fixed to the globe. Tilt, roll and spin rate drift by slow, out-of-sync sines (`tiltAt`, `rollAt`, `spinRateAt`). Tilt stays well under 90° so a pole never points straight at the camera, which would make the front longitude undefined. The front longitude is `atan2` of R's third row, which is `R^T·(0,0,1)`. The shader's longitude convention, `atan(x, z)` with 0 at +Z, has to match it.

**Color:** point color comes from a 6-stop ramp indexed by intensity (`vHi`, which is 0–1.3 and combines painted history and pop). The ramps live in `PALETTES` and are uploaded as `uRamp[6]`. Keys 1–4 switch palettes live, as do the color pills in the control bar, and a fading label shows the name. To try a new color scheme, add an entry.

**Tracks & title:** `TRACKS` lists the audio files with display titles. `setTrack()` swaps `audio.src` (the analyser graph follows the same element, so the spectrum keeps working), shows the big title for 15 s, and updates the bar label. The title's scale and glow are driven per frame from `bass` through the `--beat` / `--glow` CSS vars on `#track-title-inner`.

**Modes:** `MODES` carries palette, spin, tilt, pop gain, bass breath, frequency source and shape per mode. `setMode()` morphs `posData` toward the new shape's positions over ~1 s (`startMorph`, re-uploading the position buffer while morphing), sets the palette, and flashes the mode name. Frequency comes from latitude for sphere/shell shapes and from radius for ring/disc (`uFreqSrc` in the vertex shader). The color pills call `setPalette()` directly, so the palette can be overridden without leaving the mode; `setMode()` resets to the mode's default color and updates both pill groups.

All the tunables are constants at the top of `main.js`. Look parameters (colors, brightness, point size) live in the GLSL strings.

## Gotchas

- `frame()` clamps `dt` to 50 ms. When frames are throttled (for example, a hidden preview pane), the spin runs slower than real time. That's expected and not a bug.
- Point sprites smaller than about 2.5 px use a flat disc instead of the soft core (`vSize` in the fragment shader). Otherwise the falloff lands between pixel centers and the dots disappear.
- A mode morph re-uploads the position buffer every frame while it runs; that is the only per-frame buffer upload besides the history texture.
