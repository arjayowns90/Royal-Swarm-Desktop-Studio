// v1.2.7 dynamic transparent splash over the stepped-hex V6-floor hero plate:
//  - layered HDR golden-amber breathing glow + a live shimmering golden reflection on the glossy tile floor;
//  - electric flashes INSIDE the hive (ART-01): random 3-5 hole groups fire royal-blue Tesla lightning from hole to
//    neighboring hole behind the slabs. It is seen only through the 26 holes and the 8 gaps between the slabs, with soft
//    rays and bloom leaking out, sparks that fly from a hole, and the crown always in front; a blue aura glows behind the
//    hive and crisp blue streaks lie on the floor. A few thin bolts also jump outside, from hole to hole and around the
//    crown to its tips. The honey-gold light never gets darker (ART-02): a strike only adds light to it, on a hard
//    multi-stroke strobe (instant snap-on, dip, restrike, optional 3rd snap, razor-fast drop) in rapid-fire flurries;
//  - animated glossy dripping honey: drops form at the spouts, swell, stretch thin strands, fall onto the floor
//    pools (ripple rings);
//  - fast pixel-art bees streaming between the window edges and the holes (subtle trails) + close camera flybys;
//  - v1.0.0: a slow studio glint that passes over the gold crown and its rubies, then rests;
//  - a layered Web Audio hive soundscape: warm colony hum + close / mid / far multi-bee flybys with stereo panning,
//    true Doppler pitch shift, distance low-pass and gain envelopes, all tied to the bees on screen.
//  Inside the desktop shell it polls the native `splash_status` command (the shell starts the Node server, shows the
//  main window behind this topmost splash, lets it linger, then fades and closes it). In a normal browser it polls
//  same-origin GET /api/health and hands off to "/". ?preview=1 adds a dark backdrop, stays silent and never
//  navigates away (screenshot verification).
//
// Owns: everything the start-up window draws and plays, its one progress bar, and the hand-off to the main window.
// Does NOT own: starting the server or showing the main window (the shell in lib.rs), the bar arithmetic (splash_progress.js).
// Data flow: shell status or server health -> setStatus -> bar and step text -> fadeOut. The animation never waits for either.
// Partners: splash.html (elements), assets/splash_hive_{openings,crown,edges}.png (masks made by scripts/make_splash_masks.py),
//   splash_progress.js (next value), src-tauri/src/lib.rs (status, reveal, closing the window).
// Rules: GPU-00, GPU-04, GPU-05 (only short-lived start windows like this one may be see-through), STU-01, STU-04, ART-01, ART-02.

// ==== Page elements and shared state ====
import { nextShown, stepLabel } from "./splash_progress.js";
const params = new URLSearchParams(location.search);
const PREVIEW = params.get("preview") === "1";
const ipc = window.__TAURI_INTERNALS__ || null;
const REDUCED = (() => { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; } })();
if (PREVIEW) document.body.classList.add("preview");

const stage = document.getElementById("stage");
const hiveImg = document.getElementById("hive");
const fxCanvas = document.getElementById("fx-canvas");
const fx = fxCanvas.getContext("2d");
const elecCanvas = document.getElementById("elec-canvas");
const el = elecCanvas.getContext("2d");
const canvas = document.getElementById("bee-canvas");
const ctx = canvas.getContext("2d");
const barFill = document.getElementById("barFill");
const statusEl = document.getElementById("status");
const stepEl = document.getElementById("stepNo");
const errEl = document.getElementById("errText");
const muteBtn = document.getElementById("mute");

// ==== Hive geometry — where the holes, seams and spouts sit on the picture ====
// ---------------------------------------------------------------- hive geometry (normalized to splash_hive.png)
// Every coordinate below was measured on the saved alpha-cut plate (998 x 919) and is normalized to 0..1, so the
// effects stay locked to the art at any hero size.
const IMG_W = 998, IMG_H = 919;
// Drilled hive holes on the stepped hexagonal faces: [x, y, face] (face: -1 left, 0 front, 1 right).
const HOLES = [
  [0.4479, 0.1654, 0], [0.5351, 0.2067, 0], [0.4369, 0.2481, 0], [0.4629, 0.2927, 0], [0.5691, 0.3351, 0], [0.4840, 0.3765, 0], [0.4339, 0.4168, 0], [0.5601, 0.4168, 0], [0.5311, 0.4548, 0],
  [0.4158, 0.1654, -1], [0.3747, 0.1904, -1], [0.3407, 0.2252, -1], [0.3988, 0.2514, -1], [0.3647, 0.2818, -1], [0.3176, 0.3047, -1], [0.3687, 0.3689, -1], [0.3317, 0.3863, -1],
  [0.5882, 0.1610, 1], [0.6453, 0.1828, 1], [0.6613, 0.2252, 1], [0.6102, 0.2459, 1], [0.6393, 0.2786, 1], [0.6854, 0.3036, 1], [0.6222, 0.3308, 1], [0.6353, 0.3634, 1], [0.6713, 0.3863, 1],
];
const TOWER_CENTER = [0.5010, 0.2850];
// Glowing seams between the stacked hex layers (front-face centers).
const SEAMS = [[0.4950, 0.1502], [0.4988, 0.1861], [0.5002, 0.2285], [0.4983, 0.2709], [0.4988, 0.3145], [0.4993, 0.3558], [0.5021, 0.3972], [0.5053, 0.4385], [0.5081, 0.4755]];
// v1.2.18: the real 3-sided hexagonal groove of every seam (one row per SEAMS entry, top -> bottom), measured on the
// plate pixels: [xLeft, yOuter, xFrontL, xFrontR, yFront, xRight]. Seen from above, every groove is a steep
// isometric bowl: outer-left corner (high) -> front-left hex vertex (low) -> flat front face -> front-right hex vertex
// -> outer-right corner (high again). Each side face was fitted along the bright groove (slope 0.32-0.48, i.e. the
// outer ends sit 26-40 px above the front groove) and its outer end stays >= 10 px inside the hive silhouette.
const SEAM_HEX = [
  [0.3677, 0.1219, 0.4269, 0.5631, 0.1502, 0.6373],
  [0.3591, 0.1572, 0.4337, 0.5639, 0.1861, 0.6427],
  [0.3428, 0.1943, 0.4289, 0.5715, 0.2285, 0.6576],
  [0.3268, 0.2309, 0.4168, 0.5799, 0.2709, 0.6723],
  [0.3147, 0.2713, 0.4140, 0.5836, 0.3145, 0.6914],
  [0.3132, 0.3156, 0.3990, 0.5995, 0.3558, 0.6895],
  [0.3203, 0.3621, 0.4093, 0.5949, 0.3972, 0.6735],
  [0.3334, 0.4067, 0.4168, 0.5939, 0.4385, 0.6611],
  [0.3456, 0.4470, 0.4224, 0.5939, 0.4755, 0.6452],
];
/** Normalized \___/ groove of seam i: outer-left (high) -> front-left -> front-right -> outer-right (high). */
const seamContour = (i) => {
  const [xL, yO, xFL, xFR, yF, xR] = SEAM_HEX[i];
  return [[xL, yO], [xFL, yF], [xFR, yF], [xR, yO]];
};
// Bottom honey-ooze spouts: [spoutX, spoutY, landX, landY, poolX, poolY, poolR] (drops slide down the strand).
const SPOUTS = [
  [0.3727, 0.5027, 0.3737, 0.6768, 0.3878, 0.6931, 0.0280],
  [0.5321, 0.4918, 0.5230, 0.6790, 0.5261, 0.6931, 0.0225],
  [0.6263, 0.5027, 0.6293, 0.6746, 0.6283, 0.6910, 0.0245],
  [0.6062, 0.5180, 0.6062, 0.6507, 0.6062, 0.6572, 0.0094],
  [0.5331, 0.5114, 0.5281, 0.6768, 0.5261, 0.6931, 0.0225],
];
// Golden floor pools: [x, y, r].
const POOLS = [[0.3878, 0.6931, 0.0280], [0.5261, 0.6931, 0.0225], [0.6814, 0.7149, 0.0375], [0.6283, 0.6910, 0.0245], [0.2856, 0.7182, 0.0206], [0.8176, 0.7084, 0.0188], [0.1814, 0.7095, 0.0094], [0.7645, 0.7051, 0.0056]];
// Glossy white porcelain tile floor outline (row-scanned from the tile pixels, clockwise).
const FLOOR_POLY = [
  [0.2395, 0.6115], [0.1533, 0.6366], [0.1543, 0.6529], [0.2365, 0.6670], [0.0561, 0.7225], [0.0561, 0.7378], [0.1052, 0.7628], [0.0511, 0.7835],
  [0.0511, 0.7976], [0.1363, 0.8324], [0.2224, 0.8640], [0.3146, 0.8357], [0.3768, 0.8553], [0.4409, 0.8836], [0.5611, 0.8836], [0.6132, 0.8705],
  [0.6844, 0.8955], [0.7715, 0.8651], [0.7715, 0.8433], [0.7214, 0.8215], [0.7725, 0.8052], [0.8647, 0.8335], [0.9489, 0.8020], [0.9489, 0.7835],
  [0.8938, 0.7639], [0.9449, 0.7454], [0.9449, 0.7236], [0.8968, 0.7062], [0.9369, 0.6866], [0.9369, 0.6659], [0.8517, 0.6387], [0.7735, 0.6659],
  [0.7234, 0.6442], [0.7575, 0.6322], [0.7575, 0.6115], [0.6743, 0.5843], [0.5982, 0.6115], [0.5982, 0.6007], [0.3948, 0.6007], [0.3948, 0.6192],
  [0.3257, 0.6376],
];
// Glossy honey strands for the travelling specular glint: [x, yTop, yBottom].
const STRANDS = [[0.3737, 0.50, 0.67], [0.5225, 0.54, 0.68], [0.6283, 0.50, 0.67]];

let W = 0, H = 0, dpr = 1;
let hive = { x: 0, y: 0, w: 1, h: 1, s: 1 };
function layout() {
  dpr = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; H = window.innerHeight;
  for (const c of [canvas, fxCanvas, elecCanvas]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  const r = hiveImg.getBoundingClientRect();
  const w = r.width || (494 * IMG_W) / IMG_H, h = r.height || 494;
  hive = { x: r.left, y: r.top, w, h, s: w / IMG_W };
  sizeFloorLayer();
  sizeLight();
}
const toScreen = (x, y) => [hive.x + x * hive.w, hive.y + y * hive.h];
// v1.2.16: no #fx-canvas radial glow may come within EDGE_PAD px of the canvas edge, or the window border would slice it
// into a hard line. v1.2.17: the splash covers the whole monitor, so this never triggers on a normal screen (the hive
// sits far inside); it only shrinks a glow on a very short monitor.
const EDGE_PAD = 40;
const edgeSafe = (x, y, r) => Math.max(0, Math.min(r, x - EDGE_PAD, y - EDGE_PAD, W - EDGE_PAD - x, H - EDGE_PAD - y));
window.addEventListener("resize", layout);

// ==== Small maths helpers — random, clamp, ease and the shared breathing pulse ====
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smooth = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const PULSE_PERIOD = 3.8; // matches @keyframes hivePulse in splash.html
const pulseAt = (sec) => 0.5 - 0.5 * Math.cos((2 * Math.PI * sec) / PULSE_PERIOD);

// ==== Golden floor reflection — built once from the picture, then only re-lit ====
const floorLayer = document.createElement("canvas");
const fl = floorLayer.getContext("2d");
let floorMask = null;    // IMG_W x IMG_H, alpha = "glossy porcelain tile" (polygon-clipped)
let reflectBmp = null;   // the glowing tower, mirrored + blurred for the floor
let glints = [];         // tile-highlight glint points [x, y, phase, speed]
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function buildFloorMask() {
  const c = document.createElement("canvas");
  c.width = IMG_W;
  c.height = IMG_H;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.beginPath();
  FLOOR_POLY.forEach(([x, y], i) => (i ? g.lineTo(x * IMG_W, y * IMG_H) : g.moveTo(x * IMG_W, y * IMG_H)));
  g.closePath();
  g.clip();
  g.drawImage(hiveImg, 0, 0, IMG_W, IMG_H);
  const pts = [];
  try {
    const img = g.getImageData(0, 0, IMG_W, IMG_H);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      const t = (d[i + 3] / 255) * smooth(118, 196, mx) * (1 - smooth(34, 74, mx - mn));
      d[i] = d[i + 1] = d[i + 2] = 255;
      d[i + 3] = Math.round(t * 255);
      if (t > 0.85 && (i & 4095) === 0) pts.push([((i / 4) % IMG_W) / IMG_W, Math.floor(i / 4 / IMG_W) / IMG_H]);
    }
    g.putImageData(img, 0, 0);
  } catch { /* opaque-origin image: the polygon-clipped plate alpha stays the mask */ }
  while (pts.length < 24) {
    const x = rand(0.05, 0.95), y = rand(0.62, 0.92);
    if (pointInPoly(x, y, FLOOR_POLY)) pts.push([x, y]);
  }
  glints = Array.from({ length: 22 }, () => {
    const p = pick(pts);
    return [p[0], p[1], rand(0, 1), rand(0.25, 0.6)];
  });
  return c;
}
function buildReflection() {
  const sx = 0.27 * IMG_W, sw = 0.46 * IMG_W, sh = 0.515 * IMG_H, k = 0.62;
  const c = document.createElement("canvas");
  c.width = Math.round(sw);
  c.height = Math.round(sh * k);
  const g = c.getContext("2d");
  g.filter = "blur(6px)";
  g.translate(0, c.height); g.scale(1, -k);
  g.drawImage(hiveImg, sx, 0, sw, sh, 0, 0, sw, sh);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.filter = "none";
  g.globalCompositeOperation = "destination-in";
  const fade = g.createLinearGradient(0, 0, 0, c.height);
  fade.addColorStop(0, "rgba(0,0,0,1)"); fade.addColorStop(0.55, "rgba(0,0,0,.45)"); fade.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = fade;
  g.fillRect(0, 0, c.width, c.height);
  return c;
}
function sizeFloorLayer() {
  floorLayer.width = Math.max(1, Math.round(hive.w));
  floorLayer.height = Math.max(1, Math.round(hive.h));
}

