// Unit tests for the pure parsing/validation layer of the git review surface
// (#45), plus a small real-repo integration pass that pins the three behaviours
// which are properties of *git* rather than of our code: subtree scoping, the
// deny-list drop, and that nothing we run mutates the repository.
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const git = require('./gitreview');
const filebrowser = require('./filebrowser');

// ---- porcelain v1 -z ----------------------------------------------------

test('parseStatusPorcelainZ: modified, staged, added, deleted, untracked', () => {
  const out = git.parseStatusPorcelainZ(
    ' M lib/a.js\0M  lib/b.js\0MM lib/c.js\0A  new.js\0 D gone.js\0?? scratch.txt\0'
  );
  assert.deepEqual(out.map((f) => [f.path, f.status, f.staged, f.unstaged, f.untracked]), [
    ['lib/a.js', 'modified', false, true, false],
    ['lib/b.js', 'modified', true, false, false],
    ['lib/c.js', 'modified', true, true, false],
    ['new.js', 'added', true, false, false],
    ['gone.js', 'deleted', false, true, false],
    ['scratch.txt', 'untracked', false, false, true],
  ]);
});

test('parseStatusPorcelainZ: a rename spends a second NUL field on the origin', () => {
  const out = git.parseStatusPorcelainZ('R  new/name.js\0old/name.js\0 M other.js\0');
  assert.equal(out.length, 2, 'the origin field must not be read as its own record');
  assert.deepEqual(out[0], {
    x: 'R', y: ' ', path: 'new/name.js', oldPath: 'old/name.js',
    status: 'renamed', staged: true, unstaged: false,
    untracked: false, unmerged: false, isDir: false,
  });
  assert.equal(out[1].path, 'other.js');
});

test('parseStatusPorcelainZ: RM reports the rename, not the modification', () => {
  // `RM` = renamed in the index, modified in the worktree. A reviewer needs to
  // be told it moved; the modification is visible in the diff either way.
  const out = git.parseStatusPorcelainZ('RM moved.txt\0tracked.txt\0');
  assert.equal(out[0].status, 'renamed');
  assert.equal(out[0].oldPath, 'tracked.txt');
  assert.equal(out[0].staged, true);
  assert.equal(out[0].unstaged, true);
});

test('parseStatusPorcelainZ: a worktree deletion outranks a staged rename', () => {
  const out = git.parseStatusPorcelainZ('RD moved.txt\0tracked.txt\0');
  assert.equal(out[0].status, 'deleted');
  assert.equal(out[0].oldPath, 'tracked.txt', 'the origin is still reported');
});

test('parseStatusPorcelainZ: copies also carry an origin field', () => {
  const out = git.parseStatusPorcelainZ('C  copy.js\0orig.js\0');
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'copied');
  assert.equal(out[0].oldPath, 'orig.js');
});

test('parseStatusPorcelainZ: -z means paths are verbatim — spaces, quotes, unicode', () => {
  // The whole reason for -z: no quoting, no \ escapes, no octal for non-ASCII.
  // Any of those would need un-escaping, and getting it wrong would mean asking
  // git to diff a filename that does not exist.
  const out = git.parseStatusPorcelainZ(
    ' M sub/spa ced.txt\0?? we"ird.txt\0 M ünïcode-ø.txt\0?? back\\slash.txt\0?? tab\there.txt\0'
  );
  assert.deepEqual(out.map((f) => f.path), [
    'sub/spa ced.txt', 'we"ird.txt', 'ünïcode-ø.txt', 'back\\slash.txt', 'tab\there.txt',
  ]);
});

test('parseStatusPorcelainZ: an untracked directory stays collapsed', () => {
  // git reports `?? newdir/` for a whole new directory. Expanding it would mean
  // walking a tree that could be node_modules, so it stays one row.
  const out = git.parseStatusPorcelainZ('?? newdir/\0?? file.txt\0');
  assert.equal(out[0].path, 'newdir', 'the trailing slash is stripped');
  assert.equal(out[0].isDir, true);
  assert.equal(out[1].isDir, false);
});

