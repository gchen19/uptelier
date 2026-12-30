// `uptel` CLI (#135): Uptelier's terminals from a terminal. It talks to
// upteld, or, where the server runs on tmux, drives tmux (ls, new, attach,
// kill, screen, log).
//
//   uptel [--ns=NS] [--state-dir=DIR] <command> [...]
//     ls [--json]                       list windows
//     new [-s S] [-n N] [-c DIR] [-a] [-- cmd args…]
//                                       create a window (prints its target; -a attaches)
//     run [--shell PROGRAM] [-d] AGENT [args…]
//                                       start an agent in a window and attach (run-agent.js); exit
//                                       code 97: run it here instead, this is no place for a window
//     attach [--passive] [--no-prefix] [TARGET]
//                                       attach (Ctrl-B d detach, n/p next/prev, Ctrl-B Ctrl-B literal)
//                                       --passive: don't take the window's size until you type
//                                       --no-prefix: every key goes to the window (inside tmux)
//     kill TARGET | screen TARGET [--json] | log TARGET
//     stats | start | shutdown [--if-idle] | version
//     upgrade [--now] [--no-wait]       restart upteld on this checkout's staged version
//     install-task | uninstall-task     logon Scheduled Task that starts upteld
//     admin install | passphrase | status | uninstall
//                                       administrator terminals on Windows (admin.js)
//   --admin before a command talks to that elevated upteld; it asks for the
//   passphrase when locked.
//
// TARGET is "session:index", "session:name" or "session" (its newest window).
// Environment: UPTELD_NS, UPTELD_STATE_DIR, UPTELD_NO_AUTOSTART=1,
// UPTELD_SPAWN=wmi|detached.

const path = require('path');
const P = require('./protocol');
const { adoptEnv } = require('../old-names');
const { connect, defaultNs } = require('./client');

const PREFIX = 0x02; // Ctrl-B
const USAGE = `usage: uptel [--ns=NS] [--state-dir=DIR] <command>
  ls [--json]
  new [-s SESSION] [-n NAME] [-c DIR] [-a] [-- cmd args...]
  run [--shell PROGRAM] [-d] AGENT [args...]
                             start an agent (claude, codex, ...) in a window of its own and attach;
                             for the wrappers in profile.example.ps1, profile.example.cmd and
                             bashrc.example. -d: don't attach. Exit code 97: run it right here
  attach [--passive] [--no-prefix] [TARGET]
                             Ctrl-B d detach, Ctrl-B n/p next/prev window, Ctrl-B Ctrl-B literal Ctrl-B
                             --passive    view without taking the window's size until you type
                             --no-prefix  pass every key through (for use inside tmux)
  kill TARGET
  screen TARGET [--json]
  log TARGET
  stats
  start                      start upteld if it is not running
  shutdown [--if-idle]       stop upteld (kills every window unless --if-idle)
  upgrade [--now] [--no-wait]
  install-task | uninstall-task
  admin install|passphrase|status|uninstall
                             administrator terminals (Windows, from an elevated prompt)
  --admin <command>          run ls/new/attach/... on the administrator upteld
  version`;

// Terminal state the attach client restores on the way out.
const RESTORE = '\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l'
  + '\x1b[?2004l\x1b[?1004l\x1b[?1l\x1b>\x1b[?25h\x1b[0m'
  // kitty and modifyOtherKeys keyboards, synchronized output, cursor shape
  + '\x1b[<99u\x1b[=0u\x1b[>4;0m\x1b[?2026l\x1b[0 q'
  // charset, wrapping, origin mode, margins (setting those moves the cursor)
  + '\x1b(B\x0f\x1b[?7h\x1b[?6l\x1b7\x1b[r\x1b8';

// A key as terminals write it once a program has turned on the kitty protocol
// (ESC[98;5u) or modifyOtherKeys (ESC[27;5;98~).
const KEY_RE = /\x1b\[(?:(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d*)(?::(\d+))?)?(?:;[\d:]*)?u|27;(\d+);(\d+)~)/y;

// Next key in s (latin1) at i, for finding the prefix and what follows it:
// { len, key: 'd' | '^B' | ..., skip }. skip: a release or a modifier by itself.
function readKey(s, i) {
  if (s[i] === '\x1b') {
    KEY_RE.lastIndex = i;
    const m = KEY_RE.exec(s);
    if (m) {
      const code = +(m[7] || m[3] || m[1]); // m[3]: the key on a Latin layout
      const mods = (+(m[6] || m[4]) || 1) - 1 & ~192; // without Caps and Num Lock
      const ch = code < 128 ? String.fromCharCode(code) : '';
      return {
        len: m[0].length,
        key: mods === 0 ? ch : mods === 4 && ch === 'b' ? '^B' : '',
        skip: m[5] === '3' || (code >= 57358 && code <= 57454),
      };
    }
  }
  return { len: 1, key: s.charCodeAt(i) === PREFIX ? '^B' : s[i], skip: false };
}

