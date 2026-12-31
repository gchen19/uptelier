<#
.SYNOPSIS
  Install (or remove) Uptelier auto-start on a Windows host - WSL2 or native.

.DESCRIPTION
  Registers a per-user *logon* Scheduled Task that starts Uptelier and keeps it
  running, so the dashboard is up whenever you log in. It is the Windows sibling
  of install-systemd.sh (Linux) and install-launchagent.sh (macOS).

  Two backends, selected by -Native:

  * default (WSL2, #84) - Uptelier's runtime (tmux, node-pty, node) lives inside
    your WSL distro and the task launches `npm start` in there.
  * -Native (#90) - Uptelier runs directly on Windows via the first-party
    terminal backend and its own session daemon (upteld). No WSL, no tmux. This is what the `deploy-win` CI job restarts.

  Either way the launch command is written once as a real script under
  ~/.uptelier (run.sh inside WSL, run.cmd on Windows) and the Scheduled Task just
  executes that file. The task action therefore carries no nested quotes, and the
  launcher stays inspectable and runnable by hand when debugging.

  Both modes register the *same* task name, so a host runs one Uptelier service -
  installing one replaces the other.

.PARAMETER Native
  Run Uptelier natively on Windows instead of inside WSL2. Requires node only:
  the default engine there is Uptelier's own upteld. UPTELIER_ENGINE=tmux
  additionally needs tmux.exe (on PATH, or named by UPTELIER_TMUX).

.PARAMETER Distro
  WSL distro name (e.g. Ubuntu). Default: the system default distro (wsl -l -v).
  Ignored with -Native.

.PARAMETER User
  WSL username the server runs as. Default: the distro's default user (whoami).
  Ignored with -Native.

.PARAMETER RepoPath
  Path to the uptelier checkout. Inside WSL by default (~/uptelier); keep it in
  the WSL filesystem (not /mnt/c/...) so node-pty's native addon and file I/O are
  fast. With -Native this is a Windows path and defaults to the checkout this
  script lives in - so `cd ~\uptelier-live; ...\install-service.ps1 -Native`
  points the service at that checkout, mirroring the macOS LaunchAgent flow.
  A path with spaces is resolved to an absolute, quoted path automatically.

.PARAMETER Port
  Dashboard port, used only for the printed health hint. Default: 7682.

.PARAMETER NoStart
  Register the task but don't start it now (it will start at next logon).

.PARAMETER Uninstall
  Stop and remove the Scheduled Task, then exit.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Distro Ubuntu -RepoPath ~/uptelier
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Native
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Uninstall
#>

param(
  [switch]$Native,
  [string]$Distro,
  [string]$User,
  [string]$RepoPath = '~/uptelier',
  [int]$Port = 7682,
  [switch]$NoStart,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'   # make `wsl -l -v` emit UTF-8 instead of UTF-16LE

$TaskName = 'Uptelier'
$OldTaskName = 'Hearthbay' # its name before Uptelier

# --- uninstall short-circuit --------------------------------------------------
# Backend-agnostic: both modes register the same task name.
if ($Uninstall) {
  if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) -and
      (Get-ScheduledTask -TaskName $OldTaskName -ErrorAction SilentlyContinue)) { $TaskName = $OldTaskName }
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed Scheduled Task '$TaskName'. (The generated launcher under ~/.uptelier was left in place.)"
  } else {
    Write-Host "No Scheduled Task named '$TaskName' found; nothing to remove."
  }
  return
}

# --- shared: Scheduled Task registration --------------------------------------
# Restart-on-failure parity with systemd (Restart=on-failure) and launchd
# (KeepAlive): retry every minute, effectively unbounded, no run-time limit.
function Register-UptelierTask {
  param([string]$Execute, [string]$Argument)

  $action  = New-ScheduledTaskAction -Execute $Execute -Argument $Argument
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

  # The one from before the new name would fight it over the port. The server is
  # a grandchild of its task and outlives it: restart-service.ps1 reaps it.
  if (Get-ScheduledTask -TaskName $OldTaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $OldTaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $OldTaskName -Confirm:$false
    $script:Replaced = $true
    Write-Host "Removed Scheduled Task '$OldTaskName': it is called '$TaskName' now."
  }
}

