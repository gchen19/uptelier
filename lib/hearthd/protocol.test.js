// Unit tests for the hearthd wire protocol (#133): framing, token, auth proofs,
// and the mode tracker that patches SerializeAddon's gaps.
//
//   node --test lib/hearthd/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const P = require('./protocol');
const { ModeTracker } = require('./modes');

function collect(opts) {
  const frames = [];
  const d = new P.Decoder((kind, v) => frames.push([kind, v]), opts);
  return { d, frames };
}

test('frame layout is [type u8][len u32BE][payload]', () => {
  const f = P.dataFrame(Buffer.from('hi'));
  assert.deepStrictEqual([...f], [2, 0, 0, 0, 2, 0x68, 0x69]);
  const j = P.jsonFrame({ op: 'ls' });
  assert.strictEqual(j[0], 1);
  assert.strictEqual(j.readUInt32BE(1), j.length - 5);
});

test('decoder round-trips mixed frames delivered byte by byte', () => {
  const big = Buffer.alloc(70000, 0x61);
  const wire = Buffer.concat([P.jsonFrame({ op: 'a', s: 'é😀' }), P.dataFrame(big), P.dataFrame(Buffer.alloc(0)), P.jsonFrame({ op: 'b' })]);
  const { d, frames } = collect();
  for (let i = 0; i < wire.length; i += 1) d.push(wire.subarray(i, i + 1));
  assert.strictEqual(frames.length, 4);
  assert.deepStrictEqual(frames[0], ['json', { op: 'a', s: 'é😀' }]);
  assert.strictEqual(frames[1][0], 'data');
  assert.ok(frames[1][1].equals(big));
  assert.strictEqual(frames[2][1].length, 0);
  assert.deepStrictEqual(frames[3], ['json', { op: 'b' }]);
});

test('decoder handles several frames in one chunk and a split header', () => {
  const wire = Buffer.concat([P.jsonFrame({ n: 1 }), P.jsonFrame({ n: 2 }), P.jsonFrame({ n: 3 })]);
  const { d, frames } = collect();
  d.push(wire.subarray(0, wire.length - 20));
  d.push(wire.subarray(wire.length - 20, wire.length - 18));
  d.push(wire.subarray(wire.length - 18));
  assert.deepStrictEqual(frames.map((f) => f[1].n), [1, 2, 3]);
});

test('decoder data frames are copies, not views into its buffer', () => {
  const { d, frames } = collect();
  const wire = Buffer.concat([P.dataFrame(Buffer.from('abc')), P.dataFrame(Buffer.from('def'))]);
  d.push(wire);
  wire.fill(0);
  assert.deepStrictEqual(frames.map((f) => f[1].toString()), ['abc', 'def']);
});

test('decoder rejects oversized frames before buffering them', () => {
  const { d } = collect({ maxFrame: P.MAX_FRAME_PREAUTH });
  const h = Buffer.alloc(5);
  h[0] = 1;
  h.writeUInt32BE(P.MAX_FRAME_PREAUTH + 1, 1);
  assert.throws(() => d.push(h), /too large/);
});

test('decoder rejects unknown types, bad JSON and non-object JSON', () => {
  assert.throws(() => collect().d.push(P.frame(9, 'x')), /unknown frame type/);
  assert.throws(() => collect().d.push(P.frame(1, '{nope')), /bad JSON/);
  assert.throws(() => collect().d.push(P.frame(1, '[1]')), /not an object/);
});

test('setMaxFrame raises the cap after auth', () => {
  const { d, frames } = collect({ maxFrame: 10 });
  d.setMaxFrame(1000);
  d.push(P.dataFrame(Buffer.alloc(500)));
  assert.strictEqual(frames.length, 1);
});

