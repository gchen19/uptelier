'use strict';
// lib/signin-relay.js without a server or a terminal: the window is a stand-in,
// the program that listens is real. What only shows with both is in
// signin.integration.test.js.

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const os = require('os');
const { SigninRelay, listeners, receivers, programName, windowCols, MAX_BODY } = require('./signin-relay');

const LE = os.endianness() === 'LE';
const STATE = 'st4te-CANARY-9d3c', CODE = 'c0de-CANARY-77aa';
// A page that is in the table of signin-detect.js, so that nothing is asked: what
// is refused, sent and answered then. One that isn't: strange(), further down.
const AWS = 'https://us-east-1.signin.aws.amazon.com/v1/authorize';
const page = (port, { state = STATE, host = '127.0.0.1', path = '/oauth/callback', at = AWS } = {}) => `${at}?response_type=code&client_id=cli&state=${state}&redirect_uri=${encodeURIComponent(`http://${host}:${port}${path}`)}`;
const back = (port, { state = STATE, host = '127.0.0.1', path = '/oauth/callback', more = '' } = {}) => `http://${host}:${port}${path}?code=${CODE}&state=${state}${more}`;
const OURS = { who: 'ours', hosts: ['127.0.0.1'], inodes: ['1'], pids: [101] };

// A relay for a window with this text. calls: what it did, in order.
function relay(text, over = {}) {
  const calls = [];
  const r = new SigninRelay({
    facts: async () => ({ uid: 'u1', pid: 100 }), capture: async () => { calls.push('capture'); return text; }, cols: async () => 0, ownPort: () => false,
    whose: async () => { calls.push('whose'); return OURS; },
    connect: (o) => { calls.push(`connect ${o.host}:${o.port}`); return net.connect(o); }, ...over,
  });
  return { r, calls, pass: (url, more = {}) => r.pass({ session: 's', index: '0', uid: 'u1', text: url, ...more }) };
}
// A program that listens: raw, so that it can answer anything.
async function program(t, answer, host = '127.0.0.1') {
  const got = [];
  const conns = [];
  const s = net.createServer((c) => {
    conns.push(c);
    c.on('error', () => {});
    let d = '';
    c.on('data', (x) => { d += x.toString('latin1'); if (d.endsWith('\r\n\r\n')) { got.push(d); if (answer) answer(c); } });
  });
  await new Promise((r) => s.listen(0, host, r));
  t.after(() => { for (const c of conns) c.destroy(); s.close(); });
  return { port: s.address().port, got, conns };
}
const ok = (c) => c.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
const secret = (r) => assert.doesNotMatch(JSON.stringify(r), /CANARY/, 'the paste is in the answer');

test('one GET, with nothing in it but the address', async (t) => {
  const p = await program(t, ok);
  const w = relay(page(p.port));
  assert.deepStrictEqual(await w.pass(back(p.port)), { status: 200, body: { ok: true, status: 200 } });
  assert.strictEqual(p.got.length, 1);
  assert.strictEqual(p.got[0], `GET /oauth/callback?code=${CODE}&state=${STATE} HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nAccept: text/html,*/*\r\nConnection: close\r\n\r\n`);
  assert.deepStrictEqual(w.calls, ['capture', 'whose', `connect 127.0.0.1:${p.port}`, 'whose'], 'looked before and after it connects');
});

