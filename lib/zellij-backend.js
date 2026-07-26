const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ZellijBackend — the TerminalBackend (#87) implementation on Zellij (#105).
//
// Why it exists: tmux-windows' server crashes the instant Claude paints its
// TUI, on every published build (#102). Zellij 0.44.3 ships native Windows
// binaries whose server survives the same TUI (spiked in #104: Claude renders,
// dump-screen confirms, server stays up), so it's the native-Windows engine.
// Selected via HEARTHBAY_ENGINE=zellij; tmux remains the default elsewhere.
//
// Model mapping. Hearthbay's abstraction is tmux-shaped — sessions containing
// windows addressed as `session:index`. Zellij's equivalents:
//
//   tmux window          -> zellij TAB (one terminal pane per tab)
//   window index         -> zellij stable tab id (NOT tab position: positions
//                           renumber when a tab closes, ids never do — the
//                           same stability tmux indexes give call sites)
//   window name          -> tab name
//   pane_current_path    -> list-panes' pane_cwd (live, even on Windows —
//                           better than tmux-windows, which reports none, #88)
//   window_bell_flag     -> list-tabs' has_bell_notification (latches on a
//                           non-active tab, clears when the tab is viewed —
//                           the exact 'flag' semantics bell-sniffer.js uses)
//   window_activity      -> per-tick viewport hashing (dump-screen + hash;
//                           changed hash = output happened). `subscribe`
//                           looked like the obvious signal but is unusable
//                           here: while any client is attached zellij only
//                           renders the active tab, so background panes emit
//                           no pane_update events — and a client must stay
//                           attached or bells never latch (see the keeper)
//   send-keys/paste/...  -> `zellij action` equivalents, all id-addressed
//                           (--pane-id / close-tab-by-id / go-to-tab-by-id)
//
// Windows lifecycle wrinkles (all spiked on the deployment host, see #102):
//   - `attach --create-background` and any console-less spawn die instantly:
//     the server only comes up under a real ConPTY client. newSession()
//     therefore attaches a short-lived node-pty "midwife" client, waits for
//     the session to list, and kills it — the server survives on its own
//     after that.
//   - has_bell_notification does NOT latch when zero clients are attached.
//     The watcher below keeps one hidden "keeper" client per session attached
//     and parked on the _bell-park tab (bell-sniffer.js's park pattern), which
//     was verified to latch background-tab bells and clear them on view.
//   - node-pty's conpty_console_list_agent crashes with "AttachConsole failed"
//     on every kill() of a pty client (#106) — and this backend churns through
//     them (midwife per session, keeper per watcher tick). Harmless to this
//     server (it dies in a helper *child* process) but noisy, so every
//     pty.spawn here goes through ptySpawnOpts(), which takes node-pty's
//     bundled-conpty.dll path where that helper is never forked.

const { PARK_WINDOW } = require('./bell-sniffer');
const { RUNNING_THRESHOLD_MS, resolveBin, ptySpawnOpts } = require('./terminal-backend');

// Ceiling on any single zellij CLI call (#121). Healthy calls take
// milliseconds; anything near this is a hang, and a hang must not be allowed to
// outlive the call. HEARTHBAY_ZELLIJ_TIMEOUT_MS overrides.
const EXEC_TIMEOUT_MS = 10_000;

// Wheel-downs sent to return a self-scrolling app to its live tail on cancel
// (#120). One viewport's worth of steps, with slack; surplus events are a no-op
// once the app is already at the bottom.
const WHEEL_RETURN_STEPS = 12;

// tmux named-key tokens -> zellij send-keys names. Everything the server and
// the keybar send (see ALLOWED_ACTIONS and the chord validator in server.js).
// Bare characters and F-keys pass through; C-/M-/S- prefixes become
// Ctrl/Alt/Shift words.
const KEY_NAMES = {
  Enter: 'Enter', Escape: 'Esc', Tab: 'Tab', Space: 'Space',
  Up: 'Up', Down: 'Down', Left: 'Left', Right: 'Right',
  Home: 'Home', End: 'End',
  PageUp: 'PageUp', PageDown: 'PageDown', PPage: 'PageUp', NPage: 'PageDown',
  DC: 'Delete', Delete: 'Delete', BSpace: 'Backspace', Backspace: 'Backspace',
  IC: 'Insert', Insert: 'Insert',
  // tmux's name for Shift+Tab (back-tab, CSI Z) — what the keybar dispatches
  // for the plan/permission-mode cycle. An unmapped token would be rejected
  // by zellij's send-keys and silently dropped.
  BTab: 'Shift Tab',
};

// A token tmux's send-keys would treat as a key press (named key, F-key,
// modifier chord, or single character) rather than literal text.
function isNamedKey(token) {
  const s = String(token);
  const base = s.replace(/^((C|M|S)-)+/, '');
  return base.length === 1 || !!KEY_NAMES[base] || /^F\d{1,2}$/.test(base);
}

function toZellijKey(token) {
  const mods = [];
  let rest = String(token);
  for (;;) {
    if (rest.startsWith('C-')) { mods.push('Ctrl'); rest = rest.slice(2); }
    else if (rest.startsWith('M-')) { mods.push('Alt'); rest = rest.slice(2); }
    else if (rest.startsWith('S-')) { mods.push('Shift'); rest = rest.slice(2); }
    else break;
  }
  const base = KEY_NAMES[rest] || rest; // bare chars & F1..F12 pass through
  return mods.concat(base).join(' ');
}

// Trim zellij's trailing path separator ("C:\Users\x\" / "/home/x/") without
// mangling a bare drive or filesystem root.
function normalizeCwd(p) {
  if (!p) return '';
  const trimmed = String(p).replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(trimmed)) return trimmed + '\\';
  return trimmed || (p.startsWith('/') ? '/' : '');
}

