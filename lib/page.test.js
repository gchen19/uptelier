'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const staticGzip = require('./static-gzip');
const { createPage } = require('./page');
const { pageCsp } = require('./page-csp');

const PUBLIC = path.join(__dirname, '..', 'public');
const LONG = 'public, max-age=2592000';
const HTML = '<meta name="hearthbay-page" content=""><link href="a.css?v=auto"><script>load(\'/b.js?v=auto\')</script><script src="/gone.js?v=7"></script>';

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-page-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let at = Date.now() / 1000 - 1000;
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); fs.utimesSync(f, ++at, at); };
  write('index.html', HTML); write('a.css', 'a{}'); write('b.js', 'b()');
  return { dir, write };
}
const versionIn = (html, name) => (new RegExp(`${name.replace('.', '\\.')}\\?v=(\\w+)`).exec(html) || [])[1];

test('a script or style sheet has a new address when, and only when, it changes', (t) => {
  const { dir, write } = folder(t);
  const page = createPage(dir);
  const one = page.read();
  assert.strictEqual(versionIn(one.html, 'a.css'), page.versionOf('/a.css'));
  assert.strictEqual(versionIn(one.html, 'b.js'), page.versionOf('/b.js'));
  assert.strictEqual(versionIn(one.html, 'gone.js'), 'none');
  assert.ok(one.html.includes(`<meta name="hearthbay-page" content="${one.version}">`), one.html);
  assert.strictEqual(page.read(), one, 'made once');
  write('a.css', 'a{color:red}');
  const two = page.read();
  assert.notStrictEqual(versionIn(two.html, 'a.css'), versionIn(one.html, 'a.css'));
  assert.strictEqual(versionIn(two.html, 'b.js'), versionIn(one.html, 'b.js'));
  assert.notStrictEqual(two.version, one.version, 'the page is another one, too');
  // The same files on another day (a fresh checkout) are the same page.
  write('a.css', 'a{}'); write('b.js', 'b()');
  assert.strictEqual(page.read().version, one.version);
  write('index.html', `${HTML}!`);
  assert.notStrictEqual(page.read().version, one.version);
});

test('only files of the folder have a version', (t) => {
  const { dir } = folder(t);
  const page = createPage(dir);
  for (const p of ['/nope.js', '/', '/../../etc/passwd', '/a\0.css']) assert.strictEqual(page.versionOf(p), null, p);
});

test('the page as served: its own scripts are allowed, asked for each time, kept while it is the same', async (t) => {
  const { dir, write } = folder(t);
  const page = createPage(dir), csp = pageCsp(dir, page);
  const app = express();
  app.use(page.serve);
  app.use(staticGzip(dir, { versionOf: page.versionOf }));
  app.use(express.static(dir, { cacheControl: false, setHeaders: (res) => res.setHeader('Cache-Control', staticGzip.cacheControlFor(res.req, page.versionOf)) }));
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  t.after(() => s.close());
  const get = (p, headers = {}, method = 'GET') => new Promise((r, no) => http.request({ host: '127.0.0.1', port: s.address().port, path: p, headers, method }, (res) => {
    const got = []; res.on('data', (c) => got.push(c)); res.on('end', () => r({ status: res.statusCode, headers: res.headers, body: Buffer.concat(got) }));
  }).on('error', no).end());

  const gz = { 'accept-encoding': 'gzip, br' };
  for (const p of ['/', '/index.html', '/?s=claude-hub&i=3']) {
    const a = await get(p), b = await get(p, gz);
    assert.strictEqual(a.body.toString(), page.read().html, p);
    assert.strictEqual(zlib.gunzipSync(b.body).toString(), page.read().html, p);
    for (const r of [a, b]) {
      assert.match(r.headers['content-type'], /^text\/html; charset=utf-8$/i);
      assert.strictEqual(r.headers['cache-control'], 'public, max-age=0');
      assert.strictEqual(r.headers.vary, 'Accept-Encoding');
    }
  }
  const { etag } = (await get('/', gz)).headers;
  const again = await get('/', { ...gz, 'if-none-match': etag });
  assert.deepStrictEqual([again.status, again.body.length], [304, 0]);
  assert.strictEqual((await get('/', gz, 'HEAD')).body.length, 0);
  // The address of a script is in an inline script: the policy goes by what is sent.
  const inline = (html) => `'sha256-${crypto.createHash('sha256').update(/<script>(.*?)<\/script>/.exec(html)[1]).digest('base64')}'`;
  assert.ok(csp('/').includes(inline(page.read().html)), csp('/'));

  // Kept for long under the version it has. Not under another one: an old page asks for that.
  const css = `/a.css?v=${page.versionOf('/a.css')}`;
  assert.strictEqual((await get(css)).headers['cache-control'], LONG);
  assert.strictEqual((await get('/a.css?v=56')).headers['cache-control'], 'public, max-age=0');
  write('a.css', 'a{color:red}'.repeat(200)); // (large enough for gzip, now)
  assert.strictEqual((await get(css)).headers['cache-control'], 'public, max-age=0');
  assert.strictEqual((await get(css, gz)).headers['cache-control'], 'public, max-age=0');
  assert.strictEqual((await get(`/a.css?v=${page.versionOf('/a.css')}`, gz)).headers['cache-control'], LONG);
  const now = await get('/', { ...gz, 'if-none-match': etag });
  assert.strictEqual(now.status, 200, 'a changed style sheet is a changed page');
  assert.ok(csp('/').includes(inline(zlib.gunzipSync(now.body).toString())));
});

test('no script or style sheet of the real page has a number to raise by hand', () => {
  const { html, version } = createPage(PUBLIC).read();
  const all = [...html.matchAll(/[\w./-]+\.(?:js|css)\?v=([^"'\s]*)/g)];
  assert.ok(all.length >= 14, String(all.length));
  for (const [what, v] of all) assert.match(v, /^[0-9a-f]{16}$/, what);
  assert.ok(html.includes(`<meta name="hearthbay-page" content="${version}">`));
});
