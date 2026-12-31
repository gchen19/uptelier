'use strict';
// scripts/update.js on an installed copy of its own: a real git remote and a real
// (small) server, with stand-ins for the service manager and npm. Nothing of the
// computer's own Uptelier is read, stopped or scheduled.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { scheduleFiles } = require('../scripts/update');

const REPO = path.join(__dirname, '..');
const skip = process.platform === 'win32' && 'its stand-ins are shell scripts';
const MAC = process.platform === 'darwin';

const SERVER = `
const http = require('http'), { readCommit, HEADER } = require('./lib/version');
const version = readCommit(__dirname).commit;
http.createServer((q, r) => { r.setHeader(HEADER, version || ''); r.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1');
`;
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function setup(t, { env = 'UPTELIER_ENGINE=native\n', killMode = 'process' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-update-')));
  const at = (...p) => path.join(root, ...p);
  const port = await freePort();
  const pid = () => { try { return Number(fs.readFileSync(at('pid'), 'utf8')); } catch (_) { return 0; } };
  // (A pid of 0 would be this test and all that runs it.)
  t.after(() => { if (pid() > 1) try { process.kill(pid(), 'SIGKILL'); } catch (_) {} fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  for (const d of ['bin', 'home', 'origin', 'tmp']) fs.mkdirSync(at(d));
  fs.writeFileSync(at('did'), '');
  fs.writeFileSync(at('killmode'), killMode);
  fs.writeFileSync(at('service'), 'uptelier'); // what it is called on macOS and Windows
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  // origin: this checkout's scripts, and the server above.
  const origin = at('origin'), live = at('live copy');
  git(origin, 'init', '-q'); git(origin, 'checkout', '-q', '-b', 'main');
  for (const d of ['lib', 'scripts']) fs.cpSync(path.join(REPO, d), path.join(origin, d), { recursive: true, filter: (f) => !/fixtures|demos|\.test\.js$/.test(f) });
  // commit({file: text}, channel) -> the commit, on main and on the channel.
  const commit = (files, channel = 'edge') => {
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(origin, f), text);
    git(origin, 'add', '-A'); git(origin, 'commit', '-q', '-m', 'x');
    if (channel) git(origin, 'branch', '-f', channel);
    return git(origin, 'rev-parse', 'HEAD');
  };
  const first = commit({ '.gitignore': '.env\nnode_modules/\n', 'server.js': SERVER, 'package.json': '{"version":"1.0.0"}', 'package-lock.json': '{}' });
  git(root, 'clone', '-q', origin, live);
  fs.mkdirSync(path.join(live, 'node_modules'));
  fs.writeFileSync(path.join(live, '.env'), `${env}UPTELIER_PORT=${port}\n`);

  const sh = (name, text) => fs.writeFileSync(at('bin', name), `#!/bin/bash\n${text}`, { mode: 0o755 });
  const start = `[ -s '${at('pid')}' ] && kill -9 $(cat '${at('pid')}') 2>/dev/null; cd '${live}'; PORT=${port} nohup '${process.execPath}' server.js >'${at('server.log')}' 2>&1 & echo $! >'${at('pid')}'`;
  sh('systemctl', `
case "$*" in
  *restart*) echo restart >>'${at('did')}'; ${start} ;;
  *KillMode*) cat '${at('killmode')}' ;;
  *daemon-reload*) echo reload >>'${at('did')}'; [ -e '${at('home', '.config/systemd/user/uptelier.service.d/keep-terminals.conf')}' ] && echo process >'${at('killmode')}' ;;
  *WorkingDirectory*uptelier) echo LoadState=loaded; echo 'WorkingDirectory=${live}' ;;
  *WorkingDirectory*) echo LoadState=not-found; echo WorkingDirectory= ;;
  *) echo "$*" >>'${at('did')}' ;;
esac; exit 0`);
  sh('launchctl', `
case "$*" in
  *kickstart*) echo "$*" | sed 's/.*com/restart com/' >>'${at('did')}'; ${start} ;;
  print*com.$(cat '${at('service')}')) echo "	working directory = ${live}" ;;
  print*) exit 113 ;;
  *) echo "$*" >>'${at('did')}' ;;
esac; exit 0`);
  sh('powershell.exe', `
task=$(cat '${at('service')}')
case "$*" in
  *Get-ScheduledTask*) [ "$UPTELIER_TASK" = "$task" ] && echo found ;;
  *"-TaskName $task"*) ;;
  *) echo "no task: $*"; exit 1 ;;
esac
case "$*" in
  *Get-ScheduledTask*) ;;
  *-StopOnly*) echo stop >>'${at('did')}'; [ -s '${at('pid')}' ] && kill -9 $(cat '${at('pid')}') 2>/dev/null ;;
  *) echo restart >>'${at('did')}'; ${start}; '${process.execPath}' '${live}/scripts/check-serving.js' '${live}' --timeout=5 ;;
esac`);
  sh('journalctl', `tail -n 5 '${at('server.log')}'`);
  sh('npm', `echo "npm $1 $2" >>'${at('did')}'; [ -e '${at('npm-fails')}' ] && { rm -rf node_modules; echo 'no network'; exit 1; }; mkdir -p node_modules; exit 0`);

  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(UPTEL|XDG_CONFIG|GIT_)/.test(k)));
  const run = (args = [], more = {}) => new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(live, 'scripts', 'update.js'), live, '--channel=edge', ...args], { env: { ...clean, HOME: at('home'), TMPDIR: at('tmp'), PATH: `${at('bin')}:${process.env.PATH}`, ...more } });
    let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => {
      // (launchctl's stand-in says which service.)
      const did = fs.readFileSync(at('did'), 'utf8').split('\n').filter(Boolean).map((l) => (MAC && l === 'restart com.uptelier' ? 'restart' : l));
      fs.writeFileSync(at('did'), '');
      resolve({ code, out, did });
    });
  });
  // As another platform: the same code, told so.
  const runAs = (platform) => new Promise((resolve) => {
    const js = `const {updater}=require(${JSON.stringify(path.join(live, 'scripts', 'update.js'))}); try { updater({dir:${JSON.stringify(live)},channel:'edge',platform:'${platform}'}).update(); } catch (e) { console.log(e.message); process.exitCode=1; }`;
    const c = spawn(process.execPath, ['-e', js], { env: { ...clean, HOME: at('home'), PATH: `${at('bin')}:${process.env.PATH}` } });
    let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (code) => { const did = fs.readFileSync(at('did'), 'utf8').split('\n').filter(Boolean); fs.writeFileSync(at('did'), ''); resolve({ code, out, did }); });
  });
  const serving = async () => { try { return (await fetch(`http://127.0.0.1:${port}/`)).headers.get('x-uptelier-version'); } catch (_) { return null; } };
  return { at, live, origin, git, commit, first, run, runAs, serving, head: () => git(live, 'rev-parse', 'HEAD') };
}