// Zellij out of the box is an interactive multiplexer aimed at humans: every
// new session opens a floating "startup tips" popup THAT TAKES FOCUS (typed
// input lands in the popup, not the shell — a blank/unresponsive terminal
// from the browser's perspective), draws tab-bar/status-bar chrome that eats
// rows, and binds Ctrl-p/Ctrl-t/... that agents' TUIs need for themselves.
// Hearthbay embeds zellij as an engine, so sessions run under a generated
// config that strips all of that: locked mode with every keybind cleared
// (pure passthrough, like tmux without a prefix), a bare one-pane layout (no
// chrome plugins), no tips popup, no session resurrection. Written fresh on
// every backend construction; HEARTHBAY_ZELLIJ_CONFIG points at your own
// config instead if you want different behavior.
function ensureEmbeddedConfig() {
  if (process.env.HEARTHBAY_ZELLIJ_CONFIG) return process.env.HEARTHBAY_ZELLIJ_CONFIG;
  const dir = path.join(os.homedir(), '.hearthbay', 'zellij');
  const layouts = path.join(dir, 'layouts');
  fs.mkdirSync(layouts, { recursive: true });
  // KDL treats backslash as a string escape, so paths must use forward slashes.
  const layoutDirKdl = layouts.replace(/\\/g, '/');
  fs.writeFileSync(path.join(layouts, 'bare.kdl'), 'layout {\n    pane\n}\n');
  fs.writeFileSync(path.join(dir, 'config.kdl'), [
    '// Generated by Hearthbay (lib/zellij-backend.js) on every server start.',
    '// Do not edit — set HEARTHBAY_ZELLIJ_CONFIG to use your own config.',
    'default_mode "locked"',
    'keybinds clear-defaults=true {',
    '}',
    'pane_frames false',
    'simplified_ui true',
    'mouse_mode false',
    'session_serialization false',
    'show_release_notes false',
    'show_startup_tips false',
    `layout_dir "${layoutDirKdl}"`,
    'default_layout "bare"',
    // Pane shell. Zellij's Windows default is cmd.exe; HEARTHBAY_ZELLIJ_SHELL
    // switches it (e.g. "powershell", "pwsh", or a full path). Quotes are
    // stripped: the value lands inside a KDL string.
    ...(process.env.HEARTHBAY_ZELLIJ_SHELL
      ? [`default_shell "${process.env.HEARTHBAY_ZELLIJ_SHELL.replace(/"/g, '').replace(/\\/g, '/')}"`]
      : []),
    '',
  ].join('\n'));
  return path.join(dir, 'config.kdl');
}

