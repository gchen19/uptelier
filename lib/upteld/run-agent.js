'use strict';

// `uptel run claude ...` (#190): an agent started at the computer opens in an
// Uptelier terminal, attached here, so the phone has it too. What a shell's
// `claude` wrapper calls (profile.example.ps1, profile.example.cmd,
// bashrc.example).
//
// A wrapper must never be in the way: whatever doesn't belong in a terminal of
// its own (`claude -p "..."`, a pipe, a shell that is in one already) and
// whatever goes wrong before there is a window ends with HERE, which tells the
// wrapper to run the program itself, right where it is.

const fs = require('fs');
const path = require('path');
const { syntaxOf, which } = require('../shells');
const { startOf } = require('../../public/agent-start');

const HERE = 97;

// Why this one runs where it was typed, or null: a window for it.
function whyHere(name, args, { env = process.env, tty = true } = {}) {
  if (env.UPTELIER_RUN === '0') return 'UPTELIER_RUN=0';
  if (env.UPTEL_WINDOW) return 'in an Uptelier terminal';
  if (env.TMUX) return 'in tmux';
  if (env.TERM_PROGRAM === 'vscode') return 'in VS Code'; // its own tabs and bells
  if (!tty) return 'not a terminal';
  const agent = require('../agents').agentForCommand(name) || path.basename(name).toLowerCase();
  if (startOf(agent, args) === 'once') return 'prints and ends';
  return null;
}

// The line to type into the window's shell, or null where it can't be written
// safely (it then runs here). It is typed, so nothing in it may be a key: a tab
// would complete, a line break would send half of it. Such words are put in the
// window's environment, and the line names them.
const LINE_MAX = 6000; // cmd takes 8,191 characters
const VAR = 'UPTELIER_ARG_';
const CONTROL = /[\u0000-\u001f\u007f]/;
function commandLine(words, syntax) {
  const env = {};
  const byName = (w, ref) => {
    const k = `${VAR}${Object.keys(env).length + 1}`;
    env[k] = w;
    return ref(k);
  };
  const plain = syntax === 'powershell' ? /^[\w+=:./-]+$/ : /^[\w@+=:,./-]+$/;
  const out = [];
  for (const [i, w] of words.entries()) {
    const odd = CONTROL.test(w) || w.length > 1000;
    if (plain.test(w) && !odd) { out.push(w); continue; }
    if (i === 0 || w.includes('\u0000')) return null;
    if (syntax === 'posix') {
      out.push(odd ? byName(w, (k) => `"$${k}"`) : `'${w.replace(/'/g, "'\\''")}'`);
    } else if (syntax === 'powershell') {
      // (It takes the curly ones for quotes too.)
      out.push(odd ? byName(w, (k) => `$env:${k}`) : `'${w.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`);
    } else if (syntax === 'cmd') {
      // Quoted, everything but these is itself. (A value put in for %NAME% is
      // not looked at for more names.)
      if (CONTROL.test(w) || w.includes('"')) return null;
      out.push(w.includes('%') ? byName(w, (k) => `"%${k}%"`) : `"${w}"`);
    } else return null;
  }
  const line = out.join(' ');
  return line.length > LINE_MAX ? null : { line, env };
}

// The window has the environment the agent would have had here (a key, a
// virtualenv, a PATH newer than the daemon's), but for what describes this
// terminal rather than the person's settings.
const OWN = /^(?:UPTEL_WINDOW|UPTELD_\w+|HEARTH_WINDOW|HEARTHD_\w+|TMUX\w*|STY|TERM|TERM_\w+|COLORTERM|COLUMNS|LINES|SHLVL|PWD|OLDPWD|_|WT_\w+|ConEmu\w*|VTE_VERSION|WINDOWID|KITTY_\w+|ITERM_\w+|LC_TERMINAL\w*|PROMPT|PROMPT_COMMAND|PS\d|=.*)$/i;
function windowEnv(env, platform = process.platform) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (OWN.test(k) || typeof v !== 'string') continue;
    out[platform === 'win32' && /^path$/i.test(k) ? 'Path' : k] = v;
  }
  return out;
}

