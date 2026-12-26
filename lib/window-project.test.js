'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { Projects, findProject, ownFolder } = require('./window-project');

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-project-')));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const at = (...p) => path.join(dir, ...p);
const mk = (...p) => { fs.mkdirSync(at(...p), { recursive: true }); return at(...p); };
const noGit = spawnSync('git', ['--version']).status !== 0 && 'needs git';
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { cwd, stdio: 'pipe' });
const repo = (...p) => { const d = mk(...p); git(d, 'init', '-q'); git(d, 'commit', '-q', '--allow-empty', '-m', 'x'); return d; };

test('a repository: its root, and the path below it', { skip: noGit }, async () => {
  const r = repo('app');
  assert.deepStrictEqual(await findProject(r), { key: r, name: 'app', sub: '' });
  assert.deepStrictEqual(await findProject(r + path.sep), { key: r, name: 'app', sub: '' });
  assert.deepStrictEqual(await findProject(mk('app', 'a', 'b')), { key: r, name: 'app', sub: 'a/b' });
  assert.deepStrictEqual(await findProject(at('app', 'gone', 'x')), { key: r, name: 'app', sub: 'gone/x' }, 'a folder that was deleted');
});

test('linked worktrees share the main one\'s key, wherever they are', { skip: noGit }, async () => {
  const r = repo('main');
  git(r, 'worktree', 'add', '-q', at('main-fix'));
  git(r, 'worktree', 'add', '-q', at('main', '.claude', 'worktrees', 'topic'));
  assert.deepStrictEqual(await findProject(at('main-fix')), { key: r, name: 'main', sub: 'main-fix' });
  assert.deepStrictEqual(await findProject(mk('main-fix', 'lib')), { key: r, name: 'main', sub: 'main-fix' });
  assert.deepStrictEqual(await findProject(at('main', '.claude', 'worktrees', 'topic')), { key: r, name: 'main', sub: 'topic' });
});

test('a submodule is its own project, and so are its worktrees', { skip: noGit }, async () => {
  repo('part');
  const outer = repo('outer');
  git(outer, 'submodule', '--quiet', 'add', at('part'), 'sub');
  assert.deepStrictEqual(await findProject(at('outer', 'sub')), { key: at('outer', 'sub'), name: 'sub', sub: '' });
  git(at('outer', 'sub'), 'worktree', 'add', '-q', at('sub-fix'));
  assert.deepStrictEqual(await findProject(at('sub-fix')), { key: at('outer', 'sub'), name: 'sub', sub: 'sub-fix' });
});

test('bare main repositories have a sensible name', { skip: noGit }, async () => {
  const r = repo('src');
  git(dir, 'clone', '-q', '--bare', r, at('proj.git'));
  git(at('proj.git'), 'worktree', 'add', '-q', at('wt1'));
  assert.deepStrictEqual(await findProject(at('wt1')), { key: at('proj.git'), name: 'proj', sub: 'wt1' });
  assert.deepStrictEqual(await findProject(at('proj.git')), { key: at('proj.git'), name: 'proj', sub: '' });
  mk('tidy');
  git(dir, 'clone', '-q', '--bare', r, at('tidy', '.bare'));
  fs.writeFileSync(at('tidy', '.git'), 'gitdir: ./.bare\n');
  git(at('tidy'), 'worktree', 'add', '-q', at('tidy', 'one'));
  assert.deepStrictEqual(await findProject(at('tidy', 'one')), { key: at('tidy'), name: 'tidy', sub: 'one' });
  assert.deepStrictEqual(await findProject(at('tidy')), { key: at('tidy'), name: 'tidy', sub: '' });
});

test('no repository, or a broken one: the folder', async () => {
  const d = mk('plain', 'x');
  assert.deepStrictEqual(await findProject(d), { key: d, name: 'x', sub: '' });
  assert.deepStrictEqual(await findProject(at('never')), { key: at('never'), name: 'never', sub: '' });
  const b = mk('broken');
  for (const text of ['', 'nonsense', 'gitdir: ', `gitdir: ${at('gone', 'worktrees', 'x')}`]) {
    fs.writeFileSync(at('broken', '.git'), text);
    assert.deepStrictEqual(await findProject(b), { key: b, name: 'broken', sub: '' }, text);
  }
});

