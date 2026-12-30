// What the page is told about the program in a window (lib/pane-state.js).
const test = require('node:test');
const assert = require('node:assert');
const PS = require('./pane-state');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(20); }
}

test('a shell at its prompt is told from one running a script', () => {
  for (const a of [['-bash'], ['/bin/zsh', '-l'], ['bash', '--rcfile', '/x/rc', '-i'], ['/bin/sh'], ['fish']]) assert.ok(PS.isPromptShell(a), a.join(' '));
  for (const a of [['bash', 'x.sh'], ['sh', '-c', 'sleep 1'], ['bash', '-lc', 'x'], ['vim'], ['node', '/bin/x'], ['shfmt'], []]) assert.ok(!PS.isPromptShell(a), a.join(' '));
});

test('program names', () => {
  assert.strictEqual(PS.progName('/usr/bin/vim'), 'vim');
  assert.strictEqual(PS.progName('-zsh'), 'zsh');
  assert.strictEqual(PS.progName('C:\\Windows\\System32\\cmd.exe'), 'cmd');
  assert.strictEqual(PS.progName('nginx: master process'), 'nginx');
  assert.strictEqual(PS.progName(''), null);
});

test('/proc stat: a name with spaces and parentheses; the pty behind a device number', () => {
  assert.deepStrictEqual(PS.parseStat('12 (a) b (c) S 1 12 12 34819 77 4194304 0'), { ppid: 1, pgrp: 12, tty: 34819, tpgid: 77, start: null });
  assert.strictEqual(PS.parseStat('12 (a) 1 2) S 1 12 12 34819 77 4194304 1 2 3 4 5 6 7 8 20 0 1 0 987654 0 0').start, '987654');
  assert.strictEqual(PS.parseStat('garbage'), null);
  assert.strictEqual(PS.ptsPath(34819), '/dev/pts/3');
  assert.strictEqual(PS.ptsPath((137 << 8) | 2), '/dev/pts/258');
  assert.strictEqual(PS.ptsPath(1025), null, 'a console is not a pty');
  assert.strictEqual(PS.ptsPath(0), null);
});

test('stty: only echo off in line mode is a password prompt', () => {
  const gnu = (l) => `speed 38400 baud; rows 24; columns 80; line = 0;\nintr = ^C; quit = ^\\;\n-parenb cs8\nisig ${l} iexten -echo_x echoe echok -echonl -noflsh\nechoctl echoke`;
  assert.strictEqual(PS.parseStty(gnu('icanon echo')), false);
  assert.strictEqual(PS.parseStty(gnu('icanon -echo')), true);
  assert.strictEqual(PS.parseStty(gnu('-icanon -echo')), false);
  assert.strictEqual(PS.parseStty('lflags: icanon isig iexten -echo echoe -echok echoke\n\t-echonl'), true, 'macOS');
  assert.strictEqual(PS.parseStty('nonsense'), null);
});

test('macOS ps rows', () => {
  const ps = (tpgid, ...more) => [`  100   100   ${tpgid} -zsh`, ...more].join('\n');
  assert.deepStrictEqual(PS.foregroundFromPs(ps(100), 100), { fg: 'shell', cmd: 'zsh', agent: null, start: null });
  assert.deepStrictEqual(PS.foregroundFromPs(ps(200, '  200   200   200 /usr/bin/vim a b'), 100), { fg: 'program', cmd: 'vim', agent: null, start: null });
  assert.deepStrictEqual(PS.foregroundFromPs(ps(200, '  200   200   200 /bin/sh /x/wrap', '  201   200   200 claude'), 100), { fg: 'program', cmd: 'sh', agent: 'claude', start: null });
  assert.deepStrictEqual(PS.foregroundFromPs('', 100), { fg: null, cmd: null, agent: null, start: null });
});

test('alternate screen is followed through the stream, split anywhere', () => {
  const t = new PS.AltTracker();
  assert.strictEqual(t.alt, null);
  t.feed('\x1b[?1049l hello');
  assert.strictEqual(t.alt, false);
  for (const c of 'x\x1b[?1h\x1b[?25;1049hy') t.feed(c);
  assert.strictEqual(t.alt, true);
  t.feed('\x1b[?2004h');
  assert.strictEqual(t.alt, true);
  t.feed('\x1b'); t.feed('c');
  assert.strictEqual(t.alt, false);
});

test('Windows, and an engine that knows only a name: unknown stays null', async () => {
  const win = await PS.paneState({ alt: false, uid: 'u', pid: 5 }, { platform: 'win32' });
  assert.deepStrictEqual(win, { alt: false, fg: null, cmd: null, agent: null, start: null, noEcho: null, copyMode: false, uid: 'u' });
  assert.strictEqual((await PS.paneState({ alt: true, pid: 5 }, { platform: 'win32' })).fg, 'program');
  const wsl = await PS.paneState({ alt: false, copyMode: true, command: 'claude', uid: 'u' });
  assert.deepStrictEqual(wsl, { alt: false, fg: 'program', cmd: 'claude', agent: 'claude', start: null, noEcho: null, copyMode: true, uid: 'u' });
  assert.strictEqual((await PS.paneState({ command: 'bash' })).fg, 'shell');
});

