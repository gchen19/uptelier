'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pageCsp, inlineHashes } = require('./page-csp');

const PUBLIC = path.join(__dirname, '..', 'public');
const sha = (s) => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`;

test('inline scripts and handlers are found, as the browser reads them', () => {
  const html = '<!-- <b onclick="no()"> --><script>one\r\ntwo</script><script src="/x.js"></script>'
    + '<b class="a > b" onclick="f(&quot;x&quot;)">text onclick="no()"</b><i onclick=\'g()\'></i>';
  assert.deepStrictEqual(inlineHashes(html), [sha('one\ntwo'), sha('f("x")'), sha('g()')]);
});

test('no page is served with a script the policy refuses', () => {
  const csp = pageCsp(PUBLIC);
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const value = csp('/');
  const handlers = [...html.matchAll(/\son(?:click|change|input|submit|keydown|load|error)="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(handlers.length > 20);
  for (const h of handlers) assert.ok(value.includes(sha(h.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'))), h);
  assert.doesNotMatch(value, /'unsafe-inline'|'unsafe-eval'/);
  assert.strictEqual(csp('/index.html'), value);
});

test('everything else gets the policy without exceptions', () => {
  const csp = pageCsp(PUBLIC);
  for (const p of ['/viewers/doc.js', '/api/windows', '/../server.js', '/nope.html']) {
    assert.match(csp(p), /script-src 'self' 'wasm-unsafe-eval';/, p);
    assert.match(csp(p), /frame-ancestors 'self'/, p);
  }
});

test('a changed page is read again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-csp-'));
  try {
    const f = path.join(dir, 'index.html');
    fs.writeFileSync(f, '<script>a</script>');
    const csp = pageCsp(dir);
    assert.ok(csp('/').includes(sha('a')));
    fs.writeFileSync(f, '<script>bb</script>');
    assert.ok(csp('/').includes(sha('bb')));
    assert.ok(!csp('/').includes(sha('a')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
