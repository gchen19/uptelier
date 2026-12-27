'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const limits = require('../public/term-limits');

const COLS = 40, ROWS = 12;
function make(guarded) {
  const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 100, allowProposedApi: true });
  const ser = new SerializeAddon(); term.loadAddon(ser);
  if (guarded) assert.strictEqual(limits.guard(term), true, 'xterm still has the functions this limits');
  return { term, ser, write: (s) => new Promise((r) => term.write(s, r)) };
}
const fill = Array.from({ length: ROWS + 5 }, (_, i) => `line ${i}`).join('\r\n');

test('a huge count takes no longer than a full screen', async () => {
  for (const f of ['L', 'M', 'S', 'T', 'b', 'I', 'Z']) {
    const t = make(true);
    await t.write(`${fill}x`);
    const t0 = performance.now();
    await t.write(`\x1b[2000000000${f}`);
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `CSI 2e9 ${f}: ${ms} ms`);
  }
});

// Compared with xterm itself, where the count is no more than the limit and a
// little beyond it.
test('what is on the screen is the same as without the limit', async () => {
  for (const f of ['L', 'M', 'S', 'T', 'I', 'Z']) {
    for (const n of ['', 0, 1, 3, ROWS - 1, ROWS, ROWS + 7]) {
      const a = make(true), b = make(false);
      const s = `${fill}\x1b[4;25H\x1b[${n}${f}after`;
      await Promise.all([a.write(s), b.write(s)]);
      const seen = ({ term }) => Array.from({ length: ROWS }, (_, y) => term.buffer.active.getLine(term.buffer.active.baseY + y).translateToString(true));
      assert.deepStrictEqual(seen(a), seen(b), `CSI ${n} ${f}`);
    }
  }
  for (const n of [1, 5, COLS, COLS * 2]) {
    const a = make(true), b = make(false);
    await Promise.all([a.write(`ab\x1b[${n}bc`), b.write(`ab\x1b[${n}bc`)]);
    assert.strictEqual(a.ser.serialize(), b.ser.serialize());
  }
});

test('a letter with very many accents is not repeated', async () => {
  const t = make(true);
  await t.write(`a${'\u0301'.repeat(400000)}`);
  const t0 = performance.now(), before = process.memoryUsage().rss;
  await t.write('\x1b[9999b'.repeat(500));
  assert.ok(performance.now() - t0 < 2000);
  assert.ok(process.memoryUsage().rss - before < 300e6);
  // Nor may many shorter ones fill the memory.
  const v = make(true);
  await v.write(`a${'\u0301'.repeat(4000)}${'\x1b[9999b'.repeat(20000)}`);
  assert.ok(process.memoryUsage().rss - before < 300e6);
  // An ordinary one is.
  const u = make(true);
  await u.write('e\u0301\x1b[3b');
  assert.strictEqual(u.term.buffer.active.getLine(0).translateToString(true), 'e\u0301'.repeat(4));
});

test('something that is no terminal is left alone', () => {
  assert.strictEqual(limits.guard(null), false);
  assert.strictEqual(limits.guard({}), false);
});

test('a paste can\'t end itself', () => {
  assert.strictEqual(limits.pasteText('a\x1b[201~\rrm x\x9b201~\x03\x7f'), 'a[201~\rrm x201~');
  const fine = 'tab\there\r\nünïcödé \u{1F525}\nend';
  assert.strictEqual(limits.pasteText(fine), fine);
});