test('parseStatusPorcelainZ: unmerged states', () => {
  const out = git.parseStatusPorcelainZ('UU both.js\0AA added.js\0DD deleted.js\0DU us.js\0');
  assert.deepEqual(out.map((f) => f.status), ['unmerged', 'unmerged', 'unmerged', 'unmerged']);
  assert.ok(out.every((f) => f.unmerged && !f.staged && !f.unstaged));
});

test('parseStatusPorcelainZ: ignored entries are labelled so callers can drop them', () => {
  assert.equal(git.parseStatusPorcelainZ('!! build/out.js\0')[0].status, 'ignored');
});

test('parseStatusPorcelainZ: empty, garbage, and truncated input degrade quietly', () => {
  assert.deepEqual(git.parseStatusPorcelainZ(''), []);
  assert.deepEqual(git.parseStatusPorcelainZ('\0\0'), []);
  assert.deepEqual(git.parseStatusPorcelainZ('xy'), []); // too short to be a record
  // A rename record whose origin field never arrived (output cut mid-stream).
  const cut = git.parseStatusPorcelainZ('R  new.js');
  assert.equal(cut.length, 1);
  assert.equal(cut[0].oldPath, null);
});

// ---- numstat -----------------------------------------------------------

test('parseNumstatZ: counts, binary, and the 3-field rename form', () => {
  // \x00 rather than \0 for the separators: a \0 immediately followed by a
  // digit is a legacy octal escape, so '\012' would silently become a newline.
  const out = git.parseNumstatZ(
    '3\t1\tlib/a.js\x00-\t-\timg.png\x000\t0\t\x00old.js\x00new.js\x0012\t0\tsub/spa ced.txt\x00'
  );
  assert.deepEqual(out, [
    { path: 'lib/a.js', oldPath: null, insertions: 3, deletions: 1, binary: false },
    { path: 'img.png', oldPath: null, insertions: null, deletions: null, binary: true },
    { path: 'new.js', oldPath: 'old.js', insertions: 0, deletions: 0, binary: false },
    { path: 'sub/spa ced.txt', oldPath: null, insertions: 12, deletions: 0, binary: false },
  ]);
});

test('parseNumstatZ: a tab inside a filename is not a field separator', () => {
  const out = git.parseNumstatZ('1\t2\ttab\there.txt\0');
  assert.equal(out[0].path, 'tab\there.txt');
});

// ---- unified diff ------------------------------------------------------

const SAMPLE_DIFF = [
  'diff --git a/lib/a.js b/lib/a.js',
  'index 4cb29ea..6addb9b 100644',
  '--- a/lib/a.js',
  '+++ b/lib/a.js',
  '@@ -1,4 +1,5 @@ function greet() {',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 22;',
  '+const c = 3;',
  ' ',
  ' return a;',
  '',
].join('\n');

test('parseUnifiedDiff: line kinds, numbering, and the hunk section header', () => {
  const { files } = git.parseUnifiedDiff(SAMPLE_DIFF);
  assert.equal(files.length, 1);
  const f = files[0];
  assert.equal(f.oldPath, 'lib/a.js');
  assert.equal(f.newPath, 'lib/a.js');
  assert.equal(f.insertions, 2);
  assert.equal(f.deletions, 1);
  assert.equal(f.hunks.length, 1);
  const h = f.hunks[0];
  assert.equal(h.header, '@@ -1,4 +1,5 @@');
  assert.equal(h.section, 'function greet() {');
  assert.deepEqual(h.lines, [
    { t: 'ctx', oldNo: 1, newNo: 1, text: 'const a = 1;' },
    { t: 'del', oldNo: 2, newNo: null, text: 'const b = 2;' },
    { t: 'add', oldNo: null, newNo: 2, text: 'const b = 22;' },
    { t: 'add', oldNo: null, newNo: 3, text: 'const c = 3;' },
    { t: 'ctx', oldNo: 3, newNo: 4, text: '' },
    { t: 'ctx', oldNo: 4, newNo: 5, text: 'return a;' },
  ]);
});

