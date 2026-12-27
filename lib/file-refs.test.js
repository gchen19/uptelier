// From a path in a message to a file (lib/file-refs.js, lib/project-index.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Lookup, Grants, splitRef, fileUrlPath, GRANT_IDLE_MS, GRANT_MAX_MS } = require('./file-refs');
const { ProjectIndex, ProjectIndexes, isProject } = require('./project-index');
const { buildDenyConfig } = require('./filebrowser');
const { toolPlaces } = require('./claude-transcript');

const denyConfig = buildDenyConfig();
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-refs-')));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
const P = (...p) => path.join(base, ...p);
const put = (...names) => { for (const n of names) { fs.mkdirSync(path.dirname(P(n)), { recursive: true }); if (n.endsWith('/')) fs.mkdirSync(P(n), { recursive: true }); else fs.writeFileSync(P(n), n); } };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

// A project like the one the problem was reported on.
put('proj/hw/cad/exports/bracket.stl', 'proj/hw/cad/plate.step', 'proj/hw/cad/bracket v2.step', 'proj/hw/fw/main.c', 'proj/README.md',
  'proj/a/part.step', 'proj/b/part.step', 'proj/hw/cad/päd.kicad_pcb', 'proj/.gitignore', 'proj/renders/top.png', 'proj/build/gen.gds', 'proj/lib/gen.gds',
  'proj/node_modules/x/only.step', 'proj/.env', 'proj/hw/board/board.kicad_pcb', 'proj/docs/board', 'proj/only-build/dist/noise.vcd',
  'proj/sub/repo/cad/inner.step', 'out/b.stl', 'out/dir/c.stl', 'out/id_rsa');
fs.writeFileSync(P('proj/.gitignore'), 'renders/\nbuild/\nnode_modules/\n');
git(P('proj'), 'init', '-q');
git(P('proj/sub/repo'), 'init', '-q');
git(P('proj'), 'add', 'hw', 'a', 'b', 'README.md', 'docs');
git(P('proj'), 'commit', '-qm', 'x');
git(P('proj'), 'worktree', 'add', '-q', P('wt1'), '-b', 'one');
git(P('proj'), 'worktree', 'add', '-q', P('wt2'), '-b', 'two');
put('wt1/hw/new.step', 'wt1/only1.step', 'wt2/hw/new.step');

const roots = [{ path: P('proj'), self: true }, { path: P('wt1') }, { path: P('wt2') }];
const indexes = new ProjectIndexes({ denyConfig, home: '/nonexistent/home' });
const look = (o = {}) => new Lookup({ roots, cwd: P('proj'), indexes, denyConfig, hostname: 'box.lan', ...o });
// What was found, short: the path under base, "?" for a choice, "!" outside.
async function found(text, o) {
  const r = await look(o).find(text);
  if (r.status) return r.status === 403 ? 'denied' : null;
  const short = (x) => path.relative(base, x.path).split(path.sep).join('/') + (x.type === 'dir' ? '/' : '');
  if (r.choices) return `? ${r.choices.map(short).sort().join(' ')}`;
  return (r.outside ? '! ' : '') + short(r);
}

// A path the way an address has it: /home/..., /C:/Users/...
const urlPath = (rel) => P(rel).split(path.sep).join('/').replace(/^(?!\/)/, '/');

