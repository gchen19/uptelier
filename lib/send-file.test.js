'use strict';
// Reading a file that was checked just before (lib/send-file.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openFile } = require('./send-file');

test('what is opened is the file that was checked, not one a link leads to by now', { skip: process.platform === 'win32' && 'links need rights there' }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-send-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, 'a.txt'), secret = path.join(dir, 'secret');
  fs.writeFileSync(a, 'a'); fs.writeFileSync(secret, 's');
  const { fh, st } = await openFile(a);
  assert.strictEqual(st.size, 1);
  await fh.close();
  fs.unlinkSync(a); fs.symlinkSync(secret, a);
  await assert.rejects(openFile(a), { status: 409 });
  // A folder on the way that became a link.
  fs.mkdirSync(path.join(dir, 'real')); fs.writeFileSync(path.join(dir, 'real/f'), 'f'); fs.symlinkSync('real', path.join(dir, 'way'));
  await assert.rejects(openFile(path.join(dir, 'way/f')), { status: 409 });
  await assert.rejects(openFile(path.join(dir, 'real')), (e) => e.status === 400 || e.code === 'EISDIR');
});
