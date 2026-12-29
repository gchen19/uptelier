// HearthdBackend: the TerminalBackend (#87) on hearthd, Hearthbay's own
// session daemon (#132, #134). Selected with HEARTHBAY_ENGINE=native.
//
// hearthd (lib/hearthd/) owns one ConPTY plus one headless xterm per window
// and passes the application's byte stream straight through to attached
// clients. It does not render a grid of its own for them: the browser's xterm
// sees the app's real modes (alt screen, mouse reporting, bracketed paste) and
// builds its own scrollback.
//
// Model mapping. hearthd already speaks Hearthbay's shape:
//
//   tmux window          -> hearthd window, target "session:index"
//   window_bell_flag     -> ls().bell: set by a BEL while no client is
//                           attached, cleared on attach (clear-on-view)
//   window_activity      -> ls().idleMs (time since the window's last output)
//   pane_current_path    -> ls().cwd, the folder the window is in now
//                           (hearthd/cwd.js; with an older daemon see _ls)
//   send-keys / paste    -> input(target, bytes) on a shared control connection
//   attach-session       -> one client connection per attached view, wrapped
//                           in a pty-shaped object (spawnAttach)
//   copy-mode            -> nothing: the browser terminal owns scrollback
//
// Connections. All requests (ls, new, kill, input, screen, log) share one
// control connection with request ids (lib/hearthd/client.js matches replies
// by id). Attach is one per connection, so each spawnAttach opens its own.
// Reads never autostart the daemon: a dashboard poll against a host with no
// hearthd should list nothing, not start one. Creating a window does.

const path = require('path');
const { EventEmitter } = require('events');
const { StringDecoder } = require('string_decoder');

const { TerminalBackend, RUNNING_THRESHOLD_MS } = require('./terminal-backend');
const { pasteText } = require('../public/term-limits');
const { AltTracker } = require('./pane-state');
const { liveCwds } = require('./hearthd/cwd');

// How long a window list stays fresh for the synchronous readers (listPanes,
// windowStartDir, the bell adapter). The bell adapter refreshes it on this
// cadence while started.
const SNAPSHOT_REFRESH_MS = 2000;

// Lines of history sent with the attach snapshot, so a freshly attached
// browser can scroll back past the visible screen (the browser owns
// scrollback on this engine). Ignored by a daemon that predates the option.
const DEFAULT_ATTACH_SCROLLBACK = 1000;

// The same, for a view that keeps falling behind: less to catch up with. And
// for one that only missed the middle of a big dump: all that the page keeps.
const BEHIND_SCROLLBACK = 200;
const QUICK_SCROLLBACK = 5000;

// A CR on the heels of a bracketed paste is coalesced into the paste by TUI
// apps (Claude inserts a newline instead of submitting); hence the pause.
const SUBMIT_DELAY_MS = 250;
// And it counts from when the app has read the paste. Windows hands that over
// key by key: 16 ms per 1,000 characters, measured on a quiet computer, so from
// 16 KB on the Enter came right behind it (#200). Twice that, for a busy one.
const READ_MS_PER_CHAR = process.platform === 'win32' ? 0.032 : 0;

// ---- keys -----------------------------------------------------------------

// tmux key names -> the bytes an xterm sends for them.
const KEYS = {
  Enter: '\r', Escape: '\x1b', Tab: '\t', BTab: '\x1b[Z', Space: ' ',
  BSpace: '\x7f', Backspace: '\x7f',
  Up: '\x1b[A', Down: '\x1b[B', Right: '\x1b[C', Left: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F',
  IC: '\x1b[2~', Insert: '\x1b[2~', DC: '\x1b[3~', Delete: '\x1b[3~',
  PageUp: '\x1b[5~', PPage: '\x1b[5~', PageDown: '\x1b[6~', NPage: '\x1b[6~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS',
  F5: '\x1b[15~', F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~',
  F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
};

// Keys whose modified form is CSI 1;<mod><final> (cursor keys, Home/End, F1-F4).
const CSI_FINAL = { Up: 'A', Down: 'B', Right: 'C', Left: 'D', Home: 'H', End: 'F', F1: 'P', F2: 'Q', F3: 'R', F4: 'S' };

