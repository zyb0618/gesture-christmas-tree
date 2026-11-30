// Camera + MediaPipe HandLandmarker front-end.
// Recognition itself lives in ./gesture/gestureEngine.js (pure logic); this file feeds it video
// frames and draws the hand overlay on top of the mirrored preview.

import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { GestureEngine } from './gesture/gestureEngine.js';

// Palm-ray + finger connections matching the reference video
export const VIDEO_HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [0, 9], [9, 10], [10, 11], [11, 12],
  [0, 13], [13, 14], [14, 15], [15, 16],
  [0, 17], [17, 18], [18, 19], [19, 20],
  [5, 9], [9, 13], [13, 17]
];

// Version of the WASM runtime used only if the local copy in /public/wasm is unavailable
const CDN_WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm';
const CDN_MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const TAU = Math.PI * 2;
const TRAIL_SECONDS = 0.6;

// Overlay palette: warm white for the resting skeleton and one gold accent for everything "live"
// (same golds as --gold-hi / --gold in style.css). The dark seat keeps thin strokes legible on a
// bright video image without resorting to heavy glows.
const GOLD_HI = '246, 220, 156';
const GOLD = '232, 196, 110';
const SEAT = 'rgba(8, 10, 14, ';
const FINGERTIPS = [4, 8, 12, 16, 20];

const reduceMotion =
  typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Geometry of a mirrored `object-fit: cover` video inside a target box
function coverBox(videoW, videoH, targetW, targetH, out) {
  if (!videoW || !videoH) {
    out.w = targetW;
    out.h = targetH;
    out.x = 0;
    out.y = 0;
    return out;
  }
  const videoAspect = videoW / videoH;
  if (videoAspect > targetW / targetH) {
    out.h = targetH;
    out.w = targetH * videoAspect;
    out.x = (targetW - out.w) * 0.5;
    out.y = 0;
  } else {
    out.w = targetW;
    out.h = targetW / videoAspect;
    out.x = 0;
    out.y = (targetH - out.h) * 0.5;
  }
  return out;
}

const _box = { x: 0, y: 0, w: 0, h: 0 };

// Draws the hand skeleton: thin warm-white bones, small joints and ringed fingertips.
//   hands: array of 21-landmark arrays (raw camera space, not mirrored)
//   warmth: 0..1 per hand (optional) tints the skeleton gold while a gesture is being held
export function drawVideoHandSkeleton(ctx, hands, videoW, videoH, canvasW, canvasH, dpr = 1, warmth = null) {
  if (!hands || hands.length === 0) return;
  const b = coverBox(videoW, videoH, canvasW, canvasH, _box);
  const bx = b.x;
  const by = b.y;
  const bw = b.w;
  const bh = b.h;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let h = 0; h < hands.length; h++) {
    const lms = hands[h];
    if (!lms) continue;
    const X = (i) => bx + (1 - lms[i].x) * bw;
    const Y = (i) => by + lms[i].y * bh;

    const palmPx = Math.hypot(X(0) - X(9), Y(0) - Y(9));
    const lineW = Math.max(1.1 * dpr, Math.min(2.2 * dpr, palmPx * 0.02));
    const dotR = Math.max(1.5 * dpr, Math.min(3.2 * dpr, palmPx * 0.032));
    const w = Math.max(0, Math.min(1, warmth ? warmth[h] || 0 : 0));
    // warm white (255, 250, 240) -> gold highlight (250, 222, 154)
    const tint = `${Math.round(255 - 5 * w)}, ${Math.round(250 - 28 * w)}, ${Math.round(240 - 86 * w)}`;

    const bones = () => {
      ctx.beginPath();
      for (let i = 0; i < VIDEO_HAND_CONNECTIONS.length; i++) {
        const [p, q] = VIDEO_HAND_CONNECTIONS[i];
        ctx.moveTo(X(p), Y(p));
        ctx.lineTo(X(q), Y(q));
      }
    };
    const dots = (grow) => {
      ctx.beginPath();
      for (let i = 0; i < 21; i++) {
        const isTip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
        const r = (isTip ? dotR * 1.25 : dotR * 0.8) + grow;
        const x = X(i);
        const y = Y(i);
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, TAU);
      }
    };

    // 1) dark seat under bones and joints
    ctx.shadowBlur = 0;
    ctx.strokeStyle = `${SEAT}0.3)`;
    ctx.lineWidth = lineW + 1.6 * dpr;
    bones();
    ctx.stroke();
    ctx.fillStyle = `${SEAT}0.3)`;
    dots(0.9 * dpr);
    ctx.fill();

    // 2) bones; the glow only appears while a gesture is charging
    ctx.strokeStyle = `rgba(${tint}, 0.92)`;
    ctx.lineWidth = lineW;
    if (w > 0.02) {
      ctx.shadowColor = `rgba(${GOLD}, ${(0.75 * w).toFixed(3)})`;
      ctx.shadowBlur = 7 * w * dpr;
    }
    bones();
    ctx.stroke();

    // 3) joints, then a gold ring on each fingertip
    ctx.fillStyle = `rgb(${tint})`;
    dots(0);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = `rgba(${GOLD_HI}, ${(0.7 + 0.3 * w).toFixed(3)})`;
    ctx.lineWidth = Math.max(0.9 * dpr, lineW * 0.6);
    ctx.beginPath();
    for (let f = 0; f < 5; f++) {
      const i = FINGERTIPS[f];
      const r = dotR * 1.25 + 1.6 * dpr;
      const x = X(i);
      const y = Y(i);
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, TAU);
    }
    ctx.stroke();
  }

  ctx.restore();
}