test('where a relative name leads: the message\'s folder, the terminal\'s, the roots, the turn, the project', async () => {
  const cad = { from: P('proj/hw/cad') };
  const fw = { cwd: P('proj/hw/fw'), roots: [{ path: P('proj/hw/fw'), self: true }, ...roots] };
  const table = [
    // From the root, as the terminal sees it.
    ['hw/cad/exports/', {}, 'proj/hw/cad/exports/'],
    ['hw/cad/exports', {}, 'proj/hw/cad/exports/'],
    ['./hw/cad/exports/', {}, 'proj/hw/cad/exports/'],
    ['hw/cad/exports/bracket.stl', {}, 'proj/hw/cad/exports/bracket.stl'],
    ['hw/fw/../cad/plate.step', {}, 'proj/hw/cad/plate.step'],
    ['hw\\cad\\plate.step', {}, 'proj/hw/cad/plate.step'],
    ['README.md:12', {}, 'proj/README.md'],
    // The agent was in hw/cad when it wrote this.
    ['exports/', cad, 'proj/hw/cad/exports/'],
    ['./exports', cad, 'proj/hw/cad/exports/'],
    ['plate.step', cad, 'proj/hw/cad/plate.step'],
    ['../fw/', cad, 'proj/hw/fw/'],
    ['..', cad, 'proj/hw/'],
    ['bracket v2.step', cad, 'proj/hw/cad/bracket v2.step'],
    // `cd hw/fw` in the terminal.
    ['../cad/plate.step', fw, 'proj/hw/cad/plate.step'],
    ['../cad', fw, 'proj/hw/cad/'],
    ['main.c', fw, 'proj/hw/fw/main.c'],
    ['hw/cad/plate.step', fw, 'proj/hw/cad/plate.step'], // from the repository's root
    // Folders of the same turn; the terminal is at the root.
    ['bracket.stl', { near: ['hw/cad/exports'], from: P('proj') }, 'proj/hw/cad/exports/bracket.stl'],
    ['part.step', { near: [P('proj/a/part.step')] }, 'proj/a/part.step'],
    ['part.step', { near: [P('proj/a'), P('proj/b')] }, '? proj/a/part.step proj/b/part.step'],
    ['b.stl', { near: [P('out/x.scad')] }, '! out/b.stl'],
    // Nothing but the end of the path.
    ['exports/', {}, 'proj/hw/cad/exports/'],
    ['cad/plate.step', {}, 'proj/hw/cad/plate.step'],
    ['plate.step', {}, 'proj/hw/cad/plate.step'],
    ['../cad/plate.step', {}, 'proj/hw/cad/plate.step'],
    ['part.step', {}, '? proj/a/part.step proj/b/part.step'],
    ['top.png', {}, 'proj/renders/top.png'], // ignored by git
    ['cad/inner.step', {}, 'proj/sub/repo/cad/inner.step'], // a repository in the repository
    ['gen.gds', {}, '? proj/build/gen.gds proj/lib/gen.gds'], // an export may be what was meant
    ['noise.vcd', {}, 'proj/only-build/dist/noise.vcd'], // nothing better
    ['only.step', {}, null], // node_modules
    ['ate.step', {}, null], // a part of a name is no name
    ['cad/plate.stepx', {}, null],
    // Named from outside the project.
    ['proj/hw/cad/plate.step', {}, 'proj/hw/cad/plate.step'],
    // A folder and a file with the same name.
    ['board/', {}, 'proj/hw/board/'],
    ['docs/board', {}, 'proj/docs/board'],
    ['docs/board/', {}, null],
    ['hw/board:3', {}, null], // a line in a folder?
    // Worktrees: one that has it, or a choice.
    ['only1.step', { cwd: P('wt1') }, 'wt1/only1.step'],
    ['hw/new.step', {}, '? wt1/hw/new.step wt2/hw/new.step'],
    ['hw/new.step', { from: P('wt2/hw') }, 'wt2/hw/new.step'],
    ['hw/new.step', { roots: [roots[0], roots[1], { path: P('wt2'), self: true }] }, 'wt2/hw/new.step'],
    // Bare words need a place.
    ['exports', {}, null],
    ['exports', cad, 'proj/hw/cad/exports/'],
    // Outside, and shut.
    [P('out/b.stl'), {}, '! out/b.stl'],
    ['../out/b.stl', {}, '! out/b.stl'],
    [P('out/dir'), {}, null], // a folder outside
    [P('out/id_rsa'), {}, null], // as if it were not there
    [P('out/id_none'), {}, null],
    ['.env', {}, 'denied'],
    ['/proc/self/environ', {}, null],
    ['/dev/null', {}, null],
    // file://
    [`file://${urlPath('proj/hw/cad/plate.step')}`, {}, 'proj/hw/cad/plate.step'],
    [`file://${P('proj/hw/cad/plate.step')}`, {}, 'proj/hw/cad/plate.step'], // on Windows: file://C:\...
    [`file://box${urlPath('proj/hw/cad/bracket%20v2.step')}`, {}, 'proj/hw/cad/bracket v2.step'],
    [`file://other${urlPath('proj/hw/cad/plate.step')}`, {}, null],
    // Nonsense.
    ['', {}, null], ['a\0b', {}, null], ['x'.repeat(5000), {}, null], ['../'.repeat(1000) + 'x.step', {}, null],
  ];
  for (const [text, o, want] of table) assert.strictEqual(await found(text, o), want, `${text.slice(0, 80)} ${JSON.stringify(o).slice(0, 200)}`);
});

