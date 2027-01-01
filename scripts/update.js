#!/usr/bin/env node
'use strict';

// Brings an installed copy of Uptelier up to date, and back if that fails.
//
//   node scripts/update.js [folder] [--channel=stable|edge]     update now
//     --check       only say what it would do
//     --retry       also a version that failed here before
//     --install     do this every 5 minutes; --uninstall ends that
//     --service=X   the service that runs the folder, if it isn't found
//     --log=FILE    write there as well
//
// A channel is a branch of origin: `edge` is the last commit of main that passed
// all tests, `stable` the last release (docs/updating.md). The machine asks; it
// takes no connection and holds no secret.
//
// In this order: is there something newer; would the new version start with this
// .env; only then the files, the packages if they changed, the restart, and
// whether it is the new version that answers. If not, the old one is put back.
//
// Everything needed is loaded at the start: the files under this very script are
// exchanged while it runs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { stateHome } = require('../lib/state-home');

const CHANNELS = ['stable', 'edge'];
const TRIES = 3; // of a version whose packages can't be installed: that may be the network
const EVERY = 5; // minutes

class Stop extends Error {}
const stop = (m) => { throw new Stop(m); };
const short = (c) => c.slice(0, 7);

function updater({ dir, channel = 'stable', service = '', platform = process.platform, env = process.env, say = console.log }) {
  const win = platform === 'win32';
  env = { GIT_SSH_COMMAND: 'ssh -oBatchMode=yes', ...env, GIT_TERMINAL_PROMPT: '0' };
  if (platform === 'linux' && !env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = `/run/user/${os.userInfo().uid}`;

  // -> { code, out }: never throws for a command that fails.
  function run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 15 * 60000, maxBuffer: 64 << 20, ...opts });
    return { code: r.error ? 127 : r.status === null ? 1 : r.status, out: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}`.trim(), stdout: r.stdout || '' };
  }
  const must = (what, r) => (r.code === 0 ? r : stop(`${what}: ${r.out.split('\n').slice(-15).join('\n')}`));
  const git = (...a) => must(`git ${a[0]} failed`, run('git', a)).stdout.trim();
  const node = (...a) => run(process.execPath, a);
  const isIn = (a, b) => run('git', ['merge-base', '--is-ancestor', a, b]).code === 0;

  const gitDir = git('rev-parse', '--absolute-git-dir');
  if (fs.realpathSync(git('rev-parse', '--show-toplevel')) !== fs.realpathSync(dir)) stop(`${dir} is not the top folder of a git checkout`);

  // What went wrong last, and an update that was cut off.
  const stateFile = path.join(gitDir, 'uptelier-update.json');
  const state = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { return {}; } };
  const remember = (s) => { fs.writeFileSync(`${stateFile}.new`, JSON.stringify(s)); fs.renameSync(`${stateFile}.new`, stateFile); };

  // --- the service -----------------------------------------------------------
  const same = (a) => { try { return fs.realpathSync(a) === fs.realpathSync(dir); } catch (_) { return false; } };
  const names = service ? [service] : [{ darwin: 'com.uptelier', win32: 'Uptelier' }[platform] || 'uptelier'];
  const domain = () => `gui/${os.userInfo().uid}`;
  const kinds = {
    linux: {
      find: () => names.find((n) => {
        const r = run('systemctl', ['--user', 'show', '-p', 'LoadState', '-p', 'WorkingDirectory', n]);
        return /^LoadState=loaded$/m.test(r.out) && (service || same((/^WorkingDirectory=(.+)$/m.exec(r.out) || [])[1] || ''));
      }),
      prepare(name) {
        // A unit from before install-systemd.sh said KillMode=process ends the
        // terminals with the server. A setting beside it puts that right.
        if (run('systemctl', ['--user', 'show', '-p', 'KillMode', '--value', name]).stdout.trim() !== 'process') {
          const d = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 'systemd', 'user', `${name.replace(/\.service$/, '')}.service.d`);
          fs.mkdirSync(d, { recursive: true });
          fs.writeFileSync(path.join(d, 'keep-terminals.conf'), '[Service]\nKillMode=process\nOOMPolicy=continue\n');
          must('systemctl daemon-reload failed', run('systemctl', ['--user', 'daemon-reload']));
          if (run('systemctl', ['--user', 'show', '-p', 'KillMode', '--value', name]).stdout.trim() !== 'process') stop(`a restart of ${name} would end its terminals, and ${d} did not change that`);
        }
      },
      restart: (name) => must(`restarting ${name} failed`, run('systemctl', ['--user', 'restart', name])),
      log: (name) => run('journalctl', ['--user', '-u', name, '--since', '-2min', '-n', '15', '--no-pager', '-o', 'cat']).out,
    },
    darwin: {
      find: () => names.find((n) => {
        const r = run('launchctl', ['print', `${domain()}/${n}`]);
        return r.code === 0 && (service || same((/^\s*working directory = (.+)$/m.exec(r.out) || [])[1] || ''));
      }),
      restart: (name) => must(`restarting ${name} failed`, run('launchctl', ['kickstart', '-k', `${domain()}/${name}`])),
      log: (name) => { try { return fs.readFileSync(`/tmp/${name.replace(/^com\./, '')}.err`, 'utf8').trim().split('\n').slice(-15).join('\n'); } catch (_) { return ''; } },
    },
    win32: {
      // restart-service.ps1 knows the task, ends what the task leaves behind and
      // checks the answer. It is the one of the version that is in the folder.
      find: () => names.find((n) => /found/.test(run('powershell.exe', ['-NoProfile', '-Command', "if (Get-ScheduledTask -TaskName $env:UPTELIER_TASK -ErrorAction SilentlyContinue) { 'found' }"], { env: { ...env, UPTELIER_TASK: n } }).stdout)),
      script: (name, ...more) => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'scripts', 'restart-service.ps1'), '-RepoPath', dir, '-TaskName', name, ...more]),
      stop(name) { must('stopping the service failed', this.script(name, '-StopOnly')); },
      restart(name) { must('the new version does not answer', this.script(name)); },
      log: () => '',
    },
  };
  const svc = kinds[platform] || stop(`no updates on ${platform}`);
  const findService = () => svc.find() || stop(`no service runs ${dir}. Install it first (docs/setup.md), or name it with --service`);

  // --- what there is to do ---------------------------------------------------
  // -> { from, to, why }: `to` only if there is something to do.
  function plan({ retry = false } = {}) {
    if (!CHANNELS.includes(channel)) stop(`no channel "${channel}": ${CHANNELS.join(' or ')}`);
    const changed = git('status', '--porcelain', '--untracked-files=no');
    if (changed) stop(`files in ${dir} were changed by hand. An update would lose that, so nothing was done:\n${changed}`);
    const ref = `refs/remotes/origin/${channel}`;
    must(`can't get "${channel}" from origin`, run('git', ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${channel}:${ref}`]));
    const s = state();
    const head = git('rev-parse', 'HEAD');
    const to = git('rev-parse', ref);
    const from = s.pending ? s.pending.from : head;
    if (s.failed && s.failed.commit === to && !retry && (s.failed.kind !== 'install' || s.failed.tries >= TRIES)) {
      return { from, why: `${short(to)} failed here before and is left out until there is a newer one (--retry tries again)` };
    }
    if (head === to) return s.pending ? { from, to, why: 'the last update was cut off' } : { from, why: `up to date: ${short(to)} is the newest on ${channel}` };
    if (isIn(to, head)) return { from, why: `${short(head)} is newer than ${channel} (${short(to)}): waiting for it to catch up` };
    if (!isIn(head, to)) stop(`${short(head)} is not part of ${channel}: there are commits of your own in ${dir}. Nothing was done`);
    return { from, to, why: `${short(head)} -> ${short(to)} (${channel})` };
  }

  // Would that version start with this folder's .env? Asked of a copy of it.
  function checkSettings(to) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uptelier-update-'));
    try {
      const own = { env: { ...env, GIT_INDEX_FILE: path.join(tmp, 'index') } };
      const files = must('git ls-tree failed', run('git', ['ls-tree', '-r', '-z', '--name-only', to, '--', 'lib', 'scripts'])).stdout;
      must('git read-tree failed', run('git', ['read-tree', to], own));
      must('git checkout-index failed', run('git', ['checkout-index', '-z', '--stdin', `--prefix=${tmp.replace(/\\/g, '/')}/`], { ...own, input: files }));
      must('the running version was left alone', node(path.join(tmp, 'scripts', 'check-settings.js'), dir));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }

  const needsPackages = (a, b) => !fs.existsSync(path.join(dir, 'node_modules'))
    || run('git', ['diff', '--quiet', a, b, '--', 'package.json', 'package-lock.json', 'scripts/postinstall.js']).code !== 0;

  // The packages of the version that runs, kept until the new one answers: npm ci
  // first deletes what is there, and the way back must not need the network.
  const modules = path.join(dir, 'node_modules');
  const kept = path.join(gitDir, 'uptelier-modules-before');
  const drop = (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  function rename(a, b) {
    for (let i = 0; ; i++) {
      // Windows can hold on to a file for a moment after its program has ended.
      try { return fs.renameSync(a, b); } catch (e) { if (!win || i >= 10) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); }
    }
  }
  function install() {
    const r = run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { shell: win });
    if (r.code) throw Object.assign(new Stop(`npm ci failed: ${r.out.split('\n').slice(-15).join('\n')}`), { kind: 'install' });
  }

  // The folder's files, its packages and the server become those of a commit.
  function put(commit, packages, name, back = false) {
    git('reset', '--quiet', '--hard', commit);
    if (packages) {
      if (svc.stop) svc.stop(name); // Windows moves no module that is loaded
      if (back) {
        if (fs.existsSync(kept)) { drop(modules); rename(kept, modules); } else install();
      } else {
        // One that is there already is from an update that was cut off.
        if (fs.existsSync(kept)) drop(modules); else if (fs.existsSync(modules)) rename(modules, kept);
        install();
      }
    }
    svc.restart(name);
    if (win) return; // restart-service.ps1 has looked
    const r = node(path.join(dir, 'scripts', 'check-serving.js'), dir);
    if (r.code) stop(`${r.out}\n${svc.log(name)}`.trim());
  }

  function update(opts = {}) {
    const lock = path.join(gitDir, 'uptelier-update.lock');
    takeLock(lock);
    try {
      const p = plan(opts);
      say(p.why);
      if (!p.to) return false;
      const name = findService();
      checkSettings(p.to);
      if (svc.prepare) svc.prepare(name);
      const before = state();
      const packages = !!before.pending || needsPackages(p.from, p.to);
      remember({ ...before, pending: { from: p.from } });
      try {
        put(p.to, packages, name);
      } catch (e) {
        const again = before.failed && before.failed.commit === p.to ? before.failed.tries : 0;
        const failed = { commit: p.to, kind: e.kind || 'start', tries: again + 1 };
        say(`${short(p.to)} did not work: ${e.message}`);
        remember({ failed, pending: { from: p.from } });
        try { put(p.from, packages, name, true); } catch (e2) { stop(`and the old version ${short(p.from)} does not come back either: ${e2.message}`); }
        remember({ failed });
        stop(`back on ${short(p.from)}, which is running`);
      }
      remember({});
      drop(kept);
      say(`updated: ${short(p.to)} is running`);
      return true;
    } finally { fs.rmSync(lock, { force: true }); }
  }

  return { plan, update, findService };
}

