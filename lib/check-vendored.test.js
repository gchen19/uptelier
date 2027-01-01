'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { packages, vendored, known } = require('../scripts/check-vendored');

test('the bundled libraries and their versions are read from VERSION.txt', () => {
  assert.deepStrictEqual(packages('@a/b 1.2.3, https://www.npmjs.com/package/@a/b, MIT. x.js of @a/c 0.4.0 and y.'), [{ name: '@a/b', version: '1.2.3' }, { name: '@a/c', version: '0.4.0' }]);
  assert.deepStrictEqual(packages('presets: from a project (trunk, 2026-12), https://github.com/x/y'), []);
  const { found, unknown } = vendored();
  for (const n of ['dompurify', 'marked', 'mermaid', 'pdfjs-dist', 'three', '@xterm/xterm']) assert.ok(found.some((p) => p.name === n), n);
  // Something new in public/vendor: give it a VERSION.txt, if it is from npm.
  assert.deepStrictEqual(unknown.sort(), ['ecadviewer.js', 'fonts', 'kicanvas', 'modelviewer.js', 'ooxml-presets', 'qrcode']);
});

test('what osv.dev knows is told; an answer that is none is no "all well"', async () => {
  const list = [{ name: 'a', version: '1.0.0' }, { name: 'b', version: '2.0.0' }];
  const says = (ok, body) => async () => ({ ok, status: 500, json: async () => body });
  assert.deepStrictEqual(await known(list, says(true, { results: [{}, { vulns: [{ id: 'X-1' }] }] })), [{ name: 'b', version: '2.0.0', ids: ['X-1'] }]);
  await assert.rejects(known(list, says(false)), /500/);
  await assert.rejects(known(list, says(true, { results: [] })), /another number/);
});
