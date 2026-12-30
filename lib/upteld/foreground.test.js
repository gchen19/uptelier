'use strict';
// Is the shell at its prompt? (foreground.js), with a made-up console, and once
// for real where a shell can be made to report its prompt.
const test = require('node:test');
const assert = require('node:assert');
const { Foreground } = require('./foreground');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const make = (own = [10]) => {
  const con = { pids: own, asked: 0 };
  const fg = new Foreground({ pid: 10, settleMs: 40, sureMs: 60, list: async () => { con.asked++; await sleep(5); return con.pids; } });
  return { con, fg };
};

test('a shell that never says it prompts: nothing is claimed, nothing is asked', async () => {
  const { con, fg } = make();
  fg.typed('ls\r');
  assert.strictEqual(await fg.read(), null);
  assert.strictEqual(con.asked, 0);
});

test('prompt, a program, the prompt again', async () => {
  const { con, fg } = make([10, 11]); // Git Bash: two from the start
  fg.prompted(); await sleep(20);
  assert.strictEqual(await fg.read(), 'shell');
  fg.typed('claud'); assert.strictEqual(fg.known, 'shell', 'only typed so far');
  con.pids = [10, 11, 12];
  fg.typed('e\r');
  assert.strictEqual(fg.known, null);
  assert.strictEqual(await fg.read(), 'program');
  assert.deepStrictEqual(fg.pids, [12]);
  const n = con.asked;
  assert.strictEqual(await fg.read(), 'program');
  assert.strictEqual(con.asked, n, 'it stays one until the next prompt, without asking');
  con.pids = [10, 11];
  fg.prompted();
  assert.strictEqual(fg.known, 'shell');
});

test('the shell itself is busy: a cmdlet, a loop, a line that goes on', async () => {
  const { con, fg } = make();
  fg.prompted(); await sleep(20);
  fg.typed('1..9 | % {\r');
  assert.strictEqual(await fg.read(), 'shell');
  assert.strictEqual(fg.known, null, 'but it is not at its prompt');
  assert.strictEqual(con.asked, 2);
  await fg.read();
  assert.strictEqual(con.asked, 2, 'asked now and then only');
});

test('typed ahead: the prompt that follows does not hide the program it starts', async () => {
  const { con, fg } = make();
  fg.prompted(); await sleep(20);
  con.pids = [10, 12]; fg.typed('sleep 1\r'); await fg.read();
  fg.typed('claude\r');
  con.pids = [10, 13]; fg.prompted();
  assert.strictEqual(fg.known, null);
  assert.strictEqual(await fg.read(), 'program');
});

test('what was typed went to the program: at the prompt once nothing has started', async () => {
  const { con, fg } = make();
  fg.prompted(); await sleep(20);
  con.pids = [10, 12]; fg.typed('python\r'); await fg.read();
  fg.typed('exit()\r');
  con.pids = [10]; fg.prompted();
  assert.strictEqual(await fg.read(), 'shell');
  await sleep(700);
  assert.strictEqual(fg.known, 'shell', 'found out without anyone looking');
});

// The app starts an agent by typing its command into a shell that is loading.
for (const [name, own] of [['PowerShell', [10]], ['Git Bash', [10, 11]]]) {
  test(`typed before the first prompt (${name}): the program is seen, and the shell after it`, async () => {
    const { con, fg } = make(own);
    fg.typed('claude\r');
    fg.prompted();
    assert.strictEqual(fg.known, null, 'not taken for a shell that waits');
    con.pids = [...own, 20];
    assert.strictEqual(await fg.read(), 'program');
    con.pids = own;
    fg.prompted(); await sleep(20);
    assert.strictEqual(fg.known, 'shell');
    fg.typed('1..9 | % {\r');
    assert.strictEqual(await fg.read(), 'shell', 'what a bare prompt holds is known by now');
  });
}

test('Enter right after the first prompt, before the console was counted', async () => {
  const { con, fg } = make();
  fg.prompted(); fg.typed('claude\r');
  con.pids = [10, 20]; await sleep(20);
  assert.strictEqual(await fg.read(), 'program');
});

test('what a program starts is counted too, a few times', async () => {
  const { con, fg } = make();
  fg.prompted(); await sleep(20);
  con.pids = [10, 20]; fg.typed('npm start\r'); await fg.read();
  con.pids = [10, 20, 21]; await sleep(1520);
  await fg.read(); await sleep(20);
  assert.deepStrictEqual(fg.pids, [20, 21]);
  con.pids = [10]; fg.prompted();
  assert.deepStrictEqual(fg.pids, []);
});

test('a shell in the shell: what is started in it later is counted, and its end', async () => {
  const con = { pids: [10], asked: 0 };
  const fg = new Foreground({ pid: 10, againMs: [20, 20], list: async () => { con.asked++; return con.pids; } });
  const look = async () => { for (let i = 0; i < 4; i++) { await sleep(30); await fg.read(); } await sleep(5); };
  fg.prompted(); await sleep(5);
  con.pids = [10, 20]; fg.typed('cmd\r'); await fg.read(); await look();
  const n = con.asked;
  con.pids = [10, 20, 21];
  fg.typed('claud'); await look();
  assert.strictEqual(con.asked, n, 'nothing was entered: not asked for ever');
  fg.typed('e\r'); await look();
  assert.deepStrictEqual(fg.pids, [20, 21]);
  assert.strictEqual(con.asked, n + 2, 'a few times, again');
  con.pids = [10, 20]; fg.typed('\x03'); await look();
  assert.deepStrictEqual(fg.pids, [20], 'ended without Enter');
  assert.strictEqual(fg.known, 'program');
});

test('a program that takes its time to start after a line typed ahead', async () => {
  const con = { pids: [10] };
  const fg = new Foreground({ pid: 10, settleMs: 20, sureMs: 5000, list: async () => con.pids });
  fg.typed('claude\r'); fg.prompted();
  await sleep(100);
  assert.strictEqual(await fg.read(), 'shell');
  con.pids = [10, 20]; await sleep(520);
  assert.strictEqual(await fg.read(), 'program');
});

test('the console cannot be asked: not known, rather than wrong', async () => {
  const fg = new Foreground({ pid: 10, list: async () => null });
  fg.prompted(); await sleep(5);
  assert.strictEqual(await fg.read(), 'shell');
  fg.typed('x\r');
  assert.strictEqual(await fg.read(), null);
});
