// uptel autostart, staging, upgrade and job-object escape on Windows (#133/#135).
//
//   node --test lib/upteld/autostart.test.js
//
// Set UPTELD_TEST_SCHTASK=1 to also register (and remove) a logon Scheduled
// Task for a throwaway namespace.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const WIN = process.platform === 'win32';
const skip = false;
const winOnly = WIN ? false : 'Windows job objects';

const REPO = path.resolve(__dirname, '..', '..');
const UPTEL = path.join(REPO, 'bin', 'uptel');
const ns = `atest-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upteld-atest-')));
const baseEnv = { ...process.env, UPTELD_NS: ns, UPTELD_STATE_DIR: stateDir };
delete baseEnv.UPTELD_NO_AUTOSTART;
delete baseEnv.UPTELD_SPAWN;

const uptel = (args, env = {}) => spawnSync(process.execPath, [UPTEL, ...args], {
  env: { ...baseEnv, ...env }, encoding: 'utf8', timeout: 60000,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { pidAlive, stagedDirOf } = require('./stage');

async function stopDaemon() {
  const r = uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' });
  if (r.status !== 0) return;
  const pid = JSON.parse(r.stdout).pid;
  uptel(['shutdown'], { UPTELD_NO_AUTOSTART: '1' });
  for (let i = 0; i < 50 && pidAlive(pid); i++) await sleep(100);
}

test('the staged copy has every file of ours that the daemon loads', () => {
  const { REPO, SOURCES } = require('./stage');
  const todo = ['lib/upteld/upteld.js']; const seen = new Set();
  while (todo.length) {
    const rel = todo.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const text = fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/^\s*(?:\/\/|\*).*$/gm, '');
    for (const m of text.matchAll(/^(?:const|let) .*require\('(\.[^']*)'\)/gm)) { // (what is loaded only when used, by the server, is not needed)
      if (m[1].includes('package.json')) continue;
      const abs = require.resolve(path.resolve(REPO, path.dirname(rel), m[1]));
      todo.push(path.relative(REPO, abs).split(path.sep).join('/'));
    }
  }
  assert.deepStrictEqual([...seen].filter((f) => !SOURCES.includes(f)), []);
});

test.after(async () => {
  if (skip) return;
  await stopDaemon();
  await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('autostart stages a copy and runs upteld from it', { skip }, async () => {
  const r = uptel(['start']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /started upteld \(pid \d+, (wmi|detached), /);
  if (WIN) assert.match(r.stderr, /, wmi, /);
  const st = JSON.parse(uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' }).stdout);
  const { stageId } = require('./stage');
  const stageDir = path.join(stateDir, 'upteld', stageId());
  assert.strictEqual(st.script, path.join(stageDir, 'lib', 'upteld', 'daemon.js'), 'runs from the staged copy');
  assert.strictEqual(st.cwd, stageDir);
  assert.ok(fs.existsSync(path.join(stageDir, 'node_modules', 'node-pty', 'package.json')));
  assert.ok(!fs.existsSync(path.join(stageDir, 'node_modules', 'node-pty', 'src')), 'build-only parts not staged');
  assert.strictEqual(fs.readFileSync(path.join(stageDir, 'run', `${ns}.pid`), 'utf8'), String(st.pid));
  // A second start finds it running.
  const again = uptel(['start']);
  assert.strictEqual(again.status, 0);
  assert.doesNotMatch(again.stderr, /started upteld/);
  assert.match(again.stdout, new RegExp(`pid ${st.pid}`));
});

test('the staged daemon serves windows from the checkout-free copy', { skip }, async () => {
  const r = uptel(['new', '-s', 'w', '--', process.execPath, '-e', 'console.log("staged-ok"); setInterval(() => {}, 1e9)']);
  assert.strictEqual(r.status, 0, r.stderr);
  const target = r.stdout.trim();
  let text = '';
  for (let i = 0; i < 50 && !text.includes('staged-ok'); i++) { await sleep(100); text = uptel(['screen', target]).stdout; }
  assert.ok(text.includes('staged-ok'), text);
});

test('upgrade: no-op when current; --no-wait refuses; otherwise waits for windows, then restarts', { skip }, async () => {
  const cur = uptel(['upgrade']);
  assert.strictEqual(cur.status, 0, cur.stderr);
  assert.match(cur.stdout, /is current/);
  // A checkout whose daemon sources differ from the running one's: upgrade
  // must refuse (--no-wait) rather than kill the open window.
  const before = JSON.parse(uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' }).stdout).pid;
  const tmpRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upteld-fake-repo-')));
  try {
    // Copy the minimal tree the CLI needs, with one source byte changed.
    for (const rel of ['bin/uptel', ...require('./stage').SOURCES, 'lib/upteld/cli.js', 'lib/upteld/client.js', 'lib/upteld/autostart.js']) {
      fs.mkdirSync(path.dirname(path.join(tmpRepo, rel)), { recursive: true });
      fs.copyFileSync(path.join(REPO, rel), path.join(tmpRepo, rel));
    }
    fs.appendFileSync(path.join(tmpRepo, 'lib', 'upteld', 'modes.js'), '\n// changed\n');
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(tmpRepo, 'node_modules'), 'junction');
    const fakeUptel = path.join(tmpRepo, 'bin', 'uptel');
    const r = spawnSync(process.execPath, [fakeUptel, 'upgrade', '--no-wait'], { env: baseEnv, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stderr, /1 window\(s\) open/);
    assert.strictEqual(JSON.parse(uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' }).stdout).pid, before, 'not restarted');

    // Without flags it waits for the last window to close, then restarts.
    const up = spawn(process.execPath, [fakeUptel, 'upgrade'], { env: baseEnv });
    let out = '';
    let err = '';
    up.stdout.on('data', (d) => { out += d; });
    up.stderr.on('data', (d) => { err += d; });
    const done = new Promise((res) => up.on('exit', res));
    for (let i = 0; i < 100 && !/waiting for 1 window/.test(err); i++) await sleep(100);
    assert.match(err, /waiting for 1 window/);
    assert.strictEqual(JSON.parse(uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' }).stdout).pid, before, 'still waiting');
    assert.strictEqual(uptel(['kill', 'w:0']).status, 0);
    assert.strictEqual(await done, 0, out + err);
    assert.match(out, /upteld restarted/);
    const st = JSON.parse(uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' }).stdout);
    assert.notStrictEqual(st.pid, before);
    for (let i = 0; i < 50 && pidAlive(before); i++) await sleep(50);
    assert.ok(!pidAlive(before), 'old daemon gone');
    assert.notStrictEqual(path.basename(stagedDirOf(st.script)), require('./stage').stageId(), 'runs the new stage');
  } finally {
    // The new daemon runs from its staged copy, so deleting the checkout it
    // came from must not matter (checked by the next test).
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('the daemon keeps working after the checkout it was staged from is deleted', { skip }, async () => {
  const r = uptel(['new', '-s', 'after', '--', process.execPath, '-e', 'console.log("still-ok"); setInterval(() => {}, 1e9)']);
  assert.strictEqual(r.status, 0, r.stderr);
  const target = r.stdout.trim();
  let text = '';
  for (let i = 0; i < 50 && !text.includes('still-ok'); i++) { await sleep(100); text = uptel(['screen', target]).stdout; }
  assert.ok(text.includes('still-ok'), text);
  assert.strictEqual(uptel(['kill', target]).status, 0);
});

test('pruneStaged keeps the copy a live daemon runs from', { skip }, () => {
  const { pruneStaged } = require('./stage');
  const running = path.basename(stagedDirOf(JSON.parse(uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' }).stdout).script));
  const old = path.join(stateDir, 'upteld', '0.0.0-old');
  fs.mkdirSync(path.join(old, 'lib'), { recursive: true });
  const r = pruneStaged({ stateDir, keep: [] });
  assert.ok(r.removed.includes('0.0.0-old'));
  assert.ok(r.kept.includes(running), 'in-use copy kept');
  assert.ok(fs.existsSync(path.join(stateDir, 'upteld', running, 'lib', 'upteld', 'daemon.js')));
});

test('shutdown stops the daemon and releases the staged copy', { skip }, async () => {
  const st = JSON.parse(uptel(['stats'], { UPTELD_NO_AUTOSTART: '1' }).stdout);
  assert.strictEqual(uptel(['shutdown'], { UPTELD_NO_AUTOSTART: '1' }).status, 0);
  for (let i = 0; i < 50 && pidAlive(st.pid); i++) await sleep(100);
  assert.ok(!pidAlive(st.pid), 'daemon exited');
  const r = uptel(['ls'], { UPTELD_NO_AUTOSTART: '1' });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /not running/);
  const { stageInUse } = require('./stage');
  assert.ok(!stageInUse(stagedDirOf(st.script)), 'pid marker removed');
});

test('an upteld that crashed does not block the next one', { skip: WIN ? 'a named pipe goes with its process' : false }, async () => {
  const quiet = { UPTELD_NO_AUTOSTART: '1' };
  assert.strictEqual(uptel(['start']).status, 0);
  const st = JSON.parse(uptel(['stats'], quiet).stdout);
  const sock = require('./protocol').pipePath(ns, stateDir);
  assert.strictEqual(fs.statSync(sock).mode & 0o077, 0, 'only this user can connect');
  process.kill(st.pid, 'SIGKILL');
  for (let i = 0; i < 50 && pidAlive(st.pid); i++) await sleep(50);
  assert.ok(fs.existsSync(sock), 'its socket file is left behind');
  const ls = uptel(['ls'], quiet);
  assert.match(ls.stderr, /not running/, 'says so instead of a connection error');
  // Several clients at once: exactly one daemon comes out of it.
  const many = await Promise.all([1, 2, 3, 4].map(() => new Promise((res) => {
    const p = spawn(process.execPath, [path.join(REPO, 'bin', 'uptel'), 'start'], { env: baseEnv });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => res({ out, err }));
  })));
  const pids = new Set(many.map((o) => Number(/pid (\d+)/.exec(o.out)[1])));
  assert.strictEqual(pids.size, 1, `one daemon: ${[...pids]}`);
  assert.notStrictEqual([...pids][0], st.pid);
  // The other daemons they started must have given up first: one still booting
  // would find the place free once this one stops, and rightly take it.
  const started = many.flatMap((o) => { const m = /started upteld \(pid (\d+)/.exec(o.err); return m ? [Number(m[1])] : []; });
  assert.ok(started.includes([...pids][0]), `the one that answers is one of those started: ${started}`);
  for (let i = 0; i < 200 && started.filter(pidAlive).length > 1; i++) await sleep(50);
  assert.deepStrictEqual(started.filter(pidAlive), [...pids], 'the others are gone');
  await stopDaemon();
  assert.ok(!fs.existsSync(sock));
});

test('a socket path taken by something that is not a socket is left alone', { skip: WIN ? 'Unix sockets' : false }, async () => {
  const { clearStaleSocket } = require('./daemon');
  const f = path.join(stateDir, 'not-a-socket');
  fs.writeFileSync(f, 'keep');
  assert.strictEqual(await clearStaleSocket(f), false);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'keep');
  assert.ok(!fs.existsSync(`${f}.lock`));
});

function jobCheck(spawnMode) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(REPO, 'scripts', 'win-verify-upteld-job.ps1'), '-Spawn', spawnMode,
    '-Ns', `${ns}-job-${spawnMode}`, '-StateDir', path.join(stateDir, `job-${spawnMode}`)],
  { encoding: 'utf8', timeout: 90000, env: baseEnv });
  return JSON.parse(out.trim().split(/\r?\n/).pop());
}

test('WMI autostart escapes a KILL_ON_JOB_CLOSE job (the OpenSSH case)', { skip: winOnly }, () => {
  const r = jobCheck('wmi');
  assert.strictEqual(r.inJob, false, 'daemon is not in the caller\'s job');
  assert.strictEqual(r.survived, true, 'daemon survived the job closing');
});

test('control: a plain detached spawn dies with the job', { skip: winOnly }, () => {
  const r = jobCheck('detached');
  assert.strictEqual(r.inJob, true);
  assert.strictEqual(r.survived, false);
});

test('logon Scheduled Task install/uninstall', {
  skip: WIN && process.env.UPTELD_TEST_SCHTASK === '1' ? false : 'set UPTELD_TEST_SCHTASK=1',
}, () => {
  const taskNs = `${ns}-task`;
  const { taskName } = require('./autostart');
  const name = taskName(taskNs);
  try {
    const r = uptel(['--ns', taskNs, 'install-task']);
    assert.strictEqual(r.status, 0, r.stderr);
    const info = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `$t = Get-ScheduledTask -TaskName '${name}'; $t.Actions[0].Execute; $t.Actions[0].Arguments; $t.Triggers[0].CimClass.CimClassName`],
    { encoding: 'utf8' });
    assert.match(info, /node\.exe/i);
    assert.match(info, new RegExp(`start --ns=${taskNs}`));
    assert.match(info, /MSFT_TaskLogonTrigger/);
  } finally {
    const u = uptel(['--ns', taskNs, 'uninstall-task']);
    assert.match(u.stdout, /removed|no such task/);
  }
});

test('the stage follows node-pty\'s compiled files, and is refused without them', { skip: WIN ? 'uses links' : false }, () => {
  const { stageId, ensureStaged, nativeFiles } = require('./stage');
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upteld-stage-')));
  try {
    for (const rel of ['package.json', 'lib', path.join('public', 'term-limits.js')]) fs.cpSync(path.join(REPO, rel), path.join(repo, rel), { recursive: true });
    fs.cpSync(path.join(REPO, 'node_modules', 'node-pty'), path.join(repo, 'node_modules', 'node-pty'), { recursive: true });
    for (const d of fs.readdirSync(path.join(REPO, 'node_modules'))) {
      if (d !== 'node-pty') fs.symlinkSync(path.join(REPO, 'node_modules', d), path.join(repo, 'node_modules', d));
    }
    const ptyDir = path.join(repo, 'node_modules', 'node-pty');
    const before = stageId(repo);
    assert.strictEqual(stageId(repo), before);
    const files = nativeFiles(ptyDir);
    assert.ok(files.some((f) => path.basename(f) === 'pty.node'), String(files));
    for (const f of files) fs.appendFileSync(path.join(ptyDir, f), 'x');
    assert.notStrictEqual(stageId(repo), before, 'a rebuilt module is another daemon');
    for (const f of files) fs.rmSync(path.join(ptyDir, f));
    const st = path.join(repo, 'state');
    assert.throws(() => ensureStaged({ root: repo, stateDir: st }), /no compiled module/);
    assert.ok(!fs.existsSync(path.join(st, 'upteld')) || !fs.readdirSync(path.join(st, 'upteld')).length, 'nothing half-done is left');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('started by a systemd service: a scope of its own, or a plain start where that fails', { skip: process.platform !== 'linux' && 'systemd' }, () => {
  const { detachedCommand } = require('./autostart');
  const run = (env) => detachedCommand('/bin/echo', ['a b', '$X'], { env });
  assert.deepStrictEqual(run({}), ['/bin/echo', ['a b', '$X']]);
  assert.deepStrictEqual(detachedCommand('n', ['a'], { env: { INVOCATION_ID: '1' }, platform: 'darwin' }), ['n', ['a']]);
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upteld-sd-')));
  try {
    const [file, args] = run({ INVOCATION_ID: '1' });
    const go = (code) => {
      fs.writeFileSync(path.join(bin, 'systemd-run'), `#!/bin/sh\necho "$*" >> "${bin}/log"\n${code}\nwhile [ "$1" != -- ] && [ "$1" != true ]; do shift; done\n[ "$1" = -- ] && shift\nexec "$@"\n`, { mode: 0o755 });
      return spawnSync(file, args, { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' }).stdout;
    };
    assert.strictEqual(go(''), 'a b $X\n');
    assert.match(fs.readFileSync(path.join(bin, 'log'), 'utf8'), /--user --scope --collect --quiet -- \/bin\/echo a b \$X/);
    fs.rmSync(path.join(bin, 'log'));
    assert.strictEqual(go('exit 1'), 'a b $X\n');
    assert.doesNotMatch(fs.readFileSync(path.join(bin, 'log'), 'utf8'), /echo/);
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});

