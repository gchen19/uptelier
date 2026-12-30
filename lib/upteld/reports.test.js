const test = require('node:test');
const assert = require('node:assert');
const { reportsOnly } = require('./reports');

test('terminal replies are recognised', () => {
  for (const s of [
    '\x1b[24;80R', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2026;2$y', '\x1b[?1u',
    '\x1b[8;43;166t', '\x1b[I', '\x1b[O', '\x1b]11;rgb:1111/1010/0f0f\x07', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\',
    '\x1bP>|xterm.js(5.5.0)\x1b\\', '\x1b[24;80R\x1b[?1;2c\x1b]11;rgb:0/0/0\x07',
  ]) assert.strictEqual(reportsOnly(s), true, JSON.stringify(s));
});

test('keys, text and mouse are not replies', () => {
  for (const s of [
    '', 'a', '\r', '\x1b', '\x1b[A', '\x1bOA', '\x1b[5~', '\x1b[1;5C', '\x1b[Z', '\x03', 'ls -la\r',
    '\x1b[<0;10;5M', '\x1b[200~pasted\x1b[201~', '\x1b[24;80Rx', 'x\x1b[24;80R', '\x1b[c',
  ]) assert.strictEqual(reportsOnly(s), false, JSON.stringify(s));
});