// The end of what upteld sends first (RESET in daemon.js): it empties the
// scrollback, which here is the user's own terminal's.
const CLEAR_HISTORY = '\x1b[H\x1b[2J\x1b[3J';
const HISTORY_LINES = 1000;

// A Windows console begins by asking its terminal for keys as Windows has them
// (win32-input-mode). That is between it and upteld: the console this runs in
// would obey, and Ctrl-B then comes as ESC[66;48;2;1;8;1_. Who attaches to a
// window at its start (`run`, `new -a`) gets to see it. -> a filter for output.
const WIN32_KEYS = '\x1b[?9001h';
function withoutWin32Keys() {
  let held = Buffer.alloc(0); // the start of one, at the end of the last piece
  return (d) => {
    let b = held.length ? Buffer.concat([held, d]) : d;
    for (let i; (i = b.indexOf(WIN32_KEYS)) >= 0;) b = Buffer.concat([b.subarray(0, i), b.subarray(i + WIN32_KEYS.length)]);
    let n = Math.min(b.length, WIN32_KEYS.length - 1);
    while (n && b.toString('latin1', b.length - n) !== WIN32_KEYS.slice(0, n)) n--;
    held = Buffer.from(b.subarray(b.length - n));
    return b.subarray(0, b.length - n);
  };
}

class UsageError extends Error {}

function parseGlobal(argv) {
  const opts = { ns: defaultNs(), stateDir: P.defaultStateDir() };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest.push(...argv.slice(i)); break; }
    if (a === 'run' && !rest.length) { rest.push(...argv.slice(i)); break; } // the rest is the agent's
    let m;
    if ((m = /^--ns=(.*)$/.exec(a))) { opts.ns = m[1]; opts.explicit = true; }
    else if (a === '--ns') { opts.ns = argv[++i]; opts.explicit = true; }
    else if ((m = /^--state-dir=(.*)$/.exec(a))) { opts.stateDir = m[1]; opts.explicit = true; }
    else if (a === '--state-dir') { opts.stateDir = argv[++i]; opts.explicit = true; }
    else if (a === '--admin') opts.admin = true;
    else rest.push(a);
  }
  P.validNs(opts.ns);
  return { opts, rest };
}

// Claude started here gets the chat view's hooks, like one started in the app,
// so the phone shows the conversation as messages. The server writes the file.
function withChatHooks(cmd, env = process.env) {
  if (!cmd.length || !/^claude(\.cmd|\.exe)?$/i.test(cmd[0]) || cmd.some((a) => /^--settings(=|$)/.test(a))) return cmd;
  const file = path.join(require('../claude-transcript').settingsDir(env), 'claude-chat-settings.json');
  return require('fs').existsSync(file) ? [cmd[0], '--settings', file, ...cmd.slice(1)] : cmd;
}

function parseNew(argv, out = process.stdout) {
  const o = { session: 'main' };
  const dd = argv.indexOf('--');
  const flags = dd >= 0 ? argv.slice(0, dd) : argv;
  let cmd = dd >= 0 ? argv.slice(dd + 1) : [];
  let attach = false;
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f === '-s') o.session = flags[++i];
    else if (f === '-n') o.name = flags[++i];
    else if (f === '-c') o.cwd = flags[++i];
    else if (f === '-a') attach = true;
    else if (dd < 0 && !f.startsWith('-')) { cmd = flags.slice(i); break; } // PowerShell drops a bare "--"
    else throw new UsageError(`new: unknown flag ${f}`);
  }
  cmd = withChatHooks(cmd);
  if (cmd.length) { o.cmd = cmd[0]; o.args = cmd.slice(1); }
  o.cwd = path.resolve(o.cwd || process.cwd());
  o.cols = out.columns || 120;
  o.rows = out.rows || 30;
  return { req: o, attach };
}

function fmtWindow(w) {
  const flags = [];
  if (w.bell) flags.push('BELL');
  if (w.clients) flags.push(`attached=${w.clients}`);
  return `${w.target}\t${w.name}\t${w.cols}x${w.rows}${flags.length ? '\t' + flags.join(' ') : ''}`;
}

