// Replies a terminal sends by itself, as opposed to keys a person pressed.
//
// A program in a window asks its terminal things (where is the cursor, what
// are you, what colour is the background) and every attached terminal
// answers on its input channel. hearthd gives a window's size to the client
// that typed last, so those answers must not count as typing: with a phone
// and a tmux mirror pane on one window, each query handed the size to
// whichever terminal answered last, and the other drew a 166-column screen
// in 41 columns.
//
// Ambiguity accepted: Ctrl/Shift+F3 sends CSI 1;5R, the shape of a cursor
// position report. It is still delivered; it just doesn't claim the size.

const REPORT = new RegExp([
  '\\x1b\\[\\??\\d+(?:;\\d+)*R',                    // cursor position
  '\\x1b\\[[?>=][\\d;]*c',                           // device attributes
  '\\x1b\\[\\??\\d+n',                               // device status
  '\\x1b\\[\\??[\\d;]*\\$y',                         // mode report
  '\\x1b\\[\\?[\\d;]*u',                             // keyboard protocol flags
  '\\x1b\\[\\d+(?:;\\d+)*t',                         // window size / state
  '\\x1b\\[[IO]',                                    // focus in / out
  '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)',      // OSC reply (colours)
  '\\x1b[P_^][^\\x1b]*\\x1b\\\\',                   // DCS / APC reply
].join('|'), 'y');

// True when `s` is one or more terminal replies and nothing else.
function reportsOnly(s) {
  if (typeof s !== 'string' || !s.length) return false;
  let i = 0;
  while (i < s.length) {
    REPORT.lastIndex = i;
    const m = REPORT.exec(s);
    if (!m) return false;
    i += m[0].length;
  }
  return true;
}

module.exports = { reportsOnly };
