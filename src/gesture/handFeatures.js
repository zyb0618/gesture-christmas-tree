// Pose-invariant hand features.
//
// Everything that decides "is this finger extended / is this a pinch" is measured on MediaPipe's
// metric *world* landmarks (3D, hand-centred, metres), so the result does not change when the hand
// rotates, tilts towards the lens or moves closer / further away. Image landmarks are only used for
// where the hand is on screen, and they are aspect-corrected first (x and y of a 16:9 frame are not
// the same length per unit).

export const WRIST = 0;
export const THUMB = [1, 2, 3, 4];
export const INDEX = [5, 6, 7, 8];
export const MIDDLE = [9, 10, 11, 12];
export const RING = [13, 14, 15, 16];
export const PINKY = [17, 18, 19, 20];
const FINGERS = [INDEX, MIDDLE, RING, PINKY];

// Long palm bones and their typical length relative to wrist -> middle knuckle (measured on
// MediaPipe's own world model). Used to estimate the on-screen hand size.
const SCALE_BONES = [
  [0, 9, 1.0],
  [0, 5, 1.05],
  [0, 13, 0.95],
  [0, 17, 0.86],
  [5, 17, 0.7]
];

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function smoothstep(a, b, v) {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}

function d3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

// Interior angle at joint b (radians): PI for a straight finger, smaller when bent
function angleAt(a, b, c) {
  const ux = a.x - b.x;
  const uy = a.y - b.y;
  const uz = a.z - b.z;
  const vx = c.x - b.x;
  const vy = c.y - b.y;
  const vz = c.z - b.z;
  const den = Math.hypot(ux, uy, uz) * Math.hypot(vx, vy, vz);
  if (den < 1e-9) return Math.PI;
  const cos = (ux * vx + uy * vy + uz * vz) / den;
  return Math.acos(cos < -1 ? -1 : cos > 1 ? 1 : cos);
}

function pointSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 1e-12 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}

// Shortest distance between two 2D segments (0 when they cross)
function segmentGap(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  const d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  if (d1 * d2 < 0 && d3 * d4 < 0) return 0;
  return Math.min(
    pointSegment(ax, ay, cx, cy, dx, dy),
    pointSegment(bx, by, cx, cy, dx, dy),
    pointSegment(cx, cy, ax, ay, bx, by),
    pointSegment(dx, dy, ax, ay, bx, by)
  );
}

// When world landmarks are missing, build a pseudo-3D set from the image landmarks.
export function pseudoWorld(img, aspect) {
  return img.map((p) => ({ x: p.x * aspect, y: p.y, z: (p.z || 0) * aspect }));
}

// On-screen palm length in "frame heights". A bone that is tilted away from the image plane looks
// shorter than it is, never longer, so the largest of several differently-oriented palm bones is the
// one least affected by foreshortening.
export function handScale2D(img, aspect) {
  let best = 0;
  for (let i = 0; i < SCALE_BONES.length; i++) {
    const [a, b, ratio] = SCALE_BONES[i];
    const len = Math.hypot((img[a].x - img[b].x) * aspect, img[a].y - img[b].y) / ratio;
    if (len > best) best = len;
  }
  return best;
}

