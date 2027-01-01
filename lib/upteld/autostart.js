// Starting upteld so it outlives whoever started it (#135).
//
// Node's spawn({detached: true}) does NOT break away from a Windows job
// object. OpenSSH puts every session in a KILL_ON_JOB_CLOSE job, so a daemon
// autostarted by `uptel` over SSH that way dies when the SSH session ends
// (measured in the #132 spike). Asking WMI to create the process
// (Win32_Process.Create) makes WmiPrvSE its creator, which puts it outside the
// caller's job. A WMI-created process does not inherit the caller's
// environment, so everything the daemon needs goes on its command line.
//
// The process gets the rights of whoever asks. Started from an elevated prompt
// (or over SSH, which is elevated for an administrator), upteld would be out of
// reach for the server, which runs without: Windows refuses it the pipe. So
// there a one-off Scheduled Task without those rights asks WMI instead. It also
// puts the daemon in the session of the desktop.
//
// UPTELD_SPAWN=detached selects the plain Node spawn (fine where no killing
// job is involved, e.g. under Task Scheduler); WMI failures fall back to it.
// UPTELD_SPAWN=wmi asks WMI whatever the rights.

const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const P = require('./protocol');
const { ensureStaged, REPO } = require('./stage');

// MSVC/CommandLineToArgvW quoting for one argument.
function quoteArg(a) {
  a = String(a);
  if (a && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function powershell(script, env) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// Values travel to PowerShell through the environment, never spliced into the
// script text, so paths with quotes or `$` can't inject anything.
const WMI_CREATE = `
$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $env:UPTELD_WMI_CMDLINE; CurrentDirectory = $env:UPTELD_WMI_CWD; ProcessStartupInformation = $si }
if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine("Win32_Process.Create returned $($r.ReturnValue)"); exit 1 }
[Console]::Out.Write($r.ProcessId)
`;

// Elevated, where the same user's other programs are not: UAC is on, and this is
// neither the built-in Administrator, whose programs all are, nor the system.
const IF_ELEVATED = `
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $id.User.Value
$uac = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' -ErrorAction SilentlyContinue
if ((New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and
    $sid -like 'S-1-5-21-*' -and $uac.EnableLUA -ne 0 -and ($sid -notlike '*-500' -or $uac.FilterAdministratorToken -eq 1)) {
  [Console]::Out.Write('elevated'); exit 0
}
`;

// -> the new process's pid, or 0 if nothing was started: with `unlessElevated`,
// from an elevated program.
function wmiCreate(file, args, cwd, { unlessElevated = false } = {}) {
  const cmdline = [file, ...args].map(quoteArg).join(' ');
  const out = String(powershell((unlessElevated ? IF_ELEVATED : '') + WMI_CREATE, { UPTELD_WMI_CMDLINE: cmdline, UPTELD_WMI_CWD: cwd })).trim();
  if (unlessElevated && out === 'elevated') return 0;
  const pid = Number(out);
  if (!(pid > 0)) throw new Error(`Win32_Process.Create gave no pid: ${out}`);
  return pid;
}

// conhost --headless: no window on the desktop. The task is gone again
// afterwards; what it asked WMI for stays.
const LIMITED_START = `
$ErrorActionPreference = 'Stop'
$name = $env:UPTELD_TASK_NAME
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\conhost.exe" -Argument $env:UPTELD_TASK_ARGS
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Settings $settings -Principal $principal -Force | Out-Null
try {
  Start-ScheduledTask -TaskName $name
  for ($i = 0; $i -lt 100 -and -not (Test-Path -LiteralPath $env:UPTELD_TASK_ANSWER); $i++) { Start-Sleep -Milliseconds 200 }
} finally { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
`;

// wmiCreate() without administrator rights, from a program that has them.
function limitedCreate(file, args, cwd, stateDir) {
  const ask = path.join(path.resolve(stateDir), `upteld-start-${crypto.randomBytes(6).toString('hex')}.json`);
  const answer = `${ask}.answer`;
  let got = null;
  let why = '';
  fs.writeFileSync(ask, JSON.stringify({ file, args, cwd }));
  try {
    powershell(LIMITED_START, {
      UPTELD_TASK_NAME: path.basename(ask, '.json'),
      UPTELD_TASK_ARGS: ['--headless', process.execPath, __filename, ask].map(quoteArg).join(' '),
      UPTELD_TASK_ANSWER: answer,
    });
    got = JSON.parse(fs.readFileSync(answer, 'utf8'));
    why = got.error;
  } catch (e) {
    why = e.code === 'ENOENT' ? 'the task did not run; is this user signed in at the computer?' : String(e.stderr || e.message).trim().split('\n')[0];
  } finally {
    for (const f of [ask, answer]) fs.rmSync(f, { force: true });
  }
  if (got && got.pid > 0) return got.pid;
  const e = new Error(`upteld must not run as administrator, and starting it without those rights failed (${why}). Start it from an ordinary prompt: uptel start`);
  e.code = 'ESTART';
  throw e;
}

// What that task runs.
function answerStart(ask) {
  let out;
  try {
    const { file, args, cwd } = JSON.parse(fs.readFileSync(ask, 'utf8'));
    out = { pid: wmiCreate(file, args, cwd) };
  } catch (e) { out = { error: String(e.message).split('\n')[0] }; }
  // Renamed into place: whoever waits for it never reads half of it.
  fs.writeFileSync(`${ask}.part`, JSON.stringify(out));
  fs.renameSync(`${ask}.part`, `${ask}.answer`);
}

function daemonArgs(script, { ns, stateDir }) {
  const lines = process.env.UPTELIER_UPTELD_SCROLLBACK;
  const dll = process.env.UPTELIER_CONPTY_DLL;
  return [script, `--ns=${ns}`, `--state-dir=${path.resolve(stateDir)}`, ...(/^\d+$/.test(lines || '') ? [`--scrollback=${lines}`] : []),
    ...(dll === '0' || dll === '1' ? [`--conpty-dll=${dll}`] : []),
    ...(process.env.UPTELD_LOG_FOLDERS === '1' ? ['--log-folders=1'] : [])];
}

// Started by a systemd service, the daemon would belong to it: restarting the
// server would end every window. A scope of its own is outside. Where there is
// no user manager to ask, a plain start is all there is (the unit then needs
// KillMode=process). exec keeps the pid.
const SCOPE = 'systemd-run --user --scope --collect --quiet';
function detachedCommand(node, args, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'linux' || !env.INVOCATION_ID) return [node, args];
  return ['/bin/sh', ['-c', `if timeout 5 ${SCOPE} true 2>/dev/null; then exec ${SCOPE} -- "$@"; fi; exec "$@"`, 'sh', node, ...args]];
}

// Stage (if needed) and start upteld for `ns`. Returns { pid, mode, stage }.
// Does not wait for it to listen — connect() polls the pipe.
function startDaemon({ ns = P.DEFAULT_NS, stateDir = P.defaultStateDir(), mode } = {}) {
  P.validNs(ns);
  const asked = mode || process.env.UPTELD_SPAWN;
  mode = asked || (process.platform === 'win32' ? 'wmi' : 'detached');
  fs.mkdirSync(stateDir, { recursive: true });
  const st = ensureStaged({ stateDir });
  const args = daemonArgs(st.script, { ns, stateDir });
  if (mode === 'wmi' && process.platform === 'win32') {
    let pid = null;
    try {
      pid = wmiCreate(process.execPath, args, st.dir, { unlessElevated: !asked });
    } catch (e) {
      // Still better than no daemon; it just won't survive a killing job.
      process.emitWarning(`upteld: WMI spawn failed (${e.message.split('\n')[0]}); falling back to a detached spawn`);
    }
    if (pid) return { pid, mode: 'wmi', stage: st };
    if (pid === 0) return { pid: limitedCreate(process.execPath, args, st.dir, stateDir), mode: 'limited', stage: st };
  }
  const [file, argv] = detachedCommand(process.execPath, args);
  const child = spawn(file, argv, { detached: true, stdio: 'ignore', windowsHide: true, cwd: st.dir });
  child.unref();
  return { pid: child.pid, mode: 'detached', stage: st };
}

// --- optional logon Scheduled Task ---------------------------------------
// Deliberately separate from the server's "Uptelier" task: deploys restart
// that one, and restarting upteld would kill every session. The task runs
// `uptel start` from the checkout; the CLI exits right after it has started
// the staged daemon, so the checkout's files are not held.

function taskName(ns = P.DEFAULT_NS) {
  return ns === P.DEFAULT_NS ? 'Upteld' : `Upteld (${ns})`;
}

const TASK_INSTALL = `
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $env:UPTELD_TASK_EXE -Argument $env:UPTELD_TASK_ARGS -WorkingDirectory $env:UPTELD_TASK_CWD
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $env:UPTELD_TASK_NAME -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Starts upteld (Uptelier session daemon) at logon' -Force | Out-Null
`;

const TASK_UNINSTALL = `
$t = Get-ScheduledTask -TaskName $env:UPTELD_TASK_NAME -ErrorAction SilentlyContinue
if ($t) { Unregister-ScheduledTask -TaskName $env:UPTELD_TASK_NAME -Confirm:$false; 'removed' } else { 'absent' }
`;

function installTask({ ns = P.DEFAULT_NS, stateDir } = {}) {
  if (process.platform !== 'win32') throw new Error('install-task is Windows-only');
  const uptel = path.join(REPO, 'bin', 'uptel');
  const args = [uptel, 'start', `--ns=${ns}`];
  if (stateDir) args.push(`--state-dir=${path.resolve(stateDir)}`);
  const name = taskName(ns);
  powershell(TASK_INSTALL, {
    UPTELD_TASK_NAME: name,
    UPTELD_TASK_EXE: process.execPath,
    UPTELD_TASK_ARGS: args.map(quoteArg).join(' '),
    UPTELD_TASK_CWD: REPO,
  });
  return name;
}

function uninstallTask({ ns = P.DEFAULT_NS } = {}) {
  if (process.platform !== 'win32') throw new Error('uninstall-task is Windows-only');
  return powershell(TASK_UNINSTALL, { UPTELD_TASK_NAME: taskName(ns) }).trim() === 'removed';
}

module.exports = { startDaemon, detachedCommand, wmiCreate, quoteArg, daemonArgs, taskName, installTask, uninstallTask };

if (require.main === module && process.argv[2]) answerStart(process.argv[2]);
