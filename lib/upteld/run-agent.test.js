// `uptel run` and the shell wrappers around it: the agent gets the arguments
// that were typed, in a window of its own, or runs where it was started.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { which } = require('../shells');
const R = require('./run-agent');

const WIN = process.platform === 'win32';
const ROOT = path.join(__dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'uptel');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(50); }
}

test('what runs where it was typed', () => {
  const why = (name, args = [], o = {}) => R.whyHere(name, args, { env: {}, ...o });
  assert.strictEqual(why('claude'), null);
  assert.strictEqual(why('claude', ['--resume']), null);
  assert.strictEqual(why('claude', ['fix the tests']), null);
  assert.strictEqual(why('codex', ['-p', 'work']), null, 'a profile, not "print"');
  for (const a of [['-p', 'hi'], ['--version'], ['mcp', 'list']]) assert.ok(why('claude', a), a.join(' '));
  assert.ok(why('codex', ['exec', 'x']));
  assert.ok(why('claude', [], { tty: false }));
  for (const env of [{ UPTEL_WINDOW: 'a:0' }, { TMUX: 'x' }, { TERM_PROGRAM: 'vscode' }, { UPTELIER_RUN: '0' }]) assert.ok(why('claude', [], { env }), JSON.stringify(env));
});

test('the agent\'s own options stay its own', () => {
  assert.deepStrictEqual(R.parseRun(['--shell', 'cmd.exe', '-d', 'claude', '-d', '--shell', 'x', '--', 'y']),
    { shell: 'cmd.exe', detach: true, name: 'claude', args: ['-d', '--shell', 'x', '--', 'y'] });
  assert.strictEqual(R.parseRun([]), null);
  assert.strictEqual(R.parseRun(['--what', 'claude']), null);
  const { rest, opts } = require('./cli').parseGlobal(['--ns=x', 'run', 'claude', '--admin', '--ns=y']);
  assert.deepStrictEqual(rest, ['run', 'claude', '--admin', '--ns=y']);
  assert.strictEqual(opts.ns, 'x');
  assert.ok(!opts.admin);
});

const WORDS = ['-m', 'two words', "it's $HOME `id` \\ !x", 'a & b | c > d', '100% %PATH%', '*', '~', '', 'é ❯'];
test('the line, for each kind of shell', () => {
  assert.strictEqual(R.commandLine(['claude', '--model=opus', 'a b'], 'posix').line, "claude --model=opus 'a b'");
  assert.strictEqual(R.commandLine(['claude', "it's ’x’"], 'powershell').line, "claude 'it''s ’’x’’'");
  assert.strictEqual(R.commandLine(['claude', '@x', 'a,b'], 'powershell').line, "claude '@x' 'a,b'");
  assert.deepStrictEqual(R.commandLine(['claude', 'a & b', '50% off'], 'cmd'), { line: 'claude "a & b" "%UPTELIER_ARG_1%"', env: { UPTELIER_ARG_1: '50% off' } });
  // What can't be typed goes another way, or not at all.
  assert.deepStrictEqual(R.commandLine(['claude', 'a\nb'], 'posix'), { line: 'claude "$UPTELIER_ARG_1"', env: { UPTELIER_ARG_1: 'a\nb' } });
  assert.strictEqual(R.commandLine(['claude', 'a\tb'], 'powershell').line, 'claude $env:UPTELIER_ARG_1');
  assert.strictEqual(R.commandLine(['claude', 'x'.repeat(5000)], 'posix').line.length < 100, true);
  for (const w of ['say "hi"', 'a\nb', 'x'.repeat(7000)]) assert.strictEqual(R.commandLine(['claude', w], 'cmd'), null);
  assert.strictEqual(R.commandLine(['claude', 'a b'], 'other'), null);
  assert.strictEqual(R.commandLine(['claude', '-c'], 'other').line, 'claude -c');
});

