const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const F = require('./file-handoff');

const CLEAR = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_REMOTE_SESSION_ID', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'OPENCODE_SESSION_ID',
  'UPTEL_WINDOW', 'HEARTH_WINDOW', 'UPTELD_NS', 'HEARTHD_NS', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR'];
const bare = (extra) => { const env = { ...process.env }; for (const k of CLEAR) delete env[k]; return { ...env, ...extra }; };
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a], { cwd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

// One remote and two clones of it: two machines.
function machines(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fh-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const hub = path.join(dir, 'hub.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', hub);
  const [cloud, desk] = ['cloud', 'desk'].map((n) => path.join(dir, n));
  git(dir, 'clone', '-q', hub, cloud);
  // Line ends are converted here, which must not reach the files sent.
  fs.writeFileSync(path.join(cloud, '.gitattributes'), '* text eol=crlf\n');
  git(cloud, 'add', '.'); git(cloud, 'commit', '-qm', 'one'); git(cloud, 'push', '-q', 'origin', 'HEAD:main');
  git(dir, 'clone', '-q', hub, desk);
  return { dir, hub, cloud, desk, branches: () => git(hub, 'for-each-ref', '--format=%(refname:short)').split('\n') };
}

// A zip with one stored file.
function zip(name, data) {
  const n = Buffer.from(name), crc = zlib.crc32 ? zlib.crc32(data) : 0;
  const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4);
  head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(n.length, 26);
  const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6);
  dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length + data.length, 16);
  return Buffer.concat([head, n, data, dir, n, end]);
}

test('a handoff: the same bytes on the other side, and no trace on either', async (t) => {
  const m = machines(t);
  const bytes = Buffer.concat([Buffer.from('a\nb\r\n\0'), crypto.randomBytes(300000)]);
  const sent = path.join(m.dir, 'Eval bundle.bin');
  fs.writeFileSync(sent, bytes);
  const state = (c) => [git(c, 'status', '--porcelain'), git(c, 'for-each-ref'), git(c, 'count-objects'), git(c, 'rev-parse', 'HEAD')];
  const before = [state(m.cloud), state(m.desk)];
  const s = await F.send([sent], { cwd: m.cloud, note: 'run it\u001b[31m', from: { agent: 'claude', id: 'abcd-1', message: 'session_x' } });
  assert.match(s.code, /^eval-bundle-[0-9a-f]{4}$/);
  assert.deepStrictEqual(m.branches(), [`claude/handoff-${s.code}`, 'main']);
  assert.strictEqual(git(m.hub, 'log', '-1', '--format=%an %ae %P', `claude/handoff-${s.code}`), 'handoff handoff@localhost');
  assert.deepStrictEqual(await F.list({ cwd: m.desk }), [s.code]);
  // From a subfolder, and by the branch's name.
  fs.mkdirSync(path.join(m.desk, 'sub'));
  const r = await F.receive(s.branch, { cwd: path.join(m.desk, 'sub') });
  assert.strictEqual(r.dir, path.join(fs.realpathSync.native(m.desk), 'handoff', s.code));
  assert.ok(fs.readFileSync(path.join(r.dir, 'Eval bundle.bin')).equals(bytes));
  assert.deepStrictEqual([r.kept, r.problem, r.note, r.from.id], [false, '', 'run it [31m', 'abcd-1']);
  assert.deepStrictEqual(m.branches(), ['main']);
  assert.deepStrictEqual([state(m.cloud), state(m.desk)], before);
  assert.ok(!fs.existsSync(path.join(m.desk, '.git', 'FETCH_HEAD')));
  await assert.rejects(F.receive(s.code, { cwd: m.desk, to: 'again' }), /no handoff .* picked up already/);
});