// Only listed sessions are shown in the app.
const HUBS = 'claude-hub,agy-hub,gemini-hub,copilot-hub,opencode-hub'; // as in server.js
function sessionFor(name, env) {
  const known = (env.TMUX_SESSIONS || HUBS).split(',').map((s) => s.trim()).filter(Boolean);
  const own = `${name.replace(/\.(exe|cmd|ps1)$/i, '').toLowerCase()}-hub`;
  return known.includes(own) ? own : known[0] || 'claude-hub';
}

function shellFor(asked, env, platform = process.platform) {
  const s = asked ? { cmd: asked } : require('../upteld-backend').shellSpec(env, platform);
  const cmd = s.cmd || env.SHELL || '/bin/sh';
  const syntax = syntaxOf(cmd);
  // Not a login shell: that sets PATH anew on many systems, and this one has
  // the environment of a shell that is set up already (windowEnv).
  const args = syntax === 'powershell' ? ['-NoLogo'] : [];
  return { cmd, args, syntax };
}

// argv: [--shell PROGRAM] [-d] AGENT [its arguments, whatever they are]
function parseRun(argv) {
  const o = { shell: null, detach: false, name: null, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--shell') o.shell = argv[++i] || null;
    else if (a === '-d') o.detach = true;
    else if (a === '--') continue;
    else if (a.startsWith('-')) return null;
    else { o.name = a; o.args = argv.slice(i + 1); break; }
  }
  return o.name ? o : null;
}

// Everything that is decided before there is a window.
// -> { here: why, say } | { session, title, cwd, shell, line, env, record }
// say: worth a word to the person, who would expect a window.
function plan(o, { env = process.env, tty = true, cwd = process.cwd(), platform = process.platform, find = which } = {}) {
  const here = whyHere(o.name, o.args, { env, tty });
  if (here) return { here };
  if (!/^[\w.-]+$/.test(o.name)) return { here: 'a path, not a name' };
  // (Not installed: the shell says so better than this could.)
  if (!find(o.name, { env, platform })) return { here: 'not found' };
  const shell = shellFor(o.shell, env, platform);
  const typed = commandLine([o.name, ...o.args], shell.syntax);
  if (!typed) return { here: "these arguments can't be typed into another terminal", say: true };

  // The files the server wrote at its start: with them the phone shows the
  // conversation as messages.
  const dir = require('../claude-transcript').settingsDir(env);
  const file = (n) => {
    const f = path.join(dir, n);
    return env.UPTELIER_CHAT_TRANSCRIPT !== '0' && fs.existsSync(f) ? f : null;
  };
  const settings = { claude: file('claude-chat-settings.json'), gemini: file('gemini-chat-defaults.json') };
  const own = o.args.some((a) => /^--settings(=|$)/.test(a));
  const l = require('../agents').launch(typed.line, own ? {} : settings, { platform, cwd, syntax: shell.syntax, env });
  const extra = { ...typed.env };
  if (settings.claude) extra.UPTELIER_CLAUDE_SETTINGS = settings.claude;
  // (The hooks must write where the server reads.)
  if (env.UPTELIER_AGENT_SESSIONS_DIR) extra.UPTELIER_AGENT_SESSIONS_DIR = env.UPTELIER_AGENT_SESSIONS_DIR;
  if (settings.gemini) extra.GEMINI_CLI_SYSTEM_DEFAULTS_PATH = settings.gemini;
  return {
    session: sessionFor(o.name, env),
    title: path.basename(cwd).replace(/[^a-zA-Z0-9_.-]/g, '-') || o.name,
    cwd,
    shell,
    // A doskey macro is only looked for at the very start of the line.
    line: shell.syntax === 'cmd' ? ` ${l.line}` : l.line,
    env: extra,
    record: l.record,
  };
}

// The new window is this agent's from the start, as one opened in the app; and
// nothing of an earlier window at the same place is left.
function record(files, rec, env = process.env) {
  const ct = require('../claude-transcript');
  const dir = ct.sessionsDir(env);
  ct.forgetMapping(files, env);
  require('../window-meta').forget(dir, files);
  require('../window-status').forgetHook(dir, files);
  if (rec) require('../agents').writeRecord(files, { ...rec, launch: true }, env);
}

module.exports = { HERE, whyHere, commandLine, windowEnv, sessionFor, shellFor, parseRun, plan, record };
