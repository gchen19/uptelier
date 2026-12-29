// Unit tests for HearthdBackend (#134) against a fake hearthd client. The
// real-daemon path is covered by lib/hearthd-backend.integration.test.js.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

const { HearthdBackend, keyBytes, shellSpec, findWindow } = require('./hearthd-backend');
const { RUNNING_THRESHOLD_MS } = require('./terminal-backend');

const tick = () => new Promise((r) => setImmediate(r));

function win(over) {
  return {
    target: `${over.session}:${over.index}`, name: 'w', title: '', pid: 100 + over.index, cwd: 'C:\\work',
    bell: false, bells: 0, clients: 0, cols: 120, rows: 30, created: 0, lastOutput: 0,
    idleMs: 60000, altScreen: false, mouse: 'none', bracketedPaste: false, ...over,
  };
}

// A stand-in for lib/hearthd/client.js's HearthdClient.
class FakeClient extends EventEmitter {
  constructor(daemon) {
    super();
    this.d = daemon;
    this.closed = false;
    this.writes = [];
    this.resizes = [];
    this.attached = null;
  }

  _err(msg, code) { const e = new Error(msg); e.code = code; return e; }
  _check() { if (this.closed) throw this._err('hearthd connection closed', 'ECLOSED'); }
  _get(t) {
    const w = findWindow(this.d.windows, t);
    if (!w) throw this._err(`no such window: ${t}`, 'ENOWIN');
    return w;
  }

  async ls() { this._check(); this.d.calls.push(['ls']); return this.d.windows.map((w) => ({ ...w })); }
  async newWindow(o) {
    this._check();
    this.d.calls.push(['new', o]);
    const index = this.d.windows.filter((w) => w.session === o.session).length;
    const w = win({ session: o.session, index, name: o.name, cwd: o.cwd, idleMs: 0 });
    this.d.windows.push(w);
    return { target: w.target, window: { ...w } };
  }
  async kill(t) { this._check(); const w = this._get(t); this.d.windows.splice(this.d.windows.indexOf(w), 1); this.d.calls.push(['kill', w.target]); return { target: w.target, exited: true }; }
  async input(t, data) { this._check(); const w = this._get(t); this.d.calls.push(['input', w.target, data]); return { target: w.target }; }
  async screen(t) { this._check(); const w = this._get(t); return { target: w.target, lines: this.d.screens[w.target] || [], rows: w.rows, cols: w.cols }; }
  async log(t) { this._check(); const w = this._get(t); return { target: w.target, lines: this.d.logs[w.target] || [] }; }
  async attach(t, o) {
    this._check();
    this.d.calls.push(['attach', t, o]);
    if (this.d.attachError) throw this._err(this.d.attachError, 'ENOWIN');
    const w = this._get(t);
    this.attached = w.target;
    return { target: w.target, name: w.name, cols: o.cols, rows: o.rows };
  }
  write(d) { this.writes.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))); return true; }
  resize(c, r) { this.resizes.push([c, r]); return true; }
  close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}

function fakeDaemon({ running = true } = {}) {
  const d = { windows: [], screens: {}, logs: {}, calls: [], clients: [], connects: [], running, attachError: null };
  d.connect = async (opts) => {
    d.connects.push(opts);
    if (!d.running) {
      if (!opts.autostart) { const e = new Error('hearthd is not running'); e.code = 'ENOTRUNNING'; throw e; }
      d.running = true;
    }
    const c = new FakeClient(d);
    d.clients.push(c);
    return c;
  };
  return d;
}

function backend(d, extra = {}) {
  return new HearthdBackend({ connect: d.connect, ns: 'unit', autostart: true, shell: { cmd: 'powershell.exe', args: ['-NoLogo'] }, ...extra });
}

