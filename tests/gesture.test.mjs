// Gesture recognition regression test (run: npm run test:gesture).
//
// Drives GestureEngine with motion sequences built from REAL MediaPipe landmarks (fixtures were
// extracted from photos of fists, pointing fingers, OK signs, heart hands, ...) plus landmark
// noise and dropped frames, and checks that every step triggers - and that near-misses do not.
import fs from 'node:fs';
import { GestureEngine } from '../src/gesture/gestureEngine.js';
import * as hf from '../src/gesture/handFeatures.js';

// hand-landmarks.json: reference poses. prayer-landmarks.json: photos of people holding prayer /
// namaste hands (names p_*); the model reports a single hand for nearly all of them.
const data = {};
for (const file of ['hand-landmarks.json', 'prayer-landmarks.json']) {
  const fixture = new URL(`./fixtures/${file}`, import.meta.url);
  for (const d of JSON.parse(fs.readFileSync(fixture, 'utf8'))) data[d.name] = d;
}

const ASPECT = 16 / 9;
const FPS = 30;

// --- pose library: real hands re-homed into a 16:9 webcam frame --------------------------------

// Places the hands of one photo into the virtual frame so that the mean palm sits at (cx, cy)
// (frame heights, x in 0..ASPECT, *raw* camera space) with palm length `size`.
function rehome(name, { cx = ASPECT / 2, cy = 0.5, size = 0.16, pick = null } = {}) {
  const src = data[name];
  if (!src) throw new Error(`missing sample ${name}`);
  const a0 = src.width / src.height;
  let hands = src.hands;
  if (pick !== null) hands = [hands[pick]];
  let mx = 0;
  let my = 0;
  let scale = 0;
  for (const h of hands) {
    mx += h.img[9].x * a0;
    my += h.img[9].y;
    scale += hf.handScale2D(h.img, a0);
  }
  mx /= hands.length;
  my /= hands.length;
  scale /= hands.length;
  const k = size / scale;
  return hands.map((h) => ({
    img: h.img.map((p) => ({ x: (cx + (p.x * a0 - mx) * k) / ASPECT, y: cy + (p.y - my) * k, z: (p.z || 0) * k })),
    world: h.world.map((p) => ({ ...p })),
    handed: h.handed,
    score: h.score
  }));
}

const one = (name, opts) => rehome(name, opts)[0];
const LIB = {
  fist: (o) => one('fist', o),
  open: (o) => one('right_hands', { ...o, pick: 0 }),
  point: (o) => one('pointing_up', o),
  point2: (o) => one('gr_pointing_up', o),
  victory: (o) => one('victory', o),
  ok: (o) => one('wm_ok1', o),
  fheart: (o) => one('wm_fheart2', o),
  palmdown: (o) => one('wm_palmdown', o),
  relaxed: (o) => one('woman_hands', { ...o, pick: 1 }),
  thumbup: (o) => one('thumb_up', o)
};

// Deterministic noise
let seed = 12345;
function rnd() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
}
function gauss() {
  return Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());
}

function jitter(hand, imgSigma = 0.0025, worldSigma = 0.0015) {
  return {
    ...hand,
    img: hand.img.map((p) => ({ x: p.x + gauss() * imgSigma, y: p.y + gauss() * imgSigma, z: p.z })),
    world: hand.world.map((p) => ({ x: p.x + gauss() * worldSigma, y: p.y + gauss() * worldSigma, z: p.z + gauss() * worldSigma * 2 }))
  };
}

function shift(hand, dx, dy) {
  return { ...hand, img: hand.img.map((p) => ({ x: p.x + dx / ASPECT, y: p.y + dy, z: p.z })) };
}

// Linear blend between two landmark sets (a crude but adequate pose transition)
function blend(a, b, t) {
  const mix = (p, q) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t, z: p.z + (q.z - p.z) * t });
  return { ...b, img: a.img.map((p, i) => mix(p, b.img[i])), world: a.world.map((p, i) => mix(p, b.world[i])) };
}

// --- scenario runner --------------------------------------------------------------------------