test('archives are unpacked, --keep serves several receivers, drop ends it', async (t) => {
  const m = machines(t);
  fs.writeFileSync(path.join(m.dir, 'suite.zip'), zip('cases/one.txt', Buffer.from('case 1')));
  fs.writeFileSync(path.join(m.dir, 'broken.zip'), 'not a zip');
  const s = await F.send(['../suite.zip', '../broken.zip'], { cwd: m.cloud, keep: true });
  const a = await F.receive(s.code, { cwd: m.desk });
  assert.strictEqual(a.kept, true);
  assert.strictEqual(a.files[0].unpacked, 'suite');
  assert.strictEqual(fs.readFileSync(path.join(a.dir, 'suite', 'cases', 'one.txt'), 'utf8'), 'case 1');
  assert.ok(!a.files[1].unpacked && a.files[1].problem, 'says why, and leaves the file');
  assert.deepStrictEqual(fs.readdirSync(a.dir).sort(), ['.gitignore', 'broken.zip', 'suite', 'suite.zip']);
  await assert.rejects(F.receive(s.code, { cwd: m.desk }), /is there already/);
  const b = await F.receive(s.code, { cwd: m.desk, to: '../elsewhere', extract: false });
  assert.deepStrictEqual(fs.readdirSync(b.dir).sort(), ['broken.zip', 'suite.zip']);
  await F.drop(s.code, { cwd: m.desk });
  assert.deepStrictEqual([await F.list({ cwd: m.desk }), m.branches()], [[], ['main']]);
});

test('a branch that can\'t be deleted from here: the files are, and it says so', async (t) => {
  const m = machines(t);
  fs.writeFileSync(path.join(m.dir, 'x.txt'), 'x');
  git(m.hub, 'config', 'receive.denyDeletes', 'true');
  const s = await F.send(['../x.txt'], { cwd: m.cloud });
  const r = await F.receive(s.code, { cwd: m.desk });
  assert.strictEqual(fs.readFileSync(path.join(r.dir, 'x.txt'), 'utf8'), 'x');
  assert.match(r.problem, /denied|rejected|prohibited/);
  assert.ok(!r.problem.includes('\n'));
  // What a Claude cloud machine gets.
  assert.strictEqual(F.refusal('warning: push negotiation failed; proceeding anyway with push\nerror: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nfatal: the remote end hung up unexpectedly\n', 1), 'this machine is not allowed to');
});

test('what is refused before anything is sent', async (t) => {
  const m = machines(t);
  const at = (n) => path.join(m.dir, n);
  fs.writeFileSync(at('big.bin'), ''); fs.truncateSync(at('big.bin'), F.MAX_FILE + 1);
  fs.mkdirSync(at('folder'));
  fs.writeFileSync(at('a.txt'), 'a');
  const no = (files, why, o) => assert.rejects(F.send(files.map(at), { cwd: m.cloud, ...o }), why);
  await no(['big.bin'], /100 MB/);
  await no(['folder'], /zip it first/);
  await no(['none'], /no such file/);
  await no(['a.txt', 'a.txt'], /two of the files/);
  await no(['a.txt'], /no remote "work"/, { remote: 'work' });
  await assert.rejects(F.send([at('a.txt')], { cwd: m.dir }), /inside a clone/);
  assert.deepStrictEqual(m.branches(), ['main']);
});

test('a handoff made by someone else\'s hand can\'t write outside its folder', async (t) => {
  const m = machines(t);
  const plant = (code, manifest) => {
    const tree = (rows) => { const r = spawnSync('git', ['mktree'], { cwd: m.hub, input: rows, encoding: 'utf8' }); return r.stdout.trim(); };
    const blob = (s) => spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: m.hub, input: s, encoding: 'utf8' }).stdout.trim();
    const files = tree(`100644 blob ${blob('evil')}\tx\n`);
    const root = tree(`100644 blob ${blob(JSON.stringify(manifest))}\thandoff.json\n040000 tree ${files}\tfiles\n`);
    git(m.hub, 'update-ref', `refs/heads/claude/handoff-${code}`, git(m.hub, 'commit-tree', root, '-m', 'x'));
  };
  const sha256 = crypto.createHash('sha256').update('evil').digest('hex');
  const bad = ['../x', '/x', '..', 'a\\x', 'C:x', '', 'x\n', 'nul.txt', 5];
  for (const [i, name] of bad.entries()) {
    const code = `bad-000${i}`;
    plant(code, { v: 1, files: [{ name, sha256 }] });
    await assert.rejects(F.receive(code, { cwd: m.desk }), /can't be written here/, JSON.stringify(name));
  }
  plant('sum-0000', { v: 1, files: [{ name: 'x', sha256: '0'.repeat(64) }] });
  await assert.rejects(F.receive('sum-0000', { cwd: m.desk }), /did not arrive as it was sent/);
  assert.deepStrictEqual(fs.readdirSync(path.join(m.desk, 'handoff')), [], 'nothing half received');
  assert.ok(m.branches().includes('claude/handoff-sum-0000'), 'and it can be tried again');
  for (const c of ['main', '../main-0000', '--all-0000', 'x', '']) assert.throws(() => F.readCode(c), /not a handoff code/);
});

