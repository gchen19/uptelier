const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Cross-platform bell detection (#89), replacing the control-mode `tmux -C`
// sentinel on a grouped session (lib/bell-watcher.js). None of that machinery
// survives a Windows multiplexer — the #86 spike confirmed control mode is dead
// on tmux-windows and grouped sessions are faked on psmux — so we stop relying
// on tmux's `window_bell_flag` and detect the bell ourselves.
//
// How it works, using only primitives every tmux (incl. tmux-windows) has —
// `pipe-pane`, `new-window`, `select-window`, `list-windows`, `list-clients`:
//
//   1. `pipe-pane` tees each agent window's raw output to a temp file. Unlike an
//      attach it spawns no client, joins no session group, and doesn't affect
//      window sizing (so the #73 `window-size smallest` fix is untouched).
//   2. Whoever is looking at a window (an attached client whose current window
//      it is) clears its bell.
//   3. We scan the piped bytes for a real BEL (0x07) with an OSC-aware parser:
//      shells set the terminal title via `ESC ] 0 ; … BEL`, so a naive 0x07
//      count would fire on every prompt. `BelScanner` ignores 0x07 that
//      terminates an OSC/DCS string and counts only standalone bells.
//
// 'flag' mode (native Windows tmux, where pipe-pane crashes) reads tmux's own
// window_bell_flag instead. tmux only sets that on a window that is not
// current, so there -- and only there -- a session nobody is attached to is
// parked on a hidden `_bell-park` window. Pipe mode used to park as well, on
// the belief that a current window's output skips the pipe; it does not, and
// the extra window was what `tmux attach` on the desktop landed on.

const PARK_WINDOW = '_bell-park';
// Legacy grouped-session sentinel window name (lib/bell-watcher.js). We never
// create it any more, but a leftover from a prior run is still filtered out of
// the window list, so keep the constant for callers that filter.
const SENTINEL_WINDOW = '_bell-sentinel';

// Bound an unterminated string sequence so a malformed stream can't trap the
// parser in the OSC state and swallow every subsequent real bell.
const MAX_OSC_LEN = 8192;

// Stateful, OSC-aware BEL detector. Feed it output chunks in order; it returns
// the count of *real* bells (standalone 0x07), treating 0x07 that terminates an
// OSC/DCS/APC/PM/SOS string sequence as a string terminator, not a bell. State
// persists across feed() calls so a sequence split across reads is handled.
class BelScanner {
  constructor() {
    this.state = 0; // 0 NORMAL, 1 ESC, 2 STRING (OSC/DCS/…), 3 STRING+ESC
    this.oscLen = 0;
  }

  feed(buf) {
    let bells = 0;
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i];
      switch (this.state) {
        case 0: // NORMAL
          if (b === 0x1b) this.state = 1;         // ESC
          else if (b === 0x07) bells++;           // standalone BEL → a real bell
          break;
        case 1: // ESC seen
          // String openers that run until ST/BEL: OSC ] , DCS P, SOS X, PM ^, APC _
          if (b === 0x5d || b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) {
            this.state = 2; this.oscLen = 0;
          } else if (b === 0x1b) {
            this.state = 1;                        // ESC ESC → still pending
          } else {
            this.state = 0;                        // CSI and other escapes: no BEL role
          }
          break;
        case 2: // inside a string sequence
          if (b === 0x07) { this.state = 0; }      // BEL terminates the string (not a bell)
          else if (b === 0x1b) { this.state = 3; } // possible ST (ESC \)
          else if (++this.oscLen > MAX_OSC_LEN) { this.state = 0; }
          break;
        case 3: // string sequence, ESC seen (maybe ST)
          if (b === 0x5c) this.state = 0;          // ESC \ = ST → end of string
          else if (b === 0x07) this.state = 0;     // BEL still terminates the string
          else if (b === 0x1b) this.state = 3;     // ESC ESC → stay pending
          else { this.state = 2; this.oscLen++; }  // back into the string body
          break;
        default:
          this.state = 0;
      }
    }
    return bells;
  }
}

const LIST_FORMAT = '#{window_index}|#{window_active}|#{pane_pipe}|#{window_bell_flag}|#{window_id}|#{window_name}';