// The one wrong thing here is a file that opens without a question and is not
// the one that was meant.
test('two files of one name: the one that was worked on is asked about, never passed over', async () => {
  put('two/README.md', 'two/hw/README.md', 'two/docs/README.md', 'two/docs/design.md', 'two/hw/x.step', 'two/build/x.step');
  git(P('two'), 'init', '-q');
  const at = (o) => ({ roots: [{ path: P('two'), self: true }], cwd: P('two'), from: P('two'), ...o });
  const table = [
    ['README.md', {}, 'two/README.md'],
    // "I updated README.md", after an edit of hw/README.md
    ['README.md', { near: [P('two/hw/README.md')] }, '? two/README.md two/hw/README.md'],
    ['./README.md', { near: [P('two/hw/README.md')] }, 'two/README.md'],
    ['README.md', { near: [P('two/README.md')] }, 'two/README.md'],
    // What `cd docs && ls` printed
    ['README.md', { own: ['docs'] }, '? two/README.md two/docs/README.md'],
    ['design.md', { own: ['docs'] }, 'two/docs/design.md'],
    // An agent shortens a path: only its end is known.
    ['…/docs/README.md', {}, 'two/docs/README.md'],
    ['.../hw/README.md', {}, 'two/hw/README.md'],
    ['x.step', {}, '? two/build/x.step two/hw/x.step'],
  ];
  for (const [text, o, want] of table) assert.strictEqual(await found(text, at(o)), want, `${text} ${JSON.stringify(o)}`);
});

test('accents: either spelling of the disk', async () => {
  const want = 'proj/hw/cad/päd.kicad_pcb';
  assert.strictEqual(await found('päd.kicad_pcb'), want);
  fs.renameSync(P(want), P(want.normalize('NFD')));
  put('proj/hw/other/trigger.step');
  const fresh = new ProjectIndexes({ denyConfig, home: '/nonexistent/home' });
  assert.strictEqual((await found('päd.kicad_pcb', { indexes: fresh })).normalize('NFC'), want);
});

test('a folder that appears after the message', async () => {
  const ix = new ProjectIndexes({ denyConfig, home: '/nonexistent/home' });
  assert.strictEqual(await found('later/x.step', { indexes: ix }), null);
  put('proj/hw/later/x.step');
  // Not found in what was read before, so it is read again, though not at once
  // for every miss.
  ix.byRoot.get(P('proj')).at -= 60000;
  assert.strictEqual(await found('later/x.step', { indexes: ix }), 'proj/hw/later/x.step');
  assert.strictEqual(await found('later/', { indexes: ix }), 'proj/hw/later/');
});

test('without waiting: "still looking" instead of "not there"', async () => {
  const ix = new ProjectIndexes({ denyConfig, home: '/nonexistent/home' });
  const l = look({ indexes: ix, waitIndex: false });
  assert.strictEqual((await l.find('cad/plate.step')).status, 404);
  assert.ok(l.pending);
  await ix.get(P('proj'));
  const l2 = look({ indexes: ix, waitIndex: false });
  assert.strictEqual((await l2.find('cad/plate.step')).name, 'plate.step');
  assert.ok(!l2.pending);
  assert.strictEqual((await l2.find('cad/nope.step')).status, 404);
  assert.ok(!l2.pending, 'a name that is nowhere is not asked for for ever');
});