// script: (tSeconds) => detections[]   |   returns { triggeredAt, stage, log }
function run(script, ctx, duration, { fps = FPS, noise = true, drop = 0 } = {}) {
  const engine = new GestureEngine();
  let t0 = 1000;
  let triggeredAt = null;
  let stage = null;
  let label = '';
  let maxProgress = 0;
  let waiting = '';
  const poses = new Set();
  for (let f = 0; f < duration * fps; f++) {
    const t = f / fps;
    let dets = script(t) || [];
    if (drop && rnd() < drop) dets = [];
    // noise: true = typical landmark jitter, a number scales it
    if (noise) dets = dets.map((h) => jitter(h, 0.0025 * +noise, 0.0015 * +noise));
    const fr = engine.update(dets, ASPECT, t0 + t * 1000, ctx);
    maxProgress = Math.max(maxProgress, fr.hint.progress);
    if (fr.hint.waiting) waiting = fr.hint.waiting;
    for (const h of fr.hands) poses.add(h.pose);
    if (fr.trigger && triggeredAt === null) {
      triggeredAt = t;
      stage = fr.trigger.stage;
      label = fr.trigger.label;
    }
  }
  return { triggeredAt, stage, label, maxProgress, waiting, poses: [...poses].join('/') };
}

let pass = 0;
let fail = 0;
function expectTrigger(name, res, { within, notBefore = 0 }) {
  const ok = res.triggeredAt !== null && res.triggeredAt <= within && res.triggeredAt >= notBefore;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} -> ${res.triggeredAt === null ? 'no trigger' : `t=${res.triggeredAt.toFixed(2)}s "${res.label}"`}  [poses ${res.poses}]`);
  ok ? pass++ : fail++;
}
function expectNone(name, res) {
  const ok = res.triggeredAt === null;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} -> ${ok ? `no trigger (max progress ${res.maxProgress.toFixed(2)}${res.waiting ? `, waiting: ${res.waiting}` : ''})` : `TRIGGERED t=${res.triggeredAt.toFixed(2)}s "${res.label}"`}  [poses ${res.poses}]`);
  ok ? pass++ : fail++;
}

const S = (stage, extra = {}) => ({ stage, treeBuild: 1, lightsProgress: 1, ...extra });
const transition = (a, b, t, at, dur = 0.12) => (t < at ? a : t > at + dur ? b : blend(a, b, (t - at) / dur));

console.log('--- step 1: 破拳张掌');
expectTrigger('fist 0.5s -> open palm', run((t) => [transition(LIB.fist(), LIB.open(), t, 0.5)], S(0), 2), { within: 1.0, notBefore: 0.5 });
expectTrigger('steady open palm only', run(() => [LIB.open()], S(0), 2), { within: 0.9, notBefore: 0.4 });
expectNone('fist only', run(() => [LIB.fist()], S(0), 2));
expectNone('pointing only', run(() => [LIB.point()], S(0), 2));
expectNone('victory only', run(() => [LIB.victory()], S(0), 2));
expectNone('open palm sweeping fast across frame', run((t) => [shift(LIB.open(), Math.sin(t * 7) * 0.35, 0)], S(0), 2));
expectNone('palm-down level hand (not upright)', run(() => [LIB.palmdown()], S(0), 2));
expectNone('open palm flashing by for 0.2s', run((t) => (t > 0.5 && t < 0.7 ? [LIB.open()] : []), S(0), 2));

