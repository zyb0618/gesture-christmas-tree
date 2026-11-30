// 3D character-cell Christmas tree: scene, simulation and rasterisation into a glyph grid.
//
// Every frame the scene is projected into a grid of cells (one glyph + colour + glow + backing per
// cell, resolved with a z-buffer). The grid and a list of additive light sprites are then handed to
// a renderer: WebGL2 (HDR bloom, procedural sky) when available, Canvas 2D otherwise.
//
// Stages:
//   0 idle night with a pulsing seed of light
//   1 meteor beam -> silver shockwave -> golden floor rings + trunk
//   2 iridescent scan ring weaves a 7-tier spruce upward (circling a finger speeds it up)
//   3 stardust converges and ignites a spinning five-pointed star
//   4 festoons of lights drape tier by tier from the top (every finger wag lights more)
//   5 three 3D gift boxes pop up and orbit (revolve without self-spin) with the tree
//   6 a white reindeer of light materialises and gallops around the tree
//   7 snow falls lightly, aurora fills the sky
//   8 (easter egg) prayer hands trigger a golden wishing star & festive blessing

import { G, glyphs } from './render/glyphAtlas.js';
import { GlyphRendererGL, MAX_SPRITES, SPRITE_FLOATS } from './render/glRenderer.js';
import { GlyphRenderer2D } from './render/canvasRenderer.js';

const TAU = Math.PI * 2;
const TARGET_COLS = 118;
const CELL_ASPECT = 1.3;
const MAX_PENDING = 1024;
const WISH_MOTES = 40;
const LANTERNS = 10;

// Camera
const PITCH = 0.25;
const COS_P = Math.cos(PITCH);
const SIN_P = Math.sin(PITCH);
const CAM = 2.75;

// Tree geometry (world units)
// TREE_BASE_Y = 0.24 lifts the bottom pine skirt cleanly above the stump so the brown trunk stays visible
const TREE_BASE_Y = 0.24;
const TREE_SPAN = 1.3;
const TREE_RADIUS = 0.51;
const TIERS = 7;
const STAR_Y = TREE_BASE_Y + TREE_SPAN + 0.07;

// Key light from upper-left-front; surface normals tilt up with the bough slope
const LX = -0.55;
const LY = 0.62;
const LZ = 0.56;
const N_TILT = 0.6;
const N_COS = Math.cos(N_TILT);
const N_SIN = Math.sin(N_TILT);

const GL = {
  dot: G('<dot>'),
  ball: G('<ball>'),
  ring: G('<ring>'),
  spark: G('<spark>'),
  flake: G('<flake>'),
  star: G('*'),
  plus: G('+'),
  colon: G(':'),
  period: G('.'),
  mid: G('·'),
  bar: G('|'),
  eq: G('='),
  minus: G('-'),
  hash: G('#'),
  at: G('@'),
  slash: G('/'),
  heart: G('<heart>'),
  lantern: G('<lantern>')
};

// Needle texture, sparse -> dense
const TREE_RAMP = glyphs('.,:;=+x*%');
const SNOW_GLYPHS = [GL.flake, GL.star, GL.mid, GL.period];

const TREE_STOPS = [
  [0.0, [3, 16, 22]],
  [0.2, [6, 40, 40]],
  [0.42, [12, 82, 60]],
  [0.64, [28, 132, 78]],
  [0.84, [74, 180, 96]],
  [1.0, [168, 224, 132]]
];
const HALO_STOPS = [
  [0.0, [140, 196, 255]],
  [0.25, [196, 176, 255]],
  [0.5, [255, 168, 210]],
  [0.75, [255, 232, 180]],
  [1.0, [140, 196, 255]]
];

// Classic multi-colour string lights
const BULB_COLORS = [
  [255, 198, 120],
  [255, 66, 60],
  [64, 222, 128],
  [255, 182, 40],
  [72, 146, 255],
  [255, 92, 172]
];
const BAUBLE_COLORS = [
  [214, 34, 48],
  [232, 178, 64],
  [200, 212, 232],
  [214, 34, 48],
  [40, 92, 200]
];

// Three festive 3D gift boxes orbiting with the tree (公转不自转: revolve around trunk with treeYaw,
// while each box holds its own fixed oblique 3D angle `fixedYaw` so 3 faces + lid stay crisp & volumetric!)
const GIFTS = [
  { angle: 0.42, dist: 0.62, fixedYaw: -0.46, w: 0.165, h: 0.13, d: 0.135, box: [192, 34, 50], ribbon: [252, 214, 120], pattern: 'dots', delay: 0.0 },
  { angle: 2.38, dist: 0.60, fixedYaw: 0.48, w: 0.17, h: 0.11, d: 0.135, box: [22, 136, 94], ribbon: [255, 96, 90], pattern: 'stripes', delay: 0.2 },
  { angle: 4.35, dist: 0.58, fixedYaw: -0.38, w: 0.125, h: 0.098, d: 0.11, box: [218, 162, 46], ribbon: [198, 36, 52], pattern: 'dots', delay: 0.4 }
];

// --- helpers -------------------------------------------------------------------------------------

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function fract(v) {
  return v - Math.floor(v);
}

// One step of a short follower with separate attack / release gains
function follow(cur, target, kUp, kDown) {
  return cur + (target - cur) * (target > cur ? kUp : kDown);
}

function easeOutBack(t) {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStops(stops, t) {
  const x = clamp(t, 0, 1);
  for (let i = 1; i < stops.length; i++) {
    if (x <= stops[i][0]) {
      const [t0, a] = stops[i - 1];
      const [t1, b] = stops[i];
      const f = (x - t0) / (t1 - t0 || 1);
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    }
  }
  return stops[stops.length - 1][1].slice();
}

function buildLut(stops, size) {
  const lut = new Array(size);
  for (let i = 0; i < size; i++) lut[i] = sampleStops(stops, i / (size - 1)).map(Math.round);
  return lut;
}

const TREE_LUT = buildLut(TREE_STOPS, 64);
const HALO_LUT = buildLut(HALO_STOPS, 64);

function lutAt(lut, t) {
  const f = ((t % 1) + 1) % 1;
  return lut[Math.min(lut.length - 1, Math.floor(f * lut.length))];
}

// sRGB byte -> linear light (for sprites)
function lin(v) {
  return Math.pow(v / 255, 2.2);
}

function envelopeAt(h) {
  return TREE_RADIUS * Math.pow(Math.max(0, 1 - h), 0.95) + 0.008;
}

function tierIndex(h) {
  return Math.min(TIERS - 1, Math.floor(h * TIERS));
}

// 1 at the flared bottom edge of a tier, 0 at its top
function tierFracOf(h) {
  const pos = h * TIERS;
  return 1 - (pos - Math.min(TIERS - 1, Math.floor(pos)));
}

function flareOf(frac) {
  return 0.6 + 0.48 * Math.pow(frac, 1.7);
}

// Branch lobes: the skirt of each tier is scalloped like real spruce boughs
function lobeOf(theta, tier, frac) {
  return 1 + (0.085 * Math.sin(theta * 8 + tier * 1.9) + 0.035 * Math.sin(theta * 19 + tier * 4.1)) * Math.pow(frac, 0.9);
}

function droopOf(theta, tier, frac) {
  return -0.024 * Math.pow(frac, 1.9) * (0.6 + 0.4 * Math.sin(theta * 8 + tier * 1.9));
}

function surfaceRadius(h, theta) {
  const tier = tierIndex(h);
  const frac = tierFracOf(h);
  return envelopeAt(h) * flareOf(frac) * lobeOf(theta, tier, frac);
}

// Signed distance helpers for the reindeer and the star
function sdCapsule(px, py, ax, ay, bx, by, r) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h) - r;
}

function sdPolyline(px, py, pts, r) {
  let d = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    d = Math.min(d, sdCapsule(px, py, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], r));
  }
  return d;
}

function sdEllipse(px, py, cx, cy, rx, ry, rot) {
  const c = Math.cos(-rot);
  const s = Math.sin(-rot);
  const dx = px - cx;
  const dy = py - cy;
  const lx = dx * c - dy * s;
  const ly = dx * s + dy * c;
  return (Math.hypot(lx / rx, ly / ry) - 1) * Math.min(rx, ry);
}

const REINDEER_FRAMES = 16;

// Galloping reindeer facing right, drawn in an 80 x 100 box (y down) at stride phase 0..TAU
function reindeerSdf(x, y, phase = 0.8) {
  const bob = -3.0 * Math.sin(phase);
  const pitch = 0.085 * Math.cos(phase);
  const cp = Math.cos(-pitch);
  const sp = Math.sin(-pitch);

  // Pivot upper body around torso centre (36, 54) for natural galloping pitch + vertical suspension
  const bx = (x - 36) * cp - (y - (54 + bob)) * sp + 36;
  const by = (x - 36) * sp + (y - (54 + bob)) * cp + 54;

  let d = sdEllipse(bx, by, 36, 56, 19.5, 8.6, -0.05);
  d = Math.min(d, sdEllipse(bx, by, 50, 53, 8.5, 9.6, 0.2));
  d = Math.min(d, sdEllipse(bx, by, 19, 55, 8.5, 8.5, 0));

  // Neck, head & branching antlers bob gently forward with the stride
  const hx = 1.6 * Math.cos(phase - 0.35);
  const hy = -1.4 * Math.sin(phase - 0.35);
  d = Math.min(d, sdCapsule(bx, by, 49, 50, 58 + hx, 31 + hy, 4.5));
  d = Math.min(d, sdEllipse(bx, by, 61 + hx, 27 + hy, 6.6, 4.5, 0.32));
  d = Math.min(d, sdCapsule(bx, by, 63 + hx, 28 + hy, 70 + hx, 31.5 + hy, 2.6));
  d = Math.min(d, sdCapsule(bx, by, 57 + hx, 23 + hy, 51 + hx, 20.5 + hy, 1.6));

  // Antlers
  d = Math.min(d, sdPolyline(bx, by, [[57.5 + hx, 22 + hy], [55 + hx, 13 + hy], [50 + hx, 4 + hy]], 1.1));
  d = Math.min(d, sdCapsule(bx, by, 55.8 + hx, 15.5 + hy, 60 + hx, 9 + hy, 1.0));
  d = Math.min(d, sdCapsule(bx, by, 52.3 + hx, 8.5 + hy, 47 + hx, 6.5 + hy, 1.0));
  d = Math.min(d, sdPolyline(bx, by, [[61 + hx, 21.5 + hy], [64 + hx, 12.5 + hy], [69 + hx, 4 + hy]], 1.1));
  d = Math.min(d, sdCapsule(bx, by, 63.3 + hx, 15 + hy, 68.5 + hx, 12.5 + hy, 1.0));
  d = Math.min(d, sdCapsule(bx, by, 66.4 + hx, 8.2 + hy, 66.5 + hx, 1.5 + hy, 1.0));

  // Tail flicking with the bound
  const ty = -2.2 * Math.sin(phase - 0.7);
  d = Math.min(d, sdCapsule(bx, by, 12, 51, 6.5, 46.5 + ty, 2.2));

  // Articulated 2-segment forelegs (deer knees fold backward when tucked, reach forward in leap)
  const foreLeg = (p, sx, sy) => {
    const a1 = 0.14 + 0.68 * Math.sin(p);
    const bend = 0.1 + 0.92 * Math.pow(0.5 + 0.5 * Math.sin(p + 0.55), 1.6);
    const kx = sx + 16 * Math.sin(a1);
    const ky = sy + 16 * Math.cos(a1);
    const a2 = a1 - bend;
    const fx = kx + 17 * Math.sin(a2);
    const fy = ky + 17 * Math.cos(a2);
    return Math.min(sdCapsule(x, y, sx, sy, kx, ky, 2.2), sdCapsule(x, y, kx, ky, fx, fy, 1.8));
  };

  // Articulated 2-segment hindlegs (tuck under belly on gather, kick far back on extended leap)
  const hindLeg = (p, sx, sy) => {
    const a1 = -0.34 + 0.44 * Math.sin(p);
    const a2 = -0.22 + 0.78 * Math.sin(p + 0.35);
    const kx = sx + 16.5 * Math.sin(a1);
    const ky = sy + 16.5 * Math.cos(a1);
    const fx = kx + 17.5 * Math.sin(a2);
    const fy = ky + 17.5 * Math.cos(a2);
    return Math.min(sdCapsule(x, y, sx, sy, kx, ky, 2.4), sdCapsule(x, y, kx, ky, fx, fy, 1.9));
  };

  const shY = 59 + bob + 14 * Math.sin(pitch);
  const hipY = 58 + bob - 16 * Math.sin(pitch);
  d = Math.min(d, foreLeg(phase, 52, shY));
  d = Math.min(d, foreLeg(phase - 0.58, 48.5, shY + 0.8));
  d = Math.min(d, hindLeg(phase + Math.PI, 21, hipY));
  d = Math.min(d, hindLeg(phase + Math.PI - 0.58, 17.5, hipY + 0.8));

  return d;
}

// Five-pointed star, point up (y up), outer radius r, inner/outer ratio rf (after Inigo Quilez)
function sdStar5(px, py, r, rf) {
  const k1x = 0.809016994375;
  const k1y = -0.587785252292;
  const k2x = -k1x;
  const k2y = k1y;
  let x = Math.abs(px);
  let y = py;
  let d = 2 * Math.max(k1x * x + k1y * y, 0);
  x -= d * k1x;
  y -= d * k1y;
  d = 2 * Math.max(k2x * x + k2y * y, 0);
  x -= d * k2x;
  y -= d * k2y;
  x = Math.abs(x);
  y -= r;
  const bax = rf * -k1y;
  const bay = rf * k1x - 1;
  const h = clamp((x * bax + y * bay) / (bax * bax + bay * bay), 0, r);
  const ex = x - bax * h;
  const ey = y - bay * h;
  return Math.hypot(ex, ey) * Math.sign(y * bax - x * bay);
}

