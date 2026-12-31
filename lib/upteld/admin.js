// Administrator terminals on Windows: a second upteld that runs elevated.
//
// A normal process cannot start an elevated one without the UAC prompt, and
// that prompt only appears on the machine's own screen, so it can't be
// answered from a phone. Task Scheduler can: a task registered once, from an
// elevated prompt, with RunLevel Highest starts elevated at every logon with
// no prompt. That task runs an upteld in its own namespace (`<ns>-admin`),
// locked with a passphrase (guard.js).
//
//   uptel admin install      (from an elevated PowerShell) ask for a
//                             passphrase, install, start
//   uptel admin passphrase   change it
//   uptel admin status | uninstall
//
// Nothing the elevated task runs may be writable without elevation, or any
// program of the same user could replace it and be run as administrator. So
// node.exe and the daemon are copied under %ProgramFiles%\Uptelier\Admin,
// and the token and the passphrase hash live there too, with their own ACLs:
//
//   upteld\<stage id>\...   the daemon and its node.exe  (users: read)
//   state\upteld-<ns>.token  proves "this user"           (the user: read)
//   state\passphrase.json     scrypt hash                  (administrators only)
//
// What it does not protect against: a program already running as you can watch
// you type the passphrase, or wait until you unlock. Windows itself does not
// treat elevation within one account as a security boundary. Don't install it
// on a machine where that matters.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('./protocol');
const { hashPassphrase } = require('./guard');

const adminNs = (ns = P.DEFAULT_NS) => `${ns}-admin`;

function adminRoot(env = process.env) {
  // Tests (and only they) point this elsewhere.
  if (env.UPTELIER_ADMIN_DIR) return env.UPTELIER_ADMIN_DIR;
  return path.win32.join(env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files', 'Uptelier', 'Admin', P.userTag());
}
function adminPaths({ ns = P.DEFAULT_NS, env = process.env } = {}) {
  const root = adminRoot(env);
  const stateDir = path.join(root, 'state');
  const n = adminNs(ns);
  return { root, stateDir, ns: n, token: P.paths({ ns: n, stateDir }).token, passphrase: path.join(stateDir, 'passphrase.json') };
}

// Set up on this machine? The token is the one file the user can read.
function adminInstalled(opts = {}) {
  const env = opts.env || process.env;
  if (process.platform !== 'win32' && !env.UPTELIER_ADMIN_DIR) return false;
  try { return fs.statSync(adminPaths(opts).token).isFile(); } catch (_) { return false; }
}

const taskName = (ns = P.DEFAULT_NS) => `Uptelier administrator terminals${ns === P.DEFAULT_NS ? '' : ` (${ns})`} - ${P.userTag()}`;

function powershell(script, env) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const IS_ADMIN = `
$p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'yes' } else { 'no' }
`;

function requireElevated() {
  if (process.platform !== 'win32') throw new Error('administrator terminals are for Windows; use sudo in any terminal here');
  if (powershell(IS_ADMIN).trim() !== 'yes') {
    throw new Error('this needs an elevated prompt: right-click PowerShell, "Run as administrator", and run it again there');
  }
}

// Values go through the environment, never into the script text.
// The directory's ACL is replaced, not extended: SYSTEM and Administrators
// (by SID, the names are localized) full control, the user may list it, and
// read only the token.
const DIR_ACL = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $env:HB_STATE /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' ('*' + $user + ':(RX)') | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'icacls failed on the state folder' }
`;
const TOKEN_ACL = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $env:HB_TOKEN /grant ('*' + $user + ':(R)') | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'icacls failed on the token' }
`;

// cmd /d ignores per-user AutoRun commands, and NODE_OPTIONS is cleared: both
// are settings an unelevated program could plant to run its own code in here.
const TASK_INSTALL = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $env:HB_EXE -Argument $env:HB_ARGS -WorkingDirectory $env:HB_CWD
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -Hidden
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName $env:HB_TASK -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Uptelier administrator terminals (elevated upteld, locked with a passphrase)' -Force | Out-Null
Start-ScheduledTask -TaskName $env:HB_TASK
`;
// Stopping the task ends the cmd.exe it started, and not everywhere the daemon
// in that. Left alone, the old one would go on answering, with its terminals. It
// is told by its own node.exe and its namespace.
const TASK_REMOVE = `
$t = Get-ScheduledTask -TaskName $env:HB_TASK -ErrorAction SilentlyContinue
if ($t) { Stop-ScheduledTask -TaskName $env:HB_TASK -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $env:HB_TASK -Confirm:$false; 'removed' } else { 'absent' }
$dir = $env:HB_ROOT.TrimEnd('\\') + '\\upteld\\'
$ns = '--ns=' + [regex]::Escape($env:HB_NS) + '(?=[\\s"]|$)'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) -and $_.CommandLine -match $ns } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Wait-Process -Id $_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
  }
