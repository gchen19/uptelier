// `uptel` as a person uses it: the attach client's keys, what it leaves
// behind in their terminal, and what the commands do when nothing runs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const { attach, cliEngine } = require('./cli');
const P = require('./protocol');

const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(30); }
}

// An attached client on a fake terminal.
async function attached(opts = {}) {
  const client = Object.assign(new EventEmitter(), {
    server: { ns: 'x' }, sent: [], attaches: [],
    ls: async () => [0, 1, 2].map((index) => ({ target: `s:${index}`, session: 's', name: `w${index}`, index })),
    attach: async (t, o) => { client.attaches.push([t, o]); return { target: t }; },
    write: (b) => client.sent.push(b.toString('latin1')),
    resize() {},
  });
  const stdin = Object.assign(new EventEmitter(), { resume() {}, pause() {} });
  const stdout = Object.assign(new EventEmitter(), { text: '', isTTY: true, columns: 80, rows: 3, write(d, cb) { this.text += d.toString('latin1'); if (cb) cb(); } });
  let ended = null;
  attach(client, 's:0', { stdin, stdout, ...opts }).then((m) => { ended = m; }, (e) => { ended = e; });
  await sleep(5);
  const type = async (s) => { stdin.emit('data', Buffer.from(s, 'latin1')); await sleep(5); };
  return { client, stdin, stdout, type, ended: () => ended };
}

for (const [name, b, d, n, lit = b] of [
  ['plain', '\x02', 'd', 'n'],
  ['kitty', '\x1b[98;5u', 'd', 'n'],
  ['kitty, all keys, with releases', '\x1b[57442;5u\x1b[98;5u\x1b[98;5:3u\x1b[57442;1:3u', '\x1b[100u', '\x1b[110;1:1u', '\x1b[98;5u'],
  ['kitty, Num Lock, another layout', '\x1b[1080::98;133u', '\x1b[1074::100;129u', '\x1b[1090::110;129u'],
  ['modifyOtherKeys', '\x1b[27;5;98~', 'd', 'n'],
]) {
  test(`attach: Ctrl-B d, n and Ctrl-B (${name})`, async () => {
    const a = await attached();
    await a.type(`ab${b}`);
    await a.type(n);
    assert.deepStrictEqual(a.client.attaches.map((x) => x[0]), ['s:0', 's:1']);
    await a.type(b); await a.type(b);
    assert.ok(a.client.sent[0].startsWith('ab'));
    assert.ok(a.client.sent.includes(lit), JSON.stringify(a.client.sent));
    await a.type(`${b}${d}`);
    assert.strictEqual(a.ended(), '[detached from s:1]');
  });
}

test('attach: other keys pass through untouched', async () => {
  const a = await attached();
  const keys = '\x1b[98;1u\x1b[98;6u\x1b[A\x1b[27;5;99~\x1bb\x1b[200~x\x1b[201~';
  await a.type(keys);
  assert.strictEqual(a.client.sent.join(''), keys);
  a.stdin.emit('end');
  await sleep(5);
  assert.strictEqual(a.ended(), '[detached from s:0]', 'the terminal went away');
});

test('attach: the user\'s scrollback survives, the keyboard and margins are put back', async () => {
  const a = await attached();
  a.client.emit('data', Buffer.from('\x1b[0m\x1b[H\x1b[2J\x1b[3Jhello\x1b[?1007h'));
  assert.ok(!a.stdout.text.includes('\x1b[3J'));
  assert.ok(a.stdout.text.includes('\x1b[H\x1b[2Jhello'));
  assert.ok(a.stdout.text.startsWith('\x1b[999;1H\n\n\n'), 'what was on screen moved up');
  assert.strictEqual(a.client.attaches[0][1].scrollback, 1000);
  a.client.emit('data', Buffer.from('\x1b[H\x1b[2J\x1b[3J')); // the program's own `clear`
  assert.ok(a.stdout.text.includes('\x1b[3J'));
  await a.type('\x02n');
  assert.strictEqual(a.client.attaches[1][1].scrollback, undefined, 'switching does not repeat the history');
  const mark = a.stdout.text.length;
  await a.type('\x02d');
  for (const s of ['\x1b[<99u', '\x1b[=0u', '\x1b[>4;0m', '\x1b[?2026l', '\x1b[0 q', '\x1b[r', '\x1b[?1007l', '\x1b[?1049l']) {
    assert.ok(a.stdout.text.slice(mark).includes(s), JSON.stringify(s));
  }
  assert.strictEqual(process.listenerCount('SIGTERM') + process.listenerCount('SIGHUP'), 0);
});

test('attach: a console\'s request for its own kind of keys goes no further', async () => {
  // The first thing ConPTY prints. Obeyed by the terminal this runs in, Ctrl-B
  // would come as ESC[66;48;2;1;8;1_ and d as ESC[68;32;100;1;0;1_.
  for (const chunks of [['\x1b[?9001h\x1b[?1004hhello'], ['\x1b[?90', '01h\x1b[?1004hhel', 'lo'], ['\x1b', '[?9001h\x1b[?1004hhello']]) {
    const a = await attached();
    for (const c of chunks) a.client.emit('data', Buffer.from(c, 'latin1'));
    assert.ok(a.stdout.text.endsWith('\x1b[?1004hhello'), JSON.stringify(a.stdout.text));
    assert.ok(!a.stdout.text.includes('9001'));
    a.client.emit('data', Buffer.from('\x1b[?90', 'latin1'));
    a.client.emit('data', Buffer.from('7h\xe2\x9d\xaf', 'latin1'));
    assert.ok(a.stdout.text.endsWith('\x1b[?907h\xe2\x9d\xaf'), 'anything else is itself');
    a.stdin.emit('end');
  }
});