console.log('--- step 2: 画圈筑树');
const circle = (hz, r, dir = 1) => (t) => [shift(LIB.point(), Math.cos(t * hz * 2 * Math.PI) * r * 0.16, dir * Math.sin(t * hz * 2 * Math.PI) * r * 0.16)];
expectTrigger('index circle 1.2Hz r=0.6 palm', run(circle(1.2, 0.6), S(1), 3), { within: 1.3, notBefore: 0.75 });
expectTrigger('index circle 0.8Hz r=1.0 palm, other direction', run(circle(0.8, 1.0, -1), S(1), 3), { within: 1.9, notBefore: 1.2 });
expectTrigger('small fast circle 2Hz r=0.3 palm', run(circle(2, 0.3), S(1), 3), { within: 1.3 });
expectTrigger('circle with 15% dropped frames', run(circle(1.2, 0.6), S(1), 3, { drop: 0.15 }), { within: 1.6 });
expectNone('one quick circle is not enough', run(circle(1.2, 0.6), S(1), 0.75));
expectNone('still pointing finger must not advance circle', run(() => [LIB.point()], S(1), 3));
expectTrigger('two hands: open palm + circling index', run((t) => [LIB.open({ cx: 0.5 }), ...circle(1.2, 0.6)(t).map((h) => shift(h, 0.4, 0))], S(1), 3), { within: 1.4 });
expectNone('open palm only', run(() => [LIB.open()], S(1), 3));
expectNone('fist circling', run((t) => [shift(LIB.fist(), Math.cos(t * 7) * 0.1, Math.sin(t * 7) * 0.1)], S(1), 3));

console.log('--- step 3: 捻星绽放 (捏合点亮 -> 张开绽放)');
expectNone('OK pinch held only (lights core, waits for open)', run(() => [LIB.ok()], S(2), 2));
expectTrigger(
  'OK pinch -> open fingers blooms radiance',
  run((t) => [transition(LIB.ok(), LIB.open(), t, 0.55)], S(2), 2),
  { within: 1.0, notBefore: 0.55 }
);
expectTrigger(
  'point -> pinch -> open fingers blooms radiance',
  run((t) => [t < 0.8 ? transition(LIB.point(), LIB.ok(), t, 0.3) : transition(LIB.ok(), LIB.open(), t, 1.0)], S(2), 2.2),
  { within: 1.5, notBefore: 1.0 }
);
expectNone('pinch -> fist must not bloom', run((t) => [transition(LIB.ok(), LIB.fist(), t, 0.55)], S(2), 2));
expectNone('pinch while tree only 40% grown', run(() => [LIB.ok()], S(2, { treeBuild: 0.4 }), 2));
expectNone('fist (thumb rests on index)', run(() => [LIB.fist()], S(2), 2));
expectNone('relaxed open hand', run(() => [LIB.relaxed()], S(2), 2));
expectNone('pointing', run(() => [LIB.point()], S(2), 2));
expectNone('thumbs up', run(() => [LIB.thumbup()], S(2), 2));

console.log('--- step 4: 摇指绕灯');
const wag = (hz, amp) => (t) => [shift(LIB.point(), Math.sin(t * hz * 2 * Math.PI) * amp * 0.16, 0)];
expectTrigger('index wag 2Hz ±0.5 palm', run(wag(2, 0.5), S(3), 3), { within: 1.2, notBefore: 0.7 });
expectTrigger('slow wide wag 1Hz ±1.0 palm', run(wag(1, 1.0), S(3), 3), { within: 2.2, notBefore: 1.4 });
expectTrigger('victory-hand wag', run((t) => [shift(LIB.victory(), Math.sin(t * 12) * 0.08, 0)], S(3), 3), { within: 1.3 });
expectNone('one left-right wag trip is not enough', run(wag(1, 1.0), S(3), 1.0));
expectNone('still pointing finger must not advance wag', run(() => [LIB.point()], S(3), 3));
expectNone('open palm waving', run((t) => [shift(LIB.open(), Math.sin(t * 12) * 0.1, 0)], S(3), 3));
{
  // tremor must not count as wagging: tiny ±0.08 palm jitter, pose held for < fallback time
  const r = run(wag(6, 0.08), S(3), 1.2);
  expectNone('finger tremor ±0.08 palm for 1.2s', r);
}

