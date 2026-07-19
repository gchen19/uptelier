# win-probe-bell.ps1 -- pinpoint the tmux-windows crash from win-probe.ps1 #3.
#
# The first probe showed the server dying the instant check #3 touched pipe-pane.
# This isolates WHICH operation kills it (checking server liveness after each
# step) and tests whether the pre-#89 window_bell_flag path is a viable Windows
# fallback if pipe-pane is unusable. ASCII-only; PS 5.1 / PS 7.
$ErrorActionPreference = 'Continue'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$tmux = Join-Path $here 'tmux.exe'
if (-not (Test-Path $tmux)) { $tmux = 'tmux' }

function Alive($label) {
  & $tmux has-session -t t 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) { Write-Host "  [alive] $label"; return $true }
  Write-Host "  [DEAD ] $label"; return $false
}
function Restart {
  & $tmux kill-server 2>$null
  & $tmux new-session -d -s t -n w0 2>&1 | Out-Null
  & $tmux set -g monitor-bell on 2>&1 | Out-Null
  & $tmux set -g bell-action any 2>&1 | Out-Null
}
function EmitBel($target) {
  # write a lone BEL (0x07) to the pane's stdout, shell-agnostic
  & $tmux send-keys -t $target 'powershell -NoProfile -Command "[Console]::Out.Write([char]7)"' Enter
}
function CountBel($f) {
  if (-not (Test-Path $f)) { return -1 }
  return ([IO.File]::ReadAllBytes($f) | Where-Object { $_ -eq 7 }).Count
}

Write-Host "tmux: $((& $tmux -V) 2>&1)"

# ---- baseline: server + shell identity (server IS up now) ----
Write-Host "`n==== shell identity ===="
Restart
"default-shell   = " + ((& $tmux show -gv default-shell)   2>&1)
"default-command = " + ((& $tmux show -gv default-command) 2>&1)
Alive "after new-session + option sets" | Out-Null

# ---- TEST 1: pipe-pane on a FOREGROUND pane (does pipe-pane alone crash it?) ----
Write-Host "`n==== TEST 1: pipe-pane on foreground pane ===="
Restart
$o1 = Join-Path $here 't1.pipe'; Remove-Item $o1 -ErrorAction SilentlyContinue
& $tmux pipe-pane -t t:w0 "cat >> `"$o1`""
$a = Alive "after pipe-pane 'cat' (foreground)"
"  pane_pipe=" + (((& $tmux list-panes -t t:w0 -F '#{pane_pipe}') 2>&1) -join '')
if ($a) {
  EmitBel 't:w0'; Start-Sleep -Milliseconds 1800
  & $tmux pipe-pane -t t:w0 2>$null; Start-Sleep -Milliseconds 400
  "  BEL bytes captured (cat sink): $(CountBel $o1)"
}

# ---- TEST 2: does the PowerShell sink (no coreutils) crash it? ----
Write-Host "`n==== TEST 2: pipe-pane with PowerShell sink (foreground) ===="
Restart
$o2 = Join-Path $here 't2.pipe'; Remove-Item $o2 -ErrorAction SilentlyContinue
$sink = Join-Path $here 'sink.ps1'
@"
`$fs=[IO.File]::Open('$o2',[IO.FileMode]::Append,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite)
[Console]::OpenStandardInput().CopyTo(`$fs); `$fs.Close()
"@ | Set-Content -Encoding ASCII $sink
& $tmux pipe-pane -t t:w0 "powershell -NoProfile -ExecutionPolicy Bypass -File $sink"
$a = Alive "after pipe-pane powershell-sink (foreground)"
"  pane_pipe=" + (((& $tmux list-panes -t t:w0 -F '#{pane_pipe}') 2>&1) -join '')
if ($a) {
  EmitBel 't:w0'; Start-Sleep -Milliseconds 1800
  & $tmux pipe-pane -t t:w0 2>$null; Start-Sleep -Milliseconds 400
  "  BEL bytes captured (ps sink): $(CountBel $o2)"
}

# ---- TEST 3: does backgrounding a window (select-window away) crash it? ----
Write-Host "`n==== TEST 3: background a window via select-window ===="
Restart
& $tmux new-window -t t -n park
& $tmux select-window -t t:park
Alive "after new-window park + select-window park (w0 now background)" | Out-Null

# ---- TEST 4: FALLBACK -- window_bell_flag for a BACKGROUND window (no pipe-pane) ----
Write-Host "`n==== TEST 4: window_bell_flag fallback (no pipe-pane) ===="
Restart
& $tmux new-window -t t -n park
& $tmux select-window -t t:park            # w0 is background; its bell should latch
$a = Alive "after backgrounding for bell-flag test"
if ($a) {
  EmitBel 't:w0'; Start-Sleep -Milliseconds 1800
  $flags = (& $tmux list-windows -t t -F '#{window_index}:#{window_name}:bell=#{window_bell_flag}') 2>&1
  "  " + ($flags -join "`n  ")
  '  (want w0 -> bell=1 while park stays current; that means the flag path works on Windows)'
}

& $tmux kill-server 2>$null
Remove-Item $sink -ErrorAction SilentlyContinue
Write-Host "`ndone."