test('parseUnifiedDiff: the marker is stripped into `t`, never left in `text`', () => {
  // The client puts `text` in a DOM text node and styles by `t`. A leading +/-
  // left in the text would double up with the rendered marker, and (worse) a
  // line of code starting with "+" would be indistinguishable from an addition.
  const { files } = git.parseUnifiedDiff([
    'diff --git a/x b/x', '--- a/x', '+++ b/x',
    '@@ -1,2 +1,2 @@',
    '-  -x = 1',
    '+  +x = 2',
    '',
  ].join('\n'));
  assert.deepEqual(files[0].hunks[0].lines, [
    { t: 'del', oldNo: 1, newNo: null, text: '  -x = 1' },
    { t: 'add', oldNo: null, newNo: 1, text: '  +x = 2' },
  ]);
});

test('parseUnifiedDiff: "\\ No newline at end of file" is its own kind', () => {
  const { files } = git.parseUnifiedDiff([
    'diff --git a/x b/x', '--- a/x', '+++ b/x',
    '@@ -1 +1 @@',
    '-old',
    '\\ No newline at end of file',
    '+new',
    '\\ No newline at end of file',
    '',
  ].join('\n'));
  const lines = files[0].hunks[0].lines;
  assert.deepEqual(lines.map((l) => l.t), ['del', 'nonl', 'add', 'nonl']);
  assert.equal(lines[1].text, 'No newline at end of file');
  // The marker must not consume a line number.
  assert.equal(lines[2].newNo, 1);
});

test('parseUnifiedDiff: new file, deleted file, and mode lines', () => {
  const created = git.parseUnifiedDiff([
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    'index 0000000..587be6b',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+x',
    '',
  ].join('\n')).files[0];
  assert.equal(created.oldPath, null, '/dev/null becomes null, not a path');
  assert.equal(created.newPath, 'new.txt');
  assert.equal(created.newMode, '100644');

  const removed = git.parseUnifiedDiff([
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-x',
    '',
  ].join('\n')).files[0];
  assert.equal(removed.newPath, null);
  assert.equal(removed.oldMode, '100644');
  assert.equal(removed.deletions, 1);
});

test('parseUnifiedDiff: binary files carry no hunks', () => {
  const f = git.parseUnifiedDiff([
    'diff --git a/img.png b/img.png',
    'index 0f49c4a..0aa8330 100644',
    'Binary files a/img.png and b/img.png differ',
    '',
  ].join('\n')).files[0];
  assert.equal(f.binary, true);
  assert.deepEqual(f.hunks, []);
});

test('parseUnifiedDiff: a rename pair, and multiple file diffs in one stream', () => {
  // Passing both pathspecs for a rename can produce either one rename entry or
  // a delete+add pair, depending on similarity. Both must parse.
  const { files } = git.parseUnifiedDiff([
    'diff --git a/old.js b/new.js',
    'similarity index 92%',
    'rename from old.js',
    'rename to new.js',
    '--- a/old.js',
    '+++ b/new.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/other.js b/other.js',
    '--- a/other.js',
    '+++ b/other.js',
    '@@ -5,2 +5,2 @@',
    '-c',
    '+d',
    '',
  ].join('\n'));
  assert.equal(files.length, 2);
  assert.equal(files[0].oldPath, 'old.js');
  assert.equal(files[0].newPath, 'new.js');
  assert.equal(files[1].hunks[0].oldStart, 5);
});

test('parseUnifiedDiff: a PURE rename has no ---/+++ lines, so paths come from the header', () => {
  // The case that made the `diff --git` header worth parsing: 100% similarity
  // means no content diff at all, so ---/+++ never appear and both sides would
  // otherwise be null.
  const f = git.parseUnifiedDiff([
    'diff --git a/torename.txt b/renamed.txt',
    'similarity index 100%',
    'rename from torename.txt',
    'rename to renamed.txt',
    '',
  ].join('\n')).files[0];
  assert.equal(f.oldPath, 'torename.txt');
  assert.equal(f.newPath, 'renamed.txt');
  assert.deepEqual(f.hunks, []);
  assert.equal(f.insertions, 0);
  assert.equal(f.deletions, 0);
});

test('parseUnifiedDiff: rename from/to beats the ambiguous header split', () => {
  // A filename containing " b/" makes the header split wrong; the explicit
  // rename lines are unambiguous and must win.
  const f = git.parseUnifiedDiff([
    'diff --git a/weird b/name.txt b/renamed.txt',
    'rename from weird b/name.txt',
    'rename to renamed.txt',
    '',
  ].join('\n')).files[0];
  assert.equal(f.oldPath, 'weird b/name.txt');
  assert.equal(f.newPath, 'renamed.txt');
});