test('what the program says becomes a status and nothing else', async (t) => {
  for (const [line, want] of [['200 OK', [200, true]], ['204 No Content', [200, true]], ['302 Found\r\nLocation: http://127.0.0.1:1/x', [200, true]], ['400 CANARY', [502, 'ANSWERED']], ['500 x', [502, 'ANSWERED']], ['404 x', [502, 'ANSWERED']]]) {
    const p = await program(t, (c) => c.end(`HTTP/1.1 ${line}\r\nSet-Cookie: CANARY=1\r\nX-A: CANARY\r\nContent-Length: 6\r\n\r\nCANARY`));
    const r = await relay(page(p.port)).pass(back(p.port));
    assert.deepStrictEqual([r.status, r.body.ok || r.body.code], want, line);
    assert.strictEqual(r.body.status, Number(line.slice(0, 3)));
    secret(r);
    assert.strictEqual(p.got.length, 1, 'no redirect is followed');
  }
  for (const bad of ['garbage\r\n\r\n', 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n', '']) {
    const p = await program(t, (c) => c.end(bad));
    const r = await relay(page(p.port)).pass(back(p.port));
    assert.deepStrictEqual([r.status, r.body.code], [504, 'NO_ANSWER'], bad);
  }
});

test('refused before anything is looked at or sent', async (t) => {
  const p = await program(t, ok);
  const cases = [
    [back(p.port, { state: 'nope' }), 409, 'OTHER_STATE', /earlier attempt\. Open the page again/],
    [back(p.port + 1), 400, 'OTHER_PORT', new RegExp(`starts with http://127\\.0\\.0\\.1:${p.port}$`)],
    [back(p.port, { path: '/other' }), 400, 'OTHER_PATH'],
    [back(p.port, { host: '10.0.0.1' }), 400, 'NOT_LOOPBACK'],
    [page(p.port), 400, 'NOT_LOOPBACK'],
    ['CANARY', 400, 'NOT_A_URL', new RegExp(`starts with http://127\\.0\\.0\\.1:${p.port}$`)],
    [back(p.port, { more: '&state=x' }), 400, 'DUPLICATE'],
    [`http://127.0.0.1:${p.port}/oauth/callback?state=${STATE}`, 400, 'NO_CODE'],
    [`http://127.0.0.1:${p.port}/oauth/callback?code=${CODE}`, 400, 'NO_STATE'],
    [back(p.port, { more: '\r\nX: CANARY' }), 400, 'BAD_CHARS'],
    [back(p.port, { more: `&x=${'a'.repeat(9000)}` }), 400, 'TOO_LONG'],
    [undefined, 400, 'NOT_A_URL'], [{ a: 1 }, 400, 'NOT_A_URL'], ['', 400, 'NOT_A_URL'],
  ];
  const w = relay(page(p.port));
  for (const [text, status, code, says] of cases) {
    const r = await w.pass(text);
    assert.deepStrictEqual([r.status, r.body.code], [status, code]);
    if (says) assert.match(r.body.error, says);
    secret(r);
  }
  assert.ok(!w.calls.some((c) => c !== 'capture'), 'nothing but the text was read');
  assert.strictEqual((await relay('$ ls').pass(back(p.port))).body.code, 'NO_SIGNIN');
  assert.strictEqual((await relay(page(p.port).replace(`&state=${STATE}`, '')).pass(back(p.port))).body.code, 'NO_STATE');
  assert.strictEqual((await w.pass(back(p.port), { uid: undefined })).body.code, 'NO_WINDOW');
  assert.strictEqual((await w.pass(back(p.port), { uid: 'u2' })).body.code, 'OTHER_WINDOW');
  assert.strictEqual((await relay('', { facts: async () => null }).pass(back(p.port))).body.code, 'WINDOW_ENDED');
  assert.strictEqual((await relay(page(p.port), { ownPort: (x) => x === p.port }).pass(back(p.port))).body.code, 'OWN_PORT');
  assert.strictEqual(p.got.length, 0);
  assert.strictEqual((await w.pass(back(p.port))).status, 200, 'none of these used it up');
});

test('of several sign-ins the one with this state, on its own port', async (t) => {
  const a = await program(t, ok), b = await program(t, ok);
  const w = relay([page(a.port, { state: 'first-1' }), '', page(b.port, { state: 'second-2' }), 'Waiting'].join('\n'));
  assert.strictEqual((await w.pass(back(a.port, { state: 'first-1' }))).status, 200);
  assert.strictEqual((await w.pass(back(b.port, { state: 'first-1' }))).body.code, 'OTHER_STATE');
  assert.strictEqual((await w.pass(back(a.port, { state: 'second-2' }))).body.code, 'OTHER_STATE');
  assert.deepStrictEqual([a.got.length, b.got.length], [1, 0]);
});

test('once, also when asked many times at the same moment', async (t) => {
  const p = await program(t, ok);
  const w = relay(page(p.port));
  const all = await Promise.all(Array.from({ length: 20 }, (_, i) => w.r.pass({ session: 's', index: String(i % 5), uid: 'u1', text: back(p.port) })));
  assert.strictEqual(all.filter((r) => r.status === 200).length, 1);
  for (const r of all) if (r.status !== 200) assert.match(r.body.code, /^(?:USED|BUSY)$/);
  const again = await w.pass(back(p.port));
  assert.deepStrictEqual([again.status, again.body.code], [409, 'USED']);
  assert.strictEqual(p.got.length, 1);
  assert.doesNotMatch([...w.r.used.keys()].join(), /CANARY/);
});

test('used up also by an answer that never came', async (t) => {
  for (const answer of [null, (c) => c.destroy(), (c) => c.end('HTTP/1.1 500 x\r\n\r\n')]) {
    const p = await program(t, answer);
    const w = relay(page(p.port), { totalMs: 300 });
    assert.ok((await w.pass(back(p.port))).status >= 500);
    assert.strictEqual((await w.pass(back(p.port))).body.code, 'USED');
    assert.strictEqual(p.got.length, 1);
  }
});

test('where nothing was delivered it may be tried again', async (t) => {
  const p = await program(t, ok);
  let up = false;
  const w = relay(page(p.port), { connect: (o) => net.connect(up ? o : { ...o, port: 1 }) });
  assert.deepStrictEqual((({ status, body }) => [status, body.code])(await w.pass(back(p.port))), [410, 'ENDED']);
  up = true;
  assert.strictEqual((await w.pass(back(p.port))).status, 200);
});

test('a listener or window that changed while connecting gets nothing', async (t) => {
  for (const [name, over, code] of [
    ['listener', () => { let n = 0; return { whose: async () => ({ ...OURS, inodes: [String(n++)] }) }; }, 'NOT_THIS_TERMINAL'],
    ['owner', () => { let n = 0; return { whose: async () => (n++ ? { who: 'other' } : OURS) }; }, 'NOT_THIS_TERMINAL'],
    ['can\'t tell any more', () => { let n = 0; return { whose: async () => (n++ ? { who: 'unknown' } : OURS) }; }, 'NOT_THIS_TERMINAL'],
    ['window', () => { let n = 0; return { facts: async () => ({ uid: n++ > 1 ? 'u2' : 'u1', pid: 1 }) }; }, 'OTHER_WINDOW'],
  ]) {
    const p = await program(t, ok);
    const w = relay(page(p.port), over());
    assert.strictEqual((await w.pass(back(p.port))).body.code, code, name);
    assert.strictEqual(p.got.length, 0, name);
    assert.strictEqual(w.r.used.size, 0, name);
  }
});

test('whose port it is decides; where that can\'t be told the port is asked about', async (t) => {
  const p = await program(t, ok);
  for (const [who, status, code] of [['other', 409, 'NOT_THIS_TERMINAL'], ['none', 410, 'ENDED']]) {
    const w = relay(page(p.port), { whose: async () => ({ who }) });
    for (const confirmPort of [undefined, p.port]) {
      const r = await w.pass(back(p.port), { confirmPort });
      assert.deepStrictEqual([r.status, r.body.code], [status, code]);
    }
  }
  const w = relay(page(p.port), { whose: async () => ({ who: 'unknown' }) });
  for (const confirmPort of [undefined, true, String(p.port), p.port + 1, [p.port]]) {
    const r = await w.pass(back(p.port), { confirmPort });
    assert.deepStrictEqual([r.status, r.body.code, r.body.port], [409, 'CONFIRM', p.port]);
    secret(r);
  }
  assert.strictEqual(p.got.length, 0);
  assert.strictEqual((await w.pass(back(p.port), { confirmPort: p.port })).status, 200);
  // It is the question that is answered, not the checks.
  const own = relay(page(p.port), { whose: async () => ({ who: 'unknown' }), ownPort: () => true });
  assert.strictEqual((await own.pass(back(p.port), { confirmPort: p.port })).body.code, 'OWN_PORT');
});

// --- a text that names a server of the owner's ----------------------------------

const strange = (port, more = {}) => page(port, { at: 'https://login.package.test/authorize', ...more });
const asked = (r) => [r.status, r.body.code, r.body.port];

test('a page nobody knows: what listens is named, and nothing sent before the yes', async (t) => {
  const p = await program(t, ok);
  const path = '/api/projects/42/delete';
  const w = relay(strange(p.port, { path }), { nameOf: async (pids) => { assert.deepStrictEqual(pids, [101]); return 'node'; } });
  for (const confirmPort of [undefined, true, String(p.port), p.port + 1, [p.port], null]) {
    const r = await w.pass(back(p.port, { path }), { confirmPort });
    assert.deepStrictEqual(asked(r), [409, 'CONFIRM', p.port]);
    assert.strictEqual(r.body.error, `node listens on port ${p.port} in this terminal. Pass the answer on to ${path} there? Only if you started this sign-in yourself.`);
    secret(r);
  }
  assert.ok(!w.calls.some((c) => c.startsWith('connect')), 'not even connected');
  assert.deepStrictEqual([p.got.length, p.conns.length, w.r.used.size], [0, 0, 0], 'nor does the question use it up');
  assert.strictEqual((await w.pass(back(p.port, { path }), { confirmPort: p.port })).status, 200);
  assert.strictEqual(p.got.length, 1);
  // No second question where the answer would be no.
  assert.strictEqual((await w.pass(back(p.port, { path }))).body.code, 'USED');
});

test('a yes is no way around the checks', async (t) => {
  const p = await program(t, ok);
  for (const [over, code] of [[{ whose: async () => ({ who: 'other' }) }, 'NOT_THIS_TERMINAL'], [{ whose: async () => ({ who: 'none' }) }, 'ENDED'], [{ ownPort: () => true }, 'OWN_PORT']]) {
    for (const confirmPort of [undefined, p.port]) assert.strictEqual((await relay(strange(p.port), over).pass(back(p.port), { confirmPort })).body.code, code);
  }
  const w = relay(strange(p.port));
  assert.strictEqual((await w.pass(back(p.port, { state: 'x' }), { confirmPort: p.port })).body.code, 'OTHER_STATE');
  assert.strictEqual((await w.pass(back(p.port, { path: '/x' }), { confirmPort: p.port })).body.code, 'OTHER_PATH');
  // The same port has another listener after the yes: also the window's, but not the one.
  // (Asked and answered about '0'; '1' is there when it has connected.)
  let n = 0;
  const other = relay(strange(p.port), { whose: async () => ({ ...OURS, inodes: [n++ > 1 ? '1' : '0'] }) });
  assert.strictEqual((await other.pass(back(p.port))).body.code, 'CONFIRM');
  assert.strictEqual((await other.pass(back(p.port), { confirmPort: p.port })).body.code, 'NOT_THIS_TERMINAL');
  assert.strictEqual(p.got.length, 0);
});

test('a yes counts for what was asked about, and nothing else', async (t) => {
  const p = await program(t, ok);
  const yes = { confirmPort: p.port };
  // Nothing was asked.
  const blind = relay(strange(p.port));
  assert.deepStrictEqual(asked(await blind.pass(back(p.port), yes)), [409, 'CONFIRM', p.port]);
  assert.ok(!blind.calls.some((c) => c.startsWith('connect')));
  // Asked about python; when the yes comes, node listens there.
  let now = 1e6, inodes = ['7'], pids = [1], uid = 'u1', text = strange(p.port);
  const w = relay('', { now: () => now, capture: async () => text, facts: async () => ({ uid, pid: 100 }), whose: async () => ({ ...OURS, inodes, pids }), nameOf: async ([x]) => (x === 1 ? 'python3' : 'node') });
  assert.match((await w.pass(back(p.port))).body.error, /^python3 listens/);
  [inodes, pids] = [['8'], [2]];
  const again = await w.pass(back(p.port), yes);
  assert.deepStrictEqual(asked(again), [409, 'CONFIRM', p.port]);
  assert.match(again.body.error, /^node listens/);
  // One more beside it is another question too.
  inodes = ['8', '9'];
  assert.strictEqual((await w.pass(back(p.port), yes)).body.code, 'CONFIRM');
  // Another path or state at the same port, and another window.
  text = strange(p.port, { path: '/delete' });
  assert.strictEqual((await w.pass(back(p.port, { path: '/delete' }), yes)).body.code, 'CONFIRM');
  text = strange(p.port, { path: '/delete', state: 'zz' });
  assert.strictEqual((await w.pass(back(p.port, { path: '/delete', state: 'zz' }), yes)).body.code, 'CONFIRM');
  uid = 'u2';
  assert.strictEqual((await w.pass(back(p.port, { path: '/delete', state: 'zz' }), { ...yes, uid })).body.code, 'CONFIRM');
  // Too late.
  now += 91000;
  assert.strictEqual((await w.pass(back(p.port, { path: '/delete', state: 'zz' }), { ...yes, uid })).body.code, 'CONFIRM');
  assert.deepStrictEqual([p.got.length, p.conns.length], [0, 0]);
  now += 80000;
  assert.strictEqual((await w.pass(back(p.port, { path: '/delete', state: 'zz' }), { ...yes, uid })).status, 200);
  assert.strictEqual(p.got.length, 1);
  // What is remembered holds no secret, and has a limit.
  assert.doesNotMatch(JSON.stringify([...w.r.asked]), /CANARY|delete/);
  for (let i = 0; i < 500; i++) w.r._ask(`w${i}`, 'x');
  assert.strictEqual(w.r.asked.size, 200);
  assert.ok(w.r._wasAsked('w499', 'x') && !w.r._wasAsked('w0', 'x'));
  now += 91000;
  w.r._ask('new', 'x');
  assert.strictEqual(w.r.asked.size, 1);
});

test('printed for a known page and for another: it asks', async (t) => {
  const p = await program(t, ok);
  for (const text of [[page(p.port), strange(p.port)], [strange(p.port), page(p.port)]]) assert.strictEqual((await relay(text.join('\n')).pass(back(p.port))).body.code, 'CONFIRM');
  // Another one with another state is somebody else's business.
  assert.strictEqual((await relay([strange(p.port, { state: 'z' }), page(p.port)].join('\n')).pass(back(p.port))).status, 200);
  // A look-alike of a known page is not one.
  for (const at of ['https://signin.aws.amazon.com.evil.test/v1/authorize', 'https://signin.aws.amazon.com/other', 'https://xn--sgnin-zsa.aws.amazon.com/v1/authorize']) assert.strictEqual((await relay(page(p.port, { at })).pass(back(p.port))).body.code, 'CONFIRM', at);
});

test('a known page that comes back to another path than its program uses: it asks', async (t) => {
  const p = await program(t, ok);
  const google = 'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=32555940559.apps.googleusercontent.com';
  const sso = 'https://oidc.us-east-1.amazonaws.com/authorize?response_type=code&client_id=anybodys';
  const text = (at, path) => `${at}&state=${STATE}&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${p.port}${path}`)}`;
  for (const [at, own] of [[google, '/'], [sso, '/oauth/callback']]) {
    for (const path of ['/api/items/delete-all', '/oauth/callback/', '/oauth/callback/../../x', '/%6fauth/callback']) {
      const r = await relay(text(at, path)).pass(back(p.port, { path }));
      assert.strictEqual(r.body.code, 'CONFIRM', `${at} ${path}`);
    }
    assert.strictEqual(p.got.length, 0);
    assert.strictEqual((await relay(text(at, own)).pass(back(p.port, { path: own }))).status, 200);
    p.got.length = 0;
  }
  assert.strictEqual((await relay(page(p.port, { path: '/x' })).pass(back(p.port, { path: '/x' }))).body.code, 'CONFIRM');
});

test('what is shown of names and paths is short and plain', async (t) => {
  const p = await program(t, ok);
  const path = `/${'a'.repeat(200)}/%E2%80%AEx`;
  const r = await relay(strange(p.port, { path }), { nameOf: undefined, whose: async () => ({ ...OURS, pids: [process.pid] }) }).pass(back(p.port, { path }));
  // (Read in /proc. Without one, as on a Mac, nobody can say whose the port is, and people see another sentence.)
  const name = require('fs').existsSync('/proc/self/exe') ? 'node' : 'A program';
  assert.strictEqual(r.body.error, `${name} listens on port ${p.port} in this terminal. Pass the answer on to /${'a'.repeat(76)}... there? Only if you started this sign-in yourself.`);
  const files = (exe, comm) => ({ readlink: async (f) => { assert.match(f, /^\/proc\/\d+\/exe$/); if (exe instanceof Error) throw exe; return exe; }, readFile: async (f) => { assert.match(f, /^\/proc\/\d+\/comm$/); if (comm === undefined) throw new Error('gone'); return comm; } });
  const no = new Error('EACCES');
  for (const [exe, comm, want] of [
    ['/usr/bin/python3.12', 'x', 'python3.12'], ['/opt/n/node (deleted)', 'x', 'node'], [no, 'redis\n', 'redis'], [no, undefined, 'A program'], [no, '\n', 'A program'],
    [`/x/${'n'.repeat(90)}`, '', `${'n'.repeat(37)}...`], ['/x/a\u202eb\nc\x1b[31m\u0430', '', 'a?b?c?[31m?'],
  ]) {
    const name = await programName([7], files(exe, comm));
    assert.strictEqual(name, want);
    assert.ok(name.length <= 40);
  }
  const each = { 1: 'node', 2: 'python3', 3: 'node' };
  assert.strictEqual(await programName([1, 2, 3], { readlink: async (f) => `/bin/${each[f.split('/')[2]]}` }), 'node, python3');
  assert.strictEqual(await programName(undefined), 'A program');
});

test('one without a "state" at that port: another\'s state proves nothing', async (t) => {
  const p = await program(t, ok);
  const bare = (port, more) => page(port, { state: 'zz', ...more }).replace('&state=zz', '');
  const forged = strange(p.port);
  for (const [name, lines] of Object.entries({
    'the text above': [forged, '', bare(p.port)], 'the text below': [bare(p.port), '', forged],
    'the other name of the listener': [forged, '', bare(p.port, { host: 'localhost' })], 'another path': [bare(p.port, { path: '/other' }), forged], 'a known page': [page(p.port), bare(p.port)],
  })) {
    for (const confirmPort of [undefined, p.port]) {
      const r = await relay(lines.join('\n')).pass(back(p.port), { confirmPort });
      assert.deepStrictEqual([r.status, r.body.code], [400, 'NO_STATE'], name);
      assert.match(r.body.error, /no "state"/);
      secret(r);
    }
    // Its own address: no word about one that is not complete.
    assert.match((await relay(lines.join('\n')).pass(`http://127.0.0.1:${p.port}/oauth/callback?code=${CODE}`)).body.error, /^This sign-in has no "state"/, name);
  }
  assert.strictEqual(p.got.length, 0);
  assert.strictEqual((await relay([bare(p.port + 1), page(p.port)].join('\n')).pass(back(p.port))).status, 200, 'at another port it is none of this one\'s');
});