function sanitizeKey(session, index) {
  return `${session}__${index}`.replace(/[^A-Za-z0-9_.-]/g, '-');
}

const DIR_PREFIX = 'hb-bell-';
const DIR_FRESH_MS = 60000;
// An orphaned pipe (its server was killed) stops at this file size, in blocks
// of 512 or 1024 bytes. A live server empties the file every tick.
const PIPE_LIMIT_BLOCKS = 65536;

// Does a running server still read the pipe files in this folder? It touches
// the folder on every tick; its pid is in the name.
function dirInUse(dir) {
  const pid = +(/^hb-bell-(\d+)-/.exec(path.basename(dir)) || [])[1];
  if (!pid) return false;
  try {
    if (pid !== process.pid) process.kill(pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return false;
  }
  try { return Date.now() - fs.statSync(dir).mtimeMs < DIR_FRESH_MS; } catch (_) { return false; }
}

// Folders of servers that were killed.
function removeStaleDirs(tmp = os.tmpdir()) {
  let names = [];
  try { names = fs.readdirSync(tmp); } catch (_) { return; }
  for (const n of names) {
    const dir = path.join(tmp, n);
    if (/^hb-bell-\d+-/.test(n) && !dirInUse(dir)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* not ours */ } }
  }
}

class BellSniffer {
  constructor(sessions, opts = {}) {
    this.sessions = sessions;
    this.bin = opts.bin || 'tmux';
    // Prefix injected before every tmux argv (the WSL engine passes
    // ['-e', 'tmux'] with bin=wsl.exe). Empty for a direct tmux binary.
    this.argPrefix = opts.argPrefix || [];
    // Detection strategy. 'pipe' (default, Linux/WSL) tees output with pipe-pane
    // and scans for BELs. 'flag' (native Windows) reads tmux's own
    // window_bell_flag instead — the #88 ConPTY probe showed pipe-pane crashes
    // tmux-windows, while window_bell_flag latches a background window's bell
    // correctly.
    this.mode = opts.mode || 'pipe';
    this.tickMs = opts.tickMs || 1500;
    // Per-tick byte budget: we truncate each pipe file after reading, so this
    // caps the read of a chatty pane (a bell in the discarded overflow is a rare
    // miss, and agents re-ring). Bounds disk + CPU regardless of pane volume.
    this.maxReadBytes = opts.maxReadBytes || 512 * 1024;
    this.ready = opts.ready || null; // async: may tmux be asked now? (WSL)
    if (!opts.dir) removeStaleDirs();
    this.dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), `${DIR_PREFIX}${process.pid}-`));
    this.bells = new Set();        // "session:index" currently ringing
    this.panes = new Map();        // key -> { file, scanner }
    this.timer = null;
    this.stopped = false;
    this.inTick = false;
  }

  _argv(args) {
    return this.argPrefix.length ? this.argPrefix.concat(args) : args;
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    this.belled = this.mode !== 'flag';
    this._tick();
    this.timer = setInterval(() => this._tick(), this.tickMs);
    if (this.timer.unref) this.timer.unref();
  }

  // window_bell_flag is only set while monitor-bell is on, so enable it as the
  // global (window) default. Best-effort + idempotent; a no-op if no server is
  // running yet (we re-run it when a park window is first created). flag mode only.
  _enableMonitorBell() {
    try { execFile(this.bin, this._argv(['set', '-g', 'monitor-bell', 'on'])); } catch (_) {}
    try { execFile(this.bin, this._argv(['set', '-g', 'bell-action', 'any'])); } catch (_) {}
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    // Best-effort: stop piping, drop the park windows, remove temp files.
    for (const { file, target, ours } of this.panes.values()) {
      try { if (ours) execFile(this.bin, this._argv(['pipe-pane', '-t', target])); } catch (_) {}
      try { fs.rmSync(file, { force: true }); } catch (_) {}
    }
    for (const session of this.sessions) {
      try { execFile(this.bin, this._argv(['kill-window', '-t', `=${session}:${PARK_WINDOW}`])); } catch (_) {}
    }
    this.panes.clear();
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch (_) {}
  }

  hasBell(session, index) {
    return this.bells.has(`${session}:${Number(index)}`);
  }

  // A window was opened or left in a browser: what it rang until now has been
  // seen. Not left to the next tick: a short look can fall between two, and with
  // the old bell still on, the next one is not news.
  clear(session, index) {
    const key = `${session}:${Number(index)}`, pane = this.panes.get(key);
    if (pane && this.mode !== 'flag') this._scanPane(session, index, pane);
    this.bells.delete(key);
  }

  _run(args) {
    return new Promise((resolve) => {
      execFile(this.bin, this._argv(args), { encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? null : stdout);
      });
    });
  }

  async _tick() {
    if (this.stopped || this.inTick) return;
    this.inTick = true;
    try {
      if (this.ready && !await this.ready()) return;
      if (!this.belled) { this.belled = true; this._enableMonitorBell(); }
      if (this.mode !== 'flag') { const now = new Date(); try { fs.utimesSync(this.dir, now, now); } catch (_) { /* gone */ } }
      const live = new Set();
      const viewed = this.mode === 'flag' ? new Set() : await this._viewedWindows();
      // One question for all sessions: on WSL each is a process.
      const all = await this._run(['list-windows', '-a', '-F', `#{session_name}|${LIST_FORMAT}`]);
      // Once can be a slow moment; it is no reason to forget the bells.
      if (all == null && !this.missed) { this.missed = true; return; }
      this.missed = all == null;
      const lines = String(all || '').split(/\r?\n/);
      for (const session of this.sessions) {
        const own = lines.filter((l) => l.startsWith(`${session}|`)).map((l) => l.slice(session.length + 1));
        await this._reconcile(session, live, viewed, own.join('\n'));
      }
      // Prune panes for windows that no longer exist.
      for (const [key, pane] of this.panes) {
        if (live.has(key)) continue;
        try { if (pane.ours) execFile(this.bin, this._argv(['pipe-pane', '-t', pane.target])); } catch (_) {}
        try { fs.rmSync(pane.file, { force: true }); } catch (_) {}
        this.panes.delete(key);
        this.bells.delete(key);
      }
    } finally {
      this.inTick = false;
    }
  }

  async _reconcile(session, live, viewed = new Set(), raw) {
    if (raw === undefined) raw = await this._run(['list-windows', '-t', `=${session}`, '-F', LIST_FORMAT]);
    if (!raw) return; // session doesn't exist / tmux down

    // Split on \r?\n: tmux-windows terminates lines with CRLF, so a plain
    // split('\n') would leave a trailing \r on the last field of each line
    // (e.g. window_bell_flag reads '1\r', never === '1'). #88.
    const windows = raw.split(/\r?\n/).filter(Boolean).map((line) => {
      const [index, active, piped, bell, id, ...rest] = line.split('|');
      const name = rest.join('|');
      return {
        index: parseInt(index, 10), name,
        active: active === '1', piped: piped === '1', bell: bell === '1', id,
      };
    });
    const park = windows.find((w) => w.name === PARK_WINDOW);
    const real = windows.filter((w) => w.name !== PARK_WINDOW && w.name !== SENTINEL_WINDOW);

    // No agent windows: don't hold the session open on an orphan park window —
    // drop it so the empty session dies naturally (kill-last-window semantics).
    if (real.length === 0) {
      if (park) await this._run(['kill-window', '-t', `=${session}:${PARK_WINDOW}`]);
      return;
    }

    if (this.mode === 'flag') await this._park(session, windows, park, real);
    else {
      // Left by an older version of this server.
      if (park) await this._run(['kill-window', '-t', `=${session}:${PARK_WINDOW}`]);
    }

    // Ensure each agent window is piped, then scan its accumulated output.
    for (const w of real) {
      const key = `${session}:${w.index}`;
      live.add(key);
      if (this.mode === 'flag') {
        // No pipe-pane on this backend — it crashes tmux-windows on ConPTY
        // (#88). tmux's window_bell_flag is the source of truth: it stays set on
        // a non-current window until that window is next made current (viewed),
        // which is exactly our clear-on-view. So mirror it straight into bells.
        if (w.bell) this.bells.add(key); else this.bells.delete(key);
        continue;
      }
      let pane = this.panes.get(key);
      if (pane && pane.id !== w.id) { // another window took this index
        try { fs.rmSync(pane.file, { force: true }); } catch (_) {}
        this.bells.delete(key);
        pane = null;
      }
      if (!pane) {
        const file = path.join(this.dir, `${sanitizeKey(session, w.index)}-${sanitizeKey('', w.id)}.pipe`);
        pane = { file, id: w.id, target: `=${session}:${w.index}`, scanner: new BelScanner(), looks: 0 };
        this.panes.set(key, pane);
      }
      // A pipe we didn't start: left by a server that was killed (it writes
      // where nobody reads), or another server's, which keeps it.
      if (w.piped && !pane.ours) {
        if (pane.looks++ % 20) continue;
        const owner = String(await this._run(['show-options', '-wqv', '-t', pane.target, '@hb_pipe']) || '').trim();
        if (owner && owner !== this.dir && dirInUse(owner)) continue;
      }
      // Start piping only when the pane isn't already piped. NB: `pipe-pane -o`
      // *toggles* (it's built for keybindings), so calling it each tick would
      // flip the pipe off every other tick — hence the explicit pane_pipe gate.
      if (!w.piped || !pane.ours) {
        pane.ours = true;
        await this._run(['set-option', '-w', '-t', pane.target, '@hb_pipe', this.dir, ';',
          'pipe-pane', '-t', pane.target, `ulimit -f ${PIPE_LIMIT_BLOCKS}; exec cat >> "${pane.file}"`]);
      }
      this._scanPane(session, w.index, pane);
      // Never alert on a window someone is looking at. Views are grouped
      // sessions (TmuxBackend.spawnAttach), so ask by window, not by session.
      if (viewed.has(w.id)) this.bells.delete(key);
    }
  }

  // Windows on screen in some attached client.
  async _viewedWindows() {
    const raw = await this._run(['list-clients', '-F', '#{window_id}']);
    return new Set(String(raw || '').split(/\r?\n/).filter(Boolean));
  }

  async _park(session, windows, park, real) {
    // Ensure the hidden park window exists (detached so it doesn't steal focus).
    if (!park) {
      await this._run(['new-window', '-d', '-t', `=${session}:`, '-n', PARK_WINDOW]);
      // Re-assert monitor-bell here too: this is the point a just-started server
      // (or a restarted one) first has a session, and start()'s call may have
      // no-op'd against a dead server.
      this._enableMonitorBell();
    }
    // Parking vs clear-on-view, from live tmux client state.
    const clients = await this._run(['list-clients', '-t', `=${session}`]);
    if (clients && clients.trim()) {
      // The active window is the one being viewed — never alert on it, clear it.
      const activeReal = real.find((w) => w.active);
      if (activeReal) this.bells.delete(`${session}:${activeReal.index}`);
      return;
    }
    // Nobody watching: park so every agent window is non-current. Only touch
    // tmux when not already parked.
    const current = windows.find((w) => w.active);
    if (!current || current.name !== PARK_WINDOW) {
      await this._run(['select-window', '-t', `=${session}:${PARK_WINDOW}`]);
    }
  }

  _scanPane(session, index, pane) {
    let stat;
    try { stat = fs.statSync(pane.file); } catch (_) { return; } // not written yet
    if (!stat.size) return;
    let fd;
    try {
      // r+ (not r): we ftruncate this same fd below, which needs write access.
      fd = fs.openSync(pane.file, 'r+');
      const start = stat.size > this.maxReadBytes ? stat.size - this.maxReadBytes : 0;
      const len = stat.size - start;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, start);
      // Scan before truncating so a truncate failure can't drop a detected bell.
      const found = pane.scanner.feed(buf) > 0;
      // Truncate so the next tick reads only fresh bytes (cat's O_APPEND writes
      // at the new EOF, so there's no sparse hole). Scanner state persists on the
      // pane, so a sequence split across the truncation boundary is still parsed.
      fs.ftruncateSync(fd, 0);
      if (found) this.bells.add(`${session}:${Number(index)}`);
    } catch (_) {
      // transient read/truncate race — try again next tick
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    }
  }
}

module.exports = { BellSniffer, BelScanner, dirInUse, removeStaleDirs, PARK_WINDOW, SENTINEL_WINDOW };
