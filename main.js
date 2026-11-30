// disco — a spinning point-cloud globe painted with the spectrum of bass_church_11_2025.ogg.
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
// Plane mode (default; M toggles): a spectrum terrain. x = frequency (bass down the
// middle, treble at both edges, log-scaled), z = time (newest row at the front edge,
// scrolling away from the camera), height = level. The same pop springs make the
// front edge bounce on transients.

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

// "pop": a live, springy per-band displacement that deforms the globe on transients
const POP_BANDS = 64;
const POP_K = 170, POP_C = 8;   // spring stiffness / damping (underdamped -> wobble)
const POP_GAIN = 0.5;           // max outward push as a fraction of radius
const CAM_DIST = 3.2, FOCAL = 2.2;

// plane (terrain) mode
const PLANE_T = 192;         // rows of time history (ring buffer texture height)
const ROW_RATE = 30;         // history rows per second -> ~6 s across the plane
const GRID_X = 241;          // mesh columns (odd, so there's a vertex at x = 0)
const GRID_Z = PLANE_T - 4;  // mesh rows (a little short of the ring so it never samples unwritten rows)
const PLANE_HALF_W = 2.6, PLANE_DEPTH = 6.0, PLANE_HEIGHT = 0.85;
const PLANE_POP = 0.45;      // front-edge spring push, in height units
const MODES = ['plane', 'globe'];
let mode = 0;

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
uniform float uAspect, uRadius, uBass, uTime, uHorizon, uPlane;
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
  // plane mode: glow rising off the horizon
  float above = vUv.y - uHorizon;
  col += vec3(0.20, 0.26, 0.55) * uPlane * exp(-max(above, 0.0) * 3.5) * smoothstep(-0.25, 0.0, above) * (0.25 + 0.6 * uBass);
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
out float vHi;
out float vFace;
out float vSize;
void main() {
  float lon = atan(aPos.x, aPos.z);
  float lat = asin(clamp(aPos.y, -1.0, 1.0));
  float u = fract(lon / 6.2831853);
  float f = abs(lat) / 1.5707963;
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

  vec3 p = uRot * (aPos * (1.0 + 0.10 * hi + ${POP_GAIN.toFixed(3)} * push));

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

const plVS = `#version 300 es
in vec2 aGrid;               // x: -1..1 across (|x| = frequency), y: 0 (front, newest) .. 1 (back, oldest)
uniform sampler2D uHist;     // x = frequency band, y = time row (ring buffer, REPEAT)
uniform mat4 uVP;
uniform float uHead;         // fractional row coordinate of the front edge
uniform float uPop[${POP_BANDS}];
uniform float uTime;
out vec3 vWorld;
out vec3 vN;
out vec2 vGrid;
out float vRow;
out float vHi;
out float vFade;
const float T = float(${PLANE_T});
const float SPAN = float(${GRID_Z - 1});
float popAt(float f) {
  float pf = f * float(${POP_BANDS - 1});
  int pi = int(pf);
  return mix(uPop[pi], uPop[min(pi + 1, ${POP_BANDS - 1})], fract(pf));
}
// returns (hi, push): painted level and live spring push at grid point g
vec2 level(vec2 g) {
  float f = clamp(abs(g.x), 0.0, 1.0);
  float row = uHead - g.y * SPAN;
  float a = texture(uHist, vec2((f * float(${HIST_H - 1}) + 0.5) / float(${HIST_H}), (row + 0.5) / T)).r;
  float hi = pow(a, 2.0);
  float lump = 0.5 + 0.5 * sin(g.x * 9.0 + uTime * 0.7 + 2.0 * sin(g.y * 20.0 - uTime * 0.4));
  float push = popAt(f) * (0.3 + 0.7 * lump) * exp(-g.y * 9.0);
  return vec2(hi, push);
}
float height(vec2 g) {
  vec2 l = level(g);
  float edge = 1.0 - smoothstep(0.82, 1.0, abs(g.x));   // settle the outer edges down
  return ${PLANE_HEIGHT.toFixed(3)} * (l.x + ${PLANE_POP.toFixed(3)} * l.y) * edge;
}
vec3 world(vec2 g) { return vec3(g.x * ${PLANE_HALF_W.toFixed(3)}, height(g), -g.y * ${PLANE_DEPTH.toFixed(3)}); }
void main() {
  vec2 l = level(aGrid);
  vec3 p = world(aGrid);
  vec2 dx = vec2(1.0 / float(${(GRID_X - 1) / 2}), 0.0), dz = vec2(0.0, 1.0 / SPAN);
  vec3 tx = world(aGrid + dx) - world(aGrid - dx);
  vec3 tz = world(aGrid + dz) - world(aGrid - dz);
  vN = normalize(cross(tz, tx));
  vWorld = p;
  vGrid = aGrid;
  vRow = uHead - aGrid.y * SPAN;
  vHi = clamp(l.x + 0.9 * l.y, 0.0, 1.4);
  vFade = (1.0 - smoothstep(0.6, 1.0, aGrid.y)) * (1.0 - smoothstep(0.88, 1.0, abs(aGrid.x)));
  gl_Position = uVP * vec4(p, 1.0);
}`;

const plFS = `#version 300 es
precision highp float;
in vec3 vWorld;
in vec3 vN;
in vec2 vGrid;
in float vRow;
in float vHi;
in float vFade;
uniform vec3 uRamp[6];
uniform vec3 uEye;
out vec4 o;
vec3 ramp(float x) {
  x = clamp(x / 1.3, 0.0, 1.0) * 5.0;
  int i = int(min(x, 4.0));
  return mix(uRamp[i], uRamp[i + 1], smoothstep(0.0, 1.0, x - float(i)));
}
void main() {
  vec3 n = normalize(vN);
  if (!gl_FrontFacing) n = -n;
  vec3 V = normalize(uEye - vWorld);
  vec3 L = normalize(vec3(-0.3, 0.75, -0.6));          // key light from behind, so ridges get rims
  float diff = 0.35 + 0.65 * max(dot(n, L), 0.0);
  float rim = pow(1.0 - max(dot(n, V), 0.0), 3.0);
  vec3 c = ramp(vHi);

  // grid: lines across frequency, and lines along time that ride with the data
  vec2 gc = vec2(vGrid.x * 40.0, vRow / 4.0);
  vec2 fw = fwidth(gc);
  vec2 ln = 1.0 - smoothstep(vec2(0.0), fw * 1.3, abs(fract(gc - 0.5) - 0.5));
  ln *= 1.0 - smoothstep(0.25, 0.6, fw);              // drop lines before they alias
  float line = max(ln.x, ln.y * 0.8);

  vec3 col = c * diff * (0.07 + 0.30 * vHi);           // dark body, lit where it's loud
  col += c * rim * (0.10 + 0.35 * vHi);
  col += c * line * (0.22 + 1.1 * vHi);
  float fog = exp(-0.11 * max(length(uEye - vWorld) - 2.0, 0.0));
  float a = vFade * fog;
  o = vec4(col * a, a);                                 // premultiplied (ONE, ONE_MINUS_SRC_ALPHA)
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
const pl = program(plVS, plFS);

// ---------- geometry: Fibonacci sphere ----------
const posData = new Float32Array(POINTS * 3);
const randData = new Float32Array(POINTS);
const golden = Math.PI * (3 - Math.sqrt(5));
for (let i = 0; i < POINTS; i++) {
  const y = 1 - (i + 0.5) / POINTS * 2;
  const r = Math.sqrt(1 - y * y);
  const t = golden * i;
  posData.set([Math.cos(t) * r, y, Math.sin(t) * r], i * 3);
  randData[i] = Math.random();
}
const vao = gl.createVertexArray();
gl.bindVertexArray(vao);
function attrib(name, data, size) {
  const loc = gl.getAttribLocation(pts.p, name);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
}
attrib('aPos', posData, 3);
attrib('aRand', randData, 1);
gl.bindVertexArray(null);
const bgVao = gl.createVertexArray();

// ---------- geometry: plane grid, rows ordered back to front so blending composites right ----------
const gridData = new Float32Array(GRID_X * GRID_Z * 2);
for (let z = 0; z < GRID_Z; z++) for (let x = 0; x < GRID_X; x++)
  gridData.set([x / (GRID_X - 1) * 2 - 1, z / (GRID_Z - 1)], (z * GRID_X + x) * 2);
const gridIdx = new Uint32Array((GRID_X - 1) * (GRID_Z - 1) * 6);
{
  let k = 0;
  for (let z = GRID_Z - 2; z >= 0; z--) for (let x = 0; x < GRID_X - 1; x++) {
    const a = z * GRID_X + x, b = a + 1, c = a + GRID_X, d = c + 1;
    gridIdx.set([a, c, b, b, c, d], k); k += 6;
  }
}
const plVao = gl.createVertexArray();
gl.bindVertexArray(plVao);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, gridData, gl.STATIC_DRAW);
const gridLoc = gl.getAttribLocation(pl.p, 'aGrid');
gl.enableVertexAttribArray(gridLoc);
gl.vertexAttribPointer(gridLoc, 2, gl.FLOAT, false, 0, 0);
gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, gridIdx, gl.STATIC_DRAW);
gl.bindVertexArray(null);

// ---------- spectrum history texture (x = longitude, y = frequency band) ----------
const tex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, tex);
gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, HIST_W, HIST_H, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(HIST_W * HIST_H));
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

// ---------- plane history texture (x = frequency band, y = time row, ring buffer) ----------
const plTex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, plTex);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, HIST_H, PLANE_T, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(HIST_H * PLANE_T));
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
let rowsWritten = 0, rowAcc = 0;
const rowSmooth = new Float32Array(HIST_H), rowBytes = new Uint8Array(HIST_H);
// Push spectrum rows at a fixed rate. The front edge sits one row behind the newest
// so linear filtering never reaches the next (not yet written) slot.
function pushRows(dt) {
  rowAcc += dt * ROW_RATE;
  gl.bindTexture(gl.TEXTURE_2D, plTex);
  while (rowAcc >= 1) {
    rowAcc -= 1;
    // light smoothing along time so single-row flickers don't become spikes
    for (let i = 0; i < HIST_H; i++) rowBytes[i] = rowSmooth[i] += (column[i] - rowSmooth[i]) * 0.55;
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, rowsWritten % PLANE_T, HIST_H, 1, gl.RED, gl.UNSIGNED_BYTE, rowBytes);
    rowsWritten++;
  }
  return (rowsWritten - 2 + rowAcc + PLANE_T) % PLANE_T;   // uHead
}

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

function toggle() {
  if (!actx) initAudio();
  if (actx.state === 'suspended') actx.resume();
  if (audio.paused) { audio.play(); startEl.classList.add('hidden'); }
  else { audio.pause(); startEl.textContent = 'paused'; startEl.classList.remove('hidden'); }
}
startEl.addEventListener('click', toggle);
canvas.addEventListener('click', toggle);
addEventListener('keydown', e => {
  if (e.code === 'Space') { e.preventDefault(); toggle(); }
  const n = parseInt(e.key, 10);
  if (n >= 1 && n <= PALETTES.length) setPalette(n - 1);
  if (e.code === 'KeyM') { mode = (mode + 1) % MODES.length; showLabel(MODES[mode]); }
});
const labelEl = document.getElementById('label');
let labelTimer;
function setPalette(i) {
  palette = i;
  showLabel((i + 1) + ' · ' + PALETTES[i].name);
}
function showLabel(text) {
  labelEl.textContent = text;
  labelEl.classList.remove('hidden');
  clearTimeout(labelTimer);
  labelTimer = setTimeout(() => labelEl.classList.add('hidden'), 1400);
}

// ---------- motion ----------
// R = Rz(roll) * Rx(tilt) * Ry(spin): spin about the globe's own axis, and that axis
// drifts by slow, incommensurate sines so the motion never quite repeats.
// Tilt stays well under 90 deg so a pole never faces the camera head-on.
const tiltAt = t => 0.35 + 0.45 * Math.sin(0.043 * t) + 0.12 * Math.sin(0.11 * t + 2.0);
const rollAt = t => 0.55 * Math.sin(0.031 * t + 1.0) + 0.20 * Math.sin(0.083 * t);
const spinRateAt = (t, energy) => SPIN * (1 + 0.45 * Math.sin(0.05 * t + 0.5)) + 0.06 * energy;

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

// 4x4, column-major (GL layout)
function mul4(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
function perspective(fovy, aspect, n, f) {
  const t = 1 / Math.tan(fovy / 2);
  return [t / aspect, 0, 0, 0, 0, t, 0, 0, 0, 0, (f + n) / (n - f), -1, 0, 0, 2 * f * n / (n - f), 0];
}
function lookAt(e, c) {
  const norm = v => { const l = Math.hypot(...v); return v.map(x => x / l); };
  const z = norm([e[0] - c[0], e[1] - c[1], e[2] - c[2]]);
  const x = norm([z[2], 0, -z[0]]);                     // up = +Y
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  const d = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -d(x, e), -d(y, e), -d(z, e), 1];
}
// slow drifting camera over the plane
function planeCamera(t, aspect) {
  const eye = [0.9 * Math.sin(0.047 * t) + 0.3 * Math.sin(0.13 * t + 1.0),
               1.55 + 0.3 * Math.sin(0.061 * t + 0.4),
               1.0 + 0.25 * Math.sin(0.039 * t + 2.0)];
  const target = [0.25 * Math.sin(0.052 * t + 0.7), -0.1, -2.3];
  // keep at least ~75 deg horizontal field of view on narrow screens
  const fovy = Math.max(50 * Math.PI / 180, 2 * Math.atan(Math.tan(37.5 * Math.PI / 180) / aspect));
  return { eye, vp: mul4(perspective(fovy, aspect, 0.05, 30), lookAt(eye, target)) };
}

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
  spin += spinRateAt(clock, bass) * dt;
  const R = rotation(spin, tiltAt(clock), rollAt(clock));
  const head = pushRows(dt);
  const t = now / 1000;
  gl.viewport(0, 0, canvas.width, canvas.height);
  if (MODES[mode] === 'plane') drawPlane(t, aspect, head);
  else drawGlobe(t, dt, R, aspect, scale, dpr);
  requestAnimationFrame(frame);
}

function drawPlane(t, aspect, head) {
  const cam = planeCamera(clock, aspect);
  // horizon height on screen for the background glow: project a far point on the plane
  const v = cam.vp, P = [0, 0, -PLANE_DEPTH * 0.85];
  const hy = (v[1] * P[0] + v[5] * P[1] + v[9] * P[2] + v[13]) / (v[3] * P[0] + v[7] * P[1] + v[11] * P[2] + v[15]);

  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.useProgram(bg.p);
  gl.uniform1f(bg.u.uAspect, aspect);
  gl.uniform1f(bg.u.uRadius, -10);   // no globe halo
  gl.uniform1f(bg.u.uBass, bass);
  gl.uniform1f(bg.u.uTime, t);
  gl.uniform1f(bg.u.uHorizon, hy);
  gl.uniform1f(bg.u.uPlane, 1);
  gl.bindVertexArray(bgVao);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(pl.p);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, plTex);
  gl.uniform1i(pl.u.uHist, 0);
  gl.uniformMatrix4fv(pl.u.uVP, false, cam.vp);
  gl.uniform3fv(pl.u.uEye, cam.eye);
  gl.uniform1f(pl.u.uHead, head);
  gl.uniform1f(pl.u.uTime, t);
  gl.uniform1fv(pl.u['uPop[0]'], popOut);
  gl.uniform3fv(pl.u['uRamp[0]'], PALETTES[palette].stops.flat());
  gl.bindVertexArray(plVao);
  gl.drawElements(gl.TRIANGLES, gridIdx.length, gl.UNSIGNED_INT, 0);
  gl.disable(gl.DEPTH_TEST);
}

function drawGlobe(t, dt, R, aspect, scale, dpr) {
  paint(R, dt);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, HIST_W, HIST_H, gl.RED, gl.UNSIGNED_BYTE, histBytes);

  // background
  gl.disable(gl.BLEND);
  gl.useProgram(bg.p);
  gl.uniform1f(bg.u.uAspect, aspect);
  // halo tracks the globe's average swell (lump averages ~0.5)
  gl.uniform1f(bg.u.uRadius, FOCAL * scale / Math.sqrt(CAM_DIST * CAM_DIST - 1) * (1 + POP_GAIN * 0.5 * Math.max(0, popMean)));
  gl.uniform1f(bg.u.uBass, bass);
  gl.uniform1f(bg.u.uTime, t);
  gl.uniform1f(bg.u.uPlane, 0);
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
  gl.bindVertexArray(vao);
  gl.drawArrays(gl.POINTS, 0, POINTS);
}
if (gl) requestAnimationFrame(frame);
