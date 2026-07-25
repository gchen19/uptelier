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
//   2. tmux only writes a *non-current* window's output to its pipe — the bell
//      of whichever window is "current" is swallowed into the client bell. So we
//      keep each session parked on a hidden `_bell-park` window whenever no
//      client is attached; that keeps every agent window non-current and its
//      bells flowing to the pipe. A real attach (native-term / ttyd) makes the
//      viewed window current — which is fine, we don't alert on the window
//      you're looking at, we clear it.
//   3. We scan the piped bytes for a real BEL (0x07) with an OSC-aware parser:
//      shells set the terminal title via `ESC ] 0 ; … BEL`, so a naive 0x07
//      count would fire on every prompt. `BelScanner` ignores 0x07 that
//      terminates an OSC/DCS string and counts only standalone bells.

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

function sanitizeKey(session, index) {
  return `${session}__${index}`.replace(/[^A-Za-z0-9_.-]/g, '-');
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
    // correctly. Both modes share the park-window machinery below.
    this.mode = opts.mode || 'pipe';
    this.tickMs = opts.tickMs || 1500;
    // Per-tick byte budget: we truncate each pipe file after reading, so this
    // caps the read of a chatty pane (a bell in the discarded overflow is a rare
    // miss, and agents re-ring). Bounds disk + CPU regardless of pane volume.
    this.maxReadBytes = opts.maxReadBytes || 512 * 1024;
    this.dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'hb-bell-'));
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
    if (this.mode === 'flag') this._enableMonitorBell();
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
    for (const { file, target } of this.panes.values()) {
      try { execFile(this.bin, this._argv(['pipe-pane', '-t', target])); } catch (_) {}
      try { fs.rmSync(file, { force: true }); } catch (_) {}
    }
    for (const session of this.sessions) {
      try { execFile(this.bin, this._argv(['kill-window', '-t', `${session}:${PARK_WINDOW}`])); } catch (_) {}
    }
    this.panes.clear();
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch (_) {}
  }

  hasBell(session, index) {
    return this.bells.has(`${session}:${Number(index)}`);
  }

  // Drop a window's pending bell (used when the client opens/views it).
  clear(session, index) {
    this.bells.delete(`${session}:${Number(index)}`);
  }

  _run(args) {
    return new Promise((resolve) => {
      execFile(this.bin, this._argv(args), { encoding: 'utf8' }, (err, stdout) => {
        resolve(err ? null : stdout);
      });
    });
  }

  async _tick() {
    if (this.stopped || this.inTick) return;
    this.inTick = true;
    try {
      const live = new Set();
      for (const session of this.sessions) {
        await this._reconcile(session, live);
      }
      // Prune panes for windows that no longer exist.
      for (const [key, pane] of this.panes) {
        if (live.has(key)) continue;
        try { execFile(this.bin, this._argv(['pipe-pane', '-t', pane.target])); } catch (_) {}
        try { fs.rmSync(pane.file, { force: true }); } catch (_) {}
        this.panes.delete(key);
        this.bells.delete(key);
      }
    } finally {
      this.inTick = false;
    }
  }

  async _reconcile(session, live) {
    const raw = await this._run(['list-windows', '-t', session, '-F',
      '#{window_index}|#{window_name}|#{window_active}|#{pane_pipe}|#{window_bell_flag}']);
    if (raw == null) return; // session doesn't exist / tmux down

    // Split on \r?\n: tmux-windows terminates lines with CRLF, so a plain
    // split('\n') would leave a trailing \r on the last field of each line
    // (e.g. window_bell_flag reads '1\r', never === '1'). #88.
    const windows = raw.split(/\r?\n/).filter(Boolean).map((line) => {
      const [index, name, active, piped, bell] = line.split('|');
      return {
        index: parseInt(index, 10), name,
        active: active === '1', piped: piped === '1', bell: bell === '1',
      };
    });
    const park = windows.find((w) => w.name === PARK_WINDOW);
    const real = windows.filter((w) => w.name !== PARK_WINDOW && w.name !== SENTINEL_WINDOW);

    // No agent windows: don't hold the session open on an orphan park window —
    // drop it so the empty session dies naturally (kill-last-window semantics).
    if (real.length === 0) {
      if (park) await this._run(['kill-window', '-t', `${session}:${PARK_WINDOW}`]);
      return;
    }

    // Ensure the hidden park window exists (detached so it doesn't steal focus).
    if (!park) {
      await this._run(['new-window', '-d', '-t', session, '-n', PARK_WINDOW]);
      // Re-assert monitor-bell here too: this is the point a just-started server
      // (or a restarted one) first has a session, and start()'s call may have
      // no-op'd against a dead server.
      if (this.mode === 'flag') this._enableMonitorBell();
    }

    // Parking vs clear-on-view, from live tmux client state.
    const clients = await this._run(['list-clients', '-t', session]);
    const attached = !!(clients && clients.trim());
    if (attached) {
      // The active window is the one being viewed — never alert on it, clear it.
      const activeReal = real.find((w) => w.active);
      if (activeReal) this.bells.delete(`${session}:${activeReal.index}`);
    } else {
      // Nobody watching: park so every agent window is non-current (its bells
      // then reach the pipe). Only touch tmux when not already parked.
      const current = windows.find((w) => w.active);
      if (!current || current.name !== PARK_WINDOW) {
        await this._run(['select-window', '-t', `${session}:${PARK_WINDOW}`]);
      }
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
      if (!pane) {
        const file = path.join(this.dir, `${sanitizeKey(session, w.index)}.pipe`);
        pane = { file, target: `${session}:${w.index}`, scanner: new BelScanner() };
        this.panes.set(key, pane);
      }
      // Start piping only when the pane isn't already piped. NB: `pipe-pane -o`
      // *toggles* (it's built for keybindings), so calling it each tick would
      // flip the pipe off every other tick — hence the explicit pane_pipe gate.
      if (!w.piped) {
        await this._run(['pipe-pane', '-t', pane.target, `cat >> "${pane.file}"`]);
      }
      this._scanPane(session, w.index, pane);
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

module.exports = { BellSniffer, BelScanner, PARK_WINDOW, SENTINEL_WINDOW };