// Interactive attach. Resolves with the exit message once detached/exited.
function attach(client, target, { stdin = process.stdin, stdout = process.stdout, passive = false, noPrefix = false } = {}) {
  return new Promise((resolve, reject) => {
    let cur = null;
    let prefix = false;
    let finished = false;
    const size = () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24 });

    const finish = (msg) => {
      if (finished) return;
      finished = true;
      unhook();
      stdin.off('data', onKey);
      stdout.off('resize', onResize);
      try { if (stdin.isTTY) stdin.setRawMode(false); } catch (_) { /* not a tty any more */ }
      stdin.pause();
      stdout.write(`${RESTORE}${altScroll ? '\x1b[?1007l' : ''}\r\n${msg}\r\n`, () => resolve(msg));
    };

    // The window this runs in: showing it in itself never ends. (The tmux
    // mirror's panes, --no-prefix, inherit somebody else's environment.)
    const self = !noPrefix && process.env.UPTELD_NS === (client.server && client.server.ns) ? process.env.UPTEL_WINDOW : null;
    let fresh = true; // the next window's first output is still to come
    const go = async (t) => {
      try {
        if (self) {
          const ws = await client.ls();
          const session = t.includes(':') ? null : t;
          const w = session !== null ? ws.filter((x) => x.session === session).pop()
            : ws.find((x) => x.target === t) || ws.filter((x) => `${x.session}:${x.name}` === t).pop();
          if (w && w.target === self) throw new Error(`${self} is the window this runs in`);
        }
        fresh = true;
        cur = (await client.attach(t, { ...size(), passive, ...(cur || noPrefix ? {} : { scrollback: HISTORY_LINES }) })).target;
      } catch (e) {
        if (!cur) { unhook(); finished = true; reject(e); } // the initial attach failed
      }
    };
    let shown = false;
    let altScroll = false;
    const clean = withoutWin32Keys();
    const show = (piece) => {
      const d = clean(piece);
      if (!d.length) return;
      if (d.includes('\x1b[?1007h')) altScroll = true;
      const at = fresh ? d.indexOf(CLEAR_HISTORY) : -1;
      if (at < 0) return stdout.write(d);
      fresh = false;
      // What is on the screen now goes to the scrollback too.
      if (!shown && stdout.isTTY && !noPrefix) stdout.write(`\x1b[999;1H${'\n'.repeat(size().rows)}`);
      shown = true;
      stdout.write(d.subarray(0, at + CLEAR_HISTORY.length - 4));
      stdout.write(d.subarray(at + CLEAR_HISTORY.length));
    };

    // Ended from outside: the user's terminal must still be put right.
    const onSignal = () => finish(`[detached from ${cur}]`);
    const onEnd = () => finish(`[detached from ${cur}]`);
    const onExit = () => {
      if (stdout !== process.stdout) return;
      try { require('fs').writeSync(1, RESTORE); } catch (_) { /* gone */ }
      try { if (stdin.isTTY) stdin.setRawMode(false); } catch (_) { /* gone */ }
    };
    const SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'];
    const unhook = () => {
      for (const s of SIGNALS) process.off(s, onSignal);
      process.off('exit', onExit);
      stdin.off('end', onEnd);
    };
    for (const s of SIGNALS) process.on(s, onSignal);
    process.on('exit', onExit);

    const sibling = async (dir) => {
      if (!cur) return;
      const ws = await client.ls();
      const sess = cur.slice(0, cur.lastIndexOf(':'));
      const mine = ws.filter((w) => w.session === sess).sort((a, b) => a.index - b.index).filter((w) => w.target !== self);
      const i = mine.findIndex((w) => w.target === cur);
      const next = mine[(i + dir + mine.length) % mine.length];
      if (next && next.target !== cur) await go(next.target);
    };

    const send = (b) => { if (b.length) client.write(b); };
    const onKey = (b) => {
      if (!Buffer.isBuffer(b)) b = Buffer.from(b, 'utf8');
      if (noPrefix) return send(b);
      const s = b.toString('latin1');
      let start = 0;
      for (let i = 0; i < b.length;) {
        const k = readKey(s, i);
        const end = i + k.len;
        if (prefix) {
          start = end;
          if (!k.skip) {
            prefix = false;
            if (k.key === 'd') return finish(`[detached from ${cur}]`);
            if (k.key === 'n') sibling(1).catch(() => {});
            else if (k.key === 'p') sibling(-1).catch(() => {});
            else if (k.key === '^B') send(b.subarray(i, end));
            // any other key after the prefix is swallowed, like tmux
          }
        } else if (k.key === '^B' && !k.skip) {
          send(b.subarray(start, i));
          prefix = true;
          start = end;
        }
        i = end;
      }
      if (start < b.length) send(b.subarray(start));
    };
    const onResize = () => { const s = size(); client.resize(s.cols, s.rows); };

    // While another device had the size, what came was drawn for that one. Once
    // it is ours again: the screen as it is, and nothing left of the other.
    let foreign = false;
    client.on('size', (m) => {
      if (m.target !== cur || noPrefix || !stdout.isTTY) return;
      const s = size();
      if (m.cols !== s.cols || m.rows !== s.rows) { foreign = true; return; }
      if (!foreign) return;
      foreign = false;
      again();
    });
    let againTimer = null;
    const again = () => {
      clearTimeout(againTimer); // after the program has redrawn for the new size
      againTimer = setTimeout(() => { if (!finished && !foreign) { fresh = true; client.redraw(); } }, 150);
    };
    client.on('data', (d) => { if (!finished) show(d); });
    client.on('exit', (m) => { if (m.target === cur) finish(`[exited ${cur} (code ${m.exitCode})]`); });
    client.on('locked', () => finish('[locked: administrator terminals close after 15 minutes without typing]'));
    client.on('close', () => finish('[lost connection to upteld]'));

    go(target).then(() => {
      if (finished) return;
      if (stdin.isTTY) stdin.setRawMode(true);
      stdin.on('data', onKey);
      stdin.on('end', onEnd);
      stdin.resume();
      stdout.on('resize', onResize);
    });
  });
}

