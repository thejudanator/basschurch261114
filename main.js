// disco — a spinning point-cloud globe painted with the spectrum of the current track.
//
// How the spectrum maps onto the globe:
//   latitude  -> frequency (bass at the equator, treble at both poles, log-scaled)
//   longitude -> time. Each frame the current spectrum is blended into a history
//                texture with a soft brush centred on whichever longitude faces the
//                viewer, so the globe "records" the song as it turns. The whole
//                history slowly decays, so the side coming round from the back is
//                dimmer and the brush blends it up smoothly (no seam).
// The spin axis itself wanders (tilt + roll drift), and the spin rate breathes.
//
// Modes (Globe / Ring / Wave / Bloom) reshape the point cloud, switch the color
// ramp, and change the motion. Each mode carries its own spin, tilt, pop gain,
// bass "breath", frequency source (latitude or radius) and shape; switching
// morphs the points from the old shape to the new one over about a second.

// ---------- tunables ----------
const POINTS = 3600;         // dots on the globe
const HIST_W = 256;          // longitude resolution of the spectrum history
const HIST_H = 128;          // frequency bands (latitude resolution)
const SPIN = 0.12;           // base spin, radians / second
const BRUSH = 0.30;          // brush half-width (gaussian sigma), radians of longitude
const BRUSH_RATE = 7;        // how fast the brush centre converges to the live spectrum (1/s)
const DECAY = 0.025;         // whole-history fade (1/s): ~30% left after one turn
const F_MIN = 35, F_MAX = 16000;
// Color ramps by intensity (vHi 0..1.3), 6 stops each. Keys 1-4 switch live.
const PALETTES = [
  { name: 'ember', stops: [ // indigo -> violet -> coral -> orange -> gold -> white
    [0.30, 0.36, 0.62], [0.55, 0.36, 0.78], [0.95, 0.38, 0.48], [1.00, 0.58, 0.24], [1.00, 0.84, 0.50], [1.00, 0.97, 0.90]] },
  { name: 'blackbody', stops: [ // cool dim -> deep red -> red-orange -> orange -> yellow -> white
    [0.28, 0.32, 0.55], [0.62, 0.12, 0.16], [1.00, 0.30, 0.06], [1.00, 0.58, 0.14], [1.00, 0.86, 0.42], [1.00, 0.98, 0.88]] },
  { name: 'sunset', stops: [ // dusk blue -> magenta -> pink -> peach -> cream -> white
    [0.30, 0.40, 0.70], [0.70, 0.30, 0.72], [1.00, 0.40, 0.58], [1.00, 0.62, 0.50], [1.00, 0.86, 0.70], [1.00, 0.97, 0.94]] },
  { name: 'original', stops: [ // the first version: cool blue -> warm white
    [0.30, 0.36, 0.62], [0.47, 0.51, 0.68], [0.65, 0.65, 0.71], [0.83, 0.79, 0.76], [1.00, 0.93, 0.80], [1.00, 0.93, 0.80]] },
];
let palette = 0;

// ---------- tracks ----------
// Display titles are derived from the file names; edit the title/sub here
// and the big title, the bar label and the page title all follow.
const TRACKS = [
  { file: 'bass_church_11_2025.ogg', title: 'Bass Church', sub: 'November 2025 · the mix' },
  { file: 'disco.mp3', title: 'Disco', sub: 'the flip side' },
];
let trackIndex = 0;

// ---------- modes ----------
// shape: point-cloud layout. freqSrc: 0 = frequency from latitude (sphere /
// shell), 1 = frequency from radius (ring / disc). spin/tilt/pop/breath
// scale the motion; pop multiplies POP_GAIN, breath is extra radius driven
// straight by the bass level.
const MODES = [
  { name: 'globe', label: 'Globe', palette: 0, spin: 1.0, tilt: 1.0, pop: 1.0, breath: 0.0, freqSrc: 0, shape: 'sphere' },
  { name: 'ring',  label: 'Ring',  palette: 1, spin: 2.2, tilt: 0.35, pop: 0.7, breath: 0.15, freqSrc: 1, shape: 'ring' },
  { name: 'wave',  label: 'Wave',  palette: 2, spin: 0.45, tilt: 0.15, pop: 1.4, breath: 0.30, freqSrc: 1, shape: 'disc' },
  { name: 'bloom', label: 'Bloom', palette: 3, spin: 0.7, tilt: 0.8, pop: 1.8, breath: 0.6, freqSrc: 0, shape: 'shell' },
];
let mode = 0;