function Write-UptelierControlHints {
  param([string]$LogPath, [string]$Extra)

  # Restart goes through restart-service.ps1, not a bare stop/start: stopping the
  # task reaps cmd.exe but orphans the node it spawned, which then holds both the
  # port and the log file and silently blocks the relaunch. See that script.
  Write-Host ""
  Write-Host "Uptelier will auto-start at logon. Control it with:"
  Write-Host "  Start:    Start-ScheduledTask   -TaskName $TaskName"
  Write-Host "  Stop:     Stop-ScheduledTask    -TaskName $TaskName"
  Write-Host "  Restart:  scripts\restart-service.ps1"
  Write-Host "  Logs:     Get-Content '$LogPath' -Wait -Tail 50"
  Write-Host "  Remove:   scripts\install-service.ps1 -Uninstall"
  Write-Host ""
  Write-Host "Then open http://localhost:$Port$Extra"
  Write-Host "For phone access, run Tailscale on the *Windows host* and: tailscale serve --bg http://localhost:$Port"
  Write-Host ""
  Write-Host "Optional - add uptel-* helpers to your PowerShell `$PROFILE:"
  Write-Host "  function uptelier-start   { Start-ScheduledTask -TaskName $TaskName }"
  Write-Host "  function uptelier-stop    { Stop-ScheduledTask  -TaskName $TaskName }"
  Write-Host "  function uptelier-restart { & '$PSScriptRoot\restart-service.ps1' }"
}