test('a Unix shell reads the line back as it was', { skip: WIN }, () => {
  const { line, env } = R.commandLine(['printf', '%s\\0', ...WORDS, 'a\nb\tc'], 'posix');
  const r = spawnSync('bash', ['-c', line], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.deepStrictEqual(r.stdout.split('\0').slice(0, -1), [...WORDS, 'a\nb\tc']);
});

test('the window\'s environment is the shell\'s, without its terminal', () => {
  const e = R.windowEnv({ PATH: 'p', API_KEY: 'k', TERM: 'x', TMUX: 't', WT_SESSION: 'w', UPTELD_NS: 'n', PS1: '$', '=C:': 'C:\\', PSModulePath: 'm' }, 'linux');
  assert.deepStrictEqual(e, { PATH: 'p', API_KEY: 'k', PSModulePath: 'm' });
  assert.deepStrictEqual(R.windowEnv({ PATH: 'p' }, 'win32'), { Path: 'p' }, 'one PATH, as the daemon spells it');
});

test('a session the app shows', () => {
  assert.strictEqual(R.sessionFor('agy', {}), 'agy-hub');
  assert.strictEqual(R.sessionFor('claude.exe', {}), 'claude-hub');
  assert.strictEqual(R.sessionFor('codex', {}), 'claude-hub', 'codex-hub is not listed');
  assert.strictEqual(R.sessionFor('codex', { TMUX_SESSIONS: 'work, codex-hub' }), 'codex-hub');
  assert.strictEqual(R.sessionFor('codex', { TMUX_SESSIONS: 'work' }), 'work');
});

test('plan: in the window\'s shell, with the hooks the server wrote', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-run-'));
  try {
    const env = { UPTELIER_AGENT_SESSIONS_DIR: dir, SHELL: '/bin/bash' };
    const plan = (name, args, o) => R.plan({ name, args, shell: null }, { env, cwd: '/x/my proj', platform: 'linux', find: () => '/bin/x', ...o });
    assert.strictEqual(plan('claude', ['a b']).line, "command claude 'a b'");
    const file = path.join(dir, 'claude-chat-settings.json');
    fs.writeFileSync(file, '{}');
    const p = plan('claude', ['a b']);
    assert.strictEqual(p.line, `command claude --settings "${file}" 'a b'`);
    assert.strictEqual(p.env.UPTELIER_CLAUDE_SETTINGS, file);
    assert.deepStrictEqual([p.session, p.title, p.record], ['claude-hub', 'my-proj', { agent: 'claude' }]);
    assert.strictEqual(plan('claude', ['--settings', 'mine.json']).line, 'command claude --settings mine.json');
    const c = R.plan({ name: 'claude', args: [], shell: 'C:\\Windows\\System32\\cmd.exe' }, { env, cwd: 'C:\\x', platform: 'win32', find: () => 'x' });
    assert.strictEqual(c.line, ` claude --settings "${file}"`, 'past the macro of the same name');
    assert.ok(plan('claude', [], { find: () => null }).here);
    assert.ok(plan('./claude', []).here);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- for real: a shell with the wrappers, an agent that writes down its words -----

// (Start-Uptelier: not the task of the PC this runs on.)
const PS = {
  args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-Command', `. '${path.join(ROOT, 'profile.example.ps1')}'; function Start-Uptelier { }`],
  say: '"it is $(1+1)"', said: 'it is 2',
};
const SHELLS = WIN ? {
  powershell: { cmd: 'powershell.exe', ...PS },
  cmd: { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/k', path.join(ROOT, 'profile.example.cmd')], say: '"a & b"', said: 'a & b' },
} : {
  bash: { cmd: 'bash', args: ['--rcfile', path.join(ROOT, 'bashrc.example')], say: '"it is $((1+1))"', said: 'it is 2' },
};
const PWSH = which('pwsh');
if (PWSH) SHELLS.pwsh = { cmd: PWSH, ...PS };
for (const [id, sh] of Object.entries(SHELLS)) {
  test(`typing the agent's name in ${id} opens it in a window, attached`, { timeout: 180000 }, async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-wrap-')));
    const bin = path.join(dir, 'bin'), log = path.join(dir, 'log'), work = path.join(dir, 'my proj');
    fs.mkdirSync(bin); fs.mkdirSync(work); fs.mkdirSync(path.join(dir, 'rec'));
    // Interactive it stays until a line comes; with -p it ends.
    const js = path.join(bin, 'agent.js');
    fs.writeFileSync(js, `const a = process.argv.slice(2);
      require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ a, w: process.env.UPTEL_WINDOW || null, k: process.env.MY_KEY, cwd: process.cwd(), tty: !!process.stdin.isTTY }) + '\\n');
      console.log('AGENT ' + (a.includes('-p') ? 'printed' : 'ready')); if (!a.includes('-p')) process.stdin.once('data', () => process.exit(0));`);
    if (WIN) fs.writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "${js}" %*\r\n`);
    else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, UPTELD_NS: `wrap-${id}-${process.pid}`, UPTELD_STATE_DIR: path.join(dir, 'state'), UPTELIER_AGENT_SESSIONS_DIR: path.join(dir, 'rec'), UPTELIER_DIR: ROOT, MY_KEY: 'k1', HOME: dir };
    if (WIN) delete env.HOME;
    for (const k of ['UPTELD_NO_AUTOSTART', 'UPTEL_WINDOW', 'UPTELIER_RUN', 'UPTELIER_TMUX', 'TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'TMUX_SESSIONS']) delete env[k];
    const p = Object.keys(env).find((k) => /^path$/i.test(k));
    env[p] = `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${env[p]}`;
    const said = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
    const uptel = (...a) => spawnSync(process.execPath, [BIN, ...a], { env, encoding: 'utf8', timeout: 60000 });
    let term = null, out = '';
    try {
      term = require('node-pty').spawn(sh.cmd, sh.args, { cols: 100, rows: 30, cwd: work, env, name: 'xterm-256color' });
      // (Where is the cursor? A terminal answers; ConPTY does it itself.)
      term.onData((d) => { out += d; if (!WIN) for (const _ of d.matchAll(/\x1b\[6n/g)) term.write('\x1b[1;1R'); });
      // PowerShell on a Unix reads only some time after its prompt (it then asks where
      // the cursor is): an Enter that comes earlier is read as a mere new line.
      const reads = async () => { if (!WIN && id === 'pwsh') assert.ok(await waitFor(() => />[^>]*\x1b\[6n/.test(out)), `not reading\n${JSON.stringify(out.slice(-500))}`); };
      const line = async (s, seen) => { await reads(); out = ''; term.write(`${s}\r`); assert.ok(await waitFor(() => seen.test(out)), `${s}\n${out.slice(-1500)}`); };
      const text = () => out.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[\d;?]*[a-zA-Z]/g, '');
      assert.ok(await waitFor(() => /[>$#]\s*$/.test(text())), out);

      await line(`claude -p ${sh.say}`, /AGENT printed/);
      assert.deepStrictEqual(said().map((x) => [x.a, x.w]), [[['-p', sh.said], null]], 'printed right here');
      assert.ok(!uptel('ls').stdout, 'and no window');

      await line(`claude --model x ${sh.say}`, /AGENT ready/);
      const got = said()[1];
      assert.deepStrictEqual([got.a, got.w, got.k, got.tty], [['--model', 'x', sh.said], 'claude-hub:0', 'k1', true]);
      assert.strictEqual(fs.realpathSync.native(got.cwd), fs.realpathSync.native(work));
      assert.match(uptel('ls').stdout, /^claude-hub:0\tmy-proj\t100x30\tattached=1/);
      const rec = JSON.parse(fs.readFileSync(fs.readdirSync(path.join(dir, 'rec')).filter((f) => /claude-hub.*\.json$/.test(f)).map((f) => path.join(dir, 'rec', f))[0], 'utf8'));
      assert.deepStrictEqual([rec.agent, rec.launch], ['claude', true]);

      out = '';
      term.write('\x02'); term.write('d');
      assert.ok(await waitFor(() => /detached from claude-hub:0/.test(out)), JSON.stringify(out.slice(-800)));
      assert.match(uptel('screen', 'claude-hub:0').stdout, /AGENT ready/, 'and it keeps running');
      await sleep(1000);
      assert.strictEqual(said().length, 2, 'not once more here');
    } finally {
      uptel('shutdown');
      if (term) { try { term.kill(); } catch (_) { /* gone */ } }
      await sleep(300);
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  });
}

test('when there can be no window, the agent still starts here', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-run-'));
  try {
    const env = { ...process.env, UPTELD_NS: `none-${process.pid}`, UPTELD_STATE_DIR: dir, UPTELD_NO_AUTOSTART: '1' };
    for (const k of ['UPTEL_WINDOW', 'TMUX', 'TERM_PROGRAM']) delete env[k];
    const r = spawnSync(process.execPath, [BIN, 'run', '-d', 'node', 'x.js'], { env, encoding: 'utf8' });
    assert.strictEqual(r.status, R.HERE);
    assert.match(r.stderr, /upteld is not running.*starting node here/);
    assert.strictEqual(spawnSync(process.execPath, [BIN, 'run', 'claude'], { env, encoding: 'utf8' }).status, R.HERE, 'no terminal');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
