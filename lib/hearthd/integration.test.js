// hearthd + `hearth attach` end-to-end (#133/#135), ported from the
// #132 spike harness. Each attach runs `bin/hearth attach` inside an outer
// ConPTY (the layer Windows Terminal / conhost sit on) whose output feeds a
// headless xterm, so we test exactly what a user's terminal would get.
//
// Suites: keys (33 keys x bundled conpty.dll and inbox ConPTY), resize,
// reattach (screen equality, modes, wide chars), bell, window switching,
// exit, large paste, and an opt-in Claude suite (HEARTHD_TEST_CLAUDE=1 and
// `claude` on PATH; it may answer Claude's folder-trust prompt).
//
// Hygiene (the spike's soak harness leaked ~9 MB per cycle and exhausted host
// memory): a unique namespace and temp state dir, every outer node-pty and
// headless Terminal is disposed, and the daemon is shut down at the end (it
// also exits on its own if this process dies: --parent-pid).
//
//   node --test lib/hearthd/integration.test.js

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const WIN = process.platform === 'win32';
const skip = false; // runs on every platform (Unix: a PTY and a Unix socket)

const REPO = path.resolve(__dirname, '..', '..');
const HEARTH = path.join(REPO, 'bin', 'hearth');
const PROBE = path.join(__dirname, 'fixtures', 'probe-app.js');
const { releasePty } = require('./daemon');
const ns = `itest-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-itest-')));
const env = { ...process.env, HEARTHD_NS: ns, HEARTHD_STATE_DIR: stateDir, HEARTHD_NO_AUTOSTART: '1' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

let pty, Terminal, client, daemonProc;
const outers = new Set();

test.before(async () => {
  if (skip) return;
  pty = require('node-pty');
  ({ Terminal } = require('@xterm/headless'));
  daemonProc = spawn(process.execPath, [path.join(__dirname, 'hearthd.js'), `--ns=${ns}`, `--state-dir=${stateDir}`,
    `--parent-pid=${process.pid}`], { stdio: 'ignore', windowsHide: true });
  const { connect } = require('./client');
  client = await waitFor(() => connect({ ns, stateDir, autostart: false }).catch(() => null), 10000, 100);
  assert.ok(client, 'daemon came up');
});

test.after(async () => {
  if (skip) return;
  for (const o of outers) await o.close();
  if (client && !client.closed) {
    const exited = new Promise((r) => daemonProc.once('exit', r));
    await client.shutdown().catch(() => {});
    client.close();
    await Promise.race([exited, sleep(5000)]);
  }
  if (daemonProc && daemonProc.exitCode === null) daemonProc.kill();
  await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// Outer terminal running `hearth attach <target>`.
function attachOuter(target, { cols = 120, rows = 30, dll = true } = {}) {
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  const p = pty.spawn(process.execPath, [HEARTH, 'attach', target], {
    name: 'xterm-256color', cols, rows, cwd: REPO, env, useConptyDll: dll,
  });
  const o = { p, term, raw: '', exited: false, disposables: [] };
  const exited = new Promise((r) => o.disposables.push(p.onExit(() => { o.exited = true; r(); })));
  o.disposables.push(p.onData((d) => { o.raw += d; term.write(d); }));
  // Answer DA1/DSR like a real terminal would.
  o.disposables.push(term.onData((r) => { if (!o.exited) { try { p.write(r); } catch (_) { /* gone */ } } }));
  o.screenText = () => new Promise((res) => term.write('', () => {
    const b = term.buffer.active;
    const out = [];
    for (let i = b.baseY; i < b.baseY + term.rows; i++) out.push(b.getLine(i).translateToString(true));
    res(out);
  }));
  o.resize = (c, r) => { p.resize(c, r); term.resize(c, r); };
  o.detach = async () => {
    if (!o.exited) { p.write('\x02d'); await Promise.race([exited, sleep(3000)]); }
    return o.exited;
  };
  // Leave via the client's own detach so the outer ConPTY exits by itself (an
  // inbox-ConPTY kill() trips the #106 helper and its 5 s fallback).
  o.close = async () => {
    if (!outers.has(o)) return;
    outers.delete(o);
    if (!(await o.detach())) { try { p.kill(); } catch (_) { /* gone */ } await Promise.race([exited, sleep(6000)]); }
    for (const d of o.disposables) d.dispose();
    releasePty(p);
    term.dispose();
  };
  outers.add(o);
  return o;
}

const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch (_) { return []; } };
const lastLines = (f, n) => lines(f).slice(-n);
let probeSeq = 0;
async function newProbe(session = `p${++probeSeq}`) {
  const logf = path.join(stateDir, `probe-${session}-${probeSeq}.log`);
  const r = await client.newWindow({ session, name: 'probe', cmd: process.execPath, args: [PROBE, logf], cwd: REPO });
  await waitFor(() => lines(logf).length > 0, 8000);
  return { target: r.target, logf };
}
const ready = (o) => waitFor(() => o.raw.includes('PROBE-READY'), 30000);
const win = async (t) => (await client.ls()).find((w) => w.target === t);

async function compareScreens(o, target) {
  // Let both sides settle, then compare the client's screen with hearthd's.
  await sleep(600);
  const mine = (await o.screenText()).map((l) => l.replace(/\s+$/, ''));
  const theirs = (await client.screen(target)).lines.map((l) => l.replace(/\s+$/, ''));
  const diff = mine.map((l, i) => (l === theirs[i] ? null : i)).filter((x) => x !== null);
  assert.deepStrictEqual(diff, [], diff.length ? `row ${diff[0]}: client=${JSON.stringify(mine[diff[0]])} hearthd=${JSON.stringify(theirs[diff[0]])}` : '');
  assert.ok(mine.some((l) => l.trim()), 'screen not blank');
  return mine;
}

const KEYS = [
  ['up', '\x1b[A'], ['down', '\x1b[B'], ['right', '\x1b[C'], ['left', '\x1b[D'],
  ['home', '\x1b[H'], ['end', '\x1b[F'], ['ctrl-left', '\x1b[1;5D'], ['ctrl-right', '\x1b[1;5C'],
  ['shift-up', '\x1b[1;2A'], ['alt-x', '\x1bx'], ['alt-enter', '\x1b\r'], ['esc', '\x1b'],
  ['shift-tab', '\x1b[Z'], ['tab', '\t'], ['enter', '\r'], ['backspace', '\x7f'], ['ctrl-backspace', '\x08'],
  ['ctrl-c', '\x03'], ['ctrl-z', '\x1a'], ['ctrl-a', '\x01'], ['ctrl-o', '\x0f'], ['ctrl-r', '\x12'],
  ['delete', '\x1b[3~'], ['pgup', '\x1b[5~'], ['f1', '\x1bOP'], ['f5', '\x1b[15~'], ['f12', '\x1b[24~'],
  ['utf8', 'é'], ['emoji', '😀'], ['cjk', '漢字'], ['combining', 'é'], ['shift-enter(csi-u)', '\x1b[13;2u'],
  ['paste', '\x1b[200~hello\rworld\x1b[201~'], ['prefix-literal', '\x02\x02'],
];

// What the probe received since `from` (its log line count), as one hex string.
const inputSince = (logf, from) => lines(logf).slice(from).filter((l) => l.startsWith('in ')).map((l) => l.slice(3)).join('');

for (const dll of [true, false]) {
  const host = dll ? 'bundled conpty.dll (~Windows Terminal)' : 'inbox ConPTY (~conhost)';
  test(`keys arrive byte-exact through hearth attach: ${host}`, { skip }, async (t) => {
    const { target, logf } = await newProbe();
    const o = attachOuter(target, { dll });
    assert.ok(await ready(o), 'probe drew through the attach');
    await sleep(300);
    const bad = [];
    for (const [name, seq] of KEYS) {
      const want = Buffer.from(name === 'prefix-literal' ? '\x02' : seq).toString('hex');
      const from = lines(logf).length;
      o.p.write(seq);
      await waitFor(() => inputSince(logf, from).length >= want.length, 2000, 25);
      await sleep(60); // anything extra would show up here
      const got = inputSince(logf, from);
      if (got !== want) bad.push(`${name}: want ${want} got ${got || '(nothing)'}`);
    }
    await o.close();
    await client.kill(target);
    t.diagnostic(`${KEYS.length - bad.length}/${KEYS.length} keys exact`);
    assert.deepStrictEqual(bad, []);
  });
}

test('resize: latest active client sets the size, detach falls back', { skip }, async () => {
  const { target, logf } = await newProbe();
  const hasResize = (s) => waitFor(() => lastLines(logf, 3).includes(`resize ${s}`), 5000);
  const a = attachOuter(target, { cols: 120, rows: 30 });
  assert.ok(await ready(a));
  await sleep(300);
  a.resize(100, 40);
  assert.ok(await hasResize('100x40'), 'single client resize reaches the app');
  const b = attachOuter(target, { cols: 90, rows: 25 });
  assert.ok(await ready(b));
  assert.ok(await hasResize('90x25'), 'newly attached client takes the size');
  a.p.write('x');
  assert.ok(await hasResize('100x40'), 'typing in the other client takes the size back');
  b.p.write('y');
  assert.ok(await hasResize('90x25'));
  assert.ok(await b.detach(), 'Ctrl-B d exits the client');
  assert.ok(b.raw.includes('[detached from'), 'client says it detached');
  assert.ok(await hasResize('100x40'), 'detaching the active client falls back to the remaining one');
  await b.close();
  await a.close();
  await client.kill(target);
});

test('reattach: screen, modes and wide characters survive', { skip }, async () => {
  const { target } = await newProbe();
  const a = attachOuter(target);
  assert.ok(await ready(a));
  a.p.write('#');
  await sleep(200);
  a.p.write('%');
  await compareScreens(a, target);
  await a.close();
  const b = attachOuter(target, { cols: 100, rows: 28 });
  const mine = await compareScreens(b, target);
  assert.ok(mine.some((l) => l.includes('漢字かな') && l.includes('|end')), 'wide chars on the reattached screen');
  assert.notStrictEqual(b.term.modes.mouseTrackingMode, 'none', 'mouse tracking restored');
  assert.ok(b.term.modes.bracketedPasteMode, 'bracketed paste restored');
  assert.strictEqual(b.term.buffer.active.type, 'alternate', 'client on the alt screen');
  assert.ok(b.raw.includes('\x1b[?1006h'), 'SGR mouse encoding (1006) replayed');
  await b.close();
  await client.kill(target);
});

test('bell: passes through when attached, latches when not, attach clears it', { skip }, async () => {
  const { target } = await newProbe();
  const a = attachOuter(target);
  assert.ok(await ready(a));
  await sleep(200);
  a.p.write('@'); // OSC title: not a bell
  await sleep(300);
  const before = a.raw.length;
  a.p.write('!');
  assert.ok(await waitFor(() => a.raw.slice(before).includes('\x07'), 3000), 'BEL reaches the attached terminal');
  let w = await win(target);
  assert.strictEqual(w.bells, 1, 'OSC-terminating BEL is not counted');
  assert.strictEqual(w.bell, false, 'attached window does not latch');
  await a.close();

  const r = await client.newWindow({ session: 'ring', name: 'ringer', cmd: process.execPath, cwd: REPO,
    args: ['-e', "setTimeout(() => process.stdout.write('\\x07'), 500); setInterval(() => {}, 1e9)"] });
  assert.ok(await waitFor(async () => (await win(r.target)).bell, 6000), 'unattached window latches the bell');
  const lsText = execFileSync(process.execPath, [HEARTH, 'ls'], { env, encoding: 'utf8' });
  assert.ok(lsText.split('\n').some((l) => l.startsWith(r.target) && l.includes('BELL')), 'shown by `hearth ls`');
  const b = attachOuter(r.target);
  assert.ok(await waitFor(async () => !(await win(r.target)).bell, 4000), 'attach clears the flag');
  await b.close();
  w = await win(r.target);
  assert.strictEqual(w.bell, false);
  await client.kill(r.target);
  await client.kill(target);
});

test('Ctrl-B n / p switch between windows of the session', { skip }, async () => {
  const p0 = await newProbe('sw');
  const p1 = await newProbe('sw');
  const o = attachOuter(p0.target);
  assert.ok(await ready(o));
  const attachedTo = async () => (await client.ls()).filter((w) => w.session === 'sw' && w.clients).map((w) => w.target);
  assert.deepStrictEqual(await attachedTo(), [p0.target]);
  o.p.write('\x02n');
  assert.ok(await waitFor(async () => (await attachedTo()).join() === p1.target), 'n moves to the next window');
  o.p.write('z');
  assert.ok(await waitFor(() => lines(p1.logf).includes('in 7a')), 'input goes to the new window');
  o.p.write('\x02p');
  assert.ok(await waitFor(async () => (await attachedTo()).join() === p0.target), 'p moves back');
  await o.close();
  await client.kill(p0.target);
  await client.kill(p1.target);
});

test('the client exits when its window exits', { skip }, async () => {
  const { target } = await newProbe();
  const o = attachOuter(target);
  assert.ok(await ready(o));
  o.p.write('Q');
  assert.ok(await waitFor(() => o.exited, 5000), 'hearth attach exited');
  assert.ok(o.raw.includes(`[exited ${target}`));
  await o.close();
  assert.strictEqual(await win(target), undefined, 'window is gone from ls');
});

test('closed windows release their node-pty handles in the daemon', { skip }, async () => {
  const base = (await client.stats()).handles;
  for (let i = 0; i < 8; i++) {
    const r = await client.newWindow({ session: 'churn', cmd: process.execPath, args: ['-e', 'console.log(1)'], cwd: REPO });
    await waitFor(async () => !(await win(r.target)), 5000);
  }
  for (let i = 0; i < 4; i++) {
    const r = await client.newWindow({ session: 'churn', cmd: process.execPath, args: ['-e', 'setInterval(() => {}, 1e9)'], cwd: REPO });
    await client.kill(r.target);
  }
  // Allow the per-window cleanup a moment; a leak would be ~2 handles per window.
  const settled = await waitFor(async () => (await client.stats()).handles <= base + 2, 3000, 200);
  assert.ok(settled, `handles ${base} -> ${(await client.stats()).handles}`);
});

// Input fell short: lost in the middle or held back at the end, and on which
// side of the daemon? A key typed past the outer terminal, then one through it.
async function stuckAt(target, logf, from, o, got, want) {
  const size = () => inputSince(logf, from).length / 2;
  const sizes = lines(logf).slice(from).map((l) => (l.length - 3) / 2);
  let same = 0;
  while (same < got.length && got[same] === want[same]) same++;
  const out = [`the first ${Math.floor(same / 2)} are as sent`, `last chunks ${sizes.slice(-4).join(',')}`,
    `outer ${o.exited ? 'gone' : 'there'}`, `program ${(await win(target).catch(() => null)) ? 'there' : 'gone'}`];
  for (const [name, type] of [['past the outer terminal', () => client.input(target, 'x')], ['through it', () => o.p.write('y')]]) {
    const n = size();
    try { await type(); } catch (e) { out.push(`a key ${name}: ${e.message}`); continue; }
    await waitFor(() => size() > n, 2000);
    out.push(`a key ${name} brought ${size() - n}`);
  }
  return out.join('; ');
}

// Windows hands a paste over key by key: some 100,000 exchanges between four
// processes for 28 KB. On a computer with no processor to spare each one waits
// for its turn, and the paste takes minutes instead of a second, with pauses of
// over a minute (#200, measured with scripts/probe-paste.js). This test is about
// the bytes, not about that wait: its processes go first.
async function goFirst(target, o) {
  if (!WIN) return;
  let consoles = [];
  try {
    consoles = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${daemonProc.pid} OR ParentProcessId=${process.pid}" | Where-Object { $_.Name -match '^(conhost|OpenConsole)' } | ForEach-Object { $_.ProcessId }`],
    { windowsHide: true, timeout: 60000, encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean).map(Number);
  } catch (_) { /* then as it is */ }
  for (const pid of [daemonProc.pid, o.p.pid, (await win(target)).pid, ...consoles]) {
    try { os.setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL); } catch (_) { /* gone */ }
  }
}

