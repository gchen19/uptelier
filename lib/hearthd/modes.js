// DEC private modes that @xterm/addon-serialize does not put into its snapshot
// (measured in the #132 spike): mouse encodings ?1005 (UTF-8), ?1006 (SGR),
// ?1015 (urxvt), cursor visibility ?25 and alternate scroll ?1007. hearthd
// tracks them from the PTY output stream and replays them after the snapshot
// on attach, otherwise a reattached client loses SGR mouse (clicks arrive in
// the wrong encoding) or shows a cursor the app hid.
const TRACKED = new Set(['25', '1005', '1006', '1007', '1015']);

// Longest incomplete `ESC [ ? <params>` prefix we carry across chunks. Real
// mode sequences are short; anything longer is not one we track.
const MAX_TAIL = 64;

const SEQ_RE = /\x1b\[\?([\d;]*)([hl])/g;

class ModeTracker {
  constructor() {
    this.modes = new Map(); // mode number (string) -> 'h' | 'l'
    this.tail = '';
  }

  feed(chunk) {
    const s = this.tail ? this.tail + chunk : chunk;
    SEQ_RE.lastIndex = 0;
    let m;
    while ((m = SEQ_RE.exec(s))) {
      for (const n of m[1].split(';')) if (TRACKED.has(n)) this.modes.set(n, m[2]);
    }
    // Carry over a trailing sequence that may complete in the next chunk:
    // an ESC with only `[`, `?`, digits and `;` after it.
    this.tail = '';
    const esc = s.lastIndexOf('\x1b');
    if (esc >= 0 && s.length - esc <= MAX_TAIL && /^\x1b(\[(\?[\d;]*)?)?$/.test(s.slice(esc))) {
      this.tail = s.slice(esc);
    }
  }

  // Escape sequence that restores the tracked modes on a fresh terminal.
  replay() {
    let out = '';
    for (const [n, v] of this.modes) out += `\x1b[?${n}${v}`;
    return out;
  }
}

module.exports = { ModeTracker, TRACKED };