// Continuous measurements for one hand. `out` may be passed in to avoid per-frame allocation.
export function measureHand(img, worldIn, aspect, out = {}) {
  const world = worldIn || pseudoWorld(img, aspect);
  const w = world[WRIST];
  const palmLen = Math.max(1e-4, d3(w, world[9]));

  const open = out.open || (out.open = [0, 0, 0, 0, 0]);
  const reach = out.reach || (out.reach = [0, 0, 0, 0, 0]);
  const bend = out.bend || (out.bend = [0, 0, 0, 0, 0]);

  for (let f = 0; f < 4; f++) {
    const [m, p, d, t] = FINGERS[f];
    const b = Math.PI - angleAt(world[m], world[p], world[d]) + (Math.PI - angleAt(world[p], world[d], world[t]));
    const r = d3(world[t], w) / Math.max(1e-4, d3(world[m], w));
    // The pinky is short, so its fingertip never reaches as far from the wrist
    const lo = f === 3 ? 1.1 : 1.15;
    const hi = f === 3 ? 1.52 : 1.65;
    bend[f + 1] = b;
    reach[f + 1] = r;
    open[f + 1] = 0.5 * smoothstep(lo, hi, r) + 0.5 * (1 - smoothstep(0.75, 1.9, b));
  }

  // Thumb: "out" when the tip is away from the index knuckle and the last joint is straight
  const thumbOut = d3(world[4], world[5]) / palmLen;
  const thumbBend = Math.PI - angleAt(world[2], world[3], world[4]);
  bend[0] = thumbBend;
  reach[0] = thumbOut;
  open[0] = 0.65 * smoothstep(0.42, 0.72, thumbOut) + 0.35 * (1 - smoothstep(0.5, 1.2, thumbBend));

  // Thumb tip <-> index tip gap in palm lengths. Depth is the noisiest axis, so it is de-weighted.
  const pdx = world[4].x - world[8].x;
  const pdy = world[4].y - world[8].y;
  const pdz = (world[4].z - world[8].z) * 0.6;
  out.pinch = Math.hypot(pdx, pdy, pdz) / palmLen;

  // Hand direction (wrist -> middle knuckle) in camera axes (x right, y down, z away)
  const dir = out.dir || (out.dir = { x: 0, y: 0, z: 0 });
  dir.x = (world[9].x - w.x) / palmLen;
  dir.y = (world[9].y - w.y) / palmLen;
  dir.z = (world[9].z - w.z) / palmLen;

  // Fingertips hanging below the knuckles (image space): the relaxed "cloud hand"
  let droop = 0;
  for (let f = 0; f < 4; f++) {
    const [m, , , t] = FINGERS[f];
    droop += world[t].y - world[m].y;
  }
  out.droop = droop / 4 / palmLen;

  // Fingertip fan: length of the path index tip -> middle -> ring -> pinky tip, in palm lengths.
  // Only meaningful while the fingers are extended (a fist bunches its fingertips too). Real photos:
  //   pressed palms / fingers together  0.73-1.02   (the single hand the model reports for a prayer)
  //   deliberately spread open palm     1.24-1.26
  //   victory, pointing, OK sign        1.4+
  out.spread = (d3(world[8], world[12]) + d3(world[12], world[16]) + d3(world[16], world[20])) / palmLen;

  out.scale = Math.max(0.01, handScale2D(img, aspect));
  // On-screen gap between the last thumb segment and the last index segment: ~0 for a fingertip
  // pinch, an OK sign and for crossed "finger heart" fingers alike. The model's depth is too noisy
  // to judge a touch on its own, so the screen-space gap is the primary pinch signal.
  out.pinch2D =
    segmentGap(
      img[3].x * aspect, img[3].y, img[4].x * aspect, img[4].y,
      img[7].x * aspect, img[7].y, img[8].x * aspect, img[8].y
    ) / out.scale;
  out.palmLen = palmLen;
  return out;
}

// --- hysteresis -------------------------------------------------------------

const EXT_ON = 0.6;
const EXT_OFF = 0.4;
// Pinch = small on-screen gap, plausible 3D gap, and an index finger that is not rolled into a fist
// (a fist also parks the thumb on top of the index finger). Calibrated on real photos:
//   OK sign       2D 0.10  3D 0.35  index bend 1.3
//   finger heart  2D 0.00  3D 0.38  index bend 1.6
//   fist          2D ~0.1  3D 0.29  index bend 3.0
//   relaxed open  2D 0.2+  3D 0.3-0.4   (flat hand seen edge-on, thumb lying along the index)
// With the other three fingers extended a flat hand seen edge-on can look like a pinch, so the touch
// has to be unmistakable; with them curled (the classic pinch / finger-heart shape) it may be looser.
const PINCH_2D_ON = 0.16;
const PINCH_2D_ON_CURLED = 0.26;
const PINCH_2D_OFF = 0.34;
const PINCH_3D_ON = 0.5;
const PINCH_3D_OFF = 0.68;
const PINCH_BEND_ON = 2.3;
const PINCH_BEND_OFF = 2.6;

// Fingers held together (flat hand, the prayer shape) versus fanned out. The thumb is supporting
// evidence: it lies along the palm in a prayer (reach 0.32-0.59 on real photos) and sticks out of a
// spread palm (0.63-0.90), so it shifts the fan value a little either way. The combined value is
// 0.68-0.98 for real prayer hands and 1.28+ for a spread palm; the thresholds sit in between.
const TOGETHER_ON = 1.08;
const TOGETHER_OFF = 1.18;
const THUMB_NEUTRAL = 0.55;
const THUMB_WEIGHT = 0.5;