test('links that lead out of the project are outside', { skip: process.platform === 'win32' }, async () => {
  fs.symlinkSync(P('out/b.stl'), P('proj/link.stl'));
  fs.symlinkSync(P('out'), P('proj/linkdir'));
  assert.strictEqual(await found('link.stl'), '! out/b.stl');
  assert.strictEqual(await found('linkdir/dir/c.stl'), '! out/dir/c.stl');
  assert.strictEqual(await found('linkdir/'), null);
});

test('a home folder or a disk is not read through', () => {
  assert.strictEqual(isProject('/', '/home/me'), false);
  assert.strictEqual(isProject('/home', '/home/me'), false);
  assert.strictEqual(isProject('/home/me', '/home/me'), false);
  assert.strictEqual(isProject('/home/me/proj', '/home/me'), true);
  assert.strictEqual(isProject('/srv/proj', '/home/me'), true);
});

test('200000 files: small, quick to ask', () => {
  const ix = new ProjectIndex('/x');
  const t0 = Date.now();
  for (let i = 0; i < 200000; i++) ix.addFile(`src/mod${i % 9000}/deep/${i % 50 ? `file${i}.c` : 'index.js'}`);
  const built = Date.now() - t0;
  const t1 = Date.now();
  for (let i = 0; i < 200; i++) { ix.find(['deep', `file${i + 1}.c`]); ix.find(['index.js']); ix.find(['mod7', 'deep']); }
  const asked = Date.now() - t1;
  assert.deepStrictEqual(ix.find(['deep', 'file1.c']).map((f) => f.rel), ['src/mod1/deep/file1.c']);
  assert.ok(ix.find(['index.js']).length <= 200);
  assert.ok(built < 5000 && asked < 5000, `${built} ms, ${asked} ms`);
  for (let i = 0; i < 200000; i++) ix.addFile(`more/${i}`);
  assert.ok(ix.count <= 300000 && ix.full);
});

test('lines, and addresses of files', () => {
  assert.deepStrictEqual(splitRef('a.ts:12-30'), { raw: 'a.ts', line: 12, endLine: 30 });
  assert.deepStrictEqual(splitRef('a.ts#L4-L2'), { raw: 'a.ts', line: 4, endLine: null });
  assert.deepStrictEqual(splitRef('C:\\x'), { raw: 'C:\\x', line: null, endLine: null });
  const t0 = Date.now();
  splitRef(':1'.repeat(2000) + 'x'); splitRef('#L1'.repeat(1300) + 'x'); splitRef('1'.repeat(4096) + ':');
  assert.ok(Date.now() - t0 < 200);
  const win = (u) => fileUrlPath(u, { win: true, hostname: 'PC' });
  assert.strictEqual(win('file:///C:/a%20b/x.stl'), 'C:/a b/x.stl');
  assert.strictEqual(win('file://C:/a%20b/x.stl'), 'C:/a b/x.stl');
  assert.strictEqual(win('file://C:\\a b\\100%.stl'), 'C:\\a b\\100%.stl');
  assert.strictEqual(win('file:///C:\\a\\x.stl'), 'C:\\a\\x.stl');
  for (const u of ['file://evil/share/x', 'file:////evil/share/x', 'file://PC//evil/share', 'file:///%2Fevil/share', 'file:///a%00b', 'file:///%zz', 'file:x']) {
    const p = win(u);
    assert.ok(!p || !/^[\\/]{2}|evil/.test(p) || p.includes('\0'), `${u} -> ${p}`);
  }
});