test('localhost is 127.0.0.1, then ::1; nothing is looked up', async (t) => {
  let six;
  try { six = await program(t, ok, '::1'); } catch (_) { return t.skip('no IPv6 here'); }
  const w = relay(page(six.port, { host: 'localhost' }), { whose: async () => ({ who: 'unknown' }) });
  assert.strictEqual((await w.pass(back(six.port, { host: 'localhost' }), { confirmPort: six.port })).status, 200);
  assert.match(six.got[0], new RegExp(`\r\nHost: localhost:${six.port}\r\n`));
  const seen = [];
  const refuse = relay(page(5, { host: 'localhost' }), { whose: async () => ({ who: 'unknown' }), connect: (o) => { seen.push(`${o.host}/${o.family}`); return net.connect({ port: 1, host: '127.0.0.1' }); } });
  await refuse.pass(back(5, { host: 'localhost' }), { confirmPort: 5 });
  assert.deepStrictEqual(seen, ['127.0.0.1/4', '::1/6']);
});

test('no proxy of the environment', async (t) => {
  const p = await program(t, ok), proxy = await program(t, ok);
  const was = { ...process.env };
  t.after(() => { for (const k of ['http_proxy', 'HTTP_PROXY', 'NODE_USE_ENV_PROXY']) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k]; });
  Object.assign(process.env, { http_proxy: `http://127.0.0.1:${proxy.port}`, HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, NODE_USE_ENV_PROXY: '1' });
  assert.strictEqual((await relay(page(p.port)).pass(back(p.port))).status, 200);
  assert.deepStrictEqual([p.got.length, proxy.got.length], [1, 0]);
});