test('a newer version is put in place, and answers; then there is nothing to do', { skip }, async (t) => {
  const u = await setup(t);
  assert.match((await u.run()).out, /up to date/);
  const next = u.commit({ 'a.txt': '1' });
  const look = await u.run(['--check']);
  assert.match(look.out, /->/);
  assert.strictEqual(u.head(), u.first, '--check changes nothing');
  const r = await u.run();
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.did, ['restart'], 'same packages: no npm');
  assert.strictEqual(u.head(), next);
  assert.strictEqual(await u.serving(), next);
  const again = await u.run();
  assert.deepStrictEqual([again.code, again.did], [0, []]);
  assert.deepStrictEqual(fs.readdirSync(u.at('tmp')), [], 'nothing left behind');
});

test('other packages are installed before the restart', { skip }, async (t) => {
  const u = await setup(t);
  u.commit({ 'package-lock.json': '{"a":1}' });
  assert.deepStrictEqual((await u.run()).did, ['npm ci --omit=dev', 'restart']);
});

test('a version that does not start: the old one is back, and it is not tried again', { skip }, async (t) => {
  const u = await setup(t);
  const bad = u.commit({ 'server.js': 'console.error("boom at start"); process.exit(1);' });
  const r = await u.run();
  assert.strictEqual(r.code, 1);
  if (!MAC) assert.match(r.out, /boom at start/); // (there the log is a file in /tmp, the computer's own)
  assert.match(r.out, new RegExp(`back on ${u.first.slice(0, 7)}`));
  assert.strictEqual(u.head(), u.first);
  assert.strictEqual(await u.serving(), u.first);
  const again = await u.run();
  assert.deepStrictEqual([again.code, again.did], [0, []], again.out);
  assert.match(again.out, new RegExp(`${bad.slice(0, 7)} failed here before`));
  const good = u.commit({ 'server.js': SERVER });
  assert.strictEqual((await u.run()).code, 0);
  assert.strictEqual(await u.serving(), good);
});