test('parseUnifiedDiff: a hunk header without a count means exactly one line', () => {
  const h = git.parseUnifiedDiff([
    'diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -7 +7 @@', '-a', '+b', '',
  ].join('\n')).files[0].hunks[0];
  assert.equal(h.oldLines, 1);
  assert.equal(h.newLines, 1);
  assert.equal(h.lines[0].oldNo, 7);
});

test('parseUnifiedDiff: truncated input still yields what arrived', () => {
  // truncateToLines can cut anywhere; a header with no hunks and a hunk that
  // stops early are both normal, not errors.
  const cut = SAMPLE_DIFF.slice(0, SAMPLE_DIFF.indexOf('+const c = 3;'));
  const { files } = git.parseUnifiedDiff(cut);
  assert.equal(files.length, 1);
  assert.equal(files[0].hunks[0].lines.length, 3);
  assert.deepEqual(git.parseUnifiedDiff(''), { files: [] });
  assert.deepEqual(git.parseUnifiedDiff('diff --git a/x b/x\n').files[0].hunks, []);
});

test('parseUnifiedDiff: text that merely looks like a diff cannot forge a hunk', () => {
  // Diff content is untrusted (an agent wrote the file). A line inside a hunk
  // that itself reads "@@ …" arrives as content, prefixed by a marker, so it
  // can never be promoted to a hunk header.
  const { files } = git.parseUnifiedDiff([
    'diff --git a/x b/x', '--- a/x', '+++ b/x',
    '@@ -1,2 +1,2 @@',
    '+@@ -999,1 +999,1 @@ not a header',
    '+diff --git a/evil b/evil',
    '',
  ].join('\n'));
  assert.equal(files.length, 1, 'the fake `diff --git` line stayed content');
  assert.equal(files[0].hunks.length, 1, 'the fake hunk header stayed content');
  assert.deepEqual(files[0].hunks[0].lines.map((l) => l.t), ['add', 'add']);
  assert.equal(files[0].hunks[0].lines[0].text, '@@ -999,1 +999,1 @@ not a header');
});

// ---- truncation --------------------------------------------------------

test('truncateToLines: under the cap is untouched', () => {
  const r = git.truncateToLines('a\nb\n', 1024);
  assert.equal(r.truncated, false);
  assert.equal(r.text, 'a\nb\n');
});

test('truncateToLines: cuts on a line boundary and flags it', () => {
  const text = 'aaaa\nbbbb\ncccc\n';
  const r = git.truncateToLines(text, 12);
  assert.equal(r.truncated, true);
  assert.equal(r.text, 'aaaa\nbbbb\n', 'never ends mid-line');
});

test('truncateToLines: counts bytes, not code units', () => {
  // Ten 3-byte characters are 30 bytes even though they are 10 JS chars.
  const text = '☃'.repeat(10) + '\n';
  assert.equal(git.truncateToLines(text, 40).truncated, false);
  assert.equal(git.truncateToLines(text, 20).truncated, true);
});

test('truncateToLines: a single line longer than the cap yields nothing usable', () => {
  const r = git.truncateToLines('x'.repeat(100) + '\n', 10);
  assert.equal(r.truncated, true);
  assert.equal(r.text, '');
});

// ---- path validation ---------------------------------------------------

test('checkRepoRelPath: accepts ordinary relative paths', () => {
  assert.equal(git.checkRepoRelPath('lib/a.js'), null);
  assert.equal(git.checkRepoRelPath('we"ird.txt'), null);
  assert.equal(git.checkRepoRelPath('sub/spa ced.txt'), null);
  assert.equal(git.checkRepoRelPath('ünïcode-ø.txt'), null);
  assert.equal(git.checkRepoRelPath('-dashfile'), null, 'safe: always passed after --');
  assert.equal(git.checkRepoRelPath(':colon'), null, 'safe: always wrapped in :(literal)');
});