# --- native (Windows) backend -------------------------------------------------
if ($Native) {
  # Default the repo to the checkout this script lives in, so running it from
  # inside ~\uptelier-live points the service there (macOS LaunchAgent flow).
  if (-not $PSBoundParameters.ContainsKey('RepoPath')) {
    $RepoPath = Split-Path -Parent $PSScriptRoot
  }
  $repoAbs = (Resolve-Path -LiteralPath $RepoPath -ErrorAction SilentlyContinue).Path
  if (-not $repoAbs) { throw "Repo not found at '$RepoPath'. Pass -RepoPath <path>." }
  if (-not (Test-Path -LiteralPath (Join-Path $repoAbs 'server.js'))) {
    throw "'$repoAbs' does not look like an uptelier checkout (no server.js)."
  }
  Write-Host "Repo:        $repoAbs"

  # node must be resolvable to launch the server.
  $nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if (-not $nodeCmd) {
    throw "node not found on PATH. Install Node.js 20+ (e.g. winget install OpenJS.NodeJS.LTS)."
  }
  $nodeExe = $nodeCmd.Source
  Write-Host "node:        $nodeExe"

  # Resolve the multiplexer the server will drive, following the engine the
  # server itself will pick (lib/terminal-backend.js getBackend): explicit
  # env var first, then the checkout's .env, then the engine's binary on PATH.
  #   native (default) -> none (upteld ships in the checkout, runs on node)
  #   tmux             -> UPTELIER_TMUX / .env / `tmux` on PATH
  #   wsl              -> wsl.exe (ships with Windows; tmux lives in the distro)
  # Whichever wins, its directory is pinned onto run.cmd's PATH below, so the
  # task does not depend on the ambient logon environment.
  foreach ($name in 'ENGINE', 'TMUX') {
    $before = [Environment]::GetEnvironmentVariable("HEARTHBAY_$name")
    if ($before -and -not [Environment]::GetEnvironmentVariable("UPTELIER_$name")) { Set-Item "env:UPTELIER_$name" $before }
  }
  $envFile = Join-Path $repoAbs '.env'
  function Read-UptelierDotEnv([string]$key) {
    if (-not (Test-Path -LiteralPath $envFile)) { return $null }
    # Also under its name from before Uptelier (HEARTHBAY_ENGINE).
    foreach ($name in $key, ($key -replace '^UPTELIER_', 'HEARTHBAY_')) {
      $m = Select-String -LiteralPath $envFile -Pattern "^\s*$name\s*=\s*(.+?)\s*$" |
        Select-Object -First 1
      if ($m) { return $m.Matches[0].Groups[1].Value.Trim('"').Trim("'") }
    }
    return $null
  }
  function Resolve-UptelierMux([string]$envKey, [string]$binName, [string]$installHint) {
    $p = [Environment]::GetEnvironmentVariable($envKey)
    if (-not $p) { $p = Read-UptelierDotEnv $envKey }
    if ($p) {
      if (-not (Test-Path -LiteralPath $p)) {
        throw "$envKey points at '$p', which does not exist."
      }
      return (Resolve-Path -LiteralPath $p).Path
    }
    $c = Get-Command $binName -CommandType Application -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if (-not $c) {
      throw "$binName not found. $installHint, or set $envKey=<path\to\$binName.exe> in the checkout's .env."
    }
    return $c.Source
  }

  $engine = $env:UPTELIER_ENGINE
  if (-not $engine) { $engine = Read-UptelierDotEnv 'UPTELIER_ENGINE' }
  if (-not $engine) {
    # The server's own default (lib/terminal-backend.js defaultEngine).
    $engine = if ($env:UPTELIER_TMUX -or (Read-UptelierDotEnv 'UPTELIER_TMUX')) { 'tmux' } else { 'native' }
  }
  $engine = $engine.ToLower()

  switch ($engine) {
    'zellij' {
      # Removed engine: the server refuses to start with it, so do not
      # register a task that would only crash-loop.
      throw 'UPTELIER_ENGINE=zellij: Zellij support was removed; set UPTELIER_ENGINE=native in the checkout''s .env.'
    }
    { $_ -in 'native', 'upteld', 'hearthd' } {
      # upteld (#134) ships in this checkout and runs on node; there is no
      # multiplexer binary to resolve. node's dir stands in for PATH below.
      $muxExe = $nodeExe
    }
    { $_ -in 'wsl', 'wsl-tmux' } {
      $muxExe = Join-Path $env:WINDIR 'System32\wsl.exe'
      if (-not (Test-Path -LiteralPath $muxExe)) {
        throw 'wsl.exe not found; UPTELIER_ENGINE=wsl needs WSL2 installed (wsl --install).'
      }
    }
    default {
      $muxExe = Resolve-UptelierMux 'UPTELIER_TMUX' 'tmux' `
        'The tmux engine drives tmux-windows; install it (winget install arndawg.tmux-windows)'
    }
  }
  $tmuxDir = Split-Path -Parent $muxExe
  Write-Host "engine:      $engine ($muxExe)"

  # --- write run.cmd ----------------------------------------------------------
  # Absolute, quoted paths throughout so it is space-safe, and PATH is pinned so
  # the task does not depend on the ambient logon environment. Logs append to the
  # same ~/.uptelier/logs/uptelier.log the WSL path uses.
  # (~/.hearthbay on a machine from before the new name: lib/old-names.js.)
  $hbDir   = Join-Path $env:USERPROFILE '.uptelier'
  $before  = Join-Path $env:USERPROFILE '.hearthbay'
  if (Test-Path -LiteralPath $before) { $hbDir = $before }
  $logDir  = Join-Path $hbDir 'logs'
  $logPath = Join-Path $logDir 'uptelier.log'
  $runCmdPath = Join-Path $hbDir 'run.cmd'
  $runCmdContent = @"
@echo off
REM Auto-generated by scripts\install-service.ps1 -Native - do not edit; re-run the installer.
REM Launches the Uptelier server natively on Windows and keeps it in the
REM foreground so the Scheduled Task treats it as a live service.
set "PATH=$tmuxDir;$(Split-Path -Parent $nodeExe);%PATH%"
cd /d "$repoAbs" || exit /b 1
if not exist "$logDir" mkdir "$logDir"
"$nodeExe" server.js >> "$logPath" 2>&1
"@

  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  # OEM codepage + CRLF is what cmd.exe expects of a batch file (matters if the
  # profile path carries non-ASCII characters).
  Set-Content -LiteralPath $runCmdPath -Value $runCmdContent -Encoding oem
  Write-Host "Wrote launcher: $runCmdPath"

  # cmd.exe /c keeps the quoting in one place (the launcher). Note node is a
  # *grandchild* of the task (task -> cmd.exe -> node), so Stop-ScheduledTask
  # does NOT take node down with it - restart-service.ps1 reaps the orphan.
  Register-UptelierTask -Execute "$env:WINDIR\System32\cmd.exe" -Argument "/c `"$runCmdPath`""

  if (-not $NoStart) {
    if ($script:Replaced) { & (Join-Path $PSScriptRoot 'restart-service.ps1') -RepoPath $repoAbs -TaskName $TaskName }
    else { Start-ScheduledTask -TaskName $TaskName }
    Write-Host "Started now."
  }

  # NOTE: as with the WSL path, a Scheduled Task action can briefly flash a
  # console window at logon. Swap -Execute for conhost.exe with
  # "--headless cmd.exe /c <run.cmd>" to suppress it entirely on Windows 11.

  Write-UptelierControlHints -LogPath $logPath -Extra '.'
  return
}

# --- WSL2 backend (default) ---------------------------------------------------
# --- locate wsl.exe -----------------------------------------------------------
$wsl = Join-Path $env:WINDIR 'System32\wsl.exe'
if (-not (Test-Path $wsl)) {
  throw "wsl.exe not found at $wsl. Install WSL2 first: https://learn.microsoft.com/windows/wsl/install"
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
$repoAbs = ([string](& $wsl -d $Distro -u $User -- bash -lc "cd $RepoPath 2>/dev/null && pwd")).Trim()
if (-not $repoAbs -and -not $PSBoundParameters.ContainsKey('RepoPath')) {
  # Cloned before the new name.
  $repoAbs = ([string](& $wsl -d $Distro -u $User -- bash -lc 'cd ~/hearthbay 2>/dev/null && pwd')).Trim()
}
if (-not $repoAbs) {
  throw "Repo not found at '$RepoPath' inside WSL ($Distro). Clone it there, or pass -RepoPath."
}
$hasServer = (& $wsl -d $Distro -u $User -- bash -lc "test -f '$repoAbs/server.js' && echo ok").Trim()
if ($hasServer -ne 'ok') {
  throw "'$repoAbs' does not look like an uptelier checkout (no server.js)."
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
# server process; output is appended to a log under ~/.uptelier/logs.
# (~/.hearthbay on a machine from before the new name: lib/old-names.js.)
$stateName = if (Test-Path -LiteralPath (Join-Path $uncHome '.hearthbay')) { '.hearthbay' } else { '.uptelier' }
$logDir = "$wslHome/$stateName/logs"
$runShAbs = "$wslHome/$stateName/run.sh"
$runShContent = (@"
#!/bin/bash
# Auto-generated by scripts/install-service.ps1 - do not edit; re-run the installer.
# Launches the Uptelier server inside WSL and keeps it in the foreground so the
# Windows Scheduled Task treats it as a live service.
set -e
cd "$repoAbs"
mkdir -p "$logDir"
exec npm start >> "$logDir/uptelier.log" 2>&1
"@) -replace "`r`n", "`n"

$hbDirWin = Join-Path $uncHome $stateName
New-Item -ItemType Directory -Force -Path $hbDirWin | Out-Null
$runShWin = Join-Path $hbDirWin 'run.sh'
[System.IO.File]::WriteAllText($runShWin, $runShContent, (New-Object System.Text.UTF8Encoding($false)))
& $wsl -d $Distro -u $User -- chmod +x $runShAbs
Write-Host "Wrote launcher: $runShAbs"

# --- register the logon Scheduled Task ----------------------------------------
Register-UptelierTask -Execute $wsl -Argument "-d $Distro -u $User -- $runShAbs"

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

Write-UptelierControlHints -LogPath "$uncHome\$stateName\logs\uptelier.log" `
  -Extra ' (WSL2 forwards localhost to the host).'
