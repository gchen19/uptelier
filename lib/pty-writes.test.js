'use strict';
// Typing that arrives while a terminal is closing must not be written to a
// descriptor that is closed, and perhaps already somebody else's.

const test = require('node:test');
const assert = require('node:assert');
const { guardWrites } = require('./terminal-backend');

const skip = process.platform === 'win32' ? 'ConPTY has no such queue' : false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a closed PTY drops what is still written to it; an open one gets everything', { skip }, async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...a) => { logged.push(a.join(' ')); });
  const p = guardWrites(require('node-pty').spawn('/bin/cat', [], { cols: 80, rows: 24 }));
  t.after(() => p.kill('SIGKILL'));
  let seen = '';
  p.onData((d) => { seen += d; });
  for (const word of ['one ', 'two ', 'three']) p.write(word);
  p.write('\r');
  for (let i = 0; i < 100 && !/one two three/.test(seen); i++) await sleep(20);
  assert.match(seen, /one two three/);

  p._socket.destroy(); // what happens when the program at the other end is gone
  await new Promise(setImmediate);
  p.write('too late');
  await sleep(100);
  assert.deepStrictEqual(logged, []);
  assert.strictEqual(p._writeStream._writeQueue.length, 0);
});

test('a program that does not read holds nobody up, and gets it all once it does', { skip }, async (t) => {
  // Raw, so the terminal itself neither echoes nor drops anything.
  const p = guardWrites(require('node-pty').spawn('/bin/sh', ['-c', 'stty raw -echo; echo ready; sleep 1; head -c 300000 | wc -c; sleep 5'], { cols: 80, rows: 24 }));
  t.after(() => p.kill('SIGKILL'));
  let seen = '';
  p.onData((d) => { seen += d; });
  const until = async (re) => { for (let i = 0; i < 400 && !re.test(seen); i++) await sleep(20); assert.match(seen, re); };
  await until(/ready/);
  const began = Date.now();
  p.write('x'.repeat(300000));
  assert.ok(Date.now() - began < 500, 'the write returns at once');
  await sleep(50);
  assert.ok(Date.now() - began < 900, 'and so does everything else');
  await until(/300000/);
});
