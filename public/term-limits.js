// What may go into a terminal: sane counts for the parser (xterm.js, in the
// browser and in hearthd), and clean text for a paste.
//
// "Insert N lines", "delete N lines", "scroll N lines", "repeat the last
// character N times" and "N tab stops on" are done one at a time, whatever N says. Ten bytes in a
// log can ask for two billion, and the parser is busy for minutes; in hearthd,
// where all windows share one process, every terminal stands still with it.
// More lines than the screen has, or characters than fit on it, look no
// different: so that is the most they get.
//
//   guard(term) -> were the parser's functions found?
//
// A program that asked for it is told where a paste begins and ends (bracketed
// paste), so that a shell doesn't run the lines in it. Text that contains the
// end mark itself gets out of there, and what follows is typed. So no control
// characters in a paste, as in other terminals: only tab and line breaks.
//
//   pasteText(text) -> text
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthTermLimits = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const LIMITS = {
    insertLines: (t) => t.rows,
    deleteLines: (t) => t.rows,
    scrollUp: (t) => t.rows,
    scrollDown: (t) => t.rows,
    repeatPrecedingCharacter: (t) => t.rows * t.cols,
    cursorForwardTab: (t) => t.cols,
    cursorBackwardTab: (t) => t.cols,
  };
  // A character can carry any number of accents, and all are repeated with it:
  // 400,000 of them on one letter, times a screenful, are gigabytes.
  function lastLength(h) {
    const b = h._activeBuffer, line = b && b.lines.get(b.ybase + b.y);
    if (!line) return 1;
    return Math.max(1, ...[1, 2].map((back) => (b.x >= back ? line.getString(b.x - back).length : 0)));
  }
  // The longest that anybody writes, a flag or a family, are under 16.
  const repeats = (t, length) => (length > 32 ? 0 : Math.floor((t.rows * t.cols) / length));
  function guard(term) {
    const h = term && term._core && term._core._inputHandler;
    if (!h) return false;
    let all = true;
    for (const [name, most] of Object.entries(LIMITS)) {
      const run = h[name];
      if (typeof run !== 'function') { all = false; continue; }
      // The parser calls these by name on the handler, with its live
      // parameters: params[0] is the count.
      h[name] = function limited(p) {
        const max = name === 'repeatPrecedingCharacter' ? repeats(term, lastLength(this)) : most(term);
        if (!max) return true;
        if (p && p.params && p.params[0] > max) p.params[0] = max;
        return run.call(this, p);
      };
    }
    return all;
  }
  // eslint-disable-next-line no-control-regex
  const pasteText = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
  return { guard, pasteText };
});
