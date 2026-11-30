import { FestiveAudioEngine } from './audio.js';
import { AsciiTreeEngine } from './asciiTreeEngine.js';
import { HandGestureController } from './handTracker.js';
import { SplitVideoRecorder } from './recorder.js';
import { WishOverlayRenderer } from './wishOverlay.js';

const $ = (id) => document.getElementById(id);

const videoEl = $('cam-video');
const skeletonCanvas = $('skeleton-canvas');
const treeCanvas = $('tree-canvas');
const wishCanvas = $('wish-canvas');
const stageFrame = $('stage-frame');
const camPlaceholder = $('cam-placeholder');
const camPlaceholderText = $('cam-placeholder-text');
const recBadge = $('rec-badge');
const recTimer = $('rec-timer');
const countdownEl = $('countdown');
const countdownNum = $('countdown-num');

const nowCard = $('now-card');
const nowStep = $('now-step');
const nowEmoji = $('now-emoji');
const nowTitle = $('now-title');
const nowDesc = $('now-desc');
const nowLive = $('now-live');
const senseEmoji = $('sense-emoji');
const senseText = $('sense-text');
const sensePct = $('sense-pct');
const debugHud = $('debug-hud');
const camChip = $('cam-chip');
const camChipText = $('cam-chip-text');
const stepsList = $('steps');

const btnAutoDemo = $('btn-auto-demo');
const btnAutoDemoLabel = $('btn-auto-demo-label');
const btnReset = $('btn-reset');
const btnRecord = $('btn-record');
const btnRecordLabel = $('btn-record-label');
const btnRecordIcon = $('btn-record-icon');
const btnBgm = $('btn-bgm');
const btnMute = $('btn-mute');
const btnMuteIcon = $('btn-mute-icon');
const btnPause = $('btn-pause');
const btnPauseIcon = $('btn-pause-icon');
const btnClean = $('btn-clean');
const btnCleanExit = $('btn-clean-exit');
const btnCameraRetry = $('btn-camera-retry');
const bgmFileInput = $('bgm-file-input');
const layoutBtns = Array.from(document.querySelectorAll('.seg'));

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const STEPS = [
  { emoji: '🖐️', name: '破拳张掌', desc: '握拳后张开五指；或张开手掌、指尖朝上停半秒' },
  { emoji: '☝️', name: '画圈筑树', desc: '竖起食指在空中画圈，画得越快，松枝长得越快' },
  { emoji: '🤏', name: '捻星绽放', desc: '拇指和食指轻捏点亮星核，再张开手指让星芒绽放' },
  { emoji: '🪄', name: '摇指绕灯', desc: '竖起食指左右摇摆，每摇一下，彩灯往下绕一段' },
  { emoji: '🙌', name: '双拳开花', desc: '双手握拳再同时张开；单手握拳再张开也可以' },
  { emoji: '🫶', name: '双手比心', desc: '双手举到镜头前，在胸前比心；单手指尖心 🫰 也可以' },
  { emoji: '🫳', name: '云手撒雪', desc: '手掌放平或指尖朝下停一下，也可以左右挥手' },
  { emoji: '🙏', name: '合十许愿', desc: '双手合十，指尖朝上停一下，许下圣诞心愿', easter: true }
];
const FINALE = { emoji: '✨', name: 'Merry Christmas', desc: '七个手势全部完成，圣诞树亮起来了。挥手可以拨动雪花，拖动画面可以旋转圣诞树' };
const VISIBLE_STEPS = STEPS.filter((s) => !s.easter); // the prayer wish is a hidden finale

// The upper bar is gesture completion; the lower bar reads the same step's actual animation.
const clamp01 = (v) => Math.max(0, Math.min(1, v || 0));
function getSceneLink(stage, e) {
  if (stage === 0) return { label: '画面 · 星环蓄力', value: Math.max(e.ringExpand, e.sHold) };
  if (stage === 1) return { label: '画面 · 松枝生长', value: e.treeBuild };
  if (stage === 2) return { label: '画面 · 星核点亮', value: e.starCoreLit };
  if (stage === 3) return { label: '画面 · 彩灯缠绕', value: e.lightsProgress };
  if (stage === 4) return { label: '画面 · 礼盒成形', value: e.giftsProgress };
  if (stage === 5) return { label: '画面 · 白鹿显现', value: e.reindeerProgress };
  if (stage === 6) {
    return { label: '画面 · 落雪积累', value: Math.max(e.sHold, e.sScatter * 0.35, e.snowCover / 0.2) };
  }
  if (stage === 7) return { label: '画面 · 心愿汇聚', value: e.wishGlow };
  return { label: '画面 · 圣诞祝福', value: e.wishProgress };
}
const sceneLinkState = { value: 0, key: '', pct: -1 };
const linkLabel = $('link-label');
const linkValue = $('link-value');
let finaleTimer = null;
const TOTAL = String(VISIBLE_STEPS.length).padStart(2, '0');

