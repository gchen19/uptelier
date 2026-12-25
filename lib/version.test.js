'use strict';
// Which version a copy is, who is told, and the update's check that the new one
// is what answers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const { readCommit, commitDate, tilde, HEADER } = require('./version');
const { fromThisMachine } = require('./netguard');
const { endTmux } = require('../scripts/lib/end-tmux');

const REPO = path.join(__dirname, '..');
const tmp = (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-version-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return d;
};
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function repo(dir) {
  fs.mkdirSync(dir);
  git(dir, 'init', '-q'); git(dir, 'checkout', '-q', '-b', 'feat/ui');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'one');
  return git(dir, 'rev-parse', 'HEAD');
}

test('the commit and branch of a folder, as git has them', async (t) => {
  const d = tmp(t), a = path.join(d, 'a copy');
  const one = repo(a);
  assert.deepStrictEqual(readCommit(a), { commit: one, branch: 'feat/ui' });
  git(a, 'worktree', 'add', '-q', '-b', 'side', path.join(d, 'side'));
  git(path.join(d, 'side'), 'commit', '-q', '--allow-empty', '-m', 'two');
  const two = git(path.join(d, 'side'), 'rev-parse', 'HEAD');
  assert.deepStrictEqual(readCommit(path.join(d, 'side')), { commit: two, branch: 'side' });
  git(a, 'pack-refs', '--all');
  assert.deepStrictEqual(readCommit(a), { commit: one, branch: 'feat/ui' }, 'packed');
  assert.deepStrictEqual(readCommit(path.join(d, 'side')), { commit: two, branch: 'side' }, 'packed, in a worktree');
  git(a, 'checkout', '-q', '--detach');
  assert.deepStrictEqual(readCommit(a), { commit: one, branch: null });
  assert.strictEqual(Date.parse(await commitDate(a, one)), Date.parse(git(a, 'log', '-1', '--format=%cI')));
});

test('a folder without git has no version', async (t) => {
  const d = tmp(t);
  assert.deepStrictEqual(readCommit(d), { commit: null, branch: null });
  assert.strictEqual(await commitDate(d, null), null);
  assert.strictEqual(await commitDate(d, 'a'.repeat(40)), null);
});

test('a folder in the home folder is written with ~', () => {
  const home = path.resolve('/home/me');
  assert.strictEqual(tilde(path.join(home, 'dev', 'hb'), home), path.join('~', 'dev', 'hb'));
  assert.strictEqual(tilde(path.resolve('/srv/hb'), home), path.resolve('/srv/hb'));
  assert.strictEqual(tilde(path.resolve('/home/me2'), home), path.resolve('/home/me2'));
});

test('only a request made on this machine is told the version unasked', () => {
  const from = (remoteAddress, headers) => fromThisMachine({ socket: { remoteAddress }, headers: { host: 'localhost:7682', ...headers } });
  assert.ok(from('127.0.0.1', {}));
  assert.ok(from('::ffff:127.0.0.1', { host: '127.0.0.1:7682' }));
  assert.ok(from('::1', { host: '[::1]:7682' }));
  assert.ok(!from('100.64.0.7', {}), 'another device');
  assert.ok(!from('127.0.0.1', { 'x-forwarded-for': '100.64.0.7' }), 'through tailscale serve');
  assert.ok(!from('127.0.0.1', { 'tailscale-user-login': 'a@example.com' }));
  assert.ok(!from('127.0.0.1', { host: 'evil.example' }), 'a rebound name');
});

// -> { code, out } of the check on a folder that is on `commit`.
const check = (dir, port) => new Promise((resolve) => {
  execFile(process.execPath, [path.join(REPO, 'scripts', 'check-serving.js'), dir, `--port=${port}`, '--timeout=1'], { encoding: 'utf8' }, (e, out, err) => resolve({ code: e ? e.code : 0, out: out + err }));
});
const folder = (t, commit) => {
  const d = tmp(t);
  if (commit) { fs.mkdirSync(path.join(d, '.git')); fs.writeFileSync(path.join(d, '.git', 'HEAD'), `${commit}\n`); }
  return d;
};
const NEW = 'a'.repeat(40), OLD = 'b'.repeat(40);