console.log('--- step 5: 双拳开花');
const pair = (name, t) => [LIB[name]({ cx: 0.55 }), LIB[name]({ cx: 1.25 })];
expectTrigger('two fists -> two open palms', run((t) => { const L = transition(LIB.fist({ cx: 0.55 }), LIB.open({ cx: 0.55 }), t, 0.6); const R = transition(LIB.fist({ cx: 1.25 }), LIB.open({ cx: 1.25 }), t, 0.6); return [L, R]; }, S(4), 2.5), { within: 1.1, notBefore: 0.6 });
expectTrigger('two steady open palms', run((t) => pair('open', t), S(4), 2.5), { within: 0.9, notBefore: 0.4 });
expectTrigger('single hand fist -> open', run((t) => [transition(LIB.fist(), LIB.open(), t, 0.6)], S(4), 2.5), { within: 1.1, notBefore: 0.6 });
expectNone('two fists only', run((t) => pair('fist', t), S(4), 2.5));
expectNone('single steady open palm (no fist first)', run(() => [LIB.open()], S(4), 2.5));
expectNone('two open palms while lights still wrapping', run((t) => pair('open', t), S(4, { lightsProgress: 0.2 }), 2.5));

console.log('--- step 6: 双手比心');
for (const name of ['wm_heart1', 'wm_heart2', 'wm_heart3']) {
  expectTrigger(`heart hands (${name})`, run(() => rehome(name, { size: 0.15 }), S(5), 2), { within: 0.8, notBefore: 0.25 });
}
expectTrigger('finger heart, one hand', run(() => [LIB.fheart()], S(5), 2), { within: 1.0, notBefore: 0.5 });
expectNone('two fists side by side', run(() => [LIB.fist({ cx: 0.8, size: 0.16 }), LIB.fist({ cx: 0.98, size: 0.16 })], S(5), 2));
expectNone('two open palms side by side', run(() => [LIB.open({ cx: 0.7 }), LIB.open({ cx: 1.05 })], S(5), 2));
expectNone('single open palm', run(() => [LIB.open()], S(5), 2));

console.log('--- step 7: 云手撒雪');
expectTrigger('level palm-down hand held', run(() => [LIB.palmdown()], S(6), 2), { within: 0.9, notBefore: 0.35 });
expectTrigger('open hand waving side to side', run((t) => [shift(LIB.open(), Math.sin(t * 9) * 0.25, 0)], S(6), 3), { within: 1.6 });
expectNone('steady upright open palm', run(() => [LIB.open()], S(6), 2));
expectNone('fist', run(() => [LIB.fist()], S(6), 2));
expectNone('pointing', run(() => [LIB.point()], S(6), 2));

console.log('--- step 8: 合十许愿');
// Two-hand path. On the rare frames where the model reports both pressed hands they sit on top of
// each other; two spread palms stand in for them here (this was the only step-8 scenario before the
// single-hand path existed, kept as the two-hand regression).
expectTrigger(
  'two upright hands on top of each other (Left + Right)',
  run(() => [{ ...LIB.open({ cx: 0.87, size: 0.16 }), handed: 'Left' }, { ...LIB.open({ cx: 0.92, size: 0.16 }), handed: 'Right' }], S(7), 2),
  { within: 0.9, notBefore: 0.35 }
);
expectNone('two open palms held far apart (not prayer)', run(() => [LIB.open({ cx: 0.6 }), LIB.open({ cx: 1.2 })], S(7), 2));
expectNone('two fists pressed together (not prayer)', run(() => [LIB.fist({ cx: 0.87 }), LIB.fist({ cx: 0.91 })], S(7), 2));
expectNone('heart hands at step 8 (wrists apart)', run(() => rehome('wm_heart1', { size: 0.15 }), S(7), 2));

// Everything below draws its landmark noise from a separate stream, so these scenarios can be
// added to or reordered without changing the noise the other sections see. GESTURE_SEED picks
// another stream (used to check that nothing here depends on a lucky seed).
const mainSeed = seed;
seed = (Number(process.env.GESTURE_SEED) || 20261128) >>> 0;

// Photos of real pressed palms. The hand model reports ONE hand for them (see tests/fixtures/
// prayer-landmarks.json), so the single-hand path is what real users go through. [photo, hand index]
const PRAYERS = [
  ['p_bride', 0], ['p_hindu', 0], ['p_india1', 0], ['p_krishna', 0], ['p_namaste5581', 0], ['p_nepal', 0],
  ['p_nepal', 1], ['p_oberoi', 0], ['p_park', 0], ['p_rai', 0], ['p_samui', 0], ['p_tzuchi', 0]
];
const pray = (name, pick = 0, o = {}) => one(name, { size: 0.15, ...o, pick });
const PRAY = (o) => pray('p_hindu', 0, o);

