// hearthd handshake + request plumbing against an in-process daemon (#133).
// Creates no windows, so it needs no ConPTY and runs on every platform.
//
//   node --test lib/hearthd/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const P = require('./protocol');
const { Hearthd } = require('./daemon');
const { connect, handshake } = require('./client');

const ns = `unit-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-auth-')));
const opts = { ns, stateDir, autostart: false };
let daemon;

test.before(async () => {
  daemon = new Hearthd({ ns, stateDir, logFile: null });
  await daemon.start();
});

test.after(async () => {
  await daemon.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// A raw connection that records everything the daemon sends.
function raw() {
  return new Promise((resolve, reject) => {
    const s = net.connect(P.paths({ ns, stateDir }).pipe);
    const got = [];
    const dec = new P.Decoder((k, v) => got.push([k, v]));
    s.on('data', (c) => dec.push(c));
    s.on('error', () => {});
    const closed = new Promise((r) => s.on('close', r));
    s.once('connect', () => resolve({ s, got, closed }));
    s.once('error', reject);
  });
}
const tick = (ms = 100) => new Promise((r) => setTimeout(r, ms));

test('client with the token completes mutual auth and gets the welcome', async () => {
  const c = await connect(opts);
  try {
    assert.strictEqual(c.server.protocol, P.PROTOCOL);
    assert.strictEqual(c.server.version, P.DAEMON_VERSION);
    assert.strictEqual(c.server.ns, ns);
    assert.ok(c.supports('attach') && c.supports('shutdown'));
    assert.deepStrictEqual(await c.ls(), []);
  } finally {
    c.close();
  }
});

test('replies are matched by request id, not order', async () => {
  const c = await connect(opts);
  try {
    const [a, b, e, d] = await Promise.allSettled([
      c.stats(), c.ls(), c.kill('nope:0'), c.request('screen', { target: 'x:1' }),
    ]);
    assert.strictEqual(a.value.ns, ns);
    assert.ok(a.value.re === undefined && a.value.id === undefined, 'envelope stripped');
    assert.deepStrictEqual(b.value, []);
    assert.strictEqual(e.reason.code, 'ENOWIN');
    assert.strictEqual(d.reason.code, 'ENOWIN');
  } finally {
    c.close();
  }
});

test('ops the running daemon does not advertise are refused client-side', async () => {
  const c = await connect(opts);
  try {
    c.server.ops = c.server.ops.filter((o) => o !== 'stats');
    await assert.rejects(c.stats(), (e) => e.code === 'EUNSUPPORTED' && /hearth upgrade/.test(e.message));
  } finally {
    c.close();
  }
});

test('unknown op gets an error reply', async () => {
  const c = await connect(opts);
  try {
    c.server.ops.push('frobnicate');
    await assert.rejects(c.request('frobnicate'), (e) => e.code === 'EBADOP');
  } finally {
    c.close();
  }
});

test('daemon proves itself first; a wrong client proof gets dropped with no welcome', async () => {
  const token = P.readToken(P.paths({ ns, stateDir }).token);
  const { s, got, closed } = await raw();
  const cN = P.newNonce();
  s.write(P.jsonFrame({ op: 'hello', protocol: P.PROTOCOL, nonce: cN }));
  await tick();
  assert.strictEqual(got.length, 1);
  const ch = got[0][1];
  assert.strictEqual(ch.op, 'challenge');
  assert.ok(P.safeEqualHex(ch.proof, P.serverProof(token, cN, ch.nonce)), 'server proof verifies');
  assert.ok(!JSON.stringify(ch).includes(token), 'token never sent');
  s.write(P.jsonFrame({ op: 'auth', proof: P.clientProof('f'.repeat(64), cN, ch.nonce) }));
  await closed;
  assert.strictEqual(got.length, 1, 'nothing after the challenge');
});

test('replaying the server proof as the client proof fails (role separation)', async () => {
  const { s, got, closed } = await raw();
  const cN = P.newNonce();
  s.write(P.jsonFrame({ op: 'hello', protocol: P.PROTOCOL, nonce: cN }));
  await tick();
  s.write(P.jsonFrame({ op: 'auth', proof: got[0][1].proof }));
  await closed;
  assert.strictEqual(got.length, 1);
});

test('data, ops or oversized frames before auth drop the connection silently', async () => {
  for (const bad of [
    P.dataFrame('dir\r'),
    P.jsonFrame({ op: 'ls', id: 1 }),
    P.jsonFrame({ op: 'hello', protocol: 1, nonce: 'short' }),
    P.jsonFrame({ op: 'hello', protocol: 1, nonce: P.newNonce(), pad: 'x'.repeat(P.MAX_FRAME_PREAUTH) }),
  ]) {
    const { s, got, closed } = await raw();
    s.write(bad);
    await closed;
    assert.strictEqual(got.length, 0);
  }
});

test('a client refuses a pipe holder that cannot prove the token (squatter)', async () => {
  const squatNs = `${ns}-sq`;
  const pipe = P.paths({ ns: squatNs, stateDir }).pipe;
  const seen = [];
  const squatter = net.createServer((sock) => {
    const dec = new P.Decoder((k, m) => {
      seen.push(m.op);
      if (m.op === 'hello') {
        // It doesn't know the token, so its proof is made up.
        sock.write(P.jsonFrame({ op: 'challenge', nonce: P.newNonce(), proof: P.serverProof('0'.repeat(64), m.nonce, P.newNonce()) }));
      }
    });
    sock.on('data', (c) => dec.push(c));
    sock.on('error', () => {});
  });
  await new Promise((r) => squatter.listen(pipe, r));
  try {
    // The client has the real token for this namespace.
    const token = P.ensureToken(P.paths({ ns: squatNs, stateDir }).token);
    const sock = await new Promise((r, j) => { const s = net.connect(pipe, () => r(s)); s.once('error', j); });
    await assert.rejects(handshake(sock, token), (e) => e.code === 'EAUTH' && /squatter/.test(e.message));
    await tick();
    assert.deepStrictEqual(seen, ['hello'], 'client never sent its proof');
  } finally {
    await new Promise((r) => squatter.close(r));
  }
});

test('a second daemon on the same namespace gets EADDRINUSE', async () => {
  const d2 = new Hearthd({ ns, stateDir, logFile: null });
  await assert.rejects(d2.start(), (e) => e.code === 'EADDRINUSE');
});

test('connect without autostart reports ENOTRUNNING for an absent daemon', async () => {
  await assert.rejects(connect({ ns: `${ns}-absent`, stateDir, autostart: false }), (e) => e.code === 'ENOTRUNNING');
});

test('shutdown --if-idle is accepted only with no windows (checked in-daemon)', async () => {
  const d3ns = `${ns}-sd`;
  const d3 = new Hearthd({ ns: d3ns, stateDir, logFile: null });
  await d3.start();
  const closed = new Promise((r) => d3.once('closed', r));
  const c = await connect({ ns: d3ns, stateDir, autostart: false });
  // Pretend a window exists to exercise the EBUSY branch without a ConPTY.
  d3.windows.set('fake:0', {});
  await assert.rejects(c.shutdown({ ifIdle: true }), (e) => e.code === 'EBUSY');
  d3.windows.clear();
  const r = await c.shutdown({ ifIdle: true });
  assert.strictEqual(r.windows, 0);
  await closed;
});
