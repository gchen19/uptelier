'use strict';
// UPTELIER_BROWSER_HOOK (#199) with the real server.js and real terminals, on
// tmux and on upteld: a program that shows no address, only gives it to
// $BROWSER, gets the card's address to the page and its answer from the phone.
// And with the hook off, a terminal has what it always had.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const WebSocket = require('ws');
const { endTmux } = require('../scripts/lib/end-tmux');

const LINUX = process.platform === 'linux';
const skip = process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0 ? 'needs tmux' : false;
const only = skip || (!LINUX && 'needs /proc');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(40)) { const v = await fn(); if (v) return v; } return null; }
// The CLI's file has its first line: it is there a moment before that.
const written = (f) => until(() => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('\n'));
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// Waits for its browser, and tells the terminal nothing about where. argv: file
// for { url, port }, then "hold": goes on running afterwards, as an agent does.
// Its port is any free one, and a test beside this one (another file's) that was
// just given the same for its server asks there whether that is up. That is not
// the browser: it would end the sign-in here before the page has heard of it.
const CLI = `const http = require('http'), fs = require('fs'), { spawnSync } = require('child_process');
const [out, hold] = process.argv.slice(2), state = require('crypto').randomUUID();
const s = http.createServer((q, r) => { if (q.url === '/api/hostname') { r.statusCode = 404; return r.end(); } fs.appendFileSync(out, 'GOT ' + q.url.replace(state, 'STATE') + '\\n'); r.end('ok'); s.close(); console.log('All done.'); if (!hold) process.exit(0); });
s.listen(0, '127.0.0.1', () => {
  const { port } = s.address();
  const url = 'https://signin.fakecli.test/authorize?response_type=code&client_id=cli-1&state=' + state + '&redirect_uri=' + encodeURIComponent('http://127.0.0.1:' + port + '/cb');
  const r = spawnSync(process.env.BROWSER, [url], { encoding: 'utf8' });
  fs.writeFileSync(out, JSON.stringify({ url, port, state, status: r.status, said: r.stdout + r.stderr, pid: process.pid }) + '\\n');
  console.log('A web browser has been opened. Continue there.');
});
setInterval(() => {}, 1e6);`;

