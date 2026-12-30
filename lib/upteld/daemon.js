// upteld: Uptelier's session daemon (#133): Windows first, and it runs on
// Linux and macOS too (UPTELIER_ENGINE=native).
//
// Owns one PTY (on Windows a ConPTY: see ptyPlatformOpts) plus one @xterm/headless
// terminal per window. The headless terminal is the window's authoritative
// screen: attach sends a reset + serialized snapshot, `screen`/`log` read it,
// and it answers terminal queries (DA, DSR) while nobody is attached.
//
// Ordering invariant (the attach race the #132 spike found): PTY output is
// broadcast to clients only from inside the headless term's write() callback,
// and an attaching client joins the broadcast set inside a write('') callback
// right after its snapshot is sent. write() callbacks run in order, so every
// chunk is either in the snapshot or streamed — never both, never neither.
//
// Transport: a named pipe on Windows, a Unix socket elsewhere (start()).

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { EventEmitter } = require('events');

const P = require('./protocol');
const { withOldNames } = require('../old-names');
const { ModeTracker } = require('./modes');
const { snapshot, PartialSequence, trimAlternate } = require('./snapshot');
const { reportsOnly } = require('./reports');
const { liveCwds, reportedCwd, followCwd, promptHook, POWERSHELL_HOOK } = require('./cwd');
const { Foreground } = require('./foreground');
const { Guard } = require('./guard');
const { BelScanner } = require('../bell-sniffer');
const { ptySpawnOpts, windowsCommand, releasePty, guardPty, windowsPty, isShell } = require('../terminal-backend');
const termLimits = require('../../public/term-limits');

// Abilities newer than an op, announced in the welcome (client.has()).
//   passive-attach: attach { passive: true } views a window without taking
//   its size from the client that has it; typing still takes it (#132).
//   size-events: attached clients get { ev: 'size', target, cols, rows } when
//     the window's size changes, so one that doesn't own the size can draw the
//     screen at the size it really has.
//   live-cwd: `cwd` in ls is the folder the window is in now (cwd.js), no
//     longer the one it was opened in.
// A line for a new shell waits for its first prompt this long: Git Bash drops
// the Enter of what is typed while it starts.
const FIRST_PROMPT_MS = 20000;
const FEATURES = ['passive-attach', 'size-events', 'live-cwd', 'foreground', 'yield', 'redraw', 'trimmed-screen'];
// Only on an administrator upteld (guard.js); what works without a grant.
const GUARD_OPS = ['unlock', 'grant', 'lock'];
const OPEN_OPS = new Set(['ls', 'stats', 'detach', 'resize', 'yield', ...GUARD_OPS]);
const OPS = ['ls', 'new', 'kill', 'attach', 'detach', 'resize', 'yield', 'redraw', 'input', 'screen', 'fg', 'log', 'stats', 'shutdown'];

// As much as the app ever shows (CAPTURE_MAX_SCROLLBACK in server.js). A full
// history of 5000 lines costs about 10 MB per terminal.
const DEFAULT_SCROLLBACK = 5000;
const AUTH_TIMEOUT_MS = 10000;
const KILL_WAIT_MS = 3000;
const KILL_FORCE_MS = 1000; // a program that ignores the hangup gets this long
const SOCKET_CHECK_MS = 5000;
// A client that stops reading must not make the daemon buffer output forever.
const MAX_CLIENT_BACKLOG = 64 * 1024 * 1024;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const PIECE = 4096; // characters given to a window's parser in one go
// How old the windows' folders may be in a reply to ls, and how long the reply
// waits for them. On Linux it is two small reads per window; elsewhere it
// starts a program, and the list is asked for every two seconds.
const CWD_FRESH_MS = process.platform === 'linux' ? 0 : 3000;
const CWD_WAIT_MS = 700;

// Sent before every snapshot: return the client terminal to a known state so a
// mode the previous window (or a previous attach) left on doesn't leak into
// this one. The snapshot then re-enables whatever this window has on.
const RESET = [
  '\x1b[?1049l', // main screen
  '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l', // mouse
  '\x1b[?2004l\x1b[?1004l\x1b[?1007l', // bracketed paste, focus, alt scroll
  '\x1b[?1l\x1b>', // cursor keys / keypad normal
  '\x1b[4l\x1b[?6l\x1b[?7h', // insert off, origin off, autowrap on
  '\x1b(B\x0f\x1b[?25h\x1b[0m\x1b[r', // plain charset, cursor visible, SGR reset, full scroll region
  '\x1b[H\x1b[2J\x1b[3J',
].join('');

const SESSION_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const clampInt = (v, lo, hi, dflt) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