// The same with application cursor keys on (full-screen curses programs):
// the plain arrows, Home and End change, their modified forms don't.
const appKeyBytes = (token) => {
  const b = keyBytes(token);
  return /^\x1b\[[ABCDHF]$/.test(b) && KEYS[token] ? `\x1bO${b[2]}` : b;
};

// Bytes for one tmux send-keys token: a named key, a C-/M-/S- chord, or (like
// tmux, for a token that is not a key) the token's text typed literally.
function keyBytes(token) {
  const s = String(token);
  if (KEYS[s] !== undefined) return KEYS[s];
  let rest = s;
  let ctrl = false; let meta = false; let shift = false;
  for (;;) {
    if (rest.length > 2 && rest.startsWith('C-')) { ctrl = true; rest = rest.slice(2); }
    else if (rest.length > 2 && rest.startsWith('M-')) { meta = true; rest = rest.slice(2); }
    else if (rest.length > 2 && rest.startsWith('S-')) { shift = true; rest = rest.slice(2); }
    else break;
  }
  if (!ctrl && !meta && !shift) return s; // not a key: literal text
  let out;
  if (rest.length === 1) {
    let ch = shift ? rest.toUpperCase() : rest;
    if (ctrl) {
      const c = ch.toUpperCase();
      if (c >= '@' && c <= '_') ch = String.fromCharCode(c.charCodeAt(0) & 0x1f);
      else if (c === ' ') ch = '\x00';
      else if (c === '?') ch = '\x7f';
    }
    out = ch;
  } else if (KEYS[rest] !== undefined) {
    const mod = 1 + (shift ? 1 : 0) + (meta ? 2 : 0) + (ctrl ? 4 : 0);
    if (rest === 'Tab' && shift && !ctrl) {
      out = '\x1b[Z';
      return meta ? `\x1b${out}` : out;
    }
    if (CSI_FINAL[rest]) return `\x1b[1;${mod}${CSI_FINAL[rest]}`;
    const tilde = /^\x1b\[(\d+)~$/.exec(KEYS[rest]);
    if (tilde) return `\x1b[${tilde[1]};${mod}~`;
    out = KEYS[rest]; // Enter, Escape, Tab, Space, BSpace: no modified form
    if (ctrl && rest === 'Space') out = '\x00';
    if (ctrl && (rest === 'BSpace' || rest === 'Backspace')) out = '\x08';
  } else {
    return s; // "C-foo": not a key tmux knows, so tmux would type it
  }
  return meta ? `\x1b${out}` : out;
}

// ---- shell ----------------------------------------------------------------

// The program each new window runs: HEARTHBAY_HEARTHD_SHELL, else PowerShell
// on Windows and the daemon's default ($SHELL) elsewhere. HEARTHBAY_ZELLIJ_SHELL
// is still read as an undocumented legacy fallback: .env files written for the
// removed Zellij engine set it, and those hosts should keep their pane shell.
// Bare names are resolved on PATH by the daemon.
function shellSpec(env = process.env, platform = process.platform) {
  const raw = (env.HEARTHBAY_HEARTHD_SHELL || env.HEARTHBAY_ZELLIJ_SHELL || '').replace(/"/g, '').trim();
  if (!raw) {
    if (platform !== 'win32') return { cmd: undefined, args: [] }; // daemon default ($SHELL)
    return { cmd: 'powershell.exe', args: ['-NoLogo'] };
  }
  const base = path.win32.basename(raw).toLowerCase().replace(/\.exe$/, '');
  const args = (base === 'powershell' || base === 'pwsh') ? ['-NoLogo'] : [];
  return { cmd: raw, args };
}

// A window's id for its whole life. From what every daemon version reports: a
// pid can come back and so can an index, but not with the same start time.
const uidOf = (w) => (w && w.created ? `h${Number(w.created).toString(36)}-${w.pid}` : null);

// The daemon's target rules, for the reads that need a window's metadata:
// exact "session:index", else "session:name", else "session" = newest window.
// A number is always an index: once window 1 is gone, "s:1" must not find a
// terminal that is merely named "1".
function findWindow(windows, target) {
  const t = String(target);
  const exact = windows.find((w) => w.target === t);
  if (exact) return exact;
  const colon = t.indexOf(':');
  const session = colon < 0 ? t : t.slice(0, colon);
  const mine = windows.filter((w) => w.session === session).sort((a, b) => a.index - b.index);
  if (colon < 0) return mine[mine.length - 1] || null;
  const rest = t.slice(colon + 1);
  if (/^\d+$/.test(rest)) return null;
  return mine.find((w) => w.name === rest) || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How long a program gets to notice one size before the next (_repaint).
const REPAINT_MS = 120;

// ---- attach ---------------------------------------------------------------

// What spawnAttach returns: the slice of node-pty's IPty that native-term.js
// uses (onData/onExit/write/resize/kill, string data), over its own hearthd
// client connection.
class HearthdAttachPty {
  constructor(backend, target, { cols, rows }) {
    this.pid = 0;
    this.target = target;
    this.cols = cols;
    this.rows = rows;
    this._backend = backend;
    this._ev = new EventEmitter();
    this._utf8 = new StringDecoder('utf8');
    this._client = null;
    this._attached = false;
    this._queue = [];
    this._exited = false;
    this._killed = false;
    this._gone = false;
    this._paused = false;
    this._resumedAt = 0;
    this._claim = false; // resized while not attached: take the size once back
    this._alt = new AltTracker();
    this._window = null; // this window's entry in ls()
    this._start();
  }

  _start(opts) {
    const turn = this._turn = {}; // pause() ends it, whatever it is waiting for
    this._open(turn, opts).catch((e) => { if (this._turn === turn) this._fail(e); });
  }

  onData(cb) { this._ev.on('data', cb); return { dispose: () => this._ev.off('data', cb) }; }

  onExit(cb) { this._ev.on('exit', cb); return { dispose: () => this._ev.off('exit', cb) }; }

  // The window's real size: once on attach, then whenever it changes. It is
  // not always this client's own size (another client can own it).
  onSize(cb) { this._ev.on('size', cb); return { dispose: () => this._ev.off('size', cb) }; }

  async _open(turn, { scrollback = this._backend.attachScrollback, passive = false } = {}) {
    const c = await this._backend._connect({ autostart: false });
    if (this._killed || this._turn !== turn) { c.close(); return; }
    this._client = c;
    this._utf8 = new StringDecoder('utf8');
    const mine = (fn) => (m) => { if (this._client === c) fn(m); };
    let old = !passive && typeof c.has === 'function' && !c.has('trimmed-screen');
    let shorter = 0; // rows it gets only to repaint: not a size to tell anyone
    c.on('data', mine((buf) => {
      const s = this._utf8.write(buf);
      if (!s) return;
      this._alt.feed(s);
      this._ev.emit('data', s);
      if (!old) return;
      old = false;
      if (this._alt.alt && this.rows > 2) { shorter = this.rows - 1; this._repaint(c, shorter); }
    }));
    c.on('size', mine((m) => {
      if (!m || m.target !== this.target) return;
      if (shorter && m.rows === shorter) { shorter = 0; return; }
      this._ev.emit('size', { cols: m.cols, rows: m.rows });
    }));
    c.on('exit', mine((m) => { this._gone = true; this._exit(m && Number.isInteger(m.exitCode) ? m.exitCode : 0); }));
    c.on('close', mine(() => this._exit(this._killed ? 0 : 1)));
    // An administrator window whose passphrase timed out (hearthd/guard.js).
    c.on('locked', mine(() => { this._ev.emit('data', '\r\n[locked]\r\n'); this._exit(0); }));
    // Back after a pause: the window can have ended, and its index be another's.
    if (!await this._same(() => c.ls())) throw Object.assign(new Error(`no such window: ${this.target}`), { code: 'ENOWIN' });
    if (this._turn !== turn) return;
    const r = await c.attach(this.target, {
      cols: this.cols, rows: this.rows, scrollback, ...(passive && c.has('passive-attach') ? { passive: true } : {}),
    });
    if (this._turn !== turn) return;
    if (r && r.target) this.target = r.target;
    this._attached = true;
    if (r && r.cols && r.rows) this._ev.emit('size', { cols: r.cols, rows: r.rows });
    for (const d of this._queue.splice(0)) c.write(d);
    // A resize that arrived while the attach was in flight.
    if (passive ? this._claim : r && (r.cols !== this.cols || r.rows !== this.rows)) this._sendSize();
    this._claim = false;
  }

  _fail(e) {
    if (this._exited) return;
    // No daemon means no windows either.
    this._gone = !!e && (e.code === 'ENOWIN' || e.code === 'ENOTRUNNING');
    if (!this._killed) this._ev.emit('data', `\r\n[hearthd: ${e && e.message ? e.message : e}]\r\n`);
    this._exit(1);
  }

  // A reader that can't keep up. Leave the window, so nothing piles up in the
  // daemon or here, and attach again when it has caught up: the snapshot then
  // is the screen as it is, in place of the output in between.
  pause() {
    if (this._exited || this._paused) return;
    this._paused = true;
    this._attached = false;
    this._turn = null;
    const c = this._client;
    this._client = null;
    if (c) c.close();
  }

  // quick: the reader had caught up in no time.
  resume({ quick = false } = {}) {
    if (this._exited || !this._paused) return;
    this._paused = false;
    const again = Date.now() - this._resumedAt < 10000;
    this._resumedAt = Date.now();
    // Passive: coming back must not take the size from whoever has it. The
    // bridge claims it again when it is this view's.
    const lines = this._backend.attachScrollback;
    let scrollback = lines;
    if (again && !quick) scrollback = Math.min(BEHIND_SCROLLBACK, lines);
    if (quick && !again && lines) scrollback = Math.max(QUICK_SCROLLBACK, lines);
    this._start({ passive: true, scrollback });
  }

  // Is what has this index still the window this view was opened on? As far as
  // is known: nothing is asked before paneFacts() has seen it.
  async _same(ls) {
    if (!this._window) return true;
    return uidOf(findWindow(await ls(), this.target)) === uidOf(this._window);
  }

  // Did the window end (rather than the connection)?
  windowGone() { return this._gone; }

  // For pane-state.js.
  async paneFacts() {
    if (!this._window) {
      const w = findWindow(await this._backend._ls(), this.target);
      if (!w || this._exited) return null;
      this._window = w;
    }
    return { alt: this._alt.alt, copyMode: false, pid: this._window.pid, uid: uidOf(this._window), ...await this._backend._fg(this.target) };
  }

  _exit(exitCode) {
    if (this._exited) return;
    this._exited = true;
    // Its connection has no other use, and would stay open here and in the daemon.
    const c = this._client;
    this._client = null;
    if (c) c.close();
    this._ev.emit('exit', { exitCode, signal: undefined });
  }

  write(data) {
    if (this._exited) return;
    const s = String(data);
    if (this._attached) this._client.write(s);
    else if (this._paused) { // Ctrl-C must get through
      this._same(() => this._backend._ls()).then((same) => same && this._backend._input(this.target, s)).catch(() => {});
    }
    else this._queue.push(s);
  }

  // Report this view's size AND make this client the window's size owner.
  // hearthd applies a resize only from its owner (the client that attached or
  // typed last). native-term.js decides who wins (#136: every attach PTY of a
  // window is resized to the most recently active client's size), so a resize
  // arriving here is that decision and must take effect even when this client
  // is not hearthd's current owner; an empty data frame is how a client claims
  // ownership without typing anything (the daemon treats it as input activity
  // and writes nothing to the window).
  resize(cols, rows) {
    if (this._exited) return;
    this.cols = cols;
    this.rows = rows;
    if (this._attached) this._sendSize();
    else this._claim = true;
  }

  // Nobody is looking at this view: a client the bridge doesn't know (a `hearth
  // attach` at the desk) gets its own size back.
  yieldSize() { if (this._attached && !this._exited) this._client.yieldSize(); }

  // A daemon from before trimmed-screen (it runs until `hearth upgrade`) keeps
  // what a program drew at a wider size and sends it along with the screen: an
  // agent's input box arrives in pieces. Programs on the alternate screen draw
  // it all again at a new size, so give it one for a moment.
  _repaint(c, rows) {
    c.resize(this.cols, rows);
    setTimeout(() => { if (this._client === c && this._attached) this._sendSize(); }, REPAINT_MS);
  }

  _sendSize() {
    this._client.resize(this.cols, this.rows);
    this._client.write(Buffer.alloc(0));
  }

  kill() {
    if (this._killed) return;
    this._killed = true;
    if (this._client) this._client.close();
    this._turn = null;
    // node-pty reports the exit of a killed PTY asynchronously; so do we.
    setImmediate(() => this._exit(0));
  }
}

// ---- backend --------------------------------------------------------------

class HearthdBackend extends TerminalBackend {
  // opts (all optional; tests inject `connect`):
  //   connect(opts) -> Promise<HearthdClient>   default lib/hearthd/client.connect
  //   ns, stateDir, autostart, shell {cmd,args}, attachScrollback
  constructor(opts = {}) {
    super();
    this.connectImpl = opts.connect || require('./hearthd/client').connect;
    // Namespace: lets a staging server run its own daemon next to production's
    // (one pipe per namespace). HEARTHD_NS is what the `hearth` CLI reads, so
    // setting that one makes the server and the CLI agree by default.
    this.ns = opts.ns || process.env.HEARTHBAY_HEARTHD_NS || process.env.HEARTHD_NS || undefined;
    this.stateDir = opts.stateDir || undefined; // client default: $HEARTHD_STATE_DIR or ~/.hearthbay
    this.autostart = opts.autostart !== undefined ? opts.autostart : process.env.HEARTHD_NO_AUTOSTART !== '1';
    this.shell = opts.shell || shellSpec();
    const sb = opts.attachScrollback !== undefined
      ? opts.attachScrollback
      : parseInt(process.env.HEARTHBAY_HEARTHD_ATTACH_SCROLLBACK, 10);
    // Tests hand in a daemon whose pids are made up.
    this.lookupCwd = opts.lookupCwd || (opts.connect ? null : liveCwds);
    this.cwdAt = 0;
    this.attachScrollback = Number.isFinite(sb) && sb >= 0 ? sb : DEFAULT_ATTACH_SCROLLBACK;

    this.client = null;      // the shared control connection
    this._connecting = new Map(); // autostart flag -> in-flight connect
    this._lsInFlight = null;
    this.snapshot = { at: 0, windows: [] }; // last ls(), for the sync readers
    this.sessions = [];
    // "session:name" -> exact target of the window we last created under that
    // name. server.js types the launch command into `session:name` right after
    // creating it, and names repeat ("new"); hearthd resolves a name to its
    // FIRST match, which would be the wrong window.
    this.pastes = new Map();  // target -> its last paste
    this.readMsPerChar = opts.readMsPerChar !== undefined ? opts.readMsPerChar : READ_MS_PER_CHAR;
    this.created = new Map();
    // Targets an old client put in "copy mode" (see enterCopyMode).
    this.scrolling = new Set();
    this.bells = null;
  }

  // Pass-through engine: the browser's xterm keeps the scrollback, so the
  // client scrolls locally instead of asking for engine copy-mode.
  get localScrollback() { return true; }

  _connect({ autostart } = {}) {
    return this.connectImpl({ ns: this.ns, stateDir: this.stateDir, autostart });
  }

  // The shared control connection. With autostart=false a missing daemon
  // rejects with ENOTRUNNING instead of being launched.
  async _ctl(autostart = false) {
    if (this.client && !this.client.closed) return this.client;
    const key = !!autostart;
    let p = this._connecting.get(key);
    if (!p) {
      p = this._connect({ autostart: key }).then((c) => {
        if (this.client && !this.client.closed) { c.close(); return this.client; }
        this.client = c;
        c.on('close', () => { if (this.client === c) this.client = null; });
        return c;
      });
      this._connecting.set(key, p);
      const clear = () => { if (this._connecting.get(key) === p) this._connecting.delete(key); };
      p.then(clear, clear);
    }
    return p;
  }

  // Run fn(client) on the control connection; one retry if it dropped (a
  // daemon restart between two requests). Only window creation autostarts:
  // every other op needs an existing window, which a fresh daemon won't have.
  async _call(fn, { autostart = false } = {}) {
    const c = await this._ctl(autostart);
    try {
      return await fn(c);
    } catch (e) {
      if (e.code !== 'ECLOSED') throw e;
      return fn(await this._ctl(autostart));
    }
  }

  // Whether the running daemon announced an ability (daemon.js FEATURES).
  // null when there is no daemon to ask (none started yet).
  async hasFeature(feature) {
    try { return (await this._ctl(false)).has(feature); } catch (_) { return null; }
  }

  async _ls() {
    if (!this._lsInFlight) {
      this._lsInFlight = this._call(async (c) => this._followed(await c.ls(), c))
        .catch((e) => {
          if (e.code === 'ENOTRUNNING' || e.code === 'ECLOSED') return [];
          throw e;
        })
        .then((windows) => {
          this.snapshot = { at: Date.now(), windows };
          const live = new Set(windows.map((w) => w.target));
          for (const [k, t] of this.created) if (!live.has(t)) this.created.delete(k);
          return windows;
        })
        .finally(() => { this._lsInFlight = null; });
    }
    return this._lsInFlight;
  }

  // hearthd outlives updates of the server, and one from before 'live-cwd'
  // reports the folder each window was opened in. Then look from here.
  async _followed(windows, client) {
    if (!this.lookupCwd || !windows.length || client.has('live-cwd')) return windows;
    // On macOS this starts a program; the list is asked for all the time.
    if (process.platform !== 'linux' && Date.now() - this.cwdAt < 3000 && this.dirs) {
      return windows.map((w) => ({ ...w, cwd: this.dirs.get(w.pid) || w.cwd }));
    }
    try {
      this.dirs = await this.lookupCwd(windows.filter((w) => w.cwd).map((w) => w.pid)); // no cwd: a locked one
      this.cwdAt = Date.now();
      return windows.map((w) => ({ ...w, cwd: this.dirs.get(w.pid) || w.cwd }));
    } catch (_) { return windows; }
  }

  _target(target) {
    const t = String(target);
    if (/:\d+$/.test(t)) return t; // an index, even when a window is named like it
    return this.created.get(t) || t;
  }

  _input(target, data, appCursor, line) {
    const o = { ...(appCursor !== undefined && appCursor !== data && { appCursor }), ...(line && { line }) };
    return this._call((c) => (Object.keys(o).length ? c.input(this._target(target), data, o) : c.input(this._target(target), data)));
  }

  // ---- listing --------------------------------------------------------------

  async listWindows(sessions) {
    this.sessions = sessions;
    let windows;
    try {
      windows = await this._ls();
    } catch (e) {
      // Like tmux with no server: nothing to list. Say why once per kind of
      // failure (a stale token is EAUTH, an old daemon EVERSION, ...).
      const why = e.code || e.message;
      if (this._lastLsError !== why) {
        this._lastLsError = why;
        console.warn(`hearthd: listing windows failed: ${e.message}`);
      }
      return [];
    }
    this._lastLsError = null;
    return windows.filter((w) => sessions.includes(w.session)).map((w) => this._toWindow(w));
  }

  _toWindow(w) {
    const now = Date.now();
    const idle = Number.isFinite(w.idleMs) ? w.idleMs : Infinity;
    return {
      session: w.session,
      index: w.index,
      name: w.name,
      uid: uidOf(w),
      hasBell: !!w.bell,
      atPrompt: w.fg === 'shell',
      isRunning: idle < RUNNING_THRESHOLD_MS,
      path: w.cwd || '',
      termTitle: w.title || '',
      // Seconds, matching tmux's window_activity.
      lastActivity: Number.isFinite(idle) ? Math.floor((now - idle) / 1000) : 0,
    };
  }

  async hasSession(session) {
    try {
      return (await this._ls()).some((w) => w.session === session);
    } catch (_) {
      return false;
    }
  }

  // ---- create / kill --------------------------------------------------------

  async _create(session, { name, cwd, env, shell } = {}) {
    const sh = shell && shell.cmd ? shell : this.shell; // the user's pick, else the default
    const opts = { session, name, cwd, args: sh.args || [] };
    if (env && typeof env === 'object') opts.env = env; // extra pane environment
    if (sh.cmd) opts.cmd = sh.cmd;
    const create = () => this._call((c) => c.newWindow(opts), { autostart: this.autostart });
    let r;
    try { r = await create(); } catch (e) {
      // The configured shell is missing: the system's own is better than none.
      if (e.code !== 'ENOCMD' || sh !== this.shell || !sh.cmd) throw e;
      console.warn(`hearthd: ${e.message} (HEARTHBAY_HEARTHD_SHELL); using the default shell`);
      delete opts.cmd;
      opts.args = [];
      r = await create();
    }
    if (name) this.created.set(`${session}:${name}`, r.target);
    if (r.window) {
      this.snapshot = { at: this.snapshot.at, windows: this.snapshot.windows.concat(r.window) };
    }
    return { index: r.window ? r.window.index : Number(r.target.slice(r.target.lastIndexOf(':') + 1)), paneId: null, target: r.target };
  }

  newSession(session, opts) { return this._create(session, opts); }

  newWindow(session, opts) { return this._create(session, opts); }

  async killWindow(session, index) {
    const target = `${session}:${index}`;
    const r = await this._call((c) => c.kill(target));
    if (r && r.exited === false) throw new Error(`${target} did not exit`);
    for (const [k, t] of this.created) if (t === target) this.created.delete(k);
    this.scrolling.delete(target);
    this.snapshot = { at: this.snapshot.at, windows: this.snapshot.windows.filter((w) => w.target !== target) };
  }

  async paneCwd(session, index) {
    const w = findWindow(await this._ls(), `${session}:${index}`);
    if (!w || !w.cwd) throw new Error('No working directory');
    return w.cwd;
  }

  // ---- input ----------------------------------------------------------------

  sendKeys(target, ...keys) {
    const t = String(target);
    let bytes = '';
    let app = '';
    for (const key of keys) {
      // An old client's copy-mode gestures (see enterCopyMode): their paging
      // keys and the Escape that "leaves copy mode" must not reach the app,
      // where an Escape would interrupt an agent.
      if (this.scrolling.has(t) && (key === 'PageUp' || key === 'PageDown' || key === 'Escape')) continue;
      bytes += keyBytes(key);
      app += appKeyBytes(key);
    }
    return bytes ? this._input(t, bytes, app, keys.length > 1 && keys[keys.length - 1] === 'Enter').catch(() => {}) : Promise.resolve();
  }

  sendLiteral(target, text, cb) {
    return this._input(target, String(text)).then(() => { if (cb) cb(null); }, (e) => { if (cb) cb(e); });
  }

  sendChord(target, tokens) {
    const bytes = tokens.map(keyBytes).join('');
    return bytes ? this._input(target, bytes, tokens.map(appKeyBytes).join('')).catch(() => {}) : Promise.resolve();
  }

  // No copy mode on a pass-through engine: the browser's xterm holds the
  // scrollback, and a current client scrolls it locally (it reads
  // localScrollback from /api/hostname). These stay no-ops toward the window;
  // the only state is a guard so a stale client's copy-mode sequence (enter,
  // PageUp/PageDown, then Escape + cancel to leave) sends nothing to the app.
  enterCopyMode(target) {
    this.scrolling.add(String(target));
  }

  sendCopyCommand(target, ...args) {
    if (args.includes('cancel')) this.scrolling.delete(String(target));
  }

  // The visible screen with its cursor, for status detection.
  async screenState(session, index) {
    const r = await this._call((c) => c.screen(`${session}:${index}`));
    const cur = Array.isArray(r.cursor) ? r.cursor : [];
    return { lines: r.lines || [], cursorCol: cur[0], cursorRow: cur[1], alt: !!r.altScreen };
  }

  // For pane-state.js, when nobody has the window open. null: no such window.
  async paneFacts(session, index) {
    const w = (await this._ls()).find((x) => x.target === `${session}:${index}`);
    return w ? { alt: w.altScreen, copyMode: false, pid: w.pid, uid: uidOf(w), ...await this._fg(w.target) } : null;
  }

  // Without asking what runs in it, which takes Windows a while.
  async uidAt(session, index) { return uidOf((await this._ls()).find((w) => w.target === `${session}:${index}`)); }

  // On Windows the daemon knows what the system can't be asked (foreground.js).
  async _fg(target) {
    if (process.platform !== 'win32') return { fg: null };
    try {
      const r = await this._call((c) => (c.has('foreground') ? c.request('fg', { target }) : {}));
      return { fg: r.fg || null, pids: r.pids, run: r.run };
    } catch (_) { return { fg: null }; }
  }

  async capturePane(session, index, { scrollback } = {}) {
    const target = `${session}:${index}`;
    if (!scrollback) {
      const r = await this._call((c) => c.screen(target));
      return r.lines.join('\n') + '\n';
    }
    if (scrollback === 'all') {
      const r = await this._call((c) => c.log(target));
      return r.lines.join('\n') + '\n';
    }
    // tmux -S -N: N lines above the viewport through the end of the viewport.
    const [log, screen] = await this._call((c) => Promise.all([c.log(target), c.screen(target)]));
    const keep = Number(scrollback) + (screen.rows || screen.lines.length);
    const lines = log.lines.length > keep ? log.lines.slice(-keep) : log.lines;
    return lines.join('\n') + '\n';
  }

  // Like tmux `paste-buffer -p`: newlines become CR, and the bracketed-paste
  // markers are added only when the app asked for bracketed paste.
  // One at a time per window: the next one must not get between a text and its
  // Enter. Keys don't wait, so Esc and Ctrl-C work meanwhile.
  paste(target, text, opts) {
    const t = this._target(target);
    const before = this.pastes.get(t);
    const run = before ? before.then(() => this._paste(target, t, text, opts)) : this._paste(target, t, text, opts);
    const done = run.catch(() => {}).then(() => { if (this.pastes.get(t) === done) this.pastes.delete(t); });
    this.pastes.set(t, done);
    return run;
  }

  async _paste(target, t, text, { submit } = {}) {
    const w = findWindow(await this._ls(), t);
    if (!w) throw new Error(`no such window: ${target}`);
    const body = pasteText(text).replace(/\r?\n/g, '\r');
    await this._input(w.target, w.bracketedPaste ? `\x1b[200~${body}\x1b[201~` : body, undefined, !!submit);
    if (submit) {
      await sleep(SUBMIT_DELAY_MS + body.length * this.readMsPerChar);
      await this._input(w.target, '\r');
    }
  }

  // ---- attach ---------------------------------------------------------------

  spawnAttach(session, index, { cols, rows } = {}) {
    return new HearthdAttachPty(this, `${session}:${index}`, { cols, rows });
  }

  // ---- worktree attribution -------------------------------------------------

  // Synchronous (worktrees.js), so it reads the last window list; the bell
  // adapter keeps that fresh while the server runs.
  listPanes() {
    const sessions = this.sessions.length ? new Set(this.sessions) : null;
    return this.snapshot.windows
      .filter((w) => !sessions || sessions.has(w.session))
      .map((w) => ({ paneId: w.target, session: w.session, index: w.index, name: w.name, pid: w.pid, cwd: w.cwd || null }));
  }

  windowStartDir(session, index) {
    const w = this.snapshot.windows.find((x) => x.target === `${session}:${index}`);
    return (w && w.cwd) || null;
  }

  // hearthd latches bells itself (a BEL while nobody is attached), so there is
  // nothing to sniff: the "bell source" only keeps the window snapshot fresh
  // for the synchronous readers and answers hasBell from it. listWindows reads
  // bells straight from ls().
  bellSource(sessions) {
    this.sessions = sessions;
    if (!this.bells) this.bells = new HearthdBellSource(this);
    return this.bells;
  }

  // Drop the control connection (tests; server shutdown needs nothing: the
  // windows live in the daemon).
  close() {
    if (this.bells) this.bells.stop();
    if (this.client) this.client.close();
    this.client = null;
  }
}

class HearthdBellSource {
  constructor(backend, { refreshMs = SNAPSHOT_REFRESH_MS } = {}) {
    this.backend = backend;
    this.refreshMs = refreshMs;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    const tick = () => { this.backend._ls().catch(() => {}); };
    tick();
    this.timer = setInterval(tick, this.refreshMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  hasBell(session, index) {
    const w = this.backend.snapshot.windows.find((x) => x.session === session && x.index === Number(index));
    return !!(w && w.bell);
  }
}

module.exports = { HearthdBackend, HearthdAttachPty, HearthdBellSource, uidOf, keyBytes, shellSpec, findWindow };
