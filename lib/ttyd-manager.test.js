const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const TtydManager = require('./ttyd-manager');
const { diagnoseExit } = TtydManager;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('diagnoseExit flags the libwebsockets/ttyd skew with a remedy', () => {
  const stderr = [
    '[N] ttyd 1.7.7-unknown (libwebsockets 4.5.2-unknown)',
    'E: lws_create_context: failed to load evlib_uv',
    'E: libwebsockets context creation failed',
  ].join('\n');
  const msg = diagnoseExit(stderr, 1, null);
  assert.match(msg, /version skew/i);
  // Platform-appropriate remedy is surfaced so the user knows the fix.
  if (process.platform === 'darwin') {
    assert.match(msg, /brew upgrade ttyd/);
  } else {
    assert.match(msg, /reinstall ttyd/i);
  }
});

test('diagnoseExit reports a generic exit code when stderr is unremarkable', () => {
  const msg = diagnoseExit('some unrelated warning', 2, null);
  assert.match(msg, /exit code 2/);
  assert.doesNotMatch(msg, /skew/i);
});

test('diagnoseExit does not take the banner of a healthy start for the skew', () => {
  const msg = diagnoseExit('N:    /usr/lib/x86_64-linux-gnu/libwebsockets-evlib_uv.so\nE: something else', 1, null);
  assert.match(msg, /exit code 1.*something else/);
  assert.doesNotMatch(msg, /skew/i);
});

test('diagnoseExit reports the signal when killed by one', () => {
  const msg = diagnoseExit('', null, 'SIGSEGV');
  assert.match(msg, /signal SIGSEGV/);
});

// Stands in for ttyd: listens on its -p, answers with the terminal it is for.
function manager(t, over = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-ttyd-')));
  const bin = path.join(dir, 'ttyd');
  fs.writeFileSync(bin, `#!${process.execPath}
const a = process.argv; const port = +a[a.indexOf('-p') + 1];
require('http').createServer((q, r) => { r.setHeader('server', 'ttyd/1'); r.end(a[a.length - 1]); }).on('error', () => { console.error('vhost creation failed'); process.exit(1); }).listen(port, '127.0.0.1');
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));
`, { mode: 0o755 });
  // Below 32768: from there on Linux gives ports to outgoing connections, and
  // one that has such a port can't be listened on.
  const m = new TtydManager({ ttydPath: bin, portRangeStart: 20000 + Math.floor(Math.random() * 12000), ...over });
  t.after(async () => { m.killAll(); await until(() => m.taken.size === 0); fs.rmSync(dir, { recursive: true, force: true }); });
  return m;
}
const shows = (port) => new Promise((resolve) => {
  let out = '';
  http.get({ host: '127.0.0.1', port, agent: false }, (r) => r.on('data', (d) => { out += d; }).on('end', () => resolve(out))).on('error', () => resolve(''));
});
const until = async (fn, ms = 10000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await fn()) return true; return false; };
const skip = process.platform === 'win32' ? 'ttyd runs with tmux' : false;

test('closed and opened again at once: the new ttyd is kept, on another port', { skip }, async (t) => {
  const m = manager(t);
  const one = await m.open('hub', 1);
  m.kill('hub', 1);
  const two = await m.open('hub', 1);
  assert.ok(one.ok && two.ok && one.port !== two.port);
  assert.ok(await until(() => !m.taken.has(one.port)), 'the first is gone');
  assert.deepStrictEqual(m.status(), { 'hub:1': { port: two.port } });
  m.kill('hub', 1);
  assert.ok(await until(() => m.taken.size === 0), 'and it ends when closed');
  assert.strictEqual(await shows(two.port), '');
});

test('a port that something else has is passed over: its terminal is not taken for ours', { skip }, async (t) => {
  const m = manager(t);
  const other = net.createServer((s) => s.on('error', () => {}).end('other')).listen(m.portRangeStart, '127.0.0.1');
  t.after(() => other.close());
  const [a, b] = await Promise.all([m.open('hub', 1), m.open('hub', 2)]);
  assert.strictEqual(await shows(a.port), 'hub:1');
  assert.strictEqual(await shows(b.port), 'hub:2');
});

test('a port that a connection goes out from is passed over too', { skip }, async (t) => {
  const srv = net.createServer((s) => s.on('error', () => {})).listen(0, '127.0.0.1');
  await new Promise((r) => srv.on('listening', r));
  // Nothing listens on it, so it looks free; it can't be listened on. (The
  // system picks it: one asked for by number would be shared.)
  const out = net.connect(srv.address().port, '127.0.0.1');
  await new Promise((r, no) => out.on('connect', r).on('error', no));
  const m = manager(t, { portRangeStart: out.localPort });
  t.after(() => { out.destroy(); srv.close(); });
  const [a, b] = await Promise.all([m.open('hub', 1), m.open('hub', 1)]);
  assert.deepStrictEqual([a.ok, b.port], [true, a.port], a.error);
  // macOS lets a server listen there all the same; then it is as good as any.
  if (process.platform !== 'darwin') assert.notStrictEqual(a.port, m.portRangeStart);
  assert.strictEqual(await shows(a.port), 'hub:1');
  assert.deepStrictEqual(m.status(), { 'hub:1': { port: a.port } });
});

test('what answers on the port for a moment is not taken for the ttyd', { skip }, async (t) => {
  const m = manager(t), spawn = m._spawn.bind(m);
  // Got the port between the look at it and the start of ttyd. Linux can also
  // give a connection to a port nobody listens on that port as its own: the
  // question whether it takes connections is then answered by itself.
  const srv = net.createServer((s) => s.on('error', () => {}).end('other'));
  t.after(() => srv.close());
  let done;
  const listening = new Promise((r) => { done = r; });
  m._spawn = (entry, key, port, target) => {
    m._spawn = spawn;
    srv.listen(port, '127.0.0.1', () => { spawn(entry, key, port, target); done(port); });
    entry.port = port;
  };
  const a = await m.open('hub', 1);
  assert.strictEqual(await listening, m.portRangeStart);
  srv.close();
  assert.strictEqual(a.ok, true, a.error);
  assert.strictEqual(await shows(a.port), 'hub:1');
});

test('a ttyd that ends by itself is not given out again', { skip }, async (t) => {
  const m = manager(t);
  const a = await m.open('hub', 1);
  m.processes.get('hub:1').proc.kill('SIGKILL');
  assert.ok(await until(async () => (await shows(a.port)) === ''));
  const b = await m.open('hub', 1);
  assert.strictEqual(await shows(b.port), 'hub:1');
});

test('two screens on one terminal: closing one leaves the other', { skip }, async (t) => {
  const m = manager(t);
  const [a, b] = await Promise.all([m.open('hub', 1), m.open('hub', 1)]);
  assert.strictEqual(a.port, b.port);
  m.kill('hub', 1);
  await sleep(400);
  assert.strictEqual(await shows(a.port), 'hub:1');
  m.kill('hub', 1);
  assert.ok(await until(async () => (await shows(a.port)) === ''));
});

test('a ttyd that does not start says so, and the next try is a fresh one', { skip }, async (t) => {
  const m = manager(t);
  const good = m.ttydPath;
  m.ttydPath = ['/bin/false', '/usr/bin/false'].find((f) => fs.existsSync(f)); // the second on a Mac
  assert.match((await m.open('hub', 1)).error, /exit code 1/);
  m.ttydPath = '/no/such/ttyd';
  assert.match((await m.open('hub', 1)).error, /failed to launch/);
  m.ttydPath = good;
  assert.strictEqual((await m.open('hub', 1)).ok, true);
});