class ZellijBackend {
  constructor(opts = {}) {
    this.bin = resolveBin(process.env.HEARTHBAY_ZELLIJ || opts.bin || 'zellij');
    // Every zellij process — CLI actions, the midwife, the keeper, attach
    // clients — runs against the embedded config (see ensureEmbeddedConfig).
    // Skipped when exec is injected (unit tests): no filesystem writes there.
    this.configPath = opts.configPath || (opts.exec ? null : ensureEmbeddedConfig());
    this.env = this.configPath
      ? { ...process.env, ZELLIJ_CONFIG_FILE: this.configPath }
      : process.env;
    // exec is injectable for unit tests (fake CLI). The timeout is not a nicety:
    // ZellijWatcher's tick is single-flight, so a CLI call that never returns
    // leaves an await that never settles, the tick's `finally` never runs, and
    // the watcher is wedged for the life of the process — no keeper respawn, no
    // bell mirroring, no activity (#121). A killed child rejects instead, which
    // the loop already handles. Healthy calls are milliseconds; this only ever
    // fires on a hang.
    this.execTimeoutMs = opts.execTimeoutMs
      || Math.max(1000, parseInt(process.env.HEARTHBAY_ZELLIJ_TIMEOUT_MS, 10) || EXEC_TIMEOUT_MS);
    this.exec = opts.exec || ((args, cb) =>
      execFile(this.bin, args, {
        maxBuffer: 8 * 1024 * 1024, env: this.env, timeout: this.execTimeoutMs, killSignal: 'SIGKILL',
      }, cb));
    this.execSync = opts.execSync || ((args) =>
      execFileSync(this.bin, args, {
        encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: this.env,
        timeout: this.execTimeoutMs, killSignal: 'SIGKILL',
      }));
    // Sessions we watch — remembered from bellSource()/listWindows() so the
    // synchronous listPanes() (worktree attribution) knows what to scan.
    this.sessions = [];
    this.watcher = null;
    // "Copy mode" is a fiction here: zellij scrolls a pane without a mode, so
    // enterCopyMode() just flags the target and sendKeys() translates
    // PageUp/PageDown into scroll actions while the flag is set (see below).
    this.scrolling = new Set(); // "session:index" currently in scroll mode
    // Panes whose scrolling goes through the app via wheel events rather than
    // the engine's scrollback (#120). Set when engine scroll proves to be a
    // no-op on a full viewport; cleared when the pane returns to the live tail.
    this.wheelPanes = new Set(); // "session:tabId"
    // Short-lived list-panes/list-tabs cache so a burst of sendKeys (a chord,
    // a scroll gesture) doesn't spawn a zellij process per keystroke.
    this._cache = new Map(); // key -> { ts, promise }
  }

  _run(args) {
    return new Promise((resolve, reject) => {
      this.exec(args, (err, stdout, stderr) => {
        if (err) return reject(new Error(`zellij ${args[0] === '--session' ? args.slice(2).join(' ') : args.join(' ')} failed: ${(stderr || err.message || '').trim()}`));
        resolve(stdout);
      });
    });
  }

  _action(session, args) {
    return this._run(['--session', session, 'action', ...args]);
  }

  _cached(key, ttlMs, fn) {
    const hit = this._cache.get(key);
    const now = Date.now();
    if (hit && now - hit.ts < ttlMs) return hit.promise;
    const promise = fn().catch((err) => { this._cache.delete(key); throw err; });
    this._cache.set(key, { ts: now, promise });
    return promise;
  }

  // All panes of a session, parsed from `action list-panes -a -j`.
  _panes(session) {
    return this._cached(`panes:${session}`, 400, async () => {
      const out = await this._action(session, ['list-panes', '-a', '-j']);
      return JSON.parse(out);
    });
  }

  _tabs(session) {
    return this._cached(`tabs:${session}`, 400, async () => {
      const out = await this._action(session, ['list-tabs', '-a', '-j']);
      return JSON.parse(out);
    });
  }

  // The terminal pane of a tab addressed by stable tab id or tab name.
  // ref === null resolves the focused tab's pane (target "session"). Retries
  // briefly: the launch-command sendKeys lands right after newWindow, when the
  // fresh tab's pane may not be listed yet.
  async _panForTab(session, ref, attempts = 4) {
    for (let i = 0; i < attempts; i++) {
      const panes = await this._panes(session);
      const terms = panes.filter((p) => !p.is_plugin && !p.exited);
      let pane = null;
      if (ref === null || ref === undefined) {
        pane = terms.find((p) => p.is_focused) || terms[0];
      } else if (/^\d+$/.test(String(ref))) {
        pane = terms.find((p) => String(p.tab_id) === String(ref));
      } else {
        pane = terms.find((p) => p.tab_name === ref);
      }
      if (pane) return pane;
      this._cache.delete(`panes:${session}`);
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`no terminal pane for ${session}:${ref}`);
  }

  // tmux-style target string -> { session, ref }. Accepts "session",
  // "session:index" and "session:name" — the three shapes server.js produces.
  _parseTarget(target) {
    const s = String(target);
    const colon = s.indexOf(':');
    if (colon === -1) return { session: s, ref: null };
    return { session: s.slice(0, colon), ref: s.slice(colon + 1) };
  }

  async _paneIdForTarget(target) {
    const { session, ref } = this._parseTarget(target);
    const pane = await this._panForTab(session, ref);
    return { session, paneId: `terminal_${pane.id}`, tabId: pane.tab_id, pane };
  }

