// The console module of node-pty 1.1.0 is replaced on Windows (see
// scripts/postinstall.js for why). Checked on every system: with an install of
// its own, and that what npm fetched has the fix.
//
//   node --test lib/postinstall.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { replaceConsoleModule } = require('../scripts/postinstall');

const MODULES = path.join(__dirname, '..', 'node_modules');
const module_ = (pkg, arch) => path.join(MODULES, pkg, 'prebuilds', `win32-${arch}`, 'conpty.node');
// Text in a compiled Windows file: one byte or two per letter.
const has = (file, text) => { const b = fs.readFileSync(file); return b.includes(text, 0, 'latin1') || b.includes(text, 0, 'utf16le'); };
const FAULT = 'remove_pty_baton(baton->id)'; // what the assert() would print

test('node-pty 1.1.0: the console module is the fixed one, and nothing else changes', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-post-')));
  const put = (rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  try {
    const pkg = put('node-pty/package.json', '{"version":"1.1.0"}');
    const old = put('node-pty/prebuilds/win32-x64/conpty.node', 'old');
    const dll = put('node-pty/prebuilds/win32-x64/conpty/conpty.dll', 'old dll');
    const built = put('node-pty/build/Release/conpty.node', 'old, built here');
    const other = put('node-pty/prebuilds/win32-arm64/conpty.node', 'old arm');
    assert.throws(() => replaceConsoleModule(dir, 'x64'), /ENOENT/, 'nothing to replace it with');
    put('node-pty-fixed/prebuilds/win32-x64/conpty.node', 'new');
    put('node-pty-fixed/prebuilds/win32-x64/conpty/conpty.dll', 'new dll');
    assert.deepStrictEqual(replaceConsoleModule(dir, 'x64').sort(), [built, old].sort());
    assert.deepStrictEqual([old, dll, built, other].map((f) => fs.readFileSync(f, 'utf8')), ['new', 'old dll', 'new', 'old arm']);
    assert.deepStrictEqual(replaceConsoleModule(dir, 'x64'), [], 'once is enough');
    // Another version has its own.
    fs.writeFileSync(old, 'its own'); fs.writeFileSync(pkg, '{"version":"1.2.0"}');
    assert.deepStrictEqual(replaceConsoleModule(dir, 'x64'), []);
    assert.strictEqual(fs.readFileSync(old, 'utf8'), 'its own');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('what npm fetched has the fix, and on Windows it is in place', () => {
  for (const arch of ['x64', 'arm64']) assert.ok(!has(module_('node-pty-fixed', arch), FAULT), `${arch}: the fixed module still has the fault`);
  if (process.platform === 'win32') assert.ok(!has(module_('node-pty', process.arch), FAULT), 'npm ci left the faulty module in place');
  else assert.ok(has(module_('node-pty', 'x64'), FAULT), 'the fault is gone from node-pty itself: drop the replacement');
});
