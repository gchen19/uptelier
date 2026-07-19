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
// additional clients. On attach we force `window-size smallest` +
// `aggressive-resize on` so a larger co-attached client can't grow the window
// past the phone's viewport (#73 — otherwise a bottom-anchored dialog renders
// in rows the phone can't see). Killing the PTY on socket close detaches that
// client cleanly without touching the underlying tmux session.
const os = require('os');

class NativeTermManager {
  constructor({ backend, sessionCwd } = {}) {
    this.backend = backend;
    // $HOME is unset on native Windows; fall back to os.homedir() before '/'.
    this.sessionCwd = sessionCwd || process.env.HOME || os.homedir() || '/';
    // key: unique connection id -> { term, session, index }
    this.connections = new Map();
    this.nextId = 1;
  }

  // Attach a freshly-upgraded WebSocket to a PTY attached to session:index. The
  // spawn + window-size configuration is delegated to the TerminalBackend (#87)
  // so this bridge holds only the WebSocket <-> PTY plumbing.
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

    this.connections.set(id, { term, session, index });

    // PTY -> browser. xterm.write() accepts strings; node-pty emits strings.
    term.onData((data) => {
      if (ws.readyState === ws.OPEN) {
        try { ws.send(data); } catch (_) {}
      }
    });

    // The tmux client exited (window killed, `exit`, detach). Close the socket
    // so the client tears down its terminal instead of hanging on a dead PTY.
    term.onExit(() => {
      this.connections.delete(id);
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        try { ws.close(1000, 'pty exited'); } catch (_) {}
      }
    });

    // Browser -> PTY. Two framings, disambiguated without guessing at content:
    //   binary frame  = raw stdin bytes (keystrokes), written straight through.
    //   text frame    = a JSON control message ({type:'resize',cols,rows}).
    // xterm sends user input as binary and control as text (see the client), so
    // a literal "{" typed at the prompt is never mistaken for a control message.
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        term.write(data.toString('utf8'));
        return;
      }
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch (_) { return; }
      if (msg && msg.type === 'resize') {
        const c = clampDim(msg.cols, cols);
        const r = clampDim(msg.rows, rows);
        try { term.resize(c, r); } catch (_) {}
      }
    });

    const cleanup = () => {
      if (!this.connections.has(id)) return;
      this.connections.delete(id);
      try { term.kill(); } catch (_) {}
    };
    ws.on('close', cleanup);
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
  }
}

// tmux/PTY dimensions must be positive integers; a NaN or 0 from the client
// would make tmux refuse to attach or render a 0-row window.
function clampDim(v, fallback) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 1000);
}

module.exports = NativeTermManager;
