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
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-wt-')));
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

// resolveWorktreeOwner is the pure priority/TTL core of attribution. ctx is
// supplied directly so no /proc or tmux is touched.
const WT = '/home/u/.cache/wt/feat';
const WIN_A = { session: 'claude-hub', index: '1', name: 'main' };
const WIN_B = { session: 'gemini-hub', index: '2', name: 'side' };

function ctx({ hookEntries = [], paneToWindow = new Map(), procOwners = [], cache = new Map(), ts = 1000 }) {
  return { hookEntries, paneToWindow, procOwners, cache, ts };
}

test('resolveWorktreeOwner: hook signal wins over /proc', () => {
  const r = worktrees.resolveWorktreeOwner(WT, ctx({
    hookEntries: [{ paneId: '%5', cwd: WT, ts: 1000 }],
    paneToWindow: new Map([['%5', WIN_A]]),
    procOwners: [{ session: WIN_B.session, index: WIN_B.index, name: WIN_B.name, cwds: new Set([WT]) }],
  }));
  assert.equal(r.source, 'hook');
  assert.deepEqual(r.owner, WIN_A);
});

test('resolveWorktreeOwner: matches a subdir of the worktree, not a sibling', () => {
  const proc = [{ ...WIN_A, cwds: new Set([WT + '/src']) }];
  assert.equal(worktrees.resolveWorktreeOwner(WT, ctx({ procOwners: proc })).source, 'proc');
  // A sibling whose name prefixes the worktree must not match.
  const sib = [{ ...WIN_A, cwds: new Set([WT + '-evil']) }];
  assert.equal(worktrees.resolveWorktreeOwner(WT, ctx({ procOwners: sib })).owner, null);
});

test('resolveWorktreeOwner: expired hook entry is ignored, falls to /proc', () => {
  const r = worktrees.resolveWorktreeOwner(WT, ctx({
    ts: 10_000_000,
    hookEntries: [{ paneId: '%5', cwd: WT, ts: 1000 }], // far in the past → expired
    paneToWindow: new Map([['%5', WIN_A]]),
    procOwners: [{ ...WIN_B, cwds: new Set([WT]) }],
  }));
  assert.equal(r.source, 'proc');
  assert.deepEqual(r.owner, WIN_B);
});

test('resolveWorktreeOwner: hook entry for an unknown pane is skipped', () => {
  const r = worktrees.resolveWorktreeOwner(WT, ctx({
    hookEntries: [{ paneId: '%9', cwd: WT, ts: 1000 }],
    paneToWindow: new Map(), // %9 maps to no live window
  }));
  assert.equal(r.owner, null);
});

test('resolveWorktreeOwner: falls back to fresh cache, ignores stale cache', () => {
  const fresh = worktrees.resolveWorktreeOwner(WT, ctx({
    ts: 2000, cache: new Map([[WT, { owner: WIN_A, ts: 1000 }]]),
  }));
  assert.equal(fresh.source, 'cache');
  assert.deepEqual(fresh.owner, WIN_A);

  const stale = worktrees.resolveWorktreeOwner(WT, ctx({
    ts: 10_000_000, cache: new Map([[WT, { owner: WIN_A, ts: 1000 }]]),
  }));
  assert.equal(stale.owner, null);
});

// paneProcessOwners: on hosts without /proc (native Windows, #88), the window's
// tracked launch dir stands in for a live subtree cwd. Inject a fake backend so
// no real tmux/proc is touched; a fake real dir avoids realpath dropping it.
test('paneProcessOwners: tracked launch dir becomes a window cwd', async () => {
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-wtown-')));
  const fakeBackend = {
    listPanes: () => [{ paneId: '%1', session: 's', index: '1', name: 'agent', pid: '4294967' }],
    windowStartDir: (s, i) => (s === 's' && String(i) === '1' ? wt : null),
  };
  const owners = await worktrees.paneProcessOwners(['s'], { backend: fakeBackend });
  assert.equal(owners.length, 1);
  assert.equal(owners[0].name, 'agent');
  assert.ok(owners[0].cwds.has(wt), 'tracked dir present as a cwd');
  fs.rmSync(wt, { recursive: true, force: true });
});
