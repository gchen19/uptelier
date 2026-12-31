<#
.SYNOPSIS
  Restart Uptelier's Scheduled Task (Uptelier) and wait for the server to answer.

.DESCRIPTION
  `Stop-ScheduledTask` terminates the task's own process, but the native task runs
  `cmd.exe /c run.cmd`, which spawns node as a *grandchild*. Stopping the task
  therefore reaps cmd.exe and orphans the server, which is worse than it sounds:

    * the orphan keeps holding the listening port, so a health check against that
      port still passes - against the stale process, serving the old code;
    * it also keeps the log file open for append, so the relaunched instance
      cannot open its own redirect and dies immediately (LastTaskResult 1) with
      nothing written anywhere to say why.

  The net effect is a deploy that reports success and changes nothing. So: stop
  the task, reap whatever still holds the port, start it again, then poll until
  the server actually answers. If it doesn't, show what it wrote to its log.

  Before anything is stopped, the settings are checked (check-settings.js): a
  server that runs is not given up for one that would refuse to start.

  Used by the `deploy-win` CI job and by `uptelier-restart`; keeping it in one file
  means the interactive and automated paths cannot drift.

.PARAMETER RepoPath
  The checkout whose .env supplies the port. Default: the checkout this script
  lives in.

.PARAMETER Port
  Override the port instead of reading it from .env.

.PARAMETER TimeoutSec
  How long to wait for the server to answer after starting. Default: 30. A cold
  `node server.js` on Windows is measurably slower to bind than the Linux and
  macOS services.

.PARAMETER StopOnly
  Stop the task and reap the orphan, then exit without restarting. deploy-win
  runs this BEFORE `npm ci`: a running server has node-pty's conpty.node
  loaded once any terminal has attached, and Windows refuses to unlink a
  loaded DLL — so installing over a live server fails with EPERM. Stop first,
  install, then run the full restart.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\restart-service.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\restart-service.ps1 -RepoPath $env:DEPLOY_DIR
#>

param(
  [string]$RepoPath,
  [int]$Port,
  [int]$TimeoutSec = 30,
  [switch]$StopOnly,
  # A second instance (e.g. a staging server) runs under its own Scheduled
  # Task; point this at it. Default is the production task
  # (Hearthbay where it was installed before the new name).
  [string]$TaskName
)

$ErrorActionPreference = 'Stop'

if (-not $TaskName) {
  $TaskName = 'Uptelier'
  if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) -and
      (Get-ScheduledTask -TaskName 'Hearthbay' -ErrorAction SilentlyContinue)) { $TaskName = 'Hearthbay' }
}
if (-not $RepoPath) { $RepoPath = Split-Path -Parent $PSScriptRoot }

# --- resolve the port ---------------------------------------------------------
# Mirrors the server's own .env parser (KEY = value, '#' comments, trimmed).
if (-not $Port) {
  $Port = 7682
  $envFile = Join-Path $RepoPath '.env'
  if (Test-Path -LiteralPath $envFile) {
    $m = Select-String -LiteralPath $envFile -Pattern '^\s*(?:UPTELIER|HEARTHBAY)_PORT\s*=\s*(\d+)' |
      Sort-Object { $_.Line -match 'HEARTHBAY_' } | Select-Object -First 1
    if ($m) { $Port = [int]$m.Matches[0].Groups[1].Value }
  }
}
Write-Host "Restarting '$TaskName' (port $Port, repo $RepoPath)"

if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
  throw "No Scheduled Task named '$TaskName'. Install it first: scripts\install-service.ps1 -Native"
}

# --- would it start again? ----------------------------------------------------
$check = Join-Path $RepoPath 'scripts\check-settings.js'
if (-not $StopOnly -and (Test-Path -LiteralPath $check) -and (Get-Command node -ErrorAction SilentlyContinue)) {
  & node $check $RepoPath
  if ($LASTEXITCODE -ne 0) { throw "Not restarting '$TaskName': see the settings named above." }
}

# --- the log the task writes --------------------------------------------------
# Named in the launcher the task runs (install-service.ps1: cmd /c "run.cmd").
# What is in it already is not about this start.
$log = $null
$logFrom = 0
try {
  $launcher = [regex]::Match([string]@((Get-ScheduledTask -TaskName $TaskName).Actions)[0].Arguments, '"([^"]+\.cmd)"').Groups[1].Value
  if ($launcher) { $log = [regex]::Match([IO.File]::ReadAllText($launcher), '>>\s*"([^"]+)"').Groups[1].Value }
  if ($log -and (Test-Path -LiteralPath $log)) { $logFrom = (Get-Item -LiteralPath $log).Length }
} catch { $log = $null }