// Several runs reported as one check: every one of them has to trigger inside the window
function expectAllTrigger(name, results, { within, notBefore = 0 }) {
  const times = results.map((r) => r.triggeredAt);
  const ok = times.every((t) => t !== null && t <= within && t >= notBefore);
  const shown = times.map((t) => (t === null ? 'none' : t.toFixed(2))).join(' ');
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} -> t = ${shown}`);
  ok ? pass++ : fail++;
}
function expectAllNone(name, results) {
  const bad = results.filter((r) => r.triggeredAt !== null);
  const ok = bad.length === 0;
  const maxProgress = Math.max(...results.map((r) => r.maxProgress));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} -> ${ok ? `no trigger in ${results.length} runs (max progress ${maxProgress.toFixed(2)})` : bad.map((r) => `TRIGGERED t=${r.triggeredAt.toFixed(2)}s "${r.label}"`).join(', ')}`);
  ok ? pass++ : fail++;
}
function expectWaiting(name, res, text) {
  const ok = res.triggeredAt === null && res.waiting.includes(text);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} -> ${res.triggeredAt === null ? `no trigger, waiting: "${res.waiting}"` : `TRIGGERED t=${res.triggeredAt.toFixed(2)}s`}`);
  ok ? pass++ : fail++;
}
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(58)} -> ${detail}`);
  ok ? pass++ : fail++;
}

// Single-hand path: every usable real prayer hand, with landmark jitter, then with dropped frames
for (const [name, pick] of PRAYERS) {
  expectTrigger(`real prayer hand ${name}#${pick}`, run(() => [pray(name, pick)], S(7), 3), { within: 1.3, notBefore: 0.7 });
}
expectAllTrigger('all 12 real prayer hands, 15% dropped frames', PRAYERS.map(([n, k]) => run(() => [pray(n, k)], S(7), 3, { drop: 0.15 })), { within: 1.8, notBefore: 0.7 });
expectAllTrigger('all 12, far from the camera (palm 0.07 of frame height)', PRAYERS.map(([n, k]) => run(() => [pray(n, k, { size: 0.07 })], S(7), 3)), { within: 1.4, notBefore: 0.7 });
expectAllTrigger('all 12, close to the camera (palm 0.3)', PRAYERS.map(([n, k]) => run(() => [pray(n, k, { size: 0.3 })], S(7), 3)), { within: 1.3, notBefore: 0.7 });
expectAllTrigger('all 12, heavier landmark noise (x1.6)', PRAYERS.map(([n, k]) => run(() => [pray(n, k)], S(7), 4, { noise: 1.6 })), { within: 2.0, notBefore: 0.7 });
expectAllTrigger('all 12, hands drifting slowly (0.4 palm sway)', PRAYERS.map(([n, k]) => run((t) => [shift(pray(n, k), Math.sin(t * 2.5) * 0.06, Math.cos(t * 2) * 0.03)], S(7), 3)), { within: 1.5, notBefore: 0.7 });