// One at a time: the timer's, and one started by hand.
function takeLock(file) {
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const pid = Number(fs.readFileSync(file, 'utf8'));
    let alive = pid > 0;
    try { process.kill(pid, 0); } catch (e) { alive = alive && e.code === 'EPERM'; }
    // After a restart of the computer the number can be another program's.
    if (alive && Date.now() - fs.statSync(file).mtimeMs < 60 * 60000) stop(`another update is running (process ${pid})`);
    fs.rmSync(file, { force: true });
  }
  stop('another update has just started');
}

// --- every few minutes ---------------------------------------------------------

// As found on the PATH: Homebrew's real path has a version in it, and is gone
// after its next update.
function nodePath(env = process.env) {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const real = fs.realpathSync(process.execPath);
  const hit = (env.PATH || env.Path || '').split(path.delimiter).map((d) => path.join(d, exe)).find((f) => { try { return path.isAbsolute(f) && fs.realpathSync(f) === real; } catch (_) { return false; } });
  return hit || process.execPath;
}

const unitName = (service) => (service ? `${service.replace(/^com\.|\.service$/g, '')}-update` : 'uptelier-update');

// -> [{ file, text }] for systemd or launchd.
function scheduleFiles({ platform, home, node, dir, channel, service }) {
  const name = unitName(service);
  const args = [node, path.join(dir, 'scripts', 'update.js'), dir, `--channel=${channel}`, ...(service ? [`--service=${service}`] : [])];
  if (platform === 'linux') {
    const q = (s) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
    const cmd = (s) => q(s).replace(/\$/g, '$$$$'); // a $ is a variable there
    const at = path.join(home, '.config', 'systemd', 'user');
    return [
      { file: path.join(at, `${name}.service`), text: `[Unit]\nDescription=Uptelier — update from ${channel}\n\n[Service]\nType=oneshot\nExecStart=${args.map(cmd).join(' ')}\nTimeoutStartSec=45min\nEnvironment=${q(`PATH=${path.dirname(node)}:/usr/local/bin:/usr/bin:/bin`)}\n` },
      { file: path.join(at, `${name}.timer`), text: `[Unit]\nDescription=Uptelier — look for updates\n\n[Timer]\nOnStartupSec=2min\nOnUnitInactiveSec=${EVERY}min\nRandomizedDelaySec=30\n\n[Install]\nWantedBy=timers.target\n` },
    ];
  }
  const x = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const label = `com.${name}`;
  return [{
    file: path.join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    text: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${x(label)}</string>
    <key>ProgramArguments</key>
    <array>
${args.map((a) => `        <string>${x(a)}</string>`).join('\n')}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>StartInterval</key>
    <integer>${EVERY * 60}</integer>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${x(path.dirname(node))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    </dict>
    <key>StandardOutPath</key>
    <string>/tmp/${x(name)}.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/${x(name)}.log</string>
</dict>
</plist>
`,
  }];
}

// conhost --headless: no window that flashes up every few minutes.
// The user as Windows knows them: over SSH, USERDOMAIN can say WORKGROUP.
const WIN_INSTALL = `$ErrorActionPreference = 'Stop'
$a = New-ScheduledTaskAction -Execute "$env:WINDIR\\System32\\conhost.exe" -Argument $env:UPD_ARGS
$t = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes ${EVERY})
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -MultipleInstances IgnoreNew -Hidden
$p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $env:UPD_NAME -Action $a -Trigger $t -Settings $s -Principal $p -Force | Out-Null`;

function schedule({ dir, channel, service, remove, platform = process.platform, env = process.env, say = console.log }) {
  const name = unitName(service);
  const run = (cmd, args, more = {}) => {
    const r = spawnSync(cmd, args, { env: { ...env, ...more }, encoding: 'utf8', windowsHide: true });
    return { ok: !r.error && r.status === 0, out: `${r.stderr || ''}${r.error ? r.error.message : ''}`.trim() };
  };
  const must = (r) => r.ok || stop(r.out);
  if (platform === 'win32') {
    const ps = (script, more) => run('powershell.exe', ['-NoProfile', '-Command', script], { UPD_NAME: name, ...more });
    if (remove) must(ps("if (Get-ScheduledTask -TaskName $env:UPD_NAME -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $env:UPD_NAME -Confirm:$false }"));
    else {
      const log = path.join(stateHome(), 'logs', `${name}.log`);
      const args = ['--headless', nodePath(env), path.join(dir, 'scripts', 'update.js'), dir, `--channel=${channel}`, ...(service ? [`--service=${service}`] : []), `--log=${log}`];
      must(ps(WIN_INSTALL, { UPD_ARGS: args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ') }));
      say(`It writes to ${log}`);
    }
  } else {
    const home = env.HOME || os.homedir();
    const files = scheduleFiles({ platform, home, node: nodePath(env), dir, channel, service });
    if (platform === 'linux') {
      if (remove) run('systemctl', ['--user', 'disable', '--now', `${name}.timer`]);
    } else if (fs.existsSync(files[0].file)) run('launchctl', ['unload', files[0].file]);
    for (const f of files) {
      if (remove) { fs.rmSync(f.file, { force: true }); continue; }
      fs.mkdirSync(path.dirname(f.file), { recursive: true });
      fs.writeFileSync(f.file, f.text);
    }
    if (platform === 'linux') {
      must(run('systemctl', ['--user', 'daemon-reload']));
      if (!remove) must(run('systemctl', ['--user', 'enable', '--now', `${name}.timer`]));
    } else if (!remove) must(run('launchctl', ['load', files[0].file]));
    if (!remove) say(platform === 'linux' ? `What it did: journalctl --user -u ${name}` : `What it did: /tmp/${name}.log`);
  }
  say(remove ? 'Updates by themselves are off.' : `${dir} follows ${channel} now, and looks every ${EVERY} minutes.`);
}

function main(argv) {
  const known = ['channel', 'service', 'log', 'check', 'retry', 'install', 'uninstall'];
  const o = {};
  let dir = path.join(__dirname, '..');
  for (const a of argv) {
    const m = /^--([a-z]+)(?:=(.*))?$/.exec(a);
    if (!m) dir = a;
    else if (!known.includes(m[1])) stop(`unknown option ${a}`);
    else o[m[1]] = m[2] === undefined ? true : m[2];
  }
  dir = fs.realpathSync(dir);
  const channel = o.channel || 'stable';
  const service = o.service || '';
  if (o.uninstall) return schedule({ dir, channel, service, remove: true });
  const say = (m) => {
    console.log(m);
    if (o.log) { fs.mkdirSync(path.dirname(o.log), { recursive: true }); fs.appendFileSync(o.log, `${new Date().toISOString()} ${m}\n`); }
  };
  try {
    const u = updater({ dir, channel, service, say });
    if (o.check) return say(u.plan({ retry: o.retry }).why);
    if (o.install) { u.findService(); say(u.plan().why); return schedule({ dir, channel, service }); }
    u.update({ retry: o.retry });
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (o.log) say(e.message); else console.error(e.message);
    process.exitCode = 1;
  }
}

module.exports = { updater, scheduleFiles, schedule, nodePath, Stop };
if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { if (!(e instanceof Stop)) throw e; console.error(e.message); process.exitCode = 2; }
}