const params = new URLSearchParams(window.location.search);

// ---------- engines ----------

const audio = new FestiveAudioEngine();
let currentLayout = 'portrait';
let paused = false;
let muted = false;

const wishOverlay = new WishOverlayRenderer(wishCanvas);

const treeEngine = new AsciiTreeEngine(
  treeCanvas,
  (type, payload) => {
    if (type === 'stageChange') {
      renderStage(payload);
      if (payload >= 8) wishOverlay.trigger();
      else wishOverlay.reset();
      if (payload > 0) audio.playStageSound(payload);
    }
  },
  { renderer: params.get('renderer') }
);
// The engine may swap in a fresh canvas if WebGL2 fails, so always use its element
const sceneCanvas = treeEngine.canvas;
sceneCanvas.dataset.renderer = treeEngine.rendererKind;

const handController = new HandGestureController({
  videoEl,
  overlayCanvas: skeletonCanvas,
  onGestureStage: (stage) => {
    if (paused) return;
    if (treeEngine.triggerStage(stage, { fromGesture: true })) celebrate();
  },
  onFrame: (frame) => handleGestureFrame(frame),
  onStatus: (state, message) => {
    cameraState = state;
    camPlaceholder.hidden = state === 'ready';
    camPlaceholderText.textContent = message;
    updateChip();
  }
});

const recorder = new SplitVideoRecorder({
  videoEl,
  getHands: () => handController.latestHands,
  treeCanvas: sceneCanvas,
  wishCanvas,
  audioEngine: audio,
  onStateChange: (isRec) => {
    recBadge.hidden = !isRec;
    setRecordButton(isRec ? 'recording' : 'idle');
  }
});

// ---------- step timeline ----------

const stepButtons = VISIBLE_STEPS.map((step, i) => {
  const li = document.createElement('li');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'step';
  btn.dataset.stage = String(i + 1);
  if (step.easter) btn.dataset.easter = 'true';
  btn.innerHTML = `
    <span class="step-dot">${i + 1}</span>
    <span class="step-name"></span>
    <span class="step-emoji" aria-hidden="true"></span>`;
  const nameEl = btn.querySelector('.step-name');
  nameEl.textContent = step.name;
  if (step.easter) {
    const badge = document.createElement('span');
    badge.className = 'step-badge';
    badge.textContent = '终章';
    nameEl.append(badge);
  }
  btn.querySelector('.step-emoji').textContent = step.emoji;
  btn.addEventListener('click', () => jumpTo(i + 1));
  li.append(btn);
  stepsList.append(li);
  return btn;
});

const CHECK_SVG = '<svg class="ico" aria-hidden="true"><use href="#i-check" /></svg>';

function renderStage(stage) {
  stepButtons.forEach((btn, i) => {
    const n = i + 1;
    const state = n <= stage ? 'done' : n === stage + 1 ? 'current' : 'todo';
    if (btn.dataset.state === state) return;
    btn.dataset.state = state;
    const dot = btn.querySelector('.step-dot');
    dot.innerHTML = state === 'done' ? CHECK_SVG : String(n);
    if (state === 'current') btn.setAttribute('aria-current', 'step');
    else btn.removeAttribute('aria-current');
  });

  const done = stage >= VISIBLE_STEPS.length;
  const info = done ? FINALE : STEPS[stage];
  nowStep.textContent = done ? `${TOTAL} / ${TOTAL} · 全部完成` : `${String(stage + 1).padStart(2, '0')} / ${TOTAL}`;
  nowCard.dataset.finale = done ? 'true' : 'false';
  nowEmoji.textContent = info.emoji;
  nowTitle.textContent = info.name;
  nowDesc.textContent = info.desc;
  nowLive.textContent = done ? '七个手势全部完成：Merry Christmas' : `下一步：${info.name}。${info.desc}`;
  setHold(0);

  // Hidden finale: once the seventh step is done the stars answer on their own after a moment
  // (pressing both palms together, or key 8, brings it in earlier).
  clearTimeout(finaleTimer);
  finaleTimer = null;
  if (stage === VISIBLE_STEPS.length) {
    finaleTimer = window.setTimeout(() => {
      if (treeEngine.stage === VISIBLE_STEPS.length && !paused && treeEngine.triggerStage(8)) celebrate();
    }, 4500);
  }
}

