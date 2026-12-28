# --- Hearthbay agents in the hub (PowerShell) ---
# The Windows-native counterpart of bashrc.example. Wraps `claude` and the other
# CLI agents so each invocation runs inside a shared hub session that the
# Hearthbay dashboard monitors -- so a session you start from this terminal is
# immediately visible and controllable from your phone.
#
# You do NOT need this to use the dashboard: tapping "+" in the web app creates
# and launches agents server-side on its own. This is only for surfacing agents
# you start from your OWN PowerShell prompt.
#
# Install: dot-source it from your $PROFILE (run `notepad $PROFILE` to edit):
#     . "$HOME\hearthbay-live\profile.example.ps1"
#
# On the native engine (the default) they use the `hearth` command of the
# checkout this file is in; Ctrl-B d detaches and the agent keeps running. Set
# HEARTHBAY_TMUX to drive tmux.exe instead (HEARTHBAY_ENGINE=tmux).

$script:HearthbayRoot = $PSScriptRoot
function hearth { & node (Join-Path $script:HearthbayRoot 'bin\hearth') @args }

$script:HearthbayTmux = if ($env:HEARTHBAY_TMUX) { $env:HEARTHBAY_TMUX } else { 'tmux' }

# --- Hearthbay service controls (Windows equivalents of the bashrc helpers) ---
function Start-Hearthbay {
  # Idempotent: only start the logon Scheduled Task if it isn't already running.
  $t = Get-ScheduledTask -TaskName Hearthbay -ErrorAction SilentlyContinue
  if (-not $t) { Write-Warning 'Hearthbay task not found. Install: scripts\install-service.ps1 -Native'; return }
  if ($t.State -ne 'Running') {
    Start-ScheduledTask -TaskName Hearthbay
    Write-Host 'hearthbay started on port 7682'
  }
}
function Stop-Hearthbay    { Stop-ScheduledTask -TaskName Hearthbay; Write-Host 'hearthbay stopped' }
function Restart-Hearthbay { & "$HOME\hearthbay-live\scripts\restart-service.ps1" }
Set-Alias hearth-start   Start-Hearthbay
Set-Alias hearth-stop    Stop-Hearthbay
Set-Alias hearth-restart Restart-Hearthbay