test('a slow answer can\'t hold it, a large one is dropped', async (t) => {
  const drips = [];
  t.after(() => drips.forEach(clearInterval));
  const drip = (first) => (c) => { c.write(first); drips.push(setInterval(() => c.write('x'), 20)); };
  for (const [first, want] of [['HTTP/1.1 200 OK\r\nX: ', 504], ['HTTP/1.1 ', 504], ['HTTP/1.1 200 OK\r\n\r\n', 200]]) {
    const p = await program(t, drip(first));
    const t0 = Date.now();
    const r = await relay(page(p.port), { totalMs: 400 }).pass(back(p.port));
    assert.strictEqual(r.status, want, first);
    assert.ok(Date.now() - t0 < 1500);
    const closed = await new Promise((res) => { if (p.conns[0].destroyed) return res(true); p.conns[0].once('close', () => res(true)); setTimeout(() => res(false), 2000).unref(); });
    assert.ok(closed, 'the connection does not outlive the limit');
  }
  let sent = 0;
  const p = await program(t, (c) => {
    c.write('HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n\r\n');
    const more = () => { while (!c.destroyed && sent < 1e9) { sent += 65536; if (!c.write(Buffer.alloc(65536))) return c.once('drain', more); } };
    more();
  });
  assert.strictEqual((await relay(page(p.port)).pass(back(p.port))).status, 200);
  if (!p.conns[0].destroyed) await new Promise((res) => p.conns[0].once('close', res));
  assert.ok(sent < 40e6, `${sent} bytes went into it`); // what the sockets hold, not all
  // What comes before the answer, and around it, counts as well.
  for (const [name, first, unit, want] of [
    ['103', '', 'HTTP/1.1 103 Early Hints\r\n\r\n', 504], ['100', '', 'HTTP/1.1 100 Continue\r\n\r\n', 504], ['102 with a header', '', `HTTP/1.1 102 Processing\r\nX: ${'x'.repeat(900)}\r\n\r\n`, 504],
    ['a letter at a time', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', '1\r\nx\r\n', 200],
    // Of these node's parser says nothing at all.
    ['blank lines', '', '\r\n', 504], ['blank lines, short', '', '\n', 504], ['a length without an end', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', '0', 200],
    ['an endless header', 'HTTP/1.1 200 OK\r\nX: ', 'x', 504], ['after the last piece', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n', 'X: y\r\n', 200],
  ]) {
    let took = 0, mine = null;
    const block = Buffer.from(unit.repeat(Math.ceil(65536 / unit.length)));
    const f = await program(t, (c) => {
      c.on('close', () => { took = c.bytesWritten; });
      if (first) c.write(first);
      const more = () => { if (c.destroyed) return; if (c.write(block)) setImmediate(more); else c.once('drain', more); };
      more();
    });
    const t0 = Date.now();
    const w = relay(page(f.port), { connect: (o) => (mine = net.connect(o)) });
    assert.strictEqual((await w.pass(back(f.port))).status, want, name);
    if (!f.conns[0].destroyed) await new Promise((res) => f.conns[0].once('close', res));
    assert.ok(Date.now() - t0 < 3000, `${name}: ${Date.now() - t0} ms`);
    await new Promise(setImmediate);
    assert.ok(took < 40e6, `${name}: ${took} bytes went into it`);
    // What was read: the limit, and at most one more piece as the system hands them out.
    if (!mine.destroyed) await new Promise((res) => mine.once('close', res));
    assert.ok(mine.bytesRead <= MAX_BODY + 65536, `${name}: ${mine.bytesRead} bytes were read`);
  }
  // The count disturbs nothing: an answer in small pieces, or one that was there
  // before the question, arrives whole.
  const bits = await program(t, (c) => { const all = 'HTTP/1.1 418 x\r\nContent-Length: 3\r\n\r\nabc'; let i = 0; const next = () => { if (i < all.length) { c.write(all[i++]); setImmediate(next); } else c.end(); }; next(); });
  assert.strictEqual((await relay(page(bits.port)).pass(back(bits.port))).body.status, 418);
  const early = net.createServer((c) => { c.on('error', () => {}); t.after(() => c.destroy()); c.write('HTTP/1.1 418 x\r\nContent-Length: 0\r\n\r\n'); });
  await new Promise((res) => early.listen(0, '127.0.0.1', res));
  t.after(() => early.close());
  const port = early.address().port;
  let n = 0; // the second look at the listener gives the answer time to be there first
  assert.strictEqual((await relay(page(port), { whose: async () => { if (n++) await new Promise((res) => setTimeout(res, 60)); return OURS; } }).pass(back(port))).body.status, 418);
  // A few are fine.
  const few = await program(t, (c) => { c.write('HTTP/1.1 103 Early Hints\r\n\r\n'.repeat(3)); ok(c); });
  assert.strictEqual((await relay(page(few.port)).pass(back(few.port))).status, 200);
  assert.strictEqual(MAX_BODY, 65536);
});

test('one at a time in a window, few in all, and it lets go', async (t) => {
  const p = await program(t, null);
  const w = relay(page(p.port), { totalMs: 300 });
  const first = w.pass(back(p.port));
  assert.strictEqual((await w.pass(back(p.port))).body.code, 'BUSY');
  const more = Array.from({ length: 30 }, (_, i) => w.r.pass({ session: 's', index: String(i + 1), uid: 'u1', text: 'x' }));
  assert.ok((await Promise.all(more)).filter((r) => r.body.code === 'BUSY').length >= 22);
  await first;
  assert.strictEqual(w.r.busy.size, 0);
});

test('what is remembered has a limit and an end', async (t) => {
  let now = 1e6;
  const { r } = relay('', { now: () => now });
  for (let i = 0; i < 2000; i++) r._claim(`x${i}`);
  assert.throws(() => r._claim('one more'), /BUSY/, 'none is forgotten early');
  assert.throws(() => r._claim('x0'), /USED/);
  now += 25 * 3600 * 1000;
  r._claim('one more');
  assert.strictEqual(r.used.size, 1);
});

test('no error carries the paste', async () => {
  const boom = async () => { throw new Error(`failed for ${CODE}`); };
  for (const over of [{ facts: boom }, { capture: boom }, { cols: boom }, { whose: boom }, { connect: () => { throw new Error(CODE); } }, { ownPort: () => { throw new Error(CODE); } }]) {
    const w = relay(page(5), over);
    const r = await w.pass(back(5));
    assert.deepStrictEqual([r.status, r.body.code], [500, 'FAILED']);
    secret(r);
    assert.strictEqual(w.r.busy.size, 0);
    assert.strictEqual(w.r.used.size, 0);
  }
});

// The way by hand that docs/phone.md gives: past any proxy, and with the address in
// nobody's arguments.
const run = (cmd) => require('child_process').spawnSync(cmd, ['--version']).status === 0;
test('the line in docs/phone.md', { skip: process.platform !== 'linux' || !run('bash') || !run('curl') ? 'needs bash, curl and /proc' : false }, async (t) => {
  const fs = require('fs');
  const doc = fs.readFileSync(require('path').join(__dirname, '..', 'docs', 'phone.md'), 'utf8');
  const code = require('crypto').randomBytes(12).toString('hex'); // (no word that some other command line has in it)
  const [, line] = /```bash\n(read -r address;.*)\n```/.exec(doc);
  const args = () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && +p !== process.pid).map((p) => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'latin1'); } catch (_) { return ''; } });
  const proxy = await program(t, ok);
  for (const name of ['none', 'http_proxy', 'all_proxy']) {
    let seen = null;
    const p = await program(t, (c) => { seen = args().filter((a) => a.includes(code) || a.startsWith('curl')); ok(c); });
    const sh = require('child_process').spawn('bash', ['--norc', '-c', line], { env: { PATH: process.env.PATH, HOME: '/nonexistent', [name]: `http://127.0.0.1:${proxy.port}` }, stdio: ['pipe', 'ignore', 'pipe'] });
    sh.stdin.end(`${back(p.port, { more: '&x=[1]{a,b}' }).replace(CODE, code)}\n`);
    await new Promise((r) => sh.on('close', r));
    assert.strictEqual(p.got.length, 1, name);
    assert.ok(p.got[0].startsWith(`GET /oauth/callback?code=${code}&state=${STATE}&x=[1]{a,b} `), p.got[0]);
    assert.ok(seen.length, 'curl was seen');
    assert.ok(!seen.some((a) => a.includes(code)), 'the code is in the arguments of a process');
  }
  assert.strictEqual(proxy.got.length, 0);
});

