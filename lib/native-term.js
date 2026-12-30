// First-party terminal bridge (epic #49, HEARTHBAY_TERM=native). Parallel to
// TtydManager, but instead of spawning a ttyd process that the browser reaches
// over an HTTP/WS proxy, this spawns a PTY directly and bridges it to the
// browser's WebSocket. The browser renders with a first-party xterm.js — no
// iframe, no ttyd in the loop — which is what makes visualViewport reliable on
// iOS (see mobile-strategy.md §2.3, §3 option c).
//
// Lifecycle model: one PTY per WebSocket connection (one tmux client per open
// tab), unlike TtydManager's one-process-per-session:index. tmux mirrors
// multiple clients of the same window, so reconnects/extra tabs just attach as
// additional clients. Killing the PTY on socket close detaches that client
// cleanly without touching the underlying tmux session.
//
// Window size (#136, decided on #132): the MOST RECENTLY ACTIVE client sets the
// size of the window; when it releases (tab hidden, page closed) the size
// reverts to the most recently active remaining client. The bridge enforces it
// among the browsers: every attach PTY on a window is resized to the active
// client's dimensions. Against terminals at the desk, which it doesn't know,
// the engine does (hearthd; tmux: _shareSize in terminal-backend.js), and says
// when one of them has taken the size. A client becomes active by
// attaching, typing, resizing or sending {type:'active'}; it drops out with
// {type:'release'} (the browser sends that when the tab is hidden, because a
// backgrounded phone tab often keeps its socket open and would otherwise pin
// the size forever), with {type:'yield'} (still in view, but a list or a sheet
// covers the terminal) or by disconnecting. When no browser wants the size, the
// engine is told, for the clients this bridge doesn't know (`hearth attach`,
// a tmux in a terminal).
const os = require('os');
const { releasePty } = require('./terminal-backend');
const { PaneWatcher, paneState } = require('./pane-state');

// Close codes a page acts on; after any other it reconnects with backoff.
const CLOSE_GONE = 4404; // the window no longer exists: final
const CLOSE_SLOW = 4408; // it stopped reading, or answering pings

// Every connection is pinged this often; one that missed the last ping is
// dropped. A phone that lost its signal sends nothing, and would otherwise
// count as looking at the window (no notifications) and hold its size.
const PING_MS = 15000;

// Output waiting in a socket the page doesn't read. Past the limit, or behind
// for a while, the engine is told to stop: what a page gets then is the
// screen as it is, not minutes of backlog (and Ctrl-C shows its effect).
const BACKLOG_LOW = 64 * 1024;       // caught up
const BACKLOG_BEHIND = 256 * 1024;   // behind...
const BACKLOG_BEHIND_MS = 1500;      // ...for too long
const BACKLOG_MAX = 2 * 1024 * 1024;
const STUCK_MS = 30000;              // nothing read for this long: gone
// The system and a proxy in between can hold megabytes that no longer count as
// waiting here: minutes, on a slow link, with the next ping queued behind them
// all. So a ping also goes out with every so much output, and its pong says how
// far the page has read.
const ACK_EVERY = 32 * 1024;
const QUICK_RATE = 256; // bytes per ms read: a good link, only a lot to read

class NativeTermManager {
  // opened(session, index, facts) -> Promise of the sign-in page a program in the
  // window gave to $BROWSER, or null (server.js; only with HEARTHBAY_BROWSER_HOOK).
  constructor({ backend, sessionCwd, opened = null, pingMs = PING_MS, stuckMs = STUCK_MS } = {}) {
    this.backend = backend;
    this.opened = opened;
    this.pingMs = pingMs;
    this.stuckMs = stuckMs;
    this.pingTimer = null;
    // $HOME is unset on native Windows; fall back to os.homedir() before '/'.
    this.sessionCwd = sessionCwd || process.env.HOME || os.homedir() || '/';
    // key: unique connection id -> connection record (see attach)
    this.connections = new Map();
    this.nextId = 1;
    // Monotonic activity clock, so two events in the same millisecond still
    // order correctly when picking the most recently active client.
    this.clock = 0;
  }