// Near-misses on the single-hand path
expectWaiting('spread open palm 🖐️ held steady', run(() => [LIB.open()], S(7), 4), '并拢手指');
expectAllNone('spread open palm, heavier noise, 6 s', [1.6, 2].map((k) => run(() => [LIB.open()], S(7), 6, { noise: k })));
expectNone('fist', run(() => [LIB.fist()], S(7), 3));
expectNone('pointing', run(() => [LIB.point()], S(7), 3));
expectNone('victory', run(() => [LIB.victory()], S(7), 3));
expectNone('OK pinch', run(() => [LIB.ok()], S(7), 3));
expectNone('thumbs up', run(() => [LIB.thumbup()], S(7), 3));
expectNone('open hand waving side to side', run((t) => [shift(LIB.open(), Math.sin(t * 9) * 0.25, 0)], S(7), 3));
expectNone('prayer-shaped hand waving side to side', run((t) => [shift(PRAY(), Math.sin(t * 9) * 0.25, 0)], S(7), 3));
expectWaiting('level palm-down hand', run(() => [LIB.palmdown()], S(7), 3), '指尖朝上');
expectNone('relaxed level hand', run(() => [LIB.relaxed()], S(7), 3));
expectAllNone('prayer hand flashing by for 0.25 s', PRAYERS.map(([n, k]) => run((t) => (t > 0.5 && t < 0.75 ? [pray(n, k)] : []), S(7), 2)));
expectAllNone('prayer hand passing through the frame in 0.5 s', PRAYERS.map(([n, k]) => run((t) => (t > 0.3 && t < 0.8 ? [shift(pray(n, k), (t - 0.55) * 2.4, 0)] : []), S(7), 2)));
// Real photos that are deliberately NOT accepted: fingers pointing at the camera instead of up
// (p_namaste1, hand direction 86° from upright) and open supplicating palms held apart (p_priere).
expectWaiting('p_namaste1: prayer tilted level, fingers towards camera', run(() => [pray('p_namaste1')], S(7), 3), '指尖朝上');
expectNone('p_priere: two open palms held apart, palms up', run(() => rehome('p_priere', { size: 0.15 }), S(7), 3));

// More of the two-hand path, with real prayer hands
expectTrigger(
  'two real prayer hands on top of each other',
  run(() => [{ ...pray('p_nepal', 0, { cx: 0.87 }), handed: 'Right' }, { ...pray('p_nepal', 1, { cx: 0.91 }), handed: 'Left' }], S(7), 2),
  { within: 0.9, notBefore: 0.35 }
);
expectWaiting('two flat hands held apart, fingers together', run(() => [pray('p_nepal', 0, { cx: 0.6 }), pray('p_nepal', 1, { cx: 1.2 })], S(7), 3), '合在一起');

// Merge path: two raised hands close in, then the model reports a single (prayer-shaped) hand
{
  const MID = ASPECT / 2;
  // Hands 0.7 frame heights apart closing to 1.2 palm lengths by t = 0.6 s, one detection afterwards
  const closing = (after) => (t) => {
    if (t >= 0.6) return after(t);
    const half = (0.35 + (0.096 - 0.35) * (t / 0.6));
    return [LIB.open({ cx: MID - half }), LIB.open({ cx: MID + half })];
  };
  const merged = run(closing(() => [PRAY({ cx: MID })]), S(7), 3);
  const alone = run((t) => (t >= 0.6 ? [PRAY({ cx: MID })] : []), S(7), 3);
  expectTrigger('hands close in, then merge into one prayer hand', merged, { within: 1.25, notBefore: 0.85 });
  check('merge shortens the hold (vs. the same hand appearing alone)', merged.triggeredAt !== null && alone.triggeredAt !== null && merged.triggeredAt < alone.triggeredAt - 0.25, `merged t=${merged.triggeredAt?.toFixed(2)}s, alone t=${alone.triggeredAt?.toFixed(2)}s`);
  expectTrigger('merge with 15% dropped frames', run(closing(() => [PRAY({ cx: MID })]), S(7), 3, { drop: 0.15 }), { within: 1.6, notBefore: 0.85 });
  expectNone('hands close in, one leaves, a spread palm remains', run(closing(() => [LIB.open({ cx: MID - 0.096 })]), S(7), 3));
  // No approach: two flat hands held still and apart, then one is lowered. The survivor is a
  // prayer-shaped hand, so the wish still comes, but only after the full single-hand hold.
  const lowered = run((t) => (t < 0.8 ? [pray('p_nepal', 0, { cx: 0.6 }), pray('p_nepal', 1, { cx: 1.2 })] : [pray('p_nepal', 0, { cx: 0.6 })]), S(7), 3);
  expectTrigger('two hands apart, one lowered: full hold, no shortcut', lowered, { within: 1.9, notBefore: 1.5 });
}