// Remove a socket file nobody listens on. -> true when the path is free now.
// Two daemons can start at once and both find it dead; the loser must not
// remove the winner's new socket, so the check and the unlink run under a
// lock file (itself dropped when its owner is gone).
async function clearStaleSocket(file) {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); break; } catch (e) {
      if (e.code !== 'EEXIST' || i >= 40) return false;
      let owner = 0;
      let age = 0;
      try { owner = Number(fs.readFileSync(lock, 'utf8')); age = Date.now() - fs.statSync(lock).mtimeMs; } catch (_) { continue; }
      let alive = age < 1000; // just created, pid not written yet
      if (owner > 0) { try { process.kill(owner, 0); alive = true; } catch (err) { alive = err.code === 'EPERM'; } }
      if (!alive) { try { fs.unlinkSync(lock); } catch (_) { /* someone else did */ } }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    const dead = await new Promise((resolve) => {
      const s = net.connect(file);
      s.once('connect', () => { s.destroy(); resolve(false); });
      s.once('error', (e) => resolve(e.code === 'ECONNREFUSED' || e.code === 'ENOENT'));
    });
    if (!dead) return false;
    let st = null;
    try { st = fs.lstatSync(file); } catch (_) { return true; }
    if (!st.isSocket()) return false; // not ours to remove
    fs.unlinkSync(file);
    return true;
  } catch (_) {
    return false;
  } finally {
    try { fs.unlinkSync(lock); } catch (_) { /* gone */ }
  }
}

class UpteldError extends Error {
  constructor(message, code = 'EUPTELD') { super(message); this.code = code; }
}

// Environment for a pane. The daemon inherits whatever launched it; when that
// was a shell inside tmux or zellij (a dev server started from a terminal),
// those markers would leak into every pane and make apps believe they run
// under that multiplexer -- Claude Code then warns about tmux focus-events.
// The pane runs under upteld, not the parent's terminal, so drop them.
const PARENT_TERMINAL_VARS = ['TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
  'ZELLIJ', 'ZELLIJ_SESSION_NAME', 'ZELLIJ_PANE_ID', 'STY'];
function paneEnv(base, extra) {
  const env = { ...base };
  for (const k of PARENT_TERMINAL_VARS) delete env[k];
  return Object.assign(env, extra);
}

