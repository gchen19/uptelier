<#
.SYNOPSIS
  Install (or remove) Hearthbay auto-start on a Windows host with the WSL2 backend.

.DESCRIPTION
  Hearthbay's runtime - tmux, node-pty, node - lives inside WSL2, not on Windows.
  This registers a per-user *logon* Scheduled Task that launches `npm start` inside
  your WSL distro and keeps it running, so the dashboard is up whenever you log in.
  It is the Windows sibling of install-systemd.sh (Linux) and install-launchagent.sh
  (macOS).

  To avoid the notorious PowerShell -> wsl.exe -> bash quoting problems, the launch
  command is written once as a real `run.sh` inside the WSL filesystem (via the
  \\wsl.localhost UNC path). The Scheduled Task then just executes that script, so
  the task action carries no nested quotes and run.sh is inspectable/debuggable.

.PARAMETER Distro
  WSL distro name (e.g. Ubuntu). Default: the system default distro (wsl -l -v).

.PARAMETER User
  WSL username the server runs as. Default: the distro's default user (whoami).

.PARAMETER RepoPath
  Path to the hearthbay checkout *inside WSL*. Default: ~/hearthbay. Keep the repo
  in the WSL filesystem (not /mnt/c/...) so node-pty's native addon and file I/O are
  fast. A path with spaces is resolved to an absolute, quoted path automatically.

.PARAMETER Port
  Dashboard port, used only for the printed health hint. Default: 7682.

.PARAMETER NoStart
  Register the task but don't start it now (it will start at next logon).

.PARAMETER Uninstall
  Stop and remove the Scheduled Task, then exit.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Distro Ubuntu -RepoPath ~/hearthbay
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Uninstall
#>

param(
  [string]$Distro,
  [string]$User,
  [string]$RepoPath = '~/hearthbay',
  [int]$Port = 7682,
  [switch]$NoStart,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'   # make `wsl -l -v` emit UTF-8 instead of UTF-16LE

$TaskName = 'Hearthbay'

# --- locate wsl.exe -----------------------------------------------------------
$wsl = Join-Path $env:WINDIR 'System32\wsl.exe'
if (-not (Test-Path $wsl)) {
  throw "wsl.exe not found at $wsl. Install WSL2 first: https://learn.microsoft.com/windows/wsl/install"
}

# --- uninstall short-circuit --------------------------------------------------
if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed Scheduled Task '$TaskName'. (run.sh in WSL was left in place.)"
  } else {
    Write-Host "No Scheduled Task named '$TaskName' found; nothing to remove."
  }
  return
}

# --- resolve the default distro if not given ----------------------------------
if (-not $Distro) {
  foreach ($row in (& $wsl -l -v)) {
    if ($row -match '^\s*\*\s+(\S+)') { $Distro = $Matches[1]; break }
  }
  if (-not $Distro) {
    throw "Could not determine the default WSL distro. Pass -Distro <name> (see: wsl -l -v)."
  }
}
Write-Host "WSL distro:  $Distro"

# --- resolve the user (distro default) if not given ---------------------------
if (-not $User) {
  $User = (& $wsl -d $Distro -- whoami).Trim()
  if (-not $User) { throw "Could not resolve the WSL user. Pass -User <name>." }
}
Write-Host "WSL user:    $User"

# --- validate the repo & get its absolute path (~ expansion happens in bash) --
$repoAbs = (& $wsl -d $Distro -u $User -- bash -lc "cd $RepoPath 2>/dev/null && pwd").Trim()
if (-not $repoAbs) {
  throw "Repo not found at '$RepoPath' inside WSL ($Distro). Clone it there, or pass -RepoPath."
}
$hasServer = (& $wsl -d $Distro -u $User -- bash -lc "test -f '$repoAbs/server.js' && echo ok").Trim()
if ($hasServer -ne 'ok') {
  throw "'$repoAbs' does not look like a hearthbay checkout (no server.js)."
}
Write-Host "Repo (WSL):  $repoAbs"

# --- discover $HOME and reach the WSL filesystem over UNC ----------------------
$wslHome = (& $wsl -d $Distro -u $User -- bash -lc 'printf %s "$HOME"')
if (-not $wslHome) { throw "Could not resolve `$HOME inside WSL." }
$homeWin = $wslHome -replace '/', '\'
$uncHome = "\\wsl.localhost\$Distro$homeWin"
if (-not (Test-Path $uncHome)) { $uncHome = "\\wsl`$\$Distro$homeWin" }  # older \\wsl$ form
if (-not (Test-Path $uncHome)) {
  throw "Could not reach the WSL filesystem at $uncHome. Is the '$Distro' distro running?"
}

