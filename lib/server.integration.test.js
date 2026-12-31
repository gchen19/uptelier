'use strict';
// The real server.js, on its own port, tmux socket, home and record folders:
// what only shows with a socket and a process behind it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { endTmux } = require('../scripts/lib/end-tmux');

const LINUX = process.platform === 'linux';
const skip = process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0 ? 'needs tmux' : false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(60)) { const v = await fn(); if (v) return v; }
  return null;
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

let S = null;
async function boot() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-srv-')));
  const home = path.join(dir, 'home');
  for (const d of ['home/proj', 't', 'u', 'a']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const port = await freePort();
  const env = {
    ...process.env, HOME: home, TMUX_TMPDIR: path.join(dir, 't'), UPLOAD_DIR: path.join(dir, 'u'), UPTELIER_AGENT_SESSIONS_DIR: path.join(dir, 'a'),
    UPTELIER_ENGINE: 'tmux', UPTELIER_HOST: '', UPTELIER_PORT: String(port), UPTELIER_SESSION_CWD: path.join(home, 'proj'),
    PUSH_ENABLED: '0', UPTELIER_STATUS_POLL_MS: '300', SHELL: '/bin/sh', TMUX_SESSIONS: 'claude-hub,gemini-hub',
    UPTELIER_ALLOWED_HOSTS: '', UPTELIER_PUBLIC_URL: '', UPTELIER_REQUIRE_TS_USER: '', FILEBROWSER_ENABLED: '1', FILEBROWSER_GIT: '1',
  };
  delete env.TMUX; delete env.TMUX_PANE;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const srv = { dir, home, port, env, child, log: '', base: `http://127.0.0.1:${port}` };
  child.stdout.on('data', (d) => { srv.log += d; });
  child.stderr.on('data', (d) => { srv.log += d; });
  srv.tmux = (...a) => execFileSync('tmux', a, { env, encoding: 'utf8' });
  srv.fds = (name) => fs.readdirSync(`/proc/${child.pid}/fd`).filter((f) => {
    try { return fs.readlinkSync(`/proc/${child.pid}/fd/${f}`).includes(name); } catch (_) { return false; }
  }).length;
  // A shell takes a moment to get to its folder: until then tmux names its own.
  srv.open = async (cwd, body = {}) => {
    const { index } = await (await srv.post('/api/session/claude-hub', { tool: 'shell', cwd, ...body })).json();
    const is = () => { try { return srv.tmux('display-message', '-p', '-t', `=claude-hub:${index}`, '#{pane_current_path}').trim(); } catch (_) { return ''; } };
    await until(() => is() === (cwd || env.UPTELIER_SESSION_CWD), 1500);
    return index;
  };
  srv.post = (p, body, headers = {}) => fetch(srv.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  srv.write = (rel, data) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  assert.ok(await until(() => fetch(srv.base + '/api/hostname').then((r) => r.ok, () => false), 15000), srv.log);
  return srv;
}
test.before(async () => { if (!skip) S = await boot(); });
test.after(async () => {
  if (!S) return;
  endTmux(S.env);
  S.child.kill('SIGTERM');
  await until(() => S.child.exitCode !== null || S.child.signalCode, 4000);
  fs.rmSync(S.dir, { recursive: true, force: true });
});
const alive = async () => {
  assert.strictEqual(S.child.exitCode, null, `the server died:\n${S.log}`);
  assert.strictEqual((await fetch(S.base + '/api/hostname')).status, 200);
};

// The server above runs without UPTELIER_HOST. There is no login, so its other
// addresses (LAN, Wi-Fi) must not answer at all.
test('without UPTELIER_HOST only this computer can connect', { skip }, async (t) => {
  assert.match(S.log, /Bind: 127\.0\.0\.1\n/);
  assert.match(S.log, /Only this computer can connect/);
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4');
  if (!lan) return t.skip('no other network address here');
  const reached = await new Promise((resolve) => {
    const s = net.connect({ port: S.port, host: lan.address, timeout: 3000 }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
  assert.strictEqual(reached, false, `answers on ${lan.address}`);
  await alive();
});

// Raw handshake -> the status line, or '' when the socket is just dropped.
function upgrade(p, headers = {}) {
  return new Promise((resolve) => {
    let got = '';
    const s = net.connect(S.port, '127.0.0.1', () => s.write([
      `GET ${p} HTTP/1.1`, 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      ...Object.entries({ Host: `127.0.0.1:${S.port}`, ...headers }).map(([k, v]) => `${k}: ${v}`), '', '',
    ].join('\r\n')));
    s.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n')) { resolve(got.split('\r\n')[0]); s.destroy(); } });
    s.on('error', () => resolve(got)); s.on('close', () => resolve(got.split('\r\n')[0]));
  });
}

test('a malformed WebSocket path is dropped and the server lives on', { skip }, async () => {
  for (const p of ['/ws/term/%E0%A4%A/0', '/ws/term/%/0', '/ws/term/__proto__/0', '//', '/term/99999999/ws']) {
    assert.ok(!/ 101 /.test(await upgrade(p)), p);
  }
  await alive();
});

test('terminals open only to the app\'s own page', { skip }, async () => {
  const i = await S.open();
  const ws = `/ws/term/claude-hub/${i}?cols=80&rows=24`;
  assert.match(await upgrade(ws), / 101 /, 'no Origin: a native client');
  assert.match(await upgrade(ws, { Origin: S.base }), / 101 /);
  assert.match(await upgrade(ws, { Host: `localhost:${S.port}`, Origin: `http://localhost:${S.port}` }), / 101 /);
  assert.match(await upgrade(ws, { Host: 'localhost', Origin: 'https://localhost', 'X-Forwarded-Proto': 'https' }), / 101 /, 'the shape tailscale serve sends');
  assert.match(await upgrade(ws, { Origin: 'http://127.0.0.1:3000' }), / 403 /);
  assert.match(await upgrade(ws, { Origin: 'null' }), / 403 /);
  const r = await S.post('/api/session/claude-hub', { tool: 'shell' }, { Origin: 'http://127.0.0.1:3000' });
  assert.strictEqual(r.status, 403);
  await alive();
});

test('only the app may frame the app', { skip }, async () => {
  for (const p of ['/', '/style.css', '/api/hostname']) {
    assert.match((await fetch(S.base + p)).headers.get('content-security-policy') || '', /frame-ancestors 'self'/, p);
  }
});

test('what runs in the app is named: no inline script, no eval but in the CAD worker', { skip }, async () => {
  const csp = async (p) => (await fetch(S.base + p)).headers.get('content-security-policy');
  for (const p of ['/', '/viewers/doc.js', '/viewers/cad-worker.js', '/preview-tab.html']) assert.doesNotMatch(await csp(p), /'unsafe-inline'/, p);
  assert.match(await csp('/'), /script-src 'self' 'wasm-unsafe-eval' 'unsafe-hashes' 'sha256-/);
  for (const p of ['/', '/viewers/doc.js']) assert.doesNotMatch(await csp(p), /'unsafe-eval'/, p);
  assert.match(await csp('/viewers/cad-worker.js'), /'unsafe-eval'/);
});

test('the page names its files by content, and hears its own version', { skip }, async () => {
  const r = await fetch(S.base + '/');
  const html = await r.text();
  const mine = /<meta name="uptelier-page" content="(\w+)">/.exec(html)[1];
  const css = /style\.css\?v=\w+/.exec(html)[0];
  assert.strictEqual((await fetch(`${S.base}/${css}`)).headers.get('cache-control'), 'public, max-age=2592000');
  assert.strictEqual((await fetch(`${S.base}/style.css?v=61`)).headers.get('cache-control'), 'public, max-age=0');
  for (const [, body] of [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]) {
    assert.ok(r.headers.get('content-security-policy').includes(crypto.createHash('sha256').update(body).digest('base64')), 'a script the policy refuses');
  }
  const heard = async (q) => {
    const stop = new AbortController();
    const res = await fetch(`${S.base}/api/reload-events${q}`, { signal: stop.signal });
    let text = '';
    for await (const c of res.body) { text += Buffer.from(c); if (text.includes(mine)) break; }
    stop.abort();
    return [...text.matchAll(/^data: (.*)$/gm)].map((m) => m[1]);
  };
  assert.deepStrictEqual(await heard(`?v=${mine}`), [mine]);
  // A page from before takes the first for its own: the second is another one.
  assert.deepStrictEqual(await heard(''), ['old', mine]);
});

test('/term leads only to a ttyd of this server', { skip }, async () => {
  const other = http.createServer((q, r) => r.end('OTHER PROGRAM'));
  for (let p = 7690; ; p++) {
    const ok = await new Promise((r) => { other.once('error', () => r(false)); other.listen(p, '127.0.0.1', () => r(true)); });
    if (ok || p > 7720) break;
  }
  try {
    const r = await fetch(`${S.base}/term/${other.address().port}/`);
    assert.strictEqual(r.status, 400);
    assert.doesNotMatch(await r.text(), /OTHER/);
  } finally { other.close(); }
});

test('a paste stays a paste: what it contains can\'t end it and run', { skip: skip || (!fs.existsSync('/bin/bash') && 'no bash') }, async () => {
  const i = await S.open(S.home);
  const ran = path.join(S.home, 'ran');
  // A shell that asks for bracketed paste; sh runs every line it gets anyway.
  await S.post(`/api/paste/claude-hub/${i}`, { text: 'exec bash --norc --noprofile', submit: true });
  assert.ok(await until(async () => /bash-[\d.]+\$\s*$/.test(await (await fetch(`${S.base}/api/capture/claude-hub/${i}`)).text()), 8000));
  const evil = `x\x1b[201~\ntouch ${ran}\n`;
  assert.strictEqual((await S.post(`/api/paste/claude-hub/${i}`, { text: evil })).status, 200);
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(!fs.existsSync(ran));
  assert.match(await (await fetch(`${S.base}/api/capture/claude-hub/${i}`)).text(), /x\[201~/, 'it was pasted');
});

// ---- files ------------------------------------------------------------------

// GET, body left unread. -> { res, req }
const start = (p, agent) => new Promise((resolve, reject) => {
  const req = http.get(S.base + p, { agent }, (res) => resolve({ res, req }));
  req.on('error', reject);
});
const drain = (res) => new Promise((resolve) => {
  let n = 0;
  res.on('data', (d) => { n += d.length; });
  res.on('end', () => resolve({ n, ok: res.complete })); res.on('error', () => resolve({ n, ok: false }));
});
const raw = (i, f, q = '&download=1') => `/api/files/claude-hub/${i}/raw?path=${encodeURIComponent(f)}${q}`;

test('an abandoned download or preview closes its file', { skip: skip || (!LINUX && 'needs /proc') }, async () => {
  S.write('proj/big.bin', Buffer.alloc(30 << 20));
  S.write('proj/p/big.png', Buffer.alloc(30 << 20));
  S.write('proj/p/a.html', '<p>x');
  const i = await S.open();
  const { url } = await (await S.post(`/api/preview/claude-hub/${i}`, { path: 'p/a.html' })).json();
  for (const p of [raw(i, 'big.bin'), url.replace('a.html', 'big.png')]) {
    const all = await Promise.all(Array.from({ length: 10 }, () => start(p)));
    assert.ok(all.every((x) => x.res.statusCode === 200), p);
    assert.ok(S.fds('/big.') > 0);
    for (const x of all) { x.res.on('error', () => {}); x.req.destroy(); }
    assert.ok(await until(() => S.fds('/big.') === 0), `${S.fds('/big.')} files still open for ${p}`);
  }
  // The answers that send no body close it too.
  for (const o of [{ method: 'HEAD' }, { headers: { Range: 'bytes=99999999-' } }]) await fetch(S.base + raw(i, 'big.bin'), o);
  assert.strictEqual((await fetch(S.base + raw(i, 'big.bin', '&view=1'))).status, 413);
  assert.ok(await until(() => S.fds('/big.') === 0));
});

test('a file that changes size mid-download keeps the connection sound', { skip }, async () => {
  const size = 20 << 20;
  const f = S.write('proj/grow.log', Buffer.alloc(size, 97));
  const i = await S.open();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const a = await start(raw(i, 'grow.log'), agent);
  fs.appendFileSync(f, Buffer.alloc(600, 98));
  assert.deepStrictEqual(await drain(a.res), { n: size, ok: true });
  const b = await start('/api/hostname', agent);
  assert.strictEqual(b.res.statusCode, 200, 'the next response on that connection is intact');
  b.res.resume();
  agent.destroy();
  const c = await start(raw(i, 'grow.log'));
  fs.truncateSync(f, 1 << 20);
  const r = await Promise.race([drain(c.res), sleep(5000)]);
  assert.ok(r && !r.ok, 'shorter than promised: cut, not left waiting');
  // Ranges and empty files still work.
  S.write('proj/small.txt', '0123456789'); S.write('proj/empty.txt', '');
  const part = await fetch(S.base + raw(i, 'small.txt'), { headers: { Range: 'bytes=2-4' } });
  assert.deepStrictEqual([part.status, await part.text()], [206, '234']);
  assert.strictEqual(await (await fetch(S.base + raw(i, 'empty.txt'))).text(), '');
});

test('the preview serves the page\'s own folder and nothing else', { skip }, async () => {
  S.write('outside.txt', 'OUTSIDE');
  S.write('.claude/.credentials.json', 'SECRET');
  S.write('dl/report.html', '<p>r'); S.write('dl/r.css', 'p{}'); S.write('dl/.hidden', 'SECRET');
  fs.mkdirSync(path.join(S.home, 'dl/d'), { recursive: true }); fs.mkdirSync(path.join(S.home, 'dl/ok'), { recursive: true });
  S.write('dl/ok/index.html', 'INDEX');
  fs.symlinkSync(path.join(S.home, 'outside.txt'), path.join(S.home, 'dl/d/index.html'));
  execFileSync('mkfifo', [path.join(S.home, 'dl/fifo.html')]);
  const i = await S.open(S.home);
  const j = await (await S.post(`/api/preview/claude-hub/${i}`, { path: 'dl/report.html' })).json();
  assert.match(j.url, /^\/preview\/[\w-]{32}\/report\.html$/);
  const at = (p) => fetch(S.base + j.url.replace('report.html', p));
  const page = await at('report.html');
  assert.strictEqual(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(page.headers.get('connection-allowlist'), /^\(response-origin /);
  const tab = await fetch(S.base + j.url, { headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none' }, redirect: 'manual' });
  assert.deepStrictEqual([tab.status, tab.headers.get('location')], [302, `/preview-tab.html#${j.url}`]);
  assert.strictEqual((await at('r.css')).status, 200);
  assert.strictEqual(await (await at('ok/')).text(), 'INDEX');
  for (const p of ['d/', 'd/index.html', '.hidden', '..%2Foutside.txt', '..%2F.claude%2F.credentials.json', 'nope.css']) {
    const r = await at(p);
    assert.strictEqual(r.status, 404, p);
    assert.ok(!/SECRET|OUTSIDE/.test(await r.text()));
  }
  // Pipes with no writer: refused, and nobody else waits.
  const pipes = await Promise.all(Array.from({ length: 6 }, () => at('fifo.html').then((r) => r.status)));
  assert.deepStrictEqual([...new Set(pipes)], [404]);
  assert.strictEqual((await fetch(S.base + '/', { signal: AbortSignal.timeout(3000) })).status, 200);
  const open = await (await S.post(`/api/preview/claude-hub/${i}`, { path: 'dl/report.html', network: true })).json();
  assert.ok(open.network && open.url !== j.url);
  assert.ok(!/default-src/.test((await fetch(S.base + open.url)).headers.get('content-security-policy')));
});

test('git review: no folders, no secrets', { skip }, async () => {
  const d = path.join(S.home, 'repo');
  fs.mkdirSync(path.join(d, 'conf'), { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', d, '-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
  g('init', '-q');
  S.write('repo/.env', 'A=1\n'); S.write('repo/conf/server.key', 'K\n'); S.write('repo/a.txt', 'one\n');
  g('add', '-A'); g('commit', '-qm', 'x');
  S.write('repo/.env', 'A=SECRET\n'); S.write('repo/conf/server.key', 'SECRET\n'); S.write('repo/a.txt', 'two\n');
  const i = await S.open(d);
  const diff = (p) => fetch(`${S.base}/api/git/diff/claude-hub/${i}?path=${encodeURIComponent(p)}`);
  for (const p of ['.', './', 'conf', 'conf/', '.env', './.env', 'conf/server.key']) {
    const r = await diff(p);
    assert.ok([400, 403].includes(r.status), `${p}: ${r.status}`);
    assert.ok(!(await r.text()).includes('SECRET'), p);
  }
  assert.strictEqual((await (await diff('a.txt')).json()).insertions, 1);
  const st = await (await fetch(`${S.base}/api/git/status/claude-hub/${i}`)).json();
  assert.deepStrictEqual(st.files.map((f) => f.path), ['a.txt']);
});

// ---- windows and their records ----------------------------------------------

const windows = async () => (await fetch(S.base + '/api/windows')).json();
const recs = () => path.join(S.dir, 'a');

test('a new window shows its title and agent at once', { skip }, async () => {
  const i = await S.open(undefined, { title: 'Fix the thing', description: 'why', tool: 'claude' });
  const w = (await windows()).find((x) => x.session === 'claude-hub' && Number(x.index) === i);
  assert.deepStrictEqual([w.title, w.description, w.kind, w.agent], ['Fix the thing', 'why', 'agent', 'claude']);
});

test('after a tmux restart a window does not inherit an earlier one\'s title, status or transcript', { skip }, async () => {
  endTmux(S.env);
  // The title and record of what was %0 before the restart; %1 is written after it.
  const old = Date.now() / 1000 - 3600;
  for (const d of ['', 'meta', 'status']) {
    fs.mkdirSync(path.join(recs(), d), { recursive: true });
    for (const n of fs.readdirSync(path.join(recs(), d))) if (n.startsWith('tmux_')) fs.unlinkSync(path.join(recs(), d, n));
    const f = path.join(recs(), d, 'tmux_0.json');
    fs.writeFileSync(f, JSON.stringify({ agent: 'claude', title: 'Deploy PROD - do not touch', event: 'stop', ts: 1 }));
    fs.utimesSync(f, old, old);
  }
  await until(async () => (await windows()).length === 0);
  S.tmux('new-session', '-d', '-s', 'claude-hub', '-n', 'scratch');
  const w = await until(async () => (await windows())[0]);
  assert.strictEqual(w.name, 'scratch');
  await sleep(700); // a pass or two
  assert.deepStrictEqual((await windows()).map((x) => [x.title, x.agent]), [['', null]]);
  for (const d of ['', 'meta', 'status']) assert.ok(!fs.existsSync(path.join(recs(), d, 'tmux_0.json')), d || 'record');
  // A title given now stays.
  await fetch(`${S.base}/api/window/claude-hub/${w.index}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"title":"mine"}' });
  await sleep(700);
  assert.strictEqual((await windows())[0].title, 'mine');
});

// ---- uploads and bad input --------------------------------------------------

test('an upload cut off halfway leaves no file, on disk or open', { skip }, async () => {
  const i = await S.open();
  const dir = path.join(S.dir, 'u');
  const head = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n';
  const send = (length, body) => new Promise((resolve) => {
    const s = net.connect(S.port, '127.0.0.1', () => s.write(`POST /api/upload/claude-hub/${i}?inject=0 HTTP/1.1\r\nHost: 127.0.0.1:${S.port}\r\n`
      + `Content-Type: multipart/form-data; boundary=b\r\nContent-Length: ${length}\r\n\r\n${head}${body}`));
    s.on('error', () => {}); resolve(s);
  });
  for (let n = 0; n < 5; n++) {
    const s = await send(999999, 'x'.repeat(2000));
    assert.ok(await until(() => fs.readdirSync(dir).some((f) => f.startsWith('tmp-'))), 'it had begun');
    s.destroy();
    assert.ok(await until(() => fs.readdirSync(dir).length === 0), fs.readdirSync(dir).join());
  }
  if (LINUX) assert.strictEqual(S.fds('/u/tmp-'), 0);
  // A whole one still arrives; one too large or of another type is refused.
  const form = (type, size) => { const f = new FormData(); f.append('file', new Blob([Buffer.alloc(size, 1)], { type }), 'a'); return f; };
  const up = (f) => fetch(`${S.base}/api/upload/claude-hub/${i}?inject=0`, { method: 'POST', body: f });
  assert.strictEqual((await up(form('image/png', 100000))).status, 200);
  assert.deepStrictEqual(fs.readdirSync(dir).map((f) => [path.extname(f), fs.statSync(path.join(dir, f)).size]), [['.png', 100000]]);
  assert.strictEqual(fs.statSync(path.join(dir, fs.readdirSync(dir)[0])).mode & 0o77, 0, 'for this user alone');
  assert.strictEqual((await up(form('image/png', 11 << 20))).status, 413);
  assert.strictEqual((await up(form('text/html', 10))).status, 415);
  assert.ok(await until(() => fs.readdirSync(dir).length === 1));
});

test('the server knows every key on the key bar, and Enter runs the line', { skip }, async () => {
  const i = await S.open();
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const keys = [...new Set([...html.matchAll(/data-key="([a-z-]+)"/g)].map((m) => m[1]))].filter((k) => k !== 'esc-esc'); // that one is a chord
  assert.ok(keys.length > 10 && keys.includes('enter'));
  for (const k of keys) assert.strictEqual((await S.post(`/api/action/claude-hub/${i}/key-${k}`, {})).status, 200, k);
  await S.post(`/api/action/claude-hub/${i}/key-ctrl-c`, {}); // sh has kept what Home and the like sent
  await sleep(300);
  await S.post(`/api/macro/claude-hub/${i}`, { text: 'echo $((6*7))' });
  await S.post(`/api/action/claude-hub/${i}/key-enter`, {});
  assert.ok(await until(() => /^42$/m.test(S.tmux('capture-pane', '-p', '-t', `claude-hub:${i}`))));
});

test('a terminal that has just ended is not found, rather than a fault of the server', { skip }, async () => {
  const i = await S.open();
  S.tmux('kill-window', '-t', `claude-hub:${i}`);
  const png = new FormData();
  png.append('file', new Blob(['x'], { type: 'image/png' }), 'x.png');
  for (const r of [
    await fetch(`${S.base}/api/capture/claude-hub/${i}`), await S.post(`/api/paste/claude-hub/${i}`, { text: 'x' }),
    await fetch(`${S.base}/api/upload/claude-hub/${i}`, { method: 'POST', body: png }), await fetch(`${S.base}/api/session/claude-hub/${i}`, { method: 'DELETE' }),
  ]) {
    assert.strictEqual(r.status, 404, `${r.url} ${r.status}`);
    assert.match((await r.json()).error, /has ended/);
  }
});

test('bad input gets a JSON answer without a stack, and inherited names are nothing', { skip }, async () => {
  const i = await S.open();
  for (const [p, body] of [
    ['/api/session/claude-hub', '{"name":123}'], ['/api/session/claude-hub', '{oops'],
    [`/api/action/claude-hub/${i}/constructor`, '{}'], [`/api/action/claude-hub/${i}/__proto__`, '{}'], ['/api/action/claude-hub/%zz/x', '{}'],
  ]) {
    const r = await S.post(p, body);
    const text = await r.text();
    assert.strictEqual(r.status, 400, `${p} ${text}`);
    assert.ok(JSON.parse(text).error);
    assert.ok(!/node_modules|\.js:\d/.test(text), text);
  }
  assert.notStrictEqual((await fetch(`${S.base}/api/chat/claude-hub/${i}/commands?agent=constructor`)).status, 500);
  assert.deepStrictEqual((await (await fetch(`${S.base}/api/chat/claude-hub/${i}/commands?agent=crush`)).json()).commands, [], 'not another agent\'s list');
  const r = await S.post(`/api/resolve/claude-hub/${i}`, { paths: ['__proto__', 'x'] });
  assert.strictEqual(r.status, 200);
  await alive();
});

// ---- messages to an agent, and the viewers' routes --------------------------

test('a message for an agent is typed only while that agent is in front and not asking', { skip: skip || !LINUX && process.platform !== 'darwin' }, async () => {
  const bin = path.join(S.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // The stand-in agent under the name the process list knows Claude by.
  const claude = path.join(bin, 'claude');
  try { fs.symlinkSync(path.join(__dirname, '..', 'e2e', 'fake-agent.js'), claude); } catch (_) { /* there */ }
  const i = await S.open();
  const pane = `claude-hub:${i}`;
  const text = () => S.tmux('capture-pane', '-p', '-t', pane);
  const send = async (t, agent = 'claude') => {
    const r = await S.post(`/api/paste/claude-hub/${i}`, { text: t, submit: true, requireAgent: agent });
    return { status: r.status, ...(await r.json()) };
  };
  await until(() => text().trim());

  // A shell. A plain paste still works; one for an agent does not.
  let r = await send('touch ran-in-shell');
  assert.strictEqual(r.status, 409);
  assert.match(r.error, /shell/i);
  // A program that is not the agent.
  S.tmux('send-keys', '-t', pane, 'sleep 100', 'Enter');
  await sleep(400);
  r = await send('touch ran-in-shell');
  assert.strictEqual(r.status, 409);
  assert.match(r.error, /sleep/);
  S.tmux('send-keys', '-t', pane, 'C-c');
  await sleep(200);

  S.tmux('send-keys', '-t', pane, `FAKE_WORK_MS=300 ${process.execPath} ${claude}`, 'Enter');
  assert.ok(await until(() => /❯/.test(text())), text());
  assert.strictEqual((await send('hello', 'codex')).status, 409);
  r = await send('make the bracket longer');
  assert.deepStrictEqual(r, { status: 200, ok: true });
  assert.ok(await until(() => /❯ make the bracket longer/.test(text())), text());

  // Meant for a window that has closed since, whose number this one has now.
  const { uid } = (await (await fetch(`${S.base}/api/windows`)).json()).find((w) => w.session === 'claude-hub' && w.index === i);
  const to = (id) => S.post(`/api/paste/claude-hub/${i}`, { text: 'for that very window', submit: true, requireAgent: 'claude', uid: id }).then((x) => x.status);
  assert.strictEqual(await to(`${uid}0`), 409);
  assert.ok(uid && !/that very/.test(text()));

  await sleep(700); // it ignores typing while it works
  // The same for the message box, which sends to whatever program is there.
  const any = (id) => S.post(`/api/paste/claude-hub/${i}`, { text: 'typed here ', uid: id }).then((x) => x.status);
  assert.strictEqual(await any(`${uid}0`), 409);
  assert.ok(!/typed here/.test(text()));
  assert.strictEqual(await any(uid), 200);
  assert.ok(await until(() => /typed here/.test(text())), text());
  S.tmux('send-keys', '-t', pane, 'C-c');

  // It asks something: an Enter now would answer the question.
  assert.strictEqual((await send('please ask first')).status, 200);
  assert.ok(await until(() => /1\. Yes/.test(text())), text());
  r = await send('and one more thing');
  assert.strictEqual(r.status, 409);
  assert.match(r.error, /waiting for an answer/);
  assert.ok(!/one more thing/.test(text()));

  assert.strictEqual((await send('x', 'nobody')).status, 400);
  const gone = await S.post('/api/paste/claude-hub/97', { text: 'x', requireAgent: 'claude' });
  assert.strictEqual(gone.status, 409);
  assert.ok(!fs.existsSync(path.join(S.home, 'proj', 'ran-in-shell')));
  S.tmux('kill-window', '-t', pane);
});

test('recent files, a large netlist as inert bytes, and the viewers\' caps', { skip }, async () => {
  S.write('v/old.txt', 'x'); S.write('v/deep/er/new.step', 'x'); S.write('v/node_modules/a.js', 'x'); S.write('v/.env', 'x');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(S.home, 'v/old.txt'), past, past);
  const i = await S.open(path.join(S.home, 'v'));
  const at = (p, q = '') => fetch(`${S.base}/api/files/claude-hub/${i}/${p}${q}`);
  const rec = await (await at('recent')).json();
  assert.deepStrictEqual(rec.entries.map((e) => [e.path, e.kind, e.viewer]), [['deep/er/new.step', 'view', 'cad'], ['old.txt', 'text', undefined]]);
  assert.strictEqual((await at('recent', '?path=..')).status, 403);
  const sub = await (await at('recent', '?path=deep')).json();
  assert.deepStrictEqual(sub.entries.map((e) => e.path), ['deep/er/new.step']);

  const netlist = fs.readFileSync(path.join(__dirname, '..', 'e2e', 'fixtures', 'viewers', 'blinker.yosys'), 'utf8');
  S.write('v/big.json', netlist + ' '.repeat(2 << 20));
  S.write('v/data.json', '{"modules": 3, "x": "' + 'y'.repeat(2 << 20) + '"}');
  S.write('v/page.html', netlist);
  assert.strictEqual((await at('raw', '?path=big.json&view=1')).status, 413);
  const n = await at('raw', '?path=big.json&as=netlist');
  assert.strictEqual(n.status, 200);
  assert.strictEqual(n.headers.get('content-type'), 'application/octet-stream');
  assert.strictEqual(n.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual((await n.arrayBuffer()).byteLength, netlist.length + (2 << 20));
  assert.strictEqual((await at('raw', '?path=data.json&as=netlist')).status, 413);
  assert.match((await at('raw', '?path=page.html&as=netlist')).headers.get('content-type'), /text\/plain/); // only .json; anything else as before

  // A tool's log in the same way; the small ones as they are, whatever is in them.
  S.write('v/run.log', '# Vivado v2025.1 (64-bit)\n' + 'x\n'.repeat(1 << 20));
  S.write('v/other.log', 'listening\n'.repeat(1 << 18));
  S.write('v/small.log', 'listening\n');
  assert.strictEqual((await at('raw', '?path=run.log&view=1')).status, 413);
  const run = await at('raw', '?path=run.log&as=log');
  assert.deepStrictEqual([run.status, run.headers.get('content-type')], [200, 'application/octet-stream']);
  assert.strictEqual((await run.arrayBuffer()).byteLength, 26 + (2 << 20));
  assert.deepStrictEqual([(await at('raw', '?path=other.log&as=log')).status, (await at('raw', '?path=small.log&as=log')).status, (await at('raw', '?path=run.log&as=toString')).status], [413, 200, 413]);

  S.write('v/big.pdf', '%PDF' + ' '.repeat(3 << 20));
  const pdf = await at('raw', '?path=big.pdf');
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(pdf.headers.get('content-type'), 'application/octet-stream');
});

test('/api/windows says what an agent is on and which project it is in', { skip }, async () => {
  S.write('repo/.git/HEAD', 'ref: refs/heads/main\n');
  S.write('repo/lib/x.js', '');
  const bin = S.write('bin/claude', '#!/bin/sh\necho $$ > "$HOME/claude.pid"\nprintf "\\033]2;\\342\\234\\263 From the title\\007"\nsleep 60\n');
  fs.chmodSync(bin, 0o755);
  const dir = path.join(S.home, 'repo', 'lib');
  const i = await S.open(dir);
  const get = async () => (await (await fetch(`${S.base}/api/windows`)).json()).find((w) => w.session === 'claude-hub' && w.index === i);
  const shell = await get();
  assert.deepStrictEqual([shell.topic, shell.topicSource, shell.project], ['', '', { key: path.join(S.home, 'repo'), name: 'repo', sub: 'lib' }]);
  assert.ok(!('termTitle' in shell), 'the raw title stays here');
  S.tmux('send-keys', '-t', `=claude-hub:${i}`, bin, 'Enter');
  const titled = await until(async () => { const w = await get(); return w.topic && w; });
  assert.ok(titled, S.log);
  assert.deepStrictEqual([titled.agent, titled.topic, titled.topicSource, titled.title], ['claude', 'From the title', 'terminal', '']);
  // Its own name for the session, then the one the user gives it.
  const pid = Number(fs.readFileSync(path.join(S.home, 'claude.pid'), 'utf8'));
  const note = (name, nameSource) => S.write(`.claude/sessions/${pid}.json`, JSON.stringify({ pid, sessionId: '11111111-1111-4111-8111-111111111111', cwd: dir, kind: 'interactive', name, nameSource }));
  for (const [name, by, source] of [['PyPI release', 'auto', 'agent'], ['My name', 'user', 'user']]) {
    note(name, by);
    const w = await until(async () => { const x = await get(); return x.topic === name && x; });
    assert.ok(w, S.log);
    assert.strictEqual(w.topicSource, source);
  }
  // What it says it is doing, though nothing on its screen does.
  const doing = (status) => S.write(`.claude/sessions/${pid}.json`, JSON.stringify({ pid, sessionId: '11111111-1111-4111-8111-111111111111', cwd: dir, kind: 'interactive', name: 'My name', nameSource: 'user', status }));
  for (const [status, ...want] of [['busy', 'working', false], ['shell', 'done', true], ['idle', 'done', false], ['busy', 'working', false]]) {
    doing(status);
    assert.ok(await until(async () => { const x = await get(); return x.status === want[0] && x.commandRunning === want[1]; }), `${status}: ${JSON.stringify(await get())}`);
  }
  // Back at the shell: no topic, though the title is still there.
  S.tmux('send-keys', '-t', `=claude-hub:${i}`, 'C-c', '');
  assert.ok(await until(async () => (await get()).topic === ''), 'the topic goes with the agent');
});