test('packages that cannot be installed: back, and tried three times', { skip }, async (t) => {
  const u = await setup(t);
  const next = u.commit({ 'package.json': '{"version":"1.0.1"}' });
  const mine = path.join(u.live, 'node_modules', 'of-the-old-version');
  fs.writeFileSync(mine, '');
  fs.writeFileSync(u.at('npm-fails'), '');
  for (let i = 0; i < 3; i++) {
    const r = await u.run();
    assert.match(r.out, /no network[\s\S]*back on/);
    assert.deepStrictEqual([r.code, r.did], [1, ['npm ci --omit=dev', 'restart']], 'the way back needs no npm');
    assert.ok(fs.existsSync(mine), 'the packages are the old ones');
    assert.strictEqual(await u.serving(), u.first);
  }
  assert.match((await u.run()).out, /failed here before/);
  fs.rmSync(u.at('npm-fails'));
  const r = await u.run(['--retry']);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(await u.serving(), next);
  assert.ok(!fs.existsSync(mine));
  assert.ok(!fs.existsSync(path.join(u.live, '.git', 'uptelier-modules-before')));
});

test('an update that was cut off is done again, with its packages', { skip }, async (t) => {
  const u = await setup(t);
  const next = u.commit({ 'a.txt': '1' });
  u.git(u.live, 'fetch', '-q'); u.git(u.live, 'reset', '-q', '--hard', next);
  fs.writeFileSync(path.join(u.live, '.git', 'uptelier-update.json'), JSON.stringify({ pending: { from: u.first } }));
  const r = await u.run();
  assert.match(r.out, /cut off/);
  assert.deepStrictEqual(r.did, ['npm ci --omit=dev', 'restart']);
  assert.match((await u.run()).out, /up to date/);
});

test('nothing changes if the new version refuses the settings', { skip }, async (t) => {
  const u = await setup(t, { env: 'UPTELIER_ENGINE=zellij\n' });
  u.commit({ 'a.txt': '1' });
  const r = await u.run();
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /Zellij support was removed/);
  assert.deepStrictEqual(r.did, []);
  assert.strictEqual(u.head(), u.first);
});

test('work of one\'s own in the folder is never thrown away', { skip }, async (t) => {
  const u = await setup(t);
  u.commit({ 'a.txt': '1' });
  fs.appendFileSync(path.join(u.live, 'server.js'), '// mine\n');
  let r = await u.run();
  assert.match(r.out, /changed by hand[\s\S]*server\.js/);
  assert.deepStrictEqual([r.code, r.did], [1, []]);
  u.git(u.live, 'commit', '-qam', 'mine');
  r = await u.run();
  assert.match(r.out, /commits of your own/);
  assert.deepStrictEqual([r.code, r.did], [1, []]);
  assert.match(fs.readFileSync(path.join(u.live, 'server.js'), 'utf8'), /mine/);
});