let holdPct = -1;

function setHold(progress) {
  const p = Math.max(0, Math.min(1, progress || 0));
  nowCard.style.setProperty('--hold', p.toFixed(3));
  nowCard.dataset.active = p > 0.05 ? 'true' : 'false';
  // Percentage next to the bar; only touch the DOM when the shown number changes
  const pct = p > 0.05 ? Math.round(p * 100) : -1;
  if (pct !== holdPct) {
    holdPct = pct;
    sensePct.textContent = pct < 0 ? '' : `${pct}%`;
  }
}

function celebrate() {
  nowCard.classList.remove('now--success');
  // restart the animation
  void nowCard.offsetWidth;
  nowCard.classList.add('now--success');
}

// ---------- live gesture feedback ----------

let senseKey = '';

function setSense(emoji, text, tone) {
  const key = `${emoji}|${text}|${tone}`;
  if (key === senseKey) return;
  senseKey = key;
  senseEmoji.textContent = emoji;
  senseText.textContent = text;
  nowCard.dataset.sense = tone;
}

let starIgnitePlayed = false;

function handleGestureFrame(frame) {
  const { hint, readout, control } = frame;

  const finale = treeEngine.stage >= VISIBLE_STEPS.length;
  if (finale) setSense('✨', readout.count > 0 ? '挥手拨动雪花，拖动画面旋转圣诞树' : '把手举到镜头前，拨动雪花', readout.count > 0 ? 'seen' : 'idle');
  else if (hint.active) setSense(hint.emoji, hint.label, 'match');
  else if (hint.waiting) setSense(/稍等|等一/.test(hint.waiting) ? '⏳' : '💡', hint.waiting, 'wait');
  else if (readout.count > 0) setSense(readout.emoji, `识别到：${readout.name}`, 'seen');
  else setSense('', '把手举到镜头前', 'idle');

  // Play delicate crystal ping once when Stage 2 pinch ignites the star core
  if (control.starIgnited >= 0.95 && !starIgnitePlayed) {
    starIgnitePlayed = true;
    audio.playStarIgnite();
  } else if (control.starIgnited < 0.1) {
    starIgnitePlayed = false;
  }

  wishOverlay.energyTarget = treeEngine.stage >= 8 ? clamp01(control.wishCharge) : 0;

  // Continuous gesture-to-animation coupling across all 8 stages
  let spin = 0;
  if (control.circleRate) spin = -control.circleRate * 1.5;
  else if (control.spin) spin = -control.spin * 0.5;
  treeEngine.setHandDynamics({
    spin,
    wind: control.wind !== null ? control.wind * 0.42 : null,
    buildBoost: control.buildBoost,
    wagTick: control.wagTick,
    circleRate: control.circleRate,
    handCount: control.handCount,
    handX: control.handX,
    handY: control.handY,
    tipX: control.tipX,
    tipY: control.tipY,
    openness: control.openness,
    pinchCharge: control.pinchCharge,
    starIgnited: control.starIgnited,
    fistCharge: control.fistCharge,
    heartCharge: control.heartCharge,
    wishCharge: control.wishCharge,
    snowScatter: control.snowScatter,
    // This frame completed the previous step; its 100% hold must not charge the new step.
    activeHold: frame.trigger ? 0 : control.activeHold
  });

  if (cameraState === 'ready' && readout.count !== lastHandCount) {
    lastHandCount = readout.count;
    updateChip(readout.count);
  }
}

// One display-frame value drives both bars and the scene, including between camera detections.
function updateSceneLink() {
  const link = getSceneLink(treeEngine.stage, treeEngine);
  const raw = clamp01(link.value);
  setHold(raw);
  const key = `${treeEngine.stage}:${link.label}`;
  if (sceneLinkState.key !== key) {
    sceneLinkState.key = key;
    sceneLinkState.pct = -1;
    linkLabel.textContent = link.label;
  }
  sceneLinkState.value = raw;
  const shown = raw;
  nowCard.style.setProperty('--link', shown.toFixed(3));
  nowCard.dataset.link = shown > 0.01 ? 'on' : 'off';
  const pct = Math.round(shown * 100);
  if (pct !== sceneLinkState.pct) {
    sceneLinkState.pct = pct;
    linkValue.textContent = `${pct}%`;
  }
}

function jumpTo(stage) {
  stopAutoDemo();
  audio.ensureContext();
  treeEngine.jumpToStage(stage);
}

// ---------- camera / hand status chip ----------

let cameraState = 'loading';
let lastHandCount = -1;
let debugOn = params.has('debug');
debugHud.hidden = !debugOn;
if (debugOn) window.__xmas = { treeEngine, handController, audio, recorder };

