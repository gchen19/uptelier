# win-probe.ps1 -- validate tmux-windows for Hearthbay Phase 2 (issue #88 gate).
#
# Run in Windows Sandbox (or any throwaway Windows box). Put tmux.exe either on
# PATH or right next to this script (the script auto-locates a sibling tmux.exe).
# Determines whether the command layer, scrollback, AND the #89 bell mechanism
# actually work on ConPTY -- the runtime unknowns the #86 spike could not verify
# from source alone. ASCII-only (parses under Windows PowerShell 5.1 and PS 7).
#
# Usage:  powershell -ExecutionPolicy Bypass -File win-probe.ps1
$ErrorActionPreference = 'Continue'

# Locate tmux.exe: prefer a sibling next to this script, else fall back to PATH.
$here = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$tmux = Join-Path $here 'tmux.exe'
if (-not (Test-Path $tmux)) { $tmux = 'tmux' }

$OK = '[ OK ]'; $NO = '[FAIL]'; $QQ = '[ ?? ]'
function Sec($t) { Write-Host "`n==== $t ====" }

& $tmux kill-server 2>$null
Sec 'version'; & $tmux -V

# 0) environment -- what shell backs a pane, and what shell runs pipe-pane's
#    sink command. On native Windows this is the single most decisive fact: it
#    dictates BOTH how we emit output and what sink string is even valid.
Sec '0. shell environment (decides everything on Windows)'
"default-shell   = " + ((& $tmux show -gv default-shell)   2>&1)
"default-command = " + ((& $tmux show -gv default-command) 2>&1)

# 1) command layer: sessions/windows + custom -F format fields
Sec '1. list-windows -F (custom fields)'
& $tmux new-session -d -s t -n w0
& $tmux new-window  -t t -n w1
$wl = & $tmux list-windows -t t -F '#{window_index}|#{window_name}|#{window_active}|#{pane_pipe}'
$wl
if (($wl -match 'w0') -and ($wl -match 'w1')) { "$OK -F fields render" } else { "$NO -F broken" }

# 2) scrollback: capture-pane -p -J (join wrapped lines)
Sec '2. capture-pane -p -J'
& $tmux send-keys -t t:w0 'echo HELLO_PROBE' Enter
Start-Sleep -Milliseconds 800
$cap = (& $tmux capture-pane -p -J -t t:w0) -join "`n"
if ($cap -match 'HELLO_PROBE') { "$OK capture works" } else { "$NO capture failed" }
'(note: tmux-windows emits CRLF; the server strips CR on Windows)'

# 3) THE #89 bell mechanism: does pipe-pane forward a BACKGROUND window BEL?
#    Highest-value check -- the whole bell layer depends on it, verified only on
#    Linux so far. On Windows two things differ from Linux and both are tested:
#      - the pane's shell is not sh, so we emit the BEL via powershell (works
#        whether the pane runs cmd.exe or pwsh);
#      - the production sink `cat >> file` has no `cat` on native Windows, so we
#        also test a self-contained PowerShell sink that ships on every box.
Sec '3. pipe-pane BEL capture (background window)'
& $tmux new-window -t t -n park
& $tmux select-window -t t:park          # w0 is now a background window

# Self-contained Windows sink: copy raw stdin bytes -> outfile (no coreutils).
# Outfile is hard-coded so pipe-pane's command is a single unquoted token path
# (both sandbox and host paths are space-free), sidestepping shell-quoting guesswork.
$outPs  = Join-Path $here 'bel-ps.pipe'
$sinkPs = Join-Path $here 'sink.ps1'
@"
`$fs = [IO.File]::Open('$outPs', [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
[Console]::OpenStandardInput().CopyTo(`$fs)
`$fs.Close()
"@ | Set-Content -Encoding ASCII $sinkPs

$outCat = Join-Path $here 'bel-cat.pipe'
$sinks = [ordered]@{
  'cat (Linux/production sink)' = "cat >> `"$outCat`""
  'powershell sink.ps1 (native Windows)' = "powershell -NoProfile -ExecutionPolicy Bypass -File $sinkPs"
}
$outFor = @{ 'cat (Linux/production sink)' = $outCat; 'powershell sink.ps1 (native Windows)' = $outPs }

foreach ($k in $sinks.Keys) {
  $f = $outFor[$k]
  Remove-Item $f -ErrorAction SilentlyContinue
  & $tmux pipe-pane -t t:w0 $sinks[$k]    # plain pipe-pane, NOT -o (which toggles)
  Start-Sleep -Milliseconds 300
  $piped = ((& $tmux list-panes -t t:w0 -F '#{pane_pipe}') 2>&1) -join ''
  # Emit RS<BEL>RE to w0's output via powershell -- shell-agnostic, unambiguous.
  & $tmux send-keys -t t:w0 'powershell -NoProfile -Command "[Console]::Out.Write(''RS''+[char]7+''RE'')"' Enter
  Start-Sleep -Milliseconds 1800                       # let powershell spin up + emit
  & $tmux pipe-pane -t t:w0                              # toggle the pipe off -> sink EOF -> flush
  Start-Sleep -Milliseconds 400
  $bel = 0; $dump = ''
  if (Test-Path $f) {
    $bytes = [IO.File]::ReadAllBytes($f)
    $bel = ($bytes | Where-Object { $_ -eq 7 }).Count
    $dump = -join ($bytes | ForEach-Object {
      if ($_ -eq 7) { '<BEL>' } elseif ($_ -ge 32 -and $_ -lt 127) { [char]$_ } elseif ($_ -eq 13 -or $_ -eq 10) { '' } else { '.' } })
    if ($dump.Length -gt 120) { $dump = $dump.Substring($dump.Length - 120) }
  }
  $verdict = if ($bel -ge 1) { "$OK forwards background BEL" }
             elseif ($piped -ne '1') { "$QQ pipe-pane inactive (sink shell rejected the command)" }
             else { "$NO piped but no BEL reached the file" }
  "sink=[$k]"
  "  pane_pipe=$piped  BEL(0x07)=$bel  $verdict"
  if ($dump) { "  tail: $dump" }
}
'=> #89 needs at least one sink with BEL>=1. If only the PowerShell sink works,'
'   #88 must swap the Linux `cat >> file` sink for it on Windows.'

# 4) grouped sessions -- INFORMATIONAL only (#89 retired the sentinel)
Sec '4. grouped session (informational)'
& $tmux new-session -d -t t -s grp 2>&1 | Out-String | Write-Host
$grp = (& $tmux list-windows -t grp -F '#{window_name}' 2>&1) -join ' '
"grouped windows: $grp  (shares w0/w1 => real; only 'grp' => faked)"

& $tmux kill-server 2>$null
Remove-Item (Join-Path $here 'sink.ps1') -ErrorAction SilentlyContinue
Write-Host "`ndone."