test('checkRepoRelPath: rejects traversal, absolute paths, NUL, and empty', () => {
  assert.equal(git.checkRepoRelPath('../etc/passwd').status, 403);
  assert.equal(git.checkRepoRelPath('a/../../b').status, 403);
  assert.equal(git.checkRepoRelPath('a\\..\\..\\b').status, 403, 'backslash is a separator here too');
  assert.equal(git.checkRepoRelPath('/etc/passwd').status, 400);
  assert.equal(git.checkRepoRelPath('C:\\secrets').status, 400);
  assert.equal(git.checkRepoRelPath('a\0b').status, 400);
  assert.equal(git.checkRepoRelPath('').status, 400);
  assert.equal(git.checkRepoRelPath(null).status, 400);
  assert.equal(git.checkRepoRelPath('..').status, 403);
  for (const p of ['.', './', './a.txt', 'conf/', 'conf//a.txt', 'conf/.', '/']) assert.equal(git.checkRepoRelPath(p).status, 400, p);
  // A name that merely CONTAINS dots is fine — only a whole `..` segment is not.
  assert.equal(git.checkRepoRelPath('a..b/...c'), null);
});

test('literalPathspec: magic is neutralised, not escaped away', () => {
  assert.equal(git.literalPathspec(':(top)x'), ':(literal):(top)x');
  assert.equal(git.literalPathspec('*.js'), ':(literal)*.js');
});

// ---- root re-basing ----------------------------------------------------

test('toRootRelative: identity when the root is the repository top-level', () => {
  assert.equal(git.toRootRelative('lib/a.js', ''), 'lib/a.js');
});

test('toRootRelative: strips the prefix when the root is a subdirectory', () => {
  assert.equal(git.toRootRelative('sub/a.js', 'sub'), 'a.js');
  assert.equal(git.toRootRelative('sub/deep/a.js', 'sub'), 'deep/a.js');
  assert.equal(git.toRootRelative('sub/a.js', 'sub/'), 'a.js');
});

test('toRootRelative: null for anything outside the root — the jail, not the repo', () => {
  // This is what stops a pane cwd'd in a subdirectory from being shown (or
  // asked for) the rest of the repository.
  assert.equal(git.toRootRelative('other/a.js', 'sub'), null);
  assert.equal(git.toRootRelative('top.js', 'sub'), null);
  assert.equal(git.toRootRelative('sub', 'sub'), null, 'the root itself is not a file in it');
  // The classic prefix trap: `sub-evil` must not be read as inside `sub`.
  assert.equal(git.toRootRelative('sub-evil/a.js', 'sub'), null);
});

// ---- real-repo integration ---------------------------------------------
// Guarded so a machine without git still passes the suite.
const HAS_GIT = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-gitreview-')));
  const g = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  return { dir, g };
}

test('gitStatus/gitFileDiff: real repo, subtree scoping and untracked diff', { skip: !HAS_GIT }, async (t) => {
  const { dir, g } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'top.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(dir, 'sub', 'spa ced.txt'), 'a\nb\n');
  g('add', '-A');
  g('commit', '-qm', 'init');

  fs.writeFileSync(path.join(dir, 'top.txt'), 'one\nTWO\nthree\n');
  fs.writeFileSync(path.join(dir, 'sub', 'new file.txt'), 'fresh\n');

  const st = await git.gitStatus(dir);
  assert.equal(st.repo, true);
  assert.equal(st.branch, 'main');
  assert.deepEqual(st.files.map((f) => f.path).sort(), ['sub/new file.txt', 'top.txt']);
  const mod = st.files.find((f) => f.path === 'top.txt');
  assert.equal(mod.status, 'modified');
  assert.equal(mod.insertions, 1);
  assert.equal(mod.deletions, 1);

  // From the subdirectory the same change set is re-based onto that root, and
  // the file above it is not reported at all.
  const sub = await git.gitStatus(path.join(dir, 'sub'));
  assert.deepEqual(sub.files.map((f) => f.path), ['new file.txt']);

  const diff = await git.gitFileDiff(dir, 'top.txt');
  assert.equal(diff.ok, true);
  assert.equal(diff.insertions, 1);
  assert.deepEqual(
    diff.hunks[0].lines.filter((l) => l.t !== 'ctx').map((l) => [l.t, l.text]),
    [['del', 'two'], ['add', 'TWO']],
  );

  // An untracked file has nothing in the index to diff against, so it goes
  // through --no-index rather than being staged (staging would mutate the repo).
  const fresh = await git.gitFileDiff(path.join(dir, 'sub'), 'new file.txt', { untracked: true });
  assert.equal(fresh.ok, true);
  assert.deepEqual(fresh.hunks[0].lines.map((l) => [l.t, l.text]), [['add', 'fresh']]);
});

