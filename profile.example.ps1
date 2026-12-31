# --- Uptelier agents in the hub (PowerShell) ---
# The Windows-native counterpart of bashrc.example. Wraps `claude` and the other
# CLI agents so each invocation runs inside a shared hub session that the
# Uptelier dashboard monitors -- so a session you start from this terminal is
# immediately visible and controllable from your phone.
#
# You do NOT need this to use the dashboard: tapping "+" in the web app creates
# and launches agents server-side on its own. This is only for surfacing agents
# you start from your OWN PowerShell prompt.
#
# Install: dot-source it from your $PROFILE (run `notepad $PROFILE` to edit):
#     . "$HOME\uptelier-live\profile.example.ps1"
#
# On the native engine (the default) they use `uptel run` of the checkout this
# file is in, which starts upteld if it isn't running; Ctrl-B d detaches and the
# agent keeps running. What prints and ends (`claude -p "..."`, `claude mcp list`),
# a pipe, VS Code's terminal and a terminal that is Uptelier's own run the agent
# as if this file weren't there. So does everything while $env:UPTELIER_RUN is 0.
# Set UPTELIER_TMUX to drive tmux.exe instead (UPTELIER_ENGINE=tmux).
#
# For Command Prompt: profile.example.cmd.

$script:UptelierRoot = $PSScriptRoot

# Settings under their names from before Uptelier (HEARTHBAY_RUN) still count.
foreach ($v in @(Get-ChildItem Env:)) {
  $n = $v.Name -creplace '^HEARTHBAY_HEARTHD_', 'UPTELIER_UPTELD_' -creplace '^HEARTHBAY_', 'UPTELIER_' -creplace '^HEARTHD_', 'UPTELD_' -creplace '^HEARTH_', 'UPTEL_'
  if ($n -cne $v.Name -and -not (Test-Path "Env:$n")) { Set-Item "Env:$n" $v.Value }
}

function uptel { & node (Join-Path $script:UptelierRoot 'bin\uptel') @args }

$script:UptelierTmux = if ($env:UPTELIER_TMUX) { $env:UPTELIER_TMUX } else { 'tmux' }

# --- Uptelier service controls (Windows equivalents of the bashrc helpers) ---
function Get-UptelierTask {
  foreach ($n in 'Uptelier', 'Hearthbay') { # the second where it was installed before the new name
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if ($t) { return $t }
  }
}
function Start-Uptelier {
  # Idempotent: only start the logon Scheduled Task if it isn't already running.
  $t = Get-UptelierTask
  if (-not $t) { Write-Warning 'Uptelier task not found. Install: scripts\install-service.ps1 -Native'; return }
  if ($t.State -ne 'Running') {
    Start-ScheduledTask -TaskName $t.TaskName
    Write-Host 'uptelier started on port 7682'
  }
}
function Stop-Uptelier    { $t = Get-UptelierTask; if ($t) { Stop-ScheduledTask -TaskName $t.TaskName; Write-Host 'uptelier stopped' } }
function Restart-Uptelier { & (Join-Path $script:UptelierRoot 'scripts\restart-service.ps1') }
Set-Alias uptelier-start   Start-Uptelier
Set-Alias uptelier-stop    Stop-Uptelier
Set-Alias uptelier-restart Restart-Uptelier
# The names from before Uptelier.
Set-Alias hearth          uptel
Set-Alias hearth-start    Start-Uptelier
Set-Alias hearth-stop     Stop-Uptelier
Set-Alias hearth-restart  Restart-Uptelier
Set-Alias hearthbay-attach uptelier-attach

# The program itself, not the wrapper of the same name (as bash's `command claude`).
function Invoke-RealAgent([string]$Exe, [object[]]$AgentArgs = @()) {
  $real = Get-Command $Exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $real) { Write-Error "$Exe not found on PATH."; return }
  # Started by hand in an Uptelier terminal: with the chat view's hooks the phone
  # shows the conversation as messages.
  if ($Exe -eq 'claude' -and $env:UPTEL_WINDOW -and $env:UPTELIER_CLAUDE_SETTINGS -and $AgentArgs -notcontains '--settings') {
    $AgentArgs = @('--settings', $env:UPTELIER_CLAUDE_SETTINGS) + $AgentArgs
  }
  & $real.Source @AgentArgs
}

# --- Core: run an agent in a new hub window, then attach --------------------
function Invoke-UptelierAgent {
  param(
    [Parameter(Mandatory)][string]$Session,   # e.g. 'claude-hub'
    [Parameter(Mandatory)][string]$Exe,        # e.g. 'claude'
    [string[]]$ExeFlags   = @(),               # fixed flags, e.g. '--model','opus'
    [string[]]$AgentArgs  = @(),               # forwarded user args
    [switch]$EnsureUp,                          # start the dashboard first
    [switch]$NoAttach                           # create the window but don't attach
  )
  $tmux = if ($env:UPTELIER_TMUX) { $script:UptelierTmux } else { $null }

  # Already inside a hub pane (upteld or tmux), or in the VS Code integrated
  # terminal (its own tabs and bell handling) -> run the agent directly.
  if ($env:UPTEL_WINDOW -or $env:TMUX -or $env:TERM_PROGRAM -eq 'vscode' -or $env:UPTELIER_RUN -eq '0') {
    Invoke-RealAgent $Exe ($ExeFlags + $AgentArgs)
    return
  }

  if (-not $tmux) {
    # Exit code 97: this one belongs right here. (So does one that can't start.)
    if ($EnsureUp -and -not $script:UptelierUp) { $script:UptelierUp = $true; Start-Uptelier }
    $run = @('run', '--shell', (Get-Process -Id $PID).Path)
    if ($NoAttach) { $run += '-d' }
    $global:LASTEXITCODE = 97
    try { uptel @run $Exe @ExeFlags @AgentArgs } catch { Write-Warning "uptel: $_" }
    if ($LASTEXITCODE -eq 97) { Invoke-RealAgent $Exe ($ExeFlags + $AgentArgs) }
    return
  }

  if ($EnsureUp) { Start-Uptelier }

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
# Add your own to the list. (With something piped into it, an agent answers and
# ends: that goes to the program directly.)
foreach ($name in 'claude', 'agy', 'codex', 'copilot', 'opencode', 'gemini', 'qwen', 'crush') {
  Set-Item "function:global:$name" ([scriptblock]::Create(@"
if (`$MyInvocation.ExpectingInput) { `$real = Get-Command '$name' -CommandType Application | Select-Object -First 1; `$input | & `$real.Source @args }
else { Invoke-UptelierAgent -Session '$name-hub' -Exe '$name' -AgentArgs `$args -EnsureUp }
"@))
}

# --- Listing / attaching (mirrors the bashrc *-ls / *-attach helpers) ---------
function ai-code-ls {
  if (-not $env:UPTELIER_TMUX) { uptel ls; return }
  $tmux = $script:UptelierTmux
  foreach ($s in 'claude-hub','agy-hub','gemini-hub','copilot-hub','opencode-hub') {
    Write-Host "[$s]"
    & $tmux list-windows -t $s 2>$null | ForEach-Object { "  $_" }
  }
}

function uptelier-attach {
  param([Parameter(Mandatory)][string]$Session, [Parameter(Mandatory)][string]$Index)
  if (-not $env:UPTELIER_TMUX) { uptel attach "${Session}:${Index}"; return }
  $tmux = $script:UptelierTmux
  $gsess = "$Session-$PID"
  & $tmux new-session -d -t $Session -s $gsess
  & $tmux select-window -t "${gsess}:${Index}"
  & $tmux attach-session -t $gsess ';' set-option destroy-unattached on
}