// --- engine --------------------------------------------------------------------------------------

export class AsciiTreeEngine {
  constructor(canvas, onEvent, options = {}) {
    this.onEvent = onEvent || (() => {});
    this.reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    let renderer = options.renderer === '2d' ? null : GlyphRendererGL.create(canvas);
    if (!renderer) {
      let target = canvas;
      if (canvas.dataset.glTainted === '1') {
        // The failed WebGL attempt owns this canvas; a 2D context needs a fresh element
        target = canvas.cloneNode(false);
        delete target.dataset.glTainted;
        canvas.replaceWith(target);
      }
      renderer = new GlyphRenderer2D(target);
    }
    this.renderer = renderer;
    this.canvas = renderer.canvas;
    this.rendererKind = renderer.kind;

    this._p = { col: 0, row: 0, depth: 0, persp: 1, x: 0, y: 0 };
    this.W = 0;
    this.H = 0;
    this.time = 0;
    this.paused = false;

    this.treeYaw = 0.5;
    this.spinVelocity = 0.3;
    this.handSpin = 0;
    this.snowWind = 0.22;
    this.windTarget = 0.22;
    this.beat = 0;
    this.beatTarget = 0;
    this.flash = 0;
    this.aurora = 0;

    // Live hand-tracking correspondence state (driven every frame by GestureEngine.control)
    this.gestureDriven = false; // true when current stage was triggered by a live webcam gesture
    this.handCount = 0;
    this.handX = 0.5;
    this.handY = 0.5;
    this.smoothHandX = 0.5;
    this.smoothHandY = 0.5;
    this.tipX = null;
    this.tipY = null;
    this.openness = 0;
    this.pinchCharge = 0;
    this.starIgnited = 0;
    this.starCoreLit = 0;
    this.fistCharge = 0;
    this.heartCharge = 0;
    this.wishCharge = 0;
    this.snowScatter = false;
    this.activeHold = 0;
    this.haloAngle = 0;
    this.haloRate = -3.2; // negative = counter-clockwise matching reference video 00:02-00:06
    this.starPulse = 0;
    this.reindeerPaceBoost = 0;
    this.wishProgress = 0; // Stage 8 easter-egg shooting star & lantern celebration
    this.wishComet = 0;

    // Short followers of the raw hand signals. Every coupling reads these instead of the raw
    // values, so a dropped tracking frame eases out instead of snapping.
    this.sPresence = 0;
    this.sOpen = 0;
    this.sFist = 0;
    this.sPinch = 0;
    this.sHeart = 0;
    this.sWish = 0;
    this.sHold = 0;
    this.sScatter = 0;
    this.sTip = 0; // fingertip (pointer) presence
    this.sTipX = 0.5;
    this.sTipY = 0.5;
    this.tipSpeed = 0;
    this.lightX = 0.5; // where the hand is, mapped onto the scene (0..1 of the pane)
    this.lightY = 0.5;
    this.lightsPreview = 0;
    // Integrated phases: speeds may change with a charge without the motion jumping
    this.seedSpin = 0;
    this.seedPulse = 0;
    this.chargeSpin = 0;
    this.wishPhase = 0;
    this.wishGlow = 0; // prayer build-up (stage 7) and the warm afterglow of stage 8
    this.wishRing = 0; // 1 -> 0 ring released by the star when the wish is made

    // Fixed pools, filled once: motes that spiral up to the star, drifting sky lanterns
    const prnd = mulberry32(8128);
    this.wishMotes = new Float32Array(WISH_MOTES * 4); // angle, start radius, speed, phase offset
    for (let k = 0; k < WISH_MOTES; k++) {
      this.wishMotes[k * 4] = prnd() * TAU;
      this.wishMotes[k * 4 + 1] = 0.5 + prnd() * 0.8;
      this.wishMotes[k * 4 + 2] = 0.72 + prnd() * 0.56;
      this.wishMotes[k * 4 + 3] = prnd();
    }
    this.lanterns = [];
    for (let i = 0; i < LANTERNS; i++) {
      this.lanterns.push({ x: 0, y: 2, speed: 0, sway: 0, size: 1, age: 0, delay: 1e9, side: i % 2 ? 1 : -1 });
    }

    this.camOffsetX = 0;
    this.camPitch = PITCH;
    this.cosP = COS_P;
    this.sinP = SIN_P;

    this.sparkles = [];
    this.snowflakes = [];

    this.sprites = new Float32Array(MAX_SPRITES * SPRITE_FLOATS);
    this.spriteCount = 0;
    this.pendIdx = new Int32Array(MAX_PENDING);
    this.pendDepth = new Float32Array(MAX_PENDING);
    this.pendData = new Float32Array(MAX_PENDING * SPRITE_FLOATS);
    this.pendingCount = 0;

    this.frameData = {
      cells: null,
      aux: null,
      sprites: this.sprites,
      spriteCount: 0,
      time: 0,
      groundY: 0,
      centerX: 0,
      unit: 1,
      floorGlow: 0,
      aurora: 0,
      snow: 0,
      flash: 0,
      beat: 0,
      starX: 0,
      starY: 0,
      starLight: 0
    };

    this.resetState();
    this.resize();
  }

  // ---- state ----

  resetState() {
    this.stage = 0;
    this.gestureDriven = false;
    this.meteorProgress = 0;
    this.ringExpand = 0;
    this.shockwaveProgress = 0;
    this.treeBuild = 0;
    this.treeBuildDrive = 0;
    this.starPreSparkle = 0;
    this.starBloom = 0;
    this.starCoreLit = 0;
    this.starIgnited = 0;
    this.lightsProgress = 0;
    this.lightsKick = 0;
    this.giftsProgress = 0;
    this.reindeerProgress = 0;
    this.reindeerOrbit = Math.PI * 0.34; // Appears on front-left, galloping across the heart of the tree
    this.reindeerStride = 0.6;
    this.snowActive = false;
    this.snowCover = 0;
    this.wishProgress = 0;
    this.wishComet = 0;
    this.wishRing = 0;
    this.wishGlow = 0;
    this.sHold = 0;
    for (const L of this.lanterns) L.delay = 1e9;
    this.sparkles = [];
    this.seedSnow(false);
  }

  reset() {
    this.resetState();
    this.onEvent('stageChange', 0);
  }

  completeThrough(k) {
    if (k >= 1) {
      this.meteorProgress = 1;
      this.ringExpand = 1;
      this.shockwaveProgress = 1;
    }
    if (k >= 2) this.treeBuild = 1;
    if (k >= 3) {
      this.starPreSparkle = 1;
      this.starBloom = 1;
    }
    if (k >= 4) this.lightsProgress = 1;
    if (k >= 5) this.giftsProgress = 1;
    if (k >= 6) this.reindeerProgress = 1;
    if (k >= 7) {
      this.snowActive = true;
      this.snowCover = 0.5;
      this.seedSnow(true);
    }
    if (k >= 8) {
      this.wishProgress = 1;
      this.wishComet = 1;
    }
  }

  // Forward-only progression used by gestures and the demo timeline
  triggerStage(target, { fromGesture = false } = {}) {
    if (target === 0) {
      this.reset();
      return true;
    }
    if (target <= this.stage) return false;

    // A completed gesture completes its corresponding picture on the same frame. The next step
    // never has to wait for the previous step's animation to catch up.
    if (fromGesture) {
      if (this.stage === 1) this.treeBuild = 1;
      else if (this.stage === 3) this.lightsProgress = 1;
      else if (this.stage === 4) this.giftsProgress = 1;
      else if (this.stage === 5) this.reindeerProgress = 1;
      else if (this.stage === 6) {
        if (!this.snowActive) this.seedSnow(true);
        this.snowActive = true;
        this.snowCover = Math.max(this.snowCover, 0.2);
      }
    }

    this.completeThrough(target - 1);
    this.stage = target;
    this.gestureDriven = fromGesture;
    // The hold that fired this step must not leak into the next step's charging feedback
    this.sHold = 0;
    if (!this.reduceMotion) this.flash = Math.max(this.flash, 0.045);

    if (target === 3) {
      // If triggered by opening fingers after pinching, the star core is already lit -> bloom immediately!
      if (fromGesture) {
        this.starPreSparkle = 1;
        this.starCoreLit = 1;
      }
      const p = this.project(0, STAR_Y, 0);
      this.spawnBurst(p.x, p.y, 44, [255, 250, 225], [252, 208, 72]);
      if (!this.reduceMotion) this.flash = Math.max(this.flash, 0.08);
    } else if (target === 5) {
      const p = this.project(0, 0.12, 0.3);
      this.spawnBurst(p.x, p.y, 28, [253, 224, 71], [120, 170, 255]);
    } else if (target === 6) {
      const p = this.project(0.04, TREE_BASE_Y + TREE_SPAN * 0.42, 0.4);
      this.spawnBurst(p.x, p.y, 34, [255, 252, 240], [255, 170, 190]);
    } else if (target === 7) {
      // Stage 6 may already have started snowfall; keep those flakes instead of making them jump.
      if (!this.snowActive) {
        this.snowActive = true;
        this.seedSnow(false);
      }
    } else if (target === 8) {
      this.wishProgress = 0.001;
      this.wishComet = 0.001;
      this.starPulse = 1.6;
      // Climax: the gathered motes surge, the star releases a ring, lanterns lift off the horizon
      this.wishGlow = Math.max(this.wishGlow, 0.95);
      this.wishRing = 1;
      for (let i = 0; i < this.lanterns.length; i++) this.launchLantern(this.lanterns[i], 0.25 + i * 0.42);
      const sp = this.project(0, STAR_Y, 0);
      this.spawnBurst(sp.x, sp.y, 44, [255, 248, 215], [252, 206, 102]);
    }

    this.onEvent('stageChange', target);
    return true;
  }

  // Jump used by the step list / keyboard: everything before `n` complete, replay `n`
  jumpToStage(n) {
    this.resetState();
    if (n <= 0) {
      this.onEvent('stageChange', 0);
      return;
    }
    this.completeThrough(n - 1);
    this.stage = n - 1;
    this.triggerStage(n);
  }

  // Real-time hand-tracking feed coupling every stage's animation to physical hand motion
  setHandDynamics({
    spin = 0,
    wind = null,
    buildBoost = 0,
    wagTick = false,
    circleRate = 0,
    handCount = 0,
    handX = 0.5,
    handY = 0.5,
    tipX = null,
    tipY = null,
    openness = 0,
    pinchCharge = 0,
    starIgnited = 0,
    fistCharge = 0,
    heartCharge = 0,
    wishCharge = 0,
    snowScatter = false,
    activeHold = 0
  } = {}) {
    if (spin) this.handSpin = clamp(spin, -2.8, 2.8);
    if (wind !== null) this.windTarget = clamp(wind, -1.35, 1.35);
    if (buildBoost > 0) this.treeBuildDrive = Math.max(this.treeBuildDrive, Math.min(2.8, buildBoost));
    if (Math.abs(circleRate) > 0.15) {
      // Halo spin tracks the exact mirrored screen rotation direction & speed of the circling finger
      this.haloRate = clamp(-circleRate * TAU * 0.9, -12, 12);
    }
    if (wagTick && this.stage >= 4 && this.lightsProgress < 1) {
      this.lightsKick += 0.19;
      // Visible golden wand spark sweeping across the tier currently being lit
      const activeH = clamp(1 - this.lightsProgress, 0.08, 0.92);
      const r = envelopeAt(activeH) * 1.1;
      const side = (Math.random() - 0.5) * 1.2;
      const wp = this.project(side * r, TREE_BASE_Y + activeH * TREE_SPAN, r * 0.7);
      this.spawnBurst(wp.x, wp.y, 10, [255, 232, 150], [255, 130, 170]);
    }
    this.handCount = handCount;
    if (handCount > 0) {
      this.handX = handX;
      this.handY = handY;
      // Moving/waving near the tree boosts the running reindeer's joyful gallop
      const motionBurst = Math.abs(spin) * 0.25 + (wind !== null ? Math.abs(wind) * 0.35 : 0);
      if (motionBurst > 0.15) this.reindeerPaceBoost = Math.min(1.6, this.reindeerPaceBoost + motionBurst * 0.45);
    }
    this.tipX = tipX;
    this.tipY = tipY;
    this.openness = openness;
    this.pinchCharge = pinchCharge;
    this.starIgnited = starIgnited;
    this.fistCharge = fistCharge;
    this.heartCharge = heartCharge;
    this.wishCharge = wishCharge;
    this.snowScatter = snowScatter;
    this.activeHold = activeHold;
    // Pinching after the top star is lit makes the star flare warmly
    if (this.stage >= 3 && pinchCharge > 0.75) {
      this.starPulse = Math.max(this.starPulse, (pinchCharge - 0.75) * 2.2);
    }
  }

  // 0..1 music energy (bass) from the audio engine
  setAudioLevel(level) {
    this.beatTarget = clamp(level || 0, 0, 1);
  }

  setPaused(paused) {
    this.paused = paused;
  }

  // ---- layout & geometry ----

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(200, Math.round(rect.width * dpr));
    const H = Math.max(200, Math.round(rect.height * dpr));
    if (W === this.W && H === this.H) return;

    this.W = W;
    this.H = H;
    this.dpr = dpr;
    this.canvas.width = W;
    this.canvas.height = H;

    // Whole-pixel cells keep every glyph crisp; ~118 columns across regardless of size
    this.cellW = clamp(Math.round(W / TARGET_COLS), 5, 16);
    this.cellH = Math.round(this.cellW * CELL_ASPECT);
    this.cols = Math.ceil(W / this.cellW);
    this.rows = Math.ceil(H / this.cellH);
    this.originX = Math.floor((W - this.cols * this.cellW) / 2);
    this.originY = Math.floor((H - this.rows * this.cellH) / 2);

    this.U = Math.min(H * 0.44, W * 0.62);
    this.groundY = H * 0.8;
    this.centerX = W / 2;

