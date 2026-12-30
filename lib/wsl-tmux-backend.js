const { execFile, execFileSync } = require('child_process');
const path = require('path');
const { TmuxBackend } = require('./terminal-backend');

// WslTmuxBackend — UPTELIER_ENGINE=wsl. Runs the terminal layer on a real
// Linux tmux inside WSL2 while the Uptelier server itself stays native on
// Windows. This is the #102 interim path: tmux-windows crashes on the Claude
// TUI and the Zellij backend is a prototype, whereas WSL tmux is the exact
// engine the Linux deployment has soaked for months. Everything TmuxBackend
// does is reused verbatim — the entire difference is (a) every tmux argv is
// prefixed with `wsl.exe [-d distro] -e tmux`, and (b) paths are translated
// at the boundary: Windows-side cwds become /mnt/... on the way in, and
// pane_current_path becomes C:\... (or \\wsl.localhost\...) on the way out so
// the file browser and worktree attribution keep working against the host
// filesystem view.
//
// Requirements inside the distro: tmux, plus whatever agents you launch
// (claude, etc.) on the Linux side. UPTELIER_WSL_DISTRO picks a distro
// (defaults to WSL's own default). The bell source runs in 'flag' mode (the
// win32 default): real tmux latches window_bell_flag via monitor-bell, and
// none of the pipe-file plumbing has to cross the VM boundary.

// C:\Users\x\repo  ->  /mnt/c/Users/x/repo ; \\wsl.localhost\<d>\home\x -> /home/x ;
// already-POSIX paths pass through (an operator may set UPTELIER_SESSION_CWD
// to a Linux path directly).
function toWslPath(p) {
  if (!p) return p;
  const s = String(p);
  if (s.startsWith('/')) return s;
  const unc = s.match(/^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)?$/i);
  if (unc) return (unc[1] || '\\').replace(/\\/g, '/') || '/';
  const drive = s.match(/^([A-Za-z]):([\\/].*)?$/);
  if (drive) {
    const rest = (drive[2] || '/').replace(/\\/g, '/');
    return `/mnt/${drive[1].toLowerCase()}${rest === '/' ? '' : rest}`.replace(/\/+$/, '') || `/mnt/${drive[1].toLowerCase()}`;
  }
  return s;
}