function drawFloorReflection(sec, pulse, flash, liveBursts) {
  if (!floorMask) return;
  if (!lightReady) { flash = 0; liveBursts = []; } // no lightning in the hive without its masks: none on the floor either
  const w = floorLayer.width, h = floorLayer.height;
  fl.globalCompositeOperation = "source-over";
  fl.clearRect(0, 0, w, h);
  // 1. mirrored glowing tower in the glossy porcelain
  if (reflectBmp) {
    fl.globalAlpha = clamp(0.2 + 0.12 * pulse, 0, 0.75);
    fl.drawImage(reflectBmp, 0.27 * w, 0.668 * h, 0.46 * w, (reflectBmp.height / IMG_H) * h);
    fl.globalAlpha = 1;
  }
  // 2. warm golden light pool cast by the hive, breathing with its pulse; a burst never dims it (ART-02), it is
  //    mirrored in blue-white by step 4
  const a = clamp(0.26 + 0.16 * pulse, 0, 0.92);
  fl.save();
  fl.translate(0.5 * w, 0.668 * h);
  fl.scale(1, 0.4);
  const pool = fl.createRadialGradient(0, 0, 0, 0, 0, 0.48 * w);
  pool.addColorStop(0, `rgba(255,224,102,${a.toFixed(3)})`);
  pool.addColorStop(0.35, `rgba(255,168,34,${(a * 0.7).toFixed(3)})`);
  pool.addColorStop(0.75, `rgba(255,115,0,${(a * 0.25).toFixed(3)})`);
  pool.addColorStop(1, "rgba(255,115,0,0)");
  fl.fillStyle = pool;
  fl.beginPath();
  fl.arc(0, 0, 0.48 * w, 0, Math.PI * 2);
  fl.fill();
  fl.restore();
  // 3. a soft specular sheen band sweeping along the isometric tile rows
  const per = 5.4, ph = (sec % per) / per, p = -0.25 + ph * 1.5;
  const band = fl.createLinearGradient(0.02 * w, 0.62 * h, 0.98 * w, 0.95 * h);
  const st = (o) => clamp(p + o, 0, 1);
  band.addColorStop(0, "rgba(255,240,190,0)");
  band.addColorStop(st(-0.09), "rgba(255,240,190,0)");
  band.addColorStop(st(0), `rgba(255,246,214,${(0.3 + 0.2 * pulse + 0.3 * flash).toFixed(3)})`);
  band.addColorStop(st(0.09), "rgba(255,240,190,0)");
  band.addColorStop(1, "rgba(255,240,190,0)");
  fl.fillStyle = band;
  fl.fillRect(0, 0.58 * h, w, 0.42 * h);
  // 4. electric bursts mirrored as royal-blue specular streaks on the glossy floor (v1.2.18): a soft vertical
  //    royal-blue / indigo wash + a crisp thin white-hot streak, only for the holes of each live group that have already ignited.
  //    Drawn with plain source-over alpha (this layer sits on the normal-blended #bee-canvas), so it stays blue.
  //    v1.2.18 whole-hive overpower: first a broad bright blue-white pool across the glossy porcelain under the tower.
  if (flash > 0.02) {
    fl.save();
    fl.translate(0.5 * w, 0.668 * h);
    fl.scale(1, 0.4);
    const bp = fl.createRadialGradient(0, 0, 0, 0, 0, 0.5 * w);
    bp.addColorStop(0, `rgba(147,197,253,${(0.78 * flash).toFixed(3)})`); bp.addColorStop(0.3, `rgba(59,130,246,${(0.6 * flash).toFixed(3)})`);
    bp.addColorStop(0.65, `rgba(37,99,235,${(0.28 * flash).toFixed(3)})`); bp.addColorStop(1, "rgba(79,70,229,0)");
    fl.fillStyle = bp;
    fl.beginPath();
    fl.arc(0, 0, 0.5 * w, 0, Math.PI * 2);
    fl.fill();
    fl.restore();
  }
  for (const b of liveBursts) {
    for (const [j, hIdx] of b.holes.entries()) {
      const L = b.lit[j];
      if (L < 0.02) continue;
      const [hx] = HOLES[hIdx];
      const x = hx * w, y = (0.69 + (0.48 - HOLES[hIdx][1]) * 0.25) * h;
      const g = fl.createRadialGradient(x, y, 0, x, y, 0.06 * w);
      g.addColorStop(0, `rgba(59,130,246,${(0.7 * L).toFixed(3)})`);
      g.addColorStop(0.45, `rgba(37,99,235,${(0.34 * L).toFixed(3)})`);
      g.addColorStop(1, "rgba(79,70,229,0)");
      fl.save();
      fl.translate(x, y);
      fl.scale(0.45, 1.4);
      fl.translate(-x, -y);
      fl.fillStyle = g;
      fl.beginPath();
      fl.arc(x, y, 0.06 * w, 0, Math.PI * 2);
      fl.fill();
      fl.restore();
      const len = 0.075 * h * (0.6 + 0.4 * L);
      const st = fl.createLinearGradient(x, y - len, x, y + len);
      st.addColorStop(0, "rgba(37,99,235,0)"); st.addColorStop(0.5, `rgba(255,255,255,${(0.9 * L).toFixed(3)})`); st.addColorStop(1, "rgba(37,99,235,0)");
      fl.strokeStyle = st; fl.lineWidth = 1.2; fl.beginPath(); fl.moveTo(x, y - len); fl.lineTo(x, y + len); fl.stroke();
    }
  }
  // 5. subtle moving tile-highlight glints (all flare brighter with a burst)
  for (const gl of glints) {
    const tw = Math.pow(Math.max(0, Math.sin(2 * Math.PI * (sec * gl[3] + gl[2]))), 6);
    const ga = clamp(tw * (0.75 + 0.25 * pulse) + flash * 0.6, 0, 1);
    if (ga < 0.04) continue;
    const x = gl[0] * w, y = gl[1] * h, r = 2.2 + 3.2 * ga;
    fl.strokeStyle = `rgba(255,248,216,${ga.toFixed(3)})`; fl.lineWidth = 0.9;
    fl.beginPath();
    fl.moveTo(x - r * 1.6, y);
    fl.lineTo(x + r * 1.6, y);
    fl.moveTo(x, y - r * 0.8);
    fl.lineTo(x, y + r * 0.8);
    fl.stroke();
    const dot = fl.createRadialGradient(x, y, 0, x, y, r);
    dot.addColorStop(0, `rgba(255,252,236,${ga.toFixed(3)})`);
    dot.addColorStop(1, "rgba(255,224,102,0)");
    fl.fillStyle = dot;
    fl.beginPath();
    fl.arc(x, y, r, 0, Math.PI * 2);
    fl.fill();
  }
  // clip everything to the irregular porcelain tile floor
  fl.globalCompositeOperation = "destination-in";
  fl.drawImage(floorMask, 0, 0, w, h);
  fl.globalCompositeOperation = "source-over";
  ctx.drawImage(floorLayer, hive.x, hive.y, hive.w, hive.h);
}

// ==== Inner light — masks and small buffers that keep the electricity inside the hive ====
// ART-01: the lightning burns INSIDE the hive. The plate is one flat picture, so three masks made from it say where it is
// open and what stands in front (scripts/make_splash_masks.py). Back to front: what burns inside (`ink`) is cut to the
// real holes and gaps, a few bolts jump outside from hole to hole and to the tips of the crown, sparks fly out, and the
// crown is taken out of the whole picture before it reaches the screen. The soft light that leaks out over the honey (rays,
// bloom, lit slab edges) is only ever added to the gold on #fx-canvas (ART-02). The buffers cover the hive only,
// are made once per size and reused. Without all three masks no lightning is drawn at all: never an unmasked bolt.
const LIGHT_BOX = [0.10, -0.08, 0.90, 0.72]; // the part of the picture the light can reach: [left, top, right, bottom]
const SOFT = 3;             // rays and bloom are made at a third of the size
const RAY_STEP = 0.015;     // each ray sample lies this much farther from the light than the one before
const RAY_KEEP = 0.945;     // ... and keeps this much of its strength
const RAY_DOUBLINGS = 5;    // 2^5 = 32 samples along every ray
const newLayer = () => document.createElement("canvas").getContext("2d");
const ink = newLayer(), out = newLayer(), rim = newLayer();             // full size: inside the hive, the result, slab edges
const mist = newLayer(), haze = newLayer(), veil = newLayer(), rayA = newLayer(), rayB = newLayer(); // 1 / SOFT
const openCut = newLayer(), crownCut = newLayer(), edgeCut = newLayer(), wallCut = newLayer(); // the masks at the size of the hive on this screen
let lightReady = false;
let box = { x: 0, y: 0, w: 1, h: 1 }; // LIGHT_BOX on the screen, on whole device pixels
// The inner back wall of the crown, seen between its front points: the only place on it that may mirror some blue.
const CROWN_WELLS = [
  [[530, 62], [535, 61], [540, 62], [536, 70], [532, 72], [530, 68]],
  [[557, 62], [564, 57], [569, 66], [580, 69.5], [588, 68], [586, 74], [597, 76], [590, 83], [580, 89], [571, 91], [564, 89], [558, 81], [555, 70]],
  [[611, 79], [620, 77], [624, 80], [632, 86], [645, 84], [646, 90], [654, 91], [648, 99], [637, 105], [626, 109], [618, 106], [612, 97], [608, 85]],
];
// What can be seen under the hive in front of the cables: below the lowest slab, left of the honey strand.
const UNDER_HIVE = [[392, 461], [419, 472], [520, 472], [518, 485], [513, 500], [515.5, 560], [514, 610], [505, 640], [400, 640]];
// The gold band of the crown with its rubies' lower row and the last px of its rim, where the crown mask lets light through:
// no crisp line may ever cross it. It follows CROWN_RIM of make_splash_masks.py, from 2 px below it to 14 px above.
const CROWN_BAND = [[508, 99], [512, 113], [532, 125], [565, 137.5], [599, 149], [633, 156], [662, 156.5], [672, 144], [664, 138], [634, 141], [601, 134.5], [568, 123], [535, 110.5], [517, 100]];
const TIP_GLOW = 9; // plate px around a tip of the crown that light up when a bolt lands on it
// Every opening is bored into thick honey. What is seen of its inner wall depends on the face it sits in (as on the plate):
// the near edge hides the light, so the light looks pushed this far away from it [face, x, y], in plate pixels.
const BORE_SHIFT = [[-1, 3.4, 2.6], [0, 0.6, 3.6], [1, -3.4, 2.6]];
const WALL_DEPTH = 1.5; // how much of the wall is seen, in BORE_SHIFTs: deep holes, not stickers
const WALL_DARK = "rgba(58,16,0,.62)"; // the wall is the honey of the plate itself, in warm shadow
const GAP_WEBS = 11;                  // places along a gap where honey stands in front of the light
let crownWells = null, underHive = null, frontAir = null, tipDiscs = [];
function platePath(polys) {
  const path = new Path2D();
  for (const poly of polys) {
    poly.forEach(([x, y], i) => path[i ? "lineTo" : "moveTo"](...toScreen(x / IMG_W, y / IMG_H)));
    path.closePath();
  }
  return path;
}
function sizeLight() {
  lightReady = false;
  if (!W || !masks.every((m) => m.complete && m.naturalWidth)) return;
  const [l, t] = toScreen(LIGHT_BOX[0], LIGHT_BOX[1]), [r, b] = toScreen(LIGHT_BOX[2], LIGHT_BOX[3]);
  const px = Math.floor(l * dpr), py = Math.floor(t * dpr), pw = Math.max(SOFT, Math.ceil(r * dpr) - px), ph = Math.max(SOFT, Math.ceil(b * dpr) - py);
  box = { x: px / dpr, y: py / dpr, w: pw / dpr, h: ph / dpr };
  for (const g of [ink, out, rim, openCut, crownCut, edgeCut, wallCut]) { g.canvas.width = pw; g.canvas.height = ph; }
  for (const g of [mist, haze, veil, rayA, rayB]) { g.canvas.width = Math.ceil(pw / SOFT); g.canvas.height = Math.ceil(ph / SOFT); }
  [openCut, crownCut, edgeCut].forEach((g, i) => {
    toBox(g);
    g.imageSmoothingQuality = "high";
    g.drawImage(masks[i], hive.x, hive.y, hive.w, hive.h);
  });
  carveWalls();
  crownWells = platePath(CROWN_WELLS);
  underHive = platePath([UNDER_HIVE]);
  const [bl, bt, br, bb] = [LIGHT_BOX[0] * IMG_W - 9, LIGHT_BOX[1] * IMG_H - 9, LIGHT_BOX[2] * IMG_W + 9, LIGHT_BOX[3] * IMG_H + 9];
  frontAir = platePath([[[bl, bt], [br, bt], [br, bb], [bl, bb]], CROWN_BAND]); // even-odd: everything but the band
  tipDiscs = CROWN_TIPS.map(([x, y]) => platePath([Array.from({ length: 16 }, (_, k) => [x * IMG_W + TIP_GLOW * Math.cos((k * Math.PI) / 8), y * IMG_H + TIP_GLOW * Math.sin((k * Math.PI) / 8)])]));
  lightReady = true;
  stage.classList.add("lit"); // lets .flashbloom shine: its own CSS mask uses the same crown picture
}
/** The inner walls of all openings, once per size: what the openings mask loses when it is pushed along each face's bore. */
function carveWalls() {
  const left = SEAM_HEX.map(([, , x, , y]) => [x * IMG_W, y * IMG_H]), right = SEAM_HEX.map(([, , , x, y]) => [x * IMG_W, y * IMG_H]);
  const [lt, lb, rt, rb] = [left[0][0], left[8][0], right[0][0], right[8][0]];
  const L = [[lt, 60], ...left, [lb, 480]], R = [[rt, 60], ...right, [rb, 480]];
  const faces = [[...L, [280, 480], [280, 60]], [...L, ...R.slice().reverse()], [...R, [730, 480], [730, 60]]];
  toBox(wallCut);
  BORE_SHIFT.forEach(([, dx, dy], i) => {
    wipe(rim);
    lay(rim, openCut);
    rim.globalCompositeOperation = "destination-out";
    rim.filter = `blur(${(1.3 * hive.s * dpr).toFixed(2)}px)`;
    rim.drawImage(openCut.canvas, box.x + dx * WALL_DEPTH * hive.s, box.y + dy * WALL_DEPTH * hive.s, box.w, box.h);
    rim.filter = "none";
    wallCut.save();
    wallCut.clip(platePath([faces[i]]));
    lay(wallCut, rim);
    wallCut.restore();
  });
  // a gap is far narrower than a hole: only part of its wall shows, or no light would be left in it
  wallCut.globalCompositeOperation = "destination-out";
  wallCut.strokeStyle = "rgba(0,0,0,.6)";
  wallCut.lineWidth = 10 * hive.s;
  for (let i = 1; i < SEAM_HEX.length; i++) strokePts(wallCut, seamContour(i).map(([x, y]) => toScreen(x, y)));
  wallCut.globalCompositeOperation = "source-over";
  // a gap is no neon tube: uneven honey stands in it, always at the same places
  const fixed = (n) => { const v = Math.sin(n * 91.7) * 4375.5; return v - Math.floor(v); };
  for (let i = 1; i < SEAM_HEX.length; i++) {
    for (let k = 0; k < GAP_WEBS; k++) {
      const n = i * 31 + k, [xL, yO, xFL, xFR, yF, xR] = SEAM_HEX[i], x = xL + (xR - xL) * ((k + fixed(n)) / GAP_WEBS);
      const y = x < xFL ? yO + ((yF - yO) * (x - xL)) / (xFL - xL) : x > xFR ? yF + ((yO - yF) * (x - xFR)) / (xR - xFR) : yF;
      const [sx, sy] = toScreen(x, y), r = (9 + 17 * fixed(n + 0.5)) * hive.s, a = 0.75 * fixed(n + 0.25);
      const web = wallCut.createRadialGradient(sx, sy, 0, sx, sy, r);
      web.addColorStop(0, `rgba(0,0,0,${a.toFixed(3)})`); web.addColorStop(0.5, `rgba(0,0,0,${(a * 0.7).toFixed(3)})`); web.addColorStop(1, "rgba(0,0,0,0)");
      wallCut.fillStyle = web;
      wallCut.fillRect(sx - r, sy - r, 2 * r, 2 * r);
    }
  }
  cutTo(wallCut, openCut);
  wallCut.globalCompositeOperation = "source-in";
  wallCut.drawImage(hiveImg, hive.x, hive.y, hive.w, hive.h);
  wallCut.globalCompositeOperation = "source-atop";
  wallCut.fillStyle = WALL_DARK;
  wallCut.fillRect(box.x, box.y, box.w, box.h);
  wallCut.globalCompositeOperation = "source-over";
}
/** Screen coordinates (CSS px) for a buffer that covers `box`, whatever its size. */
const toBox = (g) => g.setTransform(g.canvas.width / box.w, 0, 0, g.canvas.height / box.h, (-box.x * g.canvas.width) / box.w, (-box.y * g.canvas.height) / box.h);
function wipe(g) {
  toBox(g);
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
  g.clearRect(box.x, box.y, box.w, box.h);
}
const lay = (g, from, alpha = 1, op = "source-over") => {
  g.globalAlpha = alpha;
  g.globalCompositeOperation = op;
  g.drawImage(from.canvas, box.x, box.y, box.w, box.h);
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
};
const cutTo = (g, mask) => lay(g, mask, 1, "destination-in");
const cutAway = (g, mask) => lay(g, mask, 1, "destination-out");
/** Colours everything already in g; strongest at the light, gone at radius r. `lighter` above only ever adds up coverage. */
function tint(g, x, y, r, stops) {
  const c = g.createRadialGradient(x, y, 0, x, y, r);
  for (const [at, color, a] of stops) c.addColorStop(at, eRgba(color, a));
  g.globalCompositeOperation = "source-in";
  g.fillStyle = c;
  g.fillRect(box.x, box.y, box.w, box.h);
  g.globalCompositeOperation = "source-over";
}
/** Keeps what is in g only around x, y: full strength there, `floor` of it from radius r on. */
function near(g, x, y, r, floor) {
  const c = g.createRadialGradient(x, y, 0, x, y, r);
  c.addColorStop(0, "rgba(0,0,0,1)");
  c.addColorStop(1, `rgba(0,0,0,${floor})`);
  g.globalCompositeOperation = "destination-in";
  g.fillStyle = c;
  g.fillRect(box.x, box.y, box.w, box.h);
  g.globalCompositeOperation = "source-over";
}
/**
 * Keeps what is in g only around the holes that burn right now, and in the gaps beside them. Every other hole keeps the gold
 * ember of the picture: half blue over gold is only a dull grey.
 */