test('a link to a repository has the repository\'s key', { skip: noGit || (process.platform === 'win32' && 'links need a right there') }, async () => {
  const r = repo('real');
  fs.symlinkSync(r, at('link'));
  assert.deepStrictEqual(await findProject(at('link')), { key: r, name: 'real', sub: '' });
});

test('shares, distros and the other system\'s paths are never looked at', async () => {
  const io = new Proxy({}, { get: (_, k) => () => { throw new Error(`looked: ${String(k)}`); } });
  const on = (platform, p) => findProject(p, { platform, io });
  assert.deepStrictEqual(await on('win32', '\\\\nas\\share\\proj'), { key: '\\\\nas\\share\\proj', name: 'proj', sub: '' });
  assert.deepStrictEqual(await on('win32', '\\\\wsl.localhost\\Ubuntu\\home\\x\\proj\\'), { key: '\\\\wsl.localhost\\Ubuntu\\home\\x\\proj', name: 'proj', sub: '' });
  assert.strictEqual((await on('win32', '\\\\?\\C:\\proj')).name, 'proj');
  assert.strictEqual((await on('win32', '/home/x/proj')).name, 'proj');
  assert.strictEqual((await on('linux', 'C:\\work\\proj')).name, 'proj');
  assert.deepStrictEqual(ownFolder('C:\\', 'win32'), { key: 'C:\\', name: 'C:\\', sub: '' });
  assert.deepStrictEqual(ownFolder('/', 'linux'), { key: '/', name: '/', sub: '' });
  // Nor through a .git file that points there.
  const asked = [];
  const disk = {
    stat: async (p) => { asked.push(p); if (p !== 'C:\\proj\\.git') throw new Error('none'); return { isDirectory: () => false, isFile: () => true, size: 40 }; },
    readFile: async (p) => { asked.push(p); return 'gitdir: //evil/share/.git/worktrees/x\n'; },
    realpath: async (p) => { asked.push(p); return p; },
  };
  assert.deepStrictEqual(await findProject('C:\\proj\\a', { platform: 'win32', io: disk }), { key: 'C:\\proj', name: 'proj', sub: 'a' });
  assert.ok(asked.length && asked.every((p) => p.startsWith('C:\\')), asked.join());
});

test('Projects: looked up once, served at once, refreshed later, bounded', async () => {
  let now = 1000, n = 0;
  const p = new Projects({ now: () => now, freshMs: 100, keep: 3, find: async (d) => ({ key: d, name: `n${++n}`, sub: '' }) });
  assert.strictEqual(p.of(''), null);
  assert.strictEqual(p.of('/a/b').name, 'b', 'the folder until it is known');
  await p.ready(['/a/b', '/a/b', '']);
  assert.deepStrictEqual([p.of('/a/b').name, p.of('/a/b').name, n], ['n1', 'n1', 1]);
  now += 200;
  assert.strictEqual(p.of('/a/b').name, 'n1', 'the old answer while it looks again');
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(p.of('/a/b').name, 'n2');
  await p.ready(['/1', '/2', '/3', '/4']);
  assert.ok(p.map.size <= 3);
});

test('Projects: a disk that hangs holds the list up once, and briefly; a failure not at all', async () => {
  let now = 0;
  const p = new Projects({ now: () => now, find: (d) => (d === '/hang' ? new Promise(() => {}) : Promise.reject(new Error('no'))) });
  let t0 = Date.now();
  await p.ready(['/hang', '/fails'], 30);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepStrictEqual([p.of('/hang').name, p.of('/fails').name], ['hang', 'fails']);
  now = 5000;
  t0 = Date.now();
  await p.ready(['/hang'], 3000);
  assert.ok(Date.now() - t0 < 1000);
});
