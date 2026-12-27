const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('fs');
const path = require('path');
const { BelScanner, BellSniffer } = require('./bell-sniffer');

const BEL = '\x07';
const ESC = '\x1b';
const feed = (scanner, ...parts) => scanner.feed(Buffer.from(parts.join(''), 'binary'));

test('counts a standalone BEL as a real bell', () => {
  assert.equal(new BelScanner().feed(Buffer.from(BEL)), 1);
});

test('counts multiple standalone bells', () => {
  assert.equal(new BelScanner().feed(Buffer.from(`a${BEL}b${BEL}${BEL}c`)), 3);
});

test('plain output with no bell → 0', () => {
  assert.equal(new BelScanner().feed(Buffer.from('hello world\r\n$ ')), 0);
});

test('OSC title terminated by BEL is NOT a bell (the prompt false-positive)', () => {
  // ESC ] 0 ; user@host: ~ BEL  — exactly what a shell PS1 emits every prompt.
  const s = new BelScanner();
  assert.equal(feed(s, `${ESC}]0;user@host: ~${BEL}`), 0);
});

test('many OSC titles then one real bell → 1', () => {
  const s = new BelScanner();
  const prompt = `${ESC}]0;title${BEL}$ `;
  assert.equal(feed(s, prompt, prompt, prompt, BEL, prompt), 1);
});

test('OSC terminated by ST (ESC backslash), then a real bell → 1', () => {
  const s = new BelScanner();
  assert.equal(feed(s, `${ESC}]0;title${ESC}\\`, BEL), 1);
});

test('real bell, OSC-with-BEL, real bell → 2', () => {
  const s = new BelScanner();
  assert.equal(feed(s, BEL, `${ESC}]2;x${BEL}`, BEL), 2);
});

test('CSI sequences are ignored and do not mask a following bell', () => {
  const s = new BelScanner();
  assert.equal(feed(s, `${ESC}[1;31mred${ESC}[0m`, BEL), 1);
});

test('OSC split across feed() calls — terminator still not counted', () => {
  const s = new BelScanner();
  assert.equal(feed(s, `${ESC}]0;par`), 0);      // OSC opened, no terminator yet
  assert.equal(feed(s, `tial${BEL}`), 0);         // terminator arrives next chunk
  assert.equal(feed(s, BEL), 1);                  // now a real bell
});

test('bell split-adjacent to an OSC across chunks', () => {
  const s = new BelScanner();
  assert.equal(feed(s, BEL, `${ESC}`), 1);        // real bell, then a dangling ESC
  assert.equal(feed(s, `]0;t${BEL}`), 0);         // ESC completes into OSC; its BEL not counted
});

test('DCS string (ESC P … ST) is treated as a string, not bells', () => {
  const s = new BelScanner();
  assert.equal(feed(s, `${ESC}Psome-dcs-data${ESC}\\`, BEL), 1);
});

test('unterminated OSC longer than the cap resets so later bells are seen', () => {
  const s = new BelScanner();
  const runaway = `${ESC}]0;` + 'x'.repeat(9000); // exceeds MAX_OSC_LEN (8192), no terminator
  feed(s, runaway);
  assert.equal(feed(s, BEL), 1); // parser recovered to NORMAL
});

test('ESC followed by a normal byte returns to normal, bell counted', () => {
  const s = new BelScanner();
  assert.equal(feed(s, `${ESC}A`, BEL), 1);
});

// --- flag mode (native Windows, #88) ---------------------------------------
// tmux-windows crashes on pipe-pane, so the Windows backend reads tmux's own
// window_bell_flag instead. These exercise _reconcile with a stubbed _run (no
// real tmux needed), so they run in Linux CI where the live path can't.

// Build a flag-mode sniffer whose _run returns canned tmux output. `windowsOut`
// is the list-windows response; everything else (list-clients, select-window,
// new-window) returns ''. Records every _run call for assertions.
function flagSniffer(windowsOut) {
  const bell = new BellSniffer(['s'], { mode: 'flag', dir: os.tmpdir() });
  bell._calls = [];
  bell._run = async (args) => {
    bell._calls.push(args);
    return args[0] === 'list-windows' ? windowsOut : '';
  };
  return bell;
}

test('flag mode: window_bell_flag → hasBell, parsing CRLF (the #88 bug)', async () => {
  // CRLF line endings: a plain split('\n') would leave '\r' on the last field
  // (the name, so '_bell-park\r' would not be recognised). w0 is backgrounded.
  const bell = flagSniffer('0|0|0|1|@0|w0\r\n1|0|0|0|@1|w1\r\n2|1|0|0|@2|_bell-park\r\n');
  await bell._reconcile('s', new Set());
  assert.equal(bell.hasBell('s', 0), true, 'backgrounded w0 bell registered despite CRLF');
  assert.equal(bell.hasBell('s', 1), false, 'w1 (no bell) stays clear');
});

test('flag mode: never calls pipe-pane (it crashes tmux-windows)', async () => {
  const bell = flagSniffer('0|0|0|1|@0|w0\r\n2|1|0|0|@2|_bell-park\r\n');
  await bell._reconcile('s', new Set());
  assert.ok(!bell._calls.some((a) => a[0] === 'pipe-pane'), 'no pipe-pane in flag mode');
});

test('flag mode: hasBell clears when the flag drops (window viewed)', async () => {
  const bell = flagSniffer('0|0|0|1|@0|w0\r\n2|1|0|0|@2|_bell-park\r\n');
  await bell._reconcile('s', new Set());
  assert.equal(bell.hasBell('s', 0), true);
  // Next poll: w0 now current and its flag cleared by tmux → hasBell drops.
  bell._run = async (args) => (args[0] === 'list-windows' ? '0|1|0|0|@0|w0\r\n2|0|0|0|@2|_bell-park\r\n' : '');
  await bell._reconcile('s', new Set());
  assert.equal(bell.hasBell('s', 0), false, 'flag cleared → hasBell false');
});

// --- a window that was looked at (pipe mode) --------------------------------

function pipeSniffer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-seen-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bell = new BellSniffer(['s'], { mode: 'pipe', dir });
  bell._run = async (args) => (args[0] === 'list-windows' ? '0|1|1|0|@0|w0\n' : '');
  const ring = () => fs.appendFileSync(bell.panes.get('s:0').file, '\x07');
  const tick = (viewed = []) => bell._reconcile('s', new Set(), new Set(viewed));
  return { bell, ring, tick };
}

test('clear: a look between two ticks ends the bell, and the next one counts again', async (t) => {
  const { bell, ring, tick } = pipeSniffer(t);
  await tick();
  ring();
  await tick();
  assert.equal(bell.hasBell('s', 0), true);
  bell.clear('s', 0);
  assert.equal(bell.hasBell('s', 0), false);
  await tick();
  assert.equal(bell.hasBell('s', 0), false);
  ring();
  await tick();
  assert.equal(bell.hasBell('s', 0), true);
});

test('clear: a bell rung in view, not read yet, does not come up after it was left', async (t) => {
  const { bell, ring, tick } = pipeSniffer(t);
  await tick();
  ring();
  bell.clear('s', 0);
  await tick();
  assert.equal(bell.hasBell('s', 0), false);
  ring();
  await tick(['@0']); // still in view
  assert.equal(bell.hasBell('s', 0), false);
});