test('a real shell: prompt, program, pipeline, password prompt', { skip: process.platform === 'win32' ? 'no job control' : false }, async () => {
  const pty = require('node-pty');
  const p = pty.spawn('/bin/bash', ['--norc', '--noprofile', '-i'], { cols: 80, rows: 24, env: { ...process.env, PS1: '$ ' } });
  const memo = {};
  const st = () => PS.paneState({ alt: false, pid: p.pid, uid: 'u' }, { memo });
  const until = async (want) => {
    let s;
    const ok = await waitFor(async () => { s = await st(); return Object.keys(want).every((k) => s[k] === want[k]); });
    assert.ok(ok, `${JSON.stringify(s)} never became ${JSON.stringify(want)}`);
  };
  try {
    await until({ fg: 'shell', cmd: 'bash', noEcho: false });
    p.write('sleep 30\r');
    await until({ fg: 'program', cmd: 'sleep', noEcho: false });
    p.write('\x03');
    await until({ fg: 'shell' });
    p.write('true | sleep 30\r'); // the group's leader is already gone
    await until({ fg: 'program', cmd: 'sleep' });
    p.write('\x03');
    await until({ fg: 'shell' });
    p.write('read -s -p "Password: " x\r');
    await until({ fg: 'shell', noEcho: true });
    p.write('secret\r');
    await until({ fg: 'shell', noEcho: false });
    p.write("sh -c 'stty -echo; sleep 30'\r");
    await until({ fg: 'program', noEcho: true });
  } finally { p.kill('SIGKILL'); }
});

test('every job in front has an id of its own, and keeps it', { skip: process.platform === 'linux' ? false : 'reads /proc' }, async () => {
  const p = require('node-pty').spawn('/bin/bash', ['--norc', '--noprofile', '-i'], { cols: 80, rows: 24, env: { ...process.env, PS1: '$ ' } });
  const memo = {};
  const st = (m = memo) => PS.paneState({ alt: false, pid: p.pid, uid: 'u' }, { memo: m });
  const front = async (fg, cmd) => {
    let s;
    assert.ok(await waitFor(async () => { s = await st(); return s.fg === fg && s.cmd === cmd && s.front; }), JSON.stringify(s));
    return s.front;
  };
  try {
    const shell = await front('shell', 'bash');
    const seen = [shell];
    for (let i = 0; i < 2; i++) {
      p.write('sleep 30\r');
      const id = await front('program', 'sleep');
      assert.ok(!seen.includes(id), 'the same command again is another one');
      seen.push(id);
      assert.strictEqual((await st({})).front, id, 'also to somebody who asks for the first time');
      p.write('\x03');
      assert.strictEqual(await front('shell', 'bash'), shell);
    }
    // What a program starts itself is no other job.
    p.write("sh -c 'sleep 0.4; sleep 0.4; sleep 0.4; exec sleep 30'\r");
    const id = await front('program', 'sh');
    assert.strictEqual(await front('program', 'sleep'), id);
    p.write('\x03');
    await front('shell', 'bash');
    // Its first process has ended: known from before, or only its group.
    p.write('sleep 0.6 | sleep 30\r');
    const line = await front('program', 'sleep');
    const pid = Number(line.split('.')[0]);
    assert.ok(await waitFor(() => !require('fs').existsSync(`/proc/${pid}`)));
    assert.strictEqual((await st()).front, line);
    const late = await st({});
    assert.deepStrictEqual([late.fg, late.front], ['program', `${pid}.?`]);
    p.write('\x03');
    // Gone before the first look: it is another job than the last one all the same.
    const last = await front('shell', 'bash');
    p.write('true | sleep 30\r');
    const next = await front('program', 'sleep');
    assert.ok(next !== last && next !== line, next);
  } finally { p.kill('SIGKILL'); }
});

test('an agent that a long-running script starts late', { skip: process.platform === 'linux' ? false : 'reads /proc' }, async () => {
  const pty = require('node-pty');
  const fs = require('fs');
  const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'hb-pane-'));
  fs.writeFileSync(`${dir}/job.sh`, 'read x\n(exec -a claude sleep 30)\nread x\n');
  const p = pty.spawn('/bin/bash', [`${dir}/job.sh`], { cols: 80, rows: 24 });
  const memo = {};
  const agent = async () => (await PS.paneState({ alt: false, pid: p.pid }, { memo })).agent;
  const later = () => { memo.since -= 60000; memo.looked -= 6000; };
  try {
    assert.ok(await waitFor(async () => await agent() === null && memo.val));
    later();
    p.write('\r');
    assert.ok(await waitFor(async () => { later(); return await agent() === 'claude'; }), 'seen though the script is old');
  } finally { p.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PaneWatcher: soon after output, once more when it settles, not while paused', async () => {
  let value = { a: 1 };
  const reads = []; const seen = [];
  const w = new PS.PaneWatcher({ read: async (o) => { reads.push(o.quiet); return { ...value }; }, onChange: (s) => seen.push(s.a), minGapMs: 100, idleMs: 60000 });
  w.poke();
  assert.ok(await waitFor(() => seen.length === 1, 300), 'first answer');
  value = { a: 2 };
  const t = Date.now();
  while (Date.now() - t < 500) { w.poke(); await sleep(10); }
  assert.deepStrictEqual(seen, [1, 2]);
  assert.ok(reads.length <= 8, `steady output is sampled, not followed (${reads.length})`);
  await sleep(150);
  assert.strictEqual(reads[reads.length - 1], true, 'a last look once it is quiet');
  value = { a: 3 }; // changes without a byte of output
  assert.ok(await waitFor(() => seen.length === 3, 900));
  w.pause();
  const n = reads.length;
  value = { a: 4 };
  w.poke();
  await sleep(200);
  assert.strictEqual(reads.length, n);
  w.resume();
  assert.ok(await waitFor(() => seen[3] === 4, 400));
  w.poke();
  await sleep(200);
  assert.strictEqual(seen.length, 4, 'an unchanged one is not reported');
  w.again();
  assert.ok(await waitFor(() => seen.length === 5, 400), 'unless it is asked for');
  w.stop();
});
