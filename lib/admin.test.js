// Administrator terminals: the passphrase guard, the guarded upteld, and the
// server's gate in front of it. The elevation itself (a Scheduled Task with
// RunLevel Highest) needs Windows; here the same daemon runs unelevated, with
// the paths pointed at a temp folder (UPTELIER_ADMIN_DIR).

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Guard, hashPassphrase, FREE_TRIES } = require('./upteld/guard');
const { namesAdmin, cookieOf, withAdmin, ADMIN_SESSION } = require('./admin-backend');
const { taskCommand, adminPaths, removeFiles } = require('./upteld/admin');

const REPO = path.resolve(__dirname, '..');
const PASS = 'correct horse 9';
// (.native: Windows may name the temporary folder by its short name, RUNNER~1.)
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-admin-')));
const base = `adm-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const ns = `${base}-admin`;
const adminDir = path.join(dir, 'admin');
const adminState = path.join(adminDir, 'state');
const kids = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(60); }
}
function run(args, env) {
  const p = spawn(process.execPath, args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env }, windowsHide: true });
  p.log = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.log += d; });
  kids.push(p);
  return p;
}
function daemon(name, state, extra = []) {
  return run([path.join(__dirname, 'upteld', 'upteld.js'), `--ns=${name}`, `--state-dir=${state}`, `--parent-pid=${process.pid}`, ...extra], { SHELL: process.env.SHELL || '/bin/sh' });
}
test.after(async () => {
  // Through the daemon first, so that it ends its shells: on Windows one whose
  // daemon is just cut off can stay, and keep `dir` in use for good.
  const { connect } = require('./upteld/client');
  for (const [name, stateDir] of [[ns, adminState], [base, path.join(dir, 'state')]]) {
    try {
      const c = await connect({ ns: name, stateDir, autostart: false });
      if (c.has('guard')) await c.unlock(PASS);
      const exited = new Promise((r) => c.once('close', r));
      await c.shutdown();
      await Promise.race([exited, sleep(5000)]);
      c.close();
    } catch (_) { /* never started */ }
  }
  for (const p of kids) { if (p.exitCode === null) { const gone = new Promise((r) => p.once('exit', r)); p.kill(); await Promise.race([gone, sleep(4000)]); } }
  // A busy Windows takes seconds to let go of the folder of a shell that has just ended.
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
});

test('uninstalling one of two leaves the other its passphrase', async () => {
  const env = { UPTELIER_ADMIN_DIR: path.join(dir, 'two') };
  const [a, b] = ['one', 'two'].map((n) => adminPaths({ ns: n, env }));
  fs.mkdirSync(a.stateDir, { recursive: true });
  for (const f of [a.token, b.token, a.passphrase]) fs.writeFileSync(f, 'x');
  await removeFiles(a);
  assert.deepStrictEqual([a.token, b.token, b.passphrase].map((f) => fs.existsSync(f)), [false, true, true]);
  await removeFiles(b);
  assert.ok(!fs.existsSync(b.root));
});

test('guard: the right passphrase opens it, wrong ones are slowed down, idling closes it', async () => {
  const file = path.join(dir, 'g.json');
  await assert.rejects(hashPassphrase('short'), { code: 'EWEAK' });
  fs.writeFileSync(file, await hashPassphrase(PASS));
  assert.ok(!fs.readFileSync(file, 'utf8').includes(PASS));
  let now = 1e6;
  const g = new Guard({ file, idleMs: 1000, now: () => now });
  const grant = await g.unlock(PASS);
  assert.ok(g.valid(grant) && !g.locked);
  assert.ok(!g.valid('x') && !g.valid(undefined));
  now += 900; g.touch(grant); now += 900;
  assert.ok(g.valid(grant), 'typing keeps it open');
  now += 1001;
  assert.ok(!g.valid(grant) && g.locked, 'idle');
  for (let i = 0; i < FREE_TRIES; i++) await assert.rejects(g.unlock(`wrong${i}`), { code: 'EBADPASS' });
  await assert.rejects(g.unlock(PASS), { code: 'EWAIT' }, 'even the right one waits');
  now += 5 * 60 * 1000;
  assert.ok(await g.unlock(PASS));
  const two = await Promise.allSettled([g.unlock('nope'), g.unlock('nope2')]);
  assert.deepStrictEqual(two.map((r) => r.reason.code).sort(), ['EBADPASS', 'EWAIT'], 'no parallel guessing');
  fs.writeFileSync(file, '{}');
  await assert.rejects(g.unlock(PASS), { code: 'ENOPASS' });
});

test('the task runs copies under Program Files, without NODE_OPTIONS or cmd AutoRun', () => {
  const c = taskCommand({ dir: 'C:\\Program Files\\Uptelier\\Admin\\u\\upteld\\1', stateDir: 'C:\\Program Files\\Uptelier\\Admin\\u\\state', ns: 'default-admin', passphrase: 'C:\\Program Files\\Uptelier\\Admin\\u\\state\\passphrase.json' }, { SystemRoot: 'C:\\Windows' });
  assert.strictEqual(c.exe, 'C:\\Windows\\System32\\cmd.exe');
  assert.strictEqual(c.args, '/d /s /c "set "NODE_OPTIONS=" & set "NODE_PATH=" & "C:\\Program Files\\Uptelier\\Admin\\u\\upteld\\1\\node.exe" "C:\\Program Files\\Uptelier\\Admin\\u\\upteld\\1\\lib\\upteld\\upteld.js" --ns=default-admin "--state-dir=C:\\Program Files\\Uptelier\\Admin\\u\\state" "--guard=C:\\Program Files\\Uptelier\\Admin\\u\\state\\passphrase.json" --open-pipe=1"');
  assert.throws(() => taskCommand({ dir: 'C:\\a"b', stateDir: 'x', ns: 'n', passphrase: 'p' }), /cannot use this path/);
});

test('requests that name the administrator session are recognised however they are written', () => {
  for (const u of [`/api/capture/${ADMIN_SESSION}/0`, `/api/files/${ADMIN_SESSION}/0/raw?path=x`, '/api/capture/%61dministrator/0', `/x?session=${ADMIN_SESSION}`, `/x?target=${ADMIN_SESSION}:1`, `/api/session/${ADMIN_SESSION}/..`, `/api/x/${ADMIN_SESSION}/%2e%2e/y`]) {
    assert.ok(namesAdmin(u), u);
  }
  assert.ok(namesAdmin('/api/x', { target: `${ADMIN_SESSION}:0` }));
  for (const u of ['/api/windows', '/api/elevated', '/api/files/hub/0/raw?path=administrator', '/%zz']) assert.ok(!namesAdmin(u), u);
  assert.strictEqual(cookieOf({ headers: { cookie: `a=1; hb_admin=${'a'.repeat(64)}; b=2` } }), 'a'.repeat(64));
  assert.strictEqual(cookieOf({ headers: { cookie: `xhb_admin=${'a'.repeat(64)}` } }), null);
});

test('withAdmin sends only the administrator session to the elevated daemon', async () => {
  const calls = [];
  const mk = (n) => new Proxy({ localScrollback: true, ns: n }, {
    get: (t, k) => (k in t ? t[k] : (...a) => { calls.push([n, k, a[0]]); return ['listWindows', 'listPanes'].includes(k) ? [{ session: n }] : n; }),
  });
  const engine = mk('engine');
  const b = withAdmin(engine, { backend: mk('admin'), grant: null });
  assert.strictEqual(b.localScrollback, true);
  assert.strictEqual(b.sendKeys('hub:0', 'x'), 'engine');
  assert.strictEqual(b.sendKeys(`${ADMIN_SESSION}:0`, 'x'), 'admin');
  assert.strictEqual(b.spawnAttach(ADMIN_SESSION, 0), 'admin');
  assert.deepStrictEqual(await b.listWindows(['hub', ADMIN_SESSION]), [{ session: 'engine' }, { session: 'admin', admin: true, locked: true }]);
  // An engine may answer at once or later.
  const later = withAdmin({ listPanes: async () => [{ session: 'tmux' }] }, { backend: { listPanes: () => [{ session: ADMIN_SESSION }] } });
  assert.deepStrictEqual(await later.listPanes(), [{ session: 'tmux' }, { session: ADMIN_SESSION }]);
  assert.deepStrictEqual(calls.filter((c) => c[1] === 'listWindows').map((c) => c[2]), [['hub'], [ADMIN_SESSION]]);
});

// PowerShell can take seconds to say anything, and the guard locks meanwhile.
const IDLE = process.platform === 'win32' ? 15000 : 2500;
test('a guarded upteld gives nothing away without a grant', async () => {
  fs.mkdirSync(adminState, { recursive: true });
  const file = path.join(adminState, 'passphrase.json');
  fs.writeFileSync(file, await hashPassphrase(PASS));
  daemon(ns, adminState, [`--guard=${file}`, `--guard-idle-ms=${IDLE}`]);
  const { connect } = require('./upteld/client');
  const c = await waitFor(() => connect({ ns, stateDir: adminState, autostart: false }).catch(() => null));
  assert.ok(c && c.has('guard'));
  for (const go of [() => c.newWindow({ session: 'x' }), () => c.screen('x:0'), () => c.input('x:0', 'id\r'), () => c.attach('x:0'), () => c.kill('x:0'), () => c.log('x:0'), () => c.shutdown()]) {
    await assert.rejects(go(), { code: 'ELOCKED' });
  }
  await assert.rejects(c.request('grant', { grant: 'a'.repeat(64) }), { code: 'ELOCKED' });
  await assert.rejects(c.unlock('not it at all'), { code: 'EBADPASS' });
  const { grant } = await c.unlock(PASS);
  const { target } = await c.newWindow({ session: 'x', name: 'secret-name', cwd: dir });
  const d = await connect({ ns, stateDir: adminState, autostart: false, grant });
  await d.attach(target, { cols: 80, rows: 24 });
  const other = await connect({ ns, stateDir: adminState, autostart: false });
  const [seen] = await other.ls();
  assert.deepStrictEqual([seen.cwd, seen.title, seen.cmd], ['', '', ''], 'a locked client sees no paths or titles');
  let out = '';
  d.on('data', (b) => { out += b; });
  const lockedEv = new Promise((r) => d.once('locked', r));
  d.write('echo typed-$((40+2))\r');
  assert.ok(await waitFor(() => (process.platform === 'win32' ? out.length : /typed-42/.test(out)), IDLE), out);
  await Promise.race([lockedEv, sleep(IDLE + 10000).then(() => { throw new Error('never locked'); })]);
  out = '';
  d.write('echo after\r');
  await sleep(300);
  assert.strictEqual(out, '', 'typing after the lock goes nowhere');
  await assert.rejects(c.screen(target), { code: 'ELOCKED' });
  await c.unlock(PASS);
  await c.kill(target);
  for (const x of [c, d, other]) x.close();
});

test('server: administrator terminals are shut per browser, WebSocket included', async () => {
  daemon(base, path.join(dir, 'state'));
  const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const srv = run([path.join(REPO, 'server.js')], {
    UPTELIER_PORT: String(port), UPTELIER_HOST: '127.0.0.1', UPTELIER_ENGINE: 'native', UPTELIER_UPTELD_NS: base,
    UPTELD_STATE_DIR: path.join(dir, 'state'), UPTELD_NO_AUTOSTART: '1', UPTELIER_ADMIN_DIR: adminDir, TMUX_SESSIONS: 'hub',
    UPTELIER_SESSION_CWD: dir, UPLOAD_DIR: path.join(dir, 'up'), PUSH_ENABLED: '0', UPTELIER_TMUX_MIRROR: '0', HOME: dir,
  });
  const url = `http://127.0.0.1:${port}`;
  const call = async (p, { cookie, ...o } = {}) => {
    const r = await fetch(url + p, { ...o, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) } });
    return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], raw: r.headers.get('set-cookie'), body: await r.json().catch(() => null) };
  };
  const post = (p, body, cookie) => call(p, { method: 'POST', body: JSON.stringify(body), cookie });
  assert.ok(await waitFor(() => fetch(`${url}/api/hostname`).then((r) => r.ok, () => false), 20000), srv.log);
  assert.deepStrictEqual((await call('/api/elevated')).body, { available: true, running: true, unlocked: false, session: ADMIN_SESSION });
  const make = (cookie) => post(`/api/session/${ADMIN_SESSION}`, { name: 'root', tool: 'shell' }, cookie);
  assert.strictEqual((await make()).status, 423);
  assert.strictEqual((await post('/api/elevated/unlock', { passphrase: 'wrong one!' })).status, 401);
  const ok = await post('/api/elevated/unlock', { passphrase: PASS });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.match(ok.raw, /HttpOnly; SameSite=Strict/);
  const made = await make(ok.cookie);
  assert.strictEqual(made.status, 200, JSON.stringify(made.body));
  // The phone that unlocked sees it; another device sees only that it exists.
  const list = async (cookie) => (await call('/api/windows', { cookie })).body.find((w) => w.session === ADMIN_SESSION);
  assert.deepStrictEqual([(await list(ok.cookie)).locked, (await list(ok.cookie)).path], [false, dir]);
  assert.deepStrictEqual([(await list()).locked, (await list()).path], [true, '']);
  const named = ({ topic, topicSource, project }) => ({ topic, topicSource, project });
  assert.deepStrictEqual(named(await list()), { topic: '', topicSource: '', project: null });
  assert.deepStrictEqual(named(await list(ok.cookie)), { topic: '', topicSource: '', project: { key: dir, name: path.basename(dir), sub: '' } });
  assert.ok(!('termTitle' in await list()) && !('termTitle' in await list(ok.cookie)));
  const i = made.body.index;
  for (const p of [`/api/capture/${ADMIN_SESSION}/${i}`, `/api/files/${ADMIN_SESSION}/${i}`]) assert.strictEqual((await call(p)).status, 423, p);
  assert.strictEqual((await post(`/api/paste/${ADMIN_SESSION}/${i}`, { text: 'id' })).status, 423);
  for (const p of ['resolve', 'outside']) assert.strictEqual((await post(`/api/${p}/${ADMIN_SESSION}/${i}`, { path: '/etc/hosts', paths: ['/etc/hosts'] })).status, 423, p);
  const WebSocket = require('ws');
  const ws = (cookie) => new Promise((res) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws/term/${ADMIN_SESSION}/${i}?cols=80&rows=24`, cookie ? { headers: { cookie } } : {});
    s.once('open', () => res(s)); s.once('error', (e) => res(e.message));
  });
  assert.match(String(await ws()), /423/);
  assert.match(String(await ws(`hb_admin=${'0'.repeat(64)}`)), /423/);
  const s = await ws(ok.cookie);
  assert.strictEqual(typeof s, 'object');
  const closed = new Promise((r) => s.once('close', r));
  await post('/api/elevated/lock', {}, ok.cookie);
  assert.ok(await Promise.race([closed.then(() => true), sleep(5000)]), 'locking closes open terminals');
  assert.strictEqual((await make(ok.cookie)).status, 423);
  // Ordinary terminals are unaffected throughout.
  assert.strictEqual((await post('/api/session/hub', { name: 'plain', tool: 'shell' })).status, 200);
});