function Show-NewLog {
  if (-not $log -or -not (Test-Path -LiteralPath $log)) { return }
  try {
    # The server may have it open for writing.
    $stream = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
    try {
      if ($stream.Length -gt $logFrom) { [void]$stream.Seek($logFrom, 'Begin') } else { return }
      $lines = (New-Object IO.StreamReader($stream)).ReadToEnd().TrimEnd() -split "`r?`n"
    } finally { $stream.Dispose() }
    Write-Host "What the server wrote to $log since:"
    $lines | Select-Object -Last 15 | ForEach-Object { Write-Host "  $_" }
  } catch { Write-Host "(could not read ${log}: $($_.Exception.Message))" }
}

# --- stop ---------------------------------------------------------------------
Stop-ScheduledTask -TaskName $TaskName
foreach ($i in 1..30) {
  if ((Get-ScheduledTask -TaskName $TaskName).State -ne 'Running') { break }
  Start-Sleep -Seconds 1
}
if ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') {
  throw "Task '$TaskName' did not stop within 30s"
}

# --- reap the orphan ----------------------------------------------------------
# Identify the server by what actually matters - who holds the port - rather than
# by process name alone, so a dev instance on a different port is never touched.
# Only node is reaped: if something else has the port, that is a misconfiguration
# to report, not a process to kill.
foreach ($i in 1..10) {
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if (-not $conn) { break }
  $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
  if (-not $proc) { break }
  if ($proc.ProcessName -ne 'node') {
    throw "Port $Port is held by $($proc.ProcessName) (pid $($proc.Id)), not node. Refusing to kill it."
  }
  Write-Host "  reaping orphaned server (pid $($proc.Id)) still holding port $Port"
  Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}

if ($StopOnly) {
  Write-Host "stopped and reaped; not restarting (-StopOnly)"
  exit 0
}

# --- start --------------------------------------------------------------------
Start-ScheduledTask -TaskName $TaskName

# --- wait for it to actually serve --------------------------------------------
# A 403 is the identity gate (UPTELIER_REQUIRE_TS_USER) rejecting an
# unauthenticated loopback probe - which still proves the server is up.
# Accept 200 (gate off) or 403 (gate on). And it has to be this folder's version
# (lib/version.js; a folder of before that, or without git, names none): a process
# that kept the port answers as well.
$want = ''
$versionJs = Join-Path $RepoPath 'lib\version.js'
if ((Test-Path -LiteralPath $versionJs) -and (Get-Command node -ErrorAction SilentlyContinue)) {
  $want = ([string](& node $versionJs)).Trim()
}
foreach ($i in 1..$TimeoutSec) {
  $other = $null
  $code = $null
  $got = ''
  try {
    $r = Invoke-WebRequest "http://localhost:$Port/" -UseBasicParsing -TimeoutSec 5
    $code = $r.StatusCode
    $got = [string]$r.Headers['X-Uptelier-Version']
  } catch {
    $r = $_.Exception.Response
    if ($r) {
      $code = [int]$r.StatusCode
      # (Windows PowerShell and PowerShell 7 have different classes here.)
      try { $got = [string]($r.Headers.GetValues('X-Uptelier-Version')) } catch { $got = '' }
    }
  }
  if ($code -eq 200 -or $code -eq 403) {
    if (-not $want -or $got -eq $want) {
      $v = if ($want) { ", version $($want.Substring(0, 7))" } else { '' }
      Write-Host "service is serving on $Port (HTTP $code)$v after ${i}s"
      exit 0
    }
    $other = if ($got) { "version $($got.Substring(0, 7))" } else { 'something that names no version (an older copy?)' }
  }
  Start-Sleep -Seconds 1
}

Show-NewLog
if ($other) {
  Write-Error "port $Port is answered by $other, not by $($want.Substring(0, 7)) from $RepoPath. Another process holds the port."
  exit 1
}
$result = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
Write-Error "service did not come back up on $Port within ${TimeoutSec}s (task LastTaskResult=$result)"
exit 1
