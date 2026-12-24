// Momentum scrolling (#70, #144): public/fling.js under a fake clock.
const test = require('node:test');
const assert = require('node:assert');
const { Fling } = require('../public/fling.js');

function harness(opts = {}) {
  let t = 0;
  let pending = null;
  let id = 0;
  const steps = [];
  const f = new Fling((d) => steps.push(d), {
    now: () => t,
    raf: (cb) => { pending = cb; return ++id; },
    caf: () => { pending = null; },
    ...opts,
  });
  return {
    f, steps,
    advance(ms) { t += ms; },
    // Run frames until the fling stops (or a safety cap).
    runFrames(max = 2000) {
      let n = 0;
      while (pending && n < max) { const cb = pending; pending = null; t += 16; cb(); n++; }
      return n;
    },
    framePending: () => !!pending,
  };
}

// Drag from y0 to y1 in `ms`, sampled every 10ms.
function drag(h, y0, y1, ms) {
  h.f.start(y0);
  const n = Math.max(1, Math.round(ms / 10));
  for (let i = 1; i <= n; i++) { h.advance(ms / n); h.f.move(y0 + (y1 - y0) * i / n); }
}

test('dragging emits one step per stepPx, in the scroll-view direction', () => {
  const h = harness();
  drag(h, 400, 280, 400); // finger up 120px, slowly
  assert.deepStrictEqual(h.steps, [1, 1, 1, 1]);
  const h2 = harness();
  drag(h2, 100, 190, 400); // finger down 90px = back in history
  assert.deepStrictEqual(h2.steps, [-1, -1, -1]);
});

test('a slow drag does not fling on release', () => {
  const h = harness();
  drag(h, 400, 280, 600);
  assert.strictEqual(h.f.end(), false);
  assert.strictEqual(h.framePending(), false);
});

test('a finger that pauses before lifting does not fling', () => {
  const h = harness();
  drag(h, 400, 200, 80);
  h.advance(120);
  assert.strictEqual(h.f.end(), false);
});

test('a flick keeps scrolling well past the drag, then decays to a stop', () => {
  const h = harness();
  drag(h, 500, 380, 80); // 1.5 px/ms flick
  const dragged = h.steps.length;
  assert.strictEqual(h.f.end(), true);
  const frames = h.runFrames();
  assert.ok(frames < 2000, 'fling ends on its own');
  assert.ok(h.steps.length > dragged * 3, `travelled ${h.steps.length} steps vs ${dragged} dragged`);
  assert.ok(h.steps.every((d) => d === 1));
  assert.strictEqual(h.f.flinging, false);
});

test('a fling back in history steps -1', () => {
  const h = harness();
  drag(h, 200, 320, 80);
  h.f.end();
  h.runFrames();
  assert.ok(h.steps.length > 10);
  assert.ok(h.steps.every((d) => d === -1));
});

test('a new touch stops the fling at once and reports it', () => {
  const h = harness();
  drag(h, 500, 380, 80);
  h.f.end();
  assert.strictEqual(h.f.flinging, true);
  const before = h.steps.length;
  assert.strictEqual(h.f.start(300), true);
  assert.strictEqual(h.framePending(), false);
  assert.strictEqual(h.steps.length, before);
  assert.strictEqual(h.f.start(300), false, 'nothing to stop the second time');
});

test('steps per frame are capped, so a hard flick cannot flood', () => {
  const h = harness();
  let maxPerFrame = 0;
  drag(h, 900, 300, 60); // 10 px/ms, clamped to maxVelocity
  h.f.end();
  // Count steps frame by frame.
  for (let i = 0; i < 2000 && h.f.flinging; i++) {
    const before = h.steps.length;
    h.runFrames(1);
    maxPerFrame = Math.max(maxPerFrame, h.steps.length - before);
  }
  assert.ok(maxPerFrame <= 2, `max ${maxPerFrame} steps in one frame`);
});

test('travel that scrolled something else makes no steps, but counts for the flick', () => {
  const h = harness();
  h.f.start(100);
  for (let i = 1; i <= 6; i++) { h.advance(10); h.f.move(100 + i * 20, -20); }
  assert.deepStrictEqual(h.steps, []);
  assert.ok(h.f.end());
  h.runFrames();
  assert.ok(h.steps.length > 2 && h.steps.every((d) => d === -1));
});
