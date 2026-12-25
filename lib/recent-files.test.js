const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recentFiles } = require('./recent-files');
const { buildDenyConfig } = require('./filebrowser');

function tree(t, files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recent-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now() / 1000;
  for (const [rel, ago] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'x');
    fs.utimesSync(abs, now - ago, now - ago);
  }
  return root;
}
const names = (r) => r.entries.map((e) => e.path);

test('recent files: newest first across folders, noise left out', async (t) => {
  const root = tree(t, {
    'readme.md': 500, 'cad/bracket.step': 5, 'cad/bracket.py': 20, 'pcb/main.kicad_pcb': 60,
    'node_modules/x/index.js': 1, '.git/HEAD': 1, '.cache/y.png': 1, 'pcb/main-backups/a.zip': 1, '__pycache__/a.pyc': 1, 'a.py~': 1,
    // A build folder: its exports count, its code does not.
    'build/fab/top.gtl': 10, 'build/bundle.js': 2,
  });
  const r = await recentFiles(root);
  assert.deepStrictEqual(names(r), ['cad/bracket.step', 'build/fab/top.gtl', 'cad/bracket.py', 'pcb/main.kicad_pcb', 'readme.md']);
  assert.strictEqual(r.truncated, false);
  assert.strictEqual(r.entries[0].viewer, 'cad');
  assert.strictEqual(r.entries[2].kind, 'text');
});

test('recent files: denied names and links stay out', async (t) => {
  const outside = tree(t, { 'secret.txt': 1 });
  const root = tree(t, { 'a.txt': 9, '.env': 1, 'id_rsa': 1, 'kept-back/x.txt': 1, 'deep/server.key': 1 });
  try {
    fs.symlinkSync(outside, path.join(root, 'link'), 'dir');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
  } catch (_) { /* Windows without the right to make links */ }
  // (Not 'private': on a Mac the temporary folder itself is in /private.)
  assert.deepStrictEqual(names(await recentFiles(root, { denyConfig: buildDenyConfig(['kept-back']) })), ['a.txt']);
});

test('recent files: bounded on a big tree, and says so', async (t) => {
  const files = {};
  for (let i = 0; i < 60; i++) files[`d${i}/f.txt`] = i;
  const root = tree(t, { 'top.txt': 1000, ...files });
  const some = await recentFiles(root, { maxDirs: 9 });
  assert.strictEqual(some.truncated, true);
  assert.ok(names(some).includes('top.txt')); // the level nearest the root comes first
  const few = await recentFiles(root, { max: 3 });
  assert.deepStrictEqual(names(few), ['d0/f.txt', 'd1/f.txt', 'd2/f.txt']);
});