// --- whose socket --------------------------------------------------------------

const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
const row = (addr, inode, st = '0A') => `   0: ${addr} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;
const P = ':1388'; // 5000
const A4 = `0100007F${P}`, ANY4 = `00000000${P}`, A6 = `${'0'.repeat(24)}01000000${P}`, ANY6 = `${'0'.repeat(32)}${P}`, MAPPED = `0000000000000000FFFF00000100007F${P}`;
// procs: pid -> inodes it holds, or an error code
const proc = (four, six, procs) => ({
  readFile: async (f) => { const t = f.endsWith('6') ? six : four; if (t instanceof Error) throw t; return HEAD + t; },
  readdir: async (d) => { const p = procs[d.split('/')[2]]; if (!Array.isArray(p)) throw Object.assign(new Error('x'), { code: p || 'ENOENT' }); return p.map((_, i) => String(i)); },
  readlink: async (f) => { const [, , pid, , fd] = f.split('/'); const i = procs[pid][fd]; if (i === null) throw new Error('gone'); return typeof i === 'number' ? `socket:[${i}]` : i; },
});
const ask = (hosts, four, six, procs, over = {}) => listeners(10, hosts, 5000, { platform: 'linux', files: proc(four, six, procs), children: () => new Map([[10, [11, 12]], [11, [13]], [1, [10, 99]]]), ...over });
const skip = !LE && 'the table is written for little-endian here';

test('every socket that could get it must be the window\'s', { skip }, async () => {
  const L4 = ['127.0.0.1'], both = ['127.0.0.1', '::1'];
  assert.deepStrictEqual(await ask(L4, row(A4, 7), '', { 13: ['/dev/null', null, 7] }), { who: 'ours', hosts: L4, inodes: ['7'], pids: [13] }, 'a grandchild has it');
  assert.strictEqual((await ask(L4, row(A4, 7), '', { 10: [7] })).who, 'ours');
  assert.strictEqual((await ask(L4, row(A4, 7), '', { 10: [], 99: [7] })).who, 'other');
  assert.strictEqual((await ask(L4, row(A4, 7), '', {})).who, 'other', 'nobody can be named');
  assert.strictEqual((await ask(L4, row(A4, 7), '', { 10: [], 11: 'EACCES' })).who, 'other', 'one can\'t be looked into');
  assert.strictEqual((await ask(L4, row(A4, 7), '', { 11: 'EACCES', 12: [7] })).who, 'ours', 'but another has it');
  for (const beside of [[row(ANY4, 8), ''], ['', row(ANY6, 8)], ['', row(MAPPED, 8)], [row(A4, 8), '']]) {
    assert.strictEqual((await ask(L4, row(A4, 7) + beside[0], beside[1], { 10: [7], 99: [8] })).who, 'other');
    assert.strictEqual((await ask(L4, row(A4, 7) + beside[0], beside[1], { 10: [7], 12: [8] })).who, 'ours');
  }
  // On ::1 only, which 127.0.0.1 doesn't reach.
  assert.strictEqual((await ask(L4, row(A4, 7), row(A6, 8), { 10: [7], 99: [8] })).who, 'ours');
  assert.strictEqual((await ask(both, row(A4, 7), row(A6, 8), { 10: [7], 99: [8] })).who, 'other');
  assert.deepStrictEqual((await ask(both, '', row(A6, 8), { 10: [8] })).hosts, ['::1']);
  assert.deepStrictEqual((await ask(both, '', row(ANY6, 8), { 10: [8] })).hosts, both);
  // Other ports, other addresses, and connections that don't listen.
  assert.strictEqual((await ask(L4, row('0100007F:1389', 7) + row(`0200007F${P}`, 8) + row(A4, 9, '01'), '', { 10: [7, 8, 9] })).who, 'none');
});

test('where it can\'t be told, or takes too long', { skip }, async () => {
  const none = Object.assign(new Error('x'), { code: 'ENOENT' }), full = Object.assign(new Error('x'), { code: 'EMFILE' });
  const L4 = ['127.0.0.1'];
  assert.strictEqual((await ask(L4, none, '', {})).who, 'unknown');
  assert.strictEqual((await ask(L4, row(A4, 7), none, { 10: [7] })).who, 'ours', 'no IPv6');
  assert.strictEqual((await ask(L4, full, '', {})).who, 'other', 'a failure lets nobody in');
  assert.strictEqual((await ask(L4, row(A4, 7), full, { 10: [7] })).who, 'other');
  for (const platform of ['darwin', 'win32']) assert.strictEqual((await ask(L4, row(A4, 7), '', {}, { platform })).who, 'unknown');
  assert.strictEqual((await listeners(0, L4, 5000, { platform: 'linux' })).who, 'unknown', 'an engine that names no process');
  let t = 0;
  assert.strictEqual((await ask(L4, row(A4, 7), '', { 10: Array(500).fill('/dev/null').concat(7) }, { now: () => (t += 100) })).who, 'other');
});

test('the real table', { skip: process.platform !== 'linux' && 'needs /proc' }, async (t) => {
  // Longer than the piece that one read gives (node 18's readFile takes it for all).
  for (let i = 0; i < 40; i++) await program(t, ok);
  for (const host of ['127.0.0.1', '0.0.0.0', '::', '::1']) {
    let p;
    try { p = await program(t, ok, host); } catch (_) { continue; }
    const to = host === '::1' ? '::1' : '127.0.0.1';
    const r = await listeners(process.pid, [to], p.port);
    assert.deepStrictEqual([r.who, r.hosts], ['ours', [to]], host);
    const kid = require('child_process').spawn('sleep', ['30']);
    assert.strictEqual((await listeners(kid.pid, [to], p.port)).who, 'other', host);
    kid.kill();
  }
  assert.strictEqual((await listeners(process.pid, ['127.0.0.1'], 1)).who, 'none');
  assert.ok(receivers('127.0.0.1', 80).every((a) => /^(?:[0-9A-F]{8}|[0-9A-F]{32}):0050$/.test(a)));
});

test('the window\'s width, from either engine', async () => {
  const tmux = { _t: (x) => `=${x}`, _run: async (a) => { assert.deepStrictEqual(a.slice(0, 3), ['list-panes', '-t', '=s:3']); return '03|10\n13|45\n'; } };
  assert.strictEqual(await windowCols(tmux, 's', '3'), 45);
  assert.strictEqual(await windowCols({ _t: String, _run: async () => { throw new Error('gone'); } }, 's', '3'), 0);
  assert.strictEqual(await windowCols({ _ls: async () => [{ target: 's:3', cols: 77 }] }, 's', '3'), 77);
  assert.strictEqual(await windowCols({ _ls: async () => [] }, 's', '3'), 0);
});