test('gitStatus: the deny-list drops secrets from the change set', { skip: !HAS_GIT }, async (t) => {
  const { dir, g } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'x\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(dir, 'server.key'), 'PRIVATE\n');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'y\n');

  const bare = await git.gitStatus(dir);
  assert.ok(bare.files.some((f) => f.path === '.env'), 'git itself does report it');

  const gated = await git.gitStatus(dir, { isAllowed: (rel) => !filebrowser.isDenied(path.join(dir, rel)) });
  assert.deepEqual(gated.files.map((f) => f.path), ['ok.txt'],
    '.env and *.key must never reach the client — "it changed" would already be a leak');
});

test('gitStatus: an empty repo (no HEAD) is not an error', { skip: !HAS_GIT }, async (t) => {
  const { dir } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'first.txt'), 'hello\n');
  const st = await git.gitStatus(dir);
  assert.equal(st.repo, true);
  assert.equal(st.head, null);
  assert.deepEqual(st.files.map((f) => f.path), ['first.txt']);
  // Diffing against the empty tree, so a first-ever staged file still renders.
  const g = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  g('add', 'first.txt');
  const d = await git.gitFileDiff(dir, 'first.txt');
  assert.equal(d.ok, true);
  assert.deepEqual(d.hunks[0].lines.map((l) => l.text), ['hello']);
});

test('gitStatus: not a git repository reports repo:false, not a failure', { skip: !HAS_GIT }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-nogit-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const st = await git.gitStatus(dir);
  assert.equal(st.repo, false);
  assert.deepEqual(st.files, []);
  assert.equal((await git.gitFileDiff(dir, 'x.txt')).ok, false);
});

test('read-only: neither status nor diff touches the repository', { skip: !HAS_GIT }, async (t) => {
  const { dir, g } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'new\n');

  const indexPath = path.join(dir, '.git', 'index');
  const before = fs.readFileSync(indexPath);
  const beforeMtime = fs.statSync(indexPath).mtimeMs;
  for (let i = 0; i < 3; i++) {
    await git.gitStatus(dir);
    await git.gitFileDiff(dir, 'a.txt');
    await git.gitFileDiff(dir, 'b.txt', { untracked: true });
  }
  assert.ok(fs.readFileSync(indexPath).equals(before),
    'the index must be byte-identical — --no-optional-locks suppresses the stat-cache rewrite');
  assert.equal(fs.statSync(indexPath).mtimeMs, beforeMtime);
  // Nothing was staged, and the working tree is untouched.
  assert.equal(
    execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(), '');
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two\n');
});

test('gitFileDiff: a folder is refused, on disk or deleted, so no secret below it leaks', { skip: !HAS_GIT }, async (t) => {
  const { dir, g } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'sub', 'conf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', 'conf', '.env'), 'A=1\n');
  fs.writeFileSync(path.join(dir, 'sub', 'conf', 'server.key'), 'K1\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'sub', 'conf', '.env'), 'A=SECRET\n');
  for (const [root, rel, o] of [[dir, 'sub/conf'], [dir, 'sub'], [path.join(dir, 'sub'), 'conf'], [dir, 'other', { oldPath: 'sub/conf' }]]) {
    const d = await git.gitFileDiff(root, rel, o);
    assert.deepEqual([d.ok, d.status], [false, 400], rel);
    assert.ok(!JSON.stringify(d).includes('SECRET'));
  }
  fs.rmSync(path.join(dir, 'sub', 'conf'), { recursive: true });
  assert.equal((await git.gitFileDiff(dir, 'sub/conf')).status, 400, 'a deleted folder');
  // One deleted file still diffs.
  const one = await git.gitFileDiff(dir, 'sub/conf/server.key');
  assert.deepEqual(one.hunks[0].lines.map((l) => [l.t, l.text]), [['del', 'K1']]);
});