test('attach: never to the window it runs in', async () => {
  const saved = { UPTEL_WINDOW: process.env.UPTEL_WINDOW, UPTELD_NS: process.env.UPTELD_NS };
  Object.assign(process.env, { UPTEL_WINDOW: 's:0', UPTELD_NS: 'x' });
  try {
    const a = await attached();
    assert.match(String(a.ended()), /s:0 is the window this runs in/);
    assert.strictEqual(a.client.attaches.length, 0);
    process.env.UPTEL_WINDOW = 's:1';
    const b = await attached();
    await b.type('\x02n');
    assert.deepStrictEqual(b.client.attaches.map((x) => x[0]), ['s:0', 's:2'], 'n skips it');
    b.stdin.emit('end');
    process.env.UPTEL_WINDOW = 's:0';
    process.env.UPTELD_NS = 'other';
    const c = await attached();
    assert.strictEqual(c.client.attaches.length, 1, 'another daemon\'s s:0 is another window');
    c.stdin.emit('end');
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('cliEngine: a daemon in the state folder is noticed', { skip: WIN }, () => {
  const p = P.paths({ ns: 'x', stateDir: '/s' });
  const env = { UPTELIER_ENGINE: '' };
  assert.strictEqual(cliEngine({ ns: 'x', stateDir: '/s' }, env, { platform: 'linux', exists: () => false }), 'tmux');
  for (const f of [p.pipe, p.fallbackPipe, ...p.legacyPipes]) {
    assert.strictEqual(cliEngine({ ns: 'x', stateDir: '/s' }, env, { platform: 'linux', exists: (x) => x === f }), 'native', f);
  }
});

test('with the real daemon: looking starts nothing; killing the attached client restores the terminal', { skip: WIN ? 'signals' : false }, async () => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upteld-cli-')));
  const env = { ...process.env, UPTELD_NS: `cli-${process.pid}`, UPTELD_STATE_DIR: stateDir };
  delete env.UPTELD_NO_AUTOSTART; delete env.UPTEL_WINDOW; delete env.HEARTH_WINDOW;
  const bin = path.join(__dirname, '..', '..', 'bin', 'uptel');
  const uptel = (...a) => spawnSync(process.execPath, [bin, ...a], { env, encoding: 'utf8', timeout: 60000 });
  try {
    for (const a of [['ls'], ['stats'], ['kill', 'x:0'], ['attach']]) {
      const r = uptel(...a);
      assert.strictEqual(r.status, 1, a.join(' '));
      assert.match(r.stderr, new RegExp(`upteld is not running \\(namespace ${env.UPTELD_NS}\\)`));
    }
    assert.strictEqual(uptel('shutdown').status, 0);
    assert.deepStrictEqual(fs.readdirSync(stateDir).filter((f) => f.endsWith('.sock')), []);

    assert.strictEqual(uptel('new', '-s', 'w', '--', process.execPath, '-e', "process.stdout.write('\\x1b[?1000hMOUSE'); setInterval(()=>{},1e6)").status, 0);
    const pty = require('node-pty');
    for (const sig of ['SIGTERM', 'SIGHUP']) {
      const p = pty.spawn(process.execPath, [bin, 'attach', 'w:0'], { cols: 80, rows: 24, env, name: 'xterm-256color' });
      let out = ''; let done = false;
      p.onData((x) => { out += x; });
      p.onExit(() => { done = true; });
      assert.ok(await waitFor(() => /MOUSE/.test(out)));
      process.kill(p.pid, sig);
      assert.ok(await waitFor(() => done), sig);
      assert.ok(out.lastIndexOf('\x1b[?1000l') > out.lastIndexOf('\x1b[?1000h'), sig);
      assert.match(out, /detached from w:0/);
    }
  } finally {
    uptel('shutdown');
    await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('attach: the screen is drawn afresh once the size is this terminal\'s again', async () => {
  const a = await attached();
  let asked = 0;
  a.client.redraw = () => { asked++; };
  const size = (cols, rows, target = 's:0') => a.client.emit('size', { target, cols, rows });
  size(80, 3); await sleep(250);
  assert.strictEqual(asked, 0, 'it was never anyone else\'s');
  size(41, 33); await sleep(250);
  assert.strictEqual(asked, 0, 'a phone has it');
  size(80, 3, 's:1'); await sleep(250);
  assert.strictEqual(asked, 0, 'another window');
  size(80, 3); await sleep(250);
  assert.strictEqual(asked, 1);
  size(41, 33); size(80, 3); size(41, 33); await sleep(250);
  assert.strictEqual(asked, 1, 'gone again before it was drawn');
  a.stdin.emit('data', Buffer.from('\x02d', 'latin1'));
});
