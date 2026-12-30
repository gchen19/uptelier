// What an attaching terminal is sent must leave it exactly where the window's
// own terminal is: same cells, same cursor, and the same reaction to whatever
// the program prints next.
const test = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const { snapshot, PartialSequence, trimAlternate } = require('./snapshot');
const { ModeTracker } = require('./modes');
const { RESET } = require('./daemon');

const write = (t, s) => new Promise((r) => t.write(s, r));
const create = (cols, rows) => new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });

function cells(t) {
  const b = t.buffer.active;
  const out = [];
  for (let y = 0; y < t.rows; y++) {
    const l = b.getLine(b.baseY + y);
    for (let x = 0; x < t.cols; x++) {
      const c = l.getCell(x);
      const blank = c.getChars() === '' || c.getChars() === ' ';
      out.push([c.getChars().trim(), c.getBgColorMode(), c.getBgColor(), ...(blank ? [] : [c.getFgColorMode(), c.getFgColor(), c.isBold(), c.isInverse()])].join());
    }
  }
  return out;
}

// before: written to the window; then a client attaches; after: written to both.
async function check(name, before, after, { cols = 40, rows = 10, scrollback = 1000, was = null } = {}) {
  const a = create(was ? was.cols : cols, was ? was.rows : rows);
  const ser = new SerializeAddon();
  a.loadAddon(ser);
  const modes = new ModeTracker();
  const partial = new PartialSequence();
  if (was) { await write(a, was.text); modes.feed(was.text); a.resize(cols, rows); trimAlternate(a); }
  for (const p of [].concat(before)) { modes.feed(p); partial.feed(p); await write(a, p); }
  const b = create(cols, rows);
  await write(b, 'left over\x1b(0\x1b[3;5r\x1b[?6h'); // from the window it showed before
  await write(b, RESET + snapshot(a, ser, { scrollback, modes: modes.replay(), partial: partial.text }));
  const cur = (t) => [t.buffer.active.cursorX, t.buffer.active.cursorY];
  if (!partial.text) assert.deepStrictEqual(cur(b), cur(a), `${name}: cursor`);
  await write(a, after); await write(b, after);
  const [x, y] = [cells(a), cells(b)];
  const i = x.findIndex((c, k) => c !== y[k]);
  assert.strictEqual(i, -1, `${name}: column ${i % cols}, row ${Math.floor(i / cols)}: want ${x[i]} got ${y[i]}`);
  assert.deepStrictEqual(cur(b), cur(a), `${name}: cursor after more output`);
  a.dispose(); b.dispose();
}

const fill = Array.from({ length: 10 }, (_, i) => `line${i}`).join('\r\n');
// An agent's input box at the bottom, each row cleared and drawn again.
const box = (cols, rows) => ['─'.repeat(cols), '❯ hi', '─'.repeat(cols), '  ? for shortcuts'].map((l, i) => `\x1b[${rows - 3 + i};1H\x1b[2K${l}`).join('') + `\x1b[${rows - 2};5H`;
const CASES = [
  ['cursor above a full-width last row', `| > hello\r\n${'='.repeat(40)}\x1b[1;10H`, 'W'],
  ['waiting to wrap', 'x'.repeat(40), 'y'],
  ['waiting to wrap above other text', `\r\nbelow\x1b[H${'x'.repeat(40)}`, 'y'],
  ['waiting to wrap, wide character', '漢'.repeat(20), '字b'],
  ['scroll margins', `${fill}\x1b[2;8r\x1b[8;1H`, '\r\nNEW\r\nNEW2'],
  ['scroll margins, alternate screen', `\x1b[?1049h${fill}\x1b[2;8r\x1b[8;1H`, '\nX\nY'],
  ['saved cursor', '\x1b[3;5H\x1b7\x1b[9;1Hstatus', '\x1b8HERE'],
  ['origin mode', '\x1b[3;8r\x1b[?6h\x1b[2;1H', 'O\x1b[1;1Htop'],
  ['line drawing', '\x1b(0lqqk', 'x'],
  ['line drawing in G1', '\x1b)0abc', '\x0eqqq\x0f'],
  ['tab stops', '\x1b[3g\x1b[1;5H\x1bH\r', '\tT'],
  ['background without text', '\x1b[?1049h\x1b[44m\x1b[2J\x1b[4;10H\x1b[47m      \x1b[0m', 'x'],
  ['insert mode', 'abc\x1b[4h\x1b[1;1H', 'X'],
  ['back from the alternate screen', `$ vim\r\n${'-'.repeat(40)}\x1b[1;6H\x1b[?1049h\x1b[2J\x1b[41mred`, '\x1b[?1049l\x1b[0mback'],
  ['half a colour sequence', ['abc \x1b[38;2;25'], '5;0;0mred'],
  ['half a title', ['abc \x1b]0;my ti'], 'tle\x07def'],
  ['half a title, half a terminator', ['abc \x1b]0;my title\x1b'], '\\def'],
  ['drawn at a wider size before', box(40, 10), '!', { was: { cols: 112, rows: 10, text: `\x1b[?1049h${box(112, 10)}` } }],
  ['drawn at a wider and taller size before', box(40, 10), '!', { was: { cols: 112, rows: 12, text: `\x1b[?1049h${box(112, 12)}` } }],
  ['no scrollback asked', `${'z'.repeat(95)}\r\n`.repeat(12), 'c', { scrollback: 0 }],
];
for (const [name, before, after, o] of CASES) test(`snapshot: ${name}`, () => check(name, before, after, o));

test('snapshot: random screens', async () => {
  let seed = 7;
  const R = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const T = ['abc', '漢字', 'é', 'x'.repeat(25), ' '];
  const step = () => [() => T[R(T.length)], () => T[R(T.length)], () => '\r\n', () => `\x1b[${1 + R(10)};${1 + R(40)}H`, () => `\x1b[${R(3)}K`,
    () => `\x1b[${31 + R(6)}m`, () => `\x1b[${41 + R(6)}m`, () => '\x1b[0m', () => `\x1b[${1 + R(4)}P`, () => `\x1b[${1 + R(3)}L`][R(10)]();
  for (let n = 0; n < 300; n++) {
    const s = (R(2) ? '\x1b[?1049h' : '') + Array.from({ length: 25 }, step).join('');
    await check(JSON.stringify(s), s, `${step()}${step()}Q`);
  }
});

test('PartialSequence: the same whatever the chunks; a huge one is not kept', () => {
  const stream = 'a\x1b[1;31mb\x1b(Bc\x1b]0;t\x07d\x1bP1$r\x1b\\e\x1b7f\x1b[?25';
  for (let cut = 0; cut <= stream.length; cut++) {
    const p = new PartialSequence();
    p.feed(stream.slice(0, cut)); p.feed(stream.slice(cut));
    assert.strictEqual(p.text, '\x1b[?25', `cut at ${cut}`);
  }
  const p = new PartialSequence();
  p.feed('\x1b]0;title\x1b'); p.feed('[1');
  assert.strictEqual(p.text, '\x1b[1', 'ESC ends a string too');
  p.feed('m\x1bPq');
  for (let i = 0; i < 50; i++) p.feed('#'.repeat(10000));
  assert.ok(p.text.length < 70000 && p.text.startsWith('\x1b]9999;'), p.text.slice(0, 20));
  p.feed('\x1b\\');
  assert.strictEqual(p.text, '');
});
