'use strict';

// PowerShell in a window as narrow as a phone. It leaves out the columns of a
// table that don't fit, and in the list of a folder, and of the processes, the
// name comes last: `ls` at 41 columns prints dates and sizes and not one name.
// They are never sent, so nothing on our side could show them.
//
// Therefore, below 80 columns, these two tables get a narrow layout. Only how
// they are printed changes: `$x = ls`, `ls | ...` and `ls | ft Mode, Name`
// give what they always did. It is decided when a line has been entered: a
// window can change its size at an idle prompt, and the same terminal is wide
// again at the desk. Then PowerShell's own layout, or that of the user's
// modules, is back.
//
// As definitions made in memory: a .ps1xml file does not load where scripts
// are not allowed to run, the default on Windows. No double quotes, and no
// comments, for it becomes one argument (see POWERSHELL_HOOK in cwd.js).

const NARROW_COLS = 80;

const T = 'System.Management.Automation';

// PowerShell code that is text inside PowerShell code.
const quoted = (code) => `'${code.replace(/'/g, "''")}'`;

// "12-24 09:30" this last half year, else "2025-02-11", as Unix has it.
const WHEN = "$t = $_.LastWriteTime; if ($t -gt [datetime]::Now.AddDays(-180)) { $t.ToString('MM-dd HH:mm') } else { $t.ToString('yyyy-MM-dd') }";
const SIZE = "if ($_.PSIsContainer) { '<DIR>' } else { $b = [double]$_.Length; $u = 0; while ($b -ge 99999.5) { $b = $b / 1024; $u++ }; if ($u) { $b.ToString('0') + ' KMGTP'[$u] } else { [string]$_.Length } }";
// (PowerShell 7 has the name with its colour and where a link leads.)
const NAME = "if ($_.PSObject.Properties['NameString']) { $_.NameString } else { $_.Name }";
const FOLDER = "([string]$_.PSParentPath) -replace '^.*?::', ''";
const MEMORY = "($_.WorkingSet64 / 1MB).ToString('0.0')";
const CPU = "if ($null -ne $_.CPU) { ([double]$_.CPU).ToString('0.0') }";

const table = (types, view, columns, group = '') => [
  `$c = [${T}.TableControl]::Create()${group};`,
  ...columns.map(([label, width, align]) => `$c = $c.AddHeader([${T}.Alignment]'${align || 'Left'}', ${width}, '${label}');`),
  '$c = $c.StartRowDefinition($true);',
  ...columns.map((c) => `$c = $c.AddScriptBlockColumn(${quoted(c[3])});`),
  `$v = [${T}.FormatViewDefinition[]]@([${T}.FormatViewDefinition]::new('${view}', $c.EndRowDefinition().EndTable()));`,
  `$d = [${T}.ExtendedTypeDefinition]::new('${types[0]}', $v);`,
  ...types.slice(1).map((t) => `$d.TypeNames.Add('${t}');`),
  `$add += [${T}.Runspaces.SessionStateFormatEntry]::new($d);`,
];

const NARROW_HOOK = [
  '$global:__HearthbayNarrow = @();',
  'function global:__HearthbayFit {',
  `$n = $Host.UI.RawUI.BufferSize.Width -lt ${NARROW_COLS};`,
  'if ($n -eq ($global:__HearthbayNarrow.Count -gt 0)) { return }',
  'try {',
  '$f = $Host.Runspace.InitialSessionState.Formats;',
  '$old = @($f); $add = @();',
  'if ($n) {',
  ...table(['System.IO.DirectoryInfo', 'System.IO.FileInfo'], 'children',
    [['Modified', 11, '', WHEN], ['Length', 6, 'Right', SIZE], ['Name', 0, '', NAME]],
    `.GroupByScriptBlock(${quoted(FOLDER)}, $null, 'Directory')`),
  ...table(['System.Diagnostics.Process'], 'process',
    [['Id', 7, 'Right', '$_.Id'], ['CPU(s)', 8, 'Right', CPU], ['WS(M)', 7, 'Right', MEMORY], ['ProcessName', 0, '', '$_.ProcessName']]),
  '}',
  '$keep = @($old | Where-Object { $global:__HearthbayNarrow -notcontains $_ });',
  '$f.Clear(); foreach ($e in $add + $keep) { $f.Add($e) }',
  '$global:__HearthbayNarrow = $add;',
  'Update-FormatData -ErrorAction Stop',
  '} catch {',
  // Not possible here (a restricted language mode, an older version): as it was.
  'function global:__HearthbayFit { };',
  'try { if ($old) { $f.Clear(); foreach ($e in $old) { $f.Add($e) } } } catch { }',
  '} }',
  // PSReadLine's function gets the line. Without it: at the prompt.
  '$global:__HearthbayReadLine = $function:PSConsoleHostReadLine;',
  'if ($global:__HearthbayReadLine) { function global:PSConsoleHostReadLine { $x = & $global:__HearthbayReadLine; __HearthbayFit; $x } }',
].join(' ');

module.exports = { NARROW_HOOK, NARROW_COLS };