// wishCharge: the continuous signal that drives the gathering light
{
  const engine = new GestureEngine();
  const series = [];
  let hint = 0;
  const HOLD = 22; // frames of prayer (0.73 s, just short of the trigger)
  for (let f = 0; f < 70; f++) {
    let dets = f < HOLD ? [jitter(PRAY())] : [];
    if (f === 12) dets = []; // one dropped frame in the middle of the hold
    const fr = engine.update(dets, ASPECT, 1000 + f * 33.3, S(7));
    series.push(fr.control.wishCharge);
    if (f === 12) hint = fr.hint.active ? fr.hint.progress : 0;
    if (fr.trigger) series.push(NaN);
  }
  let rises = true;
  for (let f = 1; f < HOLD; f++) if (!(series[f] >= series[f - 1] - 1e-9)) rises = false;
  let maxDrop = 0;
  for (let f = HOLD; f < series.length; f++) maxDrop = Math.max(maxDrop, series[f - 1] - series[f]);
  const peak = series[HOLD - 1];
  const ok = rises && peak > 0.6 && peak < 1 && series[12] >= series[11] && hint > 0.2 && maxDrop < 0.08 && series[HOLD + 3] > peak * 0.5 && series[series.length - 1] === 0;
  check('wishCharge rises with the hold, survives a dropped frame', ok, `0.25s=${series[8].toFixed(2)} 0.5s=${series[15].toFixed(2)} peak=${peak.toFixed(2)} | +0.1s=${series[HOLD + 3].toFixed(2)} +0.3s=${series[HOLD + 9].toFixed(2)} end=${series[series.length - 1].toFixed(2)} maxStep=-${maxDrop.toFixed(3)}`);
}
{
  // Two hands approaching raise the charge before they touch; it never jumps
  const engine = new GestureEngine();
  let maxStep = 0;
  let last = 0;
  let atApart = 0;
  let atClose = 0;
  for (let f = 0; f < 60; f++) {
    const t = f / FPS;
    const half = Math.max(0.03, 0.4 - t * 0.4);
    const fr = engine.update([{ ...LIB.open({ cx: ASPECT / 2 - half }), handed: 'Left' }, { ...LIB.open({ cx: ASPECT / 2 + half }), handed: 'Right' }], ASPECT, 1000 + t * 1000, S(7));
    const v = fr.control.wishCharge;
    maxStep = Math.max(maxStep, Math.abs(v - last));
    last = v;
    if (f === 10) atApart = v;
    if (f === 28) atClose = v;
  }
  check('wishCharge follows two hands closing in, without jumps', atApart === 0 && atClose > 0.5 && maxStep < 0.18, `apart=${atApart.toFixed(2)} close=${atClose.toFixed(2)} maxStep=${maxStep.toFixed(3)}`);
}

// A prayer-shaped hand at the earlier steps must do nothing an upright open palm would not do
for (const stage of [1, 2, 3, 4, 5, 6]) {
  expectAllNone(`12 prayer hands held at step ${stage + 1}`, PRAYERS.map(([n, k]) => run(() => [pray(n, k)], S(stage), 2.5)));
}
{
  // Hand-over from step 7: the snow gesture fires, then the user goes straight into the prayer.
  // The wish may not fire during the cooldown, and must not need longer than cooldown + hold.
  const engine = new GestureEngine();
  const ctx = S(6);
  let snowAt = null;
  let wishAt = null;
  for (let f = 0; f < 150 && wishAt === null; f++) {
    const t = f / FPS;
    const dets = snowAt === null ? [jitter(LIB.palmdown())] : [jitter(PRAY())];
    const fr = engine.update(dets, ASPECT, 1000 + t * 1000, ctx);
    if (fr.trigger && ctx.stage === 6) {
      snowAt = t;
      ctx.stage = 7;
    } else if (fr.trigger && ctx.stage === 7) {
      wishAt = t;
    }
  }
  const gap = wishAt !== null && snowAt !== null ? wishAt - snowAt : NaN;
  check('snow -> prayer hand-over respects the cooldown', gap >= 0.9 && gap <= 2.0, `snow t=${snowAt?.toFixed(2)}s, wish ${gap.toFixed(2)}s later`);

  // After the wish (stage 8) the charge stays up while the hands stay together, nothing fires
  // again, and the charge fades once the hands part.
  ctx.stage = 8;
  let again = 0;
  let minHeld = 1;
  let afterRelease = 1;
  for (let f = 0; f < 90; f++) {
    const t = wishAt + (f + 1) / FPS;
    const fr = engine.update(f < 45 ? [jitter(PRAY())] : [], ASPECT, 1000 + t * 1000, ctx);
    if (fr.trigger) again++;
    if (f < 45) minHeld = Math.min(minHeld, fr.control.wishCharge);
    else afterRelease = fr.control.wishCharge;
  }
  check('after the wish: charge holds while praying, then fades', again === 0 && minHeld > 0.9 && afterRelease === 0, `retriggers=${again} min while held=${minHeld.toFixed(2)} after release=${afterRelease.toFixed(2)}`);
}
seed = mainSeed;