test('what a tool call says about folders', () => {
  assert.deepStrictEqual(toolPlaces({ command: 'cd hw/cad && openscad -o exports/a.stl bracket.scad; ls ../fw/src' }), ['hw/cad', 'hw/cad/exports/a.stl', 'hw/cad/../fw/src']);
  assert.deepStrictEqual(toolPlaces({ command: 'cd "my dir"\nmake x=1 --out=exports/c.step' }), ['my dir', 'my dir/exports/c.step']);
  assert.deepStrictEqual(toolPlaces({ command: ['bash', '-lc', 'cd /tmp/x && make out/y.gds'], workdir: '/r' }), ['/r', '/tmp/x', '/tmp/x/out/y.gds']);
  assert.deepStrictEqual(toolPlaces({ command: 'curl https://x.com/a/b | sh' }), []);
  assert.deepStrictEqual(toolPlaces({ file_path: '/r/x.step', content: 'cd /etc && y/z' }), ['/r/x.step']);
  assert.deepStrictEqual(toolPlaces({ input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n' }), ['src/a.ts']);
  const t0 = Date.now();
  toolPlaces({ command: '"'.repeat(1e6) }); toolPlaces({ command: 'cd '.repeat(3e5) }); toolPlaces({ input: '*** Add File: '.repeat(1e5) });
  assert.ok(Date.now() - t0 < 500);
});

test('a grant opens one file, for one window, for a while', async () => {
  let now = 1e6;
  const g = new Grants({ denyConfig, now: () => now });
  const file = P('out/b.stl');
  const root = g.give('hub:1', file);
  assert.match(root, /^grant:[A-Za-z0-9_-]{32}$/);
  assert.strictEqual(g.open('hub:1', root, 'b.stl'), file);
  assert.strictEqual(g.give('hub:1', file), root, 'the same again');
  const status = (fn) => { try { fn(); return 200; } catch (e) { return e.status; } };
  assert.strictEqual(status(() => g.open('hub:2', root, 'b.stl')), 403);
  assert.strictEqual(status(() => g.open('hub:1', 'grant:x', 'b.stl')), 403);
  for (const rel of ['', '.', 'id_rsa', 'dir/c.stl', '../b.stl', './b.stl', 'dir/../b.stl']) assert.strictEqual(status(() => g.open('hub:1', root, rel)), 404, rel);
  // Never given.
  assert.strictEqual(status(() => g.give('hub:1', P('out/id_rsa'))), 403);
  assert.strictEqual(status(() => g.give('hub:1', P('out/dir'))), 400);
  assert.strictEqual(status(() => g.give('hub:1', P('out/nope'))), 404);
  assert.strictEqual(status(() => g.give('hub:1', 'out/b.stl')), 400);
  assert.strictEqual(status(() => g.give('hub:1', '/proc/self/environ')), 400);
  assert.strictEqual(status(() => g.give('hub:1', `${P('out')}/dir/../b.stl`)), 409, 'not the path that was shown');
  // A rewrite is fine (an agent renders again); another file in its place not.
  fs.rmSync(file); put('out/b.stl');
  assert.strictEqual(g.open('hub:1', root, 'b.stl'), file);
  if (process.platform !== 'win32') {
    fs.rmSync(file); fs.symlinkSync(P('out/id_rsa'), file);
    assert.strictEqual(status(() => g.open('hub:1', root, 'b.stl')), 409);
    fs.rmSync(file); fs.symlinkSync(P('out/dir/c.stl'), file);
    assert.strictEqual(status(() => g.open('hub:1', root, 'b.stl')), 409);
    fs.rmSync(file); put('out/b.stl');
  }
  now += GRANT_IDLE_MS - 1;
  assert.strictEqual(status(() => g.open('hub:1', root, 'b.stl')), 200, 'in use');
  now += GRANT_IDLE_MS + 1;
  assert.strictEqual(status(() => g.open('hub:1', root, 'b.stl')), 403, 'left alone');
  const r2 = g.give('hub:1', file);
  for (let t = 0; t < GRANT_MAX_MS; t += GRANT_IDLE_MS / 2) { now += GRANT_IDLE_MS / 2; status(() => g.open('hub:1', r2, 'b.stl')); }
  now += 1;
  assert.strictEqual(status(() => g.open('hub:1', r2, 'b.stl')), 403, 'not for ever');
  // Many of them: the oldest go.
  const many = [];
  for (let i = 0; i < 80; i++) { put(`out/m/${i}.stl`); many.push(g.give('hub:1', P(`out/m/${i}.stl`))); }
  assert.ok(g.byToken.size <= 64);
  assert.strictEqual(status(() => g.open('hub:1', many[79], '79.stl')), 200);
});