test('keyBytes: named keys, chords and literal text', () => {
  assert.strictEqual(keyBytes('Enter'), '\r');
  assert.strictEqual(keyBytes('Escape'), '\x1b');
  assert.strictEqual(keyBytes('BTab'), '\x1b[Z');
  assert.strictEqual(keyBytes('S-Tab'), '\x1b[Z');
  assert.strictEqual(keyBytes('C-c'), '\x03');
  assert.strictEqual(keyBytes('C-r'), '\x12');
  assert.strictEqual(keyBytes('C-W'), '\x17');
  assert.strictEqual(keyBytes('M-x'), '\x1bx');
  assert.strictEqual(keyBytes('M-Enter'), '\x1b\r');
  assert.strictEqual(keyBytes('C-Left'), '\x1b[1;5D');
  assert.strictEqual(keyBytes('S-Up'), '\x1b[1;2A');
  assert.strictEqual(keyBytes('DC'), '\x1b[3~');
  assert.strictEqual(keyBytes('C-DC'), '\x1b[3;5~');
  assert.strictEqual(keyBytes('BSpace'), '\x7f');
  assert.strictEqual(keyBytes('PageUp'), '\x1b[5~');
  assert.strictEqual(keyBytes('F1'), '\x1bOP');
  assert.strictEqual(keyBytes('F5'), '\x1b[15~');
  assert.strictEqual(keyBytes('S-F5'), '\x1b[15;2~');
  // Not keys: tmux types them literally (the launch command, single chars).
  assert.strictEqual(keyBytes('claude --resume'), 'claude --resume');
  assert.strictEqual(keyBytes('y'), 'y');
  assert.strictEqual(keyBytes('C-'), 'C-');
  assert.strictEqual(keyBytes('C-foo'), 'C-foo');
});

test('shellSpec: PowerShell by default on Windows, honours the legacy HEARTHBAY_ZELLIJ_SHELL, overridable', () => {
  assert.deepStrictEqual(shellSpec({}, 'win32'), { cmd: 'powershell.exe', args: ['-NoLogo'] });
  assert.deepStrictEqual(shellSpec({}, 'linux'), { cmd: undefined, args: [] });
  assert.deepStrictEqual(shellSpec({ HEARTHBAY_ZELLIJ_SHELL: 'powershell' }, 'win32'), { cmd: 'powershell', args: ['-NoLogo'] });
  assert.deepStrictEqual(shellSpec({ HEARTHBAY_ZELLIJ_SHELL: 'powershell', HEARTHBAY_HEARTHD_SHELL: 'cmd.exe' }, 'win32'), { cmd: 'cmd.exe', args: [] });
  assert.deepStrictEqual(shellSpec({ HEARTHBAY_HEARTHD_SHELL: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe"' }, 'win32'),
    { cmd: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'] });
});

test('listWindows maps hearthd ls onto the Window contract and filters sessions', async () => {
  const d = fakeDaemon();
  d.windows.push(
    win({ session: 'hub', index: 0, name: 'busy', idleMs: 100, bell: false, cwd: 'C:\\a', title: '✳ a topic' }),
    win({ session: 'hub', index: 2, name: 'ring', idleMs: RUNNING_THRESHOLD_MS + 1, bell: true }),
    win({ session: 'other', index: 0 }),
  );
  const be = backend(d);
  const ws = await be.listWindows(['hub']);
  assert.strictEqual(ws.length, 2);
  assert.deepStrictEqual(ws.map((w) => [w.session, w.index, w.name, w.hasBell, w.isRunning, w.path]), [
    ['hub', 0, 'busy', false, true, 'C:\\a'],
    ['hub', 2, 'ring', true, false, 'C:\\work'],
  ]);
  assert.deepStrictEqual(ws.map((w) => w.termTitle), ['✳ a topic', '']);
  assert.ok(Math.abs(ws[0].lastActivity - Math.floor(Date.now() / 1000)) <= 1);
  assert.strictEqual(await be.hasSession('hub'), true);
  assert.strictEqual(await be.hasSession('nope'), false);
  // One shared control connection for all of it.
  assert.strictEqual(d.connects.length, 1);
});

test('reads never autostart the daemon; creating a window does', async () => {
  const d = fakeDaemon({ running: false });
  const be = backend(d);
  assert.deepStrictEqual(await be.listWindows(['hub']), []);
  assert.strictEqual(await be.hasSession('hub'), false);
  assert.ok(d.connects.every((o) => o.autostart === false));
  assert.strictEqual(d.running, false);
  await be.newSession('hub', { name: 'first', cwd: 'C:\\w' });
  assert.strictEqual(d.running, true);
  assert.strictEqual(d.connects[d.connects.length - 1].autostart, true);
  assert.strictEqual(d.connects[d.connects.length - 1].ns, 'unit');
  const [, opts] = d.calls.find((c) => c[0] === 'new');
  assert.deepStrictEqual(opts, { session: 'hub', name: 'first', cwd: 'C:\\w', args: ['-NoLogo'], cmd: 'powershell.exe' });
});

test('the launch command lands in the window just created, even when its name repeats', async () => {
  const d = fakeDaemon();
  const be = backend(d);
  await be.newSession('hub', { name: 'new' });
  await be.newWindow('hub', { name: 'new' });
  be.sendKeys('hub:new', 'claude', 'Enter');
  be.sendKeys('hub', 'x');
  await tick(); await tick();
  const inputs = d.calls.filter((c) => c[0] === 'input');
  assert.deepStrictEqual(inputs, [['input', 'hub:1', 'claude\r'], ['input', 'hub:1', 'x']]);
});

test('sendLiteral, sendChord and the copy-mode guard', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  await new Promise((r) => be.sendLiteral('hub:0', '-rf C-c', r));
  be.sendChord('hub:0', ['C-r', 'Escape', 'S-Tab']);
  // copy-mode calls send nothing, and swallow the old client's paging keys and
  // its "leave copy mode" Escape until cancel.
  be.enterCopyMode('hub:0');
  be.sendCopyCommand('hub:0', '-N', '3', 'scroll-up');
  be.sendKeys('hub:0', 'PageUp');
  be.sendKeys('hub:0', 'Escape');
  be.sendCopyCommand('hub:0', 'cancel');
  be.sendKeys('hub:0', 'Escape');
  await tick(); await tick();
  const inputs = d.calls.filter((c) => c[0] === 'input').map((c) => c[2]);
  assert.deepStrictEqual(inputs, ['-rf C-c', '\x12\x1b\x1b[Z', '\x1b']);
});

test('capturePane: viewport, all history, and N lines above the viewport', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0, rows: 2 }));
  d.screens['hub:0'] = ['v1', 'v2'];
  d.logs['hub:0'] = ['h1', 'h2', 'h3', 'v1', 'v2'];
  const be = backend(d);
  assert.strictEqual(await be.capturePane('hub', 0), 'v1\nv2\n');
  assert.strictEqual(await be.capturePane('hub', 0, { scrollback: 'all' }), 'h1\nh2\nh3\nv1\nv2\n');
  assert.strictEqual(await be.capturePane('hub', 0, { scrollback: 1 }), 'h3\nv1\nv2\n');
  await assert.rejects(be.capturePane('hub', 9), (e) => e.code === 'ENOWIN');
});