// Golden fairy-dust trail behind a pointing index finger.
//   tracks: GestureEngine hand tracks
export function drawFingerTrails(ctx, tracks, aspect, videoW, videoH, canvasW, canvasH, dpr, nowSec) {
  if (!tracks || tracks.length === 0) return;
  const b = coverBox(videoW, videoH, canvasW, canvasH, _box);
  const bx = b.x;
  const by = b.y;
  const bw = b.w;
  const bh = b.h;

  ctx.save();
  // Butt caps: the ribbon is stroked one translucent segment at a time, round caps would bead it
  ctx.lineCap = 'butt';
  for (const tr of tracks) {
    const trail = tr.tipTrail;
    const n = trail.countSince(nowSec - TRAIL_SECONDS);
    if (n < 2 || !tr.isPointer) continue;
    const base = Math.max(1.6 * dpr, tr.scale * bh * 0.045);

    // pass 0: soft additive glow, pass 1: thin opaque core that also reads on a bright background
    for (let pass = 0; pass < 2; pass++) {
      ctx.globalCompositeOperation = pass === 0 ? 'lighter' : 'source-over';
      let px = 0;
      let py = 0;
      for (let i = n - 1; i >= 0; i--) {
        const k = trail.at(i);
        const x = bx + (trail.x[k] / aspect) * bw;
        const y = by + trail.y[k] * bh;
        const life = 1 - (nowSec - trail.t[k]) / TRAIL_SECONDS;
        if (i < n - 1 && life > 0) {
          if (pass === 0) {
            ctx.strokeStyle = `rgba(${GOLD}, ${(0.34 * life * life).toFixed(3)})`;
            ctx.lineWidth = base * (0.7 + 1.5 * life);
          } else {
            ctx.strokeStyle = `rgba(255, 238, 190, ${(0.92 * life).toFixed(3)})`;
            ctx.lineWidth = Math.max(0.8 * dpr, base * (0.14 + 0.42 * life));
          }
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
        // Sparse sparkles: deterministic per sample so they do not shimmer between frames
        if (pass === 0 && life > 0 && (k * 7) % 3 === 0) {
          const jx = Math.sin(k * 12.9898) * base * 2.2;
          const jy = Math.cos(k * 78.233) * base * 2.2 + (1 - life) * base * 3.2;
          ctx.fillStyle = `rgba(255, 240, 200, ${(0.75 * life).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(x + jx, y + jy, base * 0.3 * (0.4 + life), 0, TAU);
          ctx.fill();
        }
        px = x;
        py = y;
      }
    }
  }
  ctx.restore();
}

export class HandGestureController {
  constructor({ videoEl, overlayCanvas, onGestureStage, onFrame, onStatus }) {
    this.videoEl = videoEl;
    this.overlayCanvas = overlayCanvas;
    this.overlayCtx = overlayCanvas.getContext('2d');
    this.onGestureStage = onGestureStage || (() => {});
    this.onFrame = onFrame || (() => {});
    this.onStatus = onStatus || (() => {});

    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this.lastVideoTime = -1;
    this.lastDetectMs = 0;

    this.gesture = new GestureEngine();
    this.frame = null; // latest GestureEngine frame
    this.latestHands = []; // filtered landmark arrays, for the recorder
    this.latestTracks = [];
    this.aspect = 16 / 9;
    this.ringProgress = 0;
    this.flash = 0;
    this.inferenceMs = 0;
  }

  async initModel() {
    this.onStatus('loading', '正在加载本地手势模型…');
    const base = import.meta.env.BASE_URL;
    const localWasm = `${base}wasm`;
    let hasLocalWasm = false;
    try {
      // forVisionTasks() can return successfully before its loader discovers a missing WASM file.
      // Probe first so lightweight deployments without /wasm reliably use the official CDN.
      const probe = await fetch(`${localWasm}/vision_wasm_internal.js`, { method: 'HEAD' });
      hasLocalWasm = probe.ok;
    } catch {
      hasLocalWasm = false;
    }
    const wasmPaths = hasLocalWasm ? [localWasm, CDN_WASM] : [CDN_WASM];
    const modelPaths = [`${base}models/hand_landmarker.task`, CDN_MODEL];

    let vision = null;
    for (const wp of wasmPaths) {
      try {
        vision = await FilesetResolver.forVisionTasks(wp);
        break;
      } catch (err) {
        console.warn('WASM path fallback:', wp, err);
      }
    }
    if (!vision) throw new Error('无法加载 MediaPipe Vision WASM 运行时');

    const options = (modelAssetPath, delegate) => ({
      baseOptions: { modelAssetPath, delegate },
      runningMode: 'VIDEO',
      numHands: 2,
      // Library defaults. Phantom detections are filtered downstream (track age, pose voting)
      // instead, because a stricter detector misses hands in dim rooms.
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5
    });

    for (const mp of modelPaths) {
      for (const delegate of ['GPU', 'CPU']) {
        try {
          this.landmarker = await HandLandmarker.createFromOptions(vision, options(mp, delegate));
          return;
        } catch (err) {
          console.warn(`Hand model init failed (${delegate}):`, mp, err);
        }
      }
    }
    throw new Error('手势模型初始化失败');
  }

  async startCamera() {
    if (!this.landmarker) await this.initModel();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.onStatus('demo', '当前环境不支持摄像头，可点击右侧步骤体验');
      return false;
    }

    try {
      this.onStatus('requesting', '请允许浏览器访问摄像头');
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        audio: false
      });
      this.videoEl.srcObject = this.stream;
      await this.videoEl.play();
      this.running = true;
      this.gesture.reset();
      this.onStatus('ready', '手势追踪已就绪');
      return true;
    } catch (err) {
      console.warn('Camera unavailable:', err);
      this.running = false;
      this.onStatus('demo', '没有可用的摄像头，可点击右侧步骤体验');
      return false;
    }
  }

  resizeOverlay() {
    const rect = this.overlayCanvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(100, Math.floor(rect.width * dpr));
    const h = Math.max(100, Math.floor(rect.height * dpr));
    if (this.overlayCanvas.width !== w || this.overlayCanvas.height !== h) {
      this.overlayCanvas.width = w;
      this.overlayCanvas.height = h;
    }
  }

  // engine: the tree engine (read for stage / progress, never written here)
  processFrame(nowMs, dt, engine) {
    const video = this.videoEl;
    if (!this.running || !this.landmarker || video.readyState < 2) return;

    if (video.currentTime !== this.lastVideoTime && video.videoWidth > 0) {
      this.lastVideoTime = video.currentTime;
      this.aspect = video.videoWidth / video.videoHeight;

      const t0 = performance.now();
      let result = null;
      try {
        result = this.landmarker.detectForVideo(video, nowMs);
      } catch (err) {
        console.warn('Hand detection failed for a frame:', err);
      }
      this.inferenceMs += (performance.now() - t0 - this.inferenceMs) * 0.1;

      const detections = [];
      if (result && result.landmarks) {
        for (let i = 0; i < result.landmarks.length; i++) {
          const handed = result.handedness?.[i]?.[0];
          detections.push({
            img: result.landmarks[i],
            world: result.worldLandmarks?.[i] || null,
            handed: handed?.categoryName || '',
            score: handed?.score || 0
          });
        }
      }

      const frame = this.gesture.update(detections, this.aspect, nowMs, {
        stage: engine.stage,
        treeBuild: engine.treeBuild,
        lightsProgress: engine.lightsProgress
      });
      this.frame = frame;
      this.latestTracks = frame.hands;
      this.latestHands = frame.hands.map((tr) => tr.landmarks);

      if (frame.trigger) {
        this.flash = 1;
        this.onGestureStage(frame.trigger.stage, frame.trigger);
      }
      this.onFrame(frame);
    }

    this.drawOverlay(nowMs, dt);
  }

  drawOverlay(nowMs, dt) {
    const { overlayCanvas: canvas, overlayCtx: ctx, videoEl: video, frame } = this;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!frame || frame.hands.length === 0) {
      this.ringProgress = 0;
      this.flash = 0;
      return;
    }

    const target = frame.hint.active ? frame.hint.progress : 0;
    this.ringProgress += (target - this.ringProgress) * Math.min(1, dt * 14);
    this.flash = Math.max(0, this.flash - dt * 2.2);
    const warm = Math.max(this.ringProgress, this.flash);

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    drawFingerTrails(ctx, this.latestTracks, this.aspect, vw, vh, canvas.width, canvas.height, dpr, nowMs / 1000);
    drawVideoHandSkeleton(ctx, this.latestHands, vw, vh, canvas.width, canvas.height, dpr, this.latestHands.map(() => warm));

    // Tactile micro-feedback on the hand itself: pinch spark between thumb & index, or snow motes under cloud-hand
    const ctrl = frame.control;
    if (ctrl && (ctrl.pinchCharge > 0.45 || ctrl.snowScatter)) {
      const b = coverBox(vw, vh, canvas.width, canvas.height, _box);
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const tr of this.latestTracks) {
        const lms = tr.landmarks;
        if (!lms) continue;
        if (ctrl.pinchCharge > 0.45 && tr.m.bend[1] < 2.4) {
          const mx = b.x + (1 - (lms[4].x + lms[8].x) * 0.5) * b.w;
          const my = b.y + ((lms[4].y + lms[8].y) * 0.5) * b.h;
          const k = (ctrl.pinchCharge - 0.45) / 0.55;
          const r = (4 + 8 * k) * dpr;
          const grad = ctx.createRadialGradient(mx, my, 0, mx, my, r);
          grad.addColorStop(0, `rgba(255, 248, 210, ${(0.9 * k).toFixed(3)})`);
          grad.addColorStop(1, 'rgba(255, 200, 100, 0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(mx, my, r, 0, TAU);
          ctx.fill();
        }
        if (ctrl.snowScatter && tr.count >= 3) {
          const tSec = nowMs / 1000;
          for (let f = 0; f < 4; f++) {
            const tipIdx = [8, 12, 16, 20][f];
            const tx = b.x + (1 - lms[tipIdx].x) * b.w;
            const ty = b.y + lms[tipIdx].y * b.h;
            const drop = ((tSec * 2.4 + f * 0.37) % 1);
            const fy = ty + drop * 26 * dpr;
            const fx = tx + Math.sin(tSec * 4 + f * 2) * 5 * dpr;
            ctx.fillStyle = `rgba(215, 238, 255, ${((1 - drop) * 0.85).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(fx, fy, (1.6 + (1 - drop) * 1.4) * dpr, 0, TAU);
            ctx.fill();
          }
        }
      }
      ctx.restore();
    }

    // Hold-progress ring around each palm, plus a burst ring when a step fires
    if (this.ringProgress > 0.03 || this.flash > 0.01) {
      const b = coverBox(vw, vh, canvas.width, canvas.height, _box);
      const rings = this._rings || (this._rings = [{ x: 0, y: 0, r: 0 }, { x: 0, y: 0, r: 0 }]);
      let count = 0;
      for (const tr of this.latestTracks) {
        if (count >= rings.length) break;
        const ring = rings[count++];
        ring.x = b.x + (tr.palmX / this.aspect) * b.w;
        ring.y = b.y + tr.palmY * b.h;
        ring.r = Math.max(18 * dpr, tr.scale * b.h * 1.15);
      }
      // A hand held right up to the lens must not push the ring out of the pane
      const maxR = Math.min(canvas.width, canvas.height) * 0.46;
      // Two hands working together (heart, prayer...) share one ring instead of two tangled ones
      if (count === 2) {
        const d = Math.hypot(rings[0].x - rings[1].x, rings[0].y - rings[1].y);
        if (d < rings[0].r + rings[1].r) {
          rings[0].x = (rings[0].x + rings[1].x) * 0.5;
          rings[0].y = (rings[0].y + rings[1].y) * 0.5;
          rings[0].r = d * 0.5 + Math.max(rings[0].r, rings[1].r) * 0.9;
          count = 1;
        }
      }
      for (let i = 0; i < count; i++) rings[i].r = Math.min(rings[i].r, maxR);

      const p = Math.min(1, this.ringProgress);
      ctx.save();
      for (let i = 0; i < count; i++) {
        const { x: cx, y: cy, r } = rings[i];
        if (p > 0.03) {
          const start = -Math.PI / 2;
          const end = start + TAU * p;
          // fades in as the hold starts and steps aside for the burst when the step fires
          ctx.globalAlpha = Math.min(1, p / 0.14) * Math.max(0, 1 - this.flash * 1.6);
          ctx.shadowBlur = 0;
          ctx.lineCap = 'butt';
          // dark seat, then a hairline track for the part still to go
          ctx.strokeStyle = `${SEAT}0.26)`;
          ctx.lineWidth = 4.2 * dpr;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, TAU);
          ctx.stroke();
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
          ctx.lineWidth = 1.2 * dpr;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, TAU);
          ctx.stroke();
          // progress arc, clockwise from the top, with a bright head marking "how far"
          ctx.lineCap = 'round';
          ctx.strokeStyle = `rgba(${GOLD_HI}, 0.98)`;
          ctx.shadowColor = `rgba(${GOLD}, 0.85)`;
          ctx.shadowBlur = 6 * dpr;
          ctx.lineWidth = 2.6 * dpr;
          ctx.beginPath();
          ctx.arc(cx, cy, r, start, end);
          ctx.stroke();
          ctx.fillStyle = 'rgb(255, 250, 232)';
          ctx.beginPath();
          ctx.arc(cx + Math.cos(end) * r, cy + Math.sin(end) * r, 2.3 * dpr, 0, TAU);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
        if (this.flash > 0.01) {
          // One soft expanding burst per trigger (it only fades in place under reduced motion)
          const f = this.flash;
          const ease = reduceMotion ? 0 : 1 - f * f * f;
          ctx.shadowBlur = 0;
          ctx.lineCap = 'round';
          ctx.strokeStyle = `rgba(${GOLD_HI}, ${(f * 0.9).toFixed(3)})`;
          ctx.lineWidth = (0.8 + 2.2 * f) * dpr;
          ctx.beginPath();
          ctx.arc(cx, cy, r * (1 + ease * 0.8), 0, TAU);
          ctx.stroke();
          if (!reduceMotion) {
            ctx.strokeStyle = `rgba(255, 250, 232, ${(f * 0.45).toFixed(3)})`;
            ctx.lineWidth = dpr;
            ctx.beginPath();
            ctx.arc(cx, cy, r * (1 + ease * 0.42), 0, TAU);
            ctx.stroke();
          }
        }
      }
      ctx.restore();
    }
  }
}