export function fingerFan(m) {
  return m.spread + (m.reach[0] - THUMB_NEUTRAL) * THUMB_WEIGHT;
}

export function createFingerState() {
  return { ext: [false, false, false, false, false], pinched: false, together: false, primed: false };
}

// Schmitt-trigger the continuous measurements so a finger hovering at the threshold cannot flicker.
export function updateFingerState(state, m) {
  for (let f = 0; f < 5; f++) {
    const v = m.open[f];
    if (!state.primed) state.ext[f] = v > 0.5;
    else if (state.ext[f]) state.ext[f] = v > EXT_OFF;
    else state.ext[f] = v > EXT_ON;
  }
  if (state.pinched) {
    state.pinched = m.pinch2D < PINCH_2D_OFF && m.pinch < PINCH_3D_OFF && m.bend[1] < PINCH_BEND_OFF;
  } else {
    const othersCurled = !state.ext[2] && !state.ext[3] && !state.ext[4];
    const on2D = othersCurled ? PINCH_2D_ON_CURLED : PINCH_2D_ON;
    state.pinched = m.pinch2D < on2D && m.pinch < PINCH_3D_ON && m.bend[1] < PINCH_BEND_ON;
  }
  state.together = fingerFan(m) < (state.together ? TOGETHER_OFF : TOGETHER_ON);
  state.primed = true;
  return state;
}

// --- pose classification ----------------------------------------------------

export const POSE = {
  NONE: 'none',
  OPEN: 'open',
  FIST: 'fist',
  POINT: 'point',
  VICTORY: 'victory',
  PINCH: 'pinch',
  OTHER: 'other'
};

export function classifyPose(state, m) {
  const [, i, mid, r, p] = state.ext;
  const count = (i ? 1 : 0) + (mid ? 1 : 0) + (r ? 1 : 0) + (p ? 1 : 0);
  let pose = POSE.OTHER;
  let score = 0.5;

  if (state.pinched) {
    pose = POSE.PINCH;
    score = 1 - smoothstep(0.05, PINCH_2D_OFF, m.pinch2D);
  } else if (count === 4) {
    pose = POSE.OPEN;
    score = Math.min(m.open[1], m.open[2], m.open[3], m.open[4]) * (0.7 + 0.3 * m.open[0]);
  } else if (count === 0) {
    pose = POSE.FIST;
    score = 1 - Math.max(m.open[1], m.open[2], m.open[3], m.open[4]);
  } else if (i && !mid && !r && !p) {
    pose = POSE.POINT;
    score = Math.min(m.open[1], 1 - m.open[2], 1 - m.open[3], 1 - m.open[4]);
  } else if (i && mid && !r && !p) {
    pose = POSE.VICTORY;
    score = Math.min(m.open[1], m.open[2], 1 - m.open[3], 1 - m.open[4]);
  }

  return { pose, score: clamp01(score), count };
}

// Orientation tests (camera axes: y grows downwards)

// Fingers pointing up the screen: the "show your palm" hand
export function isUpright(m) {
  return m.dir.y < -0.45;
}

// Stricter, Schmitt-triggered version for the prayer hand: real prayer photos measure -0.80..-0.99,
// so a hand has to be clearly upright to start counting and only stops once it is clearly tilted.
const FIRM_UP_ON = -0.6;
const FIRM_UP_OFF = -0.45;

export function isFirmlyUpright(m, was) {
  return m.dir.y < (was ? FIRM_UP_OFF : FIRM_UP_ON);
}

// Flat hand: all four fingers extended. One of them may still sit in the hysteresis band (pressed
// palms often hide a finger of the hand the camera sees) but none may be clearly curled.
export function isFlat(state, m) {
  const e = state.ext;
  const count = (e[1] ? 1 : 0) + (e[2] ? 1 : 0) + (e[3] ? 1 : 0) + (e[4] ? 1 : 0);
  if (count === 4) return true;
  return count === 3 && Math.min(m.open[1], m.open[2], m.open[3], m.open[4]) > 0.35;
}

// Anything that is clearly *not* upright - held level like a tray, pointing sideways, or with the
// fingers hanging down: the snow-scattering hand. The gap between -0.45 and -0.3 keeps a hand from
// counting as both.
export function isLevelOrDrooping(m) {
  return m.dir.y > -0.3 || m.droop > 0.3;
}
