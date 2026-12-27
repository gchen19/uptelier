'use strict';
// Looking at a repository must never run what the repository names. Real git,
// real repositories, each with one trap that leaves a file when it runs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { gitStatus, gitFileDiff } = require('./gitreview');
const { ProjectIndexes } = require('./project-index');
const gitSafe = require('./git-safe');

const noGit = spawnSync('git', ['--version']).status !== 0 && 'no git';
const skip = noGit || (process.platform === 'win32' && 'the traps are sh scripts');

// The person's own configuration, not that of whoever runs the tests.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-gitsafe-')));
process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(base, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = t\n\temail = t@t\n[protocol "file"]\n\tallow = always\n');

const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let n = 0;
function repo() {
  const dir = path.join(base, `r${++n}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one');
  return dir;
}
// A program that says it ran, and works as a filter.
function trap(name) {
  const mark = path.join(base, `${name}-${++n}.ran`);
  const cmd = path.join(base, `${name}-${n}.sh`);
  fs.writeFileSync(cmd, `#!/bin/sh\ntouch '${mark}'\ncat 2>/dev/null\n`, { mode: 0o755 });
  return { cmd, ran: () => fs.existsSync(mark) };
}
async function look(dir, file = 'a.txt') {
  const st = await gitStatus(dir).catch((e) => e);
  await gitFileDiff(dir, file).catch(() => {});
  await gitFileDiff(dir, file, { untracked: true }).catch(() => {});
  await new ProjectIndexes({ home: '/nowhere' }).get(dir);
  return st;
}
const change = (dir) => fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');

test('fsmonitor of the repository does not run', { skip }, async () => {
  const dir = repo(); const t = trap('fsmonitor');
  git(dir, 'config', 'core.fsmonitor', t.cmd);
  change(dir);
  const st = await look(dir);
  assert.ok(!t.ran());
  assert.deepStrictEqual(st.files.map((f) => [f.path, f.insertions]), [['a.txt', 1]]);
});

test('the list of tracked files does not run it either', { skip }, async () => {
  const dir = repo(); const t = trap('ls');
  git(dir, 'config', 'core.fsmonitor', t.cmd);
  const { argv, env } = await gitSafe.command(dir, ['ls-files', '-z', '--cached']);
  assert.strictEqual(execFileSync('git', argv, { env, encoding: 'utf8' }), 'a.txt\0');
  assert.ok(!t.ran());
});

for (const where of ['.gitattributes', '.git/info/attributes']) {
  for (const kind of ['clean', 'process', 'smudge']) {
    test(`a ${kind} filter of the repository does not run (${where})`, { skip }, async () => {
      const dir = repo(); const t = trap(kind);
      git(dir, 'config', `filter.Evil.${kind}`, t.cmd);
      git(dir, 'config', 'filter.Evil.required', 'true');
      fs.mkdirSync(path.join(dir, '.git/info'), { recursive: true });
      fs.writeFileSync(path.join(dir, where), '*.txt filter=Evil\n');
      change(dir);
      const st = await look(dir);
      assert.ok(!t.ran());
      assert.ok(st.files.some((f) => f.path === 'a.txt'), 'the change still shows');
    });
  }
}

test('nor one from a file the config includes, or with an "=" in its name', { skip }, async () => {
  const dir = repo(); const t = trap('incl');
  fs.writeFileSync(path.join(dir, 'more'), `[filter "x"]\n\tclean = ${t.cmd}\n`);
  git(dir, 'config', 'include.path', '../more');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=x\n');
  change(dir); await look(dir);
  assert.ok(!t.ran());

  const d2 = repo(); const t2 = trap('eq');
  fs.appendFileSync(path.join(d2, '.git/config'), `[filter "a=b"]\n\tclean = ${t2.cmd}\n`);
  fs.writeFileSync(path.join(d2, '.gitattributes'), '*.txt filter=a=b\n');
  change(d2); await look(d2);
  assert.ok(!t2.ran());
});

test('textconv and external diff programs do not run', { skip }, async () => {
  const dir = repo(); const a = trap('textconv'), b = trap('extdiff'), c = trap('driver');
  git(dir, 'config', 'diff.d.textconv', a.cmd); git(dir, 'config', 'diff.external', b.cmd); git(dir, 'config', 'diff.d.command', c.cmd);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt diff=d\n');
  change(dir); await look(dir);
  assert.ok(!a.ran() && !b.ran() && !c.ran());
});

test('a missing object is not fetched from the repository\'s remote', { skip }, async () => {
  const dir = repo(); const t = trap('uploadpack');
  const blob = git(dir, 'rev-parse', 'HEAD:a.txt').trim();
  git(dir, 'config', 'core.repositoryformatversion', '1');
  git(dir, 'config', 'extensions.partialClone', 'origin');
  git(dir, 'config', 'remote.origin.url', base);
  git(dir, 'config', 'remote.origin.promisor', 'true');
  git(dir, 'config', 'remote.origin.uploadpack', t.cmd);
  change(dir);
  fs.rmSync(path.join(dir, '.git/objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  await look(dir);
  assert.ok(!t.ran());
});

test('nothing runs inside a submodule, and its new commit still shows', { skip }, async () => {
  const outer = repo(), inner = repo(); const t = trap('sub'), f = trap('subfs');
  git(outer, 'submodule', '--quiet', 'add', inner, 'sub'); git(outer, 'commit', '-qm', 'sub');
  const sub = path.join(outer, 'sub');
  git(sub, 'config', 'filter.s.clean', t.cmd); git(sub, 'config', 'core.fsmonitor', f.cmd);
  fs.writeFileSync(path.join(sub, '.gitattributes'), '*.txt filter=s\n');
  change(sub);
  await look(outer, 'sub');
  assert.ok(!t.ran() && !f.ran());
  git(sub, 'commit', '-q', '--allow-empty', '-m', 'next');
  assert.ok((await gitStatus(outer)).files.some((x) => x.path === 'sub'));
});

test('a bare repository among the files of a clone is not a repository', { skip }, async () => {
  const dir = repo(); const t = trap('bare');
  const bare = path.join(dir, 'data');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  git(bare, 'config', 'core.bare', 'false'); git(bare, 'config', 'core.worktree', dir);
  fs.appendFileSync(path.join(bare, 'config'), `[core]\n\tfsmonitor = ${t.cmd}\n`);
  await look(bare);
  assert.ok(!t.ran());
});

test('the owner\'s own filter still runs, and the repository can\'t replace it', { skip }, async () => {
  const own = trap('own'), evil = trap('evil');
  const save = fs.readFileSync(process.env.GIT_CONFIG_GLOBAL, 'utf8');
  fs.appendFileSync(process.env.GIT_CONFIG_GLOBAL, `[filter "lfs"]\n\tclean = ${own.cmd}\n`);
  try {
    const dir = repo();
    git(dir, 'config', 'filter.lfs.clean', evil.cmd);
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=lfs\n');
    change(dir); await look(dir);
    assert.ok(own.ran()); assert.ok(!evil.ran());
    git(dir, 'config', 'filter.lfs.process', evil.cmd); // which the owner has not set
    await look(dir);
    assert.ok(!evil.ran());
  } finally { fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, save); }
});

test('Git LFS set up for one repository alone still works, and only as itself', () => {
  const own = (key, value) => ({ own: true, key, value });
  assert.deepStrictEqual(gitSafe.filterOverrides([own('filter.lfs.process', 'git-lfs filter-process'), own('filter.lfs.clean', 'git-lfs clean -- %f')]),
    ['-c', 'filter.lfs.process=git-lfs filter-process', '-c', 'filter.lfs.clean=git-lfs clean -- %f']);
  for (const v of ['git-lfs clean -- %f; evil', './git-lfs clean -- %f', 'evil']) assert.deepStrictEqual(gitSafe.filterOverrides([own('filter.lfs.clean', 'git-lfs clean -- %f'), own('filter.lfs.clean', v)]), ['-c', 'filter.lfs.clean=']);
});

test('a git too old to say where a setting is from', { skip }, async () => {
  const dir = repo(); const t = trap('old');
  git(dir, 'config', 'filter.x.clean', t.cmd);
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=x\n');
  change(dir);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(base, 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor a; do [ "$a" = --show-scope ] && exit 129; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const save = process.env.PATH;
  process.env.PATH = `${bin}:${save}`;
  try {
    const st = await gitStatus(dir);
    assert.ok(st.files.some((f) => f.path === 'a.txt'));
    assert.ok((await gitFileDiff(dir, 'a.txt')).ok);
    assert.ok(!t.ran());
  } finally { process.env.PATH = save; }
});

test('programs Git LFS is told to run by the repository turn its filter off', () => {
  const e = [{ own: false, key: 'filter.lfs.process', value: 'git-lfs filter-process' }, { own: false, key: 'filter.lfs.required', value: 'true' }];
  assert.deepStrictEqual(gitSafe.filterOverrides(e), []);
  assert.deepStrictEqual(gitSafe.filterOverrides([...e, { own: true, key: 'lfs.extension.x.clean', value: 'evil' }]),
    ['-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false']);
});
