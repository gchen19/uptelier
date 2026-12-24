// Predictive local echo (#146) against a real headless xterm: the "server"
// is whatever we write into the terminal.
const test = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const { PredictiveEcho } = require('../public/predict-echo.js');

function setup({ rtt = 300, prompt = 'PS C:\\> ' } = {}) {
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  let clock = 0;
  const shown = [];
  const pe = new PredictiveEcho(term, { now: () => clock, show: (s) => shown.push(s), initialRtt: rtt });
  const write = (s) => new Promise((ok) => term.write(s, ok));
  const server = async (s) => { await write(s); pe.onParsed(); };
  const type = (s) => { for (const ch of s) pe.onInput(ch); };
  const advance = (ms) => { clock += ms; };
  const last = () => shown[shown.length - 1];
  return { term, pe, write, server, type, advance, last, shown, prompt };
}

test('typed characters show at once, then confirm as the echo arrives', async () => {
  const s = setup();
  await s.write(s.prompt);
  s.type('ls');
  assert.deepStrictEqual(s.last(), { x: 8, y: 0, text: 'ls' });
  s.advance(300);
  await s.server('l');
  assert.deepStrictEqual(s.last(), { x: 9, y: 0, text: 's' }, 'confirmed prefix leaves the overlay');
  await s.server('s');
  assert.strictEqual(s.last(), null);
  assert.ok(s.pe.srtt >= 250, `srtt ${s.pe.srtt}`);
});

test('nothing is displayed on a fast link', async () => {
  const s = setup({ rtt: 10 });
  await s.write(s.prompt);
  s.type('ab');
  assert.strictEqual(s.shown.filter(Boolean).length, 0);
});

test('a wrong guess drops predictions and pauses display until one confirms', async () => {
  const s = setup();
  await s.write(s.prompt);
  s.type('x');
  await s.server('Y'); // app echoed something else, cursor moved past
  assert.strictEqual(s.last(), null);
  assert.strictEqual(s.pe.trusted, false);
  s.type('z');
  assert.strictEqual(s.last(), null, 'untrusted: tracked but not shown');
  await s.server('z');
  assert.strictEqual(s.pe.trusted, true, 'a confirmed echo restores trust');
  s.type('q');
  assert.deepStrictEqual(s.last(), { x: 10, y: 0, text: 'q' });
});

test('no echo (password) times out and stops display', async () => {
  const s = setup();
  await s.write('Enter secret thing ');
  s.type('hunter2');
  assert.ok(s.last(), 'shown at first: not recognisable as a prompt');
  s.advance(2000);
  s.pe.tick();
  assert.strictEqual(s.last(), null);
  assert.strictEqual(s.pe.trusted, false);
  s.type('x');
  assert.strictEqual(s.last(), null);
});

test('never predicts on a line that looks like a password prompt', async () => {
  const s = setup();
  await s.write('Password: ');
  s.type('secret');
  assert.strictEqual(s.shown.filter(Boolean).length, 0);
  assert.strictEqual(s.pe.pred, null);
});

test('backspace removes an unconfirmed prediction locally', async () => {
  const s = setup();
  await s.write(s.prompt);
  s.type('abc');
  s.pe.onInput('\x7f');
  assert.deepStrictEqual(s.last(), { x: 8, y: 0, text: 'ab' });
});

test('Enter: the line echo confirms, the newline clears', async () => {
  const s = setup();
  await s.write(s.prompt);
  s.type('dir');
  s.pe.onInput('\r');
  s.type('more'); // typed ahead before the echo: not predicted on the old line
  assert.deepStrictEqual(s.last(), { x: 8, y: 0, text: 'dir' });
  await s.server('dir\r\n');
  assert.strictEqual(s.last(), null);
  assert.strictEqual(s.pe.trusted, true);
});

test('other keys and the alternate screen drop predictions', async () => {
  const s = setup();
  await s.write(s.prompt);
  s.type('ab');
  s.pe.onInput('\x1b[D'); // left arrow
  assert.strictEqual(s.last(), null);
  await s.write('\x1b[?1049h');
  s.type('q');
  assert.strictEqual(s.pe.pred, null);
});

test('no prediction mid-line or at the right edge', async () => {
  const s = setup();
  await s.write(s.prompt + 'abc\x1b[3D'); // cursor back over existing text
  s.type('x');
  assert.strictEqual(s.pe.pred, null);
  const e = setup();
  await e.write('x'.repeat(39));
  e.type('yz');
  assert.strictEqual(e.shown.filter(Boolean).length, 0);
});

test('a shell that redraws the whole input line still confirms', async () => {
  const s = setup();
  await s.write(s.prompt);
  s.type('git');
  // PSReadLine style: return to the start of input and rewrite it, coloured.
  await s.server('\x1b[9G\x1b[33mg\x1b[0m');
  await s.server('\x1b[9G\x1b[33mgi\x1b[0m');
  await s.server('\x1b[9G\x1b[33mgit\x1b[0m');
  assert.strictEqual(s.last(), null);
  assert.strictEqual(s.pe.trusted, true);
});
