const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const { BellSniffer, PARK_WINDOW, SENTINEL_WINDOW } = require('./bell-sniffer');
// Looked up when used: an update asks lib/settings.js, which loads this file,
// from a copy of lib/ and scripts/ alone (scripts/update.js).
const pasteText = (text) => require('../public/term-limits').pasteText(text);

// TerminalBackend — the seam between Uptelier's session/terminal model and the
// underlying multiplexer engine (#87). Uptelier's whole abstraction is "tmux
// sessions/windows"; every list/create/kill, keystroke, scroll, capture, paste
// and bell bottoms out in a `tmux` invocation. This interface funnels all of
// them through one object so a second engine (a Windows tmux fork, a native
// SessionManager) can be dropped in without touching route handlers.
//
// The contract is deliberately shaped around what the call sites actually need,
// not around tmux's CLI surface — so `bellSource()` is an abstract source of
// bell events, not "the sentinel", and `capturePane()` returns text, not tmux's
// `-J` flag. TmuxBackend below is the first (and, until Phase 2 ships, only)
// implementation, and it reproduces the pre-refactor behavior exactly.
class TerminalBackend {
  // -> Promise<Window[]> where Window is
  //    { session, index, name, hasBell, isRunning, path, lastActivity, uid,
  //      termTitle }
  // uid names the window itself: indexes are used again, uids are not.
  // termTitle: the title its program set, as it is; for the server only.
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
  // This and the next four -> Promise, when it is done (never rejects).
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

  // Which process and terminal belong to a window, for pane-state.js.
  // -> Promise<{ alt, copyMode, uid, pid?, tty?, command? } | null (gone)>
  paneFacts(_session, _index) { throw new Error('not implemented'); }

  // The uid of the window that has this number now, null when there is none.
  async uidAt(session, index) { const f = await this.paneFacts(session, index); return f ? f.uid : null; }

  // What a new window in this session would have in this variable, or null. The
  // engine's windows have its environment, as a rule the server's own.
  async inheritedEnv(_session, name) { return process.env[name] || null; }

  // Paste arbitrary-length text into a target (bracketed paste), optionally
  // submitting with Enter afterwards. -> Promise<void>
  paste(_target, _text, _opts) { throw new Error('not implemented'); }

  // Spawn a PTY attached to session:index and return the node-pty term. Throws
  // on spawn failure so the caller can tear down its transport.
  spawnAttach(_session, _index, _opts) { throw new Error('not implemented'); }

  // Snapshot of every pane the engine owns, for worktree attribution.
  // -> [{ paneId, session, index, name, pid, cwd? }] ([] on any failure), or a
  // Promise of it. An engine that answers later also has panesSnapshot(): what
  // it knows right now.
  // Engines expose pid (tmux — /proc subtree walk) or a cwd directly
  // (upteld); worktrees.js accepts either signal.
  listPanes() { throw new Error('not implemented'); }

  // The bell source for these sessions. Returns an object with start()/stop()
  // and hasBell(session, index) — a BEL sniffer (#89) for the tmux backend.
  bellSource(_sessions) { throw new Error('not implemented'); }

  // A browser opened or left this window: its bell has been seen. For an engine
  // that can't tell by itself.
  windowSeen(_session, _index) {}

  // True for a pass-through engine whose output feeds the browser terminal's
  // own scrollback (upteld). The client then scrolls locally instead of
  // driving the engine's copy-mode. Exposed through /api/hostname.
  get localScrollback() { return false; }

  // Best-effort start directory of a window, or null when the backend can't
  // supply one. Used for worktree attribution where a live pane cwd is
  // unavailable (native Windows — no /proc, no pane_current_path). Optional:
  // the default degrades attribution to the hook signal + cache.
  windowStartDir(_session, _index) { return null; }
}

// No tmux command takes this long, unless WSL hangs or its distro is starting.
const EXEC_TIMEOUT_MS = 10000;
const CREATE_TIMEOUT_MS = 60000;

const windowUid = (startTime, windowId) => (windowId ? `t${startTime}-${String(windowId).replace('@', '')}` : null);

// tmux saying that a session or window isn't there (or no tmux at all), as
// opposed to a command that failed or timed out.
const isGone = (err) => /can't find|no server running|error connecting to|no such file|session not found|window not found/i.test(String(err && err.message));

// Windows to list in one call for all sessions: "session|start|@id|" and then
// WINDOW_FORMAT.
const LIST_PREFIX = '#{session_name}|#{start_time}|#{window_id}|';

// Format string for listWindows. The window name, the title and the folder are
// free text (each may contain "|"), so they go last and the first two carry
// their length.
const WINDOW_FORMAT =
  '#{window_index}|#{window_bell_flag}|#{window_activity}|#{n:window_name}|#{n:pane_title}|#{window_name}|#{pane_title}|#{pane_current_path}';
function parseWindowLine(line) {
  const m = /^(\d+)\|([01]?)\|(\d*)\|(\d*)\|(\d*)\|(.*)$/s.exec(line); // s: a title can hold U+2028
  if (!m) return null;
  const rest = m[6];
  const name = counted(rest, m[4]) ?? rest.split('|')[0];
  const after = rest.slice(name.length + 1);
  // Without a length: up to where a full path starts.
  const title = counted(after, m[5]) ?? /^(.*?)\|(?:\/.*|[^|]*)$/s.exec(after)?.[1] ?? '';
  return { index: m[1], bellFlag: m[2], activity: m[3], name, title, path: after.slice(title.length + 1) };
}
// The first n bytes, if a "|" follows. #{n:} is empty before tmux 3.1, and
// wrong for a tmux that prints "_" for what is not ASCII (tmux-windows).
function counted(s, n) {
  const b = Buffer.from(s, 'utf8');
  return n && b[+n] === 0x7c ? b.subarray(0, +n).toString('utf8') : null;
}

