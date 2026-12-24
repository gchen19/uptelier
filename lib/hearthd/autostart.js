// Starting hearthd so it outlives whoever started it (#135).
//
// Node's spawn({detached: true}) does NOT break away from a Windows job
// object. OpenSSH puts every session in a KILL_ON_JOB_CLOSE job, so a daemon
// autostarted by `hearth` over SSH that way dies when the SSH session ends
// (measured in the #132 spike). Asking WMI to create the process
// (Win32_Process.Create) makes WmiPrvSE its creator, which puts it outside the
// caller's job. A WMI-created process does not inherit the caller's
// environment, so everything the daemon needs goes on its command line.
//
// HEARTHD_SPAWN=detached selects the plain Node spawn (fine where no killing
// job is involved, e.g. under Task Scheduler); WMI failures fall back to it.

const { spawn, execFileSync } = require('child_process');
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
  CommandLine = $env:HEARTHD_WMI_CMDLINE; CurrentDirectory = $env:HEARTHD_WMI_CWD; ProcessStartupInformation = $si }
if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine("Win32_Process.Create returned $($r.ReturnValue)"); exit 1 }
[Console]::Out.Write($r.ProcessId)
`;

function wmiCreate(file, args, cwd) {
  const cmdline = [file, ...args].map(quoteArg).join(' ');
  const out = powershell(WMI_CREATE, { HEARTHD_WMI_CMDLINE: cmdline, HEARTHD_WMI_CWD: cwd });
  const pid = Number(String(out).trim());
  if (!(pid > 0)) throw new Error(`Win32_Process.Create gave no pid: ${out}`);
  return pid;
}

function daemonArgs(script, { ns, stateDir }) {
  const lines = process.env.HEARTHBAY_HEARTHD_SCROLLBACK;
  const dll = process.env.HEARTHBAY_CONPTY_DLL;
  return [script, `--ns=${ns}`, `--state-dir=${path.resolve(stateDir)}`, ...(/^\d+$/.test(lines || '') ? [`--scrollback=${lines}`] : []),
    ...(dll === '0' || dll === '1' ? [`--conpty-dll=${dll}`] : []),
    ...(process.env.HEARTHD_LOG_FOLDERS === '1' ? ['--log-folders=1'] : [])];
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

// Stage (if needed) and start hearthd for `ns`. Returns { pid, mode, stage }.
// Does not wait for it to listen — connect() polls the pipe.
function startDaemon({ ns = P.DEFAULT_NS, stateDir = P.defaultStateDir(), mode } = {}) {
  P.validNs(ns);
  mode = mode || process.env.HEARTHD_SPAWN || (process.platform === 'win32' ? 'wmi' : 'detached');
  fs.mkdirSync(stateDir, { recursive: true });
  const st = ensureStaged({ stateDir });
  const args = daemonArgs(st.script, { ns, stateDir });
  if (mode === 'wmi' && process.platform === 'win32') {
    try {
      return { pid: wmiCreate(process.execPath, args, st.dir), mode: 'wmi', stage: st };
    } catch (e) {
      // Still better than no daemon; it just won't survive a killing job.
      process.emitWarning(`hearthd: WMI spawn failed (${e.message.split('\n')[0]}); falling back to a detached spawn`);
    }
  }
  const [file, argv] = detachedCommand(process.execPath, args);
  const child = spawn(file, argv, { detached: true, stdio: 'ignore', windowsHide: true, cwd: st.dir });
  child.unref();
  return { pid: child.pid, mode: 'detached', stage: st };
}

// --- optional logon Scheduled Task ---------------------------------------
// Deliberately separate from the server's "Hearthbay" task: deploys restart
// that one, and restarting hearthd would kill every session. The task runs
// `hearth start` from the checkout; the CLI exits right after it has started
// the staged daemon, so the checkout's files are not held.

function taskName(ns = P.DEFAULT_NS) {
  return ns === P.DEFAULT_NS ? 'Hearthd' : `Hearthd (${ns})`;
}

const TASK_INSTALL = `
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $env:HEARTHD_TASK_EXE -Argument $env:HEARTHD_TASK_ARGS -WorkingDirectory $env:HEARTHD_TASK_CWD
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $env:HEARTHD_TASK_NAME -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Starts hearthd (Hearthbay session daemon) at logon' -Force | Out-Null
`;

const TASK_UNINSTALL = `
$t = Get-ScheduledTask -TaskName $env:HEARTHD_TASK_NAME -ErrorAction SilentlyContinue
if ($t) { Unregister-ScheduledTask -TaskName $env:HEARTHD_TASK_NAME -Confirm:$false; 'removed' } else { 'absent' }
`;

function installTask({ ns = P.DEFAULT_NS, stateDir } = {}) {
  if (process.platform !== 'win32') throw new Error('install-task is Windows-only');
  const hearth = path.join(REPO, 'bin', 'hearth');
  const args = [hearth, 'start', `--ns=${ns}`];
  if (stateDir) args.push(`--state-dir=${path.resolve(stateDir)}`);
  const name = taskName(ns);
  powershell(TASK_INSTALL, {
    HEARTHD_TASK_NAME: name,
    HEARTHD_TASK_EXE: process.execPath,
    HEARTHD_TASK_ARGS: args.map(quoteArg).join(' '),
    HEARTHD_TASK_CWD: REPO,
  });
  return name;
}

function uninstallTask({ ns = P.DEFAULT_NS } = {}) {
  if (process.platform !== 'win32') throw new Error('uninstall-task is Windows-only');
  return powershell(TASK_UNINSTALL, { HEARTHD_TASK_NAME: taskName(ns) }).trim() === 'removed';
}

module.exports = { startDaemon, detachedCommand, wmiCreate, quoteArg, daemonArgs, taskName, installTask, uninstallTask };
