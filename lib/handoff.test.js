const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const H = require('./handoff');
const { cliEngine, parseNew, withChatHooks } = require('./hearthd/cli');
const { endTmux } = require('../scripts/lib/end-tmux');

const base = { session: 'claude-hub', index: 3, repo: '/srv/hearthbay', node: '/usr/bin/node', platform: 'linux' };

test('the command to type at the computer, per engine', () => {
  const cmd = (o) => H.desktopCommands({ ...base, ...o }).map((c) => c.command);
  assert.deepStrictEqual(cmd({ engine: 'tmux' }), ['tmux attach -t claude-hub:3']);
  assert.deepStrictEqual(cmd({ engine: 'wsl', distro: 'Ubuntu 24' }), ["wsl -d 'Ubuntu 24' -e tmux attach -t claude-hub:3"]);
  assert.deepStrictEqual(cmd({ engine: 'native', mirror: 'hearth-claude-hub' }),
    ['/usr/bin/node /srv/hearthbay/bin/hearth attach claude-hub:3', 'tmux attach -t hearth-claude-hub:3']);
  assert.deepStrictEqual(cmd({ engine: 'native', hearthOnPath: true, ns: 'staging' }), ['hearth --ns=staging attach claude-hub:3']);
  // A server with a folder of its own: a new terminal would look in the usual one.
  assert.deepStrictEqual(cmd({ engine: 'native', hearthOnPath: true, ns: 'trial', stateDir: '/srv/my trial' }), ["hearth --ns=trial '--state-dir=/srv/my trial' attach claude-hub:3"]);
  assert.deepStrictEqual(cmd({ engine: 'native', platform: 'win32', repo: "C:\\Users\\O'Neil\\hb", node: 'C:\\Program Files\\nodejs\\node.exe', session: 'administrator', index: 0, admin: true, ns: 'default' }),
    ["& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\O''Neil\\hb\\bin\\hearth' --admin attach administrator:0"]);
});

