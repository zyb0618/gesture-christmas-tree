// Gesture engine: turns raw MediaPipe hand detections into stable poses, trajectories and the
// eight-step gesture sequence (seven steps that dress the tree plus the closing wish). Pure logic (no DOM, no MediaPipe import) so it can be driven by
// recorded or synthetic landmarks in tests.
//
// Per frame:
//   detections -> tracks (identity kept across frames, short drop-outs bridged)
//              -> One-Euro filtered landmarks (display) + world-space finger measurements
//              -> Schmitt-triggered finger states -> pose -> majority-voted stable pose
//              -> fingertip / palm trajectories (circle winding, wag reversals, sweep)
//              -> stage rule for the current step -> hold progress -> trigger
//
// The rules are written against what the hand model really returns, not against how a gesture looks
// to a person: e.g. two palms pressed together come back as ONE hand, and any frame may come back
// empty. Dropped frames are bridged (tracks coast, the previous frame's state is held) rather than
// read as "the hand left".

import { LandmarkFilter } from './oneEuro.js';
import {
  POSE,
  classifyPose,
  createFingerState,
  fingerFan,
  isFirmlyUpright,
  isFlat,
  isLevelOrDrooping,
  isUpright,
  measureHand,
  updateFingerState
} from './handFeatures.js';
import { SwingCounter, Trail, analyzePath } from './motion.js';

const TRACK_COAST_MS = 220; // keep a track alive through brief detection drop-outs
const MIN_TRACK_AGE = 0.12; // seconds before a new hand may trigger anything
const MIN_SCALE = 0.03; // palms shorter than 3% of the frame height are too far away to read
const COOLDOWN_MS = 900;
const VOTE = 5;

// Step 8 (wish). Photos of real pressed palms come back from the hand model as a single upright flat
// hand with the fingers together (two hands are only reported while the palms are still apart), so a
// lone prayer-shaped hand is the main way in and has to be held long enough to be deliberate.
const WISH_HOLD_SINGLE = 0.8; // seconds for a lone prayer-shaped hand
const WISH_HOLD_LOOSE = 1.1; // lone hand that is only roughly prayer-shaped
const WISH_HOLD_MERGED = 0.4; // ... when two hands were just seen closing into that one detection
const WISH_HOLD_PAIR = 0.45; // both hands still tracked and pressed together
const WISH_DECAY = 3; // hold progress lost per second after the pose is released
const MERGE_LINK_MS = 320; // one hand of a pair must vanish this soon after the pair was last seen
const MERGE_WINDOW_MS = 1500; // how long the shortened hold stays available after a merge