test('auth proofs: role-separated, nonce-bound, and verify only with the token', () => {
  const t = 'a'.repeat(64);
  const cN = P.newNonce();
  const sN = P.newNonce();
  assert.match(cN, P.NONCE_RE);
  assert.notStrictEqual(P.serverProof(t, cN, sN), P.clientProof(t, cN, sN));
  assert.notStrictEqual(P.clientProof(t, cN, sN), P.clientProof(t, cN, P.newNonce()));
  assert.notStrictEqual(P.clientProof(t, cN, sN), P.clientProof('b'.repeat(64), cN, sN));
  assert.ok(P.safeEqualHex(P.clientProof(t, cN, sN), P.clientProof(t, cN, sN)));
  assert.ok(!P.safeEqualHex('ab', 'abc'));
  assert.ok(!P.safeEqualHex(undefined, 'abc'));
  // The token itself never appears in a proof.
  assert.ok(!P.clientProof(t, cN, sN).includes(t));
});

test('ensureToken creates once and then returns the same token', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-tok-')));
  try {
    const f = path.join(dir, 'sub', 'hearthd-x.token');
    const a = P.ensureToken(f);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.strictEqual(P.ensureToken(f), a);
    assert.strictEqual(P.readToken(f), a);
    // No temp files left behind.
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['hearthd-x.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('namespace validation and pipe naming', () => {
  assert.throws(() => P.paths({ ns: '../x' }), /invalid hearthd namespace/);
  assert.throws(() => P.paths({ ns: '' }), /invalid hearthd namespace/);
  const p = P.paths({ ns: 'stg-1', stateDir: 'X' });
  assert.ok(p.pipe.includes('hearthd-') && p.pipe.endsWith('-stg-1') || p.pipe.endsWith('-stg-1.sock'));
  assert.strictEqual(p.token, path.join('X', 'hearthd-stg-1.token'));
  if (process.platform === 'win32') assert.ok(p.pipe.startsWith('\\\\.\\pipe\\hearthd-'));
});

test('mode tracker: records the modes SerializeAddon drops, last write wins', () => {
  const m = new ModeTracker();
  m.feed('\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?25l hello');
  m.feed('\x1b[?25h\x1b[?1006l\x1b[?1015;1005h');
  const r = m.replay();
  assert.ok(r.includes('\x1b[?1006l'));
  assert.ok(r.includes('\x1b[?25h'));
  assert.ok(r.includes('\x1b[?1015h'));
  assert.ok(r.includes('\x1b[?1005h'));
  // Modes SerializeAddon does restore are not duplicated.
  assert.ok(!r.includes('1049') && !r.includes('?1000'));
});

test('mode tracker: sequences split across chunks', () => {
  for (let cut = 1; cut < 8; cut++) {
    const seq = 'abc\x1b[?1006h';
    const m = new ModeTracker();
    m.feed(seq.slice(0, 3 + cut));
    m.feed(seq.slice(3 + cut));
    assert.strictEqual(m.replay(), '\x1b[?1006h', `cut at ${cut}`);
  }
  const m = new ModeTracker();
  m.feed('\x1b[?2');
  m.feed('5l');
  assert.strictEqual(m.replay(), '\x1b[?25l');
});

test('mode tracker: unrelated escapes do not leave a stale tail', () => {
  const m = new ModeTracker();
  m.feed('\x1b[31m');
  assert.strictEqual(m.tail, '');
  m.feed('\x1b[');
  assert.strictEqual(m.tail, '\x1b[');
  m.feed('0m?25l');
  assert.strictEqual(m.replay(), '');
});

test('a socket in a shared folder counts only when it is ours', { skip: process.platform === 'win32' }, () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd-own-')));
  try {
    const f = path.join(dir, 's');
    assert.strictEqual(P.ownSocket(f), false, 'nothing there');
    fs.writeFileSync(f, '');
    assert.strictEqual(P.ownSocket(f), true);
    if (process.getuid() === 0) { // only root can give a file away
      fs.chownSync(f, 65534, 65534);
      assert.strictEqual(P.ownSocket(f), false);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