  // ---- scrolling a TUI (#120) ----------------------------------------------
  //
  // Zellij renders its own grid rather than passing the app's byte stream
  // through, so an app's "mouse reporting on" (DECSET 1000/1006) never reaches
  // the browser's xterm. The client therefore always sees mouseTrackingMode
  // 'none' and always asks for engine scrollback — which for an agent TUI on
  // the alternate screen holds the pre-TUI shell output, not the transcript.
  // Measured on the host: engine scroll-up on a Claude pane changes nothing,
  // while a wheel event scrolls it fine.
  //
  // So: try the engine's scrollback first, and if the viewport did not move,
  // hand the app a wheel instead. The guard against typing raw escape bytes at
  // a bare shell prompt is that a pane with nothing to scroll is nearly empty,
  // while a full-screen TUI fills its viewport. Measured margins on this host:
  //
  //   shell + scrollback -> engine scroll works, never reaches the fallback
  //   shell, fresh prompt -> engine no-op, 1/50 rows used   -> no wheel
  //   agent TUI           -> engine no-op, 47/50 rows used  -> wheel
  //
  // Panes scrolled by wheel are remembered, because scrolling back down has to
  // use the same mechanism: the engine's scroll-down would not move an app that
  // is managing its own viewport.
  _wheelBytes(dir) {
    // SGR mouse: ESC [ < 64 ; col ; row M is wheel-up, 65 is wheel-down. The
    // coordinates only have to land inside the pane.
    const seq = `\x1b[<${dir < 0 ? 64 : 65};8;8M`;
    return Array.from(Buffer.from(seq, 'utf8'), (b) => String(b));
  }

  async _wheel(session, paneId, dir, n) {
    for (let i = 0; i < n; i++) {
      await this._action(session, ['write', '--pane-id', paneId, ...this._wheelBytes(dir)]);
    }
  }

  // Does this pane look like a full-screen app (worth handing a wheel to) as
  // opposed to a shell sitting at a prompt with nothing above it?
  _looksFullScreen(screen, pane) {
    const rows = (pane && (pane.pane_content_rows || pane.pane_rows)) || 0;
    if (!rows) return false;
    const used = String(screen).split('\n').filter((l) => l.trim()).length;
    return used > rows / 2;
  }

  async _scrollUpOrWheel(session, paneId, pane, action, n) {
    const key = `${session}:${pane.tab_id}`;
    if (this.wheelPanes.has(key)) return this._wheel(session, paneId, -1, n);

    const before = await this._action(session, ['dump-screen', '--pane-id', paneId]);
    for (let i = 0; i < n; i++) await this._action(session, [action, '--pane-id', paneId]);
    const after = await this._action(session, ['dump-screen', '--pane-id', paneId]);
    if (before !== after) return;              // real scrollback moved; done
    if (!this._looksFullScreen(after, pane)) return;  // nothing to scroll at all
    this.wheelPanes.add(key);
    await this._wheel(session, paneId, -1, n);
  }

  async _scrollDownOrWheel(session, paneId, pane, action, n) {
    const key = `${session}:${pane.tab_id}`;
    if (this.wheelPanes.has(key)) return this._wheel(session, paneId, 1, n);
    for (let i = 0; i < n; i++) await this._action(session, [action, '--pane-id', paneId]);
  }

  // ---- listing -----------------------------------------------------------

  // list-sessions lines look like "name [Created 5s ago]" — or, for a dead
  // resurrectable session, "name [...] (EXITED - attach to resurrect)". Only
  // non-EXITED lines count as live everywhere.
  _parseLiveSessions(out) {
    const live = new Set();
    for (const line of String(out).split(/\r?\n/)) {
      if (!line || line.includes('EXITED')) continue;
      const name = line.split(' ')[0];
      if (name) live.add(name);
    }
    return live;
  }

  async _liveSessions() {
    try {
      return this._parseLiveSessions(await this._run(['list-sessions', '-n']));
    } catch (_) {
      return new Set(); // "no active sessions" exits non-zero
    }
  }

  async _sessionAlive(session) {
    return (await this._liveSessions()).has(session);
  }

  async listWindows(sessions) {
    this.sessions = sessions;
    const results = await Promise.all(sessions.map((s) => this._windowsFor(s)));
    return results.flat();
  }

  async _windowsFor(session) {
    let tabs, panes;
    try {
      [tabs, panes] = await Promise.all([this._tabs(session), this._panes(session)]);
    } catch (_) {
      return []; // session doesn't exist / zellij not running
    }
    const now = Date.now();
    const paneByTab = new Map();
    for (const p of panes) {
      if (p.is_plugin || p.exited) continue;
      if (!paneByTab.has(p.tab_id)) paneByTab.set(p.tab_id, p);
    }
    return tabs.map((t) => {
      const pane = paneByTab.get(t.tab_id);
      const lastActivity = this.watcher ? this.watcher.lastActivity(session, t.tab_id) : 0;
      return {
        session,
        index: t.tab_id,
        name: t.name,
        // Zellij latches background-tab bells natively; the watcher mirrors the
        // flag every tick and layers clear-on-view on top.
        hasBell: this.watcher
          ? this.watcher.hasBell(session, t.tab_id)
          : !!t.has_bell_notification,
        isRunning: lastActivity > 0 && now - lastActivity < RUNNING_THRESHOLD_MS,
        path: pane ? normalizeCwd(pane.pane_cwd) : '',
        // Seconds, matching the tmux backend's window_activity units.
        lastActivity: Math.floor(lastActivity / 1000),
      };
    });
  }