export const POSE_INFO = {
  [POSE.OPEN]: { emoji: '🖐️', name: '五指张开' },
  [POSE.FIST]: { emoji: '✊', name: '握拳' },
  [POSE.POINT]: { emoji: '☝️', name: '食指' },
  [POSE.VICTORY]: { emoji: '✌️', name: '双指' },
  [POSE.PINCH]: { emoji: '🤏', name: '捏合' },
  [POSE.OTHER]: { emoji: '🤚', name: '识别中' },
  [POSE.NONE]: { emoji: '', name: '' }
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// Rate-limited follower (units per second): keeps continuous signals from jumping
function slew(v, target, up, down, dt) {
  return target > v ? Math.min(target, v + up * dt) : Math.max(target, v - down * dt);
}

let nextTrackId = 1;

class HandTrack {
  constructor(nowMs) {
    this.id = nextTrackId++;
    this.bornMs = nowMs;
    this.seenMs = nowMs;
    this.age = 0;
    this.missing = false;
    this.handed = '';

    this.imgFilter = new LandmarkFilter(21, 1.3, 9);
    this.worldFilter = new LandmarkFilter(21, 3.2, 45);
    this.landmarks = null; // filtered image landmarks (raw camera space, not mirrored)
    this.m = {}; // measurements (handFeatures.measureHand)
    this.fingers = createFingerState();

    this.votes = [];
    this.pose = POSE.NONE;
    this.rawPose = POSE.NONE;
    this.score = 0;
    this.count = 0;
    this.lastFistMs = -1e9;
    this.flat = false; // all four fingers extended
    this.upright = false; // firmly upright (Schmitt-triggered)
    this.prayer = false; // flat + upright + fingers together: what pressed palms look like

    // Screen-space state: mirrored like the preview, in frame heights (x spans 0..aspect)
    this.scale = 0;
    this.palmX = 0;
    this.palmY = 0;
    this.tipX = 0;
    this.tipY = 0;
    this.palmVx = 0;
    this.palmVy = 0;
    this.tipVx = 0;
    this.tipVy = 0;
    this.speed = 0; // palm speed in palm lengths / s
    this.hasPrev = false;

    this.tipTrail = new Trail(96);
    this.wag = new SwingCounter(0.3);
    this.wave = new SwingCounter(0.6);
    this.path = {};
    this.pointerTime = 0;
    this.wagSeen = 0;
  }

  get steady() {
    return this.speed < 2.4;
  }

  get isPointer() {
    return this.pose === POSE.POINT || this.pose === POSE.VICTORY;
  }

  update(det, aspect, nowMs, dt) {
    this.seenMs = nowMs;
    this.missing = false;
    this.age = (nowMs - this.bornMs) / 1000;
    this.handed = det.handed || this.handed;

    const img = this.imgFilter.apply(det.img, dt);
    const world = det.world ? this.worldFilter.apply(det.world, dt) : null;
    this.landmarks = img;

    const m = measureHand(img, world, aspect, this.m);
    updateFingerState(this.fingers, m);
    const { pose, score, count } = classifyPose(this.fingers, m);
    this.rawPose = pose;
    this.count = count;
    this.score += (score - this.score) * 0.35;

    // Majority vote over the last few frames
    this.votes.push(pose);
    if (this.votes.length > VOTE) this.votes.shift();
    let same = 0;
    for (let i = 0; i < this.votes.length; i++) if (this.votes[i] === pose) same++;
    if (same >= Math.min(3, this.votes.length) && pose !== this.pose) {
      this.pose = pose;
    }
    if (this.pose === POSE.FIST) this.lastFistMs = nowMs;

    this.flat = isFlat(this.fingers, m);
    this.upright = isFirmlyUpright(m, this.upright);
    this.prayer = this.flat && this.upright && this.fingers.together;
    // Forgiving variant for real-world prayer hands (tilted toward the camera, fingers slightly
    // apart). Still excludes a clearly fanned palm (fan 1.28+).
    this.prayerLoose = this.flat && m.dir.y < -0.25 && fingerFan(m) < 1.22;

    // Screen-space kinematics (mirrored)
    this.scale = this.scale > 0 ? this.scale + (m.scale - this.scale) * 0.25 : m.scale;
    const px = (1 - (img[0].x + img[5].x + img[9].x + img[13].x + img[17].x) / 5) * aspect;
    const py = (img[0].y + img[5].y + img[9].y + img[13].y + img[17].y) / 5;
    const tx = (1 - img[8].x) * aspect;
    const ty = img[8].y;
    if (this.hasPrev && dt > 0) {
      const k = Math.min(1, dt * 18);
      this.palmVx += ((px - this.palmX) / dt - this.palmVx) * k;
      this.palmVy += ((py - this.palmY) / dt - this.palmVy) * k;
      this.tipVx += ((tx - this.tipX) / dt - this.tipVx) * k;
      this.tipVy += ((ty - this.tipY) / dt - this.tipVy) * k;
    }
    this.palmX = px;
    this.palmY = py;
    this.tipX = tx;
    this.tipY = ty;
    this.hasPrev = true;
    this.speed = Math.hypot(this.palmVx, this.palmVy) / this.scale;

    const t = nowMs / 1000;
    this.wave.minSwing = 0.6 * this.scale;
    this.wave.push(t, px);

    if (this.isPointer) {
      this.pointerTime += dt;
      this.tipTrail.push(t, tx, ty);
      this.wag.minSwing = 0.3 * this.scale;
      this.wag.push(t, tx);
    } else if (this.pose !== POSE.OTHER) {
      // A different definite pose ends the stroke; a momentarily unreadable hand does not
      this.endStroke();
    }
  }

  endStroke() {
    this.pointerTime = 0;
    this.tipTrail.clear();
    this.wag.reset();
    this.wagSeen = 0;
  }
}

export class GestureEngine {
  constructor() {
    this.tracks = [];
    this.lastMs = 0;
    this.cooldownUntil = 0;
    this.holdKey = null;
    this.holdTime = 0;
    this.lastDoubleFistMs = -1e9;
    this.pinchHoldSec = 0;
    this.pinchArmedUntil = -1e9;
    this.lastStage = -1;
    this.aspect = 16 / 9;

    // Step 8 state
    this.wish = { active: false, waiting: '' }; // this frame's verdict, read by evaluate()
    this.wishHold = 0; // hold progress 0..1
    this.wishLevel = 0; // smoothed wishCharge
    this.heartLevel = 0; // smoothed heartCharge
    this.pairTrail = new Trail(48); // gap between two upright flat hands over time (palm lengths)
    this.pairMs = -1e9; // when such a pair was last seen
    this.pairGap = 0;
    this.pairX = 0;
    this.pairY = 0;
    this.pairScale = 0.1;
    this.pairCharge = 0;
    this.mergeUntil = -1e9;

    this.frame = {
      hands: [],
      hint: { active: false, key: null, emoji: '', label: '', progress: 0, waiting: '' },
      trigger: null,
      control: {
        spin: 0,
        wind: null,
        buildBoost: 0,
        wagTick: false,
        circleRate: 0,
        handCount: 0,
        handX: 0.5,
        handY: 0.5,
        tipX: null,
        tipY: null,
        openness: 0,
        pinchCharge: 0,
        starIgnited: 0,
        fistCharge: 0,
        heartCharge: 0,
        wishCharge: 0,
        snowScatter: false,
        activeHold: 0
      },
      readout: { pose: POSE.NONE, emoji: '', name: '', score: 0, count: 0 }
    };
  }

  reset() {
    this.tracks = [];
    this.holdKey = null;
    this.holdTime = 0;
    this.pinchHoldSec = 0;
    this.pinchArmedUntil = -1e9;
    this.cooldownUntil = 0;
    this.wish.active = false;
    this.wish.waiting = '';
    this.wishHold = 0;
    this.wishLevel = 0;
    this.heartLevel = 0;
    this.pairTrail.clear();
    this.pairMs = -1e9;
    this.mergeUntil = -1e9;
    const c = this.frame.control;
    c.heartCharge = 0;
    c.wishCharge = 0;
    c.activeHold = 0;
  }

  // detections: [{ img: Landmark[21], world: Landmark[21] | null, handed: string, score: number }]
  // ctx: { stage, treeBuild, lightsProgress }
  update(detections, aspect, nowMs, ctx) {
    const dt = this.lastMs ? clamp((nowMs - this.lastMs) / 1000, 0.004, 0.1) : 1 / 30;
    this.lastMs = nowMs;
    this.aspect = aspect;

    this.assign(this.dedupe(detections, aspect), aspect, nowMs, dt);

    const frame = this.frame;
    frame.trigger = null;
    frame.hands.length = 0;
    for (const tr of this.tracks) {
      if (tr.landmarks) frame.hands.push(tr);
    }

    const live = [];
    for (const tr of this.tracks) {
      if (!tr.missing && tr.age >= MIN_TRACK_AGE && tr.scale >= MIN_SCALE) live.push(tr);
    }

    if (live.length === 2 && live[0].pose === POSE.FIST && live[1].pose === POSE.FIST) {
      this.lastDoubleFistMs = nowMs;
    }

    const stageChanged = ctx.stage !== this.lastStage;

    // Every hand dropped out for a moment while its track is still coasting. The model misses
    // frames now and then (more so on hard poses such as pressed palms), so hold the previous
    // frame's hint, readout and pose-like signals instead of flashing them to zero; only the
    // motion-derived signals are cleared. Nothing can trigger or build up progress meanwhile.
    if (live.length === 0 && !stageChanged) {
      let coasting = false;
      for (const tr of this.tracks) {
        if (tr.missing && tr.age >= MIN_TRACK_AGE && tr.scale >= MIN_SCALE) coasting = true;
      }
      if (coasting) {
        const c = frame.control;
        c.spin = 0;
        c.wind = null;
        c.buildBoost = 0;
        c.wagTick = false;
        c.circleRate = 0;
        return frame;
      }
    }

    this.updateControl(live, nowMs, dt, ctx);
    this.updateWish(live, nowMs, dt, ctx);
    this.updateReadout(live);

    if (stageChanged) {
      // The step changed (gesture, click or reset): start the next hold from zero
      this.lastStage = ctx.stage;
      this.holdKey = null;
      this.holdTime = 0;
      this.pinchHoldSec = 0;
      this.pinchArmedUntil = -1e9;
      this.mergeUntil = -1e9;
      for (const tr of this.tracks) tr.endStroke();
    }

    // Track Stage 2 pinch-to-light arming state before evaluate() so starIgnited reflects live core glow
    if (ctx.stage === 2 && ctx.treeBuild >= 0.72 && nowMs >= this.cooldownUntil) {
      const pinching = live.some((tr) => tr.pose === POSE.PINCH);
      if (pinching) {
        this.pinchHoldSec = Math.min(1, this.pinchHoldSec + dt);
        if (this.pinchHoldSec >= 0.16) {
          this.pinchArmedUntil = nowMs + 1800;
        }
      } else if (nowMs > this.pinchArmedUntil) {
        this.pinchHoldSec = Math.max(0, this.pinchHoldSec - dt * 2.5);
      }
      frame.control.starIgnited =
        nowMs <= this.pinchArmedUntil
          ? 1
          : pinching
            ? clamp(this.pinchHoldSec / 0.18, 0.25, 1)
            : 0;
    } else {
      frame.control.starIgnited = 0;
    }

    const hint = frame.hint;
    hint.active = false;
    hint.progress = 0;
    hint.waiting = '';
    hint.key = null;

    if (nowMs < this.cooldownUntil || live.length === 0) {
      this.decayHold(dt);
      return frame;
    }

    const cand = this.evaluate(live, nowMs, ctx);
    if (!cand) {
      this.decayHold(dt);
      return frame;
    }
    if (cand.waiting) {
      hint.waiting = cand.waiting;
      this.decayHold(dt);
      return frame;
    }

    if (this.holdKey === cand.key) this.holdTime += dt;
    else {
      this.holdKey = cand.key;
      this.holdTime = dt;
    }
    const progress = Math.max(cand.progress || 0, cand.hold > 0 ? this.holdTime / cand.hold : 0);
    hint.active = true;
    hint.key = cand.key;
    hint.emoji = cand.emoji;
    hint.label = cand.label;
    hint.progress = Math.min(1, progress);
    frame.control.activeHold = hint.progress;
    if (cand.key === 'heart' || cand.key === 'fheart') {
      this.heartLevel = Math.max(this.heartLevel, hint.progress);
      frame.control.heartCharge = this.heartLevel;
    }

    if (progress >= 1) {
      this.holdKey = null;
      this.holdTime = 0;
      this.cooldownUntil = nowMs + COOLDOWN_MS;
      frame.trigger = { stage: ctx.stage + 1, label: cand.label, emoji: cand.emoji };
    }
    return frame;
  }

  decayHold(dt) {
    this.holdTime = Math.max(0, this.holdTime - dt * 2.5);
    if (this.holdTime === 0) this.holdKey = null;
  }

  // MediaPipe occasionally reports the same physical hand twice. Detections labelled Left + Right
  // are never collapsed: on the rare frames where pressed palms do come back as two hands they sit
  // on top of each other, and the two-hand prayer path needs both.
  dedupe(detections, aspect) {
    if (detections.length < 2) return detections;
    const a = detections[0];
    const b = detections[1];
    if (a.handed && b.handed && a.handed !== b.handed) return detections;
    const dx = (a.img[9].x - b.img[9].x) * aspect;
    const dy = a.img[9].y - b.img[9].y;
    const wx = (a.img[0].x - b.img[0].x) * aspect;
    const wy = a.img[0].y - b.img[0].y;
    const size = Math.hypot((a.img[0].x - a.img[9].x) * aspect, a.img[0].y - a.img[9].y);
    if (Math.hypot(dx, dy) < size * 0.25 && Math.hypot(wx, wy) < size * 0.25) {
      return [(a.score || 0) >= (b.score || 0) ? a : b];
    }
    return detections;
  }

  assign(detections, aspect, nowMs, dt) {
    const used = new Array(detections.length).fill(false);
    for (const tr of this.tracks) tr.missing = true;

    // Greedy nearest-palm matching, closest pairs first
    const pairs = [];
    for (let t = 0; t < this.tracks.length; t++) {
      const tr = this.tracks[t];
      for (let d = 0; d < detections.length; d++) {
        const img = detections[d].img;
        const px = (1 - (img[0].x + img[5].x + img[9].x + img[13].x + img[17].x) / 5) * aspect;
        const py = (img[0].y + img[5].y + img[9].y + img[13].y + img[17].y) / 5;
        const dist = Math.hypot(px - tr.palmX, py - tr.palmY);
        if (dist < Math.max(0.22, tr.scale * 2.6)) pairs.push({ t, d, dist });
      }
    }
    pairs.sort((p, q) => p.dist - q.dist);
    const taken = new Array(this.tracks.length).fill(false);
    for (const p of pairs) {
      if (taken[p.t] || used[p.d]) continue;
      taken[p.t] = true;
      used[p.d] = true;
      this.tracks[p.t].update(detections[p.d], aspect, nowMs, dt);
    }

    for (let d = 0; d < detections.length; d++) {
      if (used[d]) continue;
      const tr = new HandTrack(nowMs);
      tr.update(detections[d], aspect, nowMs, dt);
      this.tracks.push(tr);
    }

    this.tracks = this.tracks.filter((tr) => nowMs - tr.seenMs <= TRACK_COAST_MS);
    this.tracks.sort((p, q) => p.palmX - q.palmX);
  }

  updateControl(live, nowMs, dt, ctx) {
    const c = this.frame.control;
    c.spin = 0;
    c.wind = null;
    c.buildBoost = 0;
    c.wagTick = false;
    c.circleRate = 0;
    c.handCount = live.length;
    c.tipX = null;
    c.tipY = null;
    c.openness = 0;
    c.pinchCharge = 0;
    c.fistCharge = 0;
    c.snowScatter = false;
    c.activeHold = 0;
    const t = nowMs / 1000;
    let heart = 0;

    if (live.length > 0) {
      let sx = 0;
      let sy = 0;
      let openSum = 0;
      let fistMax = 0;
      let pinchMax = 0;

      for (const tr of live) {
        sx += tr.palmX / this.aspect;
        sy += tr.palmY;
        const m = tr.m;
        const avgOpen = (m.open[1] + m.open[2] + m.open[3] + m.open[4]) * 0.25;
        openSum += avgOpen;
        if (tr.pose === POSE.FIST) fistMax = 1;
        else if (avgOpen < 0.35) fistMax = Math.max(fistMax, (0.35 - avgOpen) / 0.35);

        // Continuous pinch closeness (0..1) so stardust converges smoothly as thumb & index meet
        if (m.bend[1] < 2.4) {
          const pc = clamp((0.62 - m.pinch2D) / 0.44, 0, 1);
          if (pc > pinchMax) pinchMax = pc;
        }

        if (tr.isPointer) {
          c.tipX = clamp(tr.tipX / this.aspect, 0, 1);
          c.tipY = clamp(tr.tipY, 0, 1);
          const path = analyzePath(tr.tipTrail, t, 1.1, tr.path);
          const radius = path.radius / tr.scale;
          const circling = radius > 0.14 && path.roundness > 0.26 && path.duration > 0.22;
          if (circling) {
            const rate = path.winding / path.duration; // turns / s, + = clockwise on screen
            if (Math.abs(rate) > Math.abs(c.circleRate)) c.circleRate = rate;
          } else {
            // A straight finger stroke turns the tree in the direction of the stroke
            const vx = tr.tipVx / tr.scale;
            if (Math.abs(vx) > 0.9 && Math.abs(vx) > Math.abs(c.spin)) c.spin = vx;
          }
          if (tr.wag.count > tr.wagSeen) {
            if (path.spreadX > path.spreadY * 1.1 || path.n < 6) c.wagTick = true;
          }
          tr.wagSeen = tr.wag.count;
        } else if (tr.count >= 3 && tr.pose !== POSE.PINCH) {
          const vx = tr.palmVx / tr.scale;
          if (Math.abs(vx) > 0.55) c.wind = vx;
          if (isLevelOrDrooping(m) || Math.abs(vx) > 1.1) c.snowScatter = true;
        }
      }

      c.handX = clamp(sx / live.length, 0, 1);
      c.handY = clamp(sy / live.length, 0, 1);
      c.openness = clamp(openSum / live.length, 0, 1);
      c.fistCharge = fistMax;
      c.pinchCharge = pinchMax;

      // Two-hand heart proximity signal (the wish signal lives in updateWish)
      if (live.length >= 2) {
        const A = live[0].landmarks;
        const B = live[1].landmarks;
        const sc = (live[0].scale + live[1].scale) * 0.5;
        const idxGap = Math.hypot((A[8].x - B[8].x) * this.aspect, A[8].y - B[8].y) / sc;
        const thumbGap = Math.hypot((A[4].x - B[4].x) * this.aspect, A[4].y - B[4].y) / sc;
        heart = clamp((1.5 - Math.max(idxGap, thumbGap)) / 1.0, 0, 1);
      }
    }

    // Follows the hands closely but falls back over ~0.3 s instead of snapping to zero
    this.heartLevel = slew(this.heartLevel, heart, 8, 3, dt);
    c.heartCharge = this.heartLevel;

    if (ctx.stage === 2) c.buildBoost = Math.min(2.8, Math.abs(c.circleRate));
  }

  updateReadout(live) {
    const r = this.frame.readout;
    if (live.length === 0) {
      r.pose = POSE.NONE;
      r.emoji = '';
      r.name = '';
      r.score = 0;
      r.count = 0;
      return;
    }
    // Prefer the hand that is doing something other than resting open
    let best = live[0];
    for (const tr of live) {
      if (best.pose === POSE.OPEN && tr.pose !== POSE.OPEN) best = tr;
    }
    const info = POSE_INFO[best.pose] || POSE_INFO[POSE.OTHER];
    r.pose = best.pose;
    r.emoji = info.emoji;
    r.name = info.name;
    r.score = best.score;
    r.count = live.length;
  }

  // Two-hand heart: curled index fingers meet at the top, straight thumbs meet at the point below.
  // Real photos measure index gap 0.07-0.27, thumb gap 0.11-0.42 and a thumb drop of 0.57-0.92 palm
  // lengths; two unrelated hands are 2+ palm lengths apart at the index tips.
  isHeart(a, b, aspect) {
    if (a.m.open[0] < 0.35 || b.m.open[0] < 0.35) return false;
    const A = a.landmarks;
    const B = b.landmarks;
    const s = (a.scale + b.scale) * 0.5;
    const gap = (i) => Math.hypot((A[i].x - B[i].x) * aspect, A[i].y - B[i].y) / s;
    const drop = (A[4].y - A[8].y + (B[4].y - B[8].y)) * 0.5 / s;
    return gap(8) < 0.6 && gap(4) < 0.7 && drop > 0.35 && gap(0) > 1.2;
  }

  // Two-hand prayer / wish pose 🙏: both hands upright with fingers extended, palms & wrists pressed
  // close together (clearly distinct from two-hand heart where wrists are >1.2 palm lengths apart).
  // The model rarely keeps both hands once the palms touch, so this is the secondary way in; `loose`
  // widens the gaps right after the hands were seen closing in on each other.
  isPrayer(a, b, aspect, loose = 1) {
    // forgiving: hands tilted toward the camera still count (dir.y < -0.2)
    if (a.m.dir.y > -0.2 || b.m.dir.y > -0.2) return false;
    if (a.m.open[1] < 0.35 || b.m.open[1] < 0.35 || a.m.open[2] < 0.35 || b.m.open[2] < 0.35) return false;
    const A = a.landmarks;
    const B = b.landmarks;
    const s = (a.scale + b.scale) * 0.5;
    const gap = (i) => Math.hypot((A[i].x - B[i].x) * aspect, A[i].y - B[i].y) / s;
    return gap(0) < 1.05 * loose && gap(9) < 0.92 * loose && Math.min(gap(8), gap(12)) < 0.95 * loose;
  }

  // Step 8, run every frame: decides whether the hands form a prayer right now, integrates the hold
  // (wishHold, 0..1) and derives the smooth wishCharge signal for the animation.
  //
  // Ways in, all feeding the same progress so switching between them never restarts the hold:
  //   pair    both hands tracked, upright and pressed together            (rare with the real model)
  //   single  one upright flat hand with the fingers together, held still  (what the model returns)
  //   merged  the single case right after two upright flat hands were seen closing in and one of the
  //           two detections vanished: strong evidence of palms closing, so the hold is shorter
  updateWish(live, nowMs, dt, ctx) {
    const w = this.wish;
    w.active = false;
    w.waiting = '';
    const t = nowMs / 1000;
    let rate = 0;
    let approach = 0;
    let pair = false;
    let lone = null; // prayer-shaped hand
    let flat = null; // flat hand that is not (yet) prayer-shaped

    if (live.length >= 2) {
      const a = live[0];
      const b = live[1];
      if (a.m.dir.y < -0.2 && b.m.dir.y < -0.2) {
        const A = a.landmarks;
        const B = b.landmarks;
        const sc = (a.scale + b.scale) * 0.5;
        const wristGap = Math.hypot((A[0].x - B[0].x) * this.aspect, A[0].y - B[0].y) / sc;
        const palmGap = Math.hypot((A[9].x - B[9].x) * this.aspect, A[9].y - B[9].y) / sc;
        approach = clamp((1.35 - Math.max(palmGap, wristGap)) / 0.85, 0, 1);
        if (a.count >= 3 && b.count >= 3) {
          // Two raised flat hands: the user is bringing them together (or still holding them apart)
          pair = true;
          if (nowMs - this.pairMs > 500) this.pairTrail.clear();
          this.pairTrail.push(t, palmGap, 0);
          this.pairMs = nowMs;
          this.pairGap = palmGap;
          this.pairX = (a.palmX + b.palmX) * 0.5;
          this.pairY = (a.palmY + b.palmY) * 0.5;
          this.pairScale = sc;
          this.pairCharge = approach;
          if (this.isPrayer(a, b, this.aspect, nowMs < this.mergeUntil ? 1.45 : 1)) {
            w.active = true;
            rate = 1 / WISH_HOLD_PAIR;
          } else {
            w.waiting = '双手慢慢合在一起';
          }
        }
      }
    }

    if (!pair) {
      if (live.length === 1 && nowMs - this.pairMs <= MERGE_LINK_MS) {
        // One of the two hands has just vanished. If the pair was already touching, or was closing
        // in during the last moments, and the survivor sits where the hands met, the two detections
        // merged into one: palms pressed together. (A hand that is simply lowered leaves no approach.)
        const tr = live[0];
        const closing = this.pairTrail.maxXSince(t - 0.8) - this.pairGap;
        const dist = Math.hypot(tr.palmX - this.pairX, tr.palmY - this.pairY) / this.pairScale;
        const met = this.pairGap <= 1.1 || (closing >= 0.35 && this.pairGap <= 2.2);
        if (met && dist <= this.pairGap * 0.5 + 0.6) this.mergeUntil = nowMs + MERGE_WINDOW_MS;
        this.pairMs = -1e9;
      }

      for (const tr of live) {
        if (tr.prayer || tr.prayerLoose) {
          lone = tr;
          if (tr.prayer) break;
        }
        // Coach flat hands only; an OK sign also has three fingers up but is clearly something else
        if (tr.flat && !flat && tr.pose !== POSE.PINCH) flat = tr;
      }
      if (lone) {
        if (lone.steady) {
          w.active = true;
          const hold = nowMs < this.mergeUntil ? WISH_HOLD_MERGED : lone.prayer ? WISH_HOLD_SINGLE : WISH_HOLD_LOOSE;
          rate = 1 / hold;
        } else {
          w.waiting = '保持合十，稍停片刻';
        }
      } else if (flat) {
        w.waiting = flat.upright ? '并拢手指，双手合十' : '指尖朝上，双手合十';
      }
    }

    if (ctx.stage < 7) {
      this.wishHold = 0;
    } else if (w.active && !(ctx.stage === 7 && nowMs < this.cooldownUntil)) {
      this.wishHold = Math.min(1, this.wishHold + dt * rate);
    } else {
      this.wishHold = Math.max(0, this.wishHold - dt * WISH_DECAY);
    }

    // wishCharge: two hands approaching raise it gently, the hold carries it to 1, and it falls back
    // over about half a second once the hands part. Kept alive after the wish while the pose lasts.
    let target = approach;
    if (ctx.stage >= 7) {
      target = Math.max(target, this.wishHold);
      // Bridge the moment two detections merge into one (the hold restarts from the pair's level)
      if (nowMs < this.mergeUntil && (lone || (flat && flat.upright))) target = Math.max(target, this.pairCharge);
    }
    this.wishLevel = slew(this.wishLevel, target, 5, 1.8, dt);
    this.frame.control.wishCharge = this.wishLevel;
  }

  // Returns the gesture candidate for the current step, or null
  evaluate(live, nowMs, ctx) {
    const t = nowMs / 1000;
    const stage = ctx.stage;

    if (stage === 0) {
      for (const tr of live) {
        if (tr.pose !== POSE.OPEN || !isUpright(tr.m)) continue;
        if (nowMs - tr.lastFistMs < 1100) {
          return { key: 'burst', emoji: '✊→🖐️', label: '破拳张掌 · 召唤星环', hold: 0.07 };
        }
        if (tr.steady) return { key: 'open', emoji: '🖐️', label: '五指张开 · 召唤星环', hold: 0.7 };
      }
      return null;
    }

    if (stage === 1) {
      // Strictly requires real circling motion; a still pointing finger must NOT fill the progress bar!
      let best = null;
      let hasPointer = false;
      for (const tr of live) {
        if (!tr.isPointer) continue;
        hasPointer = true;
        // Keep enough trajectory for slower circles, and require about 1.5 turns instead of a short arc.
        const path = analyzePath(tr.tipTrail, t, 2.0, tr.path);
        const round = path.radius / tr.scale > 0.15 && path.roundness > 0.28;
        const turns = round ? Math.abs(path.winding) : 0;
        if (turns > 0.08) {
          const progress = turns / 1.35;
          if (!best || progress > best.progress) {
            best = { key: 'circle', emoji: '☝️', label: '画圈筑树 · 升起扫描光环', hold: 0, progress };
          }
        }
      }
      if (best) return best;
      return hasPointer ? { waiting: '请用食指在空中画圈' } : null;
    }

    if (stage === 2) {
      const pinching = live.some((tr) => tr.pose === POSE.PINCH);
      if (ctx.treeBuild < 0.72) return pinching ? { waiting: '松枝还在生长，稍等一下再捏' } : null;

      // Phase 2: once pinched long enough to ignite the star core, opening/separating fingers blooms radiance!
      const armed = nowMs <= this.pinchArmedUntil;
      if (armed && !pinching) {
        const opened = live.some(
          (tr) =>
            tr.pose !== POSE.PINCH &&
            tr.pose !== POSE.FIST &&
            tr.m.pinch2D > 0.3 &&
            (tr.count >= 2 || (tr.m.open[0] > 0.45 && tr.m.open[1] > 0.5))
        );
        if (opened) {
          return { key: 'star_bloom', emoji: '🖐️✨', label: '张开手指 · 星芒绽放！', hold: 0.04 };
        }
        return { key: 'pinch_lit', emoji: '🤏', label: '星核已点亮 · 张开手指绽放光芒', hold: 0, progress: 0.62 };
      }

      // Phase 1: pinching only lights the star core (progress caps at 0.62 until user opens fingers)
      if (pinching) {
        const litProg = clamp(0.18 + this.pinchHoldSec * 2.1, 0.18, 0.62);
        return {
          key: 'pinch_lit',
          emoji: '🤏',
          label: armed ? '星核已点亮 · 张开手指绽放光芒' : '指尖轻捏 · 点亮星核',
          hold: 0,
          progress: litProg
        };
      }
      return null;
    }

    if (stage === 3) {
      // Strictly requires real left-right wagging motion; holding the finger still keeps progress at 0!
      let best = null;
      let hasPointer = false;
      for (const tr of live) {
        if (!tr.isPointer) continue;
        hasPointer = true;
        const path = analyzePath(tr.tipTrail, t, 1.3, tr.path);
        const sideways = path.spreadX > path.spreadY * 1.15;
        // Four reversals mean two complete left-right trips; the longer window still allows slow wagging.
        const swings = sideways ? tr.wag.recent(t, 3.2) : 0;
        if (swings > 0) {
          // Include the physical backswing currently in progress, with no jumps between recognition points.
          const progress = (swings + tr.wag.pending(tr.tipX)) / 4;
          if (!best || progress > best.progress) {
            best = { key: 'wag', emoji: '☝️', label: '摇指绕灯 · 彩灯绕树而下', hold: 0, progress };
          }
        }
      }
      if (best) return best;
      return hasPointer ? { waiting: '请左右摇摆食指' } : null;
    }

    if (stage === 4) {
      const opens = live.filter((tr) => tr.pose === POSE.OPEN);
      if (opens.length === 0) return null;
      if (ctx.lightsProgress < 0.5) return { waiting: '彩灯还在缠绕，稍等一下' };
      if (live.length >= 2 && opens.length >= 2) {
        if (nowMs - this.lastDoubleFistMs < 1300) {
          return { key: 'bloom2', emoji: '✊✊→🙌', label: '双拳开花 · 礼物落下', hold: 0.07 };
        }
        // Only trigger steady two-open-palms when both palms are deliberately raised upright
        if (isUpright(opens[0].m) && isUpright(opens[1].m)) {
          return { key: 'open2', emoji: '🙌', label: '双手张开 · 礼物落下', hold: 0.75 };
        }
        return null;
      }
      if (live.length === 1 && nowMs - opens[0].lastFistMs < 1100) {
        return { key: 'bloom1', emoji: '✊→🖐️', label: '握拳开花 · 礼物落下', hold: 0.1 };
      }
      return null;
    }

    if (stage === 5) {
      if (live.length >= 2 && this.isHeart(live[0], live[1], this.aspect)) {
        return { key: 'heart', emoji: '🫶', label: '双手比心 · 唤来白鹿', hold: 0.55 };
      }
      for (const tr of live) {
        const f = tr.fingers.ext;
        if (tr.pose === POSE.PINCH && !f[2] && !f[3] && !f[4]) {
          return { key: 'fheart', emoji: '🫰', label: '指尖比心 · 唤来白鹿', hold: 0.8 };
        }
      }
      return null;
    }

    if (stage === 6) {
      for (const tr of live) {
        if (tr.count < 3 || tr.pose === POSE.PINCH) continue;
        if (tr.wave.recent(t, 1.6) >= 2) {
          return { key: 'wave', emoji: '👋', label: '挥手撒雪 · 细雪飘落', hold: 0.05 };
        }
        if (isLevelOrDrooping(tr.m)) {
          return { key: 'cloud', emoji: '🫳', label: '云手撒雪 · 细雪飘落', hold: 0.65 };
        }
      }
      return null;
    }

    if (stage === 7) {
      // Step 8: press both palms together 🙏 to make a wish. The verdict and the hold progress come
      // from updateWish(), which has already run for this frame.
      if (this.wish.active) {
        return { key: 'pray', emoji: '🙏', label: '双手合十 · 许下圣诞心愿', hold: 0, progress: this.wishHold };
      }
      return this.wish.waiting ? { waiting: this.wish.waiting } : null;
    }

    return null;
  }
}
