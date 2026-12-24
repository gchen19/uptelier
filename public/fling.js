// Momentum ("fling") scrolling for surfaces the browser can't scroll natively
// (#70, #144): a terminal canvas, or a full-screen app (alt screen) in the chat
// view, where scroll has to be sent to the app as discrete steps (wheel notches
// or scrollLines) instead of moving a DOM scroller.
//
// Feed it the finger's position while dragging; it emits a step each time the
// finger crosses stepPx. On release it measures the recent velocity and, for a
// flick, keeps emitting with exponential decay, like a native scroll view. A
// new touch stops it (tap-to-stop). Steps per frame are capped so a hard
// flick can't flood the WebSocket.
//
// Direction: dir -1 = back in history (finger moving down), +1 = forward.
// Time and frames are injectable so it runs under node --test.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthFling = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    stepPx: 30,          // finger travel per step while dragging
    flingStepPx: 30,     // virtual travel per step during the fling
    minVelocity: 0.35,   // px/ms at release to count as a flick
    stopVelocity: 0.04,  // px/ms below which the fling ends
    friction: 0.967,     // velocity kept per 16.7ms frame (iOS-like: 0.998/ms)
    sampleMs: 100,       // velocity window before release
    maxStepsPerFrame: 2, // emission cap during the fling
    maxVelocity: 6,      // px/ms clamp (a stray huge flick)
  };

  class Fling {
    // onStep(dir): perform one scroll step. opts may override DEFAULTS and
    // provide now() and raf(cb)/caf(id) for tests.
    constructor(onStep, opts = {}) {
      this.onStep = onStep;
      this.o = Object.assign({}, DEFAULTS, opts);
      this.now = opts.now || (() => performance.now());
      this.raf = opts.raf || ((cb) => requestAnimationFrame(cb));
      this.caf = opts.caf || ((id) => cancelAnimationFrame(id));
      this.samples = [];
      this.lastY = 0;
      this.accum = 0;
      this.v = 0;
      this.pos = 0;
      this.frame = 0;
      this.lastT = 0;
    }

    get flinging() { return !!this.frame; }

    // Finger down. Returns true if it stopped a running fling, so the caller
    // can treat that touch as "stop" rather than a tap on the content.
    start(y) {
      const was = this.stop();
      this.samples = [{ y, t: this.now() }];
      this.lastY = y;
      this.accum = 0;
      return was;
    }

    // Finger moved to y while dragging. used: how much of it already scrolled
    // something else (px, + = forward); it counts for the speed, not for steps.
    move(y, used = 0) {
      const t = this.now();
      this.samples.push({ y, t });
      while (this.samples.length > 2 && t - this.samples[0].t > this.o.sampleMs) this.samples.shift();
      // Finger moving up (y decreasing) scrolls forward, like a scroll view.
      this.accum += this.lastY - y - used;
      this.lastY = y;
      while (Math.abs(this.accum) >= this.o.stepPx) {
        const dir = this.accum < 0 ? -1 : 1;
        this.onStep(dir);
        this.accum -= dir * this.o.stepPx;
      }
    }

    // Finger up. Starts a fling if the release was a flick; returns whether it
    // did.
    end() {
      const s = this.samples;
      this.samples = [];
      if (s.length < 2) return false;
      const t = this.now();
      const a = s[0];
      const b = s[s.length - 1];
      // A finger that paused before lifting is not a flick.
      if (t - b.t > 50) return false;
      const dt = b.t - a.t;
      if (dt <= 0) return false;
      let v = (a.y - b.y) / dt; // px/ms, + = forward
      if (Math.abs(v) < this.o.minVelocity) return false;
      v = Math.max(-this.o.maxVelocity, Math.min(this.o.maxVelocity, v));
      this.v = v;
      this.pos = this.accum; // carry the partial step over
      this.lastT = t;
      this.frame = this.raf(() => this._tick());
      return true;
    }

    stop() {
      if (!this.frame) return false;
      this.caf(this.frame);
      this.frame = 0;
      this.v = 0;
      return true;
    }

    _tick() {
      const t = this.now();
      const dt = Math.min(64, Math.max(1, t - this.lastT)); // a stalled tab mustn't jump
      this.lastT = t;
      this.pos += this.v * dt;
      this.v *= Math.pow(this.o.friction, dt / 16.7);
      let n = 0;
      while (Math.abs(this.pos) >= this.o.flingStepPx && n < this.o.maxStepsPerFrame) {
        const dir = this.pos < 0 ? -1 : 1;
        this.onStep(dir);
        this.pos -= dir * this.o.flingStepPx;
        n++;
      }
      // Over the cap: drop the excess rather than letting a backlog build.
      if (Math.abs(this.pos) >= this.o.flingStepPx) this.pos = Math.sign(this.pos) * (this.o.flingStepPx - 1);
      if (Math.abs(this.v) < this.o.stopVelocity) { this.frame = 0; this.v = 0; return; }
      this.frame = this.raf(() => this._tick());
    }
  }

  return { Fling, DEFAULTS };
});
