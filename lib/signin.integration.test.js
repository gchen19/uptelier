'use strict';
// A sign-in finished from the phone (#198), with the real server.js, real
// terminals and a CLI that waits for its browser (e2e/fake-signin.js): on tmux,
// and on hearthd. `code` holds a canary that may show up nowhere.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { endTmux } = require('../scripts/lib/end-tmux');

const LINUX = process.platform === 'linux';
const skip = process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0 ? 'needs tmux' : false;
const only = skip || (!LINUX && 'needs /proc');
const FAKE = path.join(__dirname, '..', 'e2e', 'fake-signin.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(40)) { const v = await fn(); if (v) return v; }
  return null;
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const CODE = `CANARY-${crypto.randomBytes(8).toString('hex')}`;
const HASH = crypto.createHash('sha256').update(CODE).digest('hex').slice(0, 12);

const booted = [];
async function boot(engine = 'tmux') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-sig-')));
  const home = path.join(dir, 'home');
  for (const d of ['home/proj', 't', 'u', 'a', 'h']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const ns = `sig-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const env = {
    ...process.env, HOME: home, TMUX_TMPDIR: path.join(dir, 't'), UPLOAD_DIR: path.join(dir, 'u'), HEARTHBAY_AGENT_SESSIONS_DIR: path.join(dir, 'a'),
    HEARTHBAY_ENGINE: engine, HEARTHBAY_HOST: '', HEARTHBAY_SESSION_CWD: path.join(home, 'proj'),
    HEARTHBAY_HEARTHD_NS: ns, HEARTHBAY_HEARTHD_SHELL: '/bin/sh', HEARTHD_STATE_DIR: path.join(dir, 'h'), HEARTHD_NO_AUTOSTART: '1',
    PUSH_ENABLED: '0', HEARTHBAY_STATUS_POLL_MS: '300', SHELL: '/bin/sh', TMUX_SESSIONS: 'claude-hub', PS1: '$ ',
    HEARTHBAY_TMUX_MIRROR: '0', // it makes a hearthd window 200 wide a moment after it opened: too late for an address broken at 120
    HEARTHBAY_ALLOWED_HOSTS: '', HEARTHBAY_PUBLIC_URL: '', HEARTHBAY_REQUIRE_TS_USER: '', FILEBROWSER_ENABLED: '1', FILEBROWSER_GIT: '1',
    TTYD_PORT_RANGE_START: '7690', HEARTHBAY_TERM: 'native',
  };
  delete env.TMUX; delete env.TMUX_PANE;
  const srv = { engine, dir, home, port: 0, env, log: '', base: '', runs: 0 };
  booted.push(srv);
  if (engine === 'native') {
    srv.daemon = spawn(process.execPath, [path.join(__dirname, 'hearthd', 'hearthd.js'), `--ns=${ns}`, `--state-dir=${path.join(dir, 'h')}`, `--parent-pid=${process.pid}`], { env, stdio: 'ignore' });
    const { connect } = require('./hearthd/client');
    const c = await until(() => connect({ ns, stateDir: path.join(dir, 'h'), autostart: false }).catch(() => null), 10000);
    assert.ok(c, 'hearthd came up');
    c.close();
  }
  // It is up when it says so itself: at the same port a test that runs beside this
  // one may have been faster, and its server would answer here just as well.
  for (let tries = 1; ; tries++) {
    srv.port = await freePort();
    srv.base = `http://127.0.0.1:${srv.port}`;
    srv.log = '';
    let over = false;
    const child = srv.child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...env, HEARTHBAY_PORT: String(srv.port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { srv.log += d; });
    child.once('close', () => { over = true; });
    await until(() => over || /hearthbay running/.test(srv.log), 15000);
    if (!over && /hearthbay running/.test(srv.log)) break;
    assert.ok(over && /EADDRINUSE/.test(srv.log) && tries < 5, srv.log);
  }
  srv.tmux = (...a) => execFileSync('tmux', a, { env, encoding: 'utf8' });
  srv.post = (p, body, headers = {}) => fetch(srv.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  srv.capture = async (i) => (await fetch(`${srv.base}/api/capture/claude-hub/${i}?scrollback=300`)).text();
  return srv;
}
let S = null, H = null;
test.before(async () => { if (!skip) [S, H] = await Promise.all([boot(), LINUX ? boot('native') : null]); });
test.after(async () => {
  for (const s of booted) {
    if (s.engine === 'tmux') endTmux(s.env);
    for (const p of [s.child, s.daemon]) {
      if (!p) continue;
      p.kill('SIGTERM');
      await until(() => p.exitCode !== null || p.signalCode, 4000);
    }
    fs.rmSync(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// A new window with the fake CLI in it -> { i, uid, port, state, log(), send() }
// around: a command to run it in. before: rows to show above it.
async function signin(srv, args = '', { around = (c) => c, before = null } = {}) {
  const i = (await (await srv.post('/api/session/claude-hub', { tool: 'shell' })).json()).index;
  const uid = await until(async () => ((await (await fetch(srv.base + '/api/windows')).json()).find((w) => w.index === i) || {}).uid);
  assert.ok(uid, 'the window has a uid');
  const file = path.join(srv.dir, `fake-${++srv.runs}.log`);
  if (before) {
    fs.writeFileSync(`${file}.txt`, `${before.join('\n')}\n`);
    await srv.post(`/api/paste/claude-hub/${i}`, { text: `cat ${file}.txt`, submit: true });
    assert.ok(await until(async () => (await srv.capture(i)).includes(before[0].slice(0, 40))));
  }
  await srv.post(`/api/paste/claude-hub/${i}`, { text: around(`node ${FAKE} loopback ${args} --log=${file}`), submit: true });
  const rows = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const first = await until(() => rows()[0], 15000);
  assert.ok(first, `the CLI started:\n${await srv.capture(i)}`);
  assert.ok(await until(async () => (await srv.capture(i)).replace(/\s/g, '').includes('code_challenge=')));
  const w = { i, uid, ...first, rows, got: () => rows().slice(1), asked: 0 };
  // One request reached the CLI. It writes that down when its answer is out, which
  // may be after the phone has it. Then a moment longer: a second would come now.
  w.gotOne = async () => { assert.ok(await until(() => w.got().length), 'the CLI has it'); await sleep(150); assert.strictEqual(w.got().length, 1); };
  w.back = ({ state = first.state, port = first.port, host = '127.0.0.1', p = '/oauth/callback', code = CODE, more = '' } = {}) => `http://${host}:${port}${p}?code=${code}&state=${state}${more}`;
  // One request, and its answer.
  w.send = async (url = w.back(), body = {}) => {
    const r = await srv.post(`/api/signin/callback/claude-hub/${i}`, { url, uid, ...body });
    const text = await r.text();
    assert.ok(!text.includes('CANARY'), `the answer has the code: ${text}`);
    assert.ok(!text.includes(first.state), `the answer has the state: ${text}`);
    return { ...JSON.parse(text), http: r.status, cli: JSON.parse(text).status };
  };
  // As the card does it: where it is asked about the port (the page of this CLI is
  // on no list, but with --tool), a yes for that port.
  w.pass = async (url, body = {}) => {
    const r = await w.send(url, body);
    if (r.code !== 'CONFIRM' || 'confirmPort' in body) return r;
    w.asked++;
    assert.strictEqual(r.http, 409);
    return w.send(url, { ...body, confirmPort: r.port });
  };
  w.screen = () => srv.capture(i);
  w.ends = (re) => until(async () => re.test(await srv.capture(i)));
  return w;
}
const brief = (r) => [r.http, r.code || r.ok];

test('passed on: the CLI has its code and goes on', { skip }, async () => {
  const w = await signin(S);
  const r = await w.pass(w.back(), LINUX ? {} : { confirmPort: w.port });
  assert.deepStrictEqual(r, { ok: true, status: 200, http: 200, cli: 200 });
  assert.ok(await w.ends(/Successfully logged in/), await w.screen());
  const [g, ...more] = await until(() => (w.got().length ? w.got() : null));
  assert.deepStrictEqual(more, []);
  assert.deepStrictEqual([g.method, g.path, g.state, g.code, g.host, g.headers], ['GET', '/oauth/callback', 'ok', HASH, `127.0.0.1:${w.port}`, ['host', 'accept', 'connection']]);
  if (LINUX) assert.ok(await until(async () => (await w.pass()).code === 'ENDED')); // it exits a moment later
});

test('a wrong state sends nothing, and the CLI still waits', { skip: only }, async () => {
  const w = await signin(S); // ends at a wrong state, as aws does
  for (const state of ['nope', w.state.toUpperCase(), w.state.slice(1), `${w.state}x`]) assert.deepStrictEqual(brief(await w.pass(w.back({ state }))), [409, 'OTHER_STATE']);
  assert.deepStrictEqual(brief(await w.pass(w.back({ more: '&state=nope' }))), [400, 'DUPLICATE']);
  assert.deepStrictEqual(w.got(), []);
  assert.deepStrictEqual(brief(await w.pass()), [200, true]);
  assert.ok(await w.ends(/Successfully logged in/));
});

test('another port, path or host is refused', { skip: only }, async () => {
  const w = await signin(S);
  const other = await signin(S);
  for (const [url, code] of [
    [w.back({ port: other.port }), 'OTHER_PORT'], [w.back({ port: S.port }), 'OTHER_PORT'], [w.back({ p: '/other' }), 'OTHER_PATH'], [w.back({ host: 'localhost' }), 'OTHER_PORT'],
    [w.back({ host: '169.254.169.254' }), 'NOT_LOOPBACK'], [w.back({ host: 'localtest.me' }), 'NOT_LOOPBACK'], [w.back({ host: '0.0.0.0' }), 'NOT_LOOPBACK'],
    [w.back({ more: '%0d%0a\r\nX-Evil: 1' }), 'BAD_CHARS'], [w.back().replace('127', 'a@127'), 'BAD_CHARS'], [`${w.back()}#x`, 'BAD_CHARS'], [CODE, 'NOT_A_URL'], [w.back({ more: 'a'.repeat(9000) }), 'TOO_LONG'],
  ]) assert.deepStrictEqual(brief(await w.pass(url)), [400, code], url.slice(0, 80));
  // The right address, pasted into the other window.
  assert.strictEqual((await other.pass(w.back())).http, 400);
  assert.deepStrictEqual([w.got(), other.got()], [[], []]);
  // No window named, another one, none at all.
  assert.deepStrictEqual(brief(await w.pass(w.back(), { uid: undefined })), [400, 'NO_WINDOW']);
  assert.deepStrictEqual(brief(await w.pass(w.back(), { uid: other.uid })), [409, 'OTHER_WINDOW']);
  assert.strictEqual((await S.post('/api/signin/callback/claude-hub/999', { url: w.back(), uid: w.uid })).status, 404);
  assert.strictEqual((await S.post('/api/signin/callback/other/0', { url: w.back(), uid: w.uid })).status, 400);
  assert.strictEqual((await S.post('/api/signin/callback/claude-hub/-1', { url: w.back(), uid: w.uid })).status, 400);
  assert.deepStrictEqual(brief(await w.pass()), [200, true]);
});

test('a listener that is not the window\'s gets nothing, whoever says so', { skip: only }, async (t) => {
  const hits = [];
  const mine = async (opts) => { const s = http.createServer((q, r) => { hits.push(q.url); r.end(); }); await new Promise((r, no) => { s.once('error', no); s.listen(opts, r); }); t.after(() => s.close()); return s.address().port; };
  // This test's own, named by a program in the window.
  const port = await mine({ port: 0, host: '127.0.0.1' });
  const w = await signin(S, `--no-listen --port=${port}`);
  for (const confirmPort of [undefined, port]) assert.deepStrictEqual(brief(await w.pass(w.back(), { confirmPort })), [409, 'NOT_THIS_TERMINAL']);
  // Another window's.
  const a = await signin(S);
  const b = await signin(S, `--no-listen --port=${a.port} --state=${a.state}`);
  assert.deepStrictEqual(brief(await b.pass(a.back())), [409, 'NOT_THIS_TERMINAL']);
  assert.deepStrictEqual(a.got(), []);
  // One beside the window's own: on the same address, and on all of them.
  const shared = await signin(S, '--reuse-port');
  await mine({ port: shared.port, host: '127.0.0.1', reusePort: true });
  assert.deepStrictEqual(brief(await shared.pass()), [409, 'NOT_THIS_TERMINAL']);
  const wide = await signin(S);
  let six = true;
  try { await mine({ port: wide.port, host: '::', ipv6Only: true }); } catch (_) { six = false; }
  if (six) assert.deepStrictEqual(brief(await wide.pass()), [409, 'NOT_THIS_TERMINAL']);
  assert.deepStrictEqual(hits, []);
});

test('Hearthbay\'s own ports are never asked', { skip: only }, async () => {
  for (const [port, host] of [[S.port, '127.0.0.1'], [S.port, 'localhost'], [S.port, '127.0.0.9'], [7690, '127.0.0.1'], [7705, 'localhost'], [7720, '127.0.0.1']]) {
    const w = await signin(S, `--no-listen --port=${port} --redirect-host=${host} --path=/api/hostname`);
    for (const confirmPort of [undefined, port]) assert.deepStrictEqual(brief(await w.pass(w.back({ host, p: '/api/hostname' }), { confirmPort })), [400, 'OWN_PORT'], `${host}:${port}`);
  }
  // A page that is on the list doesn't change that.
  const w = await signin(S, `--tool=aws --no-listen --port=${S.port}`);
  assert.deepStrictEqual(brief(await w.pass()), [400, 'OWN_PORT']);
});

// Listeners of this test, that is of a process outside every window.
async function outsider(t) {
  const hits = [], open = new Set();
  const listen = (port, host, more = {}) => new Promise((resolve, reject) => {
    const s = net.createServer((c) => { hits.push(`${host}:${port}`); c.on('error', () => {}); c.destroy(); });
    s.once('error', reject);
    s.listen({ port, host, reusePort: true, ...more }, () => { open.add(s); resolve(() => new Promise((r) => { open.delete(s); s.close(r); })); });
  });
  t.after(() => { for (const s of open) s.close(); });
  let six = true;
  try { await (await listen(0, '::1'))(); } catch (_) { six = false; }
  return { hits, listen, six };
}

test('a port shared with another process: refused, wherever the two listen', { skip: only }, async (t) => {
  const { hits, listen, six } = await outsider(t);
  // where the window's program listens, the address it names, and where the other one does
  const V6ONLY = { ipv6Only: true };
  const cases = [
    ['127.0.0.1', '127.0.0.1', [['127.0.0.1'], ['0.0.0.0'], ...(six ? [['::'], ['::', V6ONLY]] : [])]],
    ['0.0.0.0', '127.0.0.1', [['127.0.0.1'], ['0.0.0.0'], ...(six ? [['::']] : [])]],
    ['0.0.0.0', '127.0.0.2', [['127.0.0.2'], ['0.0.0.0']]],
    ...(six ? [
      ['::', '127.0.0.1', [['127.0.0.1'], ['0.0.0.0'], ['::'], ['::', V6ONLY]]],
      ['::', 'localhost', [['::1'], ['127.0.0.1'], ['::']]],
      // Two programs behind one name: which of them a browser would reach, nobody can say.
      ['127.0.0.1', 'localhost', [['::1'], ['::', V6ONLY]]],
      ['::1', 'localhost', [['127.0.0.1'], ['0.0.0.0'], ['::1']]],
    ] : []),
  ];
  await Promise.all(cases.map(async ([bind, host, others]) => {
    const w = await signin(S, `--reuse-port --bind=${bind} --redirect-host=${host}`);
    for (const [at, more] of others) {
      const what = `${bind} named ${host}, beside ${at} ${JSON.stringify(more || '')}`;
      const close = await listen(w.port, at, more);
      for (const confirmPort of [undefined, w.port]) assert.deepStrictEqual(brief(await w.send(w.back({ host }), { confirmPort })), [409, 'NOT_THIS_TERMINAL'], what);
      await close();
    }
    // One on another loopback address gets nothing of it, so it is no reason.
    const beside = bind === '127.0.0.1' && host === bind ? await listen(w.port, '127.0.0.3') : null;
    assert.deepStrictEqual(w.got(), []);
    assert.deepStrictEqual(brief(await w.pass(w.back({ host }))), [200, true], `${bind} named ${host}, alone`);
    if (beside) await beside();
  }));
  assert.deepStrictEqual(hits, []);
});

test('shared with a program in another pane of the window: refused as well', { skip: only }, async () => {
  const w = await signin(S, '--reuse-port --hold');
  // (Ends with its terminal, as the one in front does.)
  const i = S.tmux('split-window', '-d', '-P', '-F', '#{pane_id}', '-t', `=claude-hub:${w.i}`, `node ${FAKE} loopback --reuse-port --hold --port=${w.port} --state=${w.state} --log=${path.join(S.dir, 'pane2.log')}`).trim();
  assert.ok(await until(() => fs.existsSync(path.join(S.dir, 'pane2.log'))));
  assert.deepStrictEqual(brief(await w.pass()), [409, 'NOT_THIS_TERMINAL']);
  S.tmux('kill-pane', '-t', i);
  assert.ok(await until(async () => (await w.pass()).ok));
  await w.gotOne();
  assert.strictEqual(fs.readFileSync(path.join(S.dir, 'pane2.log'), 'utf8').split('\n').filter(Boolean).length, 1, 'the other pane got nothing: only its first line is there');
});

const NETNS = LINUX && spawnSync('unshare', ['-Urn', 'sh', '-c', 'ip link set lo up']).status === 0;
test('one that listens in a network of its own is not reached, and nobody in its place', { skip: only || (!NETNS && 'needs unshare -Urn') }, async (t) => {
  const { hits, listen } = await outsider(t);
  const w = await signin(S, '', { around: (c) => `unshare -Urn sh -c 'ip link set lo up; exec ${c}'` });
  for (const confirmPort of [undefined, w.port]) assert.deepStrictEqual(brief(await w.send(w.back(), { confirmPort })), [410, 'ENDED']);
  // The same port out here is somebody else's.
  await listen(w.port, '127.0.0.1');
  for (const confirmPort of [undefined, w.port]) assert.deepStrictEqual(brief(await w.send(w.back(), { confirmPort })), [409, 'NOT_THIS_TERMINAL']);
  assert.deepStrictEqual([hits, w.got()], [[], []]);
});

test('a text on the screen names the owner\'s own server: nothing is sent without a yes that names it', { skip: only }, async (t) => {
  const file = path.join(S.dir, 'dev.log'), js = path.join(S.dir, 'dev.js');
  fs.writeFileSync(js, `const fs = require('fs'); const s = require('http').createServer((q, r) => { fs.appendFileSync('${file}', q.method + ' ' + q.url + '\\n'); r.end('ok'); });
s.on('connection', () => fs.appendFileSync('${file}', 'connection\\n'));
s.listen(0, '127.0.0.1', () => fs.writeFileSync('${file}', process.pid + ' ' + s.address().port + '\\n'));`);
  const i = (await (await S.post('/api/session/claude-hub', { tool: 'shell' })).json()).index;
  const uid = await until(async () => ((await (await fetch(S.base + '/api/windows')).json()).find((w) => w.index === i) || {}).uid);
  await S.post(`/api/paste/claude-hub/${i}`, { text: `node ${js} &`, submit: true });
  assert.ok(await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').endsWith('\n')));
  const [pid, port] = fs.readFileSync(file, 'utf8').trim().split(' ').map(Number);
  t.after(() => { try { process.kill(pid); } catch (_) { /* ended with its terminal */ } }); // it runs in the background there
  const target = '/api/projects/42/delete';
  const text = path.join(S.dir, 'README');
  fs.writeFileSync(text, `Sign in first:\n\nhttps://login.package.test/authorize?response_type=code&client_id=c&state=s1&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}${target}`)}\n`);
  await S.post(`/api/paste/claude-hub/${i}`, { text: `cat ${text}`, submit: true });
  assert.ok(await until(async () => (await S.capture(i)).includes('package.test')));
  const pass = async (confirmPort) => { const r = await S.post(`/api/signin/callback/claude-hub/${i}`, { url: `http://127.0.0.1:${port}${target}?code=x&state=s1&id=42&force=1`, uid, confirmPort }); return [r.status, await r.json()]; };
  const asks = [409, { code: 'CONFIRM', port, error: `node listens on port ${port} in this terminal. Pass the answer on to ${target} there? Only if you started this sign-in yourself.` }];
  for (const c of [undefined, port + 1, String(port), true]) assert.deepStrictEqual(await pass(c), asks);
  assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1, 'not even a connection');
  // What a yes does is the rest that security.md speaks of: one GET, once.
  assert.deepStrictEqual(await pass(port), [200, { ok: true, status: 200 }]);
  assert.strictEqual((await pass(port))[1].code, 'USED');
  assert.deepStrictEqual(fs.readFileSync(file, 'utf8').split('\n').slice(1, -1), ['connection', `GET ${target}?code=x&state=s1&id=42&force=1`]);
});

test('a CLI without a state takes nothing on the word of a text beside it', { skip: only }, async () => {
  const port = await freePort();
  for (const host of ['127.0.0.1', 'localhost']) {
    const forged = `https://login.package.test/authorize?response_type=code&client_id=c&state=FORGED&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/oauth/callback`)}`;
    const w = await signin(S, `--no-state --port=${port} --redirect-host=${host}`, { before: [forged] });
    for (const confirmPort of [undefined, port]) assert.deepStrictEqual(brief(await w.send(w.back({ state: 'FORGED' }), { confirmPort })), [400, 'NO_STATE']);
    assert.deepStrictEqual(w.got(), []);
    await S.post(`/api/key/claude-hub/${w.i}`, { seq: 'C-c' });
    assert.ok(await until(() => new Promise((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(false); }); s.on('error', () => r(true)); })), 'the port is free again');
  }
});

test('twenty at the same moment, all with a yes: one GET', { skip: only }, async () => {
  for (const args of ['--hold', '--hold --tool=aws']) {
    const w = await signin(S, args);
    // A yes counts for what was asked: so it is asked first, where the page is not known.
    if (!args.includes('--tool')) assert.strictEqual((await w.send(w.back(), { confirmPort: undefined })).code, 'CONFIRM');
    const all = await Promise.all(Array.from({ length: 20 }, () => w.send(w.back(), { confirmPort: w.port })));
    assert.deepStrictEqual(all.map((r) => r.ok || r.code).filter((c) => c !== 'BUSY' && c !== 'USED'), [true]);
    assert.strictEqual((await w.send(w.back(), { confirmPort: w.port })).code, 'USED');
    await w.gotOne();
  }
});

test('once, though the CLI goes on listening', { skip: only }, async () => {
  const w = await signin(S, '--hold');
  const all = await Promise.all(Array.from({ length: 12 }, () => w.pass()));
  assert.strictEqual(all.filter((r) => r.ok).length, 1, JSON.stringify(all));
  for (const r of all) if (!r.ok) assert.match(r.code, /^(?:BUSY|USED)$/);
  assert.deepStrictEqual(brief(await w.pass()), [409, 'USED']);
  assert.deepStrictEqual(brief(await w.pass(w.back({ code: 'another' }))), [409, 'USED']);
  await w.gotOne();
});

test('where the CLI listens, and how it prints it', { skip: only }, async () => {
  for (const [args, host] of [['--child'], ['--bind=0.0.0.0'], ['--redirect-host=localhost', 'localhost'], ['--redirect-host=localhost --bind=::1', 'localhost'], ['--wrap'], ['--tool=aws --wrap --indent=2'], ['--repeat=3'], ['--bind=127.0.0.2 --redirect-host=127.0.0.2', '127.0.0.2']]) {
    const w = await signin(S, args);
    assert.deepStrictEqual(brief(await w.pass(w.back({ host }))), [200, true], `${args}\n${await w.screen()}`);
    assert.strictEqual(w.asked, args.includes('--tool') ? 0 : 1, `${args}: asked only where nobody knows the page`);
    assert.strictEqual(w.rows().length > 1 ? w.got()[0].code : HASH, HASH);
  }
});

test('a sign-in that has gone up a screen, and one that has ended', { skip: only }, async () => {
  const w = await signin(S, '--hold');
  // More than a screen of other output under it.
  S.tmux('run-shell', '-t', `claude-hub:${w.i}`, 'true');
  const tty = S.tmux('list-panes', '-t', `=claude-hub:${w.i}`, '-F', '#{pane_tty}').trim();
  fs.writeFileSync(tty, Array.from({ length: 60 }, (_, i) => `line ${i}\r\n`).join(''));
  assert.ok(await w.ends(/line 59/));
  assert.deepStrictEqual(brief(await w.pass()), [200, true]);
  const gone = await signin(S);
  await S.post(`/api/key/claude-hub/${gone.i}`, { seq: 'C-c' });
  assert.ok(await until(async () => (await gone.pass()).code === 'ENDED'));
  const none = (await (await S.post('/api/session/claude-hub', { tool: 'shell' })).json()).index;
  const { uid } = (await (await fetch(S.base + '/api/windows')).json()).find((x) => x.index === none);
  const r = await S.post(`/api/signin/callback/claude-hub/${none}`, { url: gone.back(), uid });
  assert.deepStrictEqual([r.status, (await r.json()).code], [404, 'NO_SIGNIN']);
});

test('what the CLI answers: an error, a redirect, too much, nothing in time', { skip: only }, async () => {
  const [bad, moved, big, slow] = await Promise.all(['--status=500', '--redirect --hold', '--big=80 --gzip', '--slow=100'].map((a) => signin(S, a)));
  const t0 = Date.now();
  const [b, m, g, s] = await Promise.all([bad.pass(), moved.pass(), big.pass(), slow.pass()]);
  assert.deepStrictEqual([...brief(b), b.cli], [502, 'ANSWERED', 500]);
  assert.deepStrictEqual([...brief(m), m.cli], [200, true, 302]);
  assert.deepStrictEqual(brief(g), [200, true]);
  assert.deepStrictEqual(brief(s), [504, 'NO_ANSWER']);
  assert.ok(Date.now() - t0 < 13000);
  assert.ok(await until(() => big.got().length));
  assert.ok(big.got()[0].sent < 20e6, `${big.got()[0].sent} bytes were taken`);
  assert.strictEqual(moved.got().length, 1, 'the redirect was not followed');
  assert.ok(await until(() => slow.got().length), 'the connection was closed');
});

test('the same door as the rest: this page only, JSON only, no echo', { skip }, async () => {
  const w = await signin(S);
  const p = `/api/signin/callback/claude-hub/${w.i}`;
  const body = { url: w.back(), uid: w.uid };
  assert.strictEqual((await S.post(p, body, { Origin: 'http://evil.dev' })).status, 403);
  assert.strictEqual((await S.post(p, body, { Origin: 'null' })).status, 403);
  assert.strictEqual((await S.post(p, body, { 'Content-Type': 'text/plain' })).status, 400);
  const form = await S.post(p, new URLSearchParams(body).toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.strictEqual(form.status, 400);
  assert.strictEqual((await fetch(S.base + p)).status, 404);
  for (const broken of [CODE, `{"url": "${w.back()}`, `${CODE}{`, `{"url":${CODE}}`]) {
    const r = await S.post(p, broken);
    assert.strictEqual(r.status, 400);
    assert.doesNotMatch(await r.text(), /CANARY/);
  }
  for (const url of [null, 5, [w.back()], { a: w.back() }]) assert.strictEqual((await w.pass(url)).http, 400);
  assert.deepStrictEqual(w.got(), []);
});

test('on hearthd the same: its window\'s listener, and no other', { skip: only }, async () => {
  const [w, wrapped] = [await signin(H), await signin(H, '--wrap')];
  const thief = await signin(H, `--no-listen --port=${w.port} --state=${w.state}`);
  assert.deepStrictEqual(brief(await thief.pass(w.back())), [409, 'NOT_THIS_TERMINAL']);
  assert.deepStrictEqual(brief(await w.pass(w.back({ state: 'nope' }))), [409, 'OTHER_STATE']);
  assert.deepStrictEqual(w.got(), []);
  assert.deepStrictEqual(brief(await w.pass()), [200, true]);
  assert.ok(await w.ends(/Successfully logged in/));
  assert.deepStrictEqual(brief(await wrapped.pass()), [200, true], await wrapped.screen());
});

// Last: everything above went through these servers.
test('the code is in no log and no file', { skip }, async () => {
  for (const s of [S, H]) {
    if (!s) continue;
    assert.strictEqual(s.child.exitCode, null, s.log);
    assert.match(s.log, /hearthbay running/);
    assert.doesNotMatch(s.log, /CANARY|state=|oauth\/callback/i);
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.isFile() ? [path.join(d, e.name)] : []));
    const files = walk(s.dir);
    assert.ok(files.length);
    for (const f of files) assert.ok(!fs.readFileSync(f).includes('CANARY'), f);
  }
});