test('paste: CR line endings, bracketed only when the app asked, submit after a pause', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0, bracketedPaste: false }), win({ session: 'hub', index: 1, bracketedPaste: true }));
  const be = backend(d);
  await be.paste('hub:0', 'a\nb');
  await be.paste('hub:1', 'a\r\nb', { submit: true });
  const inputs = d.calls.filter((c) => c[0] === 'input').map((c) => [c[1], c[2]]);
  assert.deepStrictEqual(inputs, [['hub:0', 'a\rb'], ['hub:1', '\x1b[200~a\rb\x1b[201~'], ['hub:1', '\r']]);
  await assert.rejects(be.paste('hub:7', 'x'));
});

test('paste: Enter waits until a long text is read, the next paste waits for the Enter, keys do not', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0, bracketedPaste: true }), win({ session: 'hub', index: 1, bracketedPaste: true }));
  const be = backend(d, { readMsPerChar: 0.05 });
  const at = {};
  const took = async (name, p) => { const t0 = Date.now(); await p; at[name] = Date.now() - t0; };
  const long = 'x'.repeat(10000);
  const all = [took('long', be.paste('hub:0', long, { submit: true })), took('next', be.paste('hub:0', 'two', { submit: true })), took('other', be.paste('hub:1', 'three', { submit: true }))];
  await new Promise((r) => setTimeout(r, 100));
  await be.sendKeys('hub:0', 'Escape');
  await Promise.all(all);
  const sent = (t) => d.calls.filter((c) => c[0] === 'input' && c[1] === t).map((c) => c[2]);
  assert.deepStrictEqual(sent('hub:0'), [`\x1b[200~${long}\x1b[201~`, '\x1b', '\r', '\x1b[200~two\x1b[201~', '\r']);
  assert.ok(at.long >= 740, `250 ms and 500 for the length, not ${at.long}`);
  assert.ok(at.next >= at.long + 240, `after the first: ${at.next}`);
  assert.ok(at.other < 700, `another window is not held up: ${at.other}`);
  // One that fails doesn't stop the next.
  const bad = be.paste('hub:7', 'x');
  const good = be.paste('hub:7', 'y').catch((e) => e.message);
  await assert.rejects(bad);
  assert.match(await good, /no such window/);
  await tick();
  assert.strictEqual(be.pastes.size, 0);
});