test('the command: send, receive, and its errors', (t) => {
  const m = machines(t);
  const run = (cwd, ...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'handoff'), ...a], { cwd, env: bare({ HOME: m.dir, USERPROFILE: m.dir, CODEX_THREAD_ID: 'thread-1' }), encoding: 'utf8' });
  fs.writeFileSync(path.join(m.dir, 'x.txt'), 'x');
  const s = run(m.cloud, 'send', '../x.txt', '--name=Eval', '--note', 'look at x');
  assert.strictEqual(s.status, 0, s.stderr);
  const code = /^Code: (eval-[0-9a-f]{4})$/m.exec(s.stdout)[1];
  assert.match(s.stdout, new RegExp(`node bin/handoff receive ${code}`));
  const r = run(m.desk, 'receive', code);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /x\.txt \(1 B, checked\)\nFrom: codex thread-1\nNote from the sender: look at x\n$/);
  assert.match(run(m.desk, 'ls').stdout, /Nothing is waiting/);
  assert.deepStrictEqual([run(m.desk, 'receive').status, run(m.desk, 'what').status, run(m.desk, 'send', 'x', '--what').status, run(m.desk, 'receive', code).status], [2, 2, 2, 1]);
});

test('which session this is: told by the agent, or by Uptelier\'s record', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fi-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '11111111-1111-4111-8111-111111111111';
  const env = (extra) => bare({ CLAUDE_CONFIG_DIR: path.join(home, '.claude'), UPTELIER_AGENT_SESSIONS_DIR: path.join(home, 'rec'), ...extra });
  assert.deepStrictEqual(F.sessions(env()), []);
  // A cloud machine.
  assert.deepStrictEqual(F.sessions(env({ CLAUDE_CODE_SESSION_ID: id, CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_01AbCdEfGh' })), [{ agent: 'claude', id, message: 'session_01AbCdEfGh' }]);
  // This computer: Remote Control off, on, and a note a crash left behind.
  const note = (pid, o) => { fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true }); fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, ...o })); };
  const mine = () => F.sessions(env({ CLAUDE_CODE_SESSION_ID: id }))[0].message;
  assert.strictEqual(mine(), '');
  note(5, { bridgeSessionId: null, updatedAt: 5 });
  assert.strictEqual(mine(), '');
  note(5, { bridgeSessionId: 'session_01Live000', updatedAt: 5 });
  note(4, { bridgeSessionId: 'session_01Old0000', updatedAt: 4 });
  assert.strictEqual(mine(), 'session_01Live000');
  note(5, { bridgeSessionId: 'x; rm -rf ~', updatedAt: 5 });
  assert.strictEqual(mine(), '');
  // An agent that tells its commands nothing, in an Uptelier terminal.
  fs.mkdirSync(path.join(home, 'rec'));
  fs.writeFileSync(path.join(home, 'rec', 'hearthd~default~claude-hub~3.json'), JSON.stringify({ agent: 'copilot', session_id: id }));
  assert.deepStrictEqual(F.sessions(env({ UPTEL_WINDOW: 'claude-hub:3', UPTELD_NS: 'default' })), [{ agent: 'copilot', id, message: '' }]);
  // One agent started by another.
  assert.deepStrictEqual(F.sessions(env({ CLAUDE_CODE_SESSION_ID: id, CODEX_THREAD_ID: 'thread-1' })).map((s) => s.agent), ['claude', 'codex']);
});