function updateChip(handCount = 0) {
  let state = cameraState;
  let text;
  switch (cameraState) {
    case 'loading':
      text = '模型加载中';
      break;
    case 'requesting':
      text = '等待摄像头授权';
      break;
    case 'ready':
      state = handCount > 0 ? 'tracking' : 'ready';
      text = handCount > 0 ? `识别到 ${handCount} 只手` : '摄像头就绪';
      break;
    default:
      text = '演示模式';
  }
  camChip.dataset.state = state;
  camChipText.textContent = text;
}

// ---------- demo timeline ----------

let demoTimer = null;

function stopAutoDemo() {
  if (demoTimer) {
    clearTimeout(demoTimer);
    demoTimer = null;
  }
  btnAutoDemoLabel.textContent = '播放完整演示';
  btnAutoDemo.querySelector('use').setAttribute('href', '#i-play');
}

function startAutoDemo() {
  stopAutoDemo();
  audio.ensureContext();
  if (!audio.bgmPlaying) btnBgm.setAttribute('aria-pressed', String(audio.toggleBgm(true)));
  setPaused(false);
  treeEngine.reset();

  // Timeline follows the reference video + grand finale wish easter egg!
  const schedule = [0.25, 1.95, 6.5, 8.4, 12.1, 14.3, 16.1, 18.4];
  let i = 0;
  const next = () => {
    if (i >= schedule.length) {
      stopAutoDemo();
      return;
    }
    const wait = (schedule[i] - (i ? schedule[i - 1] : 0)) * 1000;
    const stage = i + 1;
    i++;
    demoTimer = window.setTimeout(() => {
      treeEngine.triggerStage(stage);
      next();
    }, wait);
  };
  next();
  btnAutoDemoLabel.textContent = '停止演示';
  btnAutoDemo.querySelector('use').setAttribute('href', '#i-stop');
}

btnAutoDemo.addEventListener('click', () => (demoTimer ? stopAutoDemo() : startAutoDemo()));

btnReset.addEventListener('click', () => {
  stopAutoDemo();
  treeEngine.reset();
});

// ---------- recording with countdown ----------

let countdownTimer = null;

function setRecordButton(state) {
  btnRecord.dataset.state = state;
  btnRecordLabel.textContent = state === 'recording' ? '停止并保存' : state === 'countdown' ? '取消' : '录制视频';
  btnRecordIcon.setAttribute('href', state === 'idle' ? '#i-rec' : '#i-stop');
}

function cancelCountdown() {
  clearTimeout(countdownTimer);
  countdownTimer = null;
  countdownEl.hidden = true;
  setRecordButton('idle');
}

function startCountdown(onDone) {
  let n = 3;
  countdownEl.hidden = false;
  setRecordButton('countdown');
  const tick = () => {
    if (n === 0) {
      countdownEl.hidden = true;
      countdownTimer = null;
      audio.playBell(1046.5, 0, 0.6, 0.16);
      onDone();
      return;
    }
    countdownNum.textContent = String(n);
    audio.playBell(659.25, 0, 0.35, 0.12);
    if (!reduceMotion) {
      countdownNum.animate(
        [
          { opacity: 0, transform: 'scale(1.35)' },
          { opacity: 1, transform: 'scale(1)', offset: 0.25 },
          { opacity: 1, transform: 'scale(0.96)', offset: 0.8 },
          { opacity: 0, transform: 'scale(0.9)' }
        ],
        { duration: 950, easing: 'ease-out' }
      );
    }
    n--;
    countdownTimer = window.setTimeout(tick, 1000);
  };
  tick();
}

btnRecord.addEventListener('click', () => {
  audio.ensureContext();
  if (recorder.recording) {
    recorder.stop();
    return;
  }
  if (countdownTimer) {
    cancelCountdown();
    return;
  }
  stopAutoDemo();
  startCountdown(() => {
    setPaused(false);
    treeEngine.reset();
    recorder.start(currentLayout);
  });
});

// ---------- audio ----------

btnBgm.addEventListener('click', () => {
  btnBgm.setAttribute('aria-pressed', String(audio.toggleBgm()));
});

bgmFileInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) {
    audio.loadCustomAudioFile(file);
    btnBgm.setAttribute('aria-pressed', 'true');
  }
});

btnMute.addEventListener('click', () => {
  muted = !muted;
  audio.setMuted(muted);
  btnMute.setAttribute('aria-label', muted ? '取消静音' : '静音');
  btnMuteIcon.setAttribute('href', muted ? '#i-mute' : '#i-vol');
});

// ---------- pause (WCAG 2.2.2: the scene animates indefinitely) ----------

