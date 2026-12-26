// The screen as a string that redraws it on another terminal: what a client
// gets when it attaches.
//
// @xterm/addon-serialize writes the text, the colours and most modes. This
// adds what it leaves out, all of which a program relies on without drawing
// it again when a client reattaches at the same size:
//   - the cursor. The addon moves there relative to the end of the last row,
//     and is a column off when that row is full (the bottom border of an
//     agent's input box). It is placed absolutely here.
//   - scroll margins, the saved cursor, line-drawing charsets, tab stops,
//     the cursor's shape
//   - blank rows below the text that have a background colour
//   - the normal screen's cursor under the alternate one, for when it returns
//   - a sequence of which only the first half has arrived
// Some of that has no public API in xterm.js; where a field is missing (another
// version), that part is left out.

const at = (row, col) => `\x1b[${row + 1};${col + 1}H`;

function color(mode, value, base) {
  if (mode === 'rgb') return [base + 8, 2, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
  if (mode === 'default') return [];
  if (value >= 16) return [base + 8, 5, value];
  return [value & 8 ? base + 60 + (value & 7) : base + (value & 7)];
}
const fgOf = (c) => color(c.isFgRGB() ? 'rgb' : c.isFgPalette() ? 'pal' : 'default', c.getFgColor(), 30);
const bgOf = (c) => color(c.isBgRGB() ? 'rgb' : c.isBgPalette() ? 'pal' : 'default', c.getBgColor(), 40);

// SGR for a buffer cell or the terminal's current attributes, from scratch.
function sgr(c) {
  const p = [0];
  for (const [f, n] of [['isBold', 1], ['isDim', 2], ['isItalic', 3], ['isUnderline', 4], ['isBlink', 5],
    ['isInverse', 7], ['isInvisible', 8], ['isStrikethrough', 9], ['isOverline', 53]]) if (c[f]()) p.push(n);
  return `\x1b[${p.concat(fgOf(c), bgOf(c)).join(';')}m`;
}

// Blank cells with a background colour, in the visible rows.
function backgrounds(buf, rows, cols, top) {
  let out = '';
  for (let y = 0; y < rows; y++) {
    const line = buf.getLine(top + y);
    if (!line) continue;
    let start = 0;
    let bg = '';
    const flush = (x) => { if (bg) out += `${at(y, start)}\x1b[0;${bg}m\x1b[${x - start}X`; };
    for (let x = 0; x < cols; x++) {
      const c = line.getCell(x);
      const b = c && c.getChars() === '' && c.getWidth() > 0 ? bgOf(c).join(';') : '';
      if (b !== bg) { flush(x); bg = b; start = x; }
    }
    flush(cols);
  }
  return out;
}

// The addon forces some line wraps by printing and erasing, and can take the
// last character of the row above with it. Draw those again.
function wrapEnds(buf, rows, cols, top) {
  let out = '';
  for (let y = 0; y < rows - 1; y++) {
    const next = buf.getLine(top + y + 1);
    if (!next || !next.isWrapped) continue;
    const line = buf.getLine(top + y);
    const c = line.getCell(cols - 1);
    if (c.getWidth() === 0) out += cursorTo(buf, cols, y, cols, top, 0);
    else if (c.getChars()) out += `${at(y, cols - 1)}${sgr(c)}${c.getChars()}`;
    else out += `${at(y, cols - 1)}${sgr(c)}\x1b[X`;
  }
  return out;
}

// Put the cursor at (x, y). Past the last column it is waiting to wrap, which
// only printing a character there brings about.
function cursorTo(buf, x, y, cols, top, dy) {
  if (x < cols) return at(y - dy, x);
  const line = buf.getLine(top + y);
  let col = cols - 1;
  let c = line && line.getCell(col);
  if (c && c.getWidth() === 0 && col > 0) c = line.getCell(--col);
  if (!c || !c.getChars()) return at(y - dy, cols - 1);
  return `${at(y - dy, col)}${sgr(c)}${c.getChars()}`;
}

function margins(b, rows) {
  if (!b || !Number.isInteger(b.scrollTop) || !Number.isInteger(b.scrollBottom)) return '\x1b[r';
  return b.scrollTop === 0 && b.scrollBottom >= rows - 1 ? '\x1b[r' : `\x1b[${b.scrollTop + 1};${b.scrollBottom + 1}r`;
}

function savedCursor(b, rows, cols) {
  if (!b || !Number.isInteger(b.savedX) || !Number.isInteger(b.savedY)) return null;
  return at(Math.min(rows - 1, Math.max(0, b.savedY - b.ybase)), Math.min(cols - 1, b.savedX));
}

function charsets(core) {
  const cs = core._charsetService;
  if (!cs || !Array.isArray(cs._charsets)) return '';
  let out = '';
  // Only line drawing matters to later output; a set is known by what it maps.
  [')', '*', '+'].forEach((g, i) => { if (cs._charsets[i + 1] && cs._charsets[i + 1].q === '─') out += `\x1b${g}0`; });
  if (cs._charsets[0] && cs._charsets[0].q === '─') out = `\x1b(0${out}`;
  return out + (['', '\x0e', '\x1bn', '\x1bo'][cs.glevel] || '');
}

function tabStops(b, cols) {
  if (!b || !b.tabs) return '';
  const mine = Object.keys(b.tabs).filter((k) => b.tabs[k] && k < cols).map(Number);
  if (mine.length === Math.ceil(cols / 8) && mine.every((k) => k % 8 === 0)) return '';
  return `\x1b[3g${mine.map((k) => `${at(0, k)}\x1bH`).join('')}`;
}

function cursorShape(core) {
  const m = core.coreService && core.coreService.decPrivateModes;
  const n = m && { block: 1, underline: 3, bar: 5 }[m.cursorStyle];
  return n ? `\x1b[${n + (m.cursorBlink === false ? 1 : 0)} q` : '';
}

// The addon assumes that a wrapped row starts with a character, and loses the
// row otherwise (a long command line, partly erased): everything below moves up
// by one. Such rows are written as rows of their own.
function serialize(ser, core, scrollback, rows) {
  const undo = [];
  const b = core.buffers || {};
  for (const lines of [b.normal, b.alt].map((x) => x && x.lines)) {
    if (!lines) continue;
    for (let y = Math.max(0, lines.length - rows - scrollback); y < lines.length; y++) {
      const l = lines.get(y);
      if (l && l.isWrapped && !l.hasContent(0)) { l.isWrapped = false; undo.push(l); }
    }
  }
  try { return ser.serialize({ scrollback }); } finally { for (const l of undo) l.isWrapped = true; }
}

// xterm cuts the rows of its normal screen when it gets narrower, not those of
// the alternate one: what an agent drew at a desktop's width stays past a
// phone's edge. The addon writes it all, and the client that attaches gets rows
// that wrap over the agent's input box. Called after each resize.
function trimAlternate(term) {
  const alt = ((term._core || {}).buffers || {}).alt;
  if (!alt || !alt.lines || typeof alt.getNullCell !== 'function') return;
  for (let y = 0; y < alt.lines.length; y++) {
    const line = alt.lines.get(y);
    if (line && line.length > term.cols) line.resize(term.cols, alt.getNullCell());
  }
}

const ALT = '\x1b[?1049h\x1b[H';

// term: @xterm/headless Terminal; ser: its SerializeAddon.
// tail: ModeTracker's replay, and PartialSequence's pending text.
function snapshot(term, ser, { scrollback = 0, modes = '', partial = '' } = {}) {
  const { rows, cols } = term;
  const core = term._core || {};
  const inner = core.buffers || {};
  const active = term.buffer.active;
  let s = serialize(ser, core, scrollback, rows);

  const alt = active.type === 'alternate' ? s.indexOf(ALT) : -1;
  if (alt >= 0) {
    const n = term.buffer.normal;
    // Leaving the alternate screen returns to the cursor saved on entering it.
    const under = `\x1b[?6l${backgrounds(n, rows, cols, n.baseY)}\x1b[0m${margins(inner.normal, rows)}`
      + (savedCursor(inner.normal, rows, cols) || at(n.cursorY, Math.min(cols - 1, n.cursorX)));
    s = s.slice(0, alt) + under + s.slice(alt);
  }

  const b = core.buffer;
  const origin = !!term.modes.originMode;
  const dy = origin && b && Number.isInteger(b.scrollTop) ? b.scrollTop : 0;
  const pen = core._inputHandler && core._inputHandler._curAttrData;
  const saved = savedCursor(b, rows, cols);
  // Absolute positions need origin mode off, and one cell is printed again,
  // which insert mode would shift.
  s += `\x1b[?6l\x1b[4l${wrapEnds(active, rows, cols, active.baseY)}${backgrounds(active, rows, cols, active.baseY)}${tabStops(b, cols)}${margins(b, rows)}`;
  if (saved) s += `${saved}${b.savedCurAttrData && b.savedCurAttrData.isBold ? sgr(b.savedCurAttrData) : '\x1b[0m'}\x1b7`;
  if (origin) s += '\x1b[?6h';
  s += cursorTo(active, active.cursorX, active.cursorY, cols, active.baseY, dy);
  s += pen && pen.isBold ? sgr(pen) : '\x1b[0m';
  if (term.modes.insertMode) s += '\x1b[4h';
  return s + cursorShape(core) + modes + charsets(core) + partial;
}

// The start of an escape sequence whose rest hasn't arrived. A client that
// attaches just then would print the rest as text.
const MAX_PARTIAL = 64 * 1024;
class PartialSequence {
  constructor() { this.state = 0; this.text = ''; } // 0 text, 1 ESC, 2 CSI, 3 string, 4 string + ESC

  feed(d) {
    let from = this.state ? 0 : -1; // where the open sequence starts in d
    for (let i = 0; i < d.length; i++) {
      const c = d.charCodeAt(i);
      if (this.state === 0) {
        if (c === 0x1b) { this.state = 1; this.text = ''; from = i; }
      } else if (c === 0x18 || c === 0x1a) {
        this.state = 0; // CAN, SUB: called off
      } else if (this.state === 1) {
        if (c === 0x5b) this.state = 2;
        else if (c === 0x5d || c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) this.state = 3;
        else if (c === 0x1b) { this.text = ''; from = i; }
        else if (c >= 0x30 && c <= 0x7e) this.state = 0; // else intermediates: ESC ( B
      } else if (this.state === 2) {
        if (c === 0x1b) { this.state = 1; this.text = ''; from = i; }
        else if (c >= 0x40 && c <= 0x7e) this.state = 0;
      } else if (this.state === 3) {
        if (c === 0x07) this.state = 0;
        else if (c === 0x1b) this.state = 4;
      } else if (c === 0x5c) {
        this.state = 0;
      } else { // ESC ended the string and starts something new
        this.state = 1; this.text = ''; from = i - 1; i--;
        if (from < 0) { this.text = '\x1b'; from = 0; }
      }
    }
    if (!this.state) { this.text = ''; return; }
    this.text += d.slice(Math.max(0, from));
    // A picture or a long title: what is left of it goes into one nobody reads.
    if (this.text.length > MAX_PARTIAL) this.text = '\x1b]9999;';
  }
}

module.exports = { snapshot, PartialSequence, sgr, trimAlternate };