test('the check of an update: only the new version will do', async (t) => {
  let now = { code: 403, version: NEW };
  const srv = http.createServer((q, r) => { r.writeHead(now.code, now.version ? { [HEADER]: now.version } : {}); r.end('x'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  t.after(() => srv.close());
  const dir = folder(t, NEW);
  for (const code of [200, 403]) {
    now = { code, version: NEW };
    const r = await check(dir, port);
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`HTTP ${code}\\), version aaaaaaa`));
  }
  now = { code: 403, version: OLD };
  let r = await check(dir, port);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /answered by version bbbbbbb.*not by aaaaaaa/);
  now = { code: 200, version: null };
  r = await check(dir, port);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /names no version/);
  now = { code: 500, version: NEW };
  r = await check(dir, port);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /HTTP 500/);
  now = { code: 200, version: null };
  assert.strictEqual((await check(folder(t, ''), port)).code, 0, 'no git: that it answers is all there is to know');
  // Up a moment later, as after a restart.
  now = { code: 403, version: OLD };
  setTimeout(() => { now = { code: 403, version: NEW }; }, 500);
  assert.strictEqual((await check(dir, port)).code, 0);
});

test('nothing answers', async (t) => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  const r = await check(folder(t, NEW), port);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /nothing answers/);
});

const noTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return false; } catch (_) { return 'no tmux'; } })();
test('the real server, which turns the check away without an identity', { skip: process.platform === 'win32' ? 'needs its own daemon there' : noTmux }, async (t) => {
  let end = null;
  t.after(() => end && end());
  const dir = tmp(t);
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const n = s.address().port; s.close(() => r(n)); }); });
  const env = { ...process.env, HOME: dir, TMUX_TMPDIR: dir, UPLOAD_DIR: path.join(dir, 'u'), HEARTHBAY_AGENT_SESSIONS_DIR: path.join(dir, 'a'), HEARTHBAY_ENGINE: 'tmux', HEARTHBAY_HOST: '', HEARTHBAY_PORT: String(port), PUSH_ENABLED: '0', HEARTHBAY_ALLOWED_HOSTS: '', HEARTHBAY_PUBLIC_URL: '', HEARTHBAY_REQUIRE_TS_USER: 'me@example.com' };
  delete env.TMUX; delete env.TMUX_PANE;
  const child = spawn(process.execPath, [path.join(REPO, 'server.js')], { env, stdio: 'ignore' });
  const ended = new Promise((r) => child.once('exit', r));
  // Before the folder goes (these run in the order they were made).
  end = async () => { child.kill(); await ended; endTmux(env); };
  const { commit } = readCommit(REPO);
  const ask = (p, headers = {}) => fetch(`http://127.0.0.1:${port}${p}`, { headers });
  for (let i = 0; i < 75; i++) { if (await ask('/').catch(() => null)) break; await new Promise((r) => setTimeout(r, 200)); }
  const no = await ask('/');
  assert.strictEqual(no.status, 403);
  assert.strictEqual(no.headers.get(HEADER), commit);
  assert.strictEqual((await ask('/', { 'x-forwarded-for': '100.64.0.7' })).headers.get(HEADER), null);
  assert.strictEqual((await ask('/api/version')).status, 403);
  const mine = await ask('/api/version', { 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '100.64.0.7' });
  const v = await mine.json();
  assert.strictEqual(mine.status, 200);
  assert.deepStrictEqual([v.commit, v.port, v.machine], [commit, port, os.hostname()]);
  assert.ok(Date.now() - Date.parse(v.started) < 60000, v.started);
  if (commit) { const r = await check(REPO, port); assert.strictEqual(r.code, 0, r.out); }
});