function setPaused(next) {
  paused = next;
  treeEngine.setPaused(paused);
  btnPause.setAttribute('aria-label', paused ? '继续动画' : '暂停动画');
  btnPauseIcon.setAttribute('href', paused ? '#i-play' : '#i-pause');
}

btnPause.addEventListener('click', () => setPaused(!paused));

// ---------- layout / clean mode ----------

function handleResize() {
  treeEngine.resize();
  wishOverlay.resize();
  handController.resizeOverlay();
}

new ResizeObserver(handleResize).observe(stageFrame);

layoutBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    currentLayout = btn.dataset.layout;
    stageFrame.dataset.layout = currentLayout;
    layoutBtns.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
  });
});

function setCleanMode(on) {
  document.body.dataset.clean = on ? 'true' : 'false';
  btnClean.setAttribute('aria-pressed', String(on));
  if (on) btnCleanExit.focus();
  else btnClean.focus();
}

btnClean.addEventListener('click', () => setCleanMode(document.body.dataset.clean !== 'true'));
btnCleanExit.addEventListener('click', () => setCleanMode(false));

btnCameraRetry.addEventListener('click', () => {
  audio.ensureContext();
  handController.startCamera().catch((err) => console.warn(err));
});

// ---------- keyboard ----------

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key >= '1' && e.key <= '8') {
    jumpTo(Number(e.key));
  } else if (e.key === 'r' || e.key === 'R') {
    btnReset.click();
  } else if (e.key === 'd' || e.key === 'D') {
    debugOn = !debugOn;
    debugHud.hidden = !debugOn;
  } else if (e.key === 'Escape') {
    if (countdownTimer) cancelCountdown();
    else if (document.body.dataset.clean === 'true') setCleanMode(false);
  }
});

// ---------- drag to spin ----------

let dragging = false;
let lastX = 0;
sceneCanvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  lastX = e.clientX;
  sceneCanvas.setPointerCapture(e.pointerId);
  audio.ensureContext();
});
sceneCanvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - lastX;
  lastX = e.clientX;
  // dragging right turns the front of the tree to the right
  treeEngine.setHandDynamics({ spin: -dx * 0.09, wind: dx * 0.05 });
});
const endDrag = () => {
  dragging = false;
};
sceneCanvas.addEventListener('pointerup', endDrag);
sceneCanvas.addEventListener('pointercancel', endDrag);

// ---------- main loop ----------

let lastFrame = performance.now();
let fps = 60;
let hudTimer = 0;

function updateHud(dt) {
  hudTimer += dt;
  if (hudTimer < 0.25) return;
  hudTimer = 0;
  const f = handController.frame;
  const lines = [`${fps.toFixed(0)} fps · 推理 ${handController.inferenceMs.toFixed(1)} ms · ${treeEngine.rendererKind}`];
  if (f) {
    for (const h of f.hands) {
      const m = h.m;
      const fingers = h.fingers.ext.map((e) => (e ? '▮' : '▯')).join('');
      lines.push(
        `#${h.id} ${h.pose.padEnd(7)} ${fingers} 捏${m.pinch2D.toFixed(2)} 尺${h.scale.toFixed(2)} 速${h.speed.toFixed(1)}${h.missing ? ' (丢失)' : ''}`
      );
    }
    if (f.hint.active) lines.push(`→ ${f.hint.label} ${(f.hint.progress * 100).toFixed(0)}%`);
    else if (f.hint.waiting) lines.push(`… ${f.hint.waiting}`);
  }
  debugHud.textContent = lines.join('\n');
}

function frame(now) {
  const dt = Math.max(0.001, (now - lastFrame) / 1000);
  lastFrame = now;
  fps += (1 / dt - fps) * 0.05;

  handController.processFrame(now, dt, treeEngine);
  treeEngine.setAudioLevel(audio.getLevel());
  treeEngine.update(dt);
  updateSceneLink(dt);
  treeEngine.render();
  wishOverlay.updateAndRender(dt, paused);
  if (debugOn) updateHud(dt);

  if (recorder.recording) {
    recorder.renderCompositeFrame(currentLayout);
    const s = Math.floor((now - recorder.startTime) / 1000);
    recTimer.textContent = `REC ${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  requestAnimationFrame(frame);
}

renderStage(0);
updateChip();
handleResize();
requestAnimationFrame(frame);

handController.startCamera().catch((err) => {
  console.warn(err);
  cameraState = 'demo';
  camPlaceholder.hidden = false;
  camPlaceholderText.textContent = '手势模型加载失败，可点击右侧步骤体验';
  updateChip();
});