const LIT_REACH = [0.05, 0.11]; // share of the hive's width around a burning hole: full light up to here, none from there on
function keepLit(g) {
  wipe(rim);
  for (const b of bursts) {
    b.holes.forEach((i, j) => {
      if (b.lit[j] < 0.02) return;
      const [x, y] = toScreen(HOLES[i][0], HOLES[i][1]), r = LIT_REACH[1] * hive.w;
      const c = rim.createRadialGradient(x, y, 0, x, y, r);
      c.addColorStop(0, "rgba(0,0,0,1)"); c.addColorStop(LIT_REACH[0] / LIT_REACH[1], "rgba(0,0,0,1)"); c.addColorStop(1, "rgba(0,0,0,0)");
      rim.fillStyle = c;
      rim.fillRect(x - r, y - r, 2 * r, 2 * r);
    });
  }
  rim.globalCompositeOperation = "destination-out";
  rim.fillStyle = "#000";
  HOLES.forEach(([hx, hy], i) => {
    if (bursts.some((b) => (b.lit[b.holes.indexOf(i)] ?? 0) >= 0.02)) return;
    const [x, y] = toScreen(hx, hy);
    rim.beginPath();
    rim.arc(x, y, 14 * hive.s, 0, Math.PI * 2); // a hole with its rim, but not the gap above or below it
    rim.fill();
  });
  rim.globalCompositeOperation = "source-over";
  cutTo(g, rim);
}
/**
 * The walls stand in front of the light: honey in shadow, blue where the light is near, and a thin lit rim that faces it.
 * All of it lies on the light only ("source-atop"), so an opening that does not burn is never darkened.
 */
const RIM_ZOOM = 0.988; // the openings, shrunk towards the light, leave exactly the rims that look at it
function drawWalls(x, y, flash) {
  lay(ink, wallCut, 0.94 * flash, "source-atop");
  const wash = ink.createRadialGradient(x, y, 0, x, y, 0.2 * hive.w);
  wash.addColorStop(0, eRgba("light", 0.26 * flash)); wash.addColorStop(0.4, eRgba("blue", 0.16 * flash)); wash.addColorStop(1, eRgba("royal", 0));
  ink.globalCompositeOperation = "source-atop";
  ink.fillStyle = wash;
  ink.fillRect(box.x, box.y, box.w, box.h);
  ink.globalCompositeOperation = "source-over";
  wipe(rim);
  lay(rim, openCut);
  rim.globalCompositeOperation = "destination-out";
  rim.drawImage(openCut.canvas, x + (box.x - x) * RIM_ZOOM, y + (box.y - y) * RIM_ZOOM, box.w * RIM_ZOOM, box.h * RIM_ZOOM);
  tint(rim, x, y, 0.42 * hive.w, [[0, "core", 1], [0.3, "ice", 0.9], [0.6, "light", 0.6], [1, "blue", 0]]);
  lay(ink, rim, flash, "source-atop");
}
/** Breaks a spread of light into shafts: around x, y every direction gets its own strength, new with every call. */
const SHAFTS = 26;
function shafts(g, x, y) {
  const c = g.createConicGradient(rand(0, 0.24), x, y);
  const first = rand(0.2, 1);
  for (let i = 0; i <= SHAFTS; i++) c.addColorStop(i / SHAFTS, `rgba(0,0,0,${(i % SHAFTS ? (i % 2 ? rand(0.65, 1) : rand(0.1, 0.45)) : first).toFixed(3)})`);
  g.globalCompositeOperation = "destination-in";
  g.fillStyle = c;
  g.fillRect(box.x, box.y, box.w, box.h);
  g.globalCompositeOperation = "source-over";
}
/**
 * Light that leaks out of the lit openings: rays away from the light at x, y, bloom on the honey, and lit slab edges. It ends
 * up in `mist` and `rim`, white where it is strong and pale blue only where it is weak: added to honey, white makes brighter
 * honey, while a strong blue turns it mauve. addSpill() puts it on the screen.
 */
function spillLight(x, y) {
  const soft = `blur(${((8 * hive.s * haze.canvas.width) / box.w + 0.8).toFixed(1)}px)`;
  wipe(mist);
  lay(mist, ink);
  // rays: the lit openings around the light, smeared away from it
  let from = rayA, to = rayB;
  wipe(from);
  lay(from, mist);
  near(from, x, y, 0.3 * hive.w, 0.18);
  for (let k = 0; k < RAY_DOUBLINGS; k++) {
    const far = 2 ** k, s = 1 + RAY_STEP * far;
    wipe(to);
    lay(to, from);
    to.globalAlpha = RAY_KEEP ** far;
    to.globalCompositeOperation = "lighter";
    to.drawImage(from.canvas, x + (box.x - x) * s, y + (box.y - y) * s, box.w * s, box.h * s);
    [from, to] = [to, from];
  }
  shafts(from, x, y);
  tint(from, x, y, 0.38 * hive.w, [[0, "ice", 0.6], [0.3, "light", 0.34], [0.7, "light", 0.12], [1, "light", 0]]);
  // bloom: a wide soft glow around every lit opening
  wipe(haze);
  haze.filter = soft;
  lay(haze, mist, 1, "lighter");
  lay(haze, mist, 1, "lighter");
  haze.filter = "none";
  // slab edges beside a lit opening
  wipe(rim);
  lay(rim, haze, 1, "lighter");
  lay(rim, haze, 1, "lighter");
  cutTo(rim, edgeCut);
  tint(rim, x, y, 0.45 * hive.w, [[0, "ice", 0.7], [0.3, "light", 0.35], [1, "light", 0]]);
  tint(haze, x, y, 0.45 * hive.w, [[0, "ice", 0.45], [0.3, "light", 0.3], [1, "light", 0]]);
  // the bolts themselves, seen through the honey or in front of it: here only ever as a wide blur, never as a line
  wipe(veil);
  veil.lineCap = "round";
  veil.lineJoin = "round";
  for (const b of bursts) {
    veil.strokeStyle = eRgba("ice", 0.55 * b.level);
    veil.lineWidth = 13 * hive.s + 3;
    for (const arc of [...b.arcs, ...b.outer]) strokePts(veil, arc.main);
  }
  wipe(mist);
  lay(mist, haze);
  lay(mist, from, 1, "lighter");
  rim.filter = `blur(${(9 * hive.s * dpr).toFixed(1)}px)`;
  lay(rim, veil, 0.55, "lighter");
  rim.filter = "none";
}
/** ART-02: the light of a strike on the honey is added to the gold light of #fx-canvas, never laid over it. */
const SPILL_GAIN = 0.85; // the one number to turn if the honey gets too pale or the strike too weak
function addSpill(g) {
  if (!lightReady || flashLevel < 0.02) return; // the buffers still hold the strike before
  lay(g, mist, SPILL_GAIN, "lighter");
  lay(g, rim, SPILL_GAIN, "lighter");
}

// ==== Electric flashes — lightning between holes, seams, sparks and blue light ====
// v1.2.18: the flashes are high-voltage TESLA ROYAL BLUE. Everything electric (arcs, hole flares, sparks, the 9
// seam crackles) is drawn on #elec-canvas with plain source-over alpha. The golden #fx-canvas is screen-blended, and
// screen(blue over hive gold 255,170,25) sums to near-white, so blue drawn there washed out. Over normal compositing
// the deep saturated royal blues keep their hue on top of the gold.
// Palette: a deep royal-blue / electric indigo-violet ionized corona (#1d4ed8 / #2563eb / #4f46e5), a vivid electric
// blue plasma mid (#3b82f6 / #60a5fa), and a blinding white-hot plasma core (#ffffff / #f4f9ff): 2.0-2.8 px on the
// main bolts, 1.2-1.6 px on branches, seam pockets and sparks, framed tightly by crisp electric blue.
// Each burst picks a random group of 3-5 holes: every new hole jumps from the chain tip or branches from an earlier
// sparking hole to a neighboring hole. They snap on one after another in fast 10-32 ms leader hops, joined by bold
// jagged royal-blue lightning arcs. While a burst is live, all 8 gaps crackle with broken plasma pockets.
const BURST_MIN_HOLES = 3;
const BURST_MAX_HOLES = 5;
const REDUCED_PEAK = 0.45; // with reduced motion no strike gets brighter than this
const MAX_LIVE_BURSTS = 2; // at most two groups crackle at once -> never more than 10 of the 26 holes lit
const ELECTRIC = {
  halo: "79,70,229",     // #4f46e5 electric indigo-violet outer corona edge
  deep: "29,78,216",     // #1d4ed8 deep saturated royal-blue corona
  royal: "37,99,235",    // #2563eb royal-blue corona / spark tails
  blue: "59,130,246",    // #3b82f6 vivid electric-blue plasma mid
  light: "96,165,250",   // #60a5fa bright electric-blue plasma highlight
  ice: "244,249,255",    // #f4f9ff white-hot plasma rim (core-width strokes only)
  core: "255,255,255",   // #ffffff blinding white-hot filament (1.2-2.8 px only)
};
const eRgba = (c, a) => `rgba(${ELECTRIC[c]},${clamp(a, 0, 1).toFixed(3)})`;
const bursts = [];
const sparks = [];
let nextBurst = 0.5;
let flurryLeft = 0; // snappy strikes still to come in the current rapid-fire flurry
let flashLevel = 0;
// v1.2.18 snap-crackle timing (seconds). Real lightning is a hard multi-stroke strobe, not a smooth bell: an instant
// full-power stroke, a hard dip, an instant restrike, an optional 3rd snap, then a razor-fast drop back to 0.
const HOP = [0.01, 0.032];          // leader hop between neighboring holes
const STROKE = [0.025, 0.045];      // 1st stroke at 1.0
const DIP = [0.018, 0.035];         // hard dip ...
const DIP_LEVEL = [0.05, 0.18];     // ... down to 5-18 %
const RESTRIKE = [0.025, 0.05];     // instant restrike ...
const RESTRIKE_LEVEL = [0.85, 1];   // ... at 85-100 %
const SNAP3 = [0.02, 0.035];        // optional 3rd quick snap ...
const SNAP3_LEVEL = [0.6, 0.9];     // ... at 60-90 %
const TAIL = [0.045, 0.08];         // razor-fast drop to 0
const REJITTER = [0.016, 0.022];    // regenerate every live bolt every 1-2 frames
const FLURRY_GAP = [0.1, 0.22];     // strike -> strike inside a flurry (2-3 strikes in ~0.3-0.7 s)
const BREATH = [0.5, 1.1];          // warm honey-gold breath after a flurry's last strike ends
const SPARK_LIFE = [0.15, 0.36];
const SPARK_GRAVITY = 620;          // px / s^2: embers are thrown out, slow down and fall away
const SPARK_SPEED = [150, 470];     // px / s
const SPARK_STAGGER = [0.014, 0.05]; // s from one ember of an opening to its next: never a burst in one frame
const SPARK_TRAIL = [0.05, 0.12];   // s of its own path that an ember still glows along: a young one still hangs on its opening
// cable-snap arcs: ~35 % of bursts that light a lower-tier hole also snap a branching arc down onto the braided cable
// bundle below the hive (normalized [0.50, 0.56] -> [0.50, 0.68])
const CABLE_SNAP_CHANCE = 0.35;
const LOWER_TIER_Y = 0.35;          // holes at or below this y sit on the lower tiers of the tower
const CABLE = [[0.4900, 0.56], [0.4850, 0.67]];
// Bolts outside the hive: from hole to hole in front of the slabs, and around the crown from outside to its tips (apex of
// every point, left -> right). A lane is [holes it may start from, a point in the open air it runs through, the tips it
// reaches one after the other]. The outermost tip is always hit first: a bolt straight to an inner one would cross metal.
// Holes 1, 17 and 18 lie too close under the rim to start one.
const CROWN_TIPS = [[0.5271, 0.0185], [0.5591, 0.0163], [0.6192, 0.0305], [0.6743, 0.0566], [0.6974, 0.0773]];
const CROWN_LANES = [[[0, 9, 10], [0.473, 0.05], [0, 1, 2]], [[19, 22], [0.735, 0.135], [4, 3, 2]]];
const CROWN_ARC_CHANCE = 0.45;     // of the bursts that light a hole of a lane
const MAX_OUTER_BOLTS = 4;         // of one burst, all kinds together
const FRONT_BOW = [0.08, 0.18];    // how far a bolt between two holes bends, as a share of its length
const FRONT_SKIP = 17;             // this hole is half under the crown: no bolt in front of it
const HOLE_RIM = 8;                // plate px from the middle of a hole to its rim, where a bolt outside starts
const SNAP_TOP = 0.496, SNAP_FROM = [0.470, 0.502]; // it starts behind the lowest slab, on the side of the hole that fired it
/**
 * One strike's strobe waveform: hard steps [{ end, from, to }] (piecewise, instant edges; only the tail ramps).
 * Every hole of the chain (ignited by maxAt) is reached before the restrike ends, so the whole channel restrikes.
 */