`;
const removeTask = (ns, p) => powershell(TASK_REMOVE, { HB_TASK: taskName(ns), HB_ROOT: p.root, HB_NS: p.ns }).trim() === 'removed';

// The task's command line. -> { exe, args }
function taskCommand({ dir, stateDir, ns, passphrase }, env = process.env) {
  const cmd = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const q = (s) => {
    if (/["%\r\n]/.test(s)) throw new Error(`cannot use this path in a scheduled task: ${s}`);
    return `"${s}"`;
  };
  const W = path.win32;
  const node = [q(W.join(dir, 'node.exe')), q(W.join(dir, 'lib', 'upteld', 'upteld.js')), `--ns=${P.validNs(ns)}`,
    q(`--state-dir=${stateDir}`), q(`--guard=${passphrase}`), '--open-pipe=1'].join(' ');
  return { exe: cmd, args: `/d /s /c "set "NODE_OPTIONS=" & set "NODE_PATH=" & ${node}"` };
}

async function writePassphrase(file, pass) {
  const body = await hashPassphrase(pass);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function install({ ns = P.DEFAULT_NS, passphrase }) {
  requireElevated();
  const { ensureStaged } = require('./stage');
  const p = adminPaths({ ns });
  await hashPassphrase(passphrase); // refuse a weak one before touching anything
  fs.mkdirSync(p.stateDir, { recursive: true });
  // The folder's ACL first: what is written into it inherits that.
  powershell(DIR_ACL, { HB_STATE: p.stateDir });
  P.ensureToken(p.token);
  powershell(TOKEN_ACL, { HB_TOKEN: p.token });
  await writePassphrase(p.passphrase, passphrase);
  removeTask(ns, p); // an old one holds its files
  const st = ensureStaged({ stateDir: p.root });
  const node = path.join(st.dir, 'node.exe');
  if (!fs.existsSync(node)) fs.copyFileSync(process.execPath, node);
  const { exe, args } = taskCommand({ dir: st.dir, stateDir: p.stateDir, ns: p.ns, passphrase: p.passphrase });
  powershell(TASK_INSTALL, { HB_TASK: taskName(ns), HB_EXE: exe, HB_ARGS: args, HB_CWD: st.dir });
  return { ...p, task: taskName(ns), stage: st.id };
}

async function uninstall({ ns = P.DEFAULT_NS } = {}) {
  requireElevated();
  const p = adminPaths({ ns });
  const removed = removeTask(ns, p);
  await removeFiles(p);
  return removed;
}

// The program copy and the passphrase go with the last namespace of this user:
// the others run from the one and are unlocked with the other.
async function removeFiles(p) {
  try { fs.unlinkSync(p.token); } catch (_) { /* absent */ }
  let others = [];
  try { others = fs.readdirSync(p.stateDir).filter((f) => f.endsWith('.token')); } catch (_) { /* never installed */ }
  if (others.length) return;
  try { fs.unlinkSync(p.passphrase); } catch (_) { /* absent */ }
  try { await fs.promises.rm(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (_) { /* a file is still in use; harmless */ }
}

async function setPassphrase({ ns = P.DEFAULT_NS, passphrase }) {
  requireElevated();
  await writePassphrase(adminPaths({ ns }).passphrase, passphrase);
}

module.exports = { adminNs, adminPaths, adminInstalled, taskName, taskCommand, install, uninstall, removeFiles, setPassphrase, writePassphrase };