  hasSession(session) {
    return this._sessionAlive(session);
  }

  // ---- create / kill ------------------------------------------------------

  // On Windows the zellij server only starts under a real ConPTY client, so a
  // detached creation needs a short-lived node-pty "midwife": attach --create,
  // wait for the session to list, rename the initial tab, then kill the
  // client. The server survives client-less from then on (verified on the
  // deployment host); the bell watcher re-attaches its keeper within a tick.
  async newSession(session, { name, cwd } = {}) {
    // A dead (EXITED) session with this name would be resurrected by
    // `attach --create` — replayed tabs and all. The caller asked for a fresh
    // session (hasSession() said none is live), so purge the corpse first.
    try {
      const out = await this._run(['list-sessions', '-n']);
      const dead = String(out).split(/\r?\n/).some((l) => l.split(' ')[0] === session && l.includes('EXITED'));
      if (dead) await this._run(['delete-session', session, '--force']);
    } catch (_) { /* no sessions at all */ }
    const pty = require('node-pty');
    const term = pty.spawn(this.bin, ['attach', '--create', session], ptySpawnOpts({
      name: 'xterm-256color', cols: 200, rows: 50,
      cwd: cwd || process.env.HOME || os.homedir(),
      env: this.env,
    }));
    term.onData(() => {});
    try {
      let up = false;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (await this._sessionAlive(session)) { up = true; break; }
      }
      if (!up) throw new Error(`zellij session ${session} did not start`);
      // Give the initial tab a beat to spawn its shell pane, then name it.
      await new Promise((r) => setTimeout(r, 750));
      if (name) {
        const tabs = await this._tabs(session);
        if (tabs.length) {
          await this._action(session, ['rename-tab-by-id', String(tabs[0].tab_id), name]);
        }
      }
    } finally {
      try { term.kill(); } catch (_) {}
      this._cache.clear();
    }
  }

  async newWindow(session, { name, cwd } = {}) {
    const args = ['new-tab'];
    if (name) args.push('--name', name);
    if (cwd) args.push('--cwd', cwd);
    await this._action(session, args);
    this._cache.clear();
  }

  async killWindow(session, index) {
    await this._action(session, ['close-tab-by-id', String(index)]);
    this._cache.clear();
    if (this.watcher) this.watcher.clear(session, index);
    // Closing the last real tab leaves only the park tab; the watcher's next
    // tick drops it so the empty session can die (kill-last-window semantics).
  }

  async paneCwd(session, index) {
    const pane = await this._panForTab(session, index);
    const dir = normalizeCwd(pane.pane_cwd);
    if (!dir) throw new Error('No working directory');
    return dir;
  }

  // ---- input --------------------------------------------------------------

  sendKeys(target, ...keys) {
    this._sendKeysAsync(target, keys).catch(() => {});
  }

  async _sendKeysAsync(target, keys) {
    const { session, paneId, tabId, pane } = await this._paneIdForTarget(target);
    const scrollKey = `${session}:${tabId}`;
    for (const key of keys) {
      // While the target is in our scroll fiction, PageUp/PageDown drive the
      // viewport (tmux copy-mode parity) instead of reaching the app; Escape
      // is swallowed like copy-mode swallows it. Everything else is a real key.
      if (this.scrolling.has(scrollKey)) {
        if (key === 'PageUp') { await this._scrollUpOrWheel(session, paneId, pane, 'page-scroll-up', 1); continue; }
        if (key === 'PageDown') { await this._scrollDownOrWheel(session, paneId, pane, 'page-scroll-down', 1); continue; }
        if (key === 'Escape') continue;
      }
      // tmux send-keys types any token that isn't a named key as literal text
      // (that's how the tool-launch command reaches a new window). Zellij
      // rejects unknown key names instead, so route those through write-chars.
      if (isNamedKey(key)) {
        await this._action(session, ['send-keys', '--pane-id', paneId, toZellijKey(key)]);
      } else {
        await this._action(session, ['write-chars', '--pane-id', paneId, key]);
      }
    }
  }

  sendLiteral(target, text, cb) {
    const done = (err) => { if (cb) cb(err || null); };
    this._paneIdForTarget(target)
      .then(({ session, paneId }) => {
        // write-chars would parse a leading "-" as a flag; feed such text as
        // raw bytes instead. (clap's "--" separator is not honored here.)
        if (/^-/.test(text)) {
          const bytes = Array.from(Buffer.from(text, 'utf8'), (b) => String(b));
          return this._action(session, ['write', '--pane-id', paneId, ...bytes]);
        }
        return this._action(session, ['write-chars', '--pane-id', paneId, text]);
      })
      .then(() => done(), (err) => done(err));
  }

  sendChord(target, tokens) {
    this._paneIdForTarget(target)
      .then(({ session, paneId }) =>
        this._action(session, ['send-keys', '--pane-id', paneId, ...tokens.map(toZellijKey)]))
      .catch(() => {});
  }

  enterCopyMode(target) {
    // No mode to enter: flag the target so subsequent PageUp/PageDown (sent by
    // the scroll-up action) translate to viewport scrolls.
    this._paneIdForTarget(target)
      .then(({ session, tabId }) => this.scrolling.add(`${session}:${tabId}`))
      .catch(() => {});
  }

  sendCopyCommand(target, ...args) {
    this._copyCommandAsync(target, args).catch(() => {});
  }

  async _copyCommandAsync(target, args) {
    const { session, paneId, tabId, pane } = await this._paneIdForTarget(target);
    const scrollKey = `${session}:${tabId}`;
    // The seam's copy commands are tmux-shaped: "cancel", or "-N <n> scroll-up"
    // / "-N <n> scroll-down" (see ALLOWED_ACTIONS in server.js).
    let n = 1;
    let cmd = args[0];
    if (cmd === '-N') { n = Math.max(1, parseInt(args[1], 10) || 1); cmd = args[2]; }
    if (cmd === 'cancel') {
      this.scrolling.delete(scrollKey);
      if (this.wheelPanes.has(scrollKey)) {
        // The app owns its viewport, so there is no scroll offset for us to
        // reset — walk it back to the tail with wheel-downs. Extra ones are a
        // no-op once the app is already there.
        this.wheelPanes.delete(scrollKey);
        await this._wheel(session, paneId, 1, WHEEL_RETURN_STEPS);
        return;
      }
      await this._action(session, ['scroll-to-bottom', '--pane-id', paneId]);
      return;
    }
    if (cmd === 'scroll-up') {
      this.scrolling.add(scrollKey);
      await this._scrollUpOrWheel(session, paneId, pane, 'scroll-up', n);
      return;
    }
    if (cmd === 'scroll-down') {
      // A no-op at the live tail, like tmux's scroll-down outside copy-mode.
      await this._scrollDownOrWheel(session, paneId, pane, 'scroll-down', n);
    }
  }

  async capturePane(session, index, { scrollback } = {}) {
    const pane = await this._panForTab(session, index);
    const paneId = `terminal_${pane.id}`;
    if (!scrollback) {
      return this._action(session, ['dump-screen', '--pane-id', paneId]);
    }
    const full = await this._action(session, ['dump-screen', '--pane-id', paneId, '--full']);
    if (scrollback === 'all') return full;
    // tmux -S -N means "N lines above the viewport to the end": approximate
    // with the last N + viewport-height lines of the full dump.
    const rows = pane.pane_content_rows || pane.pane_rows || 0;
    const lines = full.split('\n');
    const keep = Number(scrollback) + rows;
    return lines.length > keep ? lines.slice(-keep).join('\n') : full;
  }

  async paste(target, text, { submit } = {}) {
    const { session, paneId } = await this._paneIdForTarget(target);
    // `action paste` takes the text as an argument, so unlike tmux's
    // load-buffer there is no stdin route; chunk to stay clear of the Windows
    // ~32KB argv ceiling. Each chunk is its own bracketed paste, which target
    // apps treat as consecutive pastes.
    const CHUNK = 8000;
    for (let i = 0; i < text.length; i += CHUNK) {
      await this._action(session, ['paste', '--pane-id', paneId, text.slice(i, i + CHUNK)]);
    }
    if (submit) {
      // Breathe before the Enter: a CR landing on the heels of a bracketed
      // paste gets coalesced into the paste by TUI apps (Claude inserts a
      // newline instead of submitting — observed on the deployment host).
      await new Promise((r) => setTimeout(r, 250));
      await this._action(session, ['write', '--pane-id', paneId, '13']);
    }
  }

  // ---- attach ---------------------------------------------------------------

  spawnAttach(session, index, { cols, rows, cwd, env } = {}) {
    const pty = require('node-pty');
    // Select the target tab before the client lands so it renders the right
    // window immediately. Like `tmux attach -t session:index`, this moves the
    // session's current tab for co-attached clients too.
    try {
      this.execSync(['--session', session, 'action', 'go-to-tab-by-id', String(index)]);
    } catch (_) { /* tab may already be current, or resolve after attach */ }
    const term = pty.spawn(this.bin, ['attach', session], ptySpawnOpts({
      name: 'xterm-256color', cols, rows, cwd,
      // The embedded config governs client-side behavior too (locked mode,
      // cleared keybinds), so it must reach attach clients, not just the
      // session server.
      env: this.configPath ? { ...(env || process.env), ZELLIJ_CONFIG_FILE: this.configPath } : env,
    }));
    // Re-assert shortly after the client lands: the watcher may have parked
    // the session in the window between the go-to above and the attach.
    setTimeout(() => {
      try { this.execSync(['--session', session, 'action', 'go-to-tab-by-id', String(index)]); } catch (_) {}
    }, 600);
    return term;
  }

  // ---- worktree attribution -------------------------------------------------

  // Zellij exposes no pane pid, but it does expose a live pane cwd — panes here
  // carry { cwd } instead of { pid } and worktrees.js attributes on it directly.
  listPanes() {
    const panes = [];
    let names;
    try {
      names = this.execSync(['list-sessions', '-n']);
    } catch (_) {
      return [];
    }
    const live = this._parseLiveSessions(names);
    for (const session of this.sessions) {
      if (!live.has(session)) continue;
      let parsed;
      try {
        parsed = JSON.parse(this.execSync(['--session', session, 'action', 'list-panes', '-a', '-j']));
      } catch (_) {
        continue;
      }
      for (const p of parsed) {
        if (p.is_plugin || p.exited) continue;
        panes.push({
          paneId: `terminal_${p.id}`,
          session,
          index: p.tab_id,
          name: p.tab_name,
          pid: null,
          cwd: normalizeCwd(p.pane_cwd),
        });
      }
    }
    return panes;
  }

  windowStartDir(_session, _index) {
    return null; // live pane_cwd is available; no tracked fallback needed
  }

  bellSource(sessions) {
    this.sessions = sessions;
    if (!this.watcher) {
      this.watcher = new ZellijWatcher(sessions, { backend: this });
    }
    return this.watcher;
  }
}

