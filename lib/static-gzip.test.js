const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const staticGzip = require('./static-gzip');

function serve(root) {
  const app = express();
  app.use(staticGzip(root));
  app.use(express.static(root));
  return new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
}
function get(server, p, headers = {}) {
  return new Promise((ok, no) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', no);
  });
}

test('gzips text assets for gzip clients, round-trips, honours ETag', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sgz-')));
  const big = 'console.log("hello");\n'.repeat(2000);
  fs.mkdirSync(path.join(root, 'vendor'));
  fs.writeFileSync(path.join(root, 'vendor', 'a.js'), big);
  fs.writeFileSync(path.join(root, 'tiny.js'), 'x()');
  fs.writeFileSync(path.join(root, 'pic.png'), Buffer.alloc(4096));
  const s = await serve(root);
  t.after(() => { s.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const r = await get(s, '/vendor/a.js', { 'accept-encoding': 'gzip, deflate, br' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['content-encoding'], 'gzip');
  assert.match(r.headers['content-type'], /javascript/);
  assert.ok(r.body.length < big.length / 4, `${r.body.length} vs ${big.length}`);
  assert.strictEqual(zlib.gunzipSync(r.body).toString(), big);

  const again = await get(s, '/vendor/a.js', { 'accept-encoding': 'gzip', 'if-none-match': r.headers.etag });
  assert.strictEqual(again.status, 304);

  // No gzip in Accept-Encoding, tiny files, and binary types fall through.
  const plain = await get(s, '/vendor/a.js');
  assert.strictEqual(plain.headers['content-encoding'], undefined);
  assert.strictEqual(plain.body.toString(), big);
  assert.strictEqual((await get(s, '/tiny.js', { 'accept-encoding': 'gzip' })).headers['content-encoding'], undefined);
  assert.strictEqual((await get(s, '/pic.png', { 'accept-encoding': 'gzip' })).headers['content-encoding'], undefined);
  // Traversal can't escape the root.
  assert.notStrictEqual((await get(s, '/..%2f..%2fwindows%2fwin.ini', { 'accept-encoding': 'gzip' })).headers['content-encoding'], 'gzip');

  // A changed file is re-compressed.
  const next = big + '// v2\n';
  fs.writeFileSync(path.join(root, 'vendor', 'a.js'), next);
  const fut = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(root, 'vendor', 'a.js'), fut, fut);
  const r2 = await get(s, '/vendor/a.js', { 'accept-encoding': 'gzip' });
  assert.strictEqual(zlib.gunzipSync(r2.body).toString(), next);
  assert.notStrictEqual(r2.headers.etag, r.headers.etag);
});

test('cache lifetime: the version it has long, vendor a day, the rest revalidates', () => {
  const { cacheControlFor } = staticGzip;
  const versionOf = (p) => ({ '/chat-view.js': 'abc', '/vendor/fonts/fonts.css': 'def' })[p] || null;
  assert.strictEqual(cacheControlFor({ path: '/chat-view.js', query: { v: 'abc' } }, versionOf), 'public, max-age=2592000');
  assert.strictEqual(cacheControlFor({ path: '/vendor/fonts/fonts.css', query: { v: 'def' } }, versionOf), 'public, max-age=2592000');
  // Today's file under the version of an old page would stay wrong for weeks.
  assert.strictEqual(cacheControlFor({ path: '/chat-view.js', query: { v: '2' } }, versionOf), 'public, max-age=0');
  assert.strictEqual(cacheControlFor({ path: '/vendor/modelviewer.js', query: { v: '3' } }, versionOf), 'public, max-age=86400');
  assert.strictEqual(cacheControlFor({ path: '/vendor/xterm/xterm.js', query: {} }), 'public, max-age=86400');
  assert.strictEqual(cacheControlFor({ path: '/index.html', query: {} }), 'public, max-age=0');
  assert.strictEqual(cacheControlFor({ path: '/', query: {} }), 'public, max-age=0');
});

test('wasm and .mjs: right types, compressed once however many ask, conditional and HEAD answers', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sgz-')));
  fs.writeFileSync(path.join(root, 'k.wasm'), Buffer.alloc(300000, 7));
  fs.writeFileSync(path.join(root, 'm.mjs'), 'export const a = 1;\n'.repeat(200));
  let runs = 0;
  const app = express();
  app.use(staticGzip(root, { gzip: (b, o, cb) => { runs++; setTimeout(() => zlib.gzip(b, o, cb), 30); } }));
  app.use(express.static(root));
  const s = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
  t.after(() => { s.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const gz = { 'accept-encoding': 'gzip' };

  const all = await Promise.all([1, 2, 3, 4].map(() => get(s, '/k.wasm', gz)));
  assert.strictEqual(runs, 1);
  for (const r of all) {
    assert.strictEqual(r.headers['content-type'], 'application/wasm');
    assert.strictEqual(zlib.gunzipSync(r.body).length, 300000);
  }
  assert.match((await get(s, '/m.mjs', gz)).headers['content-type'], /javascript/);
  assert.strictEqual(runs, 2);

  const head = await new Promise((ok, no) => {
    http.request({ method: 'HEAD', host: '127.0.0.1', port: s.address().port, path: '/k.wasm', headers: gz }, (r) => { r.resume(); ok(r); }).on('error', no).end();
  });
  assert.strictEqual(head.statusCode, 200);
  assert.strictEqual(+head.headers['content-length'], all[0].body.length);

  // Not changed: by tag (also in a list) and by date, with no body.
  const { etag, 'last-modified': date } = all[0].headers;
  for (const h of [{ 'if-none-match': etag }, { 'if-none-match': `"x", ${etag}` }, { 'if-modified-since': date }]) {
    const r = await get(s, '/k.wasm', { ...gz, ...h });
    assert.strictEqual(r.status, 304, JSON.stringify(h));
    assert.strictEqual(r.body.length, 0);
  }
  // Another tag counts even when the date would say unchanged.
  assert.strictEqual((await get(s, '/k.wasm', { ...gz, 'if-none-match': '"old"', 'if-modified-since': date })).status, 200);
  assert.strictEqual(runs, 2);
});
