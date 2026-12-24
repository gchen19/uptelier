'use strict';

// Which program runs in a window, on Windows. There is no `ps` to ask there and
// the process list is slow to get (PowerShell and WMI, up to two seconds), so it
// is asked only about the few processes that joined a window's console since its
// last prompt (lib/hearthd/foreground.js), once for each.

const path = require('path');
const { execFile } = require('child_process');

const GATHER_MS = 40;       // windows asked about together share one query
const RETRY_MS = 5000;      // after a failed one
const TIMEOUT_MS = 15000;
const KEEP_MS = 10 * 60000; // not asked about for so long: forgotten

// Only whole numbers get into the filter.
const query = (pids) => `[Console]::OutputEncoding = [Text.Encoding]::UTF8
$l = @(Get-CimInstance Win32_Process -Filter "${pids.map((p) => `ProcessId=${p}`).join(' OR ')}" | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name; args = $_.CommandLine } })
ConvertTo-Json -Compress -InputObject $l`;

function ask(pids) {
  return new Promise((resolve) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFile(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', query(pids)], {
      encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 4 << 20,
    }, (err, out) => { try { resolve(err ? null : [].concat(JSON.parse(out))); } catch (_) { resolve(null); } });
  });
}

// A Windows command line -> its arguments (quotes, and backslashes before them).
function splitCommandLine(line) {
  const out = [];
  let cur = '', open = false, has = false;
  const s = String(line || '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') {
      let n = 1;
      while (s[i + n] === '\\') n++;
      const quote = s[i + n] === '"';
      cur += '\\'.repeat(quote ? n >> 1 : n);
      if (quote && n % 2) { cur += '"'; i++; }
      has = true;
      i += n - 1;
    } else if (s[i] === '"') { open = !open; has = true; } else if (!open && /\s/.test(s[i])) { if (has) out.push(cur); cur = ''; has = false; } else { cur += s[i]; has = true; }
  }
  if (has) out.push(cur);
  return out;
}

// The same line the way `ps` would show it, which is what the agents' patterns
// are written for: "C:\Program Files\nodejs\node.exe" C:\x\cli.js
//   -> C:/Program_Files/nodejs/node C:/x/cli.js
function likePs(line) {
  let argv = splitCommandLine(line);
  if (!argv.length) return '';
  // cmd /d /s /c ""C:\x\claude.cmd" --resume" runs a batch file: that counts.
  // cmd takes the first and the last quote off, whatever is between them.
  if (/(?:^|[\\/])cmd(?:\.exe)?$/i.test(argv[0])) {
    const m = /\s\/[ck]\s*(.*\S)/i.exec(line);
    const rest = m && splitCommandLine(m[1].replace(/^"(.*".*)"$/, '$1'));
    if (rest && rest.length) argv = rest;
  }
  return argv.map((a, i) => { const x = a.replace(/\\/g, '/').replace(/\s+/g, '_'); return i ? x : x.replace(/\.(?:exe|cmd|bat|com)$/i, ''); }).join(' ');
}

class WinProcs {
  constructor({ ask: how = ask, now = Date.now } = {}) {
    this.how = how;
    this.now = now;
    this.known = new Map(); // window|run|pid -> { row, seen }
    this.want = new Map();  // the same key -> pid
    this.timer = null;
    this.busy = null;
    this.failedAt = -Infinity;
  }

  // What is known of the processes `pids` of a window: rows { pid, ppid, name,
  // args }, or null while that is being found out. run: changes with each
  // command, since Windows gives the numbers of ended processes out again.
  rows(window, run, pids) {
    const now = this.now();
    let all = true;
    const out = [];
    for (const pid of (pids || []).filter((p) => Number.isInteger(p) && p > 0).slice(0, 30)) {
      const key = `${window}|${run}|${pid}`;
      const k = this.known.get(key);
      if (k) { k.seen = now; if (k.row) out.push(k.row); } else { all = false; this.want.set(key, pid); }
    }
    if (!all) this._soon();
    return all ? out : null;
  }

  // For tests, and whoever can wait.
  async settled() { while (this.timer || this.busy) await (this.busy || new Promise((r) => setTimeout(r, 5))); }

  _soon() {
    if (this.timer || this.busy || this.now() - this.failedAt < RETRY_MS) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const batch = [...this.want].slice(0, 100);
      this.want.clear();
      this.busy = this.how([...new Set(batch.map(([, pid]) => pid))]).catch(() => null).then((rows) => {
        this.busy = null;
        const now = this.now();
        if (!rows) { this.failedAt = now; return; }
        const by = new Map(rows.filter(Boolean).map((r) => [Number(r.pid), r]));
        for (const [key, pid] of batch) {
          const r = by.get(pid); // none: it has ended by now
          this.known.set(key, { seen: now, row: r ? { pid, ppid: Number(r.ppid) || 0, name: String(r.name || ''), args: likePs(r.args || r.name) } : null });
        }
        for (const [k, v] of this.known) if (now - v.seen > KEEP_MS) this.known.delete(k);
        if (this.want.size) this._soon();
      });
    }, GATHER_MS);
    if (this.timer.unref) this.timer.unref();
  }
}

module.exports = { WinProcs, winProcs: new WinProcs(), splitCommandLine, likePs, query };