// One line from the terminal without showing it.
function askHidden(prompt, { stdin = process.stdin, stderr = process.stderr } = {}) {
  if (!stdin.isTTY) return Promise.reject(new Error('a passphrase is needed: run this in a terminal'));
  return new Promise((resolve, reject) => {
    stderr.write(prompt);
    let buf = '';
    const done = (err) => {
      stdin.off('data', onData);
      try { stdin.setRawMode(false); } catch (_) { /* gone */ }
      stdin.pause();
      stderr.write('\n');
      if (err) reject(err); else resolve(buf);
    };
    const onData = (d) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\x03' || ch === '\x04') return done(new Error('cancelled'));
        if (ch === '\x7f' || ch === '\b') buf = [...buf].slice(0, -1).join('');
        else if (ch === '\x15') buf = '';
        else if (ch >= ' ') buf += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

async function adminCommand(sub, opts, io) {
  const admin = require('./admin');
  const { stdout } = io;
  const newPassphrase = async () => {
    const a = await askHidden('Choose a passphrase for administrator terminals (8 characters or more): ', io);
    if (a !== await askHidden('Again: ', io)) throw new Error('the two passphrases differ');
    return a;
  };
  switch (sub) {
    case 'install': {
      const r = await admin.install({ ns: opts.ns, passphrase: await newPassphrase() });
      stdout.write(`Administrator terminals are installed for this account (task "${r.task}", starts at every logon).\n`
        + 'Restart Uptelier (scripts\\restart-service.ps1); "Administrator" then appears under New terminal.\n');
      return 0;
    }
    case 'passphrase':
      await admin.setPassphrase({ ns: opts.ns, passphrase: await newPassphrase() });
      stdout.write('changed\n');
      return 0;
    case 'uninstall':
      stdout.write(await admin.uninstall({ ns: opts.ns }) ? 'removed\n' : 'not installed\n');
      return 0;
    case 'status': {
      if (!admin.adminInstalled({ ns: opts.ns })) { stdout.write('not installed\n'); return 1; }
      const p = admin.adminPaths({ ns: opts.ns });
      try {
        const c = await connect({ ns: p.ns, stateDir: p.stateDir, autostart: false });
        const n = (await c.ls()).length;
        c.close();
        stdout.write(`running, ${n} window(s)\n`);
        return 0;
      } catch (e) {
        stdout.write(`installed, not running (${e.message})\n`);
        return 1;
      }
    }
    default: throw new UsageError('admin: install, passphrase, status or uninstall');
  }
}

async function waitGone(opts, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const c = await connect({ ...opts, autostart: false });
      c.close();
    } catch (e) {
      if (e.code === 'ENOTRUNNING') return true;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function upgrade(opts, flags, out, err) {
  const stage = require('./stage');
  const want = stage.ensureStaged({ stateDir: opts.stateDir }).id;
  let c;
  try {
    c = await connect({ ...opts, autostart: false });
  } catch (e) {
    if (e.code !== 'ENOTRUNNING') throw e;
    out.write(`upteld is not running; staged ${want} (starts on next use)\n`);
    stage.pruneStaged({ stateDir: opts.stateDir, keep: [want] });
    return 0;
  }
  const st = await c.stats();
  const runningDir = stage.stagedDirOf(st.script);
  const running = runningDir ? path.basename(runningDir) : `unstaged ${st.script}`;
  if (running === want) {
    c.close();
    out.write(`upteld ${want} is current (pid ${st.pid})\n`);
    stage.pruneStaged({ stateDir: opts.stateDir, keep: [want] });
    return 0;
  }
  out.write(`running upteld: ${running} (pid ${st.pid}); this checkout: ${want}\n`);
  for (;;) {
    const ws = await c.ls();
    if (!ws.length) {
      try { await c.shutdown({ ifIdle: true }); break; } catch (e) { if (e.code !== 'EBUSY') throw e; continue; }
    }
    if (flags.has('--now')) {
      err.write(`WARNING: killing ${ws.length} window(s): ${ws.map((w) => w.target).join(' ')}\n`);
      await c.shutdown({});
      break;
    }
    if (flags.has('--no-wait')) {
      err.write(`uptel upgrade: ${ws.length} window(s) open; restarting upteld would kill them. `
        + 'Close them first, or rerun with --now.\n');
      c.close();
      return 3;
    }
    if (!flags.has('_announced')) {
      flags.add('_announced');
      err.write(`waiting for ${ws.length} window(s) to close (${ws.map((w) => w.target).join(' ')}); `
        + 'Ctrl-C aborts, --now kills them\n');
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  c.close();
  if (!(await waitGone(opts))) throw new Error('old upteld did not exit');
  const n = await connect({ ...opts, autostart: true });
  const ns = await n.stats();
  n.close();
  out.write(`upteld restarted: pid ${ns.pid}, ${path.basename(stage.stagedDirOf(ns.script) || ns.script)}\n`);
  stage.pruneStaged({ stateDir: opts.stateDir, keep: [want] });
  return 0;
}

// ---- the tmux engines ----------------------------------------------------------
// Where Uptelier's terminals are tmux windows, `uptel` drives tmux, so the
// same few commands work on every machine.

// This checkout's .env, which is what the server runs with.
function dotEnv(file = path.join(__dirname, '..', '..', '.env')) {
  const out = {};
  let raw = '';
  try { raw = require('fs').readFileSync(file, 'utf8'); } catch (_) { return out; }
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return adoptEnv(out);
}

// Which engine this command is for. Naming a namespace or a state folder
// means upteld; otherwise it is whatever the server uses.
function cliEngine(opts, env, { platform = process.platform, exists = P.ownSocket } = {}) {
  if (opts.explicit || opts.admin || env.UPTELD_NS || env.UPTELD_STATE_DIR) return 'native';
  const { engineName } = require('../terminal-backend');
  const listens = (p) => [p.pipe, p.fallbackPipe, ...p.legacyPipes].some((f) => f && exists(f));
  if (!env.UPTELIER_ENGINE && platform !== 'win32' && listens(P.paths(opts))) return 'native';
  try { return engineName(env, platform); } catch (_) { return 'native'; }
}

function tmuxMain(engine, cmd, args, pos, flags, env, { stdout, stderr }, agent = null) {
  const { spawnSync } = require('child_process');
  let bin = env.UPTELIER_TMUX || 'tmux';
  let pre = [];
  if (engine === 'wsl') {
    bin = env.UPTELIER_WSL || 'wsl.exe';
    pre = [...(env.UPTELIER_WSL_DISTRO ? ['-d', env.UPTELIER_WSL_DISTRO] : []), '-e', env.UPTELIER_WSL_TMUX || 'tmux'];
  }
  const run = (a, tty) => {
    const r = spawnSync(bin, [...pre, '-u', ...a], { stdio: tty ? 'inherit' : ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    if (r.error) throw new Error(`cannot run ${bin}: ${r.error.message}`);
    if (r.status && !tty) throw new Error(String(r.stderr || '').trim() || `tmux exited with ${r.status}`);
    return r;
  };
  const exact = (t) => `=${t}`;
  const HIDDEN = /^(?:zz-|_)(?:uptelier|hearthbay)-view-|^(?:zz-)?(?:uptel|hearth)-attach-/;
  const list = () => {
    let out = '';
    try { out = run(['list-windows', '-a', '-F', '#{session_name}|#{window_index}|#{window_width}x#{window_height}|#{window_activity}|#{window_name}']).stdout; } catch (e) {
      if (/no server running|error connecting/.test(e.message)) return [];
      throw e;
    }
    return out.split('\n').filter(Boolean).map((l) => /^([^|]*)\|(\d+)\|([^|]*)\|(\d*)\|(.*)$/.exec(l)).filter(Boolean).map((m) => m.slice(1))
      .filter((f) => !HIDDEN.test(f[0]) && f[4] !== '_bell-park')
      .map(([session, index, size, activity, name]) => ({ target: `${session}:${index}`, session, index: Number(index), name, size, activity: Number(activity) }));
  };
  const attachTo = (t) => {
    if (process.env.TMUX) return run(['switch-client', '-t', exact(t)], true).status || 0;
    // A view of its own, like the app's: picking a window here moves nobody else.
    const session = t.split(':')[0];
    // Sorts after the hub, see VIEW_PREFIX in lib/terminal-backend.js.
    const view = `zz-uptel-attach-${process.pid}`;
    return run(['new-session', '-t', exact(session), '-s', view, ';', 'set-option', '-t', view, 'destroy-unattached', 'on', ';',
      // Everything is addressed by index: closing a window must not move the others.
      'set-option', '-t', view, 'renumber-windows', 'off', ';', 'set-option', '-t', `${exact(session)}:`, 'renumber-windows', 'off', ';',
      'select-window', '-t', t.includes(':') ? `${view}:${t.slice(session.length + 1)}` : `${view}:{end}`], true).status || 0;
  };
  switch (cmd) {
    case 'ls': {
      const ws = list();
      stdout.write(flags.has('--json') ? `${JSON.stringify(ws)}\n` : ws.map((w) => `${w.target}\t${w.name}\t${w.size}\n`).join(''));
      return 0;
    }
    case 'attach': {
      const ws = list();
      if (!ws.length) throw new Error('no windows');
      const t = pos[0] || ws.reduce((a, b) => (b.activity > a.activity ? b : a)).target;
      const session = t.split(':')[0];
      if (!ws.some((w) => (t.includes(':') ? w.target === t || `${w.session}:${w.name}` === t : w.session === session))) throw new Error(`no such window: ${t}`);
      return attachTo(t);
    }
    case 'new': {
      const { req, attach: doAttach } = parseNew(args, stdout);
      const win = ['-P', '-F', '#{session_name}:#{window_index}', '-c', req.cwd, ...(req.name ? ['-n', req.name] : []), ...(req.cmd ? [req.cmd, ...(req.args || [])] : [])];
      let has = true;
      try { run(['has-session', '-t', exact(req.session)]); } catch (_) { has = false; }
      const t = run(has ? ['new-window', '-d', '-t', `${exact(req.session)}:`, ...win] : ['new-session', '-d', '-s', req.session, ...win]).stdout.trim();
      if (doAttach) return attachTo(t);
      stdout.write(`${t}\n`);
      return 0;
    }
    case 'run': {
      const runAgent = require('./run-agent');
      const win = ['-P', '-F', '#{session_name}:#{window_index} #{pane_id}', '-c', agent.cwd, '-n', agent.title];
      let has = true;
      try { run(['has-session', '-t', exact(agent.session)]); } catch (_) { has = false; }
      const [t, pane] = run(has ? ['new-window', '-d', '-t', `${exact(agent.session)}:`, ...win] : ['new-session', '-d', '-s', agent.session, ...win]).stdout.trim().split(' ');
      runAgent.record(require('../claude-transcript').windowKeyFiles('', '', pane), agent.record, env);
      run(['send-keys', '-t', pane, '-l', '--', agent.line]);
      run(['send-keys', '-t', pane, 'Enter']);
      if (agent.attach) return attachTo(t);
      stdout.write(`${t}\n`);
      return 0;
    }
    case 'kill': run(['kill-window', '-t', exact(pos[0] || '')]); return 0;
    case 'screen': case 'log': stdout.write(`${run(['capture-pane', '-p', '-J', ...(cmd === 'log' ? ['-S', '-'] : []), '-t', exact(pos[0] || '')]).stdout.replace(/\s+$/, '')}\n`); return 0;
    default:
      stderr.write(`uptel: "${cmd}" is for upteld, and this Uptelier runs on ${engine === 'wsl' ? 'tmux in WSL' : 'tmux'}\n`);
      return 2;
  }
}

async function firstPrompt(c, target, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const { lines, cursor } = await c.screen(target);
    if (/\S\s*$/.test((lines[cursor[1]] || '').slice(0, cursor[0]))) break;
    await new Promise((r) => { setTimeout(r, 100); });
  }
  await new Promise((r) => { setTimeout(r, 200); }); // it is about to read
}

// `uptel run`: see run-agent.js. Until there is a window nothing may fail:
// the person asked for an agent, not for a terminal.
async function runCommand(argv, opts, env, { stdin, stdout, stderr }) {
  const runAgent = require('./run-agent');
  const o = runAgent.parseRun(argv);
  if (!o) throw new UsageError('run: which agent?');
  const here = (why) => { if (why) stderr.write(`uptel: ${why}; starting ${o.name} here\n`); return runAgent.HERE; };
  const own = runAgent.windowEnv(process.env); // without what only .env says
  for (const k of ['UPTELIER_AGENTS', 'UPTELIER_AGENTS_FILE']) if (process.env[k] === undefined && env[k]) process.env[k] = env[k];
  let p, c;
  try {
    p = runAgent.plan(o, { env, tty: !!(stdin.isTTY && stdout.isTTY) || o.detach });
    if (p.here) return here(p.say && p.here);
    p.attach = !o.detach;
    const engine = cliEngine(opts, env);
    if (engine === 'wsl') return here('Uptelier runs on tmux in WSL');
    if (engine !== 'native') {
      // (The window's environment is tmux's to give.)
      if (Object.keys(p.env).some((k) => /^UPTELIER_ARG_/.test(k))) return here("these arguments can't be typed into another terminal");
      return tmuxMain(engine, 'run', [], [], new Set(), env, { stdout, stderr }, p);
    }
    c = await connect({ ...opts, onAutostart: (s) => stderr.write(`uptel: started upteld (pid ${s.pid})\n`) });
    const made = await c.newWindow({
      session: p.session, name: p.title, cwd: p.cwd, cmd: p.shell.cmd, args: p.shell.args,
      cols: stdout.columns || 120, rows: stdout.rows || 30, env: { ...own, ...p.env },
    });
    p.target = made.target;
  } catch (e) {
    if (c) c.close();
    return here(e.message);
  }
  try {
    const index = p.target.slice(p.target.lastIndexOf(':') + 1);
    runAgent.record(require('../claude-transcript').windowKeyFiles(p.session, index, null, opts.ns), p.record, env);
    // Typed at the shell's first prompt, which is watched meanwhile. (PowerShell
    // on Unix takes an Enter from before it for a line break, and upteld knows
    // of a prompt on Windows only.)
    const early = p.shell.syntax === 'powershell' && process.platform !== 'win32';
    const typed = (early ? firstPrompt(c, p.target) : Promise.resolve()).then(() => c.input(p.target, `${p.line}\r`, { line: true }));
    if (p.attach) { typed.catch(() => {}); await attach(c, p.target, { stdin, stdout }); } else { await typed; stdout.write(`${p.target}\n`); }
    return 0;
  } finally { c.close(); }
}

async function main(argv, { stdout = process.stdout, stderr = process.stderr, stdin = process.stdin } = {}) {
  const { opts, rest } = parseGlobal(argv);
  const [cmd, ...args] = rest;
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const pos = args.filter((a) => !a.startsWith('--'));
  const env = { ...dotEnv(), ...process.env };
  if (!opts.explicit && !process.env.UPTELD_NS && env.UPTELIER_UPTELD_NS) opts.ns = P.validNs(env.UPTELIER_UPTELD_NS);
  const need = (what) => { if (!pos[0]) throw new UsageError(`${cmd}: missing ${what}`); return pos[0]; };

  switch (cmd) {
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      stdout.write(`${USAGE}\n`);
      return cmd === undefined ? 2 : 0;
    case 'version':
      stdout.write(`uptel ${P.DAEMON_VERSION} (protocol ${P.PROTOCOL})\n`);
      return 0;
    case 'install-task': {
      const name = require('./autostart').installTask(opts);
      stdout.write(`installed Scheduled Task "${name}" (starts upteld at logon)\n`);
      return 0;
    }
    case 'uninstall-task': {
      const removed = require('./autostart').uninstallTask(opts);
      stdout.write(removed ? 'removed\n' : 'no such task\n');
      return 0;
    }
    case 'upgrade':
      return upgrade(opts, flags, stdout, stderr);
    case 'run':
      return runCommand(args, opts, env, { stdin, stdout, stderr });
    case 'admin':
      return adminCommand(pos[0], opts, { stdin, stdout, stderr });
    default: break;
  }

  const engine = cliEngine(opts, env);
  if (engine !== 'native') {
    if (['kill', 'screen', 'log'].includes(cmd)) need('target');
    return tmuxMain(engine, cmd, args, pos, flags, env, { stdout, stderr });
  }

  if (opts.admin) {
    const admin = require('./admin');
    if (!admin.adminInstalled({ ns: opts.ns })) throw new Error('administrator terminals are not installed here (uptel admin install)');
    const p = admin.adminPaths({ ns: opts.ns });
    Object.assign(opts, { ns: p.ns, stateDir: p.stateDir, autostart: false });
  }
  let c;
  try {
    c = await connect({
      ...opts,
      // Looking at windows, or stopping them, is no reason to start a daemon.
      ...(['new', 'start'].includes(cmd) ? {} : { autostart: false }),
      onAutostart: (s) => stderr.write(`uptel: started upteld (pid ${s.pid}, ${s.mode}, ${s.stage.id})\n`),
    });
  } catch (e) {
    if (e.code !== 'ENOTRUNNING') throw e;
    const msg = `upteld is not running (namespace ${opts.ns})`;
    if (cmd === 'shutdown') { stdout.write(`${msg}\n`); return 0; }
    throw Object.assign(new Error(msg), { code: e.code });
  }
  try {
    if (c.has('guard') && !['ls', 'stats', 'start'].includes(cmd)) await c.unlock(await askHidden('Administrator passphrase: ', { stdin, stderr }));
    switch (cmd) {
      case 'ls': {
        const ws = await c.ls();
        stdout.write(flags.has('--json') ? `${JSON.stringify(ws)}\n` : ws.map((w) => `${fmtWindow(w)}\n`).join(''));
        return 0;
      }
      case 'new': {
        const { req, attach: doAttach } = parseNew(args, stdout);
        const r = await c.newWindow(req);
        if (!doAttach) { stdout.write(`${r.target}\n`); return 0; }
        await attach(c, r.target, { stdin, stdout });
        return 0;
      }
      case 'attach': {
        let t = pos[0];
        if (!t) {
          const here = process.env.UPTELD_NS === opts.ns ? process.env.UPTEL_WINDOW : null;
          const ws = (await c.ls()).filter((w) => w.target !== here);
          if (!ws.length) throw new Error(here ? 'no other windows' : 'no windows');
          t = ws.reduce((a, b) => (b.created > a.created ? b : a)).target;
        }
        const passive = flags.has('--passive');
        // An older daemon ignores the flag and would resize the window.
        if (passive && !c.has('passive-attach')) throw new Error('this upteld predates --passive; run `uptel upgrade`');
        await attach(c, t, { stdin, stdout, passive, noPrefix: flags.has('--no-prefix') });
        return 0;
      }
      case 'kill': await c.kill(need('target')); return 0;
      case 'screen': {
        const r = await c.screen(need('target'));
        stdout.write(flags.has('--json') ? `${JSON.stringify(r)}\n` : `${r.lines.join('\n').replace(/\s+$/, '')}\n`);
        return 0;
      }
      case 'log': {
        const r = await c.log(need('target'));
        stdout.write(`${r.lines.join('\n').replace(/\s+$/, '')}\n`);
        return 0;
      }
      case 'stats': stdout.write(`${JSON.stringify(await c.stats())}\n`); return 0;
      case 'start': {
        const s = await c.stats();
        stdout.write(`upteld ${s.version} running (pid ${s.pid}, ns ${s.ns})\n`);
        return 0;
      }
      case 'shutdown': await c.shutdown({ ifIdle: flags.has('--if-idle') }); return 0;
      default: throw new UsageError(`unknown command: ${cmd}`);
    }
  } finally {
    c.close();
  }
}

function run(argv = process.argv.slice(2)) {
  process.stdout.on('error', () => { /* EPIPE when piped into head */ });
  main(argv).then((code) => {
    // An attach leaves stdin handles around; don't wait on them.
    process.stdout.write('', () => process.exit(code || 0));
  }, (e) => {
    process.stderr.write(`uptel: ${e.message}\n`);
    if (e instanceof UsageError) process.stderr.write(`${USAGE}\n`);
    process.exit(e instanceof UsageError ? 2 : 1);
  });
}

module.exports = { cliEngine, withChatHooks, dotEnv, main, run, parseGlobal, parseNew, attach, readKey, RESTORE, UsageError, USAGE };

if (require.main === module) run();