# --- Core: run an agent in a new hub window, then attach --------------------
function Invoke-HearthbayAgent {
  param(
    [Parameter(Mandatory)][string]$Session,   # e.g. 'claude-hub'
    [Parameter(Mandatory)][string]$Exe,        # e.g. 'claude'
    [string[]]$ExeFlags   = @(),               # fixed flags, e.g. '--model','opus'
    [string[]]$AgentArgs  = @(),               # forwarded user args
    [switch]$EnsureUp,                          # start the dashboard first
    [switch]$NoAttach                           # create the window but don't attach
  )
  $tmux = if ($env:HEARTHBAY_TMUX) { $script:HearthbayTmux } else { $null }

  # Resolve the real executable so the in-hub branch doesn't recurse into this
  # wrapper (the PowerShell analogue of bash's `command claude`).
  $real = Get-Command $Exe -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1

  # Already inside a hub pane (hearthd or tmux), or in the VS Code integrated
  # terminal (its own tabs and bell handling) -> run the agent directly.
  if ($env:HEARTH_WINDOW -or $env:TMUX -or $env:TERM_PROGRAM -eq 'vscode') {
    if (-not $real) { Write-Error "$Exe not found on PATH."; return }
    & $real.Source @ExeFlags @AgentArgs
    return
  }

  if ($EnsureUp) { Start-Hearthbay }

  $cwd     = (Get-Location).Path
  $dirName = Split-Path -Leaf $cwd
  if (-not $tmux) {
    # A shell that starts the agent and stays when it exits. Encoded, so no
    # argument can be read as anything else on the way.
    $quoted = foreach ($a in @($Exe) + $ExeFlags + $AgentArgs) { "'" + ($a -replace "'", "''") + "'" }
    $line = '$env:HEARTHBAY_CLAUDE_SETTINGS = Join-Path $HOME ".hearthbay\claude-chat-settings.json"; '
    if ($Exe -eq 'claude') {
      $line += '$s = if (Test-Path $env:HEARTHBAY_CLAUDE_SETTINGS) { @("--settings", $env:HEARTHBAY_CLAUDE_SETTINGS) } else { @() }; '
      $line += "& $($quoted[0]) @s $(@($quoted | Select-Object -Skip 1) -join ' ')"
    } else { $line += "& $($quoted -join ' ')" }
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($line))
    $flags = @('new', '-s', $Session, '-n', $dirName, '-c', $cwd)
    if (-not $NoAttach) { $flags += '-a' }
    hearth @flags '--' 'powershell.exe' '-NoLogo' '-NoExit' '-EncodedCommand' $enc
    return
  }
  # tmux-windows' own `-c <dir>` spawn is broken, so start the window as
  # `cmd /k cd /d "<cwd>"` (the same trick the server uses) to land at the cwd.
  $startShell = "cmd /k cd /d `"$cwd`""

  & $tmux has-session -t $Session 2>$null
  if ($LASTEXITCODE -eq 0) {
    $windex = (& $tmux new-window  -t $Session -n $dirName -P -F '#{window_index}' $startShell).Trim()
  } else {
    $windex = (& $tmux new-session -d -s $Session -n $dirName -P -F '#{window_index}' $startShell).Trim()
  }

  # Let the cmd shell come up, then type the agent command into the window. The
  # window runs cmd.exe, which resolves `claude` etc. from PATH.
  Start-Sleep -Milliseconds 400
  $cmdLine = (@($Exe) + $ExeFlags + $AgentArgs) -join ' '
  & $tmux send-keys -t "${Session}:${windex}" $cmdLine Enter

  if ($NoAttach) { Write-Host "Launched '$cmdLine' in ${Session}:${windex}"; return }

  # Grouped session for independent window sizing (mirrors bashrc.example): a
  # second client here won't force-resize whoever else is viewing the hub.
  $gsess = "$Session-$PID"
  & $tmux new-session -d -t $Session -s $gsess
  & $tmux select-window -t "${gsess}:${windex}"
  & $tmux attach-session -t $gsess ';' set-option destroy-unattached on
}

# --- Per-agent wrappers -------------------------------------------------------
function claude      { Invoke-HearthbayAgent -Session 'claude-hub'      -Exe 'claude'  -AgentArgs $args -EnsureUp }
function agy         { Invoke-HearthbayAgent -Session 'agy-hub'         -Exe 'agy'     -AgentArgs $args -EnsureUp }
function gemini      { Invoke-HearthbayAgent -Session 'gemini-hub'      -Exe 'gemini'  -AgentArgs $args -EnsureUp }
function copilot     { Invoke-HearthbayAgent -Session 'copilot-hub'     -Exe 'copilot' -AgentArgs $args -EnsureUp }
function opencode    { Invoke-HearthbayAgent -Session 'opencode-hub'    -Exe 'opencode' -AgentArgs $args -EnsureUp }

# --- Listing / attaching (mirrors the bashrc *-ls / *-attach helpers) ---------
function ai-code-ls {
  if (-not $env:HEARTHBAY_TMUX) { hearth ls; return }
  $tmux = $script:HearthbayTmux
  foreach ($s in 'claude-hub','agy-hub','gemini-hub','copilot-hub','opencode-hub') {
    Write-Host "[$s]"
    & $tmux list-windows -t $s 2>$null | ForEach-Object { "  $_" }
  }
}

function hearthbay-attach {
  param([Parameter(Mandatory)][string]$Session, [Parameter(Mandatory)][string]$Index)
  if (-not $env:HEARTHBAY_TMUX) { hearth attach "${Session}:${Index}"; return }
  $tmux = $script:HearthbayTmux
  $gsess = "$Session-$PID"
  & $tmux new-session -d -t $Session -s $gsess
  & $tmux select-window -t "${gsess}:${Index}"
  & $tmux attach-session -t $gsess ';' set-option destroy-unattached on
}