// ZellijWatcher — bell + activity source and session shepherd. Its tick:
//   1. keeps a hidden "keeper" client attached to each live session, without
//      which has_bell_notification never latches (zero-client sessions drop
//      bells on the floor — spiked on the host);
//   2. maintains the _bell-park tab and parks the session on it whenever no
//      real client is attached, so every agent tab is background and its bell
//      latches; drops the park tab when no agent tabs remain so the session
//      can die naturally;
//   3. mirrors per-tab has_bell_notification into the bells set (zellij itself
//      clears the flag when a tab is viewed — clear-on-view for free);
//   4. hashes each agent pane's viewport (dump-screen) every tick as the
//      activity signal: a changed hash means the pane repainted since last
//      tick. Focus-independent, unlike `subscribe`, which goes silent for
//      background tabs whenever a client is attached.
class ZellijWatcher {
  constructor(sessions, opts = {}) {
    this.sessions = sessions;
    this.backend = opts.backend;
    this.tickMs = opts.tickMs || 1500;
    // Larger than any real client so that, under zellij's shared sizing, the
    // keeper never becomes the constraining (smallest) viewport — the #73
    // concern transposed.
    this.keeperCols = opts.keeperCols || 220;
    this.keeperRows = opts.keeperRows || 55;
    this.bells = new Set();       // "session:tabId"
    this.keepers = new Map();     // session -> pty
    this.activity = new Map();    // "session:tabId" -> ms timestamp
    this.screenHash = new Map();  // "session:tabId" -> last viewport hash
    this.timer = null;
    this.stopped = false;
    this.inTick = false;
    // Stuck-tick watchdog (#121). The exec timeout above should make a hang
    // impossible, but `inTick` guarding the whole loop means ANY await that
    // never settles kills bells and activity for the life of the process — a
    // silent, permanent failure. So bound the tick itself too: past this, the
    // in-flight tick is abandoned and a fresh one is allowed to start.
    this.stuckMs = opts.stuckMs || Math.max(20_000, this.tickMs * 12);
    this.tickStartedAt = 0;
    // Generation counter, so an abandoned tick that settles later can't clear
    // the flag out from under the tick that replaced it.
    this.tickId = 0;
    this.stuckTicks = 0;   // observability: how often the watchdog has fired
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    this._tick();
    this.timer = setInterval(() => this._tick(), this.tickMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const term of this.keepers.values()) {
      try { term.kill(); } catch (_) {}
    }
    this.keepers.clear();
  }

