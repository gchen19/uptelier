// Predictive local echo (#146), after mosh: on a slow link, show typed
// characters at the cursor immediately, underlined until the server's echo
// confirms them, instead of waiting a round trip per keystroke.
//
// The prediction is NOT written into the terminal. The xterm buffer only ever
// holds what the server sent; predictions are an overlay the page draws via the
// `show` callback. A wrong guess can therefore never corrupt the screen, only
// flash briefly.
//
// Rules (deliberately conservative):
//   - Predict only printable single characters typed at the END of the line's
//     content (nothing to the right of the cursor), never near the right edge
//     (wrapping), never on the alternate screen (full-screen apps draw where
//     they like), never on a line that looks like a password prompt.
//   - Backspace removes an unconfirmed prediction locally; any other key
//     (arrows, control keys, escape sequences, paste) drops all predictions
//     and lets the server's output speak.
//   - Confirmed: the cells at the anchor now hold the predicted characters.
//   - Mismatch: the cursor has moved past a predicted cell that holds
//     something else, or left the row. -> drop, and stop DISPLAYING
//     predictions ("untrusted") until one is confirmed again. Predictions
//     are still tracked while untrusted, which is how trust comes back.
//   - No echo at all (password, raw mode app): the oldest prediction times
//     out -> drop, untrusted.
//   - Display only when the measured echo time (smoothed) is above a
//     threshold: on a fast link there is nothing to hide.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthPredict = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PASSWORD_RE = /(pass(word|phrase)|passcode|\bpin\b|token)[^:]*:\s*$/i;

  class PredictiveEcho {
    constructor(term, opts = {}) {
      this.term = term;
      this.now = opts.now || (() => Date.now());
      this.show = opts.show || (() => {});
      this.thresholdMs = opts.thresholdMs != null ? opts.thresholdMs : 60;
      this.minTimeoutMs = opts.minTimeoutMs != null ? opts.minTimeoutMs : 1000;
      this.srtt = opts.initialRtt != null ? opts.initialRtt : null; // smoothed echo time
      this.trusted = true;
      this.pred = null; // { x, row, text, times[], frozen }
      this.shown = null;
    }

    get displaying() {
      return this.trusted && this.srtt != null && this.srtt >= this.thresholdMs;
    }

    reset() {
      this.pred = null;
      this._render();
    }

    // Call with each chunk of user input, before it is sent to the server.
    onInput(data) {
      const buf = this.term.buffer.active;
      if (buf.type === 'alternate') { this.reset(); return; }
      if (data === '\r') {
        if (this.pred) this.pred.frozen = true; // echo still due; no more chars on this line
        return;
      }
      if (data === '\x7f' || data === '\b') {
        const p = this.pred;
        if (p && !p.frozen && p.text.length) {
          p.text = p.text.slice(0, -1);
          p.times.pop();
          if (!p.text.length) this.pred = null;
          this._render();
        } else {
          this.reset();
        }
        return;
      }
      const printable = data.length === 1 && data >= ' ' && data !== '\x7f';
      if (!printable) { this.reset(); return; }

      let p = this.pred;
      if (p && p.frozen) return;
      if (!p) {
        const row = buf.baseY + buf.cursorY;
        const line = buf.getLine(row);
        if (!line) return;
        const text = line.translateToString(true);
        if (text.length > buf.cursorX) return; // content right of the cursor: not at end
        if (PASSWORD_RE.test(text)) return;
        p = this.pred = { x: buf.cursorX, row, text: '', times: [], frozen: false };
      }
      if (p.x + p.text.length >= this.term.cols - 1) return; // would wrap
      p.text += data;
      p.times.push(this.now());
      this._render();
    }

    // Call after server output has been parsed into the buffer.
    onParsed() {
      const p = this.pred;
      if (!p) return;
      const buf = this.term.buffer.active;
      if (buf.type === 'alternate') { this.reset(); return; }
      const line = buf.getLine(p.row);
      if (!line) { this.reset(); return; }
      const cell = buf.getNullCell ? buf.getNullCell() : undefined;
      const charAt = (x) => {
        const c = line.getCell(x, cell);
        return c ? c.getChars() : '';
      };

      let k = 0;
      while (k < p.text.length && charAt(p.x + k) === p.text[k]) k++;
      if (k > 0) {
        const t = this.now();
        for (let i = 0; i < k; i++) this._sample(t - p.times[i]);
        p.x += k;
        p.text = p.text.slice(k);
        p.times.splice(0, k);
        this.trusted = true;
      }

      const cursorRow = buf.baseY + buf.cursorY;
      if (p.text.length) {
        const movedOff = cursorRow !== p.row;
        const past = cursorRow === p.row && buf.cursorX > p.x;
        if (movedOff || past) {
          // The server put something else where we guessed.
          if (!p.frozen || !movedOff) this.trusted = false;
          this.pred = null;
        }
      } else if (p.frozen || cursorRow !== p.row) {
        this.pred = null;
      } else if (!p.text.length) {
        this.pred = null; // all confirmed; the next key re-anchors at the cursor
      }
      this._render();
    }

    // Call periodically (a few times a second) to expire unechoed predictions.
    tick() {
      const p = this.pred;
      if (!p || !p.times.length) return;
      const limit = Math.max(this.minTimeoutMs, 3 * (this.srtt || 0));
      if (this.now() - p.times[0] > limit) {
        this.trusted = false;
        this.reset();
      }
    }

    // Re-run the overlay (e.g. after the viewport scrolled).
    refresh() { this._render(); }

    _sample(ms) {
      this.srtt = this.srtt == null ? ms : this.srtt * 0.8 + ms * 0.2;
    }

    _render() {
      const p = this.pred;
      const buf = this.term.buffer.active;
      let next = null;
      if (p && p.text.length && this.displaying && buf.viewportY === buf.baseY) {
        next = { x: p.x, y: p.row - buf.viewportY, text: p.text };
      }
      const key = next ? `${next.x},${next.y},${next.text}` : '';
      const prev = this.shown ? `${this.shown.x},${this.shown.y},${this.shown.text}` : '';
      if (key === prev) return;
      this.shown = next;
      this.show(next);
    }
  }

  return { PredictiveEcho, PASSWORD_RE };
});