function defaultShell() {
  if (process.platform === 'win32') {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  return process.env.SHELL || '/bin/sh';
}

// A program's path, or null when there is nothing to run. On Unix the PTY
// forks first and only the child finds out, so a mistyped shell would report
// success and the window would be gone a moment later.
function findProgram(cmd, { cwd, env = process.env } = {}) {
  const runs = (f) => {
    try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch (_) { return false; }
  };
  if (cmd.includes('/')) return runs(path.resolve(cwd, cmd)) ? cmd : null;
  for (const d of String(env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':')) {
    const f = path.resolve(cwd, d || '.', cmd);
    if (runs(f)) return f;
  }
  return null;
}

class Upteld extends EventEmitter {
  constructor({ ns = P.DEFAULT_NS, stateDir = P.defaultStateDir(), scrollback = DEFAULT_SCROLLBACK, logFile, guard, guardIdleMs, openPipe, logFolders, promptCwd = process.platform === 'win32' } = {}) {
    super();
    // guard: passphrase file; this daemon is elevated and locks its windows.
    this.guard = guard ? new Guard({ file: guard, ...(guardIdleMs ? { idleMs: guardIdleMs } : {}) }) : null;
    // openPipe: let unelevated processes connect to an elevated daemon's pipe
    // (Windows denies them by default). The token and the guard still apply.
    this.openPipe = !!openPipe;
    // logFolders: for tests. It puts what the terminals print into the log.
    this.logFolders = !!logFolders;
    // promptCwd: learn a window's folder from its shell's prompt (cwd.js).
    this.promptCwd = promptCwd;
    this.cwdLook = null; // the look at the folders that is running
    this.cwdAt = 0;
    this.paths = P.paths({ ns, stateDir });
    this.ns = ns;
    this.scrollback = clampInt(scrollback, 0, 1000000, DEFAULT_SCROLLBACK);
    this.logFile = logFile === undefined ? this.paths.log : logFile;
    this.windows = new Map(); // "session:index" -> Window
    this.clients = new Set();
    this.clientSeq = 0;
    this.server = null;
    this.token = null;
    this.closing = false;
    // Loaded lazily so the protocol/auth layer can be unit-tested without them.
    this._pty = null;
    this._xterm = null;
  }

  log(...args) {
    if (!this.logFile) return;
    const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
    try {
      try {
        if (fs.statSync(this.logFile).size > LOG_MAX_BYTES) fs.renameSync(this.logFile, `${this.logFile}.1`);
      } catch (_) { /* no log yet */ }
      fs.appendFileSync(this.logFile, line);
    } catch (_) { /* logging must never take the daemon down */ }
  }

  // -> Promise<void>. Rejects with err.code === 'EADDRINUSE' if another
  // upteld already owns this namespace.
  start() {
    fs.mkdirSync(this.paths.stateDir, { recursive: true });
    this.token = P.ensureToken(this.paths.token);
    // It is the only thing between other processes and every terminal here.
    if (this.token.length < 32) return Promise.reject(new UpteldError(`token too short: ${this.paths.token}`, 'ETOKEN'));
    return this._claim(this.paths.pipe).catch((e) => {
      // A state folder on a filesystem without sockets.
      if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EINVAL', 'ENOSYS'].includes(e.code) || !this.paths.fallbackPipe) throw e;
      this.log('no socket possible at', this.paths.pipe, e.code);
      return this._claim(this.paths.fallbackPipe);
    }).then(() => {
      if (process.platform === 'win32') return;
      this.socketTimer = setInterval(() => this._checkSocket(), SOCKET_CHECK_MS);
      this.socketTimer.unref();
    });
  }

  // Listen on `pipe`, taking over a socket file whose daemon is dead.
  _claim(pipe) {
    this.pipe = pipe;
    return this._listen().catch(async (e) => {
      // A Unix socket outlives a daemon that crashed or was killed, and would
      // block every later start. (A Windows pipe goes with its process.)
      if (e.code !== 'EADDRINUSE' || process.platform === 'win32') throw e;
      if (!(await clearStaleSocket(pipe))) throw e;
      this.log('removed the socket a dead upteld left behind');
      return this._listen();
    });
  }

  _listen() {
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => this._onConnection(sock));
      server.once('error', reject);
      // Only this user may connect. The token protects the sessions anyway;
      // this keeps other local users from even reaching the handshake.
      const umask = process.platform === 'win32' ? null : process.umask(0o177);
      try { server.listen({ path: this.pipe, ...(this.openPipe ? { readableAll: true, writableAll: true } : {}) }); } finally { if (umask !== null) process.umask(umask); }
      server.once('listening', () => {
        server.off('error', reject);
        server.on('error', (e) => this.log('server error', e.code || e.message));
        this.server = server;
        this.log('listening', this.pipe, 'pid', process.pid, 'version', P.DAEMON_VERSION, 'script', __filename);
        resolve();
      });
    });
  }

  // The socket file can be removed under a running daemon (a cleaner, a
  // person). Nobody could reach these windows any more, and the next command
  // would start a second daemon without them: put it back.
  async _checkSocket() {
    if (this.closing || this.relisten) return;
    try { fs.lstatSync(this.pipe); return; } catch (e) { if (e.code !== 'ENOENT') return; }
    this.relisten = true;
    try {
      // Closing removes the file, so the old listener goes first. Its clients stay.
      const old = this.server;
      this.server = null;
      if (old) old.close();
      await this._listen();
      this.log('the socket file was gone; listening again');
    } catch (e) {
      this.log('listening again failed:', e.code || e.message);
    } finally {
      this.relisten = false;
    }
  }

  // Kill every window, drop every client, stop listening.
  async close() {
    if (this.closing) return;
    this.closing = true;
    clearInterval(this.socketTimer);
    const exits = [...this.windows.values()].map((w) => this._killWindow(w));
    await Promise.all(exits);
    for (const c of this.clients) c.sock.destroy();
    this.clients.clear();
    if (this.server) await new Promise((r) => this.server.close(() => r()));
    this.log('closed');
    this.emit('closed');
  }

  // --- windows -------------------------------------------------------------

  _deps() {
    if (!this._pty) {
      this._pty = require('node-pty');
      this._xterm = {
        Terminal: require('@xterm/headless').Terminal,
        SerializeAddon: require('@xterm/addon-serialize').SerializeAddon,
      };
    }
    return { pty: this._pty, ...this._xterm };
  }

  _nextIndex(session) {
    let i = 0;
    for (const w of this.windows.values()) if (w.session === session) i = Math.max(i, w.index + 1);
    return i;
  }

  createWindow(opts = {}) {
    const session = opts.session == null ? 'main' : String(opts.session);
    if (!SESSION_RE.test(session)) throw new UpteldError(`invalid session name: ${JSON.stringify(session)}`, 'EINVAL');
    const args = opts.args == null ? [] : opts.args;
    if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new UpteldError('args must be an array of strings', 'EINVAL');
    const cwd = opts.cwd ? String(opts.cwd) : os.homedir();
    let st;
    try { st = fs.statSync(cwd); } catch (_) { /* reported below */ }
    if (!st || !st.isDirectory()) throw new UpteldError(`no such directory: ${cwd}`, 'ENOENT');
    let cmd = opts.cmd ? String(opts.cmd) : defaultShell();
    const cols = clampInt(opts.cols, 2, 2000, 120);
    const rows = clampInt(opts.rows, 1, 1000, 30);
    const extraEnv = {};
    if (opts.env && typeof opts.env === 'object') {
      for (const [k, v] of Object.entries(opts.env)) if (typeof v === 'string') extraEnv[k] = v;
    }

    let run = { file: cmd, args };
    if (process.platform === 'win32') {
      run = windowsCommand(cmd, args);
      cmd = run.found;
    } else {
      const env = { ...process.env, ...extraEnv };
      let found = findProgram(cmd, { cwd, env });
      if (!found && !opts.cmd) { // $SHELL names a shell that isn't installed
        found = ['/bin/bash', '/bin/sh'].find((f) => findProgram(f, { cwd, env })) || null;
        if (found) this.log('no such shell:', cmd, 'using', found);
      }
      if (!found) throw new UpteldError(`no such program: ${cmd}`, 'ENOCMD');
      cmd = found;
      run.file = found;
    }

    let says = false; // its prompt reports itself
    if (this.promptCwd) {
      const hook = promptHook({ cmd: run.found || cmd, args: Array.isArray(run.args) ? run.args : [], base: { PROMPT: process.env.PROMPT, PROMPT_COMMAND: process.env.PROMPT_COMMAND, ...extraEnv } });
      if (Array.isArray(run.args)) run.args = hook.args;
      Object.assign(extraEnv, hook.env);
      says = Object.keys(hook.env).length > 0 || (Array.isArray(hook.args) && hook.args.includes(POWERSHELL_HOOK));
    }

    const { pty, Terminal, SerializeAddon } = this._deps();
    const index = this._nextIndex(session);
    const key = `${session}:${index}`;
    const conpty = windowsPty();
    const term = new Terminal({ cols, rows, scrollback: this.scrollback, allowProposedApi: true, ...(conpty && { windowsPty: conpty }) });
    if (!termLimits.guard(term)) this.log('xterm has changed inside: counts are not limited (public/term-limits.js)');
    const ser = new SerializeAddon();
    term.loadAddon(ser);
    let p;
    try {
      p = guardPty(pty.spawn(run.file, run.args, ptySpawnOpts({
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env: paneEnv(process.env, withOldNames({ ...extraEnv, UPTEL_WINDOW: key, UPTELD_NS: this.ns })),
      }, { shell: isShell(cmd, args) })));
    } catch (e) {
      term.dispose();
      throw new UpteldError(`spawn failed: ${e.message}`, 'ESPAWN');
    }

    const w = {
      key, session, index,
      name: opts.name ? String(opts.name) : path.basename(cmd).replace(/\.exe$/i, ''),
      cmd, args, cwd, pid: p.pid, pty: p, term, ser,
      modes: new ModeTracker(),
      partial: new PartialSequence(),
      scanner: new BelScanner(),
      bell: false, bells: 0, bytes: 0, title: '',
      created: Date.now(), lastOutput: Date.now(),
      clients: new Set(), activeClient: null,
      cols, rows,
      dead: false, exitCode: null, exitWaiters: [],
      says, promptWaiters: [],
      // Git Bash: see _type.
      losesKey: this.promptCwd && /^bash(?:\.exe)?$/i.test(path.basename(String(run.found || cmd))), resized: false,
      disposables: [],
      fg: new Foreground({ pid: p.pid, ...(this.consoleList && { list: this.consoleList }) }),
    };

    w.disposables.push(p.onData((d) => {
      w.bytes += d.length;
      w.lastOutput = Date.now();
      w.modes.feed(d);
      if (this.logFolders) this.log('folder', key, 'output', JSON.stringify(d.slice(-400)));
      // In pieces: xterm lets the other windows have a turn between two writes,
      // never within one.
      let at = 0;
      for (; d.length - at > PIECE; at += PIECE) term.write(d.slice(at, at + PIECE));
      term.write(at ? d.slice(at) : d, () => {
        w.partial.feed(d);
        const buf = Buffer.from(d, 'utf8');
        const n = w.scanner.feed(buf);
        if (n) {
          w.bells += n;
          if (!this._watched(w)) w.bell = true;
        }
        if (w.clients.size) {
          const f = P.dataFrame(buf);
          for (const c of w.clients) this._send(c, f);
        }
      });
    }));
    // The headless terminal answers queries only while nobody is attached; an
    // attached real terminal answers them itself (they pass through to it).
    const answer = (r) => { if (!w.clients.size && !w.dead) { try { p.write(r); } catch (_) { /* exited */ } } };
    w.disposables.push(term.onData(answer));
    w.disposables.push(term.onBinary(answer));
    w.disposables.push(term.onTitleChange((t) => { w.title = t; }));
    if (this.promptCwd) {
      for (const code of [7, 9]) {
        w.disposables.push(term.parser.registerOscHandler(code, (data) => {
          if (code === 9 && data.startsWith('9;')) { w.fg.prompted(); for (const r of w.promptWaiters.splice(0)) r(); }
          const dir = reportedCwd(code, data);
          if (this.logFolders) this.log('folder', key, `osc ${code}`, JSON.stringify(data), '->', dir);
          if (dir) followCwd(w, dir, { log: (...a) => this.log(...a), all: this.logFolders });
          return false; // others may use the sequence too
        }));
      }
    }
    w.disposables.push(p.onExit(({ exitCode }) => this._onExit(w, exitCode)));

    this.windows.set(key, w);
    this.log('new', key, 'pid', p.pid, cmd, args.join(' '));
    return w;
  }

  _onExit(w, exitCode) {
    if (w.dead) return;
    w.dead = true;
    w.exitCode = exitCode;
    this.windows.delete(w.key);
    this.log('exit', w.key, 'code', exitCode);
    // Flush pending output to attached clients before telling them it's over.
    w.term.write('', () => {
      for (const c of w.clients) {
        this._send(c, P.jsonFrame({ ev: 'exit', target: w.key, exitCode }));
        if (c.win === w) c.win = null;
      }
      w.clients.clear();
      w.activeClient = null;
      for (const d of w.disposables) { try { d.dispose(); } catch (_) { /* already gone */ } }
      w.disposables = [];
      try { w.term.dispose(); } catch (_) { /* already gone */ }
      releasePty(w.pty);
      for (const r of w.exitWaiters.splice(0)) r(true);
    });
  }

  _killWindow(w) {
    if (w.dead) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), KILL_WAIT_MS);
      const force = process.platform === 'win32' ? null : setTimeout(() => {
        this.log('kill', w.key, 'ignored the hangup; forcing');
        for (const pid of [-w.pid, w.pid]) { try { process.kill(pid, 'SIGKILL'); } catch (_) { /* gone */ } }
      }, KILL_FORCE_MS);
      w.exitWaiters.push((v) => { clearTimeout(timer); clearTimeout(force); resolve(v); });
      try { w.pty.kill(); } catch (e) { this.log('kill error', w.key, e.message); }
    });
  }

  _resizeWindow(w, cols, rows) {
    cols = clampInt(cols, 2, 2000, 0);
    rows = clampInt(rows, 1, 1000, 0);
    if (!cols || !rows || w.dead || (w.cols === cols && w.rows === rows)) return;
    w.cols = cols;
    w.rows = rows;
    w.resized = true;
    try { w.pty.resize(cols, rows); } catch (e) { this.log('resize error', w.key, e.message); }
    w.term.resize(cols, rows);
    trimAlternate(w.term);
    for (const c of w.clients) this._send(c, P.jsonFrame({ ev: 'size', target: w.key, cols, rows }));
  }

  // "session:index" (exact), "session:name", or "session" (its newest window).
  resolveTarget(target) {
    const t = String(target == null ? '' : target);
    if (this.windows.has(t)) return this.windows.get(t);
    const colon = t.indexOf(':');
    const session = colon < 0 ? t : t.slice(0, colon);
    const rest = colon < 0 ? null : t.slice(colon + 1);
    const mine = [...this.windows.values()].filter((w) => w.session === session).sort((a, b) => a.index - b.index);
    if (rest === null) return mine[mine.length - 1] || null;
    if (/^\d+$/.test(rest)) return null; // an index that is gone, not a window named "1"
    return mine.find((w) => w.name === rest) || null;
  }

  _get(target) {
    const w = this.resolveTarget(target);
    if (!w) throw new UpteldError(`no such window: ${target}`, 'ENOWIN');
    return w;
  }

  _describe(w) {
    const now = Date.now();
    return {
      target: w.key, session: w.session, index: w.index, name: w.name, title: w.title,
      pid: w.pid, cmd: w.cmd, cwd: w.cwd,
      bell: w.bell, bells: w.bells,
      clients: w.clients.size, cols: w.cols, rows: w.rows,
      created: w.created, lastOutput: w.lastOutput, idleMs: now - w.lastOutput, bytes: w.bytes,
      altScreen: w.term.buffer.active.type === 'alternate',
      fg: w.fg.known, // 'shell' at its prompt, 'program', or null: not known (foreground.js)
      mouse: w.term.modes.mouseTrackingMode,
      bracketedPaste: w.term.modes.bracketedPasteMode,
    };
  }

  // Look where the windows are now. Waits only so long: a slow answer comes
  // with the next list.
  async _refreshCwds() {
    if (!this.windows.size || Date.now() - this.cwdAt < CWD_FRESH_MS) return;
    if (!this.cwdLook) {
      const wins = [...this.windows.values()];
      this.cwdLook = liveCwds(wins.map((w) => w.pid)).then((dirs) => {
        for (const w of wins) { const d = dirs.get(w.pid); if (d && !w.dead) w.cwd = d; }
        this.cwdAt = Date.now();
      }).catch(() => { this.cwdAt = Date.now(); }).finally(() => { this.cwdLook = null; });
    }
    let timer;
    await Promise.race([this.cwdLook, new Promise((r) => { timer = setTimeout(r, CWD_WAIT_MS); })]);
    clearTimeout(timer);
  }

  list() {
    return [...this.windows.values()]
      .sort((a, b) => (a.session < b.session ? -1 : a.session > b.session ? 1 : a.index - b.index))
      .map((w) => this._describe(w));
  }

  _bufferText(w, all) {
    const b = w.term.buffer.active;
    const start = all ? 0 : b.baseY;
    const end = all ? b.length : b.baseY + w.term.rows;
    const out = [];
    for (let i = start; i < end; i++) {
      const l = b.getLine(i);
      out.push(l ? l.translateToString(true, 0, w.term.cols) : '');
    }
    return out;
  }

  // Is a person looking? A passive client is a mirror kept open in the
  // background (the tmux mirror attaches one to every window), so a bell still
  // latches with only those there -- until one of them types.
  _watched(w) {
    for (const c of w.clients) if (!c.passive) return true;
    return false;
  }

  // Resolve after every chunk written so far has been parsed.
  _flushed(w) {
    return new Promise((r) => w.term.write('', r));
  }

  // --- clients -------------------------------------------------------------

  _send(c, buf) {
    if (c.sock.destroyed) return;
    if (c.sock.writableLength > MAX_CLIENT_BACKLOG) {
      this.log('client', c.id, 'not reading; dropping');
      c.sock.destroy();
      return;
    }
    c.sock.write(buf);
  }

  _onConnection(sock) {
    const c = {
      id: ++this.clientSeq, sock, authed: false, clientNonce: null, serverNonce: null,
      win: null, cols: 80, rows: 24, lastActive: 0, utf8: new StringDecoder('utf8'),
    };
    this.clients.add(c);
    c.authTimer = setTimeout(() => { if (!c.authed) sock.destroy(); }, AUTH_TIMEOUT_MS);
    c.decoder = new P.Decoder((kind, msg) => this._onFrame(c, kind, msg), { maxFrame: P.MAX_FRAME_PREAUTH });
    sock.on('data', (chunk) => {
      try {
        c.decoder.push(chunk);
      } catch (e) {
        this.log('client', c.id, 'protocol error:', e.message);
        sock.destroy();
      }
    });
    sock.on('error', () => { /* close follows */ });
    sock.on('close', () => {
      clearTimeout(c.authTimer);
      this._detach(c);
      this.clients.delete(c);
    });
  }

  _onFrame(c, kind, msg) {
    if (!c.authed) return this._handshake(c, kind, msg);
    if (kind === 'data') return this._onInput(c, msg);
    this._onRequest(c, msg);
  }

  _handshake(c, kind, msg) {
    const fail = (why) => { this.log('client', c.id, 'auth failed:', why); c.sock.destroy(); };
    if (kind !== 'json') return fail('data before auth');
    if (!c.serverNonce) {
      if (msg.op !== 'hello' || typeof msg.nonce !== 'string' || !P.NONCE_RE.test(msg.nonce)) return fail('bad hello');
      if (!(Number(msg.protocol) >= P.MIN_PROTOCOL)) return fail(`client protocol ${msg.protocol} too old`);
      c.clientNonce = msg.nonce;
      c.serverNonce = P.newNonce();
      c.clientInfo = { protocol: msg.protocol, version: msg.version };
      c.sock.write(P.jsonFrame({ op: 'challenge', nonce: c.serverNonce, proof: P.serverProof(this.token, c.clientNonce, c.serverNonce) }));
      return;
    }
    if (msg.op !== 'auth' || !P.safeEqualHex(msg.proof, P.clientProof(this.token, c.clientNonce, c.serverNonce))) return fail('bad proof');
    c.authed = true;
    clearTimeout(c.authTimer);
    c.decoder.setMaxFrame(P.MAX_FRAME);
    c.sock.write(P.jsonFrame({
      op: 'welcome', protocol: P.PROTOCOL, minProtocol: P.MIN_PROTOCOL, version: P.DAEMON_VERSION,
      pid: process.pid, ns: this.ns, ops: this.guard ? [...OPS, ...GUARD_OPS] : OPS,
      features: this.guard ? [...FEATURES, 'guard'] : FEATURES,
    }));
  }

  _onInput(c, buf) {
    const w = c.win;
    if (!w || w.dead) return;
    if (this.guard && !this.guard.valid(c.grant)) { this._lockOut(c); return; }
    const report = !!buf.length && reportsOnly(buf.toString('latin1'));
    // Every attached terminal answers a query. The program asked once: a
    // second answer would reach it as typing.
    if (report && w.activeClient && w.activeClient !== c) return;
    // Typing makes this client the active one: its size wins (#132 decision).
    // What its terminal answers by itself is not typing (reports.js); an
    // empty frame is a client claiming the size without typing.
    if (!report) {
      c.lastActive = Date.now();
      if (w.activeClient !== c) {
        w.activeClient = c;
        this._resizeWindow(w, c.cols, c.rows);
      }
      c.passive = false; // someone is there now
      if (this.guard && buf.length) this.guard.touch(c.grant);
      w.bell = false;
    }
    const s = c.utf8.write(buf);
    if (s) { try { this._type(w, s); } catch (_) { /* exited */ } }
  }

  // Git Bash at its prompt acts on a resize only when the next key comes, and
  // often loses that key: a letter goes missing, or the start of a paste, and
  // the rest runs as something else. (Measured on Windows: 1 in 4, however
  // long after the resize.) So it gets one first that can be lost and does
  // nothing when it is not: Ctrl-@, which sets the mark. Only the prompt gets
  // it (its line editor is on, and no program was started), never a program.
  _type(w, data) {
    const first = w.resized && w.losesKey && w.fg.known === 'shell' && w.term.modes.bracketedPasteMode;
    w.resized = false;
    w.fg.typed(data);
    if (first) w.pty.write('\x00');
    w.pty.write(data);
  }

  async _firstPrompt(w) {
    const left = w.created + FIRST_PROMPT_MS - Date.now();
    if (!w.says || w.fg.prompts || w.dead || left <= 0) return;
    await new Promise((resolve) => { const t = setTimeout(resolve, left); w.promptWaiters.push(() => { clearTimeout(t); resolve(); }); });
    await new Promise((r) => setTimeout(r, 100)); // it is about to read
  }

  async _onRequest(c, m) {
    const reply = (o) => {
      if (m.id === undefined) return;
      this._send(c, P.jsonFrame({ re: m.op, id: m.id, ...o }));
    };
    try {
      const r = await this._dispatch(c, m);
      if (r !== undefined) reply(r);
    } catch (e) {
      if (!(e instanceof UpteldError)) this.log('op', m.op, 'failed:', e.stack || e.message);
      if (m.id === undefined) this.log('op', m.op, 'error (no id):', e.message);
      reply({ error: e.message, code: e.code || 'EUPTELD' });
    }
  }

  // Returns the reply body, or undefined when the op replies on its own.
  async _dispatch(c, m) {
    if (this.guard && !OPEN_OPS.has(m.op) && !this.guard.valid(c.grant)) {
      throw new UpteldError('administrator terminals are locked', 'ELOCKED');
    }
    switch (m.op) {
      case 'ls': {
        await this._refreshCwds();
        const windows = this.list();
        // Names and sizes only while locked: a title or path can say a lot.
        if (this.guard && !this.guard.valid(c.grant)) {
          return { locked: true, windows: windows.map((w) => ({ ...w, title: '', cwd: '', cmd: '' })) };
        }
        return { windows };
      }
      case 'new': {
        const w = this.createWindow(m);
        return { target: w.key, window: this._describe(w) };
      }
      case 'kill': {
        const w = this._get(m.target);
        const exited = await this._killWindow(w);
        return { target: w.key, exited };
      }
      case 'attach': return this._attach(c, this._get(m.target), m);
      case 'detach': this._detach(c); return {};
      // Still attached, but nobody is looking there now (a phone in a pocket,
      // a list over the terminal): the size goes to another client that has the
      // window open, if there is one. Typing or claiming takes it back.
      case 'yield': {
        const w = c.win;
        if (!w || w.activeClient !== c) return {};
        let best = null;
        for (const o of w.clients) if (o !== c && !o.passive && (!best || o.lastActive > best.lastActive)) best = o;
        if (!best) return {};
        c.passive = true;
        w.activeClient = best;
        this._resizeWindow(w, best.cols, best.rows);
        return {};
      }
      // The screen as it is, once more: for a client whose own copy was drawn at
      // another client's size. Changes nothing about who has the size.
      case 'redraw': {
        const w = c.win;
        if (!w) return {};
        w.term.write('', () => {
          if (w.dead || c.win !== w || !w.clients.has(c) || c.sock.destroyed) return;
          this._send(c, P.dataFrame(Buffer.from(RESET + snapshot(w.term, w.ser, { scrollback: 0, modes: w.modes.replay(), partial: w.partial.text }), 'utf8')));
        });
        return {};
      }
      case 'resize': {
        c.cols = clampInt(m.cols, 2, 2000, c.cols);
        c.rows = clampInt(m.rows, 1, 1000, c.rows);
        if (c.win && c.win.activeClient === c) this._resizeWindow(c.win, c.cols, c.rows);
        return {};
      }
      case 'input': {
        const w = this._get(m.target);
        if (typeof m.data !== 'string') throw new UpteldError('input data must be a string', 'EINVAL');
        if (m.line) await this._firstPrompt(w); // a whole command, not a key
        if (this.guard) this.guard.touch(c.grant);
        // appCursor: the same keys as a program in application cursor mode wants
        // them (arrows, Home, End). Only here is the mode known in time.
        const data = typeof m.appCursor === 'string' && w.term.modes.applicationCursorKeysMode ? m.appCursor : m.data;
        try { this._type(w, data); } catch (_) { throw new UpteldError(`window exited: ${w.key}`, 'ENOWIN'); }
        return { target: w.key };
      }
      case 'fg': {
        const w = this._get(m.target);
        await this._flushed(w);
        const fg = await w.fg.read();
        // run: which command that is, by the prompts so far.
        return { target: w.key, fg, ...(fg === 'program' && { pids: w.fg.pids, run: w.fg.prompts }) };
      }
      case 'screen': {
        const w = this._get(m.target);
        await this._flushed(w);
        if (w.dead) throw new UpteldError(`window exited: ${w.key}`, 'ENOWIN');
        const b = w.term.buffer.active;
        return {
          target: w.key, lines: this._bufferText(w, false), cursor: [b.cursorX, b.cursorY],
          cols: w.term.cols, rows: w.term.rows, altScreen: b.type === 'alternate',
        };
      }
      case 'log': {
        const w = this._get(m.target);
        await this._flushed(w);
        if (w.dead) throw new UpteldError(`window exited: ${w.key}`, 'ENOWIN');
        return { target: w.key, lines: this._bufferText(w, true) };
      }
      case 'stats': return {
        pid: process.pid, ppid: process.ppid, version: P.DAEMON_VERSION, protocol: P.PROTOCOL, ns: this.ns,
        uptime: process.uptime(), mem: process.memoryUsage(), windows: this.windows.size, clients: this.clients.size,
        handles: process.getActiveResourcesInfo().length,
        execPath: process.execPath, script: __filename, cwd: process.cwd(), scrollback: this.scrollback,
      };
      case 'shutdown': {
        if (m.ifIdle && this.windows.size) {
          throw new UpteldError(`${this.windows.size} window(s) still open`, 'EBUSY');
        }
        this.log('shutdown requested by client', c.id);
        // Reply first, then tear down (the reply must not race the socket close).
        if (m.id !== undefined) this._send(c, P.jsonFrame({ re: m.op, id: m.id, windows: this.windows.size }));
        setImmediate(() => this.close().then(() => this.emit('shutdown')));
        return undefined;
      }
      case 'unlock': case 'grant': case 'lock': if (this.guard) return this._guardOp(c, m); // falls through
      default: throw new UpteldError(`unknown op: ${m.op}`, 'EBADOP');
    }
  }

  async _guardOp(c, m) {
    if (m.op === 'unlock') {
      try { c.grant = await this.guard.unlock(m.passphrase); } catch (e) {
        this.log('client', c.id, 'unlock refused:', e.code);
        throw new UpteldError(e.message, e.code);
      }
      this.log('client', c.id, 'unlocked');
      this._watchLock();
      return { grant: c.grant, idleMs: this.guard.idleMs };
    }
    if (m.op === 'grant') { // another connection of the same unlocked client
      if (!this.guard.valid(m.grant)) throw new UpteldError('administrator terminals are locked', 'ELOCKED');
      c.grant = m.grant;
      return {};
    }
    this.guard.lock();
    this.log('client', c.id, 'locked');
    this._enforceLock();
    return {};
  }

  // Cut off the clients whose grant ended.
  _enforceLock() {
    for (const c of this.clients) if (c.grant && !this.guard.valid(c.grant)) this._lockOut(c);
  }

  _lockOut(c) {
    c.grant = null;
    this._detach(c);
    this._send(c, P.jsonFrame({ ev: 'locked' }));
  }

  _watchLock() {
    if (this.lockTimer) return;
    this.lockTimer = setInterval(() => {
      this._enforceLock();
      if (this.guard.locked) { clearInterval(this.lockTimer); this.lockTimer = null; }
    }, Math.min(5000, this.guard.idleMs));
    this.lockTimer.unref();
  }

  _attach(c, w, m) {
    this._detach(c);
    c.cols = clampInt(m.cols, 2, 2000, c.cols);
    c.rows = clampInt(m.rows, 1, 1000, c.rows);
    c.lastActive = Date.now();
    c.win = w;
    c.passive = !!m.passive;
    // A passive attach only watches: the size stays with whoever has it. With
    // nobody else there it takes the size like any other client.
    if (!m.passive || !w.activeClient) {
      w.activeClient = c;
      this._resizeWindow(w, c.cols, c.rows);
    }
    if (!c.passive) w.bell = false;
    return new Promise((resolve, reject) => {
      // Join the broadcast set inside a write callback: every chunk whose
      // callback ran earlier is in the snapshot, every later one is streamed.
      w.term.write('', () => {
        if (w.dead) return reject(new UpteldError(`window exited: ${w.key}`, 'ENOWIN'));
        if (c.win !== w || c.sock.destroyed) return reject(new UpteldError('attach superseded', 'ESUPERSEDED'));
        // Reply before the snapshot so the client knows the attach succeeded
        // before the first data frame arrives.
        if (m.id !== undefined) {
          this._send(c, P.jsonFrame({ re: 'attach', id: m.id, target: w.key, name: w.name, cols: w.cols, rows: w.rows }));
        }
        // m.scrollback (optional): lines of history to include, so a client
        // that keeps its own scrollback (the browser, #134) can scroll back
        // past the screen it attached to. The CLI asks for none.
        const sb = clampInt(m.scrollback, 0, this.scrollback, 0);
        const snap = RESET + snapshot(w.term, w.ser, { scrollback: sb, modes: w.modes.replay(), partial: w.partial.text });
        this._send(c, P.dataFrame(Buffer.from(snap, 'utf8')));
        w.clients.add(c);
        resolve(undefined);
      });
    });
  }

  _detach(c) {
    const w = c.win;
    if (!w) return;
    c.win = null;
    w.clients.delete(c);
    if (w.activeClient === c) {
      // Fall back to the most recently active remaining client.
      let best = null;
      for (const o of w.clients) if (!best || o.lastActive > best.lastActive) best = o;
      w.activeClient = best;
      if (best) this._resizeWindow(w, best.cols, best.rows);
    }
  }
}

module.exports = { Upteld, UpteldError, OPS, FEATURES, RESET, releasePty, paneEnv, clearStaleSocket, findProgram };