const booted = [];
async function boot(engine, hook, more = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-opn-')));
  const home = path.join(dir, 'home'), desk = path.join(dir, 'desk.log');
  for (const d of ['home', 't', 't2', 'u', 'a', 'h']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cli.js'), CLI);
  fs.writeFileSync(path.join(dir, 'deskbrowser'), `#!/bin/sh\necho "$BROWSER $1" >> '${desk}'\n`, { mode: 0o755 });
  const ns = `opn-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const env = {
    ...process.env, HOME: home, TMUX_TMPDIR: path.join(dir, 't'), UPLOAD_DIR: path.join(dir, 'u'), UPTELIER_AGENT_SESSIONS_DIR: path.join(dir, 'a'),
    UPTELIER_ENGINE: engine, UPTELIER_HOST: '', UPTELIER_SESSION_CWD: home,
    UPTELIER_UPTELD_NS: ns, UPTELIER_UPTELD_SHELL: '/bin/sh', UPTELD_STATE_DIR: path.join(dir, 'h'), UPTELD_NO_AUTOSTART: '1',
    PUSH_ENABLED: '0', UPTELIER_STATUS_POLL_MS: '300', SHELL: '/bin/sh', TMUX_SESSIONS: 'claude-hub', PS1: '$ ', UPTELIER_TMUX_MIRROR: '0',
    UPTELIER_ALLOWED_HOSTS: '', UPTELIER_PUBLIC_URL: '', UPTELIER_REQUIRE_TS_USER: '', UPTELIER_TERM: 'native',
    BROWSER: path.join(dir, 'deskbrowser'),
  };
  // Never the real browser of whoever runs this.
  for (const k of ['TMUX', 'TMUX_PANE', 'UPTEL_WINDOW', 'HEARTH_WINDOW', 'UPTELD_NS', 'HEARTHD_NS', 'UPTELIER_DESK_BROWSER', 'HEARTHBAY_DESK_BROWSER', 'DISPLAY', 'WAYLAND_DISPLAY']) delete env[k];
  Object.assign(env, typeof more === 'function' ? more(dir) : more);
  const srv = { engine, dir, port: 0, env, log: '', base: '', runs: 0, socks: [] };
  booted.push(srv);
  if (engine === 'native') {
    srv.daemon = spawn(process.execPath, [path.join(__dirname, 'upteld', 'upteld.js'), `--ns=${ns}`, `--state-dir=${path.join(dir, 'h')}`, `--parent-pid=${process.pid}`], { env, stdio: 'ignore' });
    const { connect } = require('./upteld/client');
    const c = await until(() => connect({ ns, stateDir: path.join(dir, 'h'), autostart: false }).catch(() => null));
    assert.ok(c, 'upteld came up');
    c.close();
  }
  // It is up when it says so itself. An answer at its port is no proof: a test
  // that runs beside this one may have been given the same free port and have
  // taken it first, and then this one would go on in the other's windows.
  srv.start = async (on) => {
    for (let tries = 1; ; tries++) {
      srv.port = await freePort();
      srv.base = `http://127.0.0.1:${srv.port}`;
      const from = srv.log.length;
      const child = srv.child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...env, UPTELIER_PORT: String(srv.port), UPTELIER_BROWSER_HOOK: on }, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { srv.log += d; });
      let over = false;
      child.once('close', () => { over = true; });
      const said = (re) => re.test(srv.log.slice(from));
      await until(() => over || said(/Uptelier running/), 15000);
      if (!over && said(/Uptelier running/)) return;
      assert.ok(over && said(/EADDRINUSE/) && tries < 5, srv.log);
    }
  };
  srv.stop = async () => { const { child } = srv; child.kill('SIGTERM'); assert.ok(await until(() => child.exitCode !== null || child.signalCode)); };
  srv.tmux = (...a) => execFileSync('tmux', a, { env, encoding: 'utf8' });
  srv.post = (p, body) => fetch(srv.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  srv.desk = () => (fs.existsSync(desk) ? fs.readFileSync(desk, 'utf8').split('\n').filter(Boolean) : []);
  srv.records = () => { try { return fs.readdirSync(path.join(dir, 'a', 'browser')); } catch (_) { return null; } };
  await srv.start(hook);
  // A terminal, with the page's own connection to it -> { i, uid, pane(), type() }
  srv.window = async () => {
    const i = (await (await srv.post('/api/session/claude-hub', { tool: 'shell' })).json()).index;
    const w = { i, panes: [] };
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/term/claude-hub/${i}?cols=100&rows=30&ctl=1`);
    srv.socks.push(ws);
    ws.on('message', (d, bin) => { if (bin) { const m = JSON.parse(d); if (m.type === 'pane') w.panes.push(m); } });
    ws.on('error', () => {});
    w.pane = () => w.panes[w.panes.length - 1] || {};
    assert.ok(await until(() => w.pane().uid), 'the page hears of its window');
    w.uid = w.pane().uid;
    w.type = (text) => srv.post(`/api/paste/claude-hub/${i}`, { text, submit: true });
    w.screen = async () => (await fetch(`${srv.base}/api/capture/claude-hub/${i}?scrollback=300`)).text();
    w.vars = async () => {
      const f = path.join(dir, `vars-${++srv.runs}`);
      await w.type(`env > ${f}.x; mv ${f}.x ${f}`);
      assert.ok(await until(() => fs.existsSync(f)));
      return Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    };
    w.login = async (more = '', before = '') => {
      const f = path.join(dir, `cli-${++srv.runs}`);
      await w.type(`${before}${process.execPath} ${path.join(dir, 'cli.js')} ${f} ${more}`);
      const lines = () => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
      assert.ok(await until(() => lines().length), await w.screen());
      return { ...JSON.parse(lines()[0]), got: () => lines().slice(1) };
    };
    return w;
  };
  return srv;
}
let on = null, off = null, hd = null;
test.before(async () => { if (!skip) [on, off, hd] = await Promise.all([boot('tmux', '1'), boot('tmux', '0'), LINUX ? boot('native', '1') : null]); });
test.after(async () => {
  for (const s of booted) {
    for (const w of s.socks) w.terminate();
    if (s.engine === 'tmux') endTmux(s.env);
    for (const p of [s.child, s.daemon]) { if (!p) continue; p.kill('SIGTERM'); await until(() => p.exitCode !== null || p.signalCode, 4000); }
    fs.rmSync(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const back = (c, state = c.state) => `http://127.0.0.1:${c.port}/cb?code=c0de&state=${state}`;
// As the card does it: the page of this CLI is on no list, so the port is asked about.
const pass = async (srv, w, url, uid = w.uid) => {
  const send = async (more) => (await srv.post(`/api/signin/callback/claude-hub/${w.i}`, { url, uid, ...more })).json();
  const r = await send();
  return r.code === 'CONFIRM' ? send({ confirmPort: r.port }) : r;
};

for (const [name, get] of [['tmux', () => on], ['upteld', () => hd]]) {
  test(`${name}: the address reaches the page of this window, the desk, and the answer the program`, { skip: only }, async () => {
    const srv = get();
    const [w, other] = [await srv.window(), await srv.window()]; // the first made the session
    const c = await w.login('hold');
    assert.deepStrictEqual([c.status, c.said], [0, ''], 'the hook is silent');
    assert.ok(await until(() => w.pane().opened), `${JSON.stringify(w.pane())}\n${srv.log}`);
    assert.strictEqual(w.pane().opened, c.url);
    assert.ok(!(await w.screen()).includes('fakecli.test'), 'it is not on the screen');
    // At the desk: as before, with $BROWSER as it was.
    assert.ok(await until(() => srv.desk().some((l) => l.endsWith(c.url))));
    assert.strictEqual(srv.desk().find((l) => l.endsWith(c.url)), `${srv.env.BROWSER} ${c.url}`);
    // Nobody else's window has it, not even by its number.
    assert.strictEqual((await pass(srv, other, back(c))).code, 'NO_SIGNIN');
    assert.strictEqual((await pass(srv, w, back(c), other.uid)).code, 'OTHER_WINDOW');
    assert.strictEqual((await pass(srv, w, back(c, 'nope'))).code, 'OTHER_STATE');
    assert.deepStrictEqual(c.got(), []);
    assert.deepStrictEqual(await pass(srv, w, back(c)), { ok: true, status: 200 });
    assert.deepStrictEqual(c.got(), ['GOT /cb?code=c0de&state=STATE']);
    // The program goes on, but not with this: nothing listens any more.
    assert.ok(await until(() => !w.pane().opened), 'and it is over for the page too');
    assert.ok(!other.panes.some((p) => 'opened' in p));
    // One in the second window: the number of a closed one starts without it.
    const c2 = await other.login();
    assert.ok(await until(() => other.pane().opened === c2.url));
    const before = srv.records().length;
    assert.strictEqual((await fetch(`${srv.base}/api/session/claude-hub/${other.i}`, { method: 'DELETE' })).status, 200);
    assert.strictEqual(srv.records().length, before - 1);
  });
}

test('one written for this window by somebody who doesn\'t listen in it is not shown', { skip: only }, async () => {
  const [a, b] = [await on.window(), await on.window()];
  const c = await a.login('hold');
  assert.ok(await until(() => a.pane().opened));
  const [mine] = on.records().filter((f) => JSON.parse(fs.readFileSync(path.join(on.dir, 'a', 'browser', f), 'utf8')).url === c.url);
  const theirs = `tmux_${on.tmux('display-message', '-p', '-t', `=claude-hub:${b.i}`, '#{pane_id}').trim().slice(1)}.json`;
  const rec = JSON.parse(fs.readFileSync(path.join(on.dir, 'a', 'browser', mine), 'utf8'));
  fs.writeFileSync(path.join(on.dir, 'a', 'browser', theirs), JSON.stringify({ ...rec, tty: 0, ts: Date.now() }), { mode: 0o600 });
  await b.type('echo hi');
  await sleep(2500);
  assert.ok(!b.pane().opened);
  assert.strictEqual((await pass(on, b, back(c))).code, 'NOT_THIS_TERMINAL', 'nor is it a way around the check of the listener');
  assert.deepStrictEqual(c.got(), []);
});

test('a tmux inside the window doesn\'t speak for another window with its number', { skip: only }, async () => {
  const w = await on.window();
  const f = path.join(on.dir, 'inner');
  // Its pane is %0, as the first one here is.
  await w.type(`TMUX= TMUX_TMPDIR=${path.join(on.dir, 't2')} tmux new-session "${process.execPath} ${path.join(on.dir, 'cli.js')} ${f}"`);
  assert.ok(await written(f), await w.screen());
  const { url } = JSON.parse(fs.readFileSync(f, 'utf8').split('\n')[0]);
  try {
    assert.ok(on.records().includes('tmux_0.json'));
    const ws = new WebSocket(`ws://127.0.0.1:${on.port}/ws/term/claude-hub/0?cols=100&rows=30&ctl=1`), panes = [];
    on.socks.push(ws);
    ws.on('message', (d, bin) => { if (bin) panes.push(JSON.parse(d)); });
    assert.ok(await until(() => panes.some((p) => p.type === 'pane')));
    await sleep(2500);
    assert.ok(!panes.some((p) => p.opened), url);
  } finally { endTmux({ ...on.env, TMUX_TMPDIR: path.join(on.dir, 't2') }); }
});

test('... nor does a program without a terminal in it', { skip: only || spawnSync('setsid', ['-w', 'true']).status !== 0 && 'needs setsid' }, async () => {
  const w = await on.window(), env = { ...on.env, TMUX_TMPDIR: path.join(on.dir, 't3') };
  fs.mkdirSync(env.TMUX_TMPDIR);
  const f = path.join(on.dir, 'inner2');
  let pid = 0;
  try {
    await w.type(`TMUX= TMUX_TMPDIR=${env.TMUX_TMPDIR} tmux new-session "setsid -w ${process.execPath} ${path.join(on.dir, 'cli.js')} ${f}"`);
    assert.ok(await written(f), await w.screen());
    const c = JSON.parse(fs.readFileSync(f, 'utf8').split('\n')[0]);
    pid = c.pid;
    const rec = JSON.parse(fs.readFileSync(path.join(on.dir, 'a', 'browser', 'tmux_0.json'), 'utf8'));
    assert.deepStrictEqual([rec.url, rec.tty], [c.url, 0]);
    assert.notStrictEqual(String(rec.server), on.tmux('display-message', '-p', '#{pid}').trim());
    // Window 0 has a program in front, and no address of its own.
    const { uid } = (await (await fetch(on.base + '/api/windows')).json()).find((x) => x.index === 0);
    assert.strictEqual((await pass(on, { i: 0 }, back(c), uid)).code, 'NO_SIGNIN');
  } finally { if (pid) process.kill(pid); endTmux(env); }
});

test('a program on a terminal inside the window is this window\'s', { skip: only || spawnSync('script', ['--version']).status !== 0 && 'needs script' }, async () => {
  const w = await on.window(), f = path.join(on.dir, 'scripted');
  await w.type(`script -qc '${process.execPath} ${path.join(on.dir, 'cli.js')} ${f}' /dev/null`);
  assert.ok(await written(f), await w.screen());
  const c = JSON.parse(fs.readFileSync(f, 'utf8').split('\n')[0]);
  assert.ok(await until(() => w.pane().opened === c.url), JSON.stringify(w.pane()));
  assert.deepStrictEqual(await pass(on, w, back(c)), { ok: true, status: 200 });
});

test('switched off again: old terminals still write, and it is removed', { skip }, async () => {
  // ... of an Uptelier that was started from one of its own terminals.
  const s = await boot('tmux', '1', (dir) => ({ BROWSER: '/x/uptelier-browser-open', UPTELIER_DESK_BROWSER: path.join(dir, 'deskbrowser') }));
  const [a, b] = [await s.window(), await s.window()];
  assert.strictEqual((await a.vars()).UPTELIER_DESK_BROWSER, path.join(s.dir, 'deskbrowser'), 'its browser is not lost');
  await a.login('hold');
  await s.stop();
  assert.strictEqual(s.records().length, 1);
  await s.start('0');
  const c = await b.login('hold');
  assert.strictEqual(c.status, 0);
  assert.strictEqual(s.records().length, 2);
  assert.strictEqual((await pass(s, b, back(c))).code, 'NO_SIGNIN', 'written, but not used');
  assert.strictEqual((await fetch(`${s.base}/api/session/claude-hub/${b.i}`, { method: 'DELETE' })).status, 200);
  assert.strictEqual(s.records().length, 1, 'closed: gone');
  const [left] = s.records();
  await s.stop();
  fs.utimesSync(path.join(s.dir, 'a', 'browser', left), 1, 1);
  await s.start('0');
  assert.deepStrictEqual(s.records(), [], 'old: gone at the start');
});

test('a record costs the open windows no more questions to tmux', { skip: only }, async () => {
  const real = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
  const s = await boot('tmux', '1', (dir) => {
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'tmux'), `#!/bin/sh\necho "$2" >> '${dir}/calls'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    return { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, UPTELIER_STATUS_POLL_MS: '60000' }; // (that one asks too)
  });
  const [a, b] = [await s.window(), await s.window()];
  await a.login('hold');
  assert.ok(await until(() => a.pane().opened));
  await b.type('while :; do echo x; sleep 0.1; done');
  const calls = path.join(s.dir, 'calls'), count = () => { const l = fs.readFileSync(calls, 'utf8').split('\n'); return [l.filter((x) => x === 'display-message').length, l.filter((x) => x === 'list-panes').length]; };
  await sleep(1000);
  const [d0, l0] = count();
  await sleep(3000);
  const [d1, l1] = count();
  assert.ok(d1 - d0 >= 5, `it was looked at: ${d1 - d0}`);
  assert.ok(l1 - l0 <= (d1 - d0) / 2, `${l1 - l0} list-panes to ${d1 - d0} looks`);
});

test('only the windows opened here have it', { skip }, async () => {
  const w = await on.window();
  const v = await w.vars();
  assert.deepStrictEqual([v.BROWSER, v.UPTELIER_DESK_BROWSER], [path.join(on.dir, 'a', 'uptelier-browser-open'), on.env.BROWSER]);
  assert.ok(!('UPTELIER_CLAUDE_SETTINGS' in v), 'and tmux windows nothing more than that');
  assert.doesNotMatch(on.tmux('show-environment', '-t', '=claude-hub:'), /BROWSER=/);
  assert.match(on.tmux('show-environment', '-g'), new RegExp(`^BROWSER=${on.env.BROWSER}$`, 'm'));
  const f = path.join(on.dir, 'own');
  on.tmux('new-window', '-d', '-t', '=claude-hub:', `env > ${f}.x; mv ${f}.x ${f}`);
  assert.ok(await until(() => fs.existsSync(f)));
  assert.match(fs.readFileSync(f, 'utf8'), new RegExp(`^BROWSER=${on.env.BROWSER}$`, 'm'));
  assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /UPTELIER_DESK_BROWSER/);
  // One the session has of its own goes before the server's.
  on.tmux('set-environment', '-t', '=claude-hub:', 'BROWSER', 'w3m -x\\;'); // (tmux takes a bare one at the end for its own)
  assert.strictEqual((await (await on.window()).vars()).UPTELIER_DESK_BROWSER, 'w3m -x;');
  on.tmux('set-environment', '-u', '-t', '=claude-hub:', 'BROWSER');
});

test('off: the terminal, the folder and what the page hears are as they were', { skip }, async () => {
  const w = await off.window();
  const v = await w.vars();
  assert.strictEqual(v.BROWSER, off.env.BROWSER);
  assert.ok(!('UPTELIER_DESK_BROWSER' in v));
  assert.doesNotMatch(off.log, /Browser hook/);
  assert.match(on.log, /Browser hook: on/);
  const c = await w.login('hold');
  assert.ok(await until(() => off.desk().length));
  // Even a record that lies there (from a time when it was on) is not looked at.
  const pane = off.tmux('display-message', '-p', '-t', `=claude-hub:${w.i}`, '#{pane_id}').trim().slice(1);
  assert.strictEqual(off.records(), null);
  assert.ok(!fs.existsSync(path.join(off.dir, 'a', 'uptelier-browser-open')));
  fs.mkdirSync(path.join(off.dir, 'a', 'browser'), { mode: 0o700 });
  fs.writeFileSync(path.join(off.dir, 'a', 'browser', `tmux_${pane}.json`), JSON.stringify({ url: c.url, ts: Date.now(), tty: 0 }), { mode: 0o600 });
  await w.type('');
  await sleep(2500);
  assert.ok(w.panes.length && !w.panes.some((p) => 'opened' in p));
  assert.strictEqual((await pass(off, w, back(c))).code, 'NO_SIGNIN');
  assert.deepStrictEqual(c.got(), []);
});

// Last: it ends that server.
test('with Uptelier stopped the program finds its browser all the same', { skip }, async () => {
  const w = await on.window();
  const pane = on.tmux('display-message', '-p', '-t', `=claude-hub:${w.i}`, '#{pane_id}').trim();
  assert.doesNotMatch(on.log, /fakecli|state=|c0de/, 'nothing of it was logged');
  on.child.kill('SIGTERM');
  await until(() => on.child.exitCode !== null || on.child.signalCode);
  const f = path.join(on.dir, 'stopped');
  on.tmux('send-keys', '-t', pane, `${process.execPath} ${path.join(on.dir, 'cli.js')} ${f}`, 'Enter');
  assert.ok(await written(f));
  const c = JSON.parse(fs.readFileSync(f, 'utf8').split('\n')[0]);
  assert.deepStrictEqual([c.status, c.said], [0, '']);
  assert.ok(on.desk().some((l) => l.endsWith(c.url)));
});