function strikeWave(maxAt) {
  const seg = [];
  let t = 0;
  const hold = (d, v) => {
    t += d;
    seg.push({ end: t, from: v, to: v });
  };
  hold(rand(...STROKE), 1);
  const dip = rand(...DIP_LEVEL);
  hold(rand(...DIP), dip);
  hold(Math.max(rand(...RESTRIKE), maxAt + 0.015 - t), rand(...RESTRIKE_LEVEL));
  if (Math.random() < 0.6) {
    hold(rand(...DIP), rand(...DIP_LEVEL));
    hold(rand(...SNAP3), rand(...SNAP3_LEVEL));
  }
  const last = seg[seg.length - 1].to;
  t += rand(...TAIL);
  seg.push({ end: t, from: last, to: 0 });
  return seg;
}
/** Envelope value of a strike waveform at time t (0 outside it). */
function strikeLevel(seg, t) {
  if (t < 0) return 0;
  let start = 0;
  for (const s of seg) {
    if (t < s.end) return s.from === s.to ? s.to : s.from + (s.to - s.from) * ((t - start) / (s.end - start));
    start = s.end;
  }
  return 0;
}
function jagged(x0, y0, x1, y1, segs, amp) {
  const pts = [[x0, y0]];
  const nx = -(y1 - y0), ny = x1 - x0, nl = Math.hypot(nx, ny) || 1;
  for (let i = 1; i < segs; i++) {
    const t = i / segs, o = rand(-amp, amp);
    pts.push([x0 + (x1 - x0) * t + (nx / nl) * o, y0 + (y1 - y0) * t + (ny / nl) * o]);
  }
  pts.push([x1, y1]);
  return pts;
}
const holeDist = (a, b) => Math.hypot(HOLES[a][0] - HOLES[b][0], (HOLES[a][1] - HOLES[b][1]) * 0.9);
/** A random group of 3-5 neighboring holes: each new hole jumps from the chain tip or branches from an earlier hole. */
function pickChain(seed) {
  const want = BURST_MIN_HOLES + Math.floor(Math.random() * (BURST_MAX_HOLES - BURST_MIN_HOLES + 1));
  const chain = [seed], links = [];
  while (chain.length < want) {
    const fromPos = chain.length > 1 && Math.random() < 0.4 ? Math.floor(Math.random() * (chain.length - 1)) : chain.length - 1;
    const from = chain[fromPos];
    const free = HOLES.map((_, i) => i).filter((i) => !chain.includes(i)).sort((a, b) => holeDist(from, a) - holeDist(from, b));
    if (!free.length) break;
    const near = free.filter((i) => holeDist(from, i) < 0.17);
    const to = near.length ? pick(near.slice(0, 3)) : free[0];
    links.push([fromPos, chain.length]);
    chain.push(to);
  }
  return { chain, links };
}
/** ~45 % of the bursts that light a hole of a lane also strike the crown: { j, via, tips }, j = place in the chain (else null). */
function pickCrownStrike(chain) {
  for (const [holes, via, tips] of CROWN_LANES) {
    const j = chain.findIndex((h) => holes.includes(h));
    if (j >= 0) return Math.random() < CROWN_ARC_CHANCE ? { j, via, tips } : null;
  }
  return null;
}
/** The 1-3 jumps of a chain that are also seen in front of the slabs, each with its own bend: [{ from, to, bow }]. */
function pickFrontLinks(chain, links, crown) {
  const most = crown ? MAX_OUTER_BOLTS - crown.tips.length : 2 + Math.floor(Math.random() * 2); // a strike and its hops come first
  return links.filter((l) => l.every((j) => chain[j] !== FRONT_SKIP)).slice(0, most).map(([from, to]) => ({ from, to, bow: rand(...FRONT_BOW) }));
}
function fireBurst(seedIdx) {
  const seed = seedIdx ?? Math.floor(Math.random() * HOLES.length);
  const { chain, links } = pickChain(seed);
  // fast leader hops: hole 0 now, every next hole snaps on a random 10-32 ms after the hole it jumped from
  const at = [0];
  for (const [from, to] of links) at[to] = at[from] + rand(...HOP);
  const wave = strikeWave(Math.max(...at));
  const life = wave[wave.length - 1].end;
  const crown = pickCrownStrike(chain);
  bursts.push({ crown, front: pickFrontLinks(chain, links, crown), outer: [], tips: [], flips: 0, holes: chain, links, at, wave, lit: chain.map(() => 0), sparked: chain.map(() => false), t: 0, life, level: 0, arcs: [], arcT: 0, reached: 0,
    cable: pickCableSnap(chain), snap: null });
}
/** ~35 % of bursts that light a lower-tier hole snap an arc from the lowest one down onto the cable bundle (else null). */
function pickCableSnap(chain) {
  const lower = chain.map((h, j) => j).filter((j) => HOLES[chain[j]][1] >= LOWER_TIER_Y);
  if (!lower.length || Math.random() >= CABLE_SNAP_CHANCE) return null;
  const j = lower.reduce((a, k) => (HOLES[chain[k]][1] > HOLES[chain[a]][1] ? k : a));
  return { j, x: CABLE[0][0] + rand(-0.008, 0.008), y: rand(CABLE[0][1], CABLE[1][1]) };
}
/**
 * A few embers for one hole, one after the other. A hole in a side face throws them outward past the edge of the hive. In
 * the front face that would only draw lines across the slabs, so there one ember drops out of the hole itself and the others
 * leave through the outer end of the gap right above or below it, which burns just as hot.
 */
function sparkHole(i) {
  const [hx, hy, face] = HOLES[i];
  const cnt = Math.floor(rand(3, 6));
  const below = SEAMS.findIndex(([, sy]) => sy > hy);
  let wait = 0;
  for (let k = 0; k < cnt; k++) {
    const drop = face === 0 && k === 0;
    const side = face || (Math.random() < 0.5 ? -1 : 1);
    let from = [hx + rand(-0.0014, 0.0014), hy + rand(-0.0014, 0.0014)];
    if (face === 0 && !drop) {
      const [xL, yO, , , , xR] = SEAM_HEX[clamp(below - (Math.random() < 0.5 ? 1 : 0), 1, SEAM_HEX.length - 1)];
      from = [side < 0 ? xL : xR, yO];
    }
    const [x, y] = toScreen(...from);
    const sp = rand(...SPARK_SPEED) * (drop ? 0.4 : 1), ang = drop ? rand(0.9, 1.5) : rand(-0.95, 0.4); // 0 = straight out, 1.57 = down
    sparks.push({ x, y, vx: side * Math.cos(ang) * sp, vy: Math.sin(ang) * sp, wait, run: 0, life: 1, decay: 1 / rand(...SPARK_LIFE),
      trail: rand(...SPARK_TRAIL), size: rand(0.5, 1.15), glow: rand(0.6, 1) });
    wait += rand(...SPARK_STAGGER);
  }
}
/** Bold jagged multi-segment bolt between two screen points: sharp kinks plus 2-4 jagged electric side-branches. */
function makeBolt(ax, ay, bx, by) {
  const len = Math.hypot(bx - ax, by - ay);
  const main = jagged(ax, ay, bx, by, Math.max(8, Math.round(len / 6)), 6 + 8 * hive.s);
  const branches = [];
  const nb = 2 + Math.floor(rand(0, 3));
  for (let k = 0; k < nb; k++) {
    const [px, py] = main[1 + Math.floor(Math.random() * (main.length - 2))];
    const ang = Math.atan2(by - ay, bx - ax) + (Math.random() < 0.5 ? -1 : 1) * rand(0.5, 1.3);
    const bl = len * rand(0.08, 0.26);
    branches.push(jagged(px, py, px + Math.cos(ang) * bl, py + Math.sin(ang) * bl, 4, 2.5 + 3 * hive.s));
  }
  return { main, branches };
}
/** A thin bolt outside the hive: it runs from a to b through `via` in one bend, with small kinks and exact ends. */
function bowedBolt([ax, ay], [vx, vy], [bx, by], twigs = 0) {
  const cx = 2 * vx - (ax + bx) / 2, cy = 2 * vy - (ay + by) / 2; // the curve touches `via` half way
  const at = (t) => [(1 - t) ** 2 * ax + 2 * t * (1 - t) * cx + t * t * bx, (1 - t) ** 2 * ay + 2 * t * (1 - t) * cy + t * t * by];
  const len = Math.hypot(vx - ax, vy - ay) + Math.hypot(bx - vx, by - vy), n = Math.max(6, Math.round(len / 5)), amp = 1 + 4 * hive.s;
  const main = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, [x, y] = at(t), [x1, y1] = at(t + 0.01), l = Math.hypot(x1 - x, y1 - y) || 1;
    const o = rand(-amp, amp) * Math.min(1, 4 * t, 4 * (1 - t)); // calmer towards both ends
    main.push([x - ((y1 - y) / l) * o, y + ((x1 - x) / l) * o]);
  }
  const branches = [], out = Math.atan2(vy - (ay + by) / 2, vx - (ax + bx) / 2); // twigs leave on the outer side of the bend
  for (let k = 0; k < twigs; k++) {
    const [px, py] = main[Math.max(1, Math.floor(n * rand(0.2, 0.6)))], ang = out + rand(-0.6, 0.6), l = len * rand(0.12, 0.24);
    branches.push(jagged(px, py, px + Math.cos(ang) * l, py + Math.sin(ang) * l, 4, 1 + 1.5 * hive.s));
  }
  return { main, branches };
}
/** A bolt in front of the slabs from the rim of hole p to the rim of hole q, bent away from the middle of the hive. */
function frontBolt(p, q, bow) {
  const [ax, ay] = toScreen(HOLES[p][0], HOLES[p][1]), [bx, by] = toScreen(HOLES[q][0], HOLES[q][1]);
  const len = Math.hypot(bx - ax, by - ay) || 1, ux = (bx - ax) / len, uy = (by - ay) / len, rim = HOLE_RIM * hive.s;
  const [mid] = toScreen(0.5, 0), mx = (ax + bx) / 2, my = (ay + by) / 2;
  let nx = -uy, ny = ux;
  if (Math.abs(nx) < 0.25 ? ny < 0 : nx * (mx - mid) < 0) { nx = -nx; ny = -ny; } // a flat one sags
  return bowedBolt([ax + ux * rim, ay + uy * rim], [mx + nx * bow * len, my + ny * bow * len], [bx - ux * rim, by - uy * rim], 1);
}
/** A hop between two tips of the crown, in an arc through the air above both. */
function tipHop(p, q) {
  const [ax, ay] = toScreen(...CROWN_TIPS[p]), [bx, by] = toScreen(...CROWN_TIPS[q]);
  return bowedBolt([ax, ay], [(ax + bx) / 2, Math.min(ay, by) - 13 * hive.s], [bx, by]);
}
/** Everything a burst sends outside right now. The first stroke hits the outer tip, a restrike hops on, a 3rd snap jumps to and fro. */
function outerBolts(b) {
  b.outer = [];
  b.tips = [];
  for (const { from, to, bow } of b.front) if (b.t >= b.at[to]) b.outer.push(frontBolt(b.holes[from], b.holes[to], bow));
  if (!b.crown || b.t < b.at[b.crown.j]) return;
  const { j, via, tips } = b.crown, [hx, hy] = toScreen(HOLES[b.holes[j]][0], HOLES[b.holes[j]][1]), [vx, vy] = toScreen(...via);
  const l = Math.hypot(vx - hx, vy - hy) || 1, rim = HOLE_RIM * hive.s;
  b.outer.push(bowedBolt([hx + ((vx - hx) / l) * rim, hy + ((vy - hy) / l) * rim], [vx, vy], toScreen(...CROWN_TIPS[tips[0]]), 1));
  b.flips++;
  const hops = b.t < b.wave[1].end ? 0 : b.t < b.wave[2].end ? 1 : 1 + (b.flips % 2);
  for (let k = 0; k < hops; k++) b.outer.push(tipHop(tips[k], tips[k + 1]));
  b.tips = tips.slice(0, hops + 1);
}
function updateBursts(dt) {
  nextBurst -= dt;
  if (nextBurst <= 0) {
    if (bursts.length < MAX_LIVE_BURSTS) fireBurst();
    if (REDUCED) nextBurst = rand(1.6, 3.2);
    else {
      // rapid-fire flurries: 2-3 snappy strikes in ~0.3-0.7 s, then a brief honey-gold breath, never a metronome
      if (flurryLeft <= 0) flurryLeft = 1 + Math.floor(rand(1, 3)); // 1-2 more strikes after this one
      flurryLeft--;
      const last = bursts[bursts.length - 1];
      nextBurst = flurryLeft > 0 ? rand(...FLURRY_GAP) : (last ? last.life - last.t : 0) + rand(...BREATH);
    }
  }
  flashLevel = 0;
  for (let i = bursts.length - 1; i >= 0; i--) {
    const b = bursts[i];
    b.t += dt;
    if (b.t >= b.life) {
      bursts.splice(i, 1);
      continue;
    }
    b.level = strikeLevel(b.wave, b.t) * (REDUCED ? REDUCED_PEAK : 1); // hard strobe steps, no smoothing: instant snap-on, dips and restrikes
    flashLevel = Math.max(flashLevel, b.level);
    // per-hole ignition (leader hops): a hole snaps on (no ramp) the instant the arc reaches it
    let reached = 0;
    b.holes.forEach((h, j) => {
      const on = b.t - b.at[j];
      b.lit[j] = on < 0 ? 0 : b.level;
      if (on >= 0) reached++;
      if (on >= 0 && !b.sparked[j]) {
        b.sparked[j] = true;
        sparkHole(h);
      }
    });
    // re-jitter the live arcs every 16-22 ms (1-2 frames), and instantly whenever a new hop lands
    b.arcT -= dt;
    if (b.arcT <= 0 || reached !== b.reached) {
      b.arcT = rand(...REJITTER);
      b.reached = reached;
      b.arcs = [];
      for (const [from, to] of b.links) {
        if (b.t < b.at[to]) continue; // this hop has not fired yet
        const [ax, ay] = toScreen(HOLES[b.holes[from]][0], HOLES[b.holes[from]][1]);
        const [bx, by] = toScreen(HOLES[b.holes[to]][0], HOLES[b.holes[to]][1]);
        b.arcs.push(makeBolt(ax, ay, bx, by));
      }
      outerBolts(b);
      // cable-snap arc: once the lower-tier hole is lit, out from under the hive and down onto the braided cable bundle
      b.snap = null;
      if (b.cable && b.t >= b.at[b.cable.j]) {
        const [ax, ay] = toScreen(clamp(HOLES[b.holes[b.cable.j]][0], ...SNAP_FROM), SNAP_TOP);
        const [bx, by] = toScreen(b.cable.x, b.cable.y);
        b.snap = makeBolt(ax, ay, bx, by);
      }
    }
  }
}
// v1.2.18 full-core seam surge: a lit hole drives ALL 9 seams. The seam directly above and directly below it (n = 0)
// surge at 100 %, and the energy cascades through every other seam of the tower by how many seams lie between
// (SEAM_CASCADE[n]: 80 % -> 40 %). The whole inner hive flashes blue, brightest beside the sparking holes.
// Returns one { e, x } per seam: e = energy (0 when idle, so the seams stay honey-gold), x = normalized x of the
// strongest hole. The live crackle flicker is added at draw time.
const SEAM_CASCADE = [1, 0.8, 0.68, 0.58, 0.5, 0.44, 0.4];
// ==== Drawing the electricity — seams, pockets, bolts and the flood of light ====
function seamFlashes(list) {
  const out = SEAMS.map(() => ({ e: 0, x: 0.5 }));
  for (const b of list) {
    b.holes.forEach((h, j) => {
      const L = b.lit[j];
      if (!(L > 0.02)) return;
      const [hx, hy] = HOLES[h];
      const below = SEAMS.findIndex(([, sy]) => sy > hy); // first seam under the hole (the hole sits between below-1 and below)
      SEAMS.forEach(([, sy], k) => {
        const n = sy > hy ? k - below : below - 1 - k; // seams strictly between the hole and seam k
        const e = L * SEAM_CASCADE[Math.min(n, SEAM_CASCADE.length - 1)];
        if (e > out[k].e) out[k] = { e, x: hx };
      });
    });
  }
  return out;
}
// v1.2.18 Tesla seam crackle: an energized seam is NEVER one smooth uniform glowing bar (no RGB LED-strip look). Every
// frame it breaks into 2-7 jagged, uneven plasma pockets at random spots along its \___/ groove, each 4-16 % of the
// contour long, clustered and brightest right beside the sparking hole (t), with a hard random flicker per pocket.
// Returns [{ s0, s1, k }]: arc-length range 0..1 along the contour and the pocket's energy k (<= e).
const POCKET_LEN = [0.04, 0.16];
function crackPockets(e, t) {
  const out = [];
  const n = 2 + Math.floor(rand(0, 3 + 3 * e));
  for (let p = 0; p < n; p++) {
    const c = Math.random() < 0.6 ? clamp(t + rand(-0.2, 0.2), 0, 1) : Math.random();
    const half = rand(...POCKET_LEN) / 2;
    const near = 1 - Math.min(1, Math.abs(c - t) / 0.5);
    const k = e * (0.45 + 0.55 * near) * (Math.random() < 0.85 ? rand(0.75, 1) : rand(0.3, 0.6));
    out.push({ s0: clamp(c - half, 0, 1), s1: clamp(c + half, 0, 1), k });
  }
  return out;
}
function strokePts(g, pts) {
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.stroke();
}
const edgeClampPt = ([x, y], m) => [clamp(x, EDGE_PAD + m, Math.max(EDGE_PAD + m, W - EDGE_PAD - m)), clamp(y, EDGE_PAD + m, Math.max(EDGE_PAD + m, H - EDGE_PAD - m))];
/** Polyline piece of pts between arc-length fractions s0..s1 (cum = cumulative lengths, cum.at(-1) = total). */
function subPath(pts, cum, s0, s1) {
  const L = cum[cum.length - 1] || 1, a = s0 * L, b = s1 * L;
  const lerpAt = (d) => {
    let k = 1;
    while (k < cum.length - 1 && cum[k] < d) k++;
    const f = (d - cum[k - 1]) / (cum[k] - cum[k - 1] || 1);
    return [pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * f, pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * f];
  };
  const out = [lerpAt(a)];
  for (let k = 1; k < pts.length - 1; k++) if (cum[k] > a && cum[k] < b) out.push(pts[k]);
  out.push(lerpAt(b));
  return out;
}
/** Re-kink a polyline into a jagged crackle (every ~6 px, +-amp px). */
function crackle(pts, amp) {
  const out = [];
  for (let k = 0; k < pts.length - 1; k++) {
    const len = Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]);
    const seg = jagged(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], Math.max(2, Math.round(len / 6)), amp);
    out.push(...(k ? seg.slice(1) : seg));
  }
  return out;
}
function drawSeamFlashes(flashes) {
  ink.lineJoin = "round";
  ink.lineCap = "round";
  flashes.forEach((f, i) => {
    if (!i || f.e < 0.02) return; // row 0 is the front edge of the lid, not an opening
    const [xL, , , , , xR] = SEAM_HEX[i];
    const t = clamp((f.x - xL) / (xR - xL), 0.05, 0.95);
    const halo = 10 * hive.s + 4;
    const at = (m) => seamContour(i).map(([x, y]) => edgeClampPt(toScreen(x, y), m));
    const pts = at(halo / 2); // widest corona clamped by half its width inside the canvas
    const cum = [0];
    for (let k = 1; k < pts.length; k++)
      cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
    // broken, uneven plasma pockets re-rolled every frame: they jump, stutter and flash white inside royal-blue halos
    for (const { s0, s1, k } of crackPockets(f.e, t)) {
      if (k < 0.02 || s1 - s0 < 0.005) continue;
      const seg = crackle(subPath(pts, cum, s0, s1), 0.9 + 1.2 * hive.s);
      ink.strokeStyle = eRgba("blue", 0.4 * k); ink.lineWidth = halo; strokePts(ink, seg);              // no dark corona: it would only darken the gap
      ink.strokeStyle = eRgba("light", 0.7 * k);
      ink.lineWidth = halo * 0.55;
      strokePts(ink, seg);       // bright electric-blue body (#60a5fa)
      ink.strokeStyle = eRgba("ice", 0.75 * k); ink.lineWidth = 2.6; strokePts(ink, seg); // white-hot rim (#f4f9ff)
      ink.strokeStyle = eRgba("core", 0.98 * k); ink.lineWidth = 1.6; strokePts(ink, seg);              // blinding white-hot core (#ffffff)
      // crackling micro-arcs leaping out of the crack
      if (Math.random() < 0.6) {
        const [px, py] = seg[Math.floor(Math.random() * seg.length)];
        const arc = jagged(px, py, px + rand(-14, 14) * hive.s, py + rand(-10, 10) * hive.s, 3, 2 * hive.s + 0.6);
        ink.strokeStyle = eRgba("light", 0.85 * k);
        ink.lineWidth = 2.4;
        strokePts(ink, arc);
        ink.strokeStyle = eRgba("core", 0.95 * k); ink.lineWidth = 1.2; strokePts(ink, arc);
      }
    }
  });
  ink.lineCap = "butt";
}
/**
 * Bold Tesla bolt: wide indigo-violet corona -> royal-blue -> crisp vivid electric blue -> a fat blinding white-hot
 * plasma core (2.4 px main, 1.4 px branches) so it reads as white-hot electricity with an electric-blue corona.
 * Without `corona` the two wide dark rings are left out: over honey they look like dirt, there the soft glow of the
 * added light takes their place.
 */