  _key(session, index) { return `${session}:${index}`; }

  // Apply the size policy to every connection on one window: all PTYs take the
  // most recently active, unreleased client's own size. If every client has
  // released, each goes back to its own size (no one is looking; nothing to
  // favour, and the next activity re-establishes a winner).
  _applySizePolicy(key) {
    const conns = [...this.connections.values()].filter((c) => c.key === key);
    let active = null;
    for (const c of conns) {
      if (!c.released && !c.yielded && (!active || c.lastActive > active.lastActive)) active = c;
    }
    for (const c of conns) {
      const src = active || c;
      // (Where a resize takes the window, not one that is given up at once.)
      if (active || typeof c.term.sizeTaken !== 'function') c.setSize(src.cols, src.rows);
      if (!active && typeof c.term.yieldSize === 'function') c.term.yieldSize();
    }
    return active;
  }

  // Is someone looking at this window right now? A connection whose tab is
  // hidden has released (see 'release' below) and doesn't count.
  isViewed(session, index) {
    const key = this._key(session, index);
    for (const c of this.connections.values()) if (c.key === key && !c.released) return true;
    return false;
  }

  // Its bell, that is.
  _seen({ session, index }) {
    if (typeof this.backend.windowSeen === 'function') this.backend.windowSeen(session, index);
  }

  _touch(conn) {
    const wasActive = !conn.released && !conn.yielded && this._activeId(conn.key) === conn.id;
    conn.lastActive = ++this.clock;
    conn.released = false;
    conn.yielded = false;
    if (!wasActive) this._applySizePolicy(conn.key);
  }

  _activeId(key) {
    let active = null;
    for (const c of this.connections.values()) {
      if (c.key === key && !c.released && !c.yielded && (!active || c.lastActive > active.lastActive)) active = c;
    }
    return active ? active.id : null;
  }

  _ping() {
    if (!this.connections.size) { clearInterval(this.pingTimer); this.pingTimer = null; return; }
    for (const c of [...this.connections.values()]) {
      if (typeof c.ws.ping !== 'function') continue;
      if (!c.alive) { c.drop(CLOSE_SLOW, 'no pong'); continue; }
      c.alive = false;
      c.mark();
    }
  }

