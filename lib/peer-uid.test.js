'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const { peerTrusted, parseTable, hexAddrs, trustedUids, shared, trusted } = require('./peer-uid');
const netguard = require('./netguard');

const S = { remoteAddress: '127.0.0.1', remotePort: 40000, localAddress: '127.0.0.1', localPort: 7682 };
const LE = require('os').endianness() === 'LE';
const skip = !LE && 'the table is written for little-endian here';
const row = (l, r, st, uid) => `   1: ${l} ${r} ${st} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 99 1 0000000000000000 100 0 0 10 0`;
const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const US = '0100007F:1E02', THEM = '0100007F:9C40';
const ask = (rows, over, o) => peerTrusted({ ...S, ...over }, { platform: 'linux', wsl: false, uids: () => new Set([0, 1000]),
  tables: typeof rows === 'function' ? rows : async () => parseTable([HEAD, ...rows].join('\n')), ...o });

test('whose connection it is decides', { skip }, async () => {
  const ours = row(US, THEM, '01', 1000);
  assert.strictEqual(await ask([ours, row(THEM, US, '01', 0)]), true);
  assert.strictEqual(await ask([ours, row(THEM, US, '01', 1000)]), true);
  assert.strictEqual(await ask([ours, row(THEM, US, '01', 65534)]), false);
});

test('a closed socket reads as uid 0 and is not believed', { skip }, async () => {
  for (const st of ['04', '05', '06', '07']) assert.strictEqual(await ask([row(US, THEM, '08', 1000), row(THEM, US, st, 0)]), false, st);
  assert.strictEqual(await ask([row(US, THEM, '08', 1000)]), false, 'the other end is gone');
  assert.strictEqual(await ask([]), false, 'both are');
  assert.strictEqual(await ask([], { remoteAddress: undefined }), false);
});

test('a line missing from one reading is looked for again; missing for good is no', { skip }, async () => {
  let n = 0;
  const later = async () => parseTable([row(US, THEM, '01', 1000), ...(n++ ? [row(THEM, US, '01', 0)] : [])].join('\n'));
  assert.strictEqual(await ask(later), true);
  assert.strictEqual(await ask([row(US, THEM, '01', 1000)]), false);
  assert.strictEqual(await ask([row(US, THEM, '01', 1000)], {}, { wsl: true }), null, 'WSL: the other end is in Windows');
});

test('where it can\'t be told, it says so; a failure lets nobody in', { skip }, async () => {
  assert.strictEqual(await ask([], { remoteAddress: '192.168.1.5' }), null);
  assert.strictEqual(await peerTrusted(S, { platform: 'darwin' }), null);
  assert.strictEqual(await ask(async () => null), null, 'no such table');
  assert.strictEqual(await ask(async () => { throw Object.assign(new Error('x'), { code: 'EMFILE' }); }), false);
});

test('addresses are written as the kernel does', { skip }, () => {
  assert.deepStrictEqual(hexAddrs('127.0.0.1', 7682), [US, '0000000000000000FFFF00000100007F:1E02']);
  assert.deepStrictEqual(hexAddrs('::ffff:127.0.0.1', 7682), hexAddrs('127.0.0.1', 7682));
  assert.deepStrictEqual(hexAddrs('::1', 1), ['00000000000000000000000001000000:0001']);
});

test('the user tailscaled runs as counts too', () => {
  assert.ok(trustedUids(() => ({ uid: 777 })).has(777));
  assert.ok(!trustedUids(() => { throw new Error('none'); }).has(777));
});

test('all who ask during a reading share the next one, which begins after they asked', async () => {
  let begun = 0; const ends = [];
  const read = shared(() => { const n = ++begun; return new Promise((r) => ends.push(() => r(n))); });
  const tick = () => new Promise((r) => setImmediate(r));
  const a = read(); await tick();
  const more = Array.from({ length: 500 }, () => read()); await tick();
  assert.strictEqual(begun, 1);
  ends[0](); assert.strictEqual(await a, 1); await tick();
  ends[1]();
  assert.deepStrictEqual([...new Set(await Promise.all(more))], [2]);
  assert.strictEqual(begun, 2);
});

test('this process\'s own connections are its own, over IPv4 and IPv6', { skip: process.platform !== 'linux' }, async () => {
  for (const host of ['127.0.0.1', '::1', '::']) {
    if (host !== '127.0.0.1' && !fs.existsSync('/proc/net/if_inet6')) continue;
    const got = await new Promise((resolve, reject) => {
      const srv = net.createServer((c) => { c.on('error', () => {}); trusted(c).then((v) => { resolve(v); c.destroy(); srv.close(); }); });
      srv.on('error', reject);
      srv.listen(0, host, () => net.connect(srv.address().port, host === '::' ? '127.0.0.1' : host).on('error', () => {}));
    });
    assert.strictEqual(got, true, host);
  }
});

test('the guard asks for requests and for WebSockets', { skip: process.platform !== 'linux' }, async () => {
  const allowed = { wildcard: false, hosts: new Set(['localhost']), maybeRefresh() {} };
  const req = (socket) => ({ method: 'GET', url: '/', headers: { host: 'localhost', 'tailscale-user-login': 'me@x' }, socket });
  const closed = () => ({ write() {}, destroy() { this.gone = true; } }); // no addresses: closed before we looked
  const code = (r) => new Promise((resolve) => netguard.expressGuard(allowed, 'me@x')(r, { status: (s) => ({ json: () => resolve(s) }) }, () => resolve('next')));
  assert.strictEqual(await code(req(closed())), 403);
  const s = closed();
  assert.strictEqual(await netguard.upgradeAllowed(req(s), s, allowed, 'me@x'), false);
  assert.ok(s.gone);
  // And over the network: this user's own.
  const srv = http.createServer((q, r) => code(q).then((c) => r.end(String(c))));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const got = await new Promise((r) => http.get({ port: srv.address().port, host: '127.0.0.1', agent: false, headers: { host: 'localhost', 'tailscale-user-login': 'me@x' } }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => r(b)); }));
  srv.close();
  assert.strictEqual(got, 'next');
});