test('a copy that is ahead of its channel stays where it is', { skip }, async (t) => {
  const u = await setup(t);
  const ahead = u.commit({ 'a.txt': '1' }, null);
  u.git(u.live, 'pull', '-q');
  const r = await u.run();
  assert.match(r.out, /is newer than edge/);
  assert.deepStrictEqual([r.code, r.did, u.head()], [0, [], ahead]);
});

test('a folder that no service runs, and an update that runs already', { skip }, async (t) => {
  const u = await setup(t);
  u.commit({ 'a.txt': '1' });
  const lock = path.join(u.live, '.git', 'uptelier-update.lock');
  fs.writeFileSync(lock, String(process.pid));
  assert.match((await u.run()).out, /another update is running/);
  fs.writeFileSync(lock, '999999999'); // ended without taking it away
  fs.writeFileSync(u.at('bin', 'systemctl'), '#!/bin/sh\necho LoadState=not-found\n');
  fs.writeFileSync(u.at('service'), 'none');
  const r = await u.run();
  assert.match(r.out, /no service runs/);
  assert.strictEqual(u.head(), u.first);
  assert.ok(!fs.existsSync(lock));
});

test('a service whose restart would end the terminals is put right first', { skip: process.platform !== 'linux' && 'systemd' }, async (t) => {
  const u = await setup(t, { killMode: 'control-group' });
  u.commit({ 'a.txt': '1' });
  const r = await u.run();
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.did, ['reload', 'restart']);
});

test('macOS and Windows: the same steps with their own services', { skip }, async (t) => {
  const u = await setup(t);
  const called = (name) => fs.writeFileSync(u.at('service'), name);
  let next = u.commit({ 'a.txt': '1' });
  let r = await u.runAs('darwin');
  assert.deepStrictEqual([r.code, r.did], [0, ['restart com.uptelier']], r.out);
  assert.strictEqual(await u.serving(), next);
  called('Uptelier');
  next = u.commit({ 'package-lock.json': '{"b":1}' });
  r = await u.runAs('win32');
  assert.deepStrictEqual([r.code, r.did], [0, ['stop', 'npm ci --omit=dev', 'restart']], r.out);
  assert.strictEqual(await u.serving(), next);
  u.commit({ 'server.js': 'process.exit(1)' });
  r = await u.runAs('win32');
  assert.strictEqual(r.code, 1);
  assert.strictEqual(await u.serving(), next, 'back on the old one');
});

test('--install writes the timer, --uninstall takes it away', { skip: process.platform !== 'linux' && 'systemd' }, async (t) => {
  const u = await setup(t);
  const units = u.at('home', '.config', 'systemd', 'user');
  let r = await u.run(['--install']);
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.did, ['reload', '--user enable --now uptelier-update.timer']);
  assert.match(fs.readFileSync(path.join(units, 'uptelier-update.service'), 'utf8'), /ExecStart="[^"]*node" "[^"]*live copy\/scripts\/update\.js" "[^"]*live copy" "--channel=edge"/);
  r = await u.run(['--uninstall']);
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(fs.readdirSync(units), []);
});

test('the files of the schedule: names, and characters that mean something', () => {
  const of = (platform, service) => scheduleFiles({ platform, home: '/h', node: '/n/node', dir: '/a&b/100%$x', channel: 'stable', service });
  const [unit] = of('linux', 'uptelier-staging');
  assert.strictEqual(path.basename(unit.file), 'uptelier-staging-update.service');
  assert.match(unit.text, /"\/a&b\/100%%\$\$x"/);
  const [plist] = of('darwin', '');
  assert.strictEqual(path.basename(plist.file), 'com.uptelier-update.plist');
  assert.match(plist.text, /<string>\/a&amp;b\/100%\$x<\/string>/);
});