test('killWindow, paneCwd, listPanes and windowStartDir', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0, cwd: 'C:\\a' }), win({ session: 'hub', index: 1, cwd: 'C:\\b' }), win({ session: 'x', index: 0 }));
  const be = backend(d);
  await be.listWindows(['hub']);
  assert.strictEqual(await be.paneCwd('hub', 1), 'C:\\b');
  await assert.rejects(be.paneCwd('hub', 5), /No working directory/);
  assert.deepStrictEqual(be.listPanes().map((p) => [p.paneId, p.index, p.pid, p.cwd]), [['hub:0', 0, 100, 'C:\\a'], ['hub:1', 1, 101, 'C:\\b']]);
  assert.strictEqual(be.windowStartDir('hub', 0), 'C:\\a');
  await be.killWindow('hub', 0);
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'kill'), [['kill', 'hub:0']]);
  assert.deepStrictEqual(be.listPanes().map((p) => p.paneId), ['hub:1']);
  await assert.rejects(be.killWindow('hub', 0), (e) => e.code === 'ENOWIN');
});

test('bellSource is an adapter over the ls snapshot', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 3, bell: true }));
  const be = backend(d);
  const bs = be.bellSource(['hub']);
  assert.strictEqual(be.bellSource(['hub']), bs);
  assert.strictEqual(bs.hasBell('hub', 3), false); // nothing listed yet
  bs.start();
  await tick(); await tick();
  assert.strictEqual(bs.hasBell('hub', 3), true);
  assert.strictEqual(bs.hasBell('hub', '3'), true);
  assert.strictEqual(bs.hasBell('hub', 0), false);
  bs.stop();
});

test('the control connection reconnects after it drops', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  await be.listWindows(['hub']);
  d.clients[0].close();
  await be.listWindows(['hub']);
  assert.strictEqual(d.connects.length, 2);
  // A request that races the drop is retried once on a fresh connection.
  const c = d.clients[1];
  const orig = c.input.bind(c);
  c.input = async (...a) => { c.close(); return orig(...a); };
  await new Promise((r) => be.sendLiteral('hub:0', 'hi', r));
  assert.strictEqual(d.connects.length, 3);
  assert.deepStrictEqual(d.calls.filter((x) => x[0] === 'input'), [['input', 'hub:0', 'hi']]);
});

test('spawnAttach: pty-shaped, own connection, queued input, string data', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d, { attachScrollback: 500 });
  await be.listWindows(['hub']); // control connection = clients[0]
  const t = be.spawnAttach('hub', 0, { cols: 90, rows: 25 });
  const got = [];
  let exit = null;
  t.onData((s) => got.push(s));
  t.onExit((e) => { exit = e; });
  t.write('early');
  await tick(); await tick();
  const c = d.clients[1];
  assert.ok(c, 'attach opened its own connection');
  assert.strictEqual(d.connects[1].autostart, false);
  assert.deepStrictEqual(d.calls.find((x) => x[0] === 'attach'), ['attach', 'hub:0', { cols: 90, rows: 25, scrollback: 500 }]);
  assert.deepStrictEqual(c.writes.map(String), ['early']);
  // A UTF-8 character split across frames is decoded whole.
  const euro = Buffer.from('\u20ac');
  c.emit('data', Buffer.concat([Buffer.from('a'), euro.subarray(0, 1)]));
  c.emit('data', euro.subarray(1));
  assert.deepStrictEqual(got, ['a', '\u20ac']);
  // resize reports the size and claims size ownership with an empty frame.
  t.resize(40, 20);
  assert.deepStrictEqual(c.resizes, [[40, 20]]);
  assert.strictEqual(c.writes[c.writes.length - 1].length, 0);
  t.write('x');
  assert.strictEqual(String(c.writes[c.writes.length - 1]), 'x');
  // The window exiting ends the pty.
  c.emit('exit', { ev: 'exit', target: 'hub:0', exitCode: 3 });
  assert.deepStrictEqual(exit, { exitCode: 3, signal: undefined });
});