// /mnt/c/Users/x -> C:\Users\x ; anything else -> \\wsl.localhost\<distro>\...
// (node fs handles UNC paths, so the file browser can jail into the distro's
// filesystem too). Non-POSIX input passes through.
function toWindowsPath(p, distro) {
  if (!p) return p;
  const s = String(p);
  if (!s.startsWith('/')) return s;
  const mnt = s.match(/^\/mnt\/([A-Za-z])(\/.*)?$/);
  if (mnt) {
    const rest = (mnt[2] || '').replace(/\//g, '\\');
    return `${mnt[1].toUpperCase()}:${rest || '\\'}`;
  }
  return `\\\\wsl.localhost\\${distro}${s.replace(/\//g, '\\')}`;
}

function detectDefaultDistro() {
  try {
    // `wsl.exe -l -q` prints UTF-16LE; decode and take the first (default) row.
    const raw = execFileSync('wsl.exe', ['-l', '-q'], { encoding: 'buffer', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    const names = distroNames(raw);
    return names[0] || '';
  } catch (_) {
    return '';
  }
}

// Distro names as wsl.exe prints them: UTF-16, or UTF-8 with WSL_UTF8=1.
function distroNames(raw) {
  return raw.toString(raw.includes(0) ? 'utf16le' : 'utf8').split(/\r?\n/).map((l) => l.replace(/^\ufeff/, '').trim()).filter(Boolean);
}

const RUNNING_FOR_MS = 1500;  // how long "the distro is running" is believed
const EMPTY_FOR_MS = 30000;   // how long "it has no terminals" is

class WslTmuxBackend extends TmuxBackend {
  constructor() {
    super();
    this.distro = (process.env.UPTELIER_WSL_DISTRO || '').trim() || detectDefaultDistro();
    // Full path: node-pty's WindowsPtyAgent (spawnAttach) can't do PATH lookups.
    this.bin = process.env.UPTELIER_WSL
      || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
    const tmux = process.env.UPTELIER_WSL_TMUX || 'tmux';
    this.up = null;        // { at, running }: the last look at the distro
    this.emptyAt = 0;      // when tmux last had nothing in it
    this.argPrefix = this.distro ? ['-d', this.distro, '-e', tmux] : ['-e', tmux];
  }

  // Any command in a stopped distro starts it, so polling would undo
  // `wsl --shutdown` within seconds. This question does not.
  _running() {
    if (this.up && Date.now() - this.up.at < RUNNING_FOR_MS) return Promise.resolve(this.up.running);
    return this._shared('running', () => new Promise((resolve) => {
      execFile(this.bin, ['-l', '--running', '-q'], { encoding: 'buffer', timeout: 5000 }, (err, out) => {
        const names = distroNames(out || Buffer.alloc(0));
        // Killed: WSL hangs. No name: any distro may be the default one.
        // `-d ubuntu` finds "Ubuntu".
        const mine = this.distro.toLowerCase();
        const running = !(err && err.killed) && (mine ? names.some((n) => n.toLowerCase() === mine) : !err && names.length > 0);
        this.up = { at: Date.now(), running };
        resolve(running);
      });
    }));
  }

  // May the app look into the distro on its own account? Not while it is
  // stopped, and seldom while there is nothing: each look keeps it from
  // shutting down when idle.
  async _worthAsking() {
    return Date.now() - this.emptyAt > EMPTY_FOR_MS && this._running();
  }

  async _listAll() {
    if (!await this._worthAsking()) return '';
    try {
      const raw = await super._listAll();
      this.emptyAt = raw.trim() ? 0 : Date.now();
      return raw;
    } catch (e) {
      if (!e.killed) this.emptyAt = Date.now();
      throw e;
    }
  }

  async listPanes() { return await this._worthAsking() ? super.listPanes() : []; }

  async hasSession(session) { return await this._running() ? super.hasSession(session) : false; }

  // The user's doing: this one may start the distro.
  async _create(...args) {
    const r = await super._create(...args);
    this.up = null;
    this.emptyAt = 0;
    return r;
  }

  _snifferOpts() { return { tickMs: 3000, ready: () => this._worthAsking() }; }

  spawnAttach(session, index, opts) {
    const term = super.spawnAttach(session, index, opts);
    // Each look is a wsl.exe.
    term.paneGapMs = 1000;
    term.paneIdleMs = 5000;
    return term;
  }

  // Start directory: real tmux's `-c <dir>` works, but the dir must be the
  // distro-side path. (Overrides the win32 branch of TmuxBackend, which
  // exists only because tmux-windows' `-c` is broken.)
  _startDirArgs(cwd) {
    if (!cwd) return [];
    return ['-c', toWslPath(cwd)];
  }

  // Panes live in the distro. Windows' own shells still open there through
  // WSL interop, by their /mnt/c path; other distros and Git Bash do not.
  adaptShell(shell) {
    if (shell.wsl) return shell.wsl === this.distro ? { ...shell, cmd: '', args: [], note: '' } : null;
    if (shell.syntax === 'posix') return null;
    return { ...shell, cmd: toWslPath(shell.cmd) };
  }

  // Outbound paths: pane_current_path is a Linux path; hand the rest of the
  // server (file browser, worktrees) the host-side view of it.
  async listWindows(sessions) {
    const windows = await super.listWindows(sessions);
    return windows.map((w) => ({ ...w, path: toWindowsPath(w.path, this.distro) }));
  }

  async paneCwd(session, index) {
    return toWindowsPath(await super.paneCwd(session, index), this.distro);
  }

  windowStartDir(session, index) {
    return toWindowsPath(super.windowStartDir(session, index), this.distro);
  }
}

module.exports = { WslTmuxBackend, distroNames, toWslPath, toWindowsPath, detectDefaultDistro };