function drawBolt(g, arc, AL, corona = true) {
  if (corona) {
    g.strokeStyle = eRgba("halo", 0.24 * AL); g.lineWidth = 12; strokePts(g, arc.main);
    g.strokeStyle = eRgba("royal", 0.55 * AL); g.lineWidth = 7; strokePts(g, arc.main);
  }
  g.strokeStyle = eRgba("blue", 0.95 * AL); g.lineWidth = 4.6; strokePts(g, arc.main);
  g.strokeStyle = eRgba("core", AL); g.lineWidth = 2.4; strokePts(g, arc.main);
  for (const br of arc.branches) {
    if (corona) { g.strokeStyle = eRgba("royal", 0.6 * AL); g.lineWidth = 3.6; strokePts(g, br); }
    g.strokeStyle = eRgba("blue", 0.9 * AL); g.lineWidth = 2.6; strokePts(g, br);
    g.strokeStyle = eRgba("core", 0.97 * AL); g.lineWidth = 1.4; strokePts(g, br);
  }
}
// The inside of the hive is lit for the split second of every strike: royal blue, and bright blue around the bolt. Painted
// everywhere, because `ink` is cut to the burning zone (keepLit) and to the openings afterwards. Each gap gets the energy
// of its seam, re-jittered every frame, so it stays live plasma and never a flat neon strip.
const FLOOD_ALPHA = [0.78, 0.98];
function drawHiveFlood(flashes, flash) {
  if (flash < 0.02) return;
  const top = Math.max(1e-6, ...flashes.map((f) => f.e));
  ink.fillStyle = eRgba("royal", flash * FLOOD_ALPHA[1]);
  ink.fillRect(box.x, box.y, box.w, box.h);
  ink.lineJoin = "round";
  ink.lineCap = "round";
  flashes.forEach((f, i) => {
    if (!i) return; // the front edge of the lid
    const near = clamp(f.e / top, 0, 1), a = flash * (FLOOD_ALPHA[0] + (FLOOD_ALPHA[1] - FLOOD_ALPHA[0]) * near);
    const groove = crackle(seamContour(i).map(([x, y]) => edgeClampPt(toScreen(x, y), 5)), 0.5 + 0.6 * hive.s);
    ink.strokeStyle = eRgba("blue", a * near); ink.lineWidth = 10 * hive.s + 4; strokePts(ink, groove);
    ink.strokeStyle = eRgba("light", a * near * near); ink.lineWidth = 2.4 * hive.s + 0.8; strokePts(ink, groove);
  });
  ink.lineCap = "butt";
}
/** A burning hole looks into a lit room: the light lies deep inside, off-centre and white-hot. All others keep their ember. */
function drawHoleLamps(lx, ly, flash) {
  HOLES.forEach(([x, y, face], i) => {
    const [hx, hy] = toScreen(x, y);
    const own = Math.max(0, ...bursts.map((b) => b.lit[b.holes.indexOf(i)] ?? 0)); // a hole the bolt runs through
    if (own < 0.02) return;
    const heat = flash * Math.max(0.9 * own, Math.exp(-Math.hypot(lx - hx, ly - hy) / (0.1 * hive.w))) * rand(0.86, 1);
    const far = Math.hypot(lx - hx, ly - hy) || 1, [, dx, dy] = BORE_SHIFT[face + 1];
    const cx = hx + (dx + (1.6 * (lx - hx)) / far) * hive.s, cy = hy + (dy + (1.6 * (ly - hy)) / far) * hive.s;
    const r = (face === 0 ? 11 : 9.5) * hive.s;
    const g = ink.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, eRgba(heat > 0.3 ? "core" : "light", 0.9 * heat));
    g.addColorStop(heat > 0.45 ? 0.34 : 0.2, eRgba(heat > 0.45 ? "core" : "blue", 0.8 * heat));
    g.addColorStop(0.62, eRgba(heat > 0.45 ? "light" : "royal", 0.8 * heat));
    g.addColorStop(1, eRgba("royal", 0));
    ink.fillStyle = g;
    ink.beginPath();
    ink.arc(cx, cy, r, 0, Math.PI * 2);
    ink.fill();
  });
}
const leadBurst = () => bursts.reduce((a, b) => (b.level > a.level ? b : a)); // the brightest one
/** Where the light of a burst is right now: it runs along the holes it has reached, back and forth, fast. */
const CORE_HOP = 0.045; // s from one hole to the next
function lightAt(b) {
  const way = b.holes.filter((_, j) => b.t >= b.at[j]).map((h) => HOLES[h]);
  const last = way.length - 1;
  if (last < 1) return toScreen(way[0]?.[0] ?? TOWER_CENTER[0], way[0]?.[1] ?? TOWER_CENTER[1]);
  const u = (b.t / CORE_HOP) % (2 * last), p = u > last ? 2 * last - u : u, i = Math.min(last - 1, Math.floor(p)), k = p - i;
  return toScreen(way[i][0] + (way[i + 1][0] - way[i][0]) * k, way[i][1] + (way[i + 1][1] - way[i][1]) * k);
}
function cutCrownFrom(g) {
  g.globalCompositeOperation = "destination-out";
  g.drawImage(crownCut.canvas, box.x, box.y, box.w, box.h);
}
function drawLight(sec, pulse, dt) {
  fx.globalCompositeOperation = "lighter";
  // hive core glow (screen-blended over the tower by the #fx-canvas)
  const [cx, cy] = toScreen(TOWER_CENTER[0], TOWER_CENTER[1]);
  const cr = edgeSafe(cx, cy, 0.34 * hive.w);
  const core = fx.createRadialGradient(cx, cy, 0, cx, cy, cr);
  // ART-02: the gold light is as strong during a strike as before it
  const ca = 0.1 + 0.12 * pulse;
  core.addColorStop(0, `rgba(255,224,102,${ca.toFixed(3)})`); core.addColorStop(0.5, `rgba(255,168,34,${(ca * 0.55).toFixed(3)})`); core.addColorStop(1, "rgba(255,115,0,0)");
  fx.fillStyle = core;
  fx.beginPath();
  fx.arc(cx, cy, cr, 0, Math.PI * 2);
  fx.fill();
  // seam bloom
  const sa = 0.1 + 0.16 * pulse;
  for (const [x, y] of SEAMS) {
    const [sx, sy] = toScreen(x, y);
    fx.save();
    fx.translate(sx, sy);
    fx.scale(1, 0.12);
    const g = fx.createRadialGradient(0, 0, 0, 0, 0, 0.14 * hive.w);
    g.addColorStop(0, `rgba(255,236,160,${sa.toFixed(3)})`); g.addColorStop(1, "rgba(255,168,34,0)");
    fx.fillStyle = g;
    fx.beginPath();
    fx.arc(0, 0, 0.14 * hive.w, 0, Math.PI * 2);
    fx.fill();
    fx.restore();
  }
  // steady ember glow in every hole
  for (const [x, y, face] of HOLES) {
    const [hx, hy] = toScreen(x, y);
    const r = edgeSafe(hx, hy, (face === 0 ? 16 : 11) * hive.s);
    const g = fx.createRadialGradient(hx, hy, 0, hx, hy, r);
    g.addColorStop(0, `rgba(255,224,102,${(0.16 + 0.14 * pulse).toFixed(3)})`); g.addColorStop(1, "rgba(255,168,34,0)");
    fx.fillStyle = g;
    fx.beginPath();
    fx.arc(hx, hy, r, 0, Math.PI * 2);
    fx.fill();
  }
  fx.globalCompositeOperation = "source-over";
  drawElectric(dt);
  addSpill(fx);
  // gold or white, this light comes from inside the hive: it never lies on the crown (the crown glint is drawn after this)
  if (lightReady) cutCrownFrom(fx);
  fx.globalCompositeOperation = "source-over";
  stage.style.setProperty("--flash", (lightReady ? flashLevel : 0).toFixed(3));
  stage.style.setProperty("--pulse", pulse.toFixed(3));
}
// The three masks. They are asked for down here, because sizeLight() needs the tables above as soon as one has arrived.
const masks = ["openings", "crown", "edges"].map((name) => {
  const img = new Image();
  img.onload = () => sizeLight();
  img.src = `assets/splash_hive_${name}.png`;
  return img;
});
// The electric layer: normal source-over alpha on #elec-canvas, so the blue stays blue. The one drawImage() at the end is
// the only thing that ever reaches that canvas (ART-01).
function drawElectric(dt) {
  el.globalCompositeOperation = "source-over";
  moveSparks(dt);
  if (!lightReady || (flashLevel < 0.02 && !sparks.length)) return;
  wipe(out);
  if (flashLevel >= 0.02) {
    const [lx, ly] = lightAt(leadBurst());
    wipe(ink);
    drawInside(lx, ly);
    cutTo(ink, openCut); // the slabs are solid
    spillLight(lx, ly);
    lay(out, ink);
    drawCableSnaps();
    drawFront();
  }
  drawSparks();
  cutAway(out, crownCut); // the crown stands in front of everything electric
  if (flashLevel >= 0.02) { mirrorInCrown(); drawTipFlares(); }
  el.drawImage(out.canvas, box.x, box.y, box.w, box.h);
}
/** Everything that burns inside the hive, painted into `ink` before the openings cut it. */
function drawInside(lx, ly) {
  const flashes = seamFlashes(bursts);
  drawHiveFlood(flashes, flashLevel);
  // the travelling hot core: the openings it passes turn white-hot, one after the other
  glow(ink, lx, ly, 0.15 * hive.w, [[0, "ice", 0.9 * flashLevel], [0.25, "light", 0.8 * flashLevel], [0.6, "blue", 0.5 * flashLevel], [1, "blue", 0]]);
  // electric-blue light around every hole the bolt runs through
  for (const b of bursts) {
    b.holes.forEach((i, j) => {
      const L = b.lit[j];
      if (L >= 0.02) glow(ink, ...toScreen(HOLES[i][0], HOLES[i][1]), (58 + 30 * L) * hive.s, [[0, "light", 0.75 * L], [0.4, "blue", 0.5 * L], [1, "blue", 0]]);
    });
  }
  drawSeamFlashes(flashes);
  for (const b of bursts) {
    if (b.level < 0.02) continue;
    ink.lineJoin = "round";
    ink.lineCap = "round";
    const AL = b.level;
    for (const arc of b.arcs) drawBolt(ink, arc, AL);
  }
  drawHoleLamps(lx, ly, flashLevel);
  for (const b of bursts) {
    b.holes.forEach((i, j) => {
      const L = b.lit[j];
      if (L < 0.02) return;
      // a white-hot filament that licks out from deep inside the hole
      const [, dx, dy] = BORE_SHIFT[HOLES[i][2] + 1], [hx, hy] = toScreen(HOLES[i][0] + dx / IMG_W, HOLES[i][1] + dy / IMG_H);
      const cr2 = 9 * hive.s, a0 = rand(0, Math.PI * 2);
      ink.strokeStyle = eRgba("core", 0.8 * L); ink.lineWidth = 1.2;
      strokePts(ink, jagged(hx, hy, hx + Math.cos(a0) * cr2, hy + Math.sin(a0) * cr2, 3, 1));
    });
  }
  ink.lineCap = "butt";
  keepLit(ink);
  drawWalls(lx, ly, flashLevel);
}
/** The cable-snap arcs: they come out from under the hive, behind its slabs and honey, and strike the cables. */
function drawCableSnaps() {
  for (const b of bursts) {
    if (!b.snap || b.level < 0.02) continue;
    const SL = b.lit[b.cable.j];
    out.save();
    out.clip(underHive);
    out.lineJoin = "round";
    out.lineCap = "round";
    const [sx, sy] = b.snap.main[0];
    glow(out, sx, sy, 34 * hive.s + 6, [[0, "light", 0.75 * SL], [0.4, "royal", 0.4 * SL], [1, "halo", 0]]); // light under the lowest slab
    drawBolt(out, b.snap, SL);
    const [cx, cy] = b.snap.main[b.snap.main.length - 1];
    glow(out, cx, cy, 22 * hive.s + 6, [[0, "core", 0.95 * SL], [0.15, "light", 0.8 * SL], [0.45, "royal", 0.35 * SL], [1, "halo", 0]]); // impact flash
    out.restore();
  }
}
/**
 * The bolts outside the hive, of the strongest burst only. They are painted before the crown is cut out, so they pass behind
 * it, and the clip keeps them off its band, where the crown mask lets a little light through.
 */