test('spawnAttach: a failed attach reports why and exits; kill closes the connection', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  d.attachError = 'no such window: hub:9';
  const bad = be.spawnAttach('hub', 9, { cols: 80, rows: 24 });
  const got = [];
  const exited = new Promise((r) => bad.onExit(r));
  bad.onData((s) => got.push(s));
  assert.strictEqual((await exited).exitCode, 1);
  assert.match(got.join(''), /no such window: hub:9/);
  assert.ok(d.clients[0].closed);

  d.attachError = null;
  const t = be.spawnAttach('hub', 0, { cols: 80, rows: 24 });
  await tick(); await tick();
  const ex = new Promise((r) => t.onExit(r));
  t.kill();
  assert.strictEqual((await ex).exitCode, 0);
  assert.ok(d.clients[1].closed);
  t.write('ignored');
  t.resize(10, 10);
  assert.deepStrictEqual(d.clients[1].resizes, []);
});

test('spawnAttach: a resize before the attach lands is used for the attach', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  const t = be.spawnAttach('hub', 0, { cols: 80, rows: 24 });
  t.resize(100, 40);
  await tick(); await tick();
  assert.deepStrictEqual(d.calls.find((x) => x[0] === 'attach')[2], { cols: 100, rows: 40, scrollback: 1000 });
  t.kill();
});

test('getBackend selects hearthd for HEARTHBAY_ENGINE=native', () => {
  const key = require.resolve('./terminal-backend');
  const saved = require.cache[key];
  const prev = process.env.HEARTHBAY_ENGINE, admin = process.env.HEARTHBAY_ADMIN;
  try {
    process.env.HEARTHBAY_ADMIN = '0'; // they may be installed on this machine
    for (const engine of ['native', 'hearthd', ' Native ']) {
      delete require.cache[key];
      process.env.HEARTHBAY_ENGINE = engine;
      const be = require('./terminal-backend').getBackend();
      assert.strictEqual(be.constructor.name, 'HearthdBackend');
      assert.strictEqual(be.localScrollback, true);
    }
    delete require.cache[key];
    process.env.HEARTHBAY_ENGINE = 'tmux';
    assert.strictEqual(require('./terminal-backend').getBackend().localScrollback, false);
  } finally {
    if (prev === undefined) delete process.env.HEARTHBAY_ENGINE; else process.env.HEARTHBAY_ENGINE = prev;
    if (admin === undefined) delete process.env.HEARTHBAY_ADMIN; else process.env.HEARTHBAY_ADMIN = admin;
    require.cache[key] = saved;
  }
});

test('a window named with a number does not take the input meant for that index', async () => {
  const d = fakeDaemon();
  const be = backend(d);
  await be.newSession('hub', { name: 'a' });
  await be.newWindow('hub', { name: '0' }); // hub:1, called "0"
  be.sendKeys('hub:0', 'x');
  await tick(); await tick();
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'input'), [['input', 'hub:0', 'x']]);
  assert.strictEqual(findWindow([win({ session: 'hub', index: 3, name: '1' })], 'hub:1'), null, 'nor when that index is gone');
});

test('arrows, Home and End carry their application-mode form for the daemon to choose', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  await be.listWindows(['hub']);
  const got = [];
  d.clients[0].input = async (t, data, o) => { got.push([data, o && o.appCursor]); return {}; };
  be.sendKeys('hub:0', 'Up');
  be.sendChord('hub:0', ['Home', 'C-Left', 'x']);
  be.sendKeys('hub:0', 'Enter');
  await tick(); await tick();
  assert.deepStrictEqual(got, [['\x1b[A', '\x1bOA'], ['\x1b[H\x1b[1;5Dx', '\x1bOH\x1b[1;5Dx'], ['\r', undefined]]);
});