test('recent conversations: newest first, titled, junk left out', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-ho-')));
  const env = { CLAUDE_CONFIG_DIR: home };
  const proj = path.join(home, 'projects', '-w-robot');
  fs.mkdirSync(proj, { recursive: true });
  const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
  const now = Date.now();
  const write = (n, lines, ageMin) => {
    const f = path.join(proj, `${id(n)}.jsonl`);
    fs.writeFileSync(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
    fs.utimesSync(f, new Date(now - ageMin * 60000), new Date(now - ageMin * 60000));
  };
  const user = (text, extra) => ({ type: 'user', cwd: '/w/robot', uuid: 'u', timestamp: 't', message: { role: 'user', content: text }, ...extra });
  write(1, [user('make the bracket\n 5 mm thicker')], 60);
  write(2, ['{broken', { type: 'summary', summary: 'x' }, user('route the board')], 1);
  write(3, [user('sub agent work', { isSidechain: true })], 2);
  write(4, [{ type: 'system', cwd: '/w' }], 2);
  write(5, [user('ancient')], 60 * 24 * 99);
  fs.writeFileSync(path.join(proj, 'notes.jsonl'), '{}');
  try {
    const mine = H.recentSessions({ env, now }).filter((s) => s.cwd === '/w/robot');
    assert.deepStrictEqual(mine.map((s) => [s.id, s.title, s.live]), [[id(2), 'route the board', true], [id(1), 'make the bracket 5 mm thicker', false]]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  assert.strictEqual(H.resumeCommand('claude --model opus', id(1)), `claude --resume ${id(1)} --model opus`);
  assert.strictEqual(H.resumeCommand('claude', 'x; rm -rf ~'), null);
  assert.strictEqual(H.resumeCommand('my-wrapper', id(1)), null);
});

test('hearth picks the engine the server uses', () => {
  const no = { platform: 'linux', exists: () => false };
  assert.strictEqual(cliEngine({ ns: 'default' }, {}, no), 'tmux');
  assert.strictEqual(cliEngine({ ns: 'default' }, {}, { platform: 'linux', exists: () => true }), 'native', 'a hearthd is running');
  assert.strictEqual(cliEngine({ ns: 'default' }, {}, { platform: 'win32' }), 'native');
  assert.strictEqual(cliEngine({ ns: 'default' }, { HEARTHBAY_ENGINE: 'wsl' }, { platform: 'win32' }), 'wsl');
  assert.strictEqual(cliEngine({ ns: 'x', explicit: true }, { HEARTHBAY_ENGINE: 'tmux' }, no), 'native');
});

test('hearth new: the command after "--", or without it (PowerShell drops it)', () => {
  const cmd = (...a) => { const { req, attach } = parseNew(a, {}); return [req.session, req.cmd, req.args, attach]; };
  assert.deepStrictEqual(cmd('-s', 'hub', '-a', '--', 'gemini', '-p', 'x'), ['hub', 'gemini', ['-p', 'x'], true]);
  assert.deepStrictEqual(cmd('-s', 'hub', '-a', 'gemini', '-p', 'x'), ['hub', 'gemini', ['-p', 'x'], true]);
  assert.deepStrictEqual(cmd('-a'), ['main', undefined, undefined, true]);
  assert.throws(() => cmd('--what'), /unknown flag/);
});

test('hearth new -- claude gets the chat hooks when the server wrote them', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-wh-')));
  const env = { HEARTHBAY_AGENT_SESSIONS_DIR: dir };
  try {
    assert.deepStrictEqual(withChatHooks(['claude', '-c'], env), ['claude', '-c']);
    const f = path.join(dir, 'claude-chat-settings.json');
    fs.writeFileSync(f, '{}');
    assert.deepStrictEqual(withChatHooks(['claude', '-c'], env), ['claude', '--settings', f, '-c']);
    assert.deepStrictEqual(withChatHooks(['claude', '--settings', 'mine'], env), ['claude', '--settings', 'mine']);
    assert.deepStrictEqual(withChatHooks(['vim'], env), ['vim']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const haveTmux = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;
test('hearth ls/new/screen/kill/attach on tmux', { skip: haveTmux ? false : 'needs tmux' }, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-hc-')));
  const env = { ...process.env, TMUX_TMPDIR: dir, HEARTHBAY_ENGINE: 'tmux' };
  for (const k of ['TMUX', 'HEARTHD_NS', 'HEARTHD_STATE_DIR']) delete env[k];
  const hearth = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'hearth'), ...a], { env, encoding: 'utf8', timeout: 20000 });
  try {
    assert.deepStrictEqual([hearth('ls').status, hearth('ls').stdout], [0, '']);
    // Numbered from 0, or from the base-index of the user's tmux.conf.
    const one = hearth('new', '-s', 'work', '-n', 'a', '-c', dir, '--', '/bin/sh', '-c', 'echo hello-there; sleep 60').stdout.trim();
    const two = hearth('new', '-s', 'work', '-n', 'b', '--', 'sleep', '60').stdout.trim();
    assert.match(one, /^work:\d+$/);
    assert.strictEqual(two, `work:${Number(one.slice(5)) + 1}`);
    const ls = JSON.parse(hearth('ls', '--json').stdout);
    assert.deepStrictEqual(ls.map((w) => [w.target, w.name]), [[one, 'a'], [two, 'b']]);
    for (let i = 0; i < 20 && !/hello-there/.test(hearth('screen', one).stdout); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(hearth('screen', one).stdout, /hello-there/);
    const p = require('node-pty').spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'hearth'), 'attach', one], { cols: 80, rows: 24, env, cwd: dir });
    let out = '';
    const gone = new Promise((r) => p.onExit(r));
    p.onData((d) => { out += d; });
    for (let i = 0; i < 100 && !/hello-there/.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /hello-there/);
    // Detach with the user's own prefix key (C-b, for many C-a).
    const prefix = /^C-([a-z])$/.exec(spawnSync('tmux', ['show-options', '-gv', 'prefix'], { env, encoding: 'utf8' }).stdout.trim());
    assert.ok(prefix, 'a prefix this test can type');
    p.write(`${String.fromCharCode(prefix[1].charCodeAt(0) - 96)}d`);
    await gone;
    assert.strictEqual(JSON.parse(hearth('ls', '--json').stdout).length, 2, 'its view is gone with it');
    assert.strictEqual(hearth('attach', 'work:9').status, 1);
    assert.strictEqual(hearth('kill', one).status, 0);
    assert.strictEqual(hearth('upgrade-everything').status, 2);
  } finally {
    endTmux(env);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