function drawFront() {
  const lead = leadBurst();
  out.save();
  out.clip(frontAir, "evenodd");
  out.lineJoin = "round";
  out.lineCap = "round";
  for (const arc of lead.outer) drawBolt(out, arc, lead.level, false);
  out.restore();
}
/** Where a bolt lands on a tip of the crown, the tip glows. The only thing besides the shine that may lie on the crown. */
function drawTipFlares() {
  const lead = leadBurst();
  for (const i of lead.tips) {
    const [x, y] = toScreen(...CROWN_TIPS[i]);
    const c = out.createRadialGradient(x, y, 0, x, y, TIP_GLOW * hive.s);
    c.addColorStop(0, eRgba("core", lead.level)); c.addColorStop(0.35, eRgba("light", 0.7 * lead.level)); c.addColorStop(1, eRgba("blue", 0));
    out.fillStyle = c;
    out.fill(tipDiscs[i]);
  }
}
function glow(g, x, y, r, stops) {
  const safe = edgeSafe(x, y, r);
  const c = g.createRadialGradient(x, y, 0, x, y, safe);
  for (const [at, color, a] of stops) c.addColorStop(at, eRgba(color, a));
  g.fillStyle = c;
  g.beginPath();
  g.arc(x, y, safe, 0, Math.PI * 2);
  g.fill();
}
/** A gentle blue shine on the inner back wall of the crown, from the light below it; never on its front or its rubies. */
function mirrorInCrown() {
  const [, top] = toScreen(0, 52 / IMG_H), [, low] = toScreen(0, 110 / IMG_H);
  const shine = out.createLinearGradient(0, low, 0, top);
  shine.addColorStop(0, eRgba("blue", 0.62 * flashLevel));
  shine.addColorStop(0.45, eRgba("royal", 0.3 * flashLevel));
  shine.addColorStop(1, eRgba("royal", 0));
  out.fillStyle = shine;
  out.fill(crownWells);
}
function moveSparks(dt) {
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i];
    if (s.wait > 0) { // still inside the hive
      s.wait -= dt;
      continue;
    }
    s.life -= dt * s.decay;
    if (s.life <= 0) {
      sparks.splice(i, 1);
      continue;
    }
    s.vy += SPARK_GRAVITY * dt; s.vx *= 1 - 2.2 * dt; s.vy *= 1 - 1.2 * dt;
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    s.run += Math.hypot(s.vx, s.vy) * dt;
  }
}
/** Embers: slivers of light that run out to nothing at both ends, white when they leave the opening, blue as they cool. */
function drawSparks() {
  out.save();
  out.clip(frontAir, "evenodd"); // never a streak across the band of the crown
  for (const s of sparks) {
    const v = Math.hypot(s.vx, s.vy);
    if (s.wait > 0 || s.run < 1 || v < 1) continue;
    const back = Math.min(s.trail * (0.35 + 0.65 * s.life), s.run / v); // the tail never reaches back behind the opening
    const past = (t) => [s.x - s.vx * t, s.y - s.vy * t + 0.5 * SPARK_GRAVITY * t * t];
    const [tx, ty] = past(back), [mx, my] = past(back * 0.3), nx = -s.vy / v, ny = s.vx / v;
    const a = s.glow * Math.min(1, 1.8 * s.life), hot = s.life > 0.5 ? "core" : s.life > 0.25 ? "ice" : "light", cool = s.life > 0.6 ? "ice" : s.life > 0.3 ? "light" : "blue";
    for (const [wide, k] of [[3, 0.34], [1, 1]]) { // a breath of glow, then the ember itself
      const w = s.size * wide * (0.5 + 0.5 * s.life);
      const g = out.createLinearGradient(s.x, s.y, tx, ty);
      g.addColorStop(0, eRgba(k < 1 ? "blue" : hot, a * k)); g.addColorStop(0.4, eRgba(cool, 0.7 * a * k)); g.addColorStop(1, eRgba("royal", 0));
      out.fillStyle = g;
      out.beginPath();
      out.moveTo(s.x, s.y); out.lineTo(mx + nx * w, my + ny * w); out.lineTo(tx, ty); out.lineTo(mx - nx * w, my - ny * w);
      out.closePath();
      out.fill();
    }
  }
  out.restore();
}

