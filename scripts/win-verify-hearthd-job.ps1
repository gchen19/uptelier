# Verifies that `hearth` autostarts hearthd outside the caller's job object (#135).
#
# OpenSSH puts each session in a job with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
# when the session ends, every process still in the job dies. This script
# reproduces that: it creates such a job, runs `hearth start` inside it (with
# the given spawn mode), then closes the job and checks whether hearthd lived.
#
#   powershell -File scripts/win-verify-hearthd-job.ps1 -Spawn wmi      # expect survived=true
#   powershell -File scripts/win-verify-hearthd-job.ps1 -Spawn detached # expect survived=false
#
# Prints one JSON line: { spawn, pid, inJob, survived }. Shuts the daemon down
# afterwards if it survived. Uses its own namespace and state dir.
param(
  [ValidateSet('wmi', 'detached')][string]$Spawn = 'wmi',
  [string]$Ns = "jobcheck-$PID",
  [string]$StateDir = (Join-Path $env:TEMP "hearthd-jobcheck-$PID")
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$hearth = Join-Path $repo 'bin\hearth'
$node = (Get-Command node).Source

Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class HearthdJob {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, uint l);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a, bool i, int pid);
  public static IntPtr KillOnClose() {
    IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (144 bytes on x64); LimitFlags at offset 16.
    IntPtr buf = Marshal.AllocHGlobal(144);
    for (int i = 0; i < 144; i++) Marshal.WriteByte(buf, i, 0);
    Marshal.WriteInt32(buf, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(j, 9, buf, 144)) throw new Exception("SetInformationJobObject " + Marshal.GetLastWin32Error());
    Marshal.FreeHGlobal(buf);
    return j;
  }
}
"@

$job = [HearthdJob]::KillOnClose()
$env:HEARTHD_SPAWN = $Spawn
$env:HEARTHD_NO_AUTOSTART = $null
# The inner shell waits so it is in the job before it starts anything; every
# process it creates then inherits the job (unless it escapes it).
$inner = Start-Process powershell.exe -PassThru -WindowStyle Hidden -ArgumentList @(
  '-NoProfile', '-Command',
  "Start-Sleep -Milliseconds 1500; & '$node' '$hearth' start --ns=$Ns `"--state-dir=$StateDir`"")
if (-not [HearthdJob]::AssignProcessToJobObject($job, $inner.Handle)) { throw 'AssignProcessToJobObject failed' }
$inner.WaitForExit()

$env:HEARTHD_NO_AUTOSTART = '1'
$stats = & $node $hearth --ns=$Ns "--state-dir=$StateDir" stats | ConvertFrom-Json
$daemonPid = [int]$stats.pid
$h = [HearthdJob]::OpenProcess(0x1000, $false, $daemonPid)
$inJob = $false
[HearthdJob]::IsProcessInJob($h, $job, [ref]$inJob) | Out-Null
[HearthdJob]::CloseHandle($h) | Out-Null

[HearthdJob]::CloseHandle($job) | Out-Null   # what ending the SSH session does
Start-Sleep -Seconds 2
$survived = [bool](Get-Process -Id $daemonPid -ErrorAction SilentlyContinue)
if ($survived) {
  & $node $hearth --ns=$Ns "--state-dir=$StateDir" shutdown | Out-Null
  for ($i = 0; $i -lt 50 -and (Get-Process -Id $daemonPid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 100 }
}
Remove-Item -Recurse -Force $StateDir -ErrorAction SilentlyContinue
[pscustomobject]@{ spawn = $Spawn; pid = $daemonPid; inJob = $inJob; survived = $survived } | ConvertTo-Json -Compress
