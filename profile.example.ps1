# --- Hearthbay agents in tmux (PowerShell) ---
# The Windows-native counterpart of bashrc.example. Wraps `claude` and the other
# CLI agents so each invocation runs inside a shared tmux hub session that the
# Hearthbay dashboard monitors -- so a session you start from this terminal is
# immediately visible and controllable from your phone.
#
# You do NOT need this to use the dashboard: tapping "+" in the web app creates
# and launches agents server-side on its own. This is only for surfacing agents
# you start from your OWN PowerShell prompt.
#
# Install: dot-source it from your $PROFILE (run `notepad $PROFILE` to edit):
#     . "$HOME\hearthbay\profile.example.ps1"
#
# Requires tmux.exe on PATH (or $env:HEARTHBAY_TMUX set to its full path) and the
# Hearthbay service installed via scripts\install-service.ps1 -Native.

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

# --- Core: run an agent in a new hub window, then attach a grouped view --------
function Invoke-HearthbayAgent {
  param(
    [Parameter(Mandatory)][string]$Session,   # e.g. 'claude-hub'
    [Parameter(Mandatory)][string]$Exe,        # e.g. 'claude'
    [string[]]$ExeFlags   = @(),               # e.g. '--dangerously-skip-permissions'
    [string[]]$AgentArgs  = @(),               # forwarded user args
    [switch]$EnsureUp,                          # start the dashboard first
    [switch]$NoAttach                           # create the window but don't attach
  )
  $tmux = $script:HearthbayTmux

  # Resolve the real executable so the in-tmux branch doesn't recurse into this
  # wrapper (the PowerShell analogue of bash's `command claude`).
  $real = Get-Command $Exe -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1

  # Already inside tmux, or in the VS Code integrated terminal (its own tabs and
  # bell handling) -> just run the agent directly, no hub.
  if ($env:TMUX -or $env:TERM_PROGRAM -eq 'vscode') {
    if (-not $real) { Write-Error "$Exe not found on PATH."; return }
    & $real.Source @ExeFlags @AgentArgs
    return
  }

  if ($EnsureUp) { Start-Hearthbay }

  $cwd     = (Get-Location).Path
  $dirName = Split-Path -Leaf $cwd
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
function claude-yolo { Invoke-HearthbayAgent -Session 'claude-yolo-hub' -Exe 'claude'  -ExeFlags '--dangerously-skip-permissions' -AgentArgs $args -EnsureUp }
function gemini      { Invoke-HearthbayAgent -Session 'gemini-hub'      -Exe 'gemini'  -AgentArgs $args -EnsureUp }
function copilot     { Invoke-HearthbayAgent -Session 'copilot-hub'     -Exe 'copilot' -AgentArgs $args -EnsureUp }

# --- Listing / attaching (mirrors the bashrc *-ls / *-attach helpers) ---------
function ai-code-ls {
  $tmux = $script:HearthbayTmux
  foreach ($s in 'claude-hub','claude-yolo-hub','gemini-hub','copilot-hub') {
    Write-Host "[$s]"
    & $tmux list-windows -t $s 2>$null | ForEach-Object { "  $_" }
  }
}

function hearthbay-attach {
  param([Parameter(Mandatory)][string]$Session, [Parameter(Mandatory)][string]$Index)
  $tmux = $script:HearthbayTmux
  $gsess = "$Session-$PID"
  & $tmux new-session -d -t $Session -s $gsess
  & $tmux select-window -t "${gsess}:${Index}"
  & $tmux attach-session -t $gsess ';' set-option destroy-unattached on
}