// A window counts as "running" when it produced output within this many ms.
// An active agent (Claude's working spinner re-renders its elapsed-time line
// roughly once a second) keeps window_activity fresh on every tick; an idle
// prompt emits nothing, so its activity freezes. The client polls every 3s, so
// 6s spans two polls — enough that a working agent never flickers to idle
// between frames, while a stopped one clears within ~2 polls. window_activity
// is server-clock based, so this must be computed server-side (a client clock
// skew would otherwise misjudge it).
const RUNNING_THRESHOLD_MS = 6000;

// Keys that scroll copy-mode when it is on.
const PAGE_KEYS = new Set(['PageUp', 'PageDown', 'PPage', 'NPage', 'PgUp', 'PgDn']);

// Pane snapshot format for listPanes (worktree attribution).
// Sessions made for one browser view of a window (TmuxBackend.spawnAttach). The
// name has to sort after the hub's. When a hub's last window closes, tmux (3.6a
// and before) starts with the group's first session by name. That one's current
// window is freed; as long as others of the group are ended before it, tmux may
// look there, and on macOS, which clears freed memory, that ends the server with
// all its terminals. The hub itself is always ended first.
const VIEW_PREFIX = 'zz-uptelier-view-';
const VIEW_SESSION = /^zz-(?:uptelier-view|uptel-attach)-/; // the second: `uptel attach`
const FACTS_FORMAT = '#{alternate_on}|#{pane_in_mode}|#{pane_pid}|#{pane_tty}|#{start_time}|#{window_id}|#{@hb_win}|#{window_width}x#{window_height}|#{pid}|#{pane_id}|#{pane_current_command}'; // read by position: _factsOf; the name last, it may have a | in it
// On attach tmux asks the terminal what it is, and takes an answer only once and
// within 5 seconds. Any other is typed into the window: "[?1;2c" at the prompt,
// from a phone on a slow link, or a page that draws late. So the answer is given
// here, at once, and the page's own never passes. (It says nothing tmux isn't
// told with -T. Programs in the window ask tmux, not the page.)
const TERMINAL_IS = /^(?:\x1b\[[?>][\d;]*c|\x1bP>\|[^\x1b]*\x1b\\)+/;
// What a terminal says by itself: colours, what it is, focus.
const REPORT = /^\x1b(?:[\]P]|\[(?:[IO]$|[?>]))/;
// tmux keeps a lone Escape this long at most (its escape-time), in case more of
// a key follows. The colours it asks for on attach, arriving then, would be read
// as Escape Escape and "]10;rgb:..." typed at the prompt. So a report waits.
// (tmux: 500 ms while it asks. On GitHub's Macs 600 here was at times too short.)
const ESCAPE_MS = 800;
function answerForPage(term) {
  const pass = term.write.bind(term);
  let escape = 0, held = '', timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    const s = held;
    held = '';
    if (s) try { pass(s); } catch (_) { /* it has ended */ }
  };
  const report = (s) => {
    const left = escape + ESCAPE_MS - Date.now();
    if (left <= 0) { pass(s); return; }
    held += s;
    if (!timer) { timer = setTimeout(flush, left); timer.unref(); }
  };
  term.onData((d) => {
    const asked = String(d);
    try {
      if (/\x1b\[0?c/.test(asked)) report('\x1b[?1;2c');
      if (/\x1b\[>0?c/.test(asked)) report('\x1b[>0;276;0c');
    } catch (_) { /* it has ended */ }
  });
  term.write = (d) => {
    const s = String(d).replace(TERMINAL_IS, '');
    if (!s) return;
    if (REPORT.test(s)) { report(s); return; }
    pass(s);
    escape = s.endsWith('\x1b') ? Date.now() : 0;
    if (!escape) flush();
  };
}

// So long after a change of size, tmux may still answer with the one before.
const SIZE_SETTLE_MS = 300;
const PANE_FORMAT = '#{pane_id}|#{session_name}|#{window_index}|#{pane_pid}|#{window_name}';

// Resolve a bare binary name to a full path on Windows. execFile tolerates a
// bare name (CreateProcess searches PATH), but node-pty's WindowsPtyAgent does
// NOT — pty.spawn('tmux') throws "File not found: " and every terminal attach
// dies with a blank screen while all the exec-based routes keep working. Any
// bin an engine hands to pty.spawn must go through this.
function resolveBin(name) {
  if (process.platform !== 'win32' || /[\\/]/.test(name)) return name;
  try {
    const out = execFileSync('where.exe', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return pickWindowsBin(out.split(/\r?\n/)) || name;
  } catch (_) {
    return name;
  }
}

// The one of where.exe's answers that Windows can start. npm installs three
// files per command, and lists the Unix shell script (no extension) first.
function pickWindowsBin(lines) {
  const files = lines.map((l) => l.trim()).filter(Boolean);
  const byExt = (...exts) => files.find((f) => exts.some((e) => f.toLowerCase().endsWith(e)));
  return byExt('.exe', '.com') || byExt('.cmd', '.bat') || files[0] || null;
}

// How to start a program on Windows: { file, args, found }. A .cmd or .bat is
// cmd.exe's to run. args is then one string, which node-pty passes on as it is:
// cmd strips the outer quotes (/s) and leaves the rest alone.
function windowsCommand(cmd, args = [], { find = resolveBin, env = process.env } = {}) {
  const found = find(cmd);
  if (!/\.(?:cmd|bat)$/i.test(found)) return { file: found, args, found };
  const quote = (a) => `"${String(a).replace(/"/g, '""')}"`;
  return { file: env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', args: `/d /s /c "${[found, ...args].map(quote).join(' ')}"`, found };
}

// Which Windows console (ConPTY) a program runs on: the system's, or the one
// node-pty ships (conpty.dll + OpenConsole.exe). Neither is right for all.
//
// Shells get the system's. After a resize it draws its screen again. The
// shipped one sends nothing and expects the terminal to have wrapped its lines
// exactly as it did itself. xterm.js does not, so output landed on the wrong
// rows after a phone was turned. Measured on Windows 11 26300, cmd and
// PowerShell, 22 looks around resizes each: the system's always matched, the
// shipped one hardly ever.
//
// A program that is itself the terminal's command gets the shipped one. The
// system's swallows what is set before the first text (measured: ESC[?1h), and
// such programs set their modes first thing. What is typed at a shell's prompt
// starts long after that.
//
// UPTELIER_CONPTY_DLL=1 or 0 picks the shipped or the system's for everything.
function ptyPlatformOpts(shell) {
  if (process.platform !== 'win32') return {};
  const pick = process.env.UPTELIER_CONPTY_DLL;
  return (pick === '1' || pick === '0' ? pick === '1' : !shell) ? { useConptyDll: true } : {};
}

// Whether this command line is a shell that waits for commands.
const SHELLS = /^(?:cmd|powershell|pwsh|bash|sh|zsh|fish|dash|ksh|nu|xonsh|elvish|wsl)(?:-preview)?$/;
function isShell(cmd, args = []) {
  if (!SHELLS.test(path.win32.basename(String(cmd)).toLowerCase().replace(/\.exe$/, ''))) return false;
  return !args.some((a) => /^(?:\/[ck]|-l?i?c|-command|-file|-encodedcommand|-e|--exec|--)$/i.test(a));
}

// What xterm.js has to know about that console (its windowsPty option), else
// lines leave the scrollback when the window gets wider. Every terminal that
// shows a PTY of this machine needs it, the browser's too. null off Windows.
function windowsPty() {
  if (process.platform !== 'win32') return null;
  return { backend: 'conpty', buildNumber: Number(os.release().split('.')[2]) || 0 };
}

// Merge caller options with the platform ones. Platform opts win: they are
// correctness flags, not preferences.
function ptySpawnOpts(opts = {}, { shell = false } = {}) {
  return { ...opts, ...ptyPlatformOpts(shell) };
}

// kill() on the system's ConPTY, without node-pty's helper (#106). To find the
// programs of a console it forks a process that crashes, waits 5 s for its
// answer, and then ends the shell by its pid, which by that time can be some
// other program's. Closing the console already tells everything in it to end;
// only a shell that is still there after a while is ended by pid. And a console
// is closed once: kill() can come before the exit and again after it (releasePty).
const KILL_FALLBACK_MS = 2000;
function tameKill(p) {
  const agent = p && p._agent;
  if (!agent || !agent._useConpty || agent._useConptyDll || typeof agent.kill !== 'function') return p;
  agent._getConsoleProcessList = () => new Promise((resolve) => {
    setTimeout(() => resolve(agent.exitCode === undefined && agent.innerPid ? [agent.innerPid] : []), KILL_FALLBACK_MS);
  });
  agent._tamed = true;
  const close = agent.kill;
  let closed = false;
  agent.kill = function kill() {
    if (closed) return;
    closed = true;
    close.call(agent);
  };
  return p;
}

// Free what node-pty 1.1.0 keeps after a Windows PTY exits. Measured: an
// exited ConPTY still holds its input pipe, its conout Worker (a MessagePort)
// and the pseudoconsole until kill() -- and on the conpty.dll path kill() only
// disposes the Worker on the *next* output byte, which never comes. In a
// long-lived process that is a leak per closed window or view (upteld's
// windows, the server's attaches: #140).
// Touches node-pty internals, guarded so a layout change degrades to a leak,
// not a crash.
function releasePty(p) {
  const agent = p && p._agent;
  if (!agent) return;
  if (agent._useConptyDll || agent._tamed) { try { p.kill(); } catch (_) { /* already closed */ } }
  try { if (agent._conoutSocketWorker) agent._conoutSocketWorker.dispose(); } catch (_) { /* gone */ }
  try { if (agent._inSocket) agent._inSocket.destroy(); } catch (_) { /* gone */ }
}

// Every PTY this codebase opens passes through here.
const guardPty = (p) => guardWrites(tameKill(p));

// node-pty (Unix) goes on writing what is queued after the PTY's descriptor was
// closed, until its exit event comes. By then the number can belong to the next
// PTY, and the typing would go to somebody else's terminal. Writing here, on the
// thread that also closes it, leaves no moment in between; it can't block, since
// node-pty makes the descriptor non-blocking. Everything written passes through
// _processWriteQueue; guarded like releasePty.
function guardWrites(p) {
  const out = p && p._writeStream;
  const socket = p && p._socket;
  if (!out || !socket || typeof out._processWriteQueue !== 'function' || !Array.isArray(out._writeQueue)) return p;
  const queue = out._writeQueue;
  out._processWriteQueue = function processWriteQueue() {
    out._writeImmediate = undefined;
    while (queue.length && !socket.destroyed) {
      const task = queue[0];
      try {
        task.offset += fs.writeSync(out._fd, task.buffer, task.offset);
      } catch (e) {
        // Full: the program isn't reading. Let everything else go on meanwhile.
        if (e.code === 'EAGAIN') { out._writeImmediate = setImmediate(processWriteQueue); return; }
        if (!e.code) throw e; // ours, not the system's
        break; // nobody is left at the other end; its exit follows
      }
      if (task.offset >= task.buffer.byteLength) queue.shift();
    }
    queue.length = 0;
  };
  return p;
}

class TmuxBackend extends TerminalBackend {
  constructor() {
    super();
    // The tmux binary. UPTELIER_TMUX lets an operator point at a specific
    // executable (e.g. a native tmux.exe not on PATH) without PATH surgery.
    // Resolved to a full path on Windows for node-pty (see resolveBin).
    this.bin = resolveBin(process.env.UPTELIER_TMUX || 'tmux');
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
    // Targets the app itself put in copy-mode (native-term asks, see inMode).
    this.scrolled = new Set();
    this.running = new Map(); // see _shared
    this.turns = new Map();   // target -> its last _inTurn
    this.panes = null;        // { at, list }: the last listPanes
  }

  // Run tmux. cb(err, stdout) is optional.
  _exec(args, cb, opts = {}) {
    return execFile(this.bin, this._argv(args), { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, ...opts }, cb || (() => {}));
  }

  _run(args, opts) {
    return new Promise((resolve, reject) => this._exec(args, (err, stdout) => (err ? reject(err) : resolve(stdout)), opts));
  }

  // Callers during a run wait for one more, together: they may have changed
  // something since it started. So a hanging tmux gets no pile of processes.
  _shared(key, fn) {
    let s = this.running.get(key);
    if (!s) this.running.set(key, s = { now: null, next: null });
    const start = () => {
      const p = s.now = Promise.resolve().then(fn).finally(() => { if (s.now === p) s.now = null; });
      return p;
    };
    if (!s.now) return start();
    if (!s.next) s.next = s.now.catch(() => {}).then(() => { s.next = null; return start(); });
    return s.next;
  }

  // A target as tmux must read it: "=" stops it from falling back to another
  // session whose name merely starts the same ("hub" -> "hub-old").
  _t(target) {
    const t = String(target);
    return /^[=%@$]/.test(t) ? t : `=${t}`;
  }

  // tmux reads an argument that ends in ";" as the end of a command, even from
  // argv, and drops the character. "\;" types it.
  _lit(text) { return String(text).replace(/;$/, '\\;'); }

  _argv(args) {
    // -u: a server started by systemd or launchd has no LANG, and tmux then
    // turns every non-ASCII character it prints or draws into "_".
    const utf8 = process.platform === 'win32' && !this.argPrefix.length ? [] : ['-u'];
    return [...this.argPrefix, ...utf8, ...args];
  }

  _trackCwd(session, indexStdout, cwd) {
    if (!cwd) return;
    const index = parseInt(String(indexStdout).trim(), 10);
    if (Number.isInteger(index)) this.cwds.set(`${session}:${index}`, cwd);
  }

  // Every window of every session, as text.
  _listAll() {
    return this._run(['list-windows', '-a', '-F', LIST_PREFIX + WINDOW_FORMAT], { maxBuffer: 8 * 1024 * 1024 });
  }

  async listWindows(sessions) {
    let raw;
    try { raw = await this._shared('windows', () => this._listAll()); } catch (_) { return []; } // tmux not running
    const now = Date.now();
    const bySession = new Map(sessions.map((s) => [s, []]));
    // Split on \r?\n — tmux-windows emits CRLF, which would otherwise leave a
    // trailing \r on the last field (#88).
    for (const line of raw.split(/\r?\n/)) {
      const session = sessions.find((s) => line.startsWith(`${s}|`));
      const m = session !== undefined && /^(\d*)\|(@\d+)\|(.*)$/s.exec(line.slice(session.length + 1));
      const f = m && parseWindowLine(m[3]);
      if (!f) continue;
      const { index, name, title, bellFlag, path, activity } = f;
      const lastActivity = parseInt(activity, 10) || 0;
      const idx = parseInt(index, 10);
      bySession.get(session).push({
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
        uid: windowUid(m[1], m[2]),
        termTitle: title,
      });
    }
    return sessions.flatMap((s) => bySession.get(s));
  }

  hasSession(session) {
    return new Promise((resolve) => {
      this._exec(['has-session', '-t', this._t(session)], (err) => resolve(!err));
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

  // tmux-windows takes one command line; see _startDirArgs for the `cd`.
  _winShellCommand(shell, cwd) {
    const run = [shell.cmd, ...(shell.args || [])].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)).join(' ');
    return cwd ? `cmd /c cd /d "${cwd}" && ${run}` : run;
  }

  // The window's program, when the user picked a shell (lib/shells.js); none
  // means tmux's own default-command. More than one word is exec'd directly;
  // a single one goes through `sh -c`, which is fine for a bare path.
  _shellArgs(shell) {
    return shell && shell.cmd ? [shell.cmd, ...(shell.args || [])] : [];
  }

  // Both resolve to { index, paneId } of the window just made, so the caller
  // can address exactly that one: names repeat ("new"), indexes don't.
  newSession(session, opts) { return this._create(['new-session', '-d', '-s', session], session, opts); }

  // "session:" (trailing colon): a plain "-t session" is a target *window*
  // here, and tmux would first look for a window of that name.
  newWindow(session, opts) { return this._create(['new-window', '-t', this._t(`${session}:`)], session, opts); }

  // env: more variables for this window only. A session made with -e would give
  // them to every window opened in it later, so there they are taken out again.
  // An older tmux knows no -e (new-window: 3.0, new-session: 3.2): then without,
  // as a terminal that opens is worth more.
  _create(head, session, opts = {}) {
    const vars = this._tmuxWindows() ? [] : Object.entries(opts.env || {});
    if (!vars.length) return this._make(head, session, opts);
    const after = head[0] === 'new-session' ? vars.flatMap(([k]) => [';', 'set-environment', '-u', '-t', this._t(`${session}:`), k]) : [];
    return this._make([...head, ...vars.flatMap(([k, v]) => ['-e', this._lit(`${k}=${v}`)])], session, opts, after)
      .catch((e) => { if (/unknown (?:option|flag)|usage: new-/i.test(String(e.message))) return this._make(head, session, opts); throw e; });
  }

  _make(head, session, { name, cwd, shell } = {}, after = []) {
    return new Promise((resolve, reject) => {
      const args = [...head];
      if (name) args.push('-n', name);
      args.push('-P', '-F', '#{window_index}|#{pane_id}');
      if (shell && shell.cmd && this._tmuxWindows()) args.push(this._winShellCommand(shell, cwd));
      else args.push(...this._startDirArgs(cwd), ...this._shellArgs(shell));
      if (!this._tmuxWindows()) args.push(';', ...this._keepIndexes(session), ...after);
      this._exec(args, (err, stdout) => {
        if (err) return reject(err);
        const [index, paneId] = String(stdout).trim().split('|');
        // pane_current_path is unavailable on native Windows (#88).
        if (process.platform === 'win32') this._trackCwd(session, index, cwd);
        const n = parseInt(index, 10);
        resolve({ index: Number.isInteger(n) ? n : null, paneId: paneId || null });
      }, { timeout: CREATE_TIMEOUT_MS });
    });
  }

  // The session's own value, else the server's. "-NAME": taken out.
  async inheritedEnv(session, name) {
    for (const where of [['-t', this._t(`${session}:`)], ['-g']]) {
      try {
        const line = (await this._run(['show-environment', ...where, name])).replace(/\r?\n$/, '');
        return line.startsWith(`${name}=`) ? line.slice(name.length + 1) : null;
      } catch (e) {
        if (/no server running|error connecting/i.test(e.message)) return super.inheritedEnv(session, name); // it is about to start, with ours
      }
    }
    return null;
  }

  // tmux-windows has neither grouped sessions nor much else to rely on (#86).
  _tmuxWindows() { return process.platform === 'win32' && !this.argPrefix.length; }

  // Everything here names a window by its index. With the user's
  // `renumber-windows on`, closing one would move all that follow, and an open
  // page would type into its neighbour.
  _keepIndexes(session) { return ['set-option', '-t', this._t(`${session}:`), 'renumber-windows', 'off']; }

  killWindow(session, index) {
    return new Promise((resolve, reject) => {
      // The session may be one the user made, that the app never set up.
      const first = this._tmuxWindows() ? [] : [...this._keepIndexes(session), ';'];
      this._exec([...first, 'kill-window', '-t', this._t(`${session}:${index}`)], (err) => {
        if (err) return reject(err);
        this.cwds.delete(`${session}:${parseInt(index, 10)}`);
        resolve();
      });
    });
  }

  paneCwd(session, index) {
    return new Promise((resolve, reject) => {
      this._exec(['display-message', '-p', '-t', this._t(`${session}:${index}`), '#{pane_current_path}'], (err, stdout) => {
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

  // Leave copy-mode, as the first step of a command that types: the mode would
  // take the keys for itself. It belongs to the pane, so any device's scrolling
  // can have left it on.
  _live(target) {
    this.scrolled.delete(String(target));
    const t = `'${this._t(target).replace(/'/g, "'\\''")}'`;
    return ['if-shell', '-F', '-t', this._t(target), '#{pane_in_mode}', `send-keys -t ${t} -X cancel`];
  }

  // What is typed into a window goes in one after the other: each is a tmux
  // process of its own, and of two at once either can be first. An Enter that
  // overtakes the arrow before it picks the wrong option. run(done) starts at
  // once when nothing is on its way. -> Promise, when it has been typed.
  _inTurn(target, run) {
    const key = String(target);
    const start = () => new Promise((resolve) => { run(resolve); });
    const before = this.turns.get(key);
    const turn = (before ? before.then(start) : start()).catch((e) => console.error(`tmux: ${e.message}`));
    this.turns.set(key, turn);
    return turn.then(() => { if (this.turns.get(key) === turn) this.turns.delete(key); });
  }

  // tokens: tmux key names. Paging keys are for the mode when it is on, and
  // Escape alone means "leave it": the program must not see that one.
  _typeKeys(target, tokens, cb) {
    const send = ['send-keys', '-t', this._t(target), ...tokens];
    if (tokens.every((k) => PAGE_KEYS.has(k))) return this._exec(send, cb);
    const live = this._live(target);
    if (tokens.length === 1 && tokens[0] === 'Escape') return this._exec([...live, live[5].replace(/-X cancel$/, 'Escape')], cb);
    return this._exec([...live, ';', ...send], cb);
  }

  sendKeys(target, ...keys) { return this._inTurn(target, (done) => this._typeKeys(target, keys.map((k) => this._lit(k)), done)); }

  sendLiteral(target, text, cb) {
    return this._inTurn(target, (done) => this._exec([...this._live(target), ';', 'send-keys', '-t', this._t(target), '-l', '--', this._lit(text)], (err, out) => {
      done();
      if (cb) cb(err, out);
    }));
  }

  // (tmux has no key named S-Tab: it would type those five letters.)
  sendChord(target, tokens) { return this._inTurn(target, (done) => this._typeKeys(target, tokens.map((k) => (k === 'S-Tab' ? 'BTab' : k)), done)); }

  enterCopyMode(target) {
    this.scrolled.add(String(target));
    return this._inTurn(target, (done) => {
      this.scrolled.add(String(target)); // what was typed before it has taken it off
      this._exec(['copy-mode', '-e', '-t', this._t(target)], done);
    });
  }

  sendCopyCommand(target, ...args) {
    if (args[0] === 'cancel') this.scrolled.delete(String(target));
    return this._inTurn(target, (done) => this._exec(['send-keys', '-t', this._t(target), '-X', ...args], done));
  }

  capturePane(session, index, { scrollback } = {}) {
    const args = ['capture-pane', '-p', '-J', '-t', this._t(`${session}:${index}`)];
    if (scrollback === 'all') {
      // Entire pane history (bounded by tmux's history-limit and our maxBuffer).
      args.push('-S', '-');
    } else if (typeof scrollback === 'number' && scrollback > 0) {
      args.push('-S', `-${scrollback}`);
    }
    return new Promise((resolve, reject) => {
      this._exec(args, (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout);
      }, { maxBuffer: 8 * 1024 * 1024 });
    });
  }

  paste(target, text, opts) {
    return new Promise((resolve, reject) => {
      this._inTurn(target, (done) => this._paste(target, text, opts).then(resolve, reject).then(done));
    });
  }

  _paste(target, text, { submit } = {}) {
    // Feed the bytes via `load-buffer -b <buf> -` reading from stdin — set-buffer
    // takes the text as a command argument and rejects anything large with
    // "command too long", whereas load-buffer has no such limit and the text
    // never touches argv at all. Then paste-buffer -p uses bracketed paste so the
    // target app treats it as pasted content (not per-newline submits); -d
    // deletes the temp buffer afterwards. With { submit: true } we follow up
    // with Enter.
    return new Promise((resolve, reject) => {
      const buf = `hb-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const child = spawn(this.bin, this._argv(['load-buffer', '-b', buf, '-']), { timeout: EXEC_TIMEOUT_MS });
      let done = false;
      const fail = (msg) => { if (!done) { done = true; reject(new Error(msg)); } };
      child.on('error', () => fail('load-buffer failed'));
      child.stdin.on('error', () => {}); // swallow EPIPE if tmux exits before we finish writing
      child.on('close', (code) => {
        if (done) return;
        if (code !== 0) return fail('load-buffer failed');
        this._exec([...this._live(target), ';', 'paste-buffer', '-d', '-p', '-b', buf, '-t', this._t(target)], (e2) => {
          if (done) return;
          if (e2) { this._exec(['delete-buffer', '-b', buf]); return fail('paste-buffer failed'); }
          if (!submit) { done = true; return resolve(); }
          this._typeKeys(target, ['Enter'], (e3) => {
            if (e3) return fail('pasted, but Enter failed');
            done = true;
            resolve();
          });
        });
      });
      child.stdin.end(pasteText(text), 'utf8');
    });
  }

  // What xterm.js can show but its TERM name doesn't say: links that programs
  // print as such (OSC 8, tmux 3.4; older ones ignore the word), and 24-bit
  // colour, which tmux otherwise rounds to the nearest of 256. `-T` came with
  // tmux 3.2.
  _clientFeatures() {
    if (this._features === undefined) {
      this._features = [];
      const learn = (out) => {
        const m = /(\d+)\.(\d+)/.exec(out);
        if (m && (+m[1] > 3 || (+m[1] === 3 && +m[2] >= 2))) this._features = ['-T', '256,RGB,hyperlinks'];
      };
      // WSL can take seconds to answer; the first view goes without.
      if (this.argPrefix.length) this._exec(['-V'], (err, out) => { if (err) this._features = undefined; else learn(out); });
      else {
        try {
          learn(execFileSync(this.bin, this._argv(['-V']), { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
        } catch (_) { /* no version: plain attach */ }
      }
    }
    return this._features;
  }

  spawnAttach(session, index, { cols, rows, cwd, env } = {}) {
    // Lazy-require node-pty so merely importing this module (e.g. from a unit
    // test that only touches listPanes/paste logic) doesn't pull in the native
    // addon or require it to be pre-built.
    const pty = require('node-pty');
    // The window has the size of whoever used it last (#136): a view here, or a
    // tmux in a terminal at the desk, which the bridge (lib/native-term.js)
    // knows nothing of. `latest` does that, and _shareSize below what it lacks:
    // a view that is not the latest is told, and drawn at, the window's size
    // (else the bottom rows, with the agent's prompt, are cut off: #73).
    // Before tmux 3.2 a view can't stand back. There the SMALLEST client
    // counts, with the views all at the size of the most recently active one; a
    // terminal at the desk with fewer rows leaves the rest of a phone to
    // tmux's dots. `aggressive-resize`: only clients that show this window.
    const target = this._t(`${session}:${index}`);
    const shares = !this._tmuxWindows() && this._clientFeatures().length > 0;
    const size = [
      ['set-option', '-w', '-t', target, 'window-size', shares ? 'latest' : 'smallest'],
      ['set-option', '-w', '-t', target, 'aggressive-resize', 'on'],
    ];
    const opts = ptySpawnOpts({ name: 'xterm-256color', cols, rows, cwd, env });
    if (this._tmuxWindows()) {
      const term = guardPty(pty.spawn(this.bin, this._argv(['attach-session', '-t', `${session}:${index}`]), opts));
      for (const o of size) this._exec(o);
      return this._viewOf(term, session, index, null);
    }
    // Each view is its own session in the hub's group: it shares the windows
    // but has its own current one. Clients attached to the hub itself would
    // all jump to whatever window any of them opens -- the phone would pull the
    // desktop along. Being its own session, the view can also drop what only
    // makes sense in a real terminal: the status bar (the app has its own
    // header, and phones have few rows) and the prefix key, which otherwise
    // swallowed Ctrl-B from whatever runs in the pane.
    // The window options come first: they fail when the window is gone, which
    // ends the sequence before anything is attached.
    const view = `${VIEW_PREFIX}${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    // A view shows one window and no other. When that window ends, tmux moves
    // the session on to the next one (or, with detach-on-destroy off, the
    // client to another session): whatever is typed would run there. The hook
    // ends the view instead, before anything of the other window is drawn.
    const seq = [
      ...size,
      this._keepIndexes(session),
      ['new-session', '-t', this._t(session), '-s', view],
      ['set-option', '-t', view, 'renumber-windows', 'off'],
      ['set-option', '-t', view, 'detach-on-destroy', 'on'],
      ['set-option', '-t', view, 'destroy-unattached', 'on'],
      ['set-option', '-t', view, 'status', 'off'],
      // With the user's `mouse on`, the wheel would do what their tmux.conf binds
      // to it (Up in the shell's history, for some). The page scrolls and
      // selects by itself; a program that asks for the mouse still gets it.
      ['set-option', '-t', view, 'mouse', 'off'],
      ['set-option', '-t', view, 'prefix', 'None'],
      ['set-option', '-t', view, 'prefix2', 'None'],
      ['select-window', '-t', `${view}:${index}`],
      ['set-option', '-F', '-t', view, '@hb_win', '#{window_id}'],
      ['set-hook', '-t', view, 'session-window-changed',
        `if -F -t '=${view}:' '#{!=:#{window_id},#{@hb_win}}' 'kill-session -t =${view}'`],
    ];
    const term = guardPty(pty.spawn(this.bin, this._argv([...this._clientFeatures(), ...seq.flatMap((c, i) => (i ? [';', ...c] : c))]), opts));
    if (shares) this._shareSize(term, view, { cols, rows });
    return this._viewOf(term, session, index, view);
  }

  // The size of a window that others look at too. Adds to a view's pty:
  //   resize(c, r)  takes the size (as the one active last)
  //   yieldSize()   leaves it to the others, if there are any
  //   sizeTaken()   does someone else have it?
  //   onSize(cb)    the size the window has
  // While someone else has it, tmux doesn't count this view ('ignore-size'),
  // and the pty follows the window, so that all of it is drawn.
  _shareSize(term, view, { cols, rows }) {
    const resizePty = term.resize.bind(term);
    const listeners = new Set();
    let pty = { cols, rows };
    let counts = true;       // for tmux, as last asked
    let taken = false;
    let client = null;
    let turn = Promise.resolve();
    let settled = Date.now() + SIZE_SETTLE_MS; // what tmux says about before is old
    const say = (s) => { for (const cb of listeners) cb({ ...s }); };
    const same = (s) => s.cols === pty.cols && s.rows === pty.rows;
    const setPty = (s) => { pty = { cols: s.cols, rows: s.rows }; resizePty(s.cols, s.rows); };
    // One after the other; only the last wish counts.
    let wish = 0;
    const tell = (cmds) => {
      const n = ++wish;
      settled = Infinity;
      turn = turn.then(async () => {
        if (n !== wish) return;
        for (let i = 0; !client && i < 20; i++) {
          try { client = (await this._run(['list-clients', '-t', `=${view}`, '-F', '#{client_name}'])).split(/\r?\n/)[0] || null; } catch (_) { /* not yet */ }
          if (!client) await new Promise((r) => setTimeout(r, 100));
        }
        if (client && n === wish) await this._run(cmds(client));
      }).catch(() => { /* it has ended */ }).then(() => { if (n === wish) settled = Date.now() + SIZE_SETTLE_MS; });
    };
    const ignore = () => {
      if (!counts) return;
      counts = false;
      tell((c) => ['refresh-client', '-t', c, '-f', 'ignore-size']);
    };
    term.resize = (c, r) => {
      const next = { cols: c, rows: r };
      // To tmux a client that changes its size is the latest one. Otherwise it
      // has to be told: switched to where it is already.
      const known = counts && !same(next);
      counts = true;
      taken = false;
      setPty(next);
      if (known) settled = Math.max(settled, Date.now() + SIZE_SETTLE_MS);
      else tell((name) => ['refresh-client', '-t', name, '-f', '!ignore-size', ';', 'switch-client', '-c', name, '-t', `=${view}:`]);
      say(next);
    };
    term.yieldSize = ignore;
    term.sizeTaken = () => taken;
    term.onSize = (cb) => { listeners.add(cb); cb({ ...pty }); return { dispose: () => listeners.delete(cb) }; };
    // From paneFacts: the window's size, asked for at `at`.
    term.sizeSeen = (text, at) => {
      const m = /^(\d+)x(\d+)$/.exec(text);
      if (!m || at < settled) return;
      const now = { cols: +m[1], rows: +m[2] };
      if (same(now)) return;
      taken = true;
      ignore();
      try { setPty(now); } catch (_) { return; } // it has ended
      say(now);
    };
  }

  // What native-term asks about a view (see its attach()). view: its own
  // session, or null on tmux-windows.
  _viewOf(term, session, index, view) {
    answerForPage(term);
    const target = `${session}:${index}`;
    let id = null; // the window's, once known
    const ids = async () => (await this._run(['list-windows', '-t', this._t(session), '-F', '#{window_index} #{window_id}']))
      .split(/\r?\n/).filter(Boolean).map((l) => l.split(' '));
    const at = () => this._t(id ? `${session}:${id}` : view ? `${view}:` : target);
    term.paneFacts = async () => {
      if (!id && !view) id = ((await ids()).find(([i]) => +i === +index) || [])[1] || null;
      let out;
      const asked = Date.now();
      try { out = await this._run(['display-message', '-p', '-t', at(), FACTS_FORMAT]); } catch (e) {
        return isGone(e) && id ? { gone: true } : null;
      }
      const f = out.replace(/\r?\n$/, '').split('|');
      if (f.length < 11) return id ? { gone: true } : null;
      // Asked for a window that is gone, tmux answers for the current one.
      if (id && f[5] !== id) return { gone: true };
      if (view && !id) {
        if (!f[6] || f[5] !== f[6]) return null; // not set up yet
        id = f[5];
      }
      if (term.sizeSeen) term.sizeSeen(f[7], asked);
      return this._factsOf(f);
    };
    // After the client ended: did the window?
    term.windowGone = async () => {
      try { return !(await ids()).some(([i, w]) => (id ? w === id : +i === +index)); } catch (e) { return isGone(e); }
    };
    term.inMode = () => this.scrolled.has(target);
    // escape: the key pressed was Escape alone, which the program gets only if
    // there was no mode to leave.
    term.leaveMode = ({ escape } = {}) => {
      this.scrolled.delete(target);
      const t = id ? `${session}:${id}` : target;
      // After the scrolling that is still on its way: that would turn it on again.
      return new Promise((resolve) => {
        this._inTurn(target, (done) => {
          const left = () => { done(); resolve(); };
          if (escape) this._typeKeys(t, ['Escape'], left); else this._exec(this._live(t), left);
        });
      });
    };
    return term;
  }

  // For pane-state.js, when nobody has the window open. null: no such window.
  async paneFacts(session, index) {
    let out;
    try { out = await this._run(['list-panes', '-t', this._t(`${session}:${index}`), '-F', `#{pane_active}#{window_index}|${FACTS_FORMAT}`]); } catch (e) {
      if (isGone(e)) return null;
      throw e;
    }
    // Asked for a window that is gone, tmux may answer for another one.
    const line = out.split(/\r?\n/).find((l) => l.startsWith(`1${index}|`));
    return line ? this._factsOf(line.split('|').slice(1)) : null;
  }

  // server, paneId: which tmux, and which pane of it (lib/signin-records.js). The
  // pane's number alone names one in every other tmux of this user as well.
  _factsOf(f) {
    return this._facts({
      alt: f[0] === '1', copyMode: +f[1] > 0, uid: windowUid(f[4], f[5]), pid: +f[2] || 0, tty: f[3], server: +f[8] || 0, paneId: f[9], command: f.slice(10).join('|'),
    });
  }

  // Here the processes themselves say more than tmux's name for them.
  _facts({ command, ...facts }) {
    return process.platform === 'win32' ? { ...facts, pid: 0, tty: null, command } : facts;
  }

  listPanes() {
    return this._shared('panes', async () => {
      let raw = '';
      try { raw = await this._run(['list-panes', '-a', '-F', PANE_FORMAT], { maxBuffer: 8 * 1024 * 1024 }); } catch (_) { /* none */ }
      this.panes = { at: Date.now(), list: this._parsePanes(raw) };
      return this.panes.list;
    });
  }

  // For callers that cannot wait (worktrees.js). The server lists panes every
  // two seconds; only before its first answer is tmux asked directly.
  panesSnapshot() {
    if (this.panes && Date.now() - this.panes.at < 10000) return this.panes.list;
    if (this.argPrefix.length) { this.listPanes(); return this.panes ? this.panes.list : []; } // WSL: never wait for it
    try {
      return this._parsePanes(execFileSync(this.bin, this._argv(['list-panes', '-a', '-F', PANE_FORMAT]),
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch (_) {
      return [];
    }
  }

  _parsePanes(raw) {
    const panes = [];
    for (const line of raw.split(/\r?\n/)) { // CRLF on tmux-windows (#88)
      if (!line) continue;
      const [paneId, session, index, pid, ...rest] = line.split('|');
      const name = rest.join('|');
      if (VIEW_SESSION.test(session)) continue; // a view of windows already listed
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

  _snifferOpts() { return {}; }

  windowSeen(session, index) { if (this.bellSniffer) this.bellSniffer.clear(session, index); }

  bellSource(sessions) {
    if (!this.bellSniffer) {
      // pipe-pane crashes tmux-windows on ConPTY (#88), so native Windows reads
      // window_bell_flag ('flag') while Linux/WSL tees output ('pipe').
      // UPTELIER_BELL_MODE overrides for testing on either platform.
      const mode = process.env.UPTELIER_BELL_MODE
        || (process.platform === 'win32' ? 'flag' : 'pipe');
      this.bellSniffer = new BellSniffer(sessions, { bin: this.bin, mode, argPrefix: this.argPrefix, ...this._snifferOpts() });
    }
    return this.bellSniffer;
  }
}

// Single process-wide backend, selected by UPTELIER_ENGINE — call sites
// never change. 'tmux' (default) is the engine everywhere tmux works
// (macOS/Linux; tmux-windows crashes on the Claude TUI, #102); 'native' (alias
// 'upteld') is Uptelier's own pass-through session daemon, where the app
// itself holds terminal state (#132, #134); 'wsl' drives a real Linux tmux
// inside WSL2 from the native Windows server (the #102 interim path).
// UPTELIER_TERM stays what it was: the browser transport (native xterm.js vs
// legacy ttyd), orthogonal to the engine.
//
// The Zellij engine was removed. An .env that still asks for it must not boot
// some other engine silently (the sessions would simply be missing), so it is
// a startup error: getBackend() throws, and server.js turns that into a
// one-line message and exit code 1.
const REMOVED_ENGINES = {
  zellij: 'Zellij support was removed; set UPTELIER_ENGINE=native (Windows) or UPTELIER_ENGINE=tmux (macOS/Linux)',
};

// What runs when UPTELIER_ENGINE is not set. Windows has no tmux of its own
// (WSL may be absent or stopped, and tmux-windows dies on agent TUIs, #102),
// so it gets upteld, which needs nothing installed. A Windows host that names
// a tmux binary has chosen tmux.
function defaultEngine(env = process.env, platform = process.platform) {
  return platform === 'win32' && !env.UPTELIER_TMUX ? 'native' : 'tmux';
}

const ENGINE_ALIASES = { upteld: 'native', 'wsl-tmux': 'wsl' };

// The normalized engine name. Throws (code EENGINEREMOVED) for a removed one.
function engineName(env = process.env, platform = process.platform) {
  const asked = (env.UPTELIER_ENGINE || '').trim().toLowerCase() || defaultEngine(env, platform);
  const engine = Object.prototype.hasOwnProperty.call(ENGINE_ALIASES, asked) ? ENGINE_ALIASES[asked] : asked;
  if (Object.prototype.hasOwnProperty.call(REMOVED_ENGINES, engine)) {
    const err = new Error(`UPTELIER_ENGINE=${engine}: ${REMOVED_ENGINES[engine]}`);
    err.code = 'EENGINEREMOVED';
    throw err;
  }
  return engine;
}

let instance = null;
function getBackend() {
  if (!instance) {
    const engine = engineName();
    if (engine === 'native') {
      const { UpteldBackend } = require('./upteld-backend');
      instance = new UpteldBackend();
      // Administrator terminals, where they were set up (upteld/admin.js).
      const adm = require('./admin-backend');
      if (process.env.UPTELIER_ADMIN !== '0' && adm.adminInstalled({ ns: instance.ns })) {
        instance = adm.withAdmin(instance, new adm.AdminTerminals({ ns: instance.ns }));
      }
    } else if (engine === 'wsl') {
      const { WslTmuxBackend } = require('./wsl-tmux-backend');
      instance = new WslTmuxBackend();
    } else {
      instance = new TmuxBackend();
    }
  }
  return instance;
}

module.exports = {
  releasePty,
  guardPty,
  tameKill,
  windowsPty,
  isShell,
  guardWrites,
  parseWindowLine,
  TerminalBackend,
  TmuxBackend,
  getBackend,
  engineName,
  resolveBin,
  pickWindowsBin,
  windowsCommand,
  ptySpawnOpts,
  PARK_WINDOW,
  SENTINEL_WINDOW,
  RUNNING_THRESHOLD_MS,
};
