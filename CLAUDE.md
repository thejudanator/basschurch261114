# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

A music visualizer: one WebGL visualization driven by one audio file, `bass_church_11_2025.ogg` (the user's own mix), in the repo root. It's a single-purpose piece, not a general player, so there's no need for track selection, playlists, or a plugin system for multiple visualizations.

## Running

The project has no build step and no dependencies. It's plain HTML and JS with raw WebGL2.

```
node server.js        # serves http://localhost:8080 (PORT env var overrides)
```

`.claude/launch.json` defines the same server as `disco` for the desktop app's preview pane. Serve over HTTP rather than `file://`: `server.js` handles Range requests so `<audio>` can seek. Audio can only start after a click or the space bar (browser autoplay policy). There are no tests or linting.

## Architecture (`main.js`)

There are two modes, toggled with **M**: the **plane** (default) and the **globe**. Both share the audio analysis (`sampleSpectrum()`, `updatePop()`), the background pass and the palettes.

**Plane:** a `GRID_X` × `GRID_Z` triangle mesh drawn as a spectrum terrain. Across (x) is frequency, mirrored so bass runs down the middle and treble is at both edges. Depth (z) is time: `pushRows()` writes one lightly time-smoothed spectrum row per tick at `ROW_RATE` into a ring-buffer texture (`PLANE_T` rows, `REPEAT` on T). `uHead` is the fractional row at the front edge, so the terrain scrolls smoothly away from the camera, and the time grid lines ride with the data (`vRow`). The front edge sits one row behind the newest write so linear filtering never reads the unwritten slot. Pop springs push the front few rows up on transients. Normals come from finite differences in the vertex shader. Rows are indexed back to front so premultiplied alpha blending (`ONE, ONE_MINUS_SRC_ALPHA`) composites the faded far edge correctly. The camera drifts by slow sines (`planeCamera()`); the background draws a horizon glow at the projected far edge (`uHorizon`, `uPlane`) in place of the globe halo.

**Globe:** the visualization is a spinning Fibonacci-sphere point cloud, drawn as `gl.POINTS` with additive blending and no depth test. A background pass draws first: one fullscreen triangle with an indigo gradient, an atmospheric halo that pulses with the bass, a vignette and dithering.

The spectrum reaches the globe through a **history texture** (`HIST_W` × `HIST_H`, R8):
- **Y axis = frequency.** Rows are log-spaced bands from `F_MIN` to `F_MAX`, with bass at the equator and treble at both poles (`abs(latitude)`).
- **X axis = longitude.** Each frame `sampleSpectrum()` turns the analyser's FFT bins into one column. `paint()` blends that column into a CPU-side float history using a gaussian brush (`BRUSH`, `BRUSH_RATE`). The brush is centered on whichever longitude faces the camera. The whole history also decays (`DECAY`), and the full texture is re-uploaded each frame. As the globe spins, it records the song, and the soft brush plus decay avoid a seam where new data meets old.
- Highlighted points get bigger and warmer and are pushed slightly outward.

**Pop (deformation)** is a second, live signal that isn't painted into the history. `updatePop()` reduces the spectrum to `POP_BANDS` bands. Each band drives an underdamped spring (`POP_K`, `POP_C`) whose target is mostly onset (level minus a slow average) plus a little sustained loudness. The spring output is uploaded as the `uPop[]` uniform array. The vertex shader looks it up by latitude, multiplies it by drifting sine "lumps" and slight per-point jitter, and pushes points outward by up to `POP_GAIN`. Because it applies around the whole globe and not just at the front, the shape deforms everywhere. The background halo radius follows the average swell (`popMean`).

**Motion:** `R = Rz(roll) · Rx(tilt) · Ry(spin)`, built on the CPU and passed as `uRot`. The spin happens around the globe's own Y axis, so latitude and frequency stay fixed to the globe. Tilt, roll and spin rate drift by slow, out-of-sync sines (`tiltAt`, `rollAt`, `spinRateAt`). Tilt stays well under 90° so a pole never points straight at the camera, which would make the front longitude undefined. The front longitude is `atan2` of R's third row, which is `R^T·(0,0,1)`. The shader's longitude convention, `atan(x, z)` with 0 at +Z, has to match it.

**Color:** point color comes from a 6-stop ramp indexed by intensity (`vHi`, which is 0–1.3 and combines painted history and pop). The ramps live in `PALETTES` and are uploaded as `uRamp[6]`. Keys 1–4 switch palettes live in both modes, and a fading label shows the name. To try a new color scheme, add an entry.

All the tunables are constants at the top of `main.js`. Look parameters (colors, brightness, point size) live in the GLSL strings.

## Gotchas

- `frame()` clamps `dt` to 50 ms. When frames are throttled (for example, a hidden preview pane), the spin runs slower than real time. That's expected and not a bug.
- Point sprites smaller than about 2.5 px use a flat disc instead of the soft core (`vSize` in the fragment shader). Otherwise the falloff lands between pixel centers and the dots disappear.