  // Attach a freshly-upgraded WebSocket to a PTY attached to session:index. The
  // spawn + window-size configuration is delegated to the TerminalBackend (#87)
  // so this bridge holds only the WebSocket <-> PTY plumbing.
  //
  // opts.uid: the window the page had open before it lost the connection. An
  // index can belong to another window by now; then it is told 4404, and
  // neither sees nor types into the other one.
  //
  // Besides node-pty's own methods, an engine's attach object may offer:
  //   onSize(cb)     the window's real size
  //   sizeTaken()    has a client this bridge doesn't know taken it?
  //   yieldSize()    leave the size to such a client
  //   paneFacts()    -> Promise<facts | { gone: true } | null>, see pane-state.js
  //   windowGone()   after it exited: did the window end? (boolean or Promise)
  //   pause()/resume()  stop and restart the output
  //   inMode()/leaveMode({ escape })  tmux copy-mode on the pane
  attach(ws, session, index, opts = {}) {
    const cols = clampDim(opts.cols, 80);
    const rows = clampDim(opts.rows, 24);
    const id = this.nextId++;

    let term;
    try {
      term = this.backend.spawnAttach(session, index, {
        cols,
        rows,
        cwd: this.sessionCwd,
        env: process.env,
      });
    } catch (err) {
      console.error(`native-term spawn error for ${session}:${index}:`, err.message);
      try { ws.close(1011, 'pty spawn failed'); } catch (_) {}
      return;
    }

    const conn = {
      id, ws, term, session, index, key: this._key(session, index),
      alive: true,             // answered the last ping
      cols, rows,              // this client's own viewport
      lastActive: 0, released: false, yielded: false,
      appliedCols: cols, appliedRows: rows, // what the PTY currently is
      setSize: null,           // set below, once the resize guards exist
    };
    this.connections.set(id, conn);
    this._seen(conn);
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => this._ping(), this.pingMs);
      if (this.pingTimer.unref) this.pingTimer.unref();
    }
    // A control message to the page: a binary frame (terminal output is text).
    const control = (msg) => {
      if (!opts.ctl || ws.readyState !== ws.OPEN) return;
      try { ws.send(Buffer.from(JSON.stringify(msg)), { binary: true }); } catch (_) {}
    };

    // node-pty on Windows *defers* resize until the PTY is "ready" (its first
    // data event), then flushes the deferred calls from inside its own socket
    // handler. If the PTY has already exited by the time that flush runs -- a
    // `tmux attach` that dies immediately because the server or the target
    // window is gone emits a little output, then exits -- the deferred resize
    // calls WindowsPtyAgent.resize on a dead agent, which throws "Cannot resize
    // a pty that has already exited". That throw originates *inside* node-pty,
    // so a try/catch around our resize() call cannot catch it, and it takes down
    // the whole server (and with it every other session). Guard against it:
    // never hand node-pty a resize while it might still defer (before ready) or
    // after exit. Hold the latest requested size and apply it once ready, where
    // resize runs synchronously and our try/catch actually protects it.
    let ptyReady = false;
    let ptyExited = false;
    let pendingResize = null;

    const applyResize = (c, r) => {
      if (ptyExited || !ptyReady) return;
      try { term.resize(c, r); } catch (_) {}
    };
    // Size this PTY as the policy dictates; deduped, and held until ready.
    // force: say it again even when nothing changed here. The engine can have
    // given the size to a client this bridge doesn't know (a `hearth attach`
    // in a terminal, the tmux mirror pane), and only a fresh claim gets it back.
    conn.setSize = (c, r, force) => {
      if (ptyExited || (!force && c === conn.appliedCols && r === conn.appliedRows && !pendingResize)) return;
      conn.appliedCols = c; conn.appliedRows = r;
      tellSize();
      if (!ptyReady) { pendingResize = { c, r }; return; }
      applyResize(c, r);
    };
    // The size this view is drawn at. hearthd reports it itself (below); on
    // tmux it is what the policy last gave this PTY.
    let toldSize = '';
    const tellSize = () => {
      const s = `${conn.appliedCols}x${conn.appliedRows}`;
      if (typeof term.onSize === 'function' || s === toldSize) return;
      toldSize = s;
      control({ type: 'size', cols: conn.appliedCols, rows: conn.appliedRows });
    };
    // Opening a terminal is activity: the newcomer takes the size.
    this._touch(conn);
    tellSize();

    // Until the page's window is known to be this one (opts.uid), nothing
    // passes in either direction.
    let held = opts.uid && typeof term.paneFacts === 'function' ? { out: [], in: [] } : null;
    const unhold = () => {
      if (!held) return;
      const h = held;
      held = null;
      clearTimeout(holdTimer);
      for (const d of h.out) toPage(d);
      for (const d of h.in) toPty(d);
    };
    // An engine that can't say is not a reason to keep the terminal shut.
    const holdTimer = held ? setTimeout(unhold, 3000) : null;

    // --- a page that reads slowly
    let behindSince = 0;
    let slowTimer = null;
    let sent = 0;            // bytes of output
    let read = 0;            // of which the page has read
    let marks = [];          // pings on their way: { sent, at }
    let limit = Infinity;    // unread output allowed; lower once the link proved slow
    const unread = () => (typeof ws.ping === 'function' ? sent - read : 0);
    const waiting = () => Math.max(ws.bufferedAmount || 0, unread());
    conn.mark = () => {
      if (typeof ws.ping !== 'function' || ws.readyState !== ws.OPEN) return;
      marks.push({ sent, at: Date.now() });
      try { ws.ping(String(sent)); } catch (_) { /* closing */ }
    };
    ws.on('pong', (data) => {
      conn.alive = true;
      const n = data && data.length ? Number(data) : NaN;
      if (!(n >= read && n <= sent)) return;
      read = n;
      marks = marks.filter((m) => m.sent > n);
    });
    const toPage = (data) => {
      if (ws.readyState !== ws.OPEN) return;
      try { ws.send(data); } catch (_) {}
      sent += Buffer.byteLength(data);
      if (sent - (marks.length ? marks[marks.length - 1].sent : read) >= ACK_EVERY) conn.mark();
      if (waiting() <= BACKLOG_BEHIND) { behindSince = 0; return; }
      const now = Date.now();
      const buffered = ws.bufferedAmount || 0;
      if (buffered <= BACKLOG_BEHIND) behindSince = 0; else if (!behindSince) behindSince = now;
      if (!slowTimer && (buffered > BACKLOG_MAX || unread() > limit || (behindSince && now - behindSince > BACKLOG_BEHIND_MS)
          || (marks.length && now - marks[0].at > BACKLOG_BEHIND_MS))) holdOutput();
    };
    const holdOutput = () => {
      const start = Date.now();
      const from = waiting();
      let least = from;
      let since = start;
      try { if (term.pause) term.pause(); } catch (_) {}
      conn.mark();
      slowTimer = setInterval(() => {
        const n = waiting();
        if (n <= BACKLOG_LOW) {
          clearInterval(slowTimer);
          slowTimer = null;
          behindSince = 0;
          const took = Date.now() - start;
          limit = took < BACKLOG_BEHIND_MS ? Infinity : BACKLOG_BEHIND;
          const quick = from - n > took * QUICK_RATE;
          try { if (term.resume) term.resume({ quick }); } catch (_) {}
          // hearthd attached this view again, without the size it may own.
          if (this._activeId(conn.key) === conn.id) conn.setSize(conn.cols, conn.rows, true);
        } else if (n < least) {
          least = n;
          since = Date.now();
        } else if (Date.now() - since > this.stuckMs) {
          conn.drop(CLOSE_SLOW, 'client too slow');
        }
      }, 100);
      if (slowTimer.unref) slowTimer.unref();
    };

    // --- what runs in the window
    let pane = null;
    const memo = {};
    const watcher = typeof term.paneFacts !== 'function' ? null : new PaneWatcher({
      minGapMs: term.paneGapMs || undefined,
      idleMs: term.paneIdleMs || undefined,
      read: async ({ quiet }) => {
        const facts = await term.paneFacts();
        if (!facts || !this.connections.has(id)) return null;
        if (facts.gone || (opts.uid && facts.uid && facts.uid !== opts.uid)) {
          conn.drop(CLOSE_GONE, 'window closed');
          return null;
        }
        unhold();
        const url = this.opened ? await this.opened(session, index, facts).catch(() => null) : null;
        const state = await paneState(facts, { memo, quiet });
        return url ? { ...state, opened: url } : state;
      },
      onChange: (s) => { pane = s; control({ type: 'pane', ...s }); },
    });
    let away = false; // since 'release', until 'active'
    if (watcher) watcher.poke();

    // Forget this connection and its PTY; close the socket for `code`.
    const forget = () => {
      clearInterval(slowTimer);
      clearTimeout(holdTimer);
      if (watcher) watcher.stop();
      return this.connections.delete(id);
    };
    conn.drop = (code, reason) => {
      if (!forget()) return;
      try { term.kill(); } catch (_) {}
      this._applySizePolicy(conn.key);
      try { ws.close(code, reason); } catch (_) {}
      // The close message waits behind whatever the page isn't reading.
      if (typeof ws.terminate === 'function') setTimeout(() => ws.terminate(), 3000).unref();
    };

    // PTY -> browser. xterm.write() accepts strings; node-pty emits strings.
    term.onData((data) => {
      if (!ptyReady) {
        // First byte: the PTY is live and node-pty will now run calls inline
        // rather than defer them. Flush any resize the client asked for early.
        ptyReady = true;
        if (pendingResize) {
          applyResize(pendingResize.c, pendingResize.r);
          pendingResize = null;
        }
      }
      if (watcher) watcher.poke();
      if (held) held.out.push(data); else toPage(data);
    });

    // Engine -> browser: the window's real size, when the engine reports it
    // and the page asked (ctl=1). A binary frame; terminal output is text.
    if (opts.ctl && typeof term.onSize === 'function') {
      term.onSize(({ cols: c, rows: r }) => control({ type: 'size', cols: c, rows: r }));
    }

    // The tmux client exited (window killed, `exit`, detach, or a failed
    // attach). Close the socket so the client tears down its terminal instead
    // of hanging on a dead PTY.
    term.onExit(() => {
      ptyExited = true;
      pendingResize = null;
      releasePty(term); // Windows: an exited ConPTY keeps its handles otherwise (#140)
      if (!forget()) return;
      this._applySizePolicy(conn.key);
      const end = (gone) => {
        if (ws.readyState !== ws.OPEN && ws.readyState !== ws.CONNECTING) return;
        try { ws.close(gone ? CLOSE_GONE : 1000, gone ? 'window closed' : 'pty exited'); } catch (_) {}
      };
      let gone = false;
      try { gone = typeof term.windowGone === 'function' && term.windowGone(); } catch (_) {}
      if (gone && typeof gone.then === 'function') gone.then(end, () => end(false)); else end(gone);
    });

    // Typing at a scrolled-back tmux pane goes to copy-mode, which eats it:
    // leave the mode first, and hold what is typed until that is done. With
    // the user's own `mouse on`, tmux enters it by the wheel or a drag, and the
    // pane feed says so only a moment later: after any mouse report, ask.
    let leaving = null;
    let moused = false;
    const toPty = (text) => {
      if (ptyExited) return;
      if (leaving) { leaving.push(text); return; }
      if (MOUSE_RE.test(text)) moused = true;
      else if (typeof term.leaveMode === 'function' && !isTerminalReport(text)
          && (moused || (pane && pane.copyMode) || (term.inMode && term.inMode()))) {
        moused = false;
        if (pane && pane.copyMode) { pane = { ...pane, copyMode: false }; watcher.again(); }
        // Escape alone means "back to the end"; the program must not see it.
        // What is known here can be old, so the engine decides which it is.
        const escape = text === '\x1b';
        const mine = leaving = escape ? [] : [text];
        Promise.resolve(term.leaveMode({ escape })).catch(() => {}).then(() => { leaving = null; for (const t of mine) toPty(t); });
        return;
      }
      try { term.write(text); } catch (_) {}
    };

    // Browser -> PTY. Two framings, disambiguated without guessing at content:
    //   binary frame  = raw stdin bytes (keystrokes), written straight through.
    //   text frame    = a JSON control message ({type:'resize',cols,rows}).
    // xterm sends user input as binary and control as text (see the client), so
    // a literal "{" typed at the prompt is never mistaken for a control message.
    ws.on('message', (data, isBinary) => {
      if (ptyExited) return;
      conn.alive = true;
      if (isBinary) {
        const text = data.toString('utf8');
        // Replies the browser's terminal generates on its own (focus in/out,
        // cursor-position and device-attribute reports, colour queries) are
        // not the user doing anything. Counting them would let a tab that just
        // went to the background (it sends ESC[O) grab the size straight back.
        const typed = !isTerminalReport(text);
        if (typed) {
          this._touch(conn);
          if (typeof term.sizeTaken === 'function' && term.sizeTaken()) conn.setSize(conn.cols, conn.rows, true);
        }
        if (watcher) { if (typed) watcher.resume(); watcher.poke(); }
        if (held) held.in.push(text); else toPty(text);
        return;
      }
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch (_) { return; }
      if (!msg) return;
      if (msg.type === 'resize') {
        conn.cols = clampDim(msg.cols, conn.cols);
        conn.rows = clampDim(msg.rows, conn.rows);
        // A resize from a visible client is activity (rotation, keyboard,
        // opening the tab). A released (hidden) client only records its size
        // for when it comes back. setSize holds it until the PTY is ready:
        // before the first byte node-pty would defer it and could throw on
        // flush if the PTY dies first.
        if (conn.released || conn.yielded) return;
        conn.lastActive = ++this.clock;
        this._applySizePolicy(conn.key);
      } else if (msg.type === 'active') {
        // Back from 'release' it is told in any case: the page counts what it knew
        // as old until then. (Only then: this comes with every other touch.)
        if (watcher) { watcher.resume(); if (away) watcher.again(); }
        away = false;
        this._touch(conn);
        conn.setSize(conn.cols, conn.rows, true);
      } else if (msg.type === 'yield') {
        if (conn.released || conn.yielded) return;
        conn.yielded = true;
        this._applySizePolicy(conn.key);
      } else if (msg.type === 'release') {
        if (conn.released) return;
        conn.released = away = true;
        if (watcher) watcher.pause();
        this._applySizePolicy(conn.key);
      }
    });

    const cleanup = () => {
      if (!forget()) return;
      try { term.kill(); } catch (_) {}
      this._applySizePolicy(conn.key);
    };
    ws.on('close', (code) => {
      // Left while it was on screen, not a link that broke (1006).
      if (this.connections.has(id) && !conn.released && code !== 1006) this._seen(conn);
      cleanup();
    });
    ws.on('error', cleanup);
  }

  status() {
    const active = {};
    for (const { session, index } of this.connections.values()) {
      const key = `${session}:${index}`;
      active[key] = (active[key] || 0) + 1;
    }
    return active;
  }

  killAll() {
    for (const { term } of this.connections.values()) {
      try { term.kill(); } catch (_) {}
    }
    this.connections.clear();
    clearInterval(this.pingTimer);
    this.pingTimer = null;
  }
}