test('large bracketed paste arrives intact', { skip }, async () => {
  const { target, logf } = await newProbe();
  const o = attachOuter(target);
  assert.ok(await ready(o));
  await sleep(300);
  const body = Array.from({ length: 400 }, (_, i) => `line ${String(i).padStart(4, '0')} ${'abcdefghij'.repeat(6)}`).join('\r');
  const want = Buffer.from(`\x1b[200~${body}\x1b[201~`).toString('hex');
  await goFirst(target, o);
  const from = lines(logf).length;
  o.p.write(`\x1b[200~${body}\x1b[201~`);
  // As long as something keeps coming it is slow, not lost.
  let ok = false;
  for (let had = -1, now = 0; !ok && now > had;) {
    had = now;
    ok = await waitFor(() => inputSince(logf, from).length >= want.length, 30000, 100);
    now = inputSince(logf, from).length;
  }
  const got = inputSince(logf, from);
  const where = ok ? '' : await stuckAt(target, logf, from, o, got, want);
  await o.close();
  await client.kill(target).catch(() => {}); // (gone already: `where` says so)
  assert.ok(ok, `received ${got.length / 2} of ${want.length / 2} bytes; ${where}`);
  assert.strictEqual(got, want);
});

const hasClaude = (() => {
  if (!WIN || process.env.HEARTHD_TEST_CLAUDE !== '1') return false;
  try { execFileSync('where.exe', ['claude'], { stdio: 'ignore' }); return true; } catch (_) { return false; }
})();

test('claude: screen equality across reattach + resize, typing reaches the TUI', {
  skip: hasClaude ? false : 'set HEARTHD_TEST_CLAUDE=1 with claude on PATH',
}, async () => {
  const r = await client.newWindow({ session: 'cl', name: 'claude', cmd: 'claude', cwd: REPO });
  const target = r.target;
  const text = async () => (await client.screen(target)).lines.join('\n');
  await waitFor(async () => /trust this folder|>|❯/.test(await text()), 30000, 500);
  await sleep(2000);
  if (/trust this folder/i.test(await text())) {
    const t0 = attachOuter(target);
    await sleep(1500);
    t0.p.write('\r'); // default option: trust
    await waitFor(async () => !/trust this folder/i.test(await text()), 15000, 500);
    await t0.close();
  }
  await sleep(3000);
  const a = attachOuter(target);
  await compareScreens(a, target);
  await a.close();
  const b = attachOuter(target, { cols: 100, rows: 34 });
  await sleep(2500);
  await compareScreens(b, target);
  b.p.write('hello from hearth');
  assert.ok(await waitFor(async () => (await text()).includes('hello from hearth'), 5000), 'typed text reaches the TUI');
  await b.close();
  await client.kill(target);
});