    const total = this.cols * this.rows;
    this.zBuf = new Float32Array(total);
    this.cells = new Uint8ClampedArray(total * 4);
    this.aux = new Uint8ClampedArray(total * 2);
    this.frameData.cells = this.cells;
    this.frameData.aux = this.aux;

    this.renderer.resize({
      W,
      H,
      cols: this.cols,
      rows: this.rows,
      cellW: this.cellW,
      cellH: this.cellH,
      originX: this.originX,
      originY: this.originY,
      scale: this.cellW / 4.5
    });

    this.buildGeometry();
    this.buildReindeer();
  }

  buildGeometry() {
    const rnd = mulberry32(20261225);
    const unitCols = this.U / this.cellW;
    const unitRows = this.U / this.cellH;
    const arcDensity = Math.max(60, unitCols * 1.6);

    // Tree surface voxels
    this.treeVoxels = [];
    const heightSamples = Math.max(90, Math.ceil(TREE_SPAN * unitRows * 1.8));
    for (let yi = 0; yi < heightSamples; yi++) {
      const h = yi / (heightSamples - 1);
      const tier = tierIndex(h);
      const frac = tierFracOf(h);
      const baseR = envelopeAt(h) * flareOf(frac);
      const n = Math.max(12, Math.ceil(TAU * baseR * 1.12 * arcDensity));
      for (let ci = 0; ci < n; ci++) {
        const theta = (ci / n) * TAU + yi * 0.37;
        const seed = rnd();
        const r = baseR * lobeOf(theta, tier, frac) * (1 + (seed - 0.5) * 0.05);
        this.treeVoxels.push({
          h,
          y: TREE_BASE_Y + h * TREE_SPAN + droopOf(theta, tier, frac),
          r,
          theta,
          frac,
          tier,
          seed,
          ao: 0.34 + 0.66 * Math.pow(frac, 0.75),
          tip: frac > 0.86,
          // snow settles on the upper side of each drooping skirt
          snowT: frac > 0.68 && frac < 0.97 ? rnd() : 9,
          bulb: -1,
          bulbW: 0
        });
      }
    }

    // Festoons: one swagged strand of lights per tier, hung just above each skirt edge
    this.bulbs = [];
    this.beads = [];
    let colorIdx = 0;
    for (let t = 0; t < TIERS; t++) {
      const frac0 = 0.8;
      const h0 = (t + 1 - frac0) / TIERS;
      if (h0 > 0.9) continue;
      const swags = 5 + Math.round((TIERS - t) * 0.9);
      const sag = 0.026 + 0.014 * (1 - t / TIERS);
      const phase = t * 0.83;
      const envR = envelopeAt(h0) * flareOf(frac0);
      const nBeads = Math.ceil(TAU * envR * arcDensity * 1.4);
      const nBulbs = Math.max(6, Math.round(envR * 34));

      const strandPoint = (u) => {
        const theta = u * TAU + phase;
        const sw = (u * swags) % 1;
        const drop = sag * Math.sin(Math.PI * sw);
        const h = h0 - drop / TREE_SPAN;
        const frac = tierFracOf(h);
        const r = surfaceRadius(h, theta) * 1.035 + 0.012;
        return { u, theta, h, r, y: TREE_BASE_Y + h * TREE_SPAN + droopOf(theta, t, frac) + 0.004, tier: t };
      };

      for (let i = 0; i < nBeads; i++) this.beads.push(strandPoint(i / nBeads));
      for (let k = 0; k < nBulbs; k++) {
        const p = strandPoint((k + 0.5) / nBulbs);
        p.color = BULB_COLORS[colorIdx++ % BULB_COLORS.length];
        p.phase = rnd() * TAU;
        p.speed = 0.7 + rnd() * 1.4;
        p.level = 0;
        this.bulbs.push(p);
      }
    }

    // Each needle remembers its nearest bulb (the whole tree rotates rigidly, so this is static)
    const bx = this.bulbs.map((b) => Math.cos(b.theta) * b.r);
    const bz = this.bulbs.map((b) => Math.sin(b.theta) * b.r);
    const by = this.bulbs.map((b) => b.y);
    const SIGMA2 = 0.055 * 0.055;
    for (const v of this.treeVoxels) {
      const vx = Math.cos(v.theta) * v.r;
      const vz = Math.sin(v.theta) * v.r;
      let best = -1;
      let bestD = 0.04;
      for (let i = 0; i < this.bulbs.length; i++) {
        const dy = by[i] - v.y;
        if (dy > 0.2 || dy < -0.2) continue;
        const d = (bx[i] - vx) ** 2 + dy * dy + (bz[i] - vz) ** 2;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      if (best >= 0) {
        v.bulb = best;
        v.bulbW = Math.exp(-bestD / SIGMA2);
      }
    }
    this.packVoxels();

    // Baubles
    this.ornaments = [];
    for (let t = 0; t < TIERS; t++) {
      const count = t < 2 ? 6 : t < 5 ? 5 : 3;
      for (let k = 0; k < count; k++) {
        const frac = 0.5 + rnd() * 0.3;
        const h = (t + 1 - frac) / TIERS;
        if (h > 0.9) continue;
        const theta = ((k + rnd() * 0.6) / count) * TAU + t * 0.9;
        this.ornaments.push({
          h,
          y: TREE_BASE_Y + h * TREE_SPAN - 0.012,
          r: surfaceRadius(h, theta) * 1.03,
          theta,
          color: BAUBLE_COLORS[Math.floor(rnd() * BAUBLE_COLORS.length)],
          seed: rnd()
        });
      }
    }

    // Floor rings: dashed champagne ellipses, every third ring a fine dotted guide
    this.ringSegments = [];
    const radii = [0.24, 0.36, 0.5, 0.65, 0.82, 1.02, 1.24, 1.5];
    radii.forEach((radius, rIdx) => {
      const fine = rIdx % 3 === 2;
      const speed = (rIdx % 2 ? -1 : 1) * (0.26 / (1 + rIdx * 0.35));
      const arcCount = 5 + rIdx * 2;
      for (let a = 0; a < arcCount; a++) {
        const start = (a / arcCount) * TAU + rnd() * 0.4;
        const span = (TAU / arcCount) * (fine ? 0.85 : 0.42 + rnd() * 0.35);
        const n = Math.max(6, Math.ceil(span * radius * arcDensity * 1.15));
        for (let s = 0; s < n; s++) {
          const f = s / n;
          this.ringSegments.push({
            radius,
            rIdx,
            theta: start + f * span,
            speed,
            fine,
            glyph: fine ? GL.mid : f < 0.08 || f > 0.92 ? GL.mid : GL.minus,
            tone: (fine ? 0.55 : 0.85 + 0.15 * Math.sin(s * 0.5 + rIdx)) * (1 - rIdx * 0.07)
          });
        }
      }
    });

    // Light snow dusting on the ground (kept subtle so the golden rings & gifts stay sharp)
    this.groundSnow = [];
    const nGround = Math.round(unitCols * unitRows * 0.22);
    for (let i = 0; i < nGround; i++) {
      const rr = Math.sqrt(rnd()) * 1.45;
      const a = rnd() * TAU;
      const x = Math.cos(a) * rr;
      const z = Math.sin(a) * rr * 0.9 + 0.05;
      if (Math.hypot(x, z) < 0.12) continue;
      this.groundSnow.push({
        x,
        z,
        t: rnd(),
        glyph: rnd() < 0.65 ? GL.period : GL.mid,
        tone: 0.24 + rnd() * 0.26
      });
    }
  }

  // Structure-of-arrays copy of the voxels for the per-frame hot loop. Voxels are generated
  // bottom-up, so the loop can stop at the first one above the current build height.
  packVoxels() {
    const vs = this.treeVoxels;
    const n = vs.length;
    const V = {
      n,
      h: new Float32Array(n),
      y: new Float32Array(n),
      r: new Float32Array(n),
      cos: new Float32Array(n),
      sin: new Float32Array(n),
      theta: new Float32Array(n),
      ao: new Float32Array(n),
      seed: new Float32Array(n),
      tip: new Uint8Array(n),
      snowT: new Float32Array(n),
      bulb: new Int16Array(n),
      bulbW: new Float32Array(n)
    };
    for (let i = 0; i < n; i++) {
      const v = vs[i];
      V.h[i] = v.h;
      V.y[i] = v.y;
      V.r[i] = v.r;
      V.cos[i] = Math.cos(v.theta);
      V.sin[i] = Math.sin(v.theta);
      V.theta[i] = v.theta;
      V.ao[i] = v.ao;
      V.seed[i] = v.seed;
      V.tip[i] = v.tip ? 1 : 0;
      V.snowT[i] = v.snowT;
      V.bulb[i] = v.bulb;
      V.bulbW[i] = v.bulbW;
    }
    this.vox = V;
  }

  buildReindeer() {
    const treeRows = (TREE_SPAN * this.U) / this.cellH;
    const HR = Math.max(16, Math.round(treeRows * 0.34));
    const upr = 100 / HR;
    const upc = upr / CELL_ASPECT;
    const WC = Math.ceil(80 / upc);
    const dilate = upc * 0.45;

    this.reindeerFrames = [];
    for (let f = 0; f < REINDEER_FRAMES; f++) {
      const phase = (f / REINDEER_FRAMES) * TAU;
      const rnd = mulberry32(1225);
      const cells = [];
      for (let r = 0; r < HR; r++) {
        for (let c = 0; c < WC; c++) {
          const d = reindeerSdf((c + 0.5) * upc, (r + 0.5) * upr, phase);
          if (d < dilate) {
            cells.push({
              dc: c - Math.floor(WC / 2),
              dr: r - Math.floor(HR / 2),
              edge: d > -upc * 1.1,
              antler: r < HR * 0.25,
              nd: Math.hypot((c - WC / 2) / WC, (r - HR / 2) / HR),
              seed: rnd()
            });
          }
        }
      }
      this.reindeerFrames.push(cells);
    }
  }

  seedSnow(prefill) {
    const rnd = Math.random;
    this.snowflakes = [];
    // Gentle, poetic snowfall (~125 fine flakes matching reference video, never obscuring the tree)
    for (let i = 0; i < 125; i++) {
      const depth = 0.25 + rnd() * 0.75;
      const big = depth > 0.982;
      this.snowflakes.push({
        x: rnd(),
        y: prefill ? rnd() : -0.02 - rnd() * 1.15,
        speedY: big ? 0.13 + rnd() * 0.04 : 0.038 + depth * 0.105,
        drift: rnd() * TAU,
        depth,
        big,
        glyph: depth > 0.84 ? SNOW_GLYPHS[0] : depth > 0.64 ? SNOW_GLYPHS[1 + (rnd() < 0.65 ? 1 : 0)] : SNOW_GLYPHS[3]
      });
    }
  }

  // ---- projection / buffers ----

  project(x, y, z) {
    const ry = y * this.cosP - z * this.sinP;
    const rz = y * this.sinP + z * this.cosP;
    const persp = CAM / Math.max(0.5, CAM - rz * 0.62);
    const P = this._p;
    P.x = this.centerX + (x + this.camOffsetX) * this.U * persp;
    P.y = this.groundY - ry * this.U * persp;
    P.col = Math.floor((P.x - this.originX) / this.cellW);
    P.row = Math.floor((P.y - this.originY) / this.cellH);
    P.depth = rz + 10;
    P.persp = persp;
    return P;
  }

  colOf(x) {
    return Math.floor((x - this.originX) / this.cellW);
  }

  rowOf(y) {
    return Math.floor((y - this.originY) / this.cellH);
  }

  // Writes one cell if it is nearer than what is there. Returns the cell index or -1.
  plot(col, row, depth, glyph, r, g, b, glow = 0, back = 0) {
    if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return -1;
    const idx = row * this.cols + col;
    if (depth < this.zBuf[idx]) return -1;
    this.zBuf[idx] = depth;
    const c4 = idx * 4;
    const cells = this.cells;
    cells[c4] = r;
    cells[c4 + 1] = g;
    cells[c4 + 2] = b;
    cells[c4 + 3] = glyph;
    const a2 = idx * 2;
    this.aux[a2] = glow * 255;
    this.aux[a2 + 1] = back * 255;
    return idx;
  }

  // Additive light sprite (device px; colour in linear light, may exceed 1)
  sprite(x, y, radius, kind, r, g, b, rot = 0) {
    if (this.spriteCount >= MAX_SPRITES) return;
    const o = this.spriteCount++ * SPRITE_FLOATS;
    const s = this.sprites;
    s[o] = x;
    s[o + 1] = y;
    s[o + 2] = radius;
    s[o + 3] = kind;
    s[o + 4] = r;
    s[o + 5] = g;
    s[o + 6] = b;
    s[o + 7] = rot;
  }

  // Sprite that only appears if the cell it belongs to survives the depth test
  pendSprite(idx, x, y, radius, kind, r, g, b) {
    if (idx < 0 || this.pendingCount >= MAX_PENDING) return;
    const i = this.pendingCount++;
    this.pendIdx[i] = idx;
    this.pendDepth[i] = this.zBuf[idx];
    const o = i * SPRITE_FLOATS;
    const d = this.pendData;
    d[o] = x;
    d[o + 1] = y;
    d[o + 2] = radius;
    d[o + 3] = kind;
    d[o + 4] = r;
    d[o + 5] = g;
    d[o + 6] = b;
    d[o + 7] = 0;
  }

  resolvePending() {
    const d = this.pendData;
    for (let i = 0; i < this.pendingCount; i++) {
      if (this.zBuf[this.pendIdx[i]] !== this.pendDepth[i]) continue;
      const o = i * SPRITE_FLOATS;
      this.sprite(d[o], d[o + 1], d[o + 2], d[o + 3], d[o + 4], d[o + 5], d[o + 6]);
    }
    this.pendingCount = 0;
  }

  spawnBurst(x, y, count, colorA, colorB) {
    const U = this.U;
    for (let i = 0; i < count; i++) {
      const ang = (TAU * i) / count + Math.random() * 0.35;
      const spd = (0.06 + Math.random() * 0.26) * U;
      this.sparkles.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 0.05 * U,
        g: 0.3 * U,
        life: 1,
        decay: 0.8 + Math.random() * 0.7,
        c: i % 2 === 0 ? colorA : colorB,
        glyph: i % 3 === 0 ? GL.spark : i % 3 === 1 ? GL.star : GL.mid,
        lit: i % 4 === 0
      });
    }
  }

  spawnRiser(x, y, color) {
    const U = this.U;
    this.sparkles.push({
      x: x + (Math.random() - 0.5) * 0.02 * U,
      y,
      vx: (Math.random() - 0.5) * 0.03 * U,
      vy: -(0.05 + Math.random() * 0.07) * U,
      g: -0.01 * U,
      life: 1,
      decay: 0.9 + Math.random() * 0.6,
      c: color,
      glyph: Math.random() < 0.3 ? GL.spark : GL.mid,
      lit: false
    });
  }

  // Sky lanterns lift off along the horizon, mostly to the left and right of the tree so the
  // middle of the picture (tree + blessing text) stays calm
  launchLantern(L, delay) {
    const r = Math.random();
    L.x = L.side < 0 ? 0.04 + r * 0.2 : 0.76 + r * 0.2;
    L.y = 0.69 + Math.random() * 0.05;
    L.size = 0.45 + Math.random() * 0.75;
    L.speed = 0.022 + L.size * 0.028;
    L.sway = Math.random() * TAU;
    L.age = 0;
    L.delay = delay;
  }

  // Fingertip mapped onto a plane just in front of the tree
  wandPoint() {
    return this.project((this.sTipX - 0.5) * 0.92, TREE_BASE_Y + clamp(1 - this.sTipY, 0.06, 0.96) * TREE_SPAN, 0.52);
  }

  // ---- simulation ----

  update(rawDt) {
    if (this.paused) return;
    const dt = Math.min(rawDt, 0.05);
    this.time += dt;

    const baseSpin = this.reduceMotion ? 0.1 : 0.28;
    this.spinVelocity += (baseSpin + this.handSpin - this.spinVelocity) * Math.min(1, dt * 4);
    this.handSpin *= Math.pow(0.12, dt);
    this.treeYaw += this.spinVelocity * dt;

    this.snowWind += (this.windTarget - this.snowWind) * Math.min(1, dt * 4.2);
    this.windTarget += (0.24 - this.windTarget) * Math.min(1, dt * 0.65);

    // Subtle 3D hand-coupled camera parallax so the tree responds tangibly to hand presence
    const targetHX = this.handCount > 0 ? this.handX : 0.5;
    const targetHY = this.handCount > 0 ? this.handY : 0.5;
    this.smoothHandX += (targetHX - this.smoothHandX) * Math.min(1, dt * 3.5);
    this.smoothHandY += (targetHY - this.smoothHandY) * Math.min(1, dt * 3.5);
    const parallaxScale = this.reduceMotion ? 0 : 1;
    this.camOffsetX = (this.smoothHandX - 0.5) * 0.055 * parallaxScale;
    this.camPitch = PITCH + (this.smoothHandY - 0.5) * 0.045 * parallaxScale;
    this.cosP = Math.cos(this.camPitch);
    this.sinP = Math.sin(this.camPitch);

    // Followers of the raw signals: quick attack, slower release, and a lost hand fades to rest
    const present = this.handCount > 0;
    const kUp = 1 - Math.exp(-dt * 11);
    const kDown = 1 - Math.exp(-dt * 4.5);
    // Progress uses a gentler attack than presence signals, so a brief noisy jump cannot fill the picture.
    const kHoldUp = 1 - Math.exp(-dt * 7);
    this.sPresence = follow(this.sPresence, present ? 1 : 0, kUp, kDown);
    this.sOpen = follow(this.sOpen, present ? this.openness : 0, kUp, kDown);
    this.sFist = follow(this.sFist, present ? this.fistCharge : 0, kUp, kDown);
    this.sPinch = follow(this.sPinch, present ? this.pinchCharge : 0, kUp, kDown);
    this.sHeart = follow(this.sHeart, present ? this.heartCharge : 0, kUp, kDown);
    this.sWish = follow(this.sWish, present ? this.wishCharge : 0, kUp, kDown);
    this.sHold = follow(this.sHold, present ? this.activeHold : 0, kHoldUp, kDown);
    this.sScatter = follow(this.sScatter, present && this.snowScatter ? 1 : 0, kDown, kDown);

    // sHold is the single display-frame progress source for both the UI and the picture. Applying
    // it directly avoids a second follower (and therefore a second lag) while preserving motion.
    if (this.stage === 1) this.treeBuild = Math.max(this.treeBuild, this.sHold);
    else if (this.stage === 3) this.lightsProgress = Math.max(this.lightsProgress, this.sHold);
    else if (this.stage === 4) this.giftsProgress = Math.max(this.giftsProgress, this.sHold);
    else if (this.stage === 5) this.reindeerProgress = Math.max(this.reindeerProgress, this.sHold);
    else if (this.stage === 6 && this.sHold > 0.02) {
      if (!this.snowActive) this.seedSnow(true);
      this.snowActive = true;
      this.snowCover = Math.max(this.snowCover, this.sHold * 0.2);
    }

    if (present) {
      if (this.sPresence < 0.08) {
        // A hand that just appeared starts where it is instead of sliding in from the old spot
        this.lightX = this.handX;
        this.lightY = this.handY;
      } else {
        const kPos = 1 - Math.exp(-dt * 9);
        this.lightX += (this.handX - this.lightX) * kPos;
        this.lightY += (this.handY - this.lightY) * kPos;
      }
    }
    const hasTip = present && this.tipX !== null && this.tipY !== null;
    if (hasTip) {
      if (this.sTip < 0.08) {
        this.sTipX = this.tipX;
        this.sTipY = this.tipY;
        this.tipSpeed = 0;
      } else {
        const kTip = 1 - Math.exp(-dt * 16);
        const mx = (this.tipX - this.sTipX) * kTip;
        const my = (this.tipY - this.sTipY) * kTip;
        this.sTipX += mx;
        this.sTipY += my;
        this.tipSpeed += (Math.hypot(mx, my) / Math.max(dt, 0.004) - this.tipSpeed) * kUp;
      }
    } else {
      this.tipSpeed *= 1 - kDown;
    }
    this.sTip = follow(this.sTip, hasTip ? 1 : 0, kUp, kDown);

    // Prayer build-up follows the hold; after the wish it settles into a soft afterglow that an
    // open palm (or praying again) brightens
    const glowTarget =
      this.stage === 7 ? this.sWish : this.stage >= 8 ? Math.max(this.sWish, 0.14 + 0.5 * this.sOpen) : 0;
    this.wishGlow += (glowTarget - this.wishGlow) * (1 - Math.exp(-dt * (glowTarget > this.wishGlow ? 7 : 1.3)));
    const calm = this.reduceMotion ? 0.4 : 1;
    this.wishPhase += dt * (0.15 + 0.4 * this.wishGlow) * calm;
    this.seedSpin += dt * (0.9 + this.sFist * 3.8) * calm;
    this.seedPulse += dt * (2.2 + this.sFist * 4.5);
    this.chargeSpin += dt * (1.8 + 3.2 * Math.max(this.sPinch, this.sHeart, this.sWish)) * calm;

    // The moving fingertip sheds a few sparks, so wagging / circling visibly stirs the air
    if (!this.reduceMotion && this.sTip > 0.5 && this.stage >= 1 && this.stage <= 4 && this.tipSpeed > 0.25) {
      if (Math.random() < dt * Math.min(26, this.tipSpeed * 14)) {
        const wp = this.wandPoint();
        this.spawnRiser(wp.x, wp.y, Math.random() < 0.6 ? [255, 232, 150] : [255, 250, 226]);
      }
    }

    this.haloAngle += this.haloRate * dt;
    this.haloRate += (-3.4 - this.haloRate) * Math.min(1, dt * 1.8);
    this.starPulse = Math.max(0, this.starPulse - dt * 1.6);
    this.reindeerPaceBoost = Math.max(0, this.reindeerPaceBoost - dt * 1.2);

    this.beat += (this.beatTarget - this.beat) * Math.min(1, dt * (this.beatTarget > this.beat ? 30 : 6));
    this.flash = Math.max(0, this.flash - dt * 0.3);

    const auroraTarget = this.stage >= 7 ? 0.85 : this.stage >= 3 ? 0.45 : this.stage >= 1 ? 0.18 : 0.06;
    this.aurora += (auroraTarget - this.aurora) * Math.min(1, dt * 0.6);

    if (this.stage >= 1) {
      if (this.meteorProgress < 1) {
        this.meteorProgress = Math.min(1, this.meteorProgress + dt * 2.4);
        if (this.meteorProgress >= 1) {
          const p = this.project(0, 0, 0);
          this.spawnBurst(p.x, p.y, 26, [245, 236, 188], [210, 215, 228]);
          if (!this.reduceMotion) this.flash = Math.max(this.flash, 0.035);
        }
      } else {
        this.ringExpand = Math.min(1, this.ringExpand + dt * 1.2);
        this.shockwaveProgress = Math.min(1, this.shockwaveProgress + dt * 0.9);
      }
    }

    if (this.stage >= 2 && this.treeBuild < 1) {
      // When gesture-driven, circling your finger directly accelerates the weave (gentle assist prevents soft-lock)
      const baseBuild = this.gestureDriven ? 0.11 : 0.24;
      const driveMult = this.gestureDriven ? 0.44 : 0.3;
      this.treeBuild = Math.min(1, this.treeBuild + dt * (baseBuild + this.treeBuildDrive * driveMult));
      this.treeBuildDrive *= Math.pow(0.12, dt);
      const sparkRate = 18 + this.treeBuildDrive * 24;
      if (Math.random() < dt * sparkRate) {
        const h = this.treeBuild;
        const ang = Math.random() * Math.PI;
        const r = envelopeAt(h) * 1.1 + 0.05;
        const p = this.project(Math.cos(ang) * r, TREE_BASE_Y + h * TREE_SPAN + 0.02, Math.sin(ang) * r);
        this.spawnRiser(p.x, p.y, lutAt(HALO_LUT, Math.random()));
      }
    }

    // Smoothly track the ignited star core (Stage 2 pinch lights the core; Stage 3 blooms full beams!)
    const coreTarget = this.stage >= 3 ? 1 : this.stage === 2 ? this.starIgnited : 0;
    this.starCoreLit += (coreTarget - this.starCoreLit) * Math.min(1, dt * (coreTarget > this.starCoreLit ? 9 : 4.5));

    if (this.stage >= 3) {
      if (this.starPreSparkle < 1) this.starPreSparkle = Math.min(1, this.starPreSparkle + dt * 1.85);
      else if (this.starBloom < 1) this.starBloom = Math.min(1, this.starBloom + dt * 1.65);
    }

    if (this.stage >= 4 && this.lightsProgress < 1) {
      // When gesture-driven, every finger wag wraps another stretch of the festoons downward
      const kick = Math.min(this.lightsKick, dt * 1.15);
      this.lightsKick -= kick;
      const baseLights = this.gestureDriven ? 0.095 : 0.21;
      this.lightsProgress = Math.min(1, this.lightsProgress + dt * baseLights + kick);
    } else {
      this.lightsKick = 0;
    }

    if (this.stage >= 5 && this.giftsProgress < 1) this.giftsProgress = Math.min(1, this.giftsProgress + dt * 0.8);
    if (this.stage >= 6) {
      if (this.reindeerProgress < 1) this.reindeerProgress = Math.min(1, this.reindeerProgress + dt * 0.95);
      // Gallop continuously and bound in a 3D circular track around the tree; hand motion boosts pace
      const paceFactor = 1 + this.reindeerPaceBoost * 0.55;
      const strideSpeed = (this.reduceMotion ? 3.2 : 8.4) * paceFactor;
      this.reindeerStride = (this.reindeerStride + dt * strideSpeed) % TAU;
      if (!this.reduceMotion && this.reindeerProgress > 0.35) {
        const runBlend = clamp((this.reindeerProgress - 0.35) / 0.65, 0, 1);
        this.reindeerOrbit = (this.reindeerOrbit + dt * 0.8 * paceFactor * runBlend) % TAU;
        if (Math.random() < dt * (20 + this.reindeerPaceBoost * 16) * runBlend) {
          const R = 0.56;
          const rx = -Math.cos(this.reindeerOrbit) * R;
          const rz = Math.sin(this.reindeerOrbit) * R;
          const altOffset = (0.5 - this.smoothHandY) * 0.16;
          const ry = TREE_BASE_Y + TREE_SPAN * 0.42 + altOffset + 0.03 * Math.sin(this.reindeerStride) + 0.04 * Math.sin(this.reindeerOrbit * 2);
          const dir = rz >= 0 ? 1 : -1;
          const hp = this.project(rx - dir * 0.1, ry - 0.06, rz);
          const U = this.U;
          this.sparkles.push({
            x: hp.x + (Math.random() - 0.5) * 0.03 * U,
            y: hp.y + (Math.random() - 0.5) * 0.03 * U,
            vx: -dir * (0.06 + Math.random() * 0.08) * U,
            vy: (0.01 - Math.random() * 0.04) * U,
            g: 0.04 * U,
            life: 0.85,
            decay: 1.3 + Math.random() * 0.7,
            c: Math.random() < 0.5 ? [255, 248, 224] : [255, 218, 138],
            glyph: Math.random() < 0.35 ? GL.spark : GL.mid,
            lit: false
          });
        }
      }
    }

    if (this.stage >= 8) {
      this.wishProgress = Math.min(1, this.wishProgress + dt * 0.7);
      if (this.wishComet < 1) {
        this.wishComet = Math.min(1, this.wishComet + dt * 0.72);
      }
      this.wishRing = Math.max(0, this.wishRing - dt * 0.85);
      // The comet sheds a short trail of embers
      if (!this.reduceMotion && this.wishComet < 0.97 && Math.random() < dt * 34) {
        const c = this.wishComet;
        const U = this.U;
        this.sparkles.push({
          x: this.W * (0.06 + c * 0.88) + (Math.random() - 0.5) * 0.02 * U,
          y: this.H * (0.19 - Math.sin(c * Math.PI) * 0.1) + (Math.random() - 0.5) * 0.02 * U,
          vx: -(0.02 + Math.random() * 0.06) * U,
          vy: (Math.random() - 0.3) * 0.04 * U,
          g: 0.05 * U,
          life: 0.9,
          decay: 1.5 + Math.random() * 0.9,
          c: Math.random() < 0.5 ? [255, 246, 214] : [255, 214, 120],
          glyph: Math.random() < 0.3 ? GL.spark : GL.mid,
          lit: false
        });
      }
      // A few stray embers still rise from the snow (kept sparse: the lanterns carry the scene)
      if (!this.reduceMotion && Math.random() < dt * 2.2) {
        const lx = this.centerX + (Math.random() - 0.5) * this.W * 0.8;
        const ly = this.groundY - Math.random() * this.H * 0.12;
        this.spawnRiser(lx, ly, Math.random() < 0.65 ? [255, 224, 134] : [255, 246, 214]);
      }
      // Sky lanterns: the hand's position leans their drift, the wind carries them a little
      const steer = (this.smoothHandX - 0.5) * this.sPresence * 0.07 + (this.snowWind - 0.22) * 0.02;
      for (const L of this.lanterns) {
        if (L.delay > 0) {
          L.delay -= dt;
          continue;
        }
        L.age += dt;
        L.y -= L.speed * dt * calm;
        L.x += (steer * (0.5 + 0.5 * L.size) + Math.sin(this.time * 0.55 + L.sway) * 0.007) * dt * calm;
        if (L.y < -0.05 || L.x < -0.04 || L.x > 1.04) this.launchLantern(L, Math.random() * 1.5);
      }
    }

    if (this.snowActive) {
      // Gentle snow accumulation cap so pine foliage stays lush green
      this.snowCover = Math.min(0.65, this.snowCover + dt / 22);
      // The snowfall holds its breath while a wish is being made
      const speed = (this.reduceMotion ? 0.5 : 1) * (1 - 0.72 * this.sWish);
      for (const s of this.snowflakes) {
        s.y += s.speedY * dt * speed;
        s.x += (this.snowWind * 0.15 * s.depth + Math.sin(this.time * 1.2 + s.drift) * 0.015) * dt * speed;
        if (s.y > 1.04) {
          s.y = -0.03 - Math.random() * 0.08;
          // When palm-down scattering, gently bias freshly spawned flakes near the hand's horizontal column!
          s.x = this.snowScatter && Math.random() < 0.45
            ? clamp(this.smoothHandX + (Math.random() - 0.5) * 0.34, 0, 1)
            : Math.random();
        }
        if (s.x > 1.04) s.x -= 1.08;
        if (s.x < -0.04) s.x += 1.08;
      }
    }

    for (let i = this.sparkles.length - 1; i >= 0; i--) {
      const p = this.sparkles[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += p.g * dt;
      p.vx *= Math.pow(0.6, dt);
      p.life -= p.decay * dt;
      if (p.life <= 0) this.sparkles.splice(i, 1);
    }
  }

  // How much of tier t's festoon is lit (0..1); the top tier lights first
  tierLit(t) {
    return clamp(this.lightsProgress * (TIERS + 0.6) - (TIERS - 1 - t), 0, 1);
  }

  updateBulbs() {
    const t = this.time;
    const full = this.lightsProgress >= 1;
    const dark = this.lightsProgress <= 0;
    // Stage 3: wagging a finger makes the top strands glimmer before they are lit for good
    const preview = this.stage === 3 && dark && this.treeBuild >= 1 ? this.sHold : 0;
    this.lightsPreview = preview;
    const warm = (1 + 0.3 * this.beat) * (1 + 0.3 * this.wishGlow);
    // Lights near the hand swell (hand position mapped onto the plane of the tree)
    const pres = this.sPresence;
    const yaw = this.treeYaw;
    const wx = (this.lightX * this.W - this.centerX) / (this.U * 1.05) - this.camOffsetX;
    const wy = (this.groundY - this.lightY * this.H) / (this.U * 1.05);
    for (const b of this.bulbs) {
      let on;
      if (dark) {
        on =
          preview > 0.02 && b.tier >= TIERS - 2
            ? clamp((preview * 1.7 - (TIERS - 1 - b.tier) * 0.7 - b.u) * 5, 0, 1) * 0.6
            : 0;
      } else {
        on = clamp((this.tierLit(b.tier) - b.u) * 10, 0, 1);
      }
      if (on <= 0) {
        b.level = 0;
        continue;
      }
      // Slow independent twinkle (well under 3 flashes/s), a gentle chase once fully lit, music pulse
      let tw = 0.8 + 0.2 * Math.sin(t * b.speed + b.phase);
      if (full && !this.reduceMotion) tw *= 0.86 + 0.14 * Math.sin(b.u * TAU * 3 - t * 1.4 + b.tier);
      let level = on * tw * warm;
      if (pres > 0.02) {
        const th = b.theta + yaw;
        if (Math.sin(th) > -0.15) {
          const dx = Math.cos(th) * b.r - wx;
          const dy = b.y - wy;
          level *= 1 + 0.95 * pres * Math.exp(-(dx * dx + dy * dy) * 26);
        }
      }
      b.level = level;
    }
  }

  // ---- rendering ----

  render() {
    this.zBuf.fill(-1e9);
    this.cells.fill(0);
    this.aux.fill(0);
    this.spriteCount = 0;
    this.pendingCount = 0;
    this.updateBulbs();

    this.drawSeed();
    this.drawMeteor();
    this.drawShockwave();
    this.drawRings();
    this.drawGroundSnow();
    this.drawTrunk();
    this.drawTree();
    this.drawGarland();
    this.drawOrnaments();
    this.drawHalo();
    this.drawStar();
    this.drawGifts();
    this.drawReindeer();
    this.drawHandPresence();
    this.drawWish();
    this.drawSnow();
    this.drawSparkles();
    this.resolvePending();

    const fd = this.frameData;
    const star = this.project(0, STAR_Y, 0);
    fd.spriteCount = this.spriteCount;
    fd.time = this.time;
    fd.groundY = this.groundY;
    fd.centerX = this.centerX;
    fd.unit = this.U;
    fd.floorGlow = easeOutCubic(this.ringExpand) * (0.55 + 0.45 * this.lightsProgress) * (1 + 0.55 * this.wishGlow);
    fd.aurora = this.aurora;
    fd.snow = this.snowCover;
    fd.flash = this.flash;
    fd.beat = this.beat;
    fd.starX = star.x;
    fd.starY = star.y;
    fd.starLight = (this.stage >= 3 ? easeOutCubic(this.starBloom) : this.starCoreLit * 0.28) * (1 + 0.7 * this.wishGlow);
    this.renderer.render(fd);
  }

  drawSeed() {
    if (this.stage !== 0) return;
    const t = this.time;
    const p = this.project(0, 0, 0);
    // A held fist compresses & supercharges the seed; an open palm lets its motes breathe outward
    const charge = this.sFist;
    const open = this.sOpen * (1 - charge);
    const pulse = 0.5 + 0.5 * Math.sin(this.seedPulse);
    const x = p.x;
    const y = p.y;
    const orbitR = 0.095 * (1 - charge * 0.45) * (1 + open * 0.6);
    const lift = Math.max(pulse, charge);
    const seen = 0.1 * this.sPresence;
    this.plot(p.col, p.row, 20, charge > 0.5 ? GL.at : GL.spark, 255, 238, 196, 0.55 + 0.45 * lift);
    this.sprite(x, y, this.cellW * (3.5 + 2.5 * pulse + charge * 4.5 + open * 1.5), 0, 0.5 + 0.5 * lift + seen, 0.36 + 0.35 * lift + seen * 0.7, 0.16 + 0.14 * pulse);
    for (let k = 0; k < 3; k++) {
      const a = this.seedSpin + (k * TAU) / 3;
      const q = this.project(Math.cos(a) * orbitR, 0.01 + charge * 0.025, Math.sin(a) * orbitR);
      const v = Math.round(150 + 100 * lift);
      this.plot(q.col, q.row, q.depth + 10, charge > 0.5 ? GL.spark : GL.mid, v, v - 12, v - 45, 0.3 + charge * 0.4);
    }

    // Fist: light streams in across the ice towards the seed
    if (charge > 0.06) {
      for (let k = 0; k < 9; k++) {
        const ph = fract(this.seedSpin * 0.3 + k * 0.371);
        const rr = orbitR + (1 - ph) * (1 - ph) * 0.5;
        const a = k * 2.399 + this.seedSpin * 0.35 + ph * 1.3;
        const al = charge * Math.min(1, ph * 5);
        if (al < 0.18) continue;
        const q = this.project(Math.cos(a) * rr, 0.012, Math.sin(a) * rr);
        const c = 0.4 + 0.6 * al;
        this.plot(q.col, q.row, q.depth + 10, ph > 0.72 ? GL.spark : GL.mid, 255 * c, 230 * c, 168 * c, 0.55 * al);
      }
    }

    // Open palm held steady: the first golden ring swells out, previewing what the gesture summons
    const hold = this.sHold * (1 - charge);
    if (hold > 0.05) {
      const rr = 0.13 + 0.42 * easeOutCubic(hold);
      const nPts = 44;
      for (let k = 0; k < nPts; k++) {
        const a = (k / nPts) * TAU + t * 0.5;
        const sn = Math.sin(a);
        const v = hold * (0.5 + 0.5 * (sn + 1) * 0.5);
        if (v < 0.16) continue;
        const q = this.project(Math.cos(a) * rr, 0.004, sn * rr);
        this.plot(q.col, q.row, q.depth, k % 2 ? GL.minus : GL.mid, 232 * v, 198 * v, 128 * v, 0.3 * v);
      }
    }
  }

  drawMeteor() {
    if (this.stage < 1 || this.meteorProgress >= 1) return;
    const ground = this.project(0, 0, 0);
    const headY = this.meteorProgress * ground.y;
    const col = ground.col;
    const headRow = this.rowOf(headY);
    const tail = 22;
    for (let k = 0; k < tail; k++) {
      const r = headRow - k;
      if (r < 0) continue;
      const f = 1 - k / tail;
      const glyph = k === 0 ? GL.spark : k < 4 ? GL.bar : k < 12 ? GL.colon : GL.period;
      const v = Math.round(255 * f);
      this.plot(col, r, 25, glyph, v, v, Math.min(255, v + 20), k < 4 ? 0.9 : 0.3 * f);
    }
    this.sprite(ground.x, headY, this.cellW * 9, 1, 1.4, 1.35, 1.2, 0);
    this.sprite(ground.x, headY, this.cellW * 4, 0, 0.6, 0.6, 0.7);
  }

  drawShockwave() {
    if (this.shockwaveProgress <= 0.001 || this.shockwaveProgress >= 1) return;
    const fade = 1 - this.shockwaveProgress;
    for (let w = 0; w < 2; w++) {
      const r = this.shockwaveProgress * 1.6 - w * 0.22;
      if (r <= 0.05) continue;
      const y = 0.04 + w * 0.03 + this.shockwaveProgress * 0.06;
      const n = Math.ceil(TAU * r * 80);
      for (let s = 0; s < n; s++) {
        const a = (s / n) * TAU;
        const z = Math.sin(a) * r;
        const p = this.project(Math.cos(a) * r, y, z);
        const v = Math.round(190 * fade * (0.6 + 0.4 * ((z / r + 1) / 2)));
        this.plot(p.col, p.row, p.depth, GL.minus, v, v + 6, v + 20, 0.25 * fade);
      }
    }
  }

  drawRings() {
    if (this.ringExpand <= 0.001) return;
    const t = this.time;
    // Open palm breathes golden ring radiance & gentle expansion
    const palmBreath = 1 + this.sOpen * 0.2;
    const pulse = (1 + 0.35 * this.beat) * palmBreath * (1 + 0.3 * this.wishGlow);
    const swell = 1 + (this.sOpen - 0.5 * this.sPresence) * 0.03;
    for (const seg of this.ringSegments) {
      const e = easeOutCubic(clamp(this.ringExpand * 1.5 - seg.rIdx * 0.07, 0, 1));
      if (e <= 0.01) continue;
      const r = seg.radius * e * swell;
      const a = seg.theta + t * seg.speed;
      const z = Math.sin(a) * r;
      const p = this.project(Math.cos(a) * r, 0, z);
      const depthShade = 0.35 + 0.65 * clamp((z / 1.5 + 1) / 2, 0, 1);
      const k = seg.tone * depthShade * pulse;
      if (seg.fine) {
        this.plot(p.col, p.row, p.depth, seg.glyph, 170 * k, 164 * k, 146 * k, 0);
      } else {
        this.plot(p.col, p.row, p.depth, seg.glyph, 232 * k, 198 * k, 128 * k, 0.12 * k);
      }
    }
  }

  drawGroundSnow() {
    if (this.snowCover <= 0.001) return;
    const cover = this.snowCover;
    for (const s of this.groundSnow) {
      if (s.t > cover) continue;
      const p = this.project(s.x, 0.002, s.z);
      const fade = clamp((cover - s.t) * 6, 0, 1);
      const v = s.tone * fade;
      this.plot(p.col, p.row, p.depth - 0.05, s.glyph, 190 * v, 206 * v, 232 * v, 0);
    }
  }

  drawTrunk() {
    if (this.ringExpand <= 0.001) return;
    const e = easeOutCubic(this.ringExpand);
    const top = (TREE_BASE_Y + 0.06) * e;
    const nY = Math.max(10, Math.ceil((top * this.U) / this.cellH) * 2.4);
    for (let i = 0; i <= nY; i++) {
      const f = i / nY;
      const y = f * top;
      // Gentle root flare at the ground tapering smoothly up into the canopy
      const rad = 0.054 + 0.022 * Math.pow(1 - f, 2.2);
      for (let a = 0; a < 22; a++) {
        const ang = (a / 22) * TAU + this.treeYaw;
        const s = Math.sin(ang);
        if (s < -0.25) continue;
        const c = Math.cos(ang);
        const p = this.project(c * rad, y, s * rad);
        const keyLit = clamp(-c * 0.78 + s * 0.42 + 0.25, 0, 1);
        const lit = 0.42 + 0.68 * keyLit;
        const barkGrain = (a + i) % 3 === 0 ? GL.hash : GL.bar;
        this.plot(p.col, p.row, p.depth, barkGrain, 132 * lit, 82 * lit, 48 * lit, 0, 1);
      }
    }
  }

  drawTree() {
    if (this.treeBuild <= 0.001) return;
    const V = this.vox;
    const t = this.time;
    const build = this.treeBuild;
    const building = build < 1;
    const lightsOn = this.lightsProgress > 0 || this.lightsPreview > 0.02;
    const bulbs = this.bulbs;
    // Delicate light dusting on bough tips (keeps the rich spruce green vivid)
    const snow = this.snowCover * 0.18;
    const starK =
      this.stage >= 3
        ? (0.24 + 0.76 * easeOutCubic(this.starBloom)) * (1 + this.starPulse * 0.5 + this.wishGlow * 0.45)
        : this.starCoreLit * 0.24;
    const ramp = TREE_RAMP;
    const rampN = ramp.length;

    // rotation by yaw via angle addition (no trig per voxel)
    const cy = Math.cos(this.treeYaw);
    const sy = Math.sin(this.treeYaw);
    const cosP = this.cosP;
    const sinP = this.sinP;
    const camOffX = this.camOffsetX;
    const U = this.U;
    const cx0 = this.centerX;
    const gy = this.groundY;
    const ox = this.originX;
    const oy = this.originY;
    const invW = 1 / this.cellW;
    const invH = 1 / this.cellH;
    const cols = this.cols;
    const rows = this.rows;
    const zBuf = this.zBuf;
    const cells = this.cells;
    const aux = this.aux;

    for (let i = 0; i < V.n; i++) {
      const h = V.h[i];
      if (h > build) break;
      const s = V.sin[i] * cy + V.cos[i] * sy;
      if (s < -0.4) continue;
      const c = V.cos[i] * cy - V.sin[i] * sy;

      // projection (inlined project() with live hand parallax)
      const rad = V.r[i];
      const y = V.y[i];
      const z = s * rad;
      const ry = y * cosP - z * sinP;
      const rz = y * sinP + z * cosP;
      const k0 = (U * CAM) / (CAM - rz * 0.62);
      const col = Math.floor((cx0 + (c * rad + camOffX) * k0 - ox) * invW);
      const row = Math.floor((gy - ry * k0 - oy) * invH);
      if (col < 0 || row < 0 || col >= cols || row >= rows) continue;
      const idx = row * cols + col;
      const depth = rz + 10;
      if (depth < zBuf[idx]) continue;

      const seed = V.seed[i];
      const lam = Math.max(0, N_COS * (LX * c + LZ * s) + N_SIN * LY);
      let lum = 0.09 + lam * V.ao[i] * 0.92 + (V.tip[i] ? 0.12 * lam : 0) + (seed - 0.5) * 0.16;
      lum = lum < 0 ? 0 : lum > 1 ? 1 : lum;

      let glyph;
      let r;
      let g;
      let b;
      let glow = 0;

      if (V.snowT[i] < snow && lam > 0.2) {
        // snow caps on the sunlit upper side of the boughs
        const k = 0.55 + 0.4 * lam;
        glyph = seed > 0.5 ? GL.mid : GL.star;
        r = 206 * k;
        g = 222 * k;
        b = 244 * k;
        glow = 0.05;
      } else if (seed > 0.993 && lam > 0.5 && Math.sin(t * 1.5 + seed * 200) > 0.6) {
        // frost glints (slow twinkle, well under flash limits)
        glyph = GL.spark;
        r = 232;
        g = 255;
        b = 240;
        glow = 0.6;
      } else {
        const base = TREE_LUT[(lum * 63) | 0];
        r = base[0];
        g = base[1];
        b = base[2];

        // cool rim light along the right-hand silhouette
        const e = 1 - Math.abs(s);
        const rim = e * e * e * (c > 0 ? c : 0) * 0.55;
        r += 30 * rim;
        g += 70 * rim;
        b += 110 * rim;

        // warm light from the star on the top tiers
        if (starK > 0 && h > 0.55) {
          const sk = s + 0.3;
          const k = starK * Math.exp(-(1 - h) * 5.5) * (0.4 + 0.6 * (sk < 0 ? 0 : sk > 1 ? 1 : sk));
          r += 150 * k;
          g += 110 * k;
          b += 40 * k;
          lum += k * 0.5;
        }

        // coloured light spilled by the nearest bulb
        if (lightsOn) {
          const bi = V.bulb[i];
          if (bi >= 0) {
            const bl = bulbs[bi];
            if (bl.level > 0) {
              const k = V.bulbW[i] * bl.level;
              r += bl.color[0] * k * 0.6;
              g += bl.color[1] * k * 0.6;
              b += bl.color[2] * k * 0.6;
              lum += k * 0.45;
              glow = k * 0.18;
            }
          }
        }

        // iridescent seam at the build frontier
        if (building) {
          const edge = build - h;
          if (edge < 0.035) {
            const f = 1 - edge / 0.035;
            const hc = lutAt(HALO_LUT, V.theta[i] / TAU + t * 0.3);
            r += (hc[0] - r) * f * 0.85;
            g += (hc[1] - g) * f * 0.85;
            b += (hc[2] - b) * f * 0.85;
            if (lum < 0.7 * f) lum = 0.7 * f;
            if (glow < 0.55 * f) glow = 0.55 * f;
          }
        }
        const gi = (lum * rampN) | 0;
        glyph = ramp[gi < rampN ? gi : rampN - 1];
      }

      // plot (inlined)
      zBuf[idx] = depth;
      const c4 = idx * 4;
      cells[c4] = r;
      cells[c4 + 1] = g;
      cells[c4 + 2] = b;
      cells[c4 + 3] = glyph;
      aux[idx * 2] = glow * 255;
      aux[idx * 2 + 1] = 217;
    }
  }

  drawGarland() {
    if ((this.lightsProgress <= 0 && this.lightsPreview <= 0.02) || this.treeBuild < 1) return;
    const yaw = this.treeYaw;
    const cellW = this.cellW;

    // fine bead wire
    for (const bd of this.beads) {
      if (bd.u > this.tierLit(bd.tier)) continue;
      const th = bd.theta + yaw;
      const s = Math.sin(th);
      if (s < -0.2) continue;
      const c = Math.cos(th);
      const p = this.project(c * bd.r, bd.y, s * bd.r);
      const k = 0.45 + 0.55 * clamp(s + 0.2, 0, 1);
      this.plot(p.col, p.row, p.depth + 0.012, GL.mid, 196 * k, 160 * k, 96 * k, 0.08, 0);
    }

    for (const bl of this.bulbs) {
      if (bl.level <= 0.01) continue;
      const th = bl.theta + yaw;
      const s = Math.sin(th);
      if (s < -0.15) continue;
      const c = Math.cos(th);
      const p = this.project(c * bl.r, bl.y, s * bl.r);
      // (levels above 1.2 only happen under the hand or during a wish: let those halos swell)
      const k = Math.min(2, bl.level);
      const front = 0.55 + 0.45 * clamp(s + 0.15, 0, 1);
      const [cr, cg, cb] = bl.color;
      const idx = this.plot(p.col, p.row, p.depth + 0.03, GL.ball, cr * Math.min(1, k), cg * Math.min(1, k), cb * Math.min(1, k), 0.35 + 0.5 * k * front, 0);
      const hk = 0.5 * k * front;
      this.pendSprite(idx, p.x, p.y, cellW * (k > 1.2 ? 2.6 + 0.5 * k : 3.2) * p.persp, 0, lin(cr) * hk, lin(cg) * hk, lin(cb) * hk);
    }
  }

  drawOrnaments() {
    if (this.treeBuild <= 0.001) return;
    const yaw = this.treeYaw;
    const cellW = this.cellW;
    const cellH = this.cellH;
    for (const o of this.ornaments) {
      if (o.h > this.treeBuild - 0.01) continue;
      const th = o.theta + yaw;
      const s = Math.sin(th);
      if (s < 0.05) continue;
      const c = Math.cos(th);
      const p = this.project(c * o.r, o.y, s * o.r);
      const lit = 0.55 + 0.45 * clamp(-0.6 * c + 0.5 * s + 0.3, 0, 1);
      const [r, g, b] = o.color;
      const idx = this.plot(p.col, p.row, p.depth + 0.05, GL.ball, r * lit, g * lit, b * lit, 0.12, 1);
      // specular glint towards the key light
      const gk = 0.5 * lit * (0.75 + 0.25 * Math.sin(this.time * 1.4 + o.seed * 30));
      this.pendSprite(idx, p.x - cellW * 0.18, p.y - cellH * 0.2, cellW * 0.9, 3, gk, gk, gk * 0.95);
    }
  }

  drawHalo() {
    // Also renders a spinning pre-halo at Stage 1 as soon as the user starts circling their finger!
    const preHalo = this.stage === 1 && this.sHold > 0.03;
    const building = this.stage >= 1 && this.treeBuild > 0.001 && this.treeBuild < 0.995;
    if (!preHalo && !building) return;

    const t = this.time;
    const h = building ? this.treeBuild : 0;
    const alpha = building ? 1 : clamp(0.12 + this.sHold * 1.2, 0, 1);
    const r = (building ? envelopeAt(h) * 1.12 + 0.05 : 0.48) * (0.9 + 0.1 * alpha);
    const y = TREE_BASE_Y + h * TREE_SPAN + 0.02;
    const n = Math.ceil(TAU * r * 120);
    for (let i = 0; i < n; i++) {
      const f = i / n;
      // Spins in exact lockstep with the user's circling direction & speed (`haloAngle`)
      const a = f * TAU + this.haloAngle;
      const z = Math.sin(a) * r;
      const p = this.project(Math.cos(a) * r, y, z);
      const col = lutAt(HALO_LUT, f + t * 0.5);
      const front = (0.55 + 0.45 * ((z / r + 1) / 2)) * alpha;
      const depth = p.depth + 0.3;
      this.plot(p.col, p.row, depth, z > 0 ? GL.eq : GL.minus, col[0] * front, col[1] * front, col[2] * front, 0.7 * front);
      this.plot(p.col, p.row + 1, depth - 0.01, GL.colon, col[0] * front * 0.5, col[1] * front * 0.5, col[2] * front * 0.5, 0.15 * alpha);
    }
  }

  drawStar() {
    // Phase 1 (Stage 2 pinch or Stage 3 pre-bloom): star core lights up cleanly without bursting rays yet!
    const coreOnly = (this.stage === 2 && this.starCoreLit > 0.02) || (this.stage >= 3 && this.starBloom <= 0);
    if (!coreOnly && this.stage < 3) return;

    const p = this.project(0, STAR_Y, 0);
    const sx = p.x;
    const sy = p.y;
    const t = this.time;
    const { cellW, cellH } = this;

    const bloomAmt = this.stage >= 3 ? clamp(this.starBloom, 0, 1) : 0;
    const litAmt = this.stage >= 3 ? Math.max(this.starPreSparkle, this.starCoreLit) : this.starCoreLit;
    const b = bloomAmt > 0 ? 0.72 + 0.28 * easeOutBack(bloomAmt) : 0.72 * easeOutCubic(clamp(litAmt, 0, 1));
    const breathe = this.reduceMotion ? 1 : 1 + (bloomAmt > 0 ? 0.05 : 0.03) * Math.sin(t * (bloomAmt > 0 ? 1.6 : 3.2));
    const R = this.U * 0.075 * b * breathe;
    const turn = this.reduceMotion ? 0 : t * (bloomAmt > 0 ? 0.72 : 0.35);
    const sq = Math.cos(turn);
    const squash = Math.max(0.22, Math.abs(sq));
    const face = (0.62 + 0.38 * Math.abs(sq)) * (bloomAmt > 0 ? 1 : 0.85 * litAmt);

    // Compact glowing 5-pointed star body (lit immediately on pinch!)
    if (R > cellW * 0.6) {
      const c0 = this.colOf(sx - R);
      const c1 = this.colOf(sx + R);
      const r0 = this.rowOf(sy - R * 1.05);
      const r1 = this.rowOf(sy + R * 0.9);
      for (let row = r0; row <= r1; row++) {
        const cy = this.originY + (row + 0.5) * cellH;
        for (let col = c0; col <= c1; col++) {
          const cx = this.originX + (col + 0.5) * cellW;
          const d = sdStar5((cx - sx) / squash, sy - cy, R, 0.42);
          if (d > cellW * 0.25) continue;
          const inner = clamp(-d / (R * 0.45), 0, 1);
          const edge = d > -cellW * 0.6;
          const k = face * (0.75 + 0.25 * inner);
          const glyph = edge ? GL.plus : inner > 0.55 ? GL.hash : GL.star;
          const glowAmt = bloomAmt > 0 ? 0.55 + 0.45 * inner : (0.35 + 0.35 * inner) * litAmt;
          this.plot(col, row, 28, glyph, 255 * k, (206 + 40 * inner) * k, (110 + 110 * inner) * k, glowAmt, 0.6);
        }
      }
      this.plot(this.colOf(sx), this.rowOf(sy), 28.5, GL.at, 255, 252, 236, bloomAmt > 0 ? 1 : 0.75 * litAmt);
    }

    if (bloomAmt <= 0) {
      // Pinched & lit state: tight jewel-like warm glow + circling motes waiting for fingers to open!
      this.sprite(sx, sy, cellW * (4.5 + 2.5 * litAmt), 0, 0.42 * litAmt, 0.3 * litAmt, 0.14 * litAmt);
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * TAU + t * 2.4;
        const rad = (5.5 + 1.5 * Math.sin(t * 3 + k)) * cellW;
        this.plot(this.colOf(sx + Math.cos(a) * rad), this.rowOf(sy + Math.sin(a) * rad * 0.8), 27.9, GL.mid, 255 * litAmt, 236 * litAmt, 170 * litAmt, 0.45 * litAmt);
      }
      return;
    }

    // Phase 2 (fingers opened!): radiant cross-glare beams + golden shockwave halo bloom wide outward!
    const glare = easeOutCubic(bloomAmt) * breathe * (1 + this.starPulse * 0.45 + this.wishGlow * 0.28);
    this.sprite(sx, sy, cellW * 26 * glare, 1, 1.2 * glare, 0.88 * glare, 0.46 * glare, this.reduceMotion ? 0 : Math.sin(t * 0.21) * 0.05);
    this.sprite(sx, sy, cellW * 13 * glare, 0, 0.42 * glare, 0.28 * glare, 0.12 * glare);

    // Expanding starburst ring during the opening bloom transition (0..0.95)
    if (bloomAmt < 0.95) {
      const wave = easeOutCubic(bloomAmt);
      const fade = 1 - bloomAmt;
      const ringR = cellW * (4 + 28 * wave);
      const nPts = 24;
      for (let k = 0; k < nPts; k++) {
        const a = (k / nPts) * TAU + bloomAmt * 0.6;
        const rx = this.colOf(sx + Math.cos(a) * ringR);
        const ry = this.rowOf(sy + Math.sin(a) * ringR * 0.85);
        this.plot(rx, ry, 28.4, k % 2 === 0 ? GL.spark : GL.mid, 255 * fade, 236 * fade, 165 * fade, 0.85 * fade);
      }
    }

    if (!this.paused && Math.random() < 0.06) this.spawnRiser(sx + (Math.random() - 0.5) * R, sy, [255, 236, 170]);
  }

  drawGifts() {
    if (this.giftsProgress <= 0.001) return;
    const unitCols = this.U / this.cellW;
    const unitRows = this.U / this.cellH;
    const cellW = this.cellW;

    for (const gift of GIFTS) {
      const local = clamp((this.giftsProgress - gift.delay) / 0.38, 0, 1);
      if (local <= 0.001) continue;
      const pop = easeOutBack(local);
      const hw = (gift.w / 2) * (0.62 + 0.38 * pop);
      const hd = (gift.d / 2) * (0.62 + 0.38 * pop);
      const hh = gift.h * pop;
      const { box, ribbon, pattern } = gift;

      // 公转不自转: revolve around the tree trunk in sync with treeYaw, while each box keeps its
      // own fixed oblique 3D orientation (`fixedYaw`) so 3 volumetric faces & overhanging lid read clearly!
      const orbitAng = gift.angle + this.treeYaw;
      const cx = Math.cos(orbitAng) * gift.dist;
      const cz = Math.sin(orbitAng) * gift.dist;
      const cosB = Math.cos(gift.fixedYaw);
      const sinB = Math.sin(gift.fixedYaw);
      const depthTone = 0.72 + 0.28 * clamp((cz / gift.dist + 1) * 0.5, 0, 1);

      const nW = Math.ceil(gift.w * unitCols * 2.1) + 3;
      const nD = Math.ceil(gift.d * unitCols * 2.1) + 3;
      const nH = Math.ceil(gift.h * unitRows * 2.1) + 3;

      // Transform local box point (lx, y, lz) by fixedYaw around box center (cx, 0, cz)
      const putLocal = (lx, y, lz, isRib, shade, glyph, dBias = 0, back = 1) => {
        const wx = cx + lx * cosB - lz * sinB;
        const wz = cz + lx * sinB + lz * cosB;
        const p = this.project(wx, y, wz);
        const col = isRib ? ribbon : box;
        const k = shade * depthTone;
        this.plot(
          p.col,
          p.row,
          p.depth + 0.1 + dBias,
          glyph,
          Math.min(255, col[0] * k),
          Math.min(255, col[1] * k),
          Math.min(255, col[2] * k),
          isRib ? 0.24 : 0.03,
          back
        );
      };

      // Wrapping-paper texture on a side face
      const paper = (i, j, shade) => {
        if (pattern === 'dots' && (i + 2 * j) % 5 === 0) return [GL.dot, shade * 1.42];
        if (pattern === 'stripes' && (i + j) % 4 < 1) return [GL.slash, shade * 1.32];
        return [GL.hash, shade];
      };

      // Helper to shade each vertical face by real directional key-light normal (LX, LZ)
      const faceLight = (nxL, nzL) => {
        const nx = nxL * cosB - nzL * sinB;
        const nz = nxL * sinB + nzL * cosB;
        // Backface cull faces turned away from camera (+z is toward viewer)
        if (nz < -0.18) return -1;
        const lam = clamp(nx * LX + nz * LZ, -0.3, 1);
        return 0.52 + 0.58 * Math.max(0, lam + 0.15);
      };

      // Soft contact shadow directly underneath the box footprint on the ground plane
      for (let i = 0; i <= 5; i++) {
        const u = (i / 5) * 2 - 1;
        for (let k = 0; k <= 5; k++) {
          const w = (k / 5) * 2 - 1;
          const wx = cx + u * hw * 1.12 * cosB - w * hd * 1.12 * sinB;
          const wz = cz + u * hw * 1.12 * sinB + w * hd * 1.12 * cosB;
          const sp = this.project(wx, 0.001, wz);
          this.plot(sp.col, sp.row, sp.depth - 0.04, GL.period, 14, 16, 24, 0, 0.65);
        }
      }

      // Render front (+z) and back (-z) faces with overhanging lid rim (v > 0.78) + lid underside shadow (0.72..0.78)
      for (const sgn of [1, -1]) {
        const baseShade = faceLight(0, sgn);
        if (baseShade < 0) continue;
        for (let i = 0; i <= nW; i++) {
          const u = i / nW;
          const ribV = Math.abs(u - 0.5) < 0.11;
          for (let j = 0; j <= nH; j++) {
            const v = j / nH;
            const lid = v > 0.79;
            const underLid = v > 0.71 && v <= 0.79;
            const overhang = lid ? 1.08 : 1.0;
            const lx = (-hw + u * 2 * hw) * overhang;
            const lz = sgn * hd * overhang;
            const rimBoost = (i === 0 || i === nW) ? 1.14 : 1.0;
            const sh = baseShade * (lid ? 1.1 : underLid ? 0.68 : 1.0) * rimBoost;
            if (ribV) putLocal(lx, v * hh, lz, true, sh * 1.05, GL.bar);
            else if (lid) putLocal(lx, v * hh, lz, false, sh, GL.eq);
            else {
              const [gl, psh] = paper(i, j, sh);
              putLocal(lx, v * hh, lz, false, psh, gl);
            }
          }
        }
      }

      // Render left (-x) and right (+x) faces with real directional lighting
      for (const sgn of [-1, 1]) {
        const baseShade = faceLight(sgn, 0);
        if (baseShade < 0) continue;
        for (let k = 0; k <= nD; k++) {
          const w = k / nD;
          const ribV = Math.abs(w - 0.5) < 0.11;
          for (let j = 0; j <= nH; j++) {
            const v = j / nH;
            const lid = v > 0.79;
            const underLid = v > 0.71 && v <= 0.79;
            const overhang = lid ? 1.08 : 1.0;
            const lx = sgn * hw * overhang;
            const lz = (-hd + w * 2 * hd) * overhang;
            const rimBoost = (k === 0 || k === nD) ? 1.12 : 1.0;
            const sh = baseShade * (lid ? 1.08 : underLid ? 0.68 : 1.0) * rimBoost;
            if (ribV) putLocal(lx, v * hh, lz, true, sh * 1.02, GL.bar);
            else if (lid) putLocal(lx, v * hh, lz, false, sh, GL.eq);
            else {
              const [gl, psh] = paper(k, j, sh);
              putLocal(lx, v * hh, lz, false, psh, gl);
            }
          }
        }
      }

      // Bright overhanging top lid with crisp 3D crossed ribbons
      const topW = hw * 1.08;
      const topD = hd * 1.08;
      for (let i = 0; i <= nW; i++) {
        const u = i / nW;
        for (let k = 0; k <= nD; k++) {
          const w = k / nD;
          const ribV = Math.abs(u - 0.5) < 0.11 || Math.abs(w - 0.5) < 0.11;
          const lx = -topW + u * 2 * topW;
          const lz = -topD + w * 2 * topD;
          putLocal(lx, hh, lz, ribV, ribV ? 1.2 : 1.24, ribV ? GL.plus : GL.eq, 0.02);
        }
      }

      // Sculpted 3D ribbon bow (left loop, right loop, glowing knot aligned to fixedYaw)
      const bowY = hh + 0.026;
      const bl = this.project(cx - 0.032 * cosB, bowY, cz - 0.032 * sinB);
      const br = this.project(cx + 0.032 * cosB, bowY, cz + 0.032 * sinB);
      const bp = this.project(cx, bowY - 0.004, cz);
      const bdp = bp.depth + 0.35;
      this.plot(bl.col, bl.row, bdp, GL.ring, ribbon[0] * depthTone, ribbon[1] * depthTone, ribbon[2] * depthTone, 0.35, 0);
      this.plot(br.col, br.row, bdp, GL.ring, ribbon[0] * depthTone, ribbon[1] * depthTone, ribbon[2] * depthTone, 0.35, 0);
      const knot = this.plot(bp.col, bp.row, bdp + 0.02, GL.ball, 255 * depthTone, 246 * depthTone, 220 * depthTone, 0.55, 0);
      this.pendSprite(knot, bp.x, bp.y, cellW * 1.7 * bp.persp, 3, 0.35 * depthTone, 0.3 * depthTone, 0.22 * depthTone);
    }
  }

  drawReindeer() {
    if (this.reindeerProgress <= 0.001 || !this.reindeerFrames?.length) return;
    const t = this.time;
    const ang = this.reindeerOrbit;
    const R = 0.56;
    // Wide 3D gallop orbit around the mid-upper canopy so the full leaping silhouette stays crisp even at the sides
    const rx = this.reduceMotion ? 0.04 : -Math.cos(ang) * R;
    const rz = this.reduceMotion ? 0.48 : Math.sin(ang) * R;
    // Moving your hand up/down gently lifts/lowers the bounding reindeer's flying altitude
    const altOffset = this.reduceMotion ? 0 : (0.5 - this.smoothHandY) * 0.16;
    const leapY = 0.03 * Math.sin(this.reindeerStride) + (this.reduceMotion ? 0 : 0.04 * Math.sin(ang * 2));
    const ry = TREE_BASE_Y + TREE_SPAN * 0.42 + altOffset + leapY;

    const p = this.project(rx, ry, rz);
    const ac = p.col;
    const ar = p.row;
    const facing = rz >= 0 ? 1 : -1;
    // Keep body proportions graceful through the turns (never squished into a sliver)
    const turnScale = this.reduceMotion ? 1 : 0.84 + 0.16 * Math.abs(Math.sin(ang));
    const depthScale = clamp(p.persp * 0.94, 0.78, 1.12);
    const scaleX = turnScale * depthScale * facing;
    const scaleY = depthScale;
    const plotDepth = rz >= -0.05 ? p.depth + 0.4 : p.depth;
    const shade = rz >= 0 ? 1 : 0.78;

    const frameIdx = Math.floor((this.reindeerStride / TAU) * REINDEER_FRAMES) % REINDEER_FRAMES;
    const cells = this.reindeerFrames[frameIdx];
    const reveal = easeOutCubic(clamp(this.reindeerProgress, 0, 1)) * 0.85;

    for (const cell of cells) {
      if (cell.nd > reveal) continue;
      const frontier = reveal < 0.85 && reveal - cell.nd < 0.06;
      const tw = (0.9 + 0.1 * Math.sin(t * 2.2 + cell.seed * 20)) * shade;
      const col = ac + Math.round(cell.dc * scaleX);
      const row = ar + Math.round(cell.dr * scaleY);
      if (frontier) {
        this.plot(col, row, plotDepth, GL.spark, 255, 246, 210, 0.9, 0.6);
      } else if (cell.edge) {
        const v = 252 * tw;
        if (cell.antler) this.plot(col, row, plotDepth, GL.dot, v, v * 0.88, v * 0.62, 0.6 * shade, 1);
        else this.plot(col, row, plotDepth, GL.dot, v, v, v * 0.96, 0.5 * shade, 1);
      } else {
        const v = 152 * tw;
        this.plot(col, row, plotDepth, cell.seed > 0.55 ? GL.colon : GL.period, v * 0.92, v, v * 1.1, 0.04, 1);
      }
    }
  }

  // Real-time visual mirrors of the live hand BEFORE & DURING stage triggers. Everything here
  // reads the smoothed followers, so effects fade in and out instead of popping.
  drawHandPresence() {
    const pres = this.sPresence;
    if (pres < 0.01 && this.sTip < 0.01) return;
    const t = this.time;
    const cellW = this.cellW;
    const hx = this.lightX * this.W;
    const hy = this.lightY * this.H;
    const spin = this.chargeSpin;

    // 0. A faint warm light floats wherever the hand is (string lights near it swell in updateBulbs)
    if (this.stage >= 1 && pres > 0.02) {
      const k = pres * (0.5 + 0.5 * this.sOpen);
      this.sprite(hx, hy, cellW * (9 + 3 * this.sOpen), 0, 0.045 * k, 0.032 * k, 0.017 * k);
    }

    // 1. Stage 2 (once tree ready): thumb+index approaching a pinch draws golden stardust inward to the apex
    const pinch = this.sPinch;
    if (this.stage === 2 && this.treeBuild >= 0.72 && pinch > 0.1 && this.starCoreLit < 0.55) {
      const sp = this.project(0, STAR_Y, 0);
      const al = clamp((pinch - 0.1) * 4, 0, 1);
      const rad = (1 - pinch) * 16 + 1.5;
      const nPts = 8;
      for (let k = 0; k < nPts; k++) {
        const a = (k / nPts) * TAU + spin;
        const cx = this.colOf(sp.x + Math.cos(a) * rad * cellW * 1.2);
        const cy = this.rowOf(sp.y + Math.sin(a) * rad * cellW);
        const v = Math.round(140 + 115 * pinch) * (0.5 + 0.5 * al);
        this.plot(cx, cy, 28, k % 2 ? GL.mid : GL.spark, v, v - 10, v - 55, (0.35 + 0.5 * pinch) * al);
      }
      this.sprite(sp.x, sp.y, cellW * (2 + 6 * pinch), 0, 0.45 * pinch * al, 0.34 * pinch * al, 0.14 * pinch * al);
    }

    // 2. Stages 1-4: the pointing fingertip is a small golden wand of light gliding over the scene
    if (this.sTip > 0.03 && this.stage >= 1 && (this.stage <= 3 || (this.stage === 4 && this.lightsProgress < 1))) {
      const k = this.sTip;
      const wp = this.wandPoint();
      if (k > 0.35) this.plot(wp.col, wp.row, 28.2, GL.spark, 255, 240, 190, 0.85 * k);
      this.sprite(wp.x, wp.y, cellW * (4 + 1.5 * k), 1, 0.65 * k, 0.48 * k, 0.22 * k, t * 0.7);
    }

    // 3. Stage 4 (once lights >= 50%): holding fists charges shimmering golden outlines at the 3 orbiting gift spots!
    const fc = clamp((this.sFist - 0.2) / 0.8, 0, 1);
    if (this.stage === 4 && this.lightsProgress >= 0.5 && fc > 0.03) {
      for (let gi = 0; gi < GIFTS.length; gi++) {
        const g = GIFTS[gi];
        const a = g.angle + this.treeYaw;
        const gx = Math.cos(a) * g.dist;
        const gz = Math.sin(a) * g.dist;
        const gp = this.project(gx, 0.03, gz);
        const gpx = gp.x;
        const gpy = gp.y;
        if (fc > 0.25) this.plot(gp.col, gp.row, 27, GL.spark, 255 * fc, 224 * fc, 140 * fc, 0.65 * fc);
        this.sprite(gpx, gpy, cellW * (2.5 + 3.5 * fc), 0, 0.4 * fc, 0.3 * fc, 0.12 * fc);
        // sparks rising in a little column where the box will land
        for (let k = 0; k < 3; k++) {
          const ph = fract(t * 0.9 + k * 0.33 + gi * 0.21);
          const al = fc * (1 - ph);
          if (al < 0.2) continue;
          const q = this.project(gx + 0.035 * Math.sin(k * 2.1 + gi), 0.03 + ph * 0.17, gz);
          this.plot(q.col, q.row, 27, GL.mid, 255 * al, 226 * al, 150 * al, 0.5 * al);
        }
      }
    }

    // 4. Stage 5: bringing two hands toward a heart gathers warm rose-ivory hearts in the heart of the tree!
    const hc = this.sHeart;
    if (this.stage === 5 && hc > 0.12) {
      const al = clamp((hc - 0.12) * 4, 0, 1);
      const hp = this.project(0.02, TREE_BASE_Y + TREE_SPAN * 0.42, 0.48);
      const hpx = hp.x;
      const hpy = hp.y;
      const rad = (1 - hc) * 14 + 2.4;
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * TAU - spin * 0.8;
        const cx = this.colOf(hpx + Math.cos(a) * rad * cellW * 1.15);
        const cy = this.rowOf(hpy + Math.sin(a) * rad * cellW * 0.9);
        const c = 0.5 + 0.5 * al;
        this.plot(cx, cy, 27.5, k % 2 ? GL.heart : GL.mid, 255 * c, Math.round(170 + 60 * hc) * c, Math.round(186 + 50 * hc) * c, 0.6 * hc * al);
      }
      this.sprite(hpx, hpy, cellW * (3 + 7 * hc), 0, 0.48 * hc * al, 0.34 * hc * al, 0.38 * hc * al);
    }

    // 5. Stage 6 (charging) and 7+ (afterwards): a level / waving palm sprinkles snow right under the hand
    const sprinkle = this.stage === 6 ? Math.max(this.sHold, this.sScatter * 0.35) : this.stage >= 7 ? this.sScatter * 0.75 : 0;
    if (sprinkle > 0.04) {
      const H = this.H;
      const W = this.W;
      const lean = (this.snowWind - 0.22) * W * 0.06;
      for (let k = 0; k < 20; k++) {
        const ph = fract(t * (0.42 + 0.05 * (k % 5)) + k * 0.381);
        const al = sprinkle * (1 - ph) * Math.min(1, ph * 9);
        if (al < 0.16) continue;
        const x = hx + (fract(k * 0.618) - 0.5) * W * 0.2 + Math.sin(t * 1.3 + k) * cellW * 1.4 + lean * ph;
        const y = hy + cellW * 2 + ph * H * 0.32;
        const c = 0.45 + 0.55 * al;
        this.plot(this.colOf(x), this.rowOf(y), 26.6, k % 3 === 0 ? GL.flake : k % 3 === 1 ? GL.star : GL.mid, 214 * c, 228 * c, 255 * c, 0.35 * al);
      }
      this.sprite(hx, hy + cellW * 2, cellW * 8, 0, 0.02 * sprinkle, 0.03 * sprinkle, 0.05 * sprinkle);
    }
  }

  // Prayer build-up (stage 7), the stage-8 climax and its gentle afterglow. Independent of whether
  // a hand is currently visible.
  drawWish() {
    if (this.stage < 7) return;
    const wg = this.wishGlow;
    const t = this.time;
    const cellW = this.cellW;
    const W = this.W;
    const H = this.H;

    // Golden motes are drawn in across the ground, climb the boughs in a spiral and feed the star.
    // Their number, speed and brightness follow the hold.
    if (wg > 0.012) {
      const M = this.wishMotes;
      const turn = this.wishPhase * 0.7;
      const shown = wg * WISH_MOTES * 1.08;
      const gain = Math.min(1, 0.4 + wg);
      for (let k = 0; k < WISH_MOTES; k++) {
        const w = shown - k;
        if (w <= 0) break;
        const o = k * 4;
        const ph = fract(this.wishPhase * M[o + 2] + M[o + 3]);
        const e = ph * ph * (3 - 2 * ph);
        const y = 0.02 + (STAR_Y - 0.03) * Math.pow(ph, 1.2);
        const hT = clamp((y - TREE_BASE_Y) / TREE_SPAN, 0, 1);
        const hug = (envelopeAt(hT) * 1.14 + 0.03) * Math.min(1, y / TREE_BASE_Y);
        const rad = Math.max(M[o + 1] * (1 - e), hug);
        const a = M[o] + turn + e * 2.6;
        const al = (w < 1 ? w : 1) * Math.min(1, ph * 8) * Math.min(1, (1 - ph) * 14) * (0.5 + 0.5 * ph) * gain;
        if (al < 0.14) continue;
        const q = this.project(Math.cos(a) * rad, y, Math.sin(a) * rad);
        const c = 0.5 + 0.5 * al;
        const idx = this.plot(q.col, q.row, q.depth + 0.04, ph > 0.72 ? GL.spark : k % 3 === 0 ? GL.star : GL.mid, 255 * c, (212 + 34 * ph) * c, (118 + 80 * ph) * c, 0.8 * al);
        if (k % 3 === 0) this.pendSprite(idx, q.x, q.y, cellW * 1.8, 3, 0.55 * al, 0.4 * al, 0.16 * al);
      }
    }

    const sp = this.project(0, STAR_Y, 0);
    const sx = sp.x;
    const sy = sp.y;

    // While the palms are held (stage 7): a ring of sparks tightens around the swelling star
    const wc = this.sWish;
    if (this.stage === 7 && wc > 0.04) {
      const al = clamp(wc * 3, 0, 1);
      const rr = (1 - wc) * 17 + 3.2;
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * TAU + this.chargeSpin * 0.7;
        const c = 0.5 + 0.5 * al;
        this.plot(this.colOf(sx + Math.cos(a) * rr * cellW * 1.3), this.rowOf(sy + Math.sin(a) * rr * cellW * 0.72), 28.4, k % 2 ? GL.mid : GL.spark, 255 * c, 232 * c, 160 * c, 0.8 * wc * al);
      }
      this.sprite(sx, sy, cellW * (4 + 13 * wc), 1, 0.9 * wc, 0.68 * wc, 0.3 * wc, t * 0.4);
      this.sprite(sx, sy, cellW * (9 + 9 * wc), 0, 0.26 * wc, 0.17 * wc, 0.07 * wc);
    }

    if (this.stage < 8) return;

    // The star answers the wish with one expanding ring of light
    const ring = this.wishRing;
    if (ring > 0.2) {
      const wave = easeOutCubic(1 - ring);
      const ringR = cellW * (4 + 30 * wave);
      for (let k = 0; k < 30; k++) {
        const a = (k / 30) * TAU + wave * 0.5;
        this.plot(this.colOf(sx + Math.cos(a) * ringR), this.rowOf(sy + Math.sin(a) * ringR * 0.82), 28.4, k % 2 ? GL.mid : GL.spark, 255 * ring, 236 * ring, 165 * ring, 0.85 * ring);
      }
    }

    // Golden shooting star arcing across the top of the sky (above the blessing text)
    const c = this.wishComet;
    if (c > 0 && c < 1) {
      const env = Math.sin(c * Math.PI);
      for (let k = 0; k < 26; k++) {
        const f = c - k * 0.011;
        if (f <= 0) break;
        const fade = (1 - k / 26) * (0.35 + 0.65 * env);
        if (fade < 0.14) continue;
        const tx = W * (0.06 + f * 0.88);
        const ty = H * (0.19 - Math.sin(f * Math.PI) * 0.1);
        this.plot(this.colOf(tx), this.rowOf(ty), 29.2, k === 0 ? GL.spark : k < 7 ? GL.star : k < 16 ? GL.mid : GL.period, 255 * fade, (238 - k * 2) * fade, (176 - k * 3) * fade, 0.9 * fade);
      }
      const headX = W * (0.06 + c * 0.88);
      const headY = H * (0.19 - env * 0.1);
      this.sprite(headX, headY, cellW * (5 + 8 * env), 1, 1.5 * env, 1.1 * env, 0.52 * env, -0.22 + c * 0.44);
      this.sprite(headX, headY, cellW * 5 * env, 0, 0.8 * env, 0.62 * env, 0.28 * env);
    }

    // Sky lanterns: plotted far back (the tree hides them), each with a soft halo that only shows
    // when its cell survives the depth test
    for (const L of this.lanterns) {
      if (L.delay > 0) continue;
      const flick = this.reduceMotion ? 1 : 0.86 + 0.14 * Math.sin(t * 1.9 + L.sway * 3);
      // dimmed while crossing the band where the blessing text sits, so the words stay readable
      const band = L.x > 0.13 && L.x < 0.87 ? 1 - 0.55 * clamp(1 - Math.abs(L.y - 0.26) / 0.1, 0, 1) : 1;
      const k = clamp(L.age * 0.7, 0, 1) * clamp((L.y + 0.03) / 0.16, 0, 1) * flick * (0.5 + 0.5 * L.size) * band;
      if (k < 0.1) continue;
      const x = L.x * W;
      const y = L.y * H;
      const col = this.colOf(x);
      const row = this.rowOf(y);
      const c2 = 0.45 + 0.55 * k;
      const idx = this.plot(col, row, 6.6, GL.lantern, 255 * c2, 138 * c2, 58 * c2, 0.3 * k);
      this.plot(col, row + 1, 6.5, GL.mid, 255 * c2, 228 * c2, 156 * c2, 0.6 * k);
      this.pendSprite(idx, x, y + cellW * 0.3, cellW * (2.2 + 2.2 * L.size), 0, 0.34 * k, 0.16 * k, 0.045 * k);
    }
  }

  drawSnow() {
    if (!this.snowActive) return;
    const { W, H, cellW } = this;
    // Flakes pick up a little of the golden light while a wish gathers
    const gold = 70 * Math.min(1, this.wishGlow);
    for (const s of this.snowflakes) {
      if (s.y < 0) continue;
      const x = s.x * W;
      const y = s.y * H;
      if (s.big) {
        // Subtle soft foreground bokeh flakes (sparse & airy)
        const k = 0.014 + (s.depth - 0.982) * 0.55;
        this.sprite(x, y, cellW * (1.1 + (s.depth - 0.982) * 45), 2, k * 0.85, k * 0.9, k);
        continue;
      }
      const v = 145 + 105 * s.depth;
      this.plot(this.colOf(x), this.rowOf(y), s.depth > 0.62 ? 26.5 : 6, s.glyph, v, v, 255 - gold, s.depth > 0.86 ? 0.24 : 0);
    }
  }

  drawSparkles() {
    const cellW = this.cellW;
    for (const p of this.sparkles) {
      const f = clamp(p.life, 0, 1);
      const idx = this.plot(this.colOf(p.x), this.rowOf(p.y), 29, p.glyph, p.c[0] * f, p.c[1] * f, p.c[2] * f, 0.7 * f);
      if (p.lit && f > 0.05) {
        const k = 0.5 * f;
        this.pendSprite(idx, p.x, p.y, cellW * 1.8, 3, lin(p.c[0]) * k, lin(p.c[1]) * k, lin(p.c[2]) * k);
      }
    }
  }
}