test('gitFileDiff: names git would quote come back as they are', { skip: !HAS_GIT || process.platform === 'win32' }, async (t) => {
  const { dir, g } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  g('config', 'core.quotepath', 'true');
  const names = ['caf\u00e9.txt', '\u65e5\u672c \u8a9e.txt', 'tab\there.txt', 'qu"ote\u00e9.txt', 'back\\slash.txt'];
  for (const n of names) fs.writeFileSync(path.join(dir, n), 'one\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  for (const n of names) fs.writeFileSync(path.join(dir, n), 'two\n');
  for (const n of names) {
    const d = await git.gitFileDiff(dir, n);
    assert.equal(d.ok, true, n);
    assert.equal(d.hunks[0].file, n);
    assert.deepEqual([d.files[0].oldPath, d.files[0].newPath], [n, n]);
  }
  g('checkout', '-q', '.');
  g('mv', names[3], 'to ' + names[3]);
  const mv = await git.gitFileDiff(dir, 'to ' + names[3], { oldPath: names[3] });
  assert.deepEqual([mv.files[0].oldPath, mv.files[0].newPath], [names[3], 'to ' + names[3]]);
});

// A `git` that hangs, as on a dead network disk.
function slowGit(t, seconds) {
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-slowgit-')));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho x >> "${bin}/runs"\nexec sleep ${seconds}\n`, { mode: 0o755 });
  const was = process.env.PATH;
  process.env.PATH = `${bin}:${was}`;
  t.after(() => { process.env.PATH = was; fs.rmSync(bin, { recursive: true, force: true }); });
  return () => fs.readFileSync(path.join(bin, 'runs'), 'utf8').trim().split('\n').length;
}

test('runGit: a git that hangs gives up, blocks nothing, and is shared by concurrent callers', { skip: process.platform === 'win32' }, async (t) => {
  const runs = slowGit(t, 30);
  let ticks = 0;
  const iv = setInterval(() => { ticks += 1; }, 10);
  const calls = [1, 2, 3].map(() => git.runGit(os.tmpdir(), ['status'], { timeout: 400 }));
  for (const r of await Promise.allSettled(calls)) {
    assert.equal(r.reason && r.reason.status, 504);
    assert.match(r.reason.message, /taking too long/);
  }
  clearInterval(iv);
  assert.ok(ticks > 15, `${ticks} ticks`);
  assert.equal(runs(), 1);
});

test('gitFileDiff: a file whose name is now a folder still shows, without what is in the folder', { skip: !HAS_GIT }, async (t) => {
  const { dir, g } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'conf'), 'was a file\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  fs.rmSync(path.join(dir, 'sub', 'conf'));
  fs.mkdirSync(path.join(dir, 'sub', 'conf'));
  fs.writeFileSync(path.join(dir, 'sub', 'conf', '.env'), 'A=SECRET\n');
  g('add', '-A', '-f');
  for (const [root, rel] of [[dir, 'sub/conf'], [path.join(dir, 'sub'), 'conf']]) {
    const d = await git.gitFileDiff(root, rel);
    assert.equal(d.ok, true, rel);
    assert.deepEqual([d.files.length, d.insertions, d.deletions], [1, 0, 1]);
    assert.deepEqual(d.hunks[0].lines.map((l) => l.text), ['was a file']);
    assert.ok(!JSON.stringify(d).includes('SECRET'));
  }
});

test('gitStatus: line counts that take too long leave the list as it is', { skip: !HAS_GIT || process.platform === 'win32' }, async (t) => {
  const { dir, g } = makeRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-numstat-')));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *--numstat*) exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const was = process.env.PATH;
  process.env.PATH = `${bin}:${was}`;
  t.after(() => { process.env.PATH = was; fs.rmSync(bin, { recursive: true, force: true }); });
  const st = await git.gitStatus(dir, { countsTimeout: 300 });
  assert.deepEqual(st.files.map((f) => [f.path, f.status, f.insertions]), [['a.txt', 'modified', null]]);
});
