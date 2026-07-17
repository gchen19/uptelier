const test = require('node:test');
const assert = require('node:assert');
const { BelScanner } = require('./bell-sniffer');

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