console.log('--- robustness');
{
  // pose stability under heavier landmark noise: stable pose must never flicker
  for (const [name, want] of [['open', 'open'], ['fist', 'fist'], ['point', 'point'], ['victory', 'victory'], ['ok', 'pinch']]) {
    const engine = new GestureEngine();
    let flips = 0;
    let last = null;
    let wrong = 0;
    for (let f = 0; f < 240; f++) {
      const fr = engine.update([jitter(LIB[name](), 0.004, 0.003)], ASPECT, 1000 + f * 33.3, S(7));
      const p = fr.hands[0]?.pose;
      if (f > 8) {
        if (last !== null && p !== last) flips++;
        if (p !== want) wrong++;
      }
      last = p;
    }
    const ok = flips === 0 && wrong === 0;
    console.log(`${ok ? 'PASS' : 'FAIL'}  noisy ${name.padEnd(8)} stays "${want}" for 8s`.padEnd(64) + ` -> flips=${flips} wrongFrames=${wrong}`);
    ok ? pass++ : fail++;
  }
}
{
  // circle direction sign: clockwise on the mirrored preview must give a positive circleRate
  const engine = new GestureEngine();
  let rate = 0;
  for (let f = 0; f < 60; f++) {
    const t = f / FPS;
    // raw camera x decreases => mirrored x increases. Clockwise on screen (y down): x=cos, y=sin in mirrored space
    const h = shift(LIB.point(), -Math.cos(t * 2 * Math.PI) * 0.1, Math.sin(t * 2 * Math.PI) * 0.1);
    rate = engine.update([h], ASPECT, 1000 + t * 1000, S(2, { treeBuild: 0.3 })).control.circleRate;
  }
  const ok = rate > 0.6 && rate < 1.4;
  console.log(`${ok ? 'PASS' : 'FAIL'}  clockwise 1Hz circle -> circleRate`.padEnd(64) + ` -> ${rate.toFixed(2)} turns/s`);
  ok ? pass++ : fail++;
}
{
  // continuous tracking signals: fist charge, pinch charge, heart proximity, snow scatter
  const engine = new GestureEngine();
  let cFist = 0;
  let cPinch = 0;
  let cHeart = 0;
  let cSnow = false;
  for (let f = 0; f < 10; f++) cFist = engine.update([LIB.fist()], ASPECT, 1000 + f * 33.3, S(0)).control.fistCharge;
  engine.reset();
  for (let f = 0; f < 10; f++) cPinch = engine.update([LIB.ok()], ASPECT, 2000 + f * 33.3, S(2)).control.pinchCharge;
  engine.reset();
  for (let f = 0; f < 10; f++) cHeart = engine.update(rehome('wm_heart1', { size: 0.15 }), ASPECT, 3000 + f * 33.3, S(5)).control.heartCharge;
  engine.reset();
  for (let f = 0; f < 10; f++) cSnow = engine.update([LIB.palmdown()], ASPECT, 4000 + f * 33.3, S(7)).control.snowScatter;
  const ok = cFist > 0.8 && cPinch > 0.8 && cHeart > 0.7 && cSnow === true;
  console.log(`${ok ? 'PASS' : 'FAIL'}  live continuous tracking signals`.padEnd(64) + ` -> fist=${cFist.toFixed(2)} pinch=${cPinch.toFixed(2)} heart=${cHeart.toFixed(2)} snow=${cSnow}`);
  ok ? pass++ : fail++;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
