import assert from 'node:assert/strict';
import test from 'node:test';
import { bindDrag } from '../src/drag.js';

function setup() {
  const canvas = new EventTarget();
  const captures = [];
  const moves = [];
  let starts = 0;
  canvas.setPointerCapture = (id) => captures.push(id);
  bindDrag(canvas, () => starts++, (dx) => moves.push(dx));
  function fire(type, pointerId, clientX = 0, button = 0) {
    canvas.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX, button }));
  }
  return { fire, captures, moves, starts: () => starts };
}

test('a second touch cannot move, rebase or end an active drag', () => {
  const { fire, captures, moves, starts } = setup();
  fire('pointerdown', 0, 20);
  fire('pointerdown', 2, 250);
  fire('pointermove', 2, 280);
  fire('pointerup', 2);
  fire('lostpointercapture', 2);
  fire('pointermove', 0, 25);
  assert.deepEqual(captures, [0]);
  assert.equal(starts(), 1);
  assert.deepEqual(moves, [5]);
});

for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  test(event + ' releases the drag and permits a fresh start', () => {
    const { fire, moves } = setup();
    fire('pointerdown', 1, 20);
    fire(event, 1);
    fire('pointermove', 1, 70);
    fire('pointerdown', 2, 90);
    fire('pointermove', 2, 83);
    assert.deepEqual(moves, [-7]);
  });
}

test('secondary mouse buttons do not spin the tree', () => {
  const { fire, captures, moves } = setup();
  fire('pointerdown', 1, 20, 2);
  fire('pointermove', 1, 30);
  assert.deepEqual(captures, []);
  assert.deepEqual(moves, []);
});