// "pop": a live, springy per-band displacement that deforms the globe on transients
const POP_BANDS = 64;
const POP_K = 170, POP_C = 8;   // spring stiffness / damping (underdamped -> wobble)
const POP_GAIN = 0.5;           // max outward push as a fraction of radius
const CAM_DIST = 3.2, FOCAL = 2.2;

const canvas = document.getElementById('gl');
const gl = canvas.getContext('webgl2', { antialias: true, premultipliedAlpha: false });
if (!gl) document.body.textContent = 'WebGL2 is not available in this browser.';

// ---------- shaders ----------
const bgVS = `#version 300 es
const vec2 P[3] = vec2[3](vec2(-1,-1), vec2(3,-1), vec2(-1,3));
out vec2 vUv;
void main() { vUv = P[gl_VertexID]; gl_Position = vec4(P[gl_VertexID], 0, 1); }`;

const bgFS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform float uAspect, uRadius, uBass, uTime;
out vec4 o;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec2 p = vec2(vUv.x * uAspect, vUv.y);
  float r = length(p);
  // deep indigo, slightly lifted toward the centre and upper left
  vec3 col = mix(vec3(0.075, 0.085, 0.165), vec3(0.025, 0.028, 0.06), smoothstep(0.0, 1.6, length(p - vec2(-0.25, 0.3))));
  // atmosphere halo just outside the globe's silhouette, breathing with the bass
  float d = r - uRadius;
  float halo = exp(-max(d, 0.0) * 9.0) * smoothstep(-0.08, 0.0, d);
  col += vec3(0.20, 0.26, 0.55) * halo * (0.22 + 0.5 * uBass);
  // faint body so the globe reads as a solid behind the dots
  col += vec3(0.03, 0.035, 0.07) * (1.0 - smoothstep(uRadius - 0.01, uRadius, r));
  // vignette + dither against banding
  col *= 1.0 - 0.35 * smoothstep(0.6, 1.8, r);
  col += (hash(gl_FragCoord.xy + uTime) - 0.5) / 255.0;
  o = vec4(col, 1);
}`;

const ptVS = `#version 300 es
in vec3 aPos;
in float aRand;
uniform sampler2D uSpec;
uniform mat3 uRot;           // model -> view
uniform float uPop[${POP_BANDS}];
uniform float uAspect, uScale, uDpr, uTime, uCamDist, uFocal;
uniform float uFreqSrc, uPopGain, uBreath, uBass;
out float vHi;
out float vFace;
out float vSize;
void main() {
  float lon = atan(aPos.x, aPos.z);
  float lat = asin(clamp(aPos.y, -1.0, 1.0));
  float u = fract(lon / 6.2831853);
  // frequency source: latitude for sphere/shell shapes, radius for ring/disc
  float f = uFreqSrc < 0.5 ? abs(lat) / 1.5707963 : clamp(length(aPos.xz), 0.0, 1.0);
  float amp = texture(uSpec, vec2(u, f)).r;

  float hi = pow(amp, 1.7);

  float pf = f * float(${POP_BANDS - 1});
  int pi = int(pf);
  float pop = mix(uPop[pi], uPop[min(pi + 1, ${POP_BANDS - 1})], fract(pf));
  // drifting lumps + per-point jitter so the push reads as a deformation, not rings
  float lump = 0.5 + 0.5 * sin(lon * 3.0 + uTime * 0.6 + 2.0 * sin(lat * 4.0 + uTime * 0.3));
  lump *= 0.5 + 0.5 * sin(lon * 5.0 - uTime * 0.45 + lat * 3.0 + 1.0);
  lump = 0.25 + 0.75 * lump;
  float push = pop * lump * (0.8 + 0.4 * aRand);

  vec3 p = uRot * (aPos * (1.0 + 0.10 * hi + uPopGain * push + uBreath * uBass));

  float w = uCamDist - p.z;
  gl_Position = vec4(p.x * uFocal * uScale / uAspect, p.y * uFocal * uScale, 0.0, w);

  float twinkle = 0.75 + 0.25 * sin(uTime * 1.7 + aRand * 60.0);
  vHi = clamp(hi + 0.9 * push, 0.0, 1.4);
  vFace = smoothstep(-0.35, 0.5, p.z) * 0.85 + 0.15;
  vFace *= twinkle * 0.15 + 0.85;
  gl_PointSize = (2.6 + 6.0 * hi + 5.0 * push) * uDpr * (uCamDist / w) * uScale;
  vSize = gl_PointSize;
}`;

const ptFS = `#version 300 es
precision highp float;
in float vHi;
in float vFace;
in float vSize;
uniform vec3 uRamp[6];
out vec4 o;
vec3 ramp(float x) {
  x = clamp(x / 1.3, 0.0, 1.0) * 5.0;
  int i = int(min(x, 4.0));
  return mix(uRamp[i], uRamp[i + 1], smoothstep(0.0, 1.0, x - float(i)));
}
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  if (d > 1.0) discard;
  float core = smoothstep(0.55, 0.0, d);
  float glow = pow(1.0 - d, 2.0) * 0.5;
  // tiny points: a soft core would vanish between pixel centres, so use a flat disc
  float shape = mix(1.0, core + glow, smoothstep(2.5, 6.0, vSize));
  vec3 col  = ramp(vHi);
  float a   = (0.26 + 1.1 * vHi) * vFace * shape;
  o = vec4(col * a, 1.0);   // additive (ONE, ONE)
}`;

function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}
function program(vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
    const name = gl.getActiveUniform(p, i).name;
    u[name] = gl.getUniformLocation(p, name);
  }
  return { p, u };
}

const bg = program(bgVS, bgFS);
const pts = program(ptVS, ptFS);

// ---------- geometry: shapes ----------
// posData is live: mode switches morph it toward the target shape, and the
// position buffer is re-uploaded while a morph is running.
const posData = new Float32Array(POINTS * 3);
const randData = new Float32Array(POINTS);
const golden = Math.PI * (3 - Math.sqrt(5));
for (let i = 0; i < POINTS; i++) randData[i] = Math.random();

function shapeSphere(out) {
  for (let i = 0; i < POINTS; i++) {
    const y = 1 - (i + 0.5) / POINTS * 2;
    const r = Math.sqrt(1 - y * y);
    const t = golden * i;
    out.set([Math.cos(t) * r, y, Math.sin(t) * r], i * 3);
  }
}
function shapeRing(out) { // fat torus: ring radius 0.55, tube 0.45
  for (let i = 0; i < POINTS; i++) {
    const a = golden * i;
    const b = randData[i] * Math.PI * 2;
    const rr = 0.55 + 0.45 * Math.cos(b);
    out.set([Math.cos(a) * rr, Math.sin(b) * 0.45 * 0.55, Math.sin(a) * rr], i * 3);
  }
}
function shapeDisc(out) { // flat disc, even area density, centre = bass
  for (let i = 0; i < POINTS; i++) {
    const a = golden * i;
    const r = Math.sqrt(randData[i]);
    out.set([Math.cos(a) * r, (randData[(i + 7) % POINTS] - 0.5) * 0.04, Math.sin(a) * r], i * 3);
  }
}
function shapeShell(out) { // puffy shell: sphere with per-point radius 0.82..1.15
  for (let i = 0; i < POINTS; i++) {
    const y = 1 - (i + 0.5) / POINTS * 2;
    const r = Math.sqrt(1 - y * y);
    const t = golden * i;
    const s = 0.82 + 0.33 * randData[i];
    out.set([Math.cos(t) * r * s, y * s, Math.sin(t) * r * s], i * 3);
  }
}
const SHAPES = { sphere: shapeSphere, ring: shapeRing, disc: shapeDisc, shell: shapeShell };
shapeSphere(posData);

const vao = gl.createVertexArray();
gl.bindVertexArray(vao);
function attrib(name, data, size, usage) {
  const loc = gl.getAttribLocation(pts.p, name);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, data, usage || gl.STATIC_DRAW);
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  return buf;
}
const posBuf = attrib('aPos', posData, 3, gl.DYNAMIC_DRAW);
attrib('aRand', randData, 1);
gl.bindVertexArray(null);
const bgVao = gl.createVertexArray();

// morph state: posTarget holds the next shape, posData eases toward it
let posTarget = null, morphing = false;
function uploadPos() {
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, posData, gl.DYNAMIC_DRAW);
}
function startMorph(shape) {
  posTarget = new Float32Array(POINTS * 3);
  SHAPES[shape](posTarget);
  morphing = true;
}

// ---------- spectrum history texture (x = longitude, y = frequency band) ----------
const tex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, tex);
gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, HIST_W, HIST_H, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(HIST_W * HIST_H));
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

// ---------- audio ----------
const audio = document.getElementById('audio');
const startEl = document.getElementById('start');
let actx, analyser, freq, bandLo, bandHi;
const column = new Uint8Array(HIST_H);
const hist = new Float32Array(HIST_W * HIST_H);   // row-major: hist[row * HIST_W + col], 0..1
const histBytes = new Uint8Array(HIST_W * HIST_H);
let bass = 0, popMean = 0;
const popX = new Float32Array(POP_BANDS), popV = new Float32Array(POP_BANDS);
const popSlow = new Float32Array(POP_BANDS), popOut = new Float32Array(POP_BANDS);

function updatePop(dt) {
  const per = HIST_H / POP_BANDS;
  const slowA = 1 - Math.exp(-1.5 * dt);
  for (let b = 0; b < POP_BANDS; b++) {
    let lvl = 0;
    for (let k = 0; k < per; k++) lvl += column[b * per + k];
    lvl /= per * 255;
    popSlow[b] += (lvl - popSlow[b]) * slowA;
    // sustained loudness pushes a little, sudden rises (onsets) push a lot
    const target = 0.22 * lvl * lvl + 3.0 * Math.max(0, lvl - popSlow[b]);
    // semi-implicit spring, substepped for stability
    const n = Math.ceil(dt / 0.008), h = dt / n;
    for (let i = 0; i < n; i++) {
      popV[b] += (POP_K * (target - popX[b]) - POP_C * popV[b]) * h;
      popX[b] += popV[b] * h;
    }
    popX[b] = Math.max(-0.35, Math.min(1.6, popX[b]));
  }
  let m = 0;
  for (let b = 0; b < POP_BANDS; b++) m += popX[b];
  popMean += (m / POP_BANDS - popMean) * (1 - Math.exp(-6 * dt));
  // soften across neighbouring bands so it doesn't stripe
  for (let b = 0; b < POP_BANDS; b++)
    popOut[b] = 0.25 * popX[Math.max(0, b - 1)] + 0.5 * popX[b] + 0.25 * popX[Math.min(POP_BANDS - 1, b + 1)];
}

function initAudio() {
  actx = new AudioContext();
  analyser = actx.createAnalyser();
  analyser.fftSize = 4096;
  analyser.smoothingTimeConstant = 0.72;
  analyser.minDecibels = -88;
  analyser.maxDecibels = -22;
  actx.createMediaElementSource(audio).connect(analyser);
  analyser.connect(actx.destination);
  freq = new Uint8Array(analyser.frequencyBinCount);
  // log-spaced bands -> bin ranges
  const hz = actx.sampleRate / analyser.fftSize;
  bandLo = new Float32Array(HIST_H); bandHi = new Float32Array(HIST_H);
  for (let i = 0; i < HIST_H; i++) {
    bandLo[i] = F_MIN * Math.pow(F_MAX / F_MIN, i / HIST_H) / hz;
    bandHi[i] = F_MIN * Math.pow(F_MAX / F_MIN, (i + 1) / HIST_H) / hz;
  }
}

function sampleSpectrum() {
  if (!analyser) { column.fill(0); return; }
  analyser.getByteFrequencyData(freq);
  for (let i = 0; i < HIST_H; i++) {
    const a = Math.floor(bandLo[i]), b = Math.max(a, Math.floor(bandHi[i]));
    let v = 0;
    if (b === a) { // narrow band: interpolate between neighbouring bins
      const t = bandLo[i] - a;
      v = freq[a] * (1 - t) + freq[Math.min(a + 1, freq.length - 1)] * t;
    } else {
      for (let k = a; k <= b && k < freq.length; k++) v = Math.max(v, freq[k]);
    }
    v *= 1 + 0.5 * (i / HIST_H); // gentle tilt so highs aren't buried
    column[i] = Math.min(255, v);
  }
  let s = 0;
  for (let i = 0; i < 12; i++) s += column[i];
  bass += ((s / 12 / 255) - bass) * 0.25;
}

function ensureAudio() {
  if (!actx) initAudio();
  if (actx.state === 'suspended') actx.resume();
}

let hasPlayed = false;
function toggle() {
  ensureAudio();
  if (audio.paused) {
    audio.play();
    startEl.classList.add('hidden');
    btnPlay.innerHTML = ICON_PAUSE;
    if (!hasPlayed) { hasPlayed = true; showTitle(); }
  } else {
    audio.pause();
    startEl.textContent = 'paused';
    startEl.classList.remove('hidden');
    btnPlay.innerHTML = ICON_PLAY;
  }
}
startEl.addEventListener('click', toggle);
canvas.addEventListener('click', () => {
  // with the UI hidden, the first tap brings it back instead of pausing
  if (document.body.classList.contains('ui-hidden')) { setUiHidden(false); return; }
  toggle();
});
addEventListener('keydown', e => {
  if (e.code === 'Space') { e.preventDefault(); toggle(); }
  const n = parseInt(e.key, 10);
  if (n >= 1 && n <= PALETTES.length) setPalette(n - 1);
  if (e.key === 'h' || e.key === 'H') setUiHidden(!document.body.classList.contains('ui-hidden'));
});
const labelEl = document.getElementById('label');
let labelTimer;
function showLabel(text, ms = 1400) {
  labelEl.textContent = text;
  labelEl.classList.remove('hidden');
  clearTimeout(labelTimer);
  labelTimer = setTimeout(() => labelEl.classList.add('hidden'), ms);
}
function setPalette(i) {
  palette = i;
  showLabel((i + 1) + ' · ' + PALETTES[i].name);
  updateColorPills();
}

// ---------- tracks, title & controls ----------
const titleEl = document.getElementById('track-title');
const titleInner = document.getElementById('track-title-inner');
const titleMain = document.getElementById('track-title-main');
const titleSub = document.getElementById('track-title-sub');
const nowPlayingEl = document.getElementById('now-playing');
const btnPlay = document.getElementById('btn-play');
const showUiEl = document.getElementById('show-ui');
let titleTimer;

// inline SVG transport icons (no emoji): prev / play / pause / next
const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';

// Big title: shows for 15 s on track start, then fades. Re-show it any time
// by clicking the track name in the control bar.
function showTitle() {
  const t = TRACKS[trackIndex];
  titleMain.textContent = t.title;
  titleSub.textContent = t.sub;
  nowPlayingEl.textContent = t.title;
  document.title = t.title + ' · disco';
  titleEl.classList.remove('hidden');
  titleEl.classList.remove('pop');
  void titleEl.offsetWidth; // restart the pop-in animation
  titleEl.classList.add('pop');
  clearTimeout(titleTimer);
  titleTimer = setTimeout(() => titleEl.classList.add('hidden'), 15000);
}

function setTrack(i) {
  trackIndex = ((i % TRACKS.length) + TRACKS.length) % TRACKS.length;
  ensureAudio();
  audio.src = TRACKS[trackIndex].file;
  audio.load();
  audio.play();
  hasPlayed = true;
  startEl.classList.add('hidden');
  btnPlay.innerHTML = ICON_PAUSE;
  showTitle();
}

function setMode(i) {
  mode = ((i % MODES.length) + MODES.length) % MODES.length;
  const m = MODES[mode];
  palette = m.palette;
  startMorph(m.shape);
  showLabel(m.label + ' · ' + PALETTES[m.palette].name);
  document.querySelectorAll('#modes button').forEach((b, j) => b.classList.toggle('active', j === mode));
  updateColorPills();
}

function updateColorPills() {
  document.querySelectorAll('#colors button').forEach((b, j) => b.classList.toggle('active', j === palette));
}

function setUiHidden(h) {
  document.body.classList.toggle('ui-hidden', h);
  showUiEl.classList.toggle('hidden', !h);
}

btnPlay.addEventListener('click', e => { e.stopPropagation(); toggle(); });
document.getElementById('btn-prev').addEventListener('click', e => { e.stopPropagation(); setTrack(trackIndex - 1); });
document.getElementById('btn-next').addEventListener('click', e => { e.stopPropagation(); setTrack(trackIndex + 1); });
document.querySelectorAll('#modes button').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); setMode(+b.dataset.mode); }));
document.querySelectorAll('#colors button').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); setPalette(+b.dataset.palette); }));
document.getElementById('btn-hide-ui').addEventListener('click', e => { e.stopPropagation(); setUiHidden(true); });
showUiEl.addEventListener('click', e => { e.stopPropagation(); setUiHidden(false); });
nowPlayingEl.addEventListener('click', e => { e.stopPropagation(); showTitle(); });

// ---------- motion ----------
// R = Rz(roll) * Rx(tilt) * Ry(spin): spin about the globe's own axis, and that axis
// drifts by slow, incommensurate sines so the motion never quite repeats.
// Tilt stays well under 90 deg so a pole never faces the camera head-on.
// Mode multipliers scale the spin and tilt.
const tiltAt = t => (0.35 + 0.45 * Math.sin(0.043 * t) + 0.12 * Math.sin(0.11 * t + 2.0)) * MODES[mode].tilt;
const rollAt = t => (0.55 * Math.sin(0.031 * t + 1.0) + 0.20 * Math.sin(0.083 * t)) * MODES[mode].tilt;
const spinRateAt = (t, energy) => SPIN * MODES[mode].spin * (1 + 0.45 * Math.sin(0.05 * t + 0.5)) + 0.06 * energy;

function mul3(a, b) { // row-major 3x3
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
    o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
}
function rotation(spin, tilt, roll) {
  const cs = Math.cos(spin), ss = Math.sin(spin);
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const Ry = [cs, 0, ss, 0, 1, 0, -ss, 0, cs];
  const Rx = [1, 0, 0, 0, ct, -st, 0, st, ct];
  const Rz = [cr, -sr, 0, sr, cr, 0, 0, 0, 1];
  return mul3(Rz, mul3(Rx, Ry));
}
const colMajor = m => new Float32Array([m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]);

// Blend the live spectrum into the history around the longitude facing the camera.
function paint(R, dt) {
  // model-space direction that faces the camera = R^T * (0,0,1) = third row of R
  const lonFront = Math.atan2(R[6], R[8]);
  const keep = Math.exp(-DECAY * dt);
  for (let i = 0; i < hist.length; i++) hist[i] *= keep;
  const reach = Math.ceil(3 * BRUSH / (2 * Math.PI) * HIST_W);
  const c0 = Math.round((lonFront / (2 * Math.PI)) * HIST_W - 0.5);
  for (let k = -reach; k <= reach; k++) {
    const c = ((c0 + k) % HIST_W + HIST_W) % HIST_W;
    let d = (c + 0.5) / HIST_W * 2 * Math.PI - lonFront;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    const a = 1 - Math.exp(-BRUSH_RATE * dt * Math.exp(-0.5 * (d / BRUSH) ** 2));
    for (let r = 0; r < HIST_H; r++) {
      const i = r * HIST_W + c;
      hist[i] += (column[r] / 255 - hist[i]) * a;
    }
  }
  for (let i = 0; i < hist.length; i++) histBytes[i] = hist[i] * 255;
}

// ---------- render loop ----------
let spin = 0, clock = 0, last = performance.now();

function resize() {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = Math.round(innerWidth * dpr), h = Math.round(innerHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  return dpr;
}

function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  const dpr = resize();
  const aspect = canvas.width / canvas.height;
  const scale = Math.min(1, aspect * 1.1);
  clock += dt;
  sampleSpectrum();
  updatePop(dt);
  // the big title breathes with the bass while it is on screen
  titleInner.style.setProperty('--beat', (1 + 0.10 * bass).toFixed(3));
  titleInner.style.setProperty('--glow', (0.4 + 0.8 * bass).toFixed(3));
  spin += spinRateAt(clock, bass) * dt;
  const R = rotation(spin, tiltAt(clock), rollAt(clock));

  // ease the point cloud toward the target shape while a morph is running
  if (morphing) {
    let maxD = 0;
    const k = 1 - Math.exp(-5 * dt);
    for (let i = 0; i < posData.length; i++) {
      const d = (posTarget[i] - posData[i]) * k;
      posData[i] += d;
      const ad = d < 0 ? -d : d;
      if (ad > maxD) maxD = ad;
    }
    uploadPos();
    if (maxD < 0.0004) { posData.set(posTarget); uploadPos(); morphing = false; }
  }

  paint(R, dt);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, HIST_W, HIST_H, gl.RED, gl.UNSIGNED_BYTE, histBytes);

  gl.viewport(0, 0, canvas.width, canvas.height);
  const t = now / 1000;

  // background
  gl.disable(gl.BLEND);
  gl.useProgram(bg.p);
  gl.uniform1f(bg.u.uAspect, aspect);
  // halo tracks the globe's average swell (lump averages ~0.5)
  gl.uniform1f(bg.u.uRadius, FOCAL * scale / Math.sqrt(CAM_DIST * CAM_DIST - 1) * (1 + POP_GAIN * MODES[mode].pop * 0.5 * Math.max(0, popMean)));
  gl.uniform1f(bg.u.uBass, bass);
  gl.uniform1f(bg.u.uTime, t);
  gl.bindVertexArray(bgVao);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  // globe
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.useProgram(pts.p);
  gl.uniform1i(pts.u.uSpec, 0);
  gl.uniformMatrix3fv(pts.u.uRot, false, colMajor(R));
  gl.uniform1fv(pts.u['uPop[0]'], popOut);
  gl.uniform3fv(pts.u['uRamp[0]'], PALETTES[palette].stops.flat());
  gl.uniform1f(pts.u.uAspect, aspect);
  gl.uniform1f(pts.u.uScale, scale);
  gl.uniform1f(pts.u.uDpr, dpr);
  gl.uniform1f(pts.u.uTime, t);
  gl.uniform1f(pts.u.uCamDist, CAM_DIST);
  gl.uniform1f(pts.u.uFocal, FOCAL);
  gl.uniform1f(pts.u.uFreqSrc, MODES[mode].freqSrc);
  gl.uniform1f(pts.u.uPopGain, POP_GAIN * MODES[mode].pop);
  gl.uniform1f(pts.u.uBreath, MODES[mode].breath);
  gl.uniform1f(pts.u.uBass, bass);
  gl.bindVertexArray(vao);
  gl.drawArrays(gl.POINTS, 0, POINTS);

  requestAnimationFrame(frame);
}

if (gl) requestAnimationFrame(frame);