  hasBell(session, index) {
    return this.bells.has(`${session}:${Number(index)}`);
  }

  clear(session, index) {
    this.bells.delete(`${session}:${Number(index)}`);
  }

  lastActivity(session, tabId) {
    return this.activity.get(`${session}:${tabId}`) || 0;
  }

  async _tick() {
    if (this.stopped) return;
    if (this.inTick) {
      // A tick still in flight past the watchdog window is presumed hung on an
      // await that will never settle. Abandon it rather than let it wedge the
      // watcher forever; the generation counter keeps its late `finally` from
      // clearing the flag for whatever tick replaced it.
      if (!this.tickStartedAt || Date.now() - this.tickStartedAt < this.stuckMs) return;
      this.stuckTicks++;
      console.error(`zellij watcher: tick stuck for ${Date.now() - this.tickStartedAt}ms, abandoning it (${this.stuckTicks} so far)`);
    }
    const id = ++this.tickId;
    this.inTick = true;
    this.tickStartedAt = Date.now();
    try {
      const be = this.backend;
      const names = await be._liveSessions();
      const live = this.sessions.filter((s) => names.has(s));

      for (const [session, term] of this.keepers) {
        if (!live.includes(session)) {
          try { term.kill(); } catch (_) {}
          this.keepers.delete(session);
        }
      }

      for (const session of live) {
        await this._reconcile(session);
      }

      // Drop bells/activity of vanished sessions.
      const liveSet = new Set(live);
      for (const key of [...this.bells]) {
        if (!liveSet.has(key.slice(0, key.lastIndexOf(':')))) this.bells.delete(key);
      }
    } finally {
      // Only the newest tick owns the flag — a stale tick settling late must
      // not declare the loop idle while its replacement is still running.
      if (this.tickId === id) this.inTick = false;
    }
  }