test('killWindow: a window that did not exit is a failure, and stays listed', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  await be.listWindows(['hub']);
  d.clients[0].kill = async (t) => ({ target: t, exited: false });
  await assert.rejects(be.killWindow('hub', 0), /did not exit/);
  assert.strictEqual(be.listPanes().length, 1);
});

test('a configured shell that is missing: the default one opens instead', async () => {
  const d = fakeDaemon();
  const be = backend(d, { shell: { cmd: 'nosuchsh', args: ['-x'] } });
  const connect = d.connect;
  be.connectImpl = async (o) => {
    const c = await connect(o);
    const make = c.newWindow.bind(c);
    c.newWindow = async (w) => { if (w.cmd) { const e = new Error(`no such program: ${w.cmd}`); e.code = 'ENOCMD'; throw e; } return make(w); };
    return c;
  };
  const warn = console.warn; console.warn = () => {};
  try { assert.strictEqual((await be.newSession('hub', { name: 'a' })).index, 0); } finally { console.warn = warn; }
  // The user picked this one: say so.
  await assert.rejects(be.newWindow('hub', { name: 'b', shell: { cmd: 'gone' } }), { code: 'ENOCMD' });
});

test('uid: in the list and the pane facts, different for a reused index', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0, created: 1000 }));
  const be = backend(d);
  const t = be.spawnAttach('hub', 0, { cols: 80, rows: 24 });
  await tick(); await tick();
  const [w] = await be.listWindows(['hub']);
  assert.ok(w.uid);
  const c = d.clients.find((x) => x.attached);
  c.emit('data', Buffer.from('\x1b[?1049l\x1b[?1049h'));
  assert.deepStrictEqual(await t.paneFacts(), { alt: true, copyMode: false, pid: 100, uid: w.uid, fg: null });
  d.windows[0] = win({ session: 'hub', index: 0, created: 2000 });
  assert.notStrictEqual((await be.listWindows(['hub']))[0].uid, w.uid);
  t.kill();
});

test('spawnAttach: the window ending is told from the connection dropping, and the connection is released', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  const open = async () => { const t = be.spawnAttach('hub', 0, { cols: 80, rows: 24 }); await tick(); await tick(); return [t, d.clients[d.clients.length - 1]]; };
  const [a, ca] = await open();
  ca.emit('exit', { target: 'hub:0', exitCode: 0 });
  assert.strictEqual(a.windowGone(), true);
  assert.ok(ca.closed);
  const [b, cb] = await open();
  let ended = false;
  b.onExit(() => { ended = true; });
  cb.close();
  assert.ok(ended);
  assert.strictEqual(b.windowGone(), false);
  d.running = false;
  const [x] = await open();
  assert.strictEqual(x.windowGone(), true, 'no daemon, no windows');
});

test('pause: a window that ends meanwhile is gone, also when its index is used again', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0, pid: 7, created: 1000 }));
  const be = backend(d);
  const t = be.spawnAttach('hub', 0, { cols: 80, rows: 24 });
  let ended = false;
  t.onExit(() => { ended = true; });
  await tick(); await tick(); await tick();
  assert.ok((await t.paneFacts()).uid);
  t.pause();
  t.write('mine');
  for (let i = 0; i < 6; i++) await tick();
  d.windows[0] = win({ session: 'hub', index: 0, pid: 8, created: 2000 });
  t.write('rm -r x\r');
  for (let i = 0; i < 6; i++) await tick();
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'input'), [['input', 'hub:0', 'mine']]);
  t.resume();
  for (let i = 0; i < 6; i++) await tick();
  assert.ok(ended);
  assert.strictEqual(t.windowGone(), true);
  assert.strictEqual(d.calls.filter((c) => c[0] === 'attach').length, 1, 'the other window is not even looked at');
});