# --- write run.sh into WSL (LF endings, no BOM) -------------------------------
# Absolute, double-quoted paths inside so run.sh is space-safe and needs no shell
# expansion of ~. `exec` replaces the shell with node so the task tracks the real
# server process; output is appended to a log under ~/.hearthbay/logs.
$logDir = "$wslHome/.hearthbay/logs"
$runShAbs = "$wslHome/.hearthbay/run.sh"
$runShContent = (@"
#!/bin/bash
# Auto-generated by scripts/install-service.ps1 - do not edit; re-run the installer.
# Launches the Hearthbay server inside WSL and keeps it in the foreground so the
# Windows Scheduled Task treats it as a live service.
set -e
cd "$repoAbs"
mkdir -p "$logDir"
exec npm start >> "$logDir/hearthbay.log" 2>&1
"@) -replace "`r`n", "`n"

$hbDirWin = Join-Path $uncHome '.hearthbay'
New-Item -ItemType Directory -Force -Path $hbDirWin | Out-Null
$runShWin = Join-Path $hbDirWin 'run.sh'
[System.IO.File]::WriteAllText($runShWin, $runShContent, (New-Object System.Text.UTF8Encoding($false)))
& $wsl -d $Distro -u $User -- chmod +x $runShAbs
Write-Host "Wrote launcher: $runShAbs"

# --- register the logon Scheduled Task ----------------------------------------
# Restart-on-failure parity with systemd (Restart=on-failure) and launchd
# (KeepAlive): retry every minute, effectively unbounded, no run-time limit.
$action  = New-ScheduledTaskAction -Execute $wsl -Argument "-d $Distro -u $User -- $runShAbs"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew -Hidden
$principal = New-ScheduledTaskPrincipal `
  -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

try {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal -Force | Out-Null
} catch {
  throw "Failed to register the Scheduled Task ($($_.Exception.Message)). " +
        "If this is a permissions error, re-run from an elevated PowerShell."
}
Write-Host "Registered Scheduled Task: $TaskName (trigger: at logon of $env:USERNAME)"

# --- register the Tier 3 worktree-notify Claude hook (idempotent, non-fatal) --
try {
  & $wsl -d $Distro -u $User -- bash -lc "cd '$repoAbs' && bash scripts/install-claude-hook.sh"
} catch {
  Write-Host "  (claude-hook registration skipped: $($_.Exception.Message))"
}

# --- start now unless told otherwise ------------------------------------------
if (-not $NoStart) {
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Started now."
}

# NOTE: launching wsl.exe from a Scheduled Task can briefly flash a console window
# at logon. To suppress it entirely on Windows 11, change the action's -Execute to
# conhost.exe with args "--headless $wsl -d $Distro -u $User -- $runShAbs", or wrap
# the launch in a hidden shim. Left plain here for transparency/debuggability.

Write-Host ""
Write-Host "Hearthbay will auto-start at logon. Control it with:"
Write-Host "  Start:    Start-ScheduledTask   -TaskName $TaskName"
Write-Host "  Stop:     Stop-ScheduledTask    -TaskName $TaskName"
Write-Host "  Restart:  Stop-ScheduledTask -TaskName $TaskName; Start-ScheduledTask -TaskName $TaskName"
Write-Host "  Logs:     Get-Content '$uncHome\.hearthbay\logs\hearthbay.log' -Wait -Tail 50"
Write-Host "  Remove:   scripts\install-service.ps1 -Uninstall"
Write-Host ""
Write-Host "Then open http://localhost:$Port (WSL2 forwards localhost to the host)."
Write-Host "For phone access, run Tailscale on the *Windows host* and: tailscale serve --bg http://localhost:$Port"
Write-Host ""
Write-Host "Optional - add hearth-* helpers to your PowerShell `$PROFILE:"
Write-Host "  function hearth-start   { Start-ScheduledTask -TaskName $TaskName }"
Write-Host "  function hearth-stop    { Stop-ScheduledTask  -TaskName $TaskName }"
Write-Host "  function hearth-restart { Stop-ScheduledTask -TaskName $TaskName; Start-ScheduledTask -TaskName $TaskName }"
