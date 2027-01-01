import assert from 'node:assert/strict';
import test from 'node:test';
import { createDemoTimeline } from '../src/demoTimeline.js';

function setup() {
  let now = 0;
  let id = 0;
  const tasks = new Map();
  const stages = [];
  const clock = {
    performance: { now: () => now },
    setTimeout(fn, delay) {
      tasks.set(id, { fn, at: now + delay });
      return id++;
    },
    clearTimeout(key) {
      tasks.delete(key);
    }
  };
  const demo = createDemoTimeline((stage) => stages.push(stage), () => stages.push('end'), clock);
  function advance(ms) {
    const until = now + ms;
    for (const [key, task] of tasks) {
      if (task.at > until) continue;
      tasks.delete(key);
      now = task.at;
      task.fn();
    }
    now = until;
  }
  demo.start();
  return { demo, stages, advance };
}

test('pause preserves the unplayed fraction of the first and subsequent intervals', () => {
  const { demo, stages, advance } = setup();
  advance(100);
  demo.setPaused(true);
  advance(60000);
  demo.setPaused(true);
  assert.equal(demo.active, true);
  demo.setPaused(false);
  advance(149);
  assert.deepEqual(stages, []);
  advance(1);
  assert.deepEqual(stages, [1]);
  advance(1200);
  demo.setPaused(true);
  advance(2000);
  demo.setPaused(false);
  demo.setPaused(false);
  advance(499);
  assert.deepEqual(stages, [1]);
  advance(1);
  assert.deepEqual(stages, [1, 2]);
});

test('stopping while paused prevents a late stage on resume', () => {
  const { demo, stages, advance } = setup();
  demo.setPaused(true);
  demo.stop();
  demo.setPaused(false);
  advance(20000);
  assert.equal(demo.active, false);
  assert.deepEqual(stages, []);
});

test('restart discards old timeouts and completes the eight steps exactly once', () => {
  const { demo, stages, advance } = setup();
  advance(200);
  demo.start();
  advance(18399);
  assert.deepEqual(stages, [1, 2, 3, 4, 5, 6, 7]);
  advance(1);
  assert.equal(demo.active, false);
  demo.setPaused(false);
  advance(20000);
  assert.deepEqual(stages, [1, 2, 3, 4, 5, 6, 7, 8, 'end']);
});
