const { execFile, execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const { BellSniffer, PARK_WINDOW, SENTINEL_WINDOW } = require('./bell-sniffer');

// TerminalBackend — the seam between Hearthbay's session/terminal model and the
// underlying multiplexer engine (#87). Hearthbay's whole abstraction is "tmux
// sessions/windows"; every list/create/kill, keystroke, scroll, capture, paste
// and bell bottoms out in a `tmux` invocation. This interface funnels all of
// them through one object so a second engine (a Windows tmux fork, a native
// SessionManager, Zellij) can be dropped in without touching route handlers.
//
// The contract is deliberately shaped around what the call sites actually need,
// not around tmux's CLI surface — so `bellSource()` is an abstract source of
// bell events, not "the sentinel", and `capturePane()` returns text, not tmux's
// `-J` flag. TmuxBackend below is the first (and, until Phase 2 ships, only)
// implementation, and it reproduces the pre-refactor behavior exactly.
class TerminalBackend {
  // -> Promise<Window[]> where Window is
  //    { session, index, name, hasBell, isRunning, path, lastActivity }
  listWindows(_sessions) { throw new Error('not implemented'); }

  // -> Promise<boolean>
  hasSession(_session) { throw new Error('not implemented'); }

  // Create a detached session with its first window. -> Promise<void>
  newSession(_session, _opts) { throw new Error('not implemented'); }

  // Add a window to an existing session. -> Promise<void>
  newWindow(_session, _opts) { throw new Error('not implemented'); }

  // -> Promise<void>
  killWindow(_session, _index) { throw new Error('not implemented'); }

  // Live working directory of a window's pane. -> Promise<string>
  paneCwd(_session, _index) { throw new Error('not implemented'); }

  // Send named keys ("Enter", "C-c", "PageUp", …) to a target. Fire-and-forget.
  sendKeys(_target, ..._keys) { throw new Error('not implemented'); }

  // Send text literally, without interpreting tokens as named keys. An optional
  // node-style callback (err) => {} is invoked when the injection completes;
  // omit it for fire-and-forget.
  sendLiteral(_target, _text, _cb) { throw new Error('not implemented'); }

  // Send a validated multi-key chord/sequence (tokens like "C-r", "S-Tab").
  sendChord(_target, _tokens) { throw new Error('not implemented'); }

  // Enter scrollback/copy mode.
  enterCopyMode(_target) { throw new Error('not implemented'); }

  // Issue a copy-mode command (e.g. "cancel", "scroll-up") to a target.
  sendCopyCommand(_target, ..._args) { throw new Error('not implemented'); }

  // Capture a pane's text. opts.scrollback is 'all', a positive line count, or
  // 0/undefined for the visible viewport only. -> Promise<string>
  capturePane(_session, _index, _opts) { throw new Error('not implemented'); }

  // Paste arbitrary-length text into a target (bracketed paste), optionally
  // submitting with Enter afterwards. -> Promise<void>
  paste(_target, _text, _opts) { throw new Error('not implemented'); }

  // Spawn a PTY attached to session:index and return the node-pty term. Throws
  // on spawn failure so the caller can tear down its transport.
  spawnAttach(_session, _index, _opts) { throw new Error('not implemented'); }

  // Snapshot of every pane the engine owns, for worktree attribution.
  // -> [{ paneId, session, index, name, pid, cwd? }] ([] on any failure).
  // Engines expose pid (tmux — /proc subtree walk) or a live cwd directly
  // (Zellij); worktrees.js accepts either signal.
  listPanes() { throw new Error('not implemented'); }

  // The bell source for these sessions. Returns an object with start()/stop()
  // and hasBell(session, index) — a BEL sniffer (#89) for the tmux backend.
  bellSource(_sessions) { throw new Error('not implemented'); }

  // Best-effort start directory of a window, or null when the backend can't
  // supply one. Used for worktree attribution where a live pane cwd is
  // unavailable (native Windows — no /proc, no pane_current_path). Optional:
  // the default degrades attribution to the hook signal + cache.
  windowStartDir(_session, _index) { return null; }
}

// Format string for listWindows. Kept identical to the pre-seam value so the
// parsing below and the client contract are unchanged.
const WINDOW_FORMAT =
  '#{window_index}|#{window_name}|#{window_bell_flag}|#{pane_current_path}|#{window_activity}';

// A window counts as "running" when it produced output within this many ms.
// An active agent (Claude's working spinner re-renders its elapsed-time line
// roughly once a second) keeps window_activity fresh on every tick; an idle
// prompt emits nothing, so its activity freezes. The client polls every 3s, so
// 6s spans two polls — enough that a working agent never flickers to idle
// between frames, while a stopped one clears within ~2 polls. window_activity
// is server-clock based, so this must be computed server-side (a client clock
// skew would otherwise misjudge it).
const RUNNING_THRESHOLD_MS = 6000;

// Pane snapshot format for listPanes (worktree attribution).
const PANE_FORMAT = '#{pane_id}|#{session_name}|#{window_index}|#{window_name}|#{pane_pid}';

// Resolve a bare binary name to a full path on Windows. execFile tolerates a
// bare name (CreateProcess searches PATH), but node-pty's WindowsPtyAgent does
// NOT — pty.spawn('tmux') throws "File not found: " and every terminal attach
// dies with a blank screen while all the exec-based routes keep working. Any
// bin an engine hands to pty.spawn must go through this.
function resolveBin(name) {
  if (process.platform !== 'win32' || /[\\/]/.test(name)) return name;
  try {
    const out = execFileSync('where.exe', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/).filter(Boolean)[0] || name;
  } catch (_) {
    return name;
  }
}

// Windows-only spawn options every pty.spawn() in the codebase must carry (#106).
//
// node-pty's default ConPTY path implements kill() by forking a helper process
// (lib/conpty_console_list_agent.js) that calls AttachConsole(innerPid) to
// enumerate the console's process list before tearing it down. That
// AttachConsole fails on the deployment host (Windows 11 26200, node-pty 1.1.0):
// the helper throws, dumps a stack to the inherited stderr, and never answers —
// so node-pty waits out an internal 5s fallback timer and then kills innerPid
// alone. Measured with scripts/win-probe-conpty-agent.js: it fires on EVERY
// kill(), for live and already-exited PTYs alike, and equally when the server
// owns a console (interactive) and when it owns none (the Scheduled Task, #90)
// — so it is production noise, not a harness artifact. It never reaches the
// owning process (no uncaughtException; the helper is a separate process), and
// the pty's children still die with the pseudoconsole, so nothing leaks.
//
// No upstream fix to wait for: node-pty 1.1.0 is still `latest`, and the newest
// published build (1.2.0-beta.14) forks the same helper. But the
// bundled-conpty.dll path takes a kill() branch that never forks it — same
// probe, zero throws, children still reaped, verified against both the zellij
// and WSL engines. node-pty ships conpty.dll + OpenConsole.exe in its win32
// prebuilds, so this needs no extra install. HEARTHBAY_CONPTY_DLL=0 reverts to
// the system ConPTY (noise returns) if the bundled one ever misbehaves on a
// host. Non-Windows ignores the flag entirely.
function ptyPlatformOpts() {
  if (process.platform !== 'win32') return {};
  if (process.env.HEARTHBAY_CONPTY_DLL === '0') return {};
  return { useConptyDll: true };
}

// Merge caller options with the platform ones. Platform opts win: they are
// correctness flags, not preferences.
function ptySpawnOpts(opts = {}) {
  return { ...opts, ...ptyPlatformOpts() };
}

class TmuxBackend extends TerminalBackend {
  constructor() {
    super();
    // The tmux binary. HEARTHBAY_TMUX lets an operator point at a specific
    // executable (e.g. a native tmux.exe not on PATH) without PATH surgery.
    // Resolved to a full path on Windows for node-pty (see resolveBin).
    this.bin = resolveBin(process.env.HEARTHBAY_TMUX || 'tmux');
    // Arguments injected before every tmux argv. Empty here; the WSL engine
    // (lib/wsl-tmux-backend.js) sets bin to wsl.exe and prefixes
    // ['-e', 'tmux'] so the same command surface runs inside the distro.
    this.argPrefix = [];
    // The bell source, created lazily by bellSource(). listWindows reads its
    // per-window state so /api/windows and push detection see the same bells.
    this.bellSniffer = null;
    // session:index -> start directory. tmux-windows never populates
    // pane_current_path (#88), so on Windows we remember where each window was
    // launched and use it as the path fallback for listWindows/paneCwd. Empty
    // on Linux, where pane_current_path is authoritative. Best-effort: reflects
    // the launch dir, not later `cd`s (tmux-windows can't report those either).
    this.cwds = new Map();
  }

  _argv(args) {
    return this.argPrefix.length ? this.argPrefix.concat(args) : args;
  }

  _trackCwd(session, indexStdout, cwd) {
    if (!cwd) return;
    const index = parseInt(String(indexStdout).trim(), 10);
    if (Number.isInteger(index)) this.cwds.set(`${session}:${index}`, cwd);
  }

  _listWindowsForSession(session) {
    return new Promise((resolve) => {
      execFile(this.bin, this._argv(['list-windows', '-t', session, '-F', WINDOW_FORMAT]), (err, stdout) => {
        if (err) {
          resolve([]); // Session doesn't exist or tmux not running
          return;
        }
        const now = Date.now();
        // Split on \r?\n — tmux-windows emits CRLF, which would otherwise leave a
        // trailing \r on the last field (#88).
        const windows = stdout.split(/\r?\n/).filter(Boolean).map((line) => {
          const [index, name, bellFlag, path, activity] = line.split('|');
          const lastActivity = parseInt(activity, 10) || 0;
          const idx = parseInt(index, 10);
          return {
            session,
            index: idx,
            name,
            // Bell state comes from our own BEL detection (#89) when the sniffer
            // is active; window_bell_flag is only a fallback before it starts.
            hasBell: this.bellSniffer ? this.bellSniffer.hasBell(session, idx) : bellFlag === '1',
            // Recent output → an agent (or shell) is actively working. See
            // RUNNING_THRESHOLD_MS above for why this is computed server-side.
            isRunning: lastActivity > 0 && (now - lastActivity * 1000) < RUNNING_THRESHOLD_MS,
            // pane_current_path, or the tracked launch dir when tmux can't
            // report one (native Windows). See this.cwds.
            path: path || this.cwds.get(`${session}:${idx}`) || '',
            lastActivity,
          };
        });
        resolve(windows);
      });
    });
  }

  async listWindows(sessions) {
    const results = await Promise.all(sessions.map((s) => this._listWindowsForSession(s)));
    return results.flat();
  }

  hasSession(session) {
    return new Promise((resolve) => {
      execFile(this.bin, this._argv(['has-session', '-t', session]), (err) => resolve(!err));
    });
  }

  // How to open a pane in a given start directory. On Linux/macOS that's `-c
  // <dir>`. tmux-windows 3.6a's `-c` spawn path is broken (every path yields
  // "create window failed: spawn failed") and it doesn't populate
  // pane_current_path at all (#88), so on Windows we instead launch the pane's
  // cmd shell with an initial `cd`, which lands the shell in the right place.
  _startDirArgs(cwd) {
    if (!cwd) return [];
    if (process.platform === 'win32') return [`cmd /k cd /d "${cwd}"`];
    return ['-c', cwd];
  }

  newSession(session, { name, cwd } = {}) {
    return new Promise((resolve, reject) => {
      const win = process.platform === 'win32';
      const args = ['new-session', '-d', '-s', session, '-n', name];
      // On Windows, -P -F prints the new window's index so we can track its cwd
      // (pane_current_path is unavailable). Kept off other platforms so the
      // command is byte-identical to before there.
      if (win) args.push('-P', '-F', '#{window_index}');
      args.push(...this._startDirArgs(cwd));
      execFile(this.bin, this._argv(args), (err, stdout) => {
        if (err) return reject(err);
        if (win) this._trackCwd(session, stdout, cwd);
        resolve();
      });
    });
  }

  newWindow(session, { name, cwd } = {}) {
    return new Promise((resolve, reject) => {
      const win = process.platform === 'win32';
      const args = ['new-window', '-t', session, '-n', name];
      if (win) args.push('-P', '-F', '#{window_index}');
      args.push(...this._startDirArgs(cwd));
      execFile(this.bin, this._argv(args), (err, stdout) => {
        if (err) return reject(err);
        if (win) this._trackCwd(session, stdout, cwd);
        resolve();
      });
    });
  }

  killWindow(session, index) {
    return new Promise((resolve, reject) => {
      execFile(this.bin, this._argv(['kill-window', '-t', `${session}:${index}`]), (err) => {
        if (err) return reject(err);
        this.cwds.delete(`${session}:${parseInt(index, 10)}`);
        resolve();
      });
    });
  }

  paneCwd(session, index) {
    return new Promise((resolve, reject) => {
      execFile(this.bin, this._argv(['display-message', '-p', '-t', `${session}:${index}`, '#{pane_current_path}']), (err, stdout) => {
        if (err) return reject(err);
        const dir = (stdout || '').trim();
        if (dir) return resolve(dir);
        // tmux-windows reports no cwd — fall back to the tracked launch dir (#88).
        const tracked = this.cwds.get(`${session}:${parseInt(index, 10)}`);
        if (tracked) return resolve(tracked);
        return reject(new Error('No working directory'));
      });
    });
  }

  sendKeys(target, ...keys) {
    execFile(this.bin, this._argv(['send-keys', '-t', target, ...keys]));
  }

  sendLiteral(target, text, cb) {
    if (cb) execFile(this.bin, this._argv(['send-keys', '-t', target, '-l', text]), cb);
    else execFile(this.bin, this._argv(['send-keys', '-t', target, '-l', text]));
  }

  sendChord(target, tokens) {
    execFile(this.bin, this._argv(['send-keys', '-t', target, ...tokens]));
  }

  enterCopyMode(target) {
    execFile(this.bin, this._argv(['copy-mode', '-t', target]));
  }

  sendCopyCommand(target, ...args) {
    execFile(this.bin, this._argv(['send-keys', '-t', target, '-X', ...args]));
  }

  capturePane(session, index, { scrollback } = {}) {
    const args = ['capture-pane', '-p', '-J', '-t', `${session}:${index}`];
    if (scrollback === 'all') {
      // Entire pane history (bounded by tmux's history-limit and our maxBuffer).
      args.push('-S', '-');
    } else if (typeof scrollback === 'number' && scrollback > 0) {
      args.push('-S', `-${scrollback}`);
    }
    return new Promise((resolve, reject) => {
      execFile(this.bin, this._argv(args), { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout);
      });
    });
  }

  paste(target, text, { submit } = {}) {
    // Feed the bytes via `load-buffer -b <buf> -` reading from stdin — set-buffer
    // takes the text as a command argument and rejects anything large with
    // "command too long", whereas load-buffer has no such limit and the text
    // never touches argv at all. Then paste-buffer -p uses bracketed paste so the
    // target app treats it as pasted content (not per-newline submits); -d
    // deletes the temp buffer afterwards. With { submit: true } we follow up
    // with Enter.
    return new Promise((resolve, reject) => {
      const buf = `hb-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const child = spawn(this.bin, this._argv(['load-buffer', '-b', buf, '-']));
      let done = false;
      const fail = (msg) => { if (!done) { done = true; reject(new Error(msg)); } };
      child.on('error', () => fail('load-buffer failed'));
      child.stdin.on('error', () => {}); // swallow EPIPE if tmux exits before we finish writing
      child.on('close', (code) => {
        if (done) return;
        if (code !== 0) return fail('load-buffer failed');
        execFile(this.bin, this._argv(['paste-buffer', '-d', '-p', '-b', buf, '-t', target]), (e2) => {
          if (done) return;
          done = true;
          if (e2) return reject(new Error('paste-buffer failed'));
          if (submit) this.sendKeys(target, 'Enter');
          resolve();
        });
      });
      child.stdin.end(text, 'utf8');
    });
  }

  spawnAttach(session, index, { cols, rows, cwd, env } = {}) {
    // Lazy-require node-pty so merely importing this module (e.g. from a unit
    // test that only touches listPanes/paste logic) doesn't pull in the native
    // addon or require it to be pre-built.
    const pty = require('node-pty');
    const term = pty.spawn(this.bin, this._argv(['attach-session', '-t', `${session}:${index}`]), ptySpawnOpts({
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env,
    }));
    // Size the window to the SMALLEST client currently viewing it, not the
    // latest/largest (tmux's default is `window-size latest`). This is the #73
    // fix: several clients share the session (the mobile tab plus reconnects, a
    // desktop, grouped sessions). Under `latest`, a bigger client that becomes
    // active grows the window past the phone's row count, so a bottom-anchored
    // render — an agent's selection dialog / permission prompt — lands in rows
    // the phone can't see and the session stalls on a choice the user can't make.
    // `smallest` keeps the window within the phone's viewport; `aggressive-resize`
    // scopes "smallest" to clients whose current window this is, so a stale client
    // parked on another window can't shrink it. Best-effort + idempotent.
    execFile(this.bin, this._argv(['set-option', '-t', session, 'window-size', 'smallest']), () => {});
    execFile(this.bin, this._argv(['set-option', '-t', session, '-w', 'aggressive-resize', 'on']), () => {});
    return term;
  }

  listPanes() {
    let raw;
    try {
      raw = execFileSync(this.bin, this._argv(['list-panes', '-a', '-F', PANE_FORMAT]),
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (_) {
      return [];
    }
    const panes = [];
    for (const line of raw.split(/\r?\n/)) { // CRLF on tmux-windows (#88)
      if (!line) continue;
      const [paneId, session, index, name, pid] = line.split('|');
      panes.push({ paneId, session, index, name, pid });
    }
    return panes;
  }

  // Tracked launch dir for a window (populated only where pane_current_path is
  // unavailable — native Windows, #88). Empty elsewhere, so callers fall back to
  // their live-cwd signal.
  windowStartDir(session, index) {
    return this.cwds.get(`${session}:${parseInt(index, 10)}`) || null;
  }

  bellSource(sessions) {
    if (!this.bellSniffer) {
      // pipe-pane crashes tmux-windows on ConPTY (#88), so native Windows reads
      // window_bell_flag ('flag') while Linux/WSL tees output ('pipe').
      // HEARTHBAY_BELL_MODE overrides for testing on either platform.
      const mode = process.env.HEARTHBAY_BELL_MODE
        || (process.platform === 'win32' ? 'flag' : 'pipe');
      this.bellSniffer = new BellSniffer(sessions, { bin: this.bin, mode, argPrefix: this.argPrefix });
    }
    return this.bellSniffer;
  }
}

// Single process-wide backend, selected by HEARTHBAY_ENGINE — call sites
// never change. 'tmux' (default) is the engine everywhere tmux works;
// 'zellij' is the native-Windows engine (#105 — tmux-windows crashes on the
// Claude TUI, #102); 'wsl' drives a real Linux tmux inside WSL2 from the
// native Windows server (the #102 interim path). HEARTHBAY_TERM stays what it
// was: the browser transport (native xterm.js vs legacy ttyd), orthogonal to
// the engine.
let instance = null;
function getBackend() {
  if (!instance) {
    const engine = (process.env.HEARTHBAY_ENGINE || 'tmux').trim().toLowerCase();
    if (engine === 'zellij') {
      const { ZellijBackend } = require('./zellij-backend');
      instance = new ZellijBackend();
    } else if (engine === 'wsl' || engine === 'wsl-tmux') {
      const { WslTmuxBackend } = require('./wsl-tmux-backend');
      instance = new WslTmuxBackend();
    } else {
      instance = new TmuxBackend();
    }
  }
  return instance;
}

module.exports = {
  TerminalBackend,
  TmuxBackend,
  getBackend,
  resolveBin,
  ptySpawnOpts,
  PARK_WINDOW,
  SENTINEL_WINDOW,
  RUNNING_THRESHOLD_MS,
};
