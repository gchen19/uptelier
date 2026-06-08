// Unit tests for the security-critical, pure parts of worktree handling:
// porcelain parsing and the root allowlist membership check. The /proc + tmux
// attribution is integration-shaped and exercised manually (see file-browser.md).
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const worktrees = require('./worktrees');

test('parseWorktreePorcelain: main + linked + detached + bare', () => {
  const out = worktrees.parseWorktreePorcelain([
    'worktree /home/u/repo',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /home/u/.cache/wt/feat',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feature/login',
    '',
    'worktree /home/u/.cache/wt/detached',
    'HEAD 3333333333333333333333333333333333333333',
    'detached',
    '',
    'worktree /home/u/repo-bare',
    'bare',
    '',
  ].join('\n'));

  assert.equal(out.length, 4);
  assert.deepEqual(
    out.map((w) => w.path),
    ['/home/u/repo', '/home/u/.cache/wt/feat', '/home/u/.cache/wt/detached', '/home/u/repo-bare'],
  );
  assert.equal(out[0].isMain, true);
  assert.equal(out[0].branch, 'main');
  assert.equal(out[1].isMain, false);
  assert.equal(out[1].branch, 'feature/login'); // refs/heads/ stripped, slash kept
  assert.equal(out[2].detached, true);
  assert.equal(out[2].branch, null);
  assert.equal(out[3].bare, true);
});

test('parseWorktreePorcelain: trailing-newline-free and prunable flag', () => {
  const out = worktrees.parseWorktreePorcelain(
    'worktree /a\nHEAD abc\nbranch refs/heads/x\n\nworktree /b\nHEAD def\nbranch refs/heads/y\nprunable gitdir file points to non-existent location',
  );
  assert.equal(out.length, 2);
  assert.equal(out[1].path, '/b');
  assert.equal(out[1].prunable, true);
});

test('parseWorktreePorcelain: empty input → []', () => {
  assert.deepEqual(worktrees.parseWorktreePorcelain(''), []);
});

test('isAllowed: realpath membership (the jail gate)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-wt-'));
  const inside = path.join(base, 'repo');
  const sibling = path.join(base, 'evil');
  fs.mkdirSync(inside);
  fs.mkdirSync(sibling);
  const realInside = fs.realpathSync(inside);

  const allowlist = [realInside];

  // Exact allowed root passes.
  assert.equal(worktrees.isAllowed(inside, allowlist), true);
  // A path that *resolves into* the allowed root via .. passes (realpath collapses it).
  assert.equal(worktrees.isAllowed(path.join(inside, 'sub', '..'), allowlist), true);
  // A sibling whose name prefixes the allowed root must NOT pass.
  assert.equal(worktrees.isAllowed(sibling, allowlist), false);
  // A non-existent path cannot be realpath'd → rejected.
  assert.equal(worktrees.isAllowed(path.join(base, 'nope'), allowlist), false);

  fs.rmSync(base, { recursive: true, force: true });
});