// ---------------------------------------------------------------- animated dripping honey
// Drops form, stretch, fall and ripple. Keep the line above as it is: a test uses it as a landmark.
const HONEY_G = 520; // image px / s^2 (viscous honey sliding down its strand)
const ripples = [];
const splashes = [];
function makeDrip(def) {
  return { def, phase: "wait", t: 0, wait: rand(0, 0.9), form: rand(0.9, 1.9), rMax: rand(9, 12.5), y: 0, v: 0, thread: 1 };
}
const drips = SPOUTS.map(makeDrip);
function drawDrop(x, y, r, stretch, alpha) {
  if (r < 0.4) return;
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.moveTo(x, y - r - stretch);
  ctx.bezierCurveTo(x + r * 0.3, y - r - stretch * 0.5, x + r, y - r * 0.7, x + r, y);
  ctx.arc(x, y, r, 0, Math.PI, false);
  ctx.bezierCurveTo(x - r, y - r * 0.7, x - r * 0.3, y - r - stretch * 0.5, x, y - r - stretch);
  const g = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, 0, x, y, r * 1.25);
  g.addColorStop(0, "#ffe58a");
  g.addColorStop(0.45, "#f6a91f");
  g.addColorStop(0.85, "#b8620a");
  g.addColorStop(1, "rgba(140,70,5,.92)");
  ctx.fillStyle = g;
  ctx.fill();
  // specular white highlight + warm rim light
  ctx.fillStyle = "rgba(255,255,255,.92)";
  ctx.beginPath(); ctx.ellipse(x - r * 0.36, y - r * 0.32, Math.max(0.5, r * 0.3), Math.max(0.4, r * 0.2), -0.5, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = "rgba(255,236,170,.55)";
  ctx.lineWidth = Math.max(0.5, r * 0.16);
  ctx.beginPath();
  ctx.arc(x, y, r * 0.78, 0.15 * Math.PI, 0.6 * Math.PI);
  ctx.stroke();
  ctx.globalAlpha = 1;
}
function updateDrips(dt) {
  for (const d of drips) {
    const [x0, y0, x1, y1] = d.def;
    const total = (y1 - y0) * IMG_H; // fall distance in image px
    d.t += dt;
    if (d.phase === "wait") {
      if (d.t >= d.wait) {
        d.phase = "form";
        d.t = 0;
      }
      continue;
    }
    if (d.phase === "form") { if (d.t >= d.form) { d.phase = "fall"; d.t = 0; d.y = 0; d.v = 0; d.thread = 1; } continue; }
    if (d.phase === "fall") {
      d.v += HONEY_G * dt;
      d.y += d.v * dt;
      d.thread = Math.max(0, d.thread - dt * (d.y > total * 0.4 ? 5 : 0.6));
      if (d.y >= total) {
        const [, , , , px, py, pr] = d.def;
        ripples.push({ x: px, y: py, r: pr, t: 0 }, { x: px, y: py, r: pr, t: -0.2 });
        for (let k = 0; k < 3; k++) splashes.push({ x: x1, y: y1, vx: rand(-40, 40), vy: rand(-70, -30), life: 1 });
        d.phase = "wait";
        d.t = 0;
        d.wait = rand(0.1, 0.8);
        d.form = rand(0.9, 1.9);
      }
    }
  }
}
function drawHoney(sec, dt) {
  const s = hive.s;
  // glossy travelling glints along the honey strands
  for (let i = 0; i < STRANDS.length; i++) {
    const [x, y0, y1] = STRANDS[i];
    const period = 2.4 + i * 0.45;
    const ph = ((sec + i * 0.73) % period) / period;
    if (ph > 0.75) continue;
    const k = ph / 0.75;
    const [sx, sy] = toScreen(x, y0 + (y1 - y0) * k);
    const len = 12 * s + 4, a = Math.sin(k * Math.PI) * 0.6;
    const g = ctx.createLinearGradient(sx, sy - len, sx, sy + len);
    g.addColorStop(0, "rgba(255,240,200,0)");
    g.addColorStop(0.5, `rgba(255,248,222,${a.toFixed(3)})`);
    g.addColorStop(1, "rgba(255,240,200,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(sx, sy, 1.4, len, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  // gentle golden ripple rings on the floor pools
  for (let i = ripples.length - 1; i >= 0; i--) {
    const rp = ripples[i];
    rp.t += dt;
    if (rp.t > 1.1) {
      ripples.splice(i, 1);
      continue;
    }
    if (rp.t < 0) continue;
    const k = rp.t / 1.1, [px, py] = toScreen(rp.x, rp.y), rr = (0.25 + 1.15 * k) * rp.r * hive.w;
    ctx.strokeStyle = `rgba(255,226,140,${(0.7 * (1 - k)).toFixed(3)})`;
    ctx.lineWidth = 1.2 * (1 - k) + 0.4;
    ctx.beginPath(); ctx.ellipse(px, py, rr, rr * 0.36, 0, 0, Math.PI * 2); ctx.stroke();
  }
  for (let i = splashes.length - 1; i >= 0; i--) {
    const sp = splashes[i];
    sp.life -= dt * 2.6;
    if (sp.life <= 0) {
      splashes.splice(i, 1);
      continue;
    }
    sp.vy += 260 * dt;
    sp.x += (sp.vx * dt) / hive.w;
    sp.y += (sp.vy * dt) / hive.h;
    const [px, py] = toScreen(sp.x, sp.y);
    ctx.fillStyle = `rgba(255,196,70,${sp.life.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(px, py, 1.1, 0, Math.PI * 2);
    ctx.fill();
  }
  // forming / swelling / falling drops + their thin stretching golden strands
  for (const d of drips) {
    if (d.phase === "wait") continue;
    const [x0, y0, x1, y1] = d.def;
    const [sx, sy] = toScreen(x0, y0);
    const rMax = d.rMax * s;
    if (d.phase === "form") {
      const k = d.t / d.form, e = k * k * (3 - 2 * k);
      const r = rMax * (0.25 + 0.75 * e), stretch = rMax * 1.6 * e * e;
      drawDrop(sx, sy + r * 0.6 + stretch, r, stretch, 0.97);
      continue;
    }
    const total = (y1 - y0) * IMG_H, k = Math.min(1, d.y / total);
    const [dx, dy] = toScreen(x0 + (x1 - x0) * k, y0 + (d.y / IMG_H));
    const vel = clamp(d.v / 400, 0, 1);
    const r = rMax * (1 - 0.18 * vel), stretch = rMax * (0.9 + 1.6 * vel);
    if (d.thread > 0.02) {
      const g = ctx.createLinearGradient(sx, sy, dx, dy);
      g.addColorStop(0, `rgba(255,190,60,${(0.85 * d.thread).toFixed(3)})`);
      g.addColorStop(1, `rgba(235,150,30,${(0.6 * d.thread).toFixed(3)})`);
      ctx.strokeStyle = g;
      ctx.lineWidth = Math.max(0.5, rMax * 0.42 * d.thread);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo(sx + (dx - sx) * 0.6, sy + (dy - sy) * 0.5, dx, dy - r - stretch * 0.6);
      ctx.stroke();
    }
    drawDrop(dx, dy, r, stretch, 0.97);
  }
}

// ==== Bee sprites — two tiny pixel pictures per direction ====
// 11 x 7 px, facing right. k charcoal, y gold, h gold highlight, e eye, w wing, v wing edge.
const BEE_UP = [
  "....v..v...",
  "...wv.wv...",
  "...wwwww...",
  "..hhkhhkkk.",
  ".kyykyykkek",
  "..yykyykkk.",
  "...k...k...",
];
const BEE_DOWN = [
  "...........",
  "...........",
  "..vwwwwv...",
  "..hwwwwkkk.",
  ".kyykyykkek",
  "..yykyykkk.",
  "...k...k...",
];
const PAL = { k: "#2b2017", y: "#f2b33d", h: "#ffd877", e: "#fff6dc", w: "rgba(255,255,255,0.55)", v: "rgba(255,255,255,0.85)" };
function makeSprite(rows, flip) {
  const c = document.createElement("canvas");
  c.width = rows[0].length;
  c.height = rows.length;
  const g = c.getContext("2d");
  rows.forEach((row, y) => [...row].forEach((ch, x) => {
    if (!PAL[ch]) return;
    g.fillStyle = PAL[ch];
    g.fillRect(flip ? row.length - 1 - x : x, y, 1, 1);
  }));
  return c;
}
const SPRITES = { up: [makeSprite(BEE_UP, false), makeSprite(BEE_UP, true)], down: [makeSprite(BEE_DOWN, false), makeSprite(BEE_DOWN, true)] };

// ==== Bees in flight — window edge to hole and back, plus close camera flybys ====
const BEE_COUNT = 18;
// v1.2.17: the splash covers the whole monitor, so bees travel much farther on wide / ultrawide screens (2560 x 1440,
// 5120 x 1440). Their speed scales with the viewport diagonal (1.0 at the old 1240 x 860 window, capped at 3.2x) and
// every trip is clamped to a lively duration, so they never crawl across a huge screen.
const BASE_DIAG = Math.hypot(1240, 860);
const travelScale = () => clamp(Math.hypot(W, H) / BASE_DIAG, 1, 3.2);
const BEE_MIN_DUR = 0.9, BEE_MAX_DUR = 4.2, ZOOM_MAX_DUR = 2.6;

function edgePoint() {
  const side = pick(["left", "right", "top", "bottom"]);
  const m = 24;
  if (side === "left") return [-m, rand(H * 0.05, H * 0.95)];
  if (side === "right") return [W + m, rand(H * 0.05, H * 0.95)];
  if (side === "top") return [rand(W * 0.05, W * 0.95), -m];
  return [rand(W * 0.05, W * 0.95), H + m];
}
function bezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

class Bee {
  constructor(i) {
    this.trail = [];
    this.flap = rand(0, 1);
    this.flapHz = rand(20, 28);
    this.wobble = rand(0, Math.PI * 2);
    this.state = "wait";
    this.timer = rand(0, 2.4) + i * 0.06; // staggered start: never a synchronized march
    this.pos = [-100, -100];
    this.alpha = 0;
    this.scale = 1;
    this.face = 0;
    this.z = 400;
  }
  plan(inbound) {
    const hole = pick(HOLES);
    const [hx, hy] = toScreen(hole[0], hole[1]);
    // approach / leave the hole from outside the tower face it sits on
    const out = hole[2] === 0
      ? [rand(-0.5, 0.5), rand(0.35, 1)]
      : [hole[2] * rand(0.7, 1), rand(-0.6, 0.6)];
    const n = Math.hypot(out[0], out[1]) || 1;
    const reach = rand(55, 140);
    const near = [hx + (out[0] / n) * reach, hy + (out[1] / n) * reach];
    const edge = edgePoint();
    const mid = [(edge[0] + near[0]) / 2 + rand(-160, 160), (edge[1] + near[1]) / 2 + rand(-120, 120)];
    this.path = inbound ? [edge, mid, near, [hx, hy]] : [[hx, hy], near, mid, edge];
    const len = Math.hypot(edge[0] - hx, edge[1] - hy) * 1.25;
    this.dur = clamp(len / (rand(180, 360) * travelScale()), BEE_MIN_DUR, BEE_MAX_DUR); // fast, varied speeds (px/s), scaled to the screen
    this.t = 0;
    this.inbound = inbound;
    this.depth = rand(0.85, 1.25);
  }
  update(dt) {
    if (this.state === "wait") {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.plan(true);
        this.state = "fly";
        this.trail = [];
      }
      return;
    }
    if (this.state === "inside") {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.plan(false);
        this.state = "fly";
        this.trail = [];
      }
      return;
    }
    this.t = Math.min(1, this.t + dt / this.dur);
    const e = this.t < 0.5 ? 2 * this.t * this.t : 1 - Math.pow(-2 * this.t + 2, 2) / 2; // ease in-out
    const p = bezier(...this.path, e);
    const prev = this.pos;
    this.wobble += dt * rand(6, 10);
    const amp = 2.4 * Math.sin(this.t * Math.PI);
    this.pos = [p[0] + Math.cos(this.wobble) * amp, p[1] + Math.sin(this.wobble * 1.3) * amp];
    const dx = this.pos[0] - prev[0];
    if (Math.abs(dx) > 0.05) this.face = dx < 0 ? 1 : 0;
    // closer to the hole = farther away / smaller, and the bee fades as it slips inside
    const atHole = this.inbound ? this.t : 1 - this.t;
    this.scale = this.depth * (1 - 0.3 * atHole * atHole);
    this.z = 160 + 520 * atHole; // virtual camera distance for the flyby audio
    this.alpha = atHole > 0.94 ? Math.max(0, (1 - atHole) / 0.06) : Math.min(1, (1 - atHole) * 8 + 0.4);
    this.trail.push([this.pos[0], this.pos[1]]);
    if (this.trail.length > 22) this.trail.shift();
    if (this.t >= 1) {
      if (this.inbound) {
        this.state = "inside";
        this.timer = rand(0.3, 1.8);
        this.alpha = 0;
      } else {
        this.state = "wait";
        this.timer = rand(0.1, 1.2);
      }
      this.trail = [];
    }
  }
}
// A bee darting right past the camera: big, very fast, nearly straight across the whole viewport.
class Zoomer {
  constructor() {
    this.state = "wait";
    this.timer = rand(0.8, 2.2);
    this.trail = [];
    this.flap = 0;
    this.flapHz = 30;
    this.depth = 2;
    this.alpha = 0;
    this.pos = [-100, -100];
    this.face = 0;
    this.scale = 2;
    this.z = 600;
  }
  update(dt) {
    if (this.state === "wait") {
      this.timer -= dt;
      if (this.timer > 0) return;
      const ltr = Math.random() < 0.5, y0 = rand(H * 0.1, H * 0.9), y1 = rand(H * 0.1, H * 0.9);
      const a = [ltr ? -40 : W + 40, y0], b = [ltr ? W + 40 : -40, y1];
      this.path = [a, [W * (ltr ? 0.35 : 0.65), rand(0, H)], [W * (ltr ? 0.65 : 0.35), rand(0, H)], b];
      this.dur = Math.min(ZOOM_MAX_DUR, (W + 80) / (rand(520, 780) * travelScale())); this.t = 0; this.state = "fly"; this.trail = [];
      this.scale = Math.random() < 0.5 ? 3 : 2;
      this.face = ltr ? 0 : 1;
      this.zMin = rand(40, 90);
    }
    this.t = Math.min(1, this.t + dt / this.dur);
    this.pos = bezier(...this.path, this.t);
    this.alpha = Math.min(1, Math.sin(this.t * Math.PI) * 3);
    this.z = this.zMin + 900 * Math.abs(this.t - 0.5); // closest approach at mid-flight
    this.trail.push([this.pos[0], this.pos[1]]);
    if (this.trail.length > 14) this.trail.shift();
    if (this.t >= 1) {
      this.state = "wait";
      this.timer = REDUCED ? 1e9 : rand(2.6, 6.2);
      this.trail = [];
    }
  }
}
const bees = Array.from({ length: BEE_COUNT }, (_, i) => new Bee(i));
const zoomers = [new Zoomer()];

// faint golden dust motes shed by the trails
const motes = [];

function drawTrail(b) {
  const tr = b.trail;
  if (tr.length < 3) return;
  // keep only the last ~35-60 px of path
  let len = 0;
  let start = tr.length - 1;
  const maxLen = 38 + 20 * b.depth;
  for (let i = tr.length - 1; i > 0; i--) {
    len += Math.hypot(tr[i][0] - tr[i - 1][0], tr[i][1] - tr[i - 1][1]);
    start = i - 1;
    if (len > maxLen) break;
  }
  const n = tr.length - 1 - start;
  for (let i = start + 1; i < tr.length; i++) {
    const k = (i - start) / n; // 0 tail -> 1 head
    ctx.strokeStyle = `rgba(255, 206, 112, ${(0.28 * k * k * b.alpha).toFixed(3)})`;
    ctx.lineWidth = 0.35 + 1.05 * k;
    ctx.beginPath();
    ctx.moveTo(tr[i - 1][0], tr[i - 1][1]);
    ctx.lineTo(tr[i][0], tr[i][1]);
    ctx.stroke();
  }
  if (Math.random() < 0.05 && b.alpha > 0.5) {
    const p = tr[Math.max(0, start)];
    motes.push({ x: p[0], y: p[1], vx: rand(-6, 6), vy: rand(2, 10), life: 1 });
  }
}
function drawMotes(dt) {
  for (let i = motes.length - 1; i >= 0; i--) {
    const m = motes[i];
    m.life -= dt * 1.4;
    m.x += m.vx * dt;
    m.y += m.vy * dt;
    if (m.life <= 0) {
      motes.splice(i, 1);
      continue;
    }
    ctx.fillStyle = `rgba(255, 220, 140, ${(0.45 * m.life).toFixed(3)})`;
    ctx.fillRect(Math.round(m.x), Math.round(m.y), 1, 1);
  }
}
function drawBee(b) {
  if (b.state !== "fly" || b.alpha <= 0.01) return;
  const frame = (b.flap % 1) < 0.5 ? "up" : "down";
  const spr = SPRITES[frame][b.face];
  const s = Math.max(1, Math.round(b.scale)); // integer pixel scale keeps the sprite crisp
  const w = spr.width * s, h = spr.height * s;
  ctx.globalAlpha = b.alpha;
  ctx.drawImage(spr, Math.round(b.pos[0] - w / 2), Math.round(b.pos[1] - h / 2), w, h);
  ctx.globalAlpha = 1;
}

// ==== Crown glint — studio light passing over the forged gold and the rubies ====
// v1.0.0: one soft light wanders over the crown on the upper-right rim, then rests. Every tip and ruby it passes answers
// with a short 4-point star, and the bottom rim carries a warm highlight along with it. Drawn on #fx-canvas only (the
// screen-blended warm light layer), so there is no extra canvas or element. Measured on the plate like everything above.
const CROWN_BOX = [0.5030, 0.0060, 0.7140, 0.1760]; // [left, top, right, bottom]: no glint ever reaches outside it
// [x, y, size, tint]: the fleur-de-lis tips and the six rubies on the front, left -> right
const CROWN_SPOTS = [
  [0.5290, 0.0225, 0.80, "gold"], [0.5376, 0.1178, 0.55, "ruby"], [0.5436, 0.0901, 0.70, "ruby"], [0.5608, 0.0215, 1.00, "gold"],
  [0.5868, 0.1384, 0.60, "ruby"], [0.5957, 0.1110, 0.85, "ruby"], [0.6204, 0.0330, 1.00, "gold"], [0.6401, 0.1542, 0.55, "ruby"],
  [0.6510, 0.1273, 0.75, "ruby"], [0.6764, 0.0600, 0.90, "gold"], [0.6960, 0.0800, 0.70, "gold"],
];
const CROWN_RIM = [[0.5127, 0.1143], [0.5411, 0.1306], [0.5745, 0.1469], [0.6112, 0.1589], [0.6480, 0.1650], [0.6647, 0.1651]]; // bottom rim, left -> right
const CROWN_TINT = { gold: "255,226,160", ruby: "255,176,150" }; // champagne gold; the rubies answer a touch warmer
const CROWN_REST = 0.9;   // s before the first pass (the hive fades in first)
const CROWN_PASS = 2.6;   // s one pass takes
const CROWN_PERIOD = 5.2; // s from one pass to the next
const CROWN_OUT = 0.3;    // s to ease away when the splash fades
const CROWN_REACH = 0.17; // how far around the light (share of the crown's width) a spot still answers
let crownT = 0, crownLevel = 1;
/** Where the light is: { p: 0..1 along the crown (a little outside at both ends), a: 0..1 strength }, or null while it rests. */
function crownSweep(t) {
  const u = (((t - CROWN_REST) % CROWN_PERIOD) + CROWN_PERIOD) % CROWN_PERIOD / CROWN_PASS;
  if (t < CROWN_REST || u >= 1) return null;
  return { p: -0.12 + 1.24 * smooth(0, 1, u), a: smooth(0, 0.18, u) * (1 - smooth(0.82, 1, u)) };
}
/** Largest radius around a point that stays inside CROWN_BOX (normalized to the picture's width). */
const crownRoom = (x, y) => Math.max(0, Math.min(x - CROWN_BOX[0], CROWN_BOX[2] - x, ((y - CROWN_BOX[1]) * IMG_H) / IMG_W, ((CROWN_BOX[3] - y) * IMG_H) / IMG_W));
/** Every star and the rim highlight at time t: [{ kind, x, y, r, a, tint }]. Empty while it rests and with reduced motion. */
function crownGlints(t, level = 1) {
  const light = REDUCED || level <= 0 ? null : crownSweep(t);
  if (!light) return [];
  const out = [];
  const at = CROWN_BOX[0] + light.p * (CROWN_BOX[2] - CROWN_BOX[0]);
  for (const [x, y, size, tint] of CROWN_SPOTS) {
    const near = 1 - Math.abs(x - at) / (CROWN_REACH * (CROWN_BOX[2] - CROWN_BOX[0]));
    if (near <= 0) continue;
    const e = near * near * (3 - 2 * near);
    out.push({ kind: "star", x, y, r: Math.min(crownRoom(x, y), 0.019 * size * (0.45 + 0.55 * e)), a: 0.85 * size * e * light.a * level, tint });
  }
  for (let i = 1; i < CROWN_RIM.length; i++) {
    const [x0, y0] = CROWN_RIM[i - 1], [x1, y1] = CROWN_RIM[i];
    if (at < x0 || at >= x1) continue;
    const y = y0 + ((y1 - y0) * (at - x0)) / (x1 - x0);
    const along = (at - CROWN_RIM[0][0]) / (CROWN_RIM[CROWN_RIM.length - 1][0] - CROWN_RIM[0][0]);
    const ease = smooth(0, 0.22, along) * (1 - smooth(0.78, 1, along)); // it fades in and out at the ends of the rim
    out.push({ kind: "rim", x: at, y, r: Math.min(crownRoom(at, y), 0.03), a: 0.4 * ease * light.a * level, tint: "gold", slope: ((y1 - y0) * IMG_H) / ((x1 - x0) * IMG_W) });
  }
  return out;
}
function drawCrown(dt) {
  if (REDUCED) return;
  crownT += dt;
  if (fading) crownLevel = Math.max(0, crownLevel - dt / CROWN_OUT); // eases away with the splash
  const list = crownGlints(crownT, crownLevel);
  if (!list.length) return;
  fx.save();
  fx.globalCompositeOperation = "lighter";
  for (const g of list) {
    const [x, y] = toScreen(g.x, g.y);
    const r = g.r * hive.w, c = CROWN_TINT[g.tint];
    if (r < 0.5 || g.a < 0.01) continue;
    fx.save();
    fx.translate(x, y);
    if (g.kind === "rim") { fx.rotate(Math.atan(g.slope)); fx.scale(1, 0.16); }
    const halo = fx.createRadialGradient(0, 0, 0, 0, 0, r);
    halo.addColorStop(0, `rgba(255,246,224,${(g.a * (g.kind === "rim" ? 1 : 0.8)).toFixed(3)})`);
    halo.addColorStop(0.22, `rgba(${c},${(g.a * 0.42).toFixed(3)})`);
    halo.addColorStop(1, `rgba(${c},0)`);
    fx.fillStyle = halo;
    fx.beginPath();
    fx.arc(0, 0, r, 0, Math.PI * 2);
    fx.fill();
    if (g.kind === "star") {
      // four tapering points, the upright pair longer: a lens star, never a cross of plain lines
      const w = Math.max(0.5, r * 0.055), h = r * 0.62;
      fx.fillStyle = `rgba(255,248,230,${g.a.toFixed(3)})`;
      fx.beginPath();
      fx.moveTo(0, -r);
      for (const [cx, cy, px, py] of [[w, -w, h, 0], [w, w, 0, r], [-w, w, -h, 0], [-w, -w, 0, -r]]) { fx.lineTo(cx, cy); fx.lineTo(px, py); }
      fx.closePath();
      fx.fill();
    }
    fx.restore();
  }
  fx.restore();
}

// ==== Frame loop — one draw order for every layer ====
let last = performance.now();
let running = true;
function frame(now) {
  if (!running) return;
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  const sec = now / 1000, pulse = pulseAt(sec);
  updateBursts(dt);
  updateDrips(dt);
  for (const c of [fx, el, ctx]) { c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H); c.lineCap = "round"; }
  drawLight(sec, pulse, dt);
  drawCrown(dt);
  ctx.imageSmoothingEnabled = true;
  drawFloorReflection(sec, pulse, flashLevel, bursts);
  drawHoney(sec, dt);
  ctx.imageSmoothingEnabled = false;
  const fliers = [...bees, ...zoomers];
  for (const b of fliers) {
    b.update(dt);
    b.flap += dt * b.flapHz;
    drawTrail(b);
  }
  drawMotes(dt);
  for (const b of fliers) drawBee(b);
  updateAudio(dt);
}

// ==== Sound — a warm hum and flybys that follow the bees on screen ====
// ---------------------------------------------------------------- layered multi-bee hive soundscape (Web Audio)
// Warm distant colony hum (detuned, filtered, breathing voices) + close / mid / far flyby voices bound to the bees on
// screen: StereoPannerNode L/R panning, true Doppler pitch shift from the radial velocity towards the listener,
// distance-attenuated low-pass + gain envelope. A DynamicsCompressor keeps it soft and never clipping;
// the master fader sits after it so compressor make-up gain cannot raise the final level.
const HIVE_GAIN = 0.008;      // v1.2.12: ~73% below v1.2.11 (0.03) -> a whisper-quiet background hive hum
const CLIP_GAIN = 0.006;      // v1.2.12: ~67% below 0.018; optional user clip (web/assets/bee_buzz.ogg|mp3|wav, see docs/FAQ.md)
const SOUND_SPEED = 1150;     // px/s in the scene's scale: bee darts give a clearly audible but natural Doppler
const LAYERS = [
  { layer: "close", maxGain: 0.35, ref: 140 },
  { layer: "mid", maxGain: 0.3, ref: 220 },
  { layer: "far", maxGain: 0.18, ref: 320 },
];
let audio = null;
let muted = (() => { try { return localStorage.getItem("hmd_splash_muted") === "1"; } catch { return false; } })();

function noiseBuffer(ac, secs) {
  const len = Math.floor(ac.sampleRate * secs), buf = ac.createBuffer(1, len, ac.sampleRate), ch = buf.getChannelData(0);
  let l = 0;
  for (let i = 0; i < len; i++) {
    l = l * 0.82 + (Math.random() * 2 - 1) * 0.18;
    ch[i] = l * 2.2;
  }
  return buf;
}
function wingWave(ac) {
  // honeybee wing-buzz harmonics: strong fundamental + 2nd/3rd, a soft comb of upper partials
  const N = 18, real = new Float32Array(N), imag = new Float32Array(N);
  for (let n = 1; n < N; n++)
    imag[n] = n === 1 ? 1 : n === 2 ? 0.72 : n === 3 ? 0.48 : (0.75 / Math.pow(n, 1.2)) * (n % 2 ? 1 : 0.7);
  return ac.createPeriodicWave(real, imag);
}
function buildHiveSoundscape(ac) {
  // gain staging (v1.2.12): voices -> mix -> soften -> comp -> master -> destination. master sits strictly AFTER the
  // compressor so the compressor's automatic make-up gain can never lift the final output above HIVE_GAIN.
  const mix = ac.createGain(); mix.gain.value = 1;
  const master = ac.createGain();
  master.gain.value = 0;
  const comp = ac.createDynamicsCompressor();
  comp.threshold.value = -20;
  comp.knee.value = 14;
  comp.ratio.value = 4;
  comp.attack.value = 0.008;
  comp.release.value = 0.3;
  // gentle high-shelf on the bus takes the harsh edge off the wing harmonics, keeping the hum warm
  const soften = ac.createBiquadFilter(); soften.type = "highshelf"; soften.frequency.value = 2400; soften.gain.value = -4;
  mix.connect(soften).connect(comp);
  comp.connect(master).connect(ac.destination);
  const wave = wingWave(ac), nbuf = noiseBuffer(ac, 2.5);
  const starts = [];
  const lfo = (hz, depth, target) => {
    const o = ac.createOscillator();
    o.frequency.value = hz;
    const g = ac.createGain();
    g.gain.value = depth;
    o.connect(g).connect(target);
    starts.push(o);
    return o;
  };

  // --- warm distant colony hum: 6 slightly detuned wing voices breathing organically
  const colony = ac.createGain();
  colony.gain.value = 0.5;
  const colonyLp = ac.createBiquadFilter();
  colonyLp.type = "lowpass";
  colonyLp.frequency.value = 700;
  colonyLp.Q.value = 0.5;
  const colonyForm = ac.createBiquadFilter();
  colonyForm.type = "peaking";
  colonyForm.frequency.value = 470;
  colonyForm.Q.value = 1.1;
  colonyForm.gain.value = 5;
  colony.connect(colonyForm).connect(colonyLp).connect(mix);
  for (let i = 0; i < 6; i++) {
    const o = ac.createOscillator(); o.setPeriodicWave(wave); o.frequency.value = 200 + i * 9.5 + rand(-3, 3);
    lfo(rand(0.06, 0.21), rand(3, 8), o.frequency);           // slow organic pitch drift
    const g = ac.createGain();
    g.gain.value = 0.045;
    lfo(rand(0.1, 0.28), 0.022, g.gain);                        // breathing swell
    const p = ac.createStereoPanner(); p.pan.value = -0.6 + (1.2 * i) / 5;
    o.connect(g).connect(p).connect(colony);
    starts.push(o);
  }
  const rustle = ac.createBufferSource();
  rustle.buffer = nbuf;
  rustle.loop = true;
  const rbp = ac.createBiquadFilter();
  rbp.type = "bandpass";
  rbp.frequency.value = 380;
  rbp.Q.value = 0.7;
  const rg = ac.createGain();
  rg.gain.value = 0.05;
  lfo(0.17, 0.02, rg.gain);
  rustle.connect(rbp).connect(rg).connect(colony);
  starts.push(rustle);

  // --- flyby voices (close / mid / far): wing harmonics + air noise -> distance low-pass -> gain -> stereo pan
  const voices = LAYERS.map((L) => {
    const osc = ac.createOscillator();
    osc.setPeriodicWave(wave);
    osc.frequency.value = 232;
    const am = ac.createGain();
    am.gain.value = 0.75;
    lfo(rand(9, 14), 0.18, am.gain); // wing-stroke flutter
    const air = ac.createBufferSource();
    air.buffer = nbuf;
    air.loop = true;
    const airBp = ac.createBiquadFilter();
    airBp.type = "bandpass";
    airBp.frequency.value = 480;
    airBp.Q.value = 3;
    const airG = ac.createGain();
    airG.gain.value = 0.35;
    const lp = ac.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 900;
    lp.Q.value = 0.7;
    const env = ac.createGain();
    env.gain.value = 0;
    const pan = ac.createStereoPanner();
    pan.pan.value = 0;
    osc.connect(am).connect(lp);
    air.connect(airBp).connect(airG).connect(lp);
    lp.connect(env).connect(pan).connect(mix);
    starts.push(osc, air);
    return { ...L, osc, airBp, lp, env, pan, bee: null, prevD: null, base: rand(222, 248), hold: 0 };
  });
  return { ac, master, targetGain: HIVE_GAIN, nodes: starts, voices };
}
function pickTarget(v, taken) {
  const flying = (arr) => arr.filter((b) => b.state === "fly" && b.alpha > 0.3 && !taken.has(b));
  if (v.layer === "close") return flying(zoomers)[0] || flying(bees).sort((a, b) => a.z - b.z)[0] || null;
  const cand = flying(bees).sort((a, b) => a.z - b.z);
  return v.layer === "mid" ? cand[0] || null : cand[Math.floor(cand.length / 2)] || null;
}
function updateAudio(dt) {
  if (!audio || !audio.voices || dt <= 0) return;
  const { ac, voices } = audio;
  const now = ac.currentTime, taken = new Set();
  const lx = W / 2, ly = H * 0.55;
  for (const v of voices) {
    v.hold -= dt;
    if (!v.bee || v.bee.state !== "fly" || (v.hold <= 0 && v.layer !== "close")) {
      const nb = pickTarget(v, taken);
      if (nb !== v.bee) {
        v.bee = nb;
        v.prevD = null;
        v.hold = rand(0.8, 1.6);
      }
    }
    if (!v.bee) {
      v.env.gain.setTargetAtTime(0, now, 0.12);
      continue;
    }
    taken.add(v.bee);
    const b = v.bee, dx = b.pos[0] - lx, dy = b.pos[1] - ly;
    const d = Math.hypot(dx, dy * 0.8, b.z);
    const vr = v.prevD == null ? 0 : clamp((d - v.prevD) / dt, -SOUND_SPEED * 0.6, SOUND_SPEED * 0.6);
    v.prevD = d;
    const doppler = SOUND_SPEED / (SOUND_SPEED + vr); // approaching (vr < 0) -> higher pitch, receding -> lower
    const near = v.ref / (v.ref + d);
    const f = v.base * doppler;
    v.osc.frequency.setTargetAtTime(f, now, 0.025);
    v.airBp.frequency.setTargetAtTime(f * 2.1, now, 0.03);
    v.lp.frequency.setTargetAtTime(500 + 3200 * near * near, now, 0.05);
    v.env.gain.setTargetAtTime(v.maxGain * Math.min(1, near * 1.6) * b.alpha, now, 0.06);
    v.pan.pan.setTargetAtTime(clamp(dx / (W * 0.5), -1, 1) * 0.92, now, 0.04);
  }
}

function startHum() {
  if (PREVIEW) return; // never play audio during headless preview / screenshot runs
  // A user-supplied clip (web/assets/bee_buzz.ogg / .mp3 / .wav) replaces the synthesized soundscape; a clip that is
  // missing or fails to load / decode / play drops straight into the layered hive soundscape (once).
  try {
    const el = new Audio();
    el.loop = true;
    el.volume = 0;
    let fellBack = false;
    const clipFailed = () => {
      if (fellBack || !audio || audio.el !== el) return;
      fellBack = true;
      clearInterval(audio.timer);
      audio = null;
      el.onerror = null;
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
      } catch { /* ignore */ }
      startHiveSoundscape();
    };
    const tryClip = (urls, idx = 0) => {
      if (idx >= urls.length) {
        startHiveSoundscape();
        return;
      }
      fetch(urls[idx], { method: "HEAD" }).then((r) => {
        // only a real audio/* response counts (the asset protocol may answer a missing file with an HTML page)
        const type = (r.headers.get("content-type") || "").toLowerCase();
        if (!r.ok || !type.startsWith("audio/")) { tryClip(urls, idx + 1); return; }
        el.onerror = clipFailed;
        el.src = urls[idx];
        audio = { el, targetGain: CLIP_GAIN, timer: null };
        if (muted) return;
        el.play().then(() => {
          let v = 0;
          clearInterval(audio.timer);
          audio.timer = setInterval(() => {
            v = Math.min(CLIP_GAIN, v + CLIP_GAIN / 18);
            el.volume = v;
            if (v >= CLIP_GAIN) clearInterval(audio.timer);
          }, 60);
        }).catch(clipFailed);
      }).catch(() => tryClip(urls, idx + 1));
    };
    tryClip(["assets/bee_buzz.ogg", "assets/bee_buzz.mp3", "assets/bee_buzz.wav"]);
  } catch { startHiveSoundscape(); }
}
function startHiveSoundscape() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ac = new AC();
    const built = buildHiveSoundscape(ac);
    built.nodes.forEach((n) => { try { n.start(); } catch { /* already started */ } });
    audio = built;
    const fadeIn = () => {
      if (!audio || !audio.ac || muted) return;
      const t = ac.currentTime;
      audio.master.gain.cancelScheduledValues(t);
      audio.master.gain.setValueAtTime(audio.master.gain.value, t);
      audio.master.gain.linearRampToValueAtTime(audio.targetGain, t + 1.6); // smooth fade-in
    };
    if (ac.state === "running") fadeIn();
    else {
      ac.resume().then(() => { if (ac.state === "running") fadeIn(); }).catch(() => {});
      const unlock = () => {
        ac.resume().then(fadeIn).catch(() => {});
        window.removeEventListener("pointerdown", unlock);
        window.removeEventListener("keydown", unlock);
      };
      window.addEventListener("pointerdown", unlock);
      window.addEventListener("keydown", unlock);
    }
  } catch { audio = null; }
}
function syncMuteBtn(m) {
  muteBtn.classList.toggle("off", m);
  muteBtn.title = m ? "Unmute hive" : "Mute hive";
  muteBtn.setAttribute("aria-label", m ? "Unmute hive sound" : "Mute hive sound");
  muteBtn.setAttribute("aria-pressed", String(m));
}
function setMuted(m) {
  muted = Boolean(m);
  try { localStorage.setItem("hmd_splash_muted", muted ? "1" : "0"); } catch { /* ignore */ }
  syncMuteBtn(muted);
  if (!audio) return;
  if (audio.el) {
    if (audio.timer) {
      clearInterval(audio.timer);
      audio.timer = null;
    }
    audio.el.muted = muted;
    audio.el.volume = muted ? 0 : audio.targetGain;
    if (muted) { try { audio.el.pause(); } catch { /* ignore */ } }
    else audio.el.play().catch(() => {});
    return;
  }
  if (!muted && audio.ac.state === "suspended") audio.ac.resume().catch(() => {});
  const t = audio.ac.currentTime;
  audio.master.gain.cancelScheduledValues(t);
  audio.master.gain.setValueAtTime(audio.master.gain.value, t);
  audio.master.gain.linearRampToValueAtTime(muted ? 0 : audio.targetGain, t + (muted ? 0.06 : 0.25));
}
function stopHum(ms = 450) {
  if (!audio) return;
  const cur = audio;
  audio = null;
  if (cur.el) {
    clearInterval(cur.timer);
    const el = cur.el, v0 = el.volume, steps = 8;
    let i = 0;
    const fade = setInterval(() => {
      i++;
      el.volume = Math.max(0, v0 * (1 - i / steps));
      if (i >= steps) {
        clearInterval(fade);
        try {
          el.onerror = null;
          el.pause();
          el.src = "";
        } catch { /* ignore */ }
      }
    }, ms / steps);
    return;
  }
  const { ac, master, nodes } = cur;
  try {
    const t = ac.currentTime; // clean fade-out on splash close
    master.gain.cancelScheduledValues(t);
    master.gain.setValueAtTime(master.gain.value, t);
    master.gain.linearRampToValueAtTime(0, t + ms / 1000);
  } catch { /* ignore */ }
  setTimeout(() => {
    try { nodes.forEach((n) => n.stop()); } catch { /* ignore */ }
    ac.close().catch(() => {});
  }, ms + 60);
}
muteBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  setMuted(!muted);
});
syncMuteBtn(muted);

// ==== Status and hand-off — one honest bar, then one fade ====
// v1.3.30 honest bar (see splash_progress.js): one bar for the whole boot, it only ever moves forward.
let shown = 0;
function setStatus(text, progress, step, steps) {
  if (text) statusEl.textContent = text;
  if (step !== undefined && stepEl) stepEl.textContent = stepLabel(step, steps);
  const next = nextShown(shown, progress);
  if (next !== shown || progress === 0) {
    shown = next;
    barFill.style.width = `${(shown * 100).toFixed(1)}%`;
  }
}
let fading = false;
function fadeOut() {
  if (fading) return;
  fading = true;
  setStatus("Ready", 1);
  stopHum(450);
  stage.classList.add("out");
  setTimeout(() => { running = false; }, 600);
}
function showError(msg) {
  document.body.classList.add("failed");
  errEl.textContent = msg;
}
document.getElementById("quit").addEventListener("click", () => {
  if (ipc?.invoke) ipc.invoke("app_quit").catch(() => window.close()); else window.close();
});

// Two sources, one bar: the desktop shell reports its start steps, a plain browser only asks whether the server answers.
async function pollShell() {
  for (;;) {
    let s = null;
    try { s = await ipc.invoke("splash_status"); } catch { s = null; }
    if (s) {
      setStatus(s.text, s.progress, s.step, s.steps);
      if (s.error) {
        showError(s.error);
        stopHum();
        return;
      }
      if (s.fade) { fadeOut(); return; }
    }
    await new Promise((r) => setTimeout(r, 160));
  }
}
async function pollHealth() {
  const t0 = performance.now();
  let fake = 0.1;
  for (;;) {
    let ok = false;
    try { const r = await fetch("/api/health", { cache: "no-store" }); ok = r.ok && (await r.json())?.ok === true; } catch { ok = false; }
    if (ok) {
      setStatus("Queen Bee & CLI bridge online", 0.92);
      if (PREVIEW) return; // screenshot mode: stay on the splash
      const rest = Math.max(0, 1800 - (performance.now() - t0));
      setTimeout(() => { fadeOut(); setTimeout(() => { location.replace("/"); }, 520); }, rest);
      return;
    }
    fake = Math.min(0.8, fake + 0.04);
    setStatus("Starting Queen Bee & CLI bridge...", fake);
    await new Promise((r) => setTimeout(r, 300));
  }
}

// ==== Boot — wait for the hive picture, then draw, hum and poll ====
function boot() {
  layout();
  try {
    if (hiveImg.naturalWidth) {
      floorMask = buildFloorMask();
      reflectBmp = buildReflection();
    }
  } catch {
    floorMask = null;
    reflectBmp = null;
  }
  stage.classList.add("in");
  setStatus("Starting Queen Bee & CLI bridge...", 0.02, 1, 5);
  requestAnimationFrame((t) => {
    last = t;
    frame(t);
  });
  startHum();
  if (ipc?.invoke) pollShell(); else pollHealth();
}
if (hiveImg.complete && hiveImg.naturalWidth) boot(); else hiveImg.addEventListener("load", boot, { once: true });
hiveImg.addEventListener("error", () => { if (!W) boot(); }, { once: true });
window.hivemindSplash = { fadeOut, setStatus, showError, burst: (i) => fireBurst(i) };