  async _reconcile(session) {
    const be = this.backend;
    let tabs, panes;
    try {
      // Bypass the backend's read cache: parking decisions need fresh state.
      tabs = JSON.parse(await be._action(session, ['list-tabs', '-a', '-j']));
      panes = JSON.parse(await be._action(session, ['list-panes', '-a', '-j']));
    } catch (_) {
      return;
    }
    const park = tabs.find((t) => t.name === PARK_WINDOW);
    const real = tabs.filter((t) => t.name !== PARK_WINDOW);

    // No agent tabs left: close the park tab so the session can end, and let
    // the keeper die with it.
    if (real.length === 0) {
      if (park) await be._action(session, ['close-tab-by-id', String(park.tab_id)]).catch(() => {});
      return;
    }

    // Keeper: one hidden attached client, required for bells to latch at all.
    let keeper = this.keepers.get(session);
    if (!keeper || keeper.__exited) {
      keeper = this._spawnKeeper(session);
      if (!keeper) return;
    }
    // A keeper that just (re)spawned may not be in list-clients yet, which
    // would make the arithmetic below mistake a real viewer for the keeper and
    // park the tab they're watching. Let it settle before trusting the count.
    if (Date.now() - keeper.__since < 2 * this.tickMs) return;

    // Count real (non-keeper) clients.
    let clientRows = 0;
    try {
      const out = await be._action(session, ['list-clients']);
      clientRows = out.split(/\r?\n/).filter(Boolean).length - 1; // minus header
    } catch (_) {
      clientRows = 0;
    }
    const realClients = Math.max(0, clientRows - 1); // minus the keeper

    if (realClients === 0) {
      // Nobody watching. Ensure the park tab exists — new-tab focuses it, which
      // IS the parking — and park on it if something else is active. Creating
      // or switching tabs here is safe precisely because no client is viewing.
      if (!park) {
        await be._action(session, ['new-tab', '--name', PARK_WINDOW]).catch(() => {});
      } else {
        const active = tabs.find((t) => t.active);
        if (!active || active.tab_id !== park.tab_id) {
          await be._action(session, ['go-to-tab-by-id', String(park.tab_id)]).catch(() => {});
        }
      }
    }

    // Mirror zellij's latched bell flags. The active tab's flag is cleared by
    // zellij when it's viewed, so re-mirroring implements clear-on-view.
    for (const t of real) {
      const key = `${session}:${t.tab_id}`;
      if (t.has_bell_notification) this.bells.add(key);
      else this.bells.delete(key);
    }

    await this._scanActivity(session, panes);
  }

  // Activity = "the pane repainted since last tick": dump each agent pane's
  // viewport and compare a hash against the previous tick's. The first sight
  // of a pane only seeds the hash (no false 'running' on watcher start).
  async _scanActivity(session, panes) {
    const be = this.backend;
    const terms = panes.filter((p) => !p.is_plugin && !p.exited && p.tab_name !== PARK_WINDOW);
    await Promise.all(terms.map(async (p) => {
      let screen;
      try {
        screen = await be._action(session, ['dump-screen', '--pane-id', `terminal_${p.id}`]);
      } catch (_) {
        return;
      }
      const key = `${session}:${p.tab_id}`;
      const hash = crypto.createHash('md5').update(screen).digest('hex');
      const prev = this.screenHash.get(key);
      this.screenHash.set(key, hash);
      if (prev !== undefined && prev !== hash) this.activity.set(key, Date.now());
    }));
  }

  _spawnKeeper(session) {
    let pty;
    try {
      pty = require('node-pty');
    } catch (_) {
      return null;
    }
    let term;
    try {
      term = pty.spawn(this.backend.bin, ['attach', session], ptySpawnOpts({
        name: 'xterm-256color',
        cols: this.keeperCols, rows: this.keeperRows,
        cwd: os.homedir(), env: this.backend.env,
      }));
    } catch (_) {
      return null;
    }
    term.onData(() => {});
    term.onExit(() => { term.__exited = true; });
    term.__since = Date.now();
    this.keepers.set(session, term);
    return term;
  }
}

module.exports = { ZellijBackend, ZellijWatcher, toZellijKey, normalizeCwd };