test('resume: how much history comes with it depends on how the reader did', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d, { attachScrollback: 1000 });
  const t = be.spawnAttach('hub', 0, { cols: 80, rows: 24 });
  await tick(); await tick(); await tick();
  FakeClient.prototype.has = () => true;
  try {
    for (const quick of [true, true, false]) { t.pause(); t.resume({ quick }); for (let i = 0; i < 6; i++) await tick(); }
  } finally { delete FakeClient.prototype.has; }
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'attach').map((c) => c[2].scrollback), [1000, 5000, 1000, 200]);
  t.kill();
});

test('pause and resume: leaves the window, input still gets through, comes back with a snapshot', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const be = backend(d);
  const t = be.spawnAttach('hub', 0, { cols: 80, rows: 24 });
  const got = []; let ended = false;
  t.onData((s) => got.push(s));
  t.onExit(() => { ended = true; });
  await tick(); await tick();
  const c1 = d.clients[0];
  t.pause();
  assert.ok(c1.closed && !ended, 'the view lives on');
  c1.emit('data', Buffer.from('late'));
  t.write('\x03');
  await tick(); await tick(); await tick();
  assert.deepStrictEqual(d.calls.filter((c) => c[0] === 'input'), [['input', 'hub:0', '\x03']]);
  FakeClient.prototype.has = () => true;
  try {
    t.resume();
    t.resize(80, 24); // the bridge claims the size
    await tick(); await tick();
  } finally { delete FakeClient.prototype.has; }
  const attach = d.calls.filter((c) => c[0] === 'attach');
  assert.strictEqual(attach[1][2].passive, true);
  const c2 = d.clients[d.clients.length - 1];
  assert.deepStrictEqual(c2.resizes, [[80, 24]]);
  c2.emit('data', Buffer.from('snapshot'));
  assert.deepStrictEqual(got, ['snapshot']);
  t.kill();
});

test('a daemon from before trimmed-screen: a program on the alternate screen draws it again', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0 }));
  const knows = (...f) => async (o) => Object.assign(await d.connect(o), { has: (x) => f.includes(x) });
  const open = async (connect, snapshot) => {
    const t = new HearthdBackend({ connect }).spawnAttach('hub', 0, { cols: 41, rows: 38 });
    const sizes = [];
    t.onSize((x) => sizes.push(`${x.cols}x${x.rows}`));
    await tick(); await tick();
    const c = d.clients[d.clients.length - 1];
    c.resize = (cols, rows) => { c.resizes.push([cols, rows]); c.emit('size', { target: 'hub:0', cols, rows }); };
    c.emit('data', Buffer.from(snapshot));
    await new Promise((r) => setTimeout(r, 200));
    t.kill();
    return { resizes: c.resizes, sizes };
  };
  assert.deepStrictEqual(await open(knows(), '\x1b[?1049hbox'), { resizes: [[41, 37], [41, 38]], sizes: ['41x38', '41x38'] });
  assert.deepStrictEqual((await open(knows(), '$ ')).resizes, [], 'a shell is left alone');
  assert.deepStrictEqual((await open(knows('trimmed-screen'), '\x1b[?1049hbox')).resizes, []);
});

test('a daemon from before live-cwd: the server looks for the folder itself', async () => {
  const d = fakeDaemon();
  d.windows.push(win({ session: 'hub', index: 0, cwd: '/a' }), win({ session: 'hub', index: 1, cwd: '/b' }));
  let asked = null;
  const lookupCwd = async (pids) => { asked = pids; return new Map([[100, '/a/now'], [101, null]]); };
  const knows = (...f) => async (o) => Object.assign(await d.connect(o), { has: (x) => f.includes(x) });
  const be = new HearthdBackend({ connect: knows(), lookupCwd });
  assert.strictEqual(await be.paneCwd('hub', 0), '/a/now');
  assert.strictEqual(await be.paneCwd('hub', 1), '/b'); // could not be read
  assert.deepStrictEqual(asked, [100, 101]);
  assert.strictEqual((await be.listWindows(['hub']))[0].path, '/a/now');
  // One that follows folders is believed.
  asked = null;
  assert.strictEqual(await new HearthdBackend({ connect: knows('live-cwd'), lookupCwd }).paneCwd('hub', 0), '/a');
  assert.strictEqual(asked, null);
});