// Needs UAC and someone signed in at the desktop: not CI.
test('started from an elevated prompt, the daemon has no administrator rights', {
  skip: WIN && process.env.UPTELD_TEST_ELEVATED === '1' ? false : 'set UPTELD_TEST_ELEVATED=1, in an elevated prompt',
}, async () => {
  const isAdmin = '(New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)';
  const ps = (s) => execFileSync('powershell.exe', ['-NoProfile', '-Command', s], { encoding: 'utf8' }).trim();
  assert.strictEqual(ps(isAdmin), 'True', 'run this from an elevated prompt');
  await stopDaemon();
  const told = path.join(stateDir, 'rights.txt');
  const r = uptel(['new', '-s', 'rights', '--', 'powershell.exe', '-NoProfile', '-Command', `${isAdmin} | Out-File -Encoding ascii '${told}'; Start-Sleep 30`]);
  assert.strictEqual(r.status, 0, r.stderr);
  const pid = Number(/started upteld \(pid (\d+), limited,/.exec(r.stderr)?.[1]);
  assert.strictEqual(JSON.parse(uptel(['stats']).stdout).pid, pid, 'and it is the one that answers');
  for (let i = 0; i < 100 && !(fs.existsSync(told) && fs.readFileSync(told, 'utf8').trim()); i++) await sleep(100);
  assert.strictEqual(fs.readFileSync(told, 'utf8').trim(), 'False');
  assert.deepStrictEqual(fs.readdirSync(stateDir).filter((f) => f.startsWith('upteld-start-')), []);
  assert.strictEqual(ps("@(Get-ScheduledTask -TaskName 'upteld-start-*' -ErrorAction SilentlyContinue).Count"), '0');
  await stopDaemon();
});

test('a daemon that runs as administrator: the error says what to do', () => {
  const { refused } = require('./client');
  const e = Object.assign(new Error('connect EPERM \\\\.\\pipe\\x'), { code: 'EPERM' });
  assert.match(refused(e, 'default', 'win32').message, /started as administrator.*node bin\\uptel shutdown$/);
  assert.match(refused(e, 'stg', 'win32').message, /--ns=stg shutdown$/);
  assert.strictEqual(refused(e, 'default-admin', 'win32'), e);
  assert.strictEqual(refused(e, 'default', 'linux'), e);
  const gone = Object.assign(new Error('x'), { code: 'ENOENT' });
  assert.strictEqual(refused(gone, 'default', 'win32'), gone);
});

test('the choice of Windows console reaches the daemon as an argument: WMI passes no environment', () => {
  const { daemonArgs } = require('./autostart');
  const prev = process.env.UPTELIER_CONPTY_DLL;
  const args = (v) => {
    if (v === undefined) delete process.env.UPTELIER_CONPTY_DLL; else process.env.UPTELIER_CONPTY_DLL = v;
    return daemonArgs('h.js', { ns: 'x', stateDir: '.' }).filter((a) => a.startsWith('--conpty'));
  };
  try {
    assert.deepStrictEqual([args('0'), args('1'), args('x y'), args(undefined)], [['--conpty-dll=0'], ['--conpty-dll=1'], [], []]);
  } finally { if (prev === undefined) delete process.env.UPTELIER_CONPTY_DLL; else process.env.UPTELIER_CONPTY_DLL = prev; }
});

test('and so does the wish to log what the prompts say', () => {
  const { daemonArgs } = require('./autostart');
  const prev = process.env.UPTELD_LOG_FOLDERS;
  const has = () => daemonArgs('h.js', { ns: 'x', stateDir: '.' }).includes('--log-folders=1');
  try {
    process.env.UPTELD_LOG_FOLDERS = '1';
    assert.ok(has());
    delete process.env.UPTELD_LOG_FOLDERS;
    assert.ok(!has(), 'off by default: the log would hold what is on the screen');
  } finally { if (prev !== undefined) process.env.UPTELD_LOG_FOLDERS = prev; else delete process.env.UPTELD_LOG_FOLDERS; }
});