// True when an input chunk consists only of reports a terminal emulator sends
// by itself in answer to the application, never typed by a person:
//   ESC[I / ESC[O           focus in / out (mode 1004)
//   ESC[<row>;<col>R        cursor position report (DSR 6)
//   ESC[?...c  ESC[>...c    primary / secondary device attributes
//   ESC[?...$y  ESC[...$y   mode reports (DECRQM)
//   ESC[...t                window / cell size reports
//   ESC] ... BEL or ST      OSC replies (colour queries)
//   ESC P ... ST            DCS replies (XTVERSION, DECRQSS)
// Mouse reports (ESC[<...M/m) are deliberately NOT included: a click or wheel
// on the terminal is the user being active.
const REPORT_RE = /\x1b\[[IO]|\x1b\[\d+;\d+R|\x1b\[[?>][\d;]*c|\x1b\[\??[\d;]*\$y|\x1b\[[\d;]*t|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\/y;
function isTerminalReport(text) {
  if (!text || text.charCodeAt(0) !== 0x1b) return false;
  let pos = 0;
  while (pos < text.length) {
    REPORT_RE.lastIndex = pos;
    const m = REPORT_RE.exec(text);
    if (!m) return false;
    pos += m[0].length;
  }
  return true;
}

// Mouse reports: SGR, and the old form.
const MOUSE_RE = /^\x1b\[(?:<[\d;]+[Mm]|M)/;

// tmux/PTY dimensions must be positive integers; a NaN or 0 from the client
// would make tmux refuse to attach or render a 0-row window.
function clampDim(v, fallback) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 1000);
}

module.exports = NativeTermManager;
module.exports.isTerminalReport = isTerminalReport;
module.exports.CLOSE_GONE = CLOSE_GONE;
module.exports.CLOSE_SLOW = CLOSE_SLOW;
