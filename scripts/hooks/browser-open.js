#!/usr/bin/env node
// $BROWSER of the terminals Uptelier opens, with UPTELIER_BROWSER_HOOK=1
// (#199). A program that wants a page opened runs it with the address: exactly
// the one it means, where the screen may show it in pieces or not at all.
//
// It does two things, and either may fail without a word:
//   1. An address that is a sign-in (public/signin-detect.js) goes into a small
//      file for this window, as session-notify.js does it. The page that has the
//      window open shows it in the sign-in card; nothing opens by itself. Any
//      other address is not written down: it may have a password in it.
//   2. The browser this terminal would have had without us opens, always: from
//      in here nobody can tell a desk from a phone. That is the old $BROWSER
//      (UPTELIER_DESK_BROWSER; may be a list, "firefox:w3m %s"), and where that
//      is empty or doesn't start, the system's opener, if there is a display.
//
// Contract: says nothing itself and ends within seconds, whatever happens and
// whether or not Uptelier runs. (Only a browser that lives in this terminal,
// like w3m, is waited for, as it always was.) No shell command line is made of
// the address.
// It exits 0 only if a browser was started, and 1 if there was none, also when
// the sign-in was written down: a program that hears of no browser shows the
// address itself, as on any computer without one, where 0 would leave somebody
// in front of "Opened your browser" with nothing to open.
//
// It never starts itself. Whatever it starts gets the old $BROWSER back, without
// us in it, and no UPTELIER_DESK_BROWSER; started without that, it does nothing.
// It gets NODE_OPTIONS back as well, which the command put aside for us.
//
// Usage: browser-open.js [--dir=RECORDS --] ADDRESS   (lib/signin-records.js
// writes the command that $BROWSER names)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { adoptEnv, stateHome } = require('../../lib/old-names');

const OURS = /^(?:(?:uptelier|hearthbay)-browser-open|browser-open\.js)$/; // also under its old name
const IN_TERMINAL = /^(?:www-browser|lynx|links2?|elinks|w3m|browsh|carbonyl)$/;
const STARTED_MS = 800;  // one that has not failed by then runs
const LIMIT_MS = 3000;   // all of it

// --- 1. the record -----------------------------------------------------------

// Every tmux counts its panes from %0, also one that runs inside a window. $TMUX
// is "socket,process id of its server,session" and says which one this is; the
// number of the terminal we run in is for where it doesn't. 0: can't be told.
const tmuxServer = (env) => Number((/,(\d{1,10}),[^,]*$/.exec(env.TMUX || '') || [])[1]) || 0;
function ttyNumber() {
  try {
    const s = fs.readFileSync('/proc/self/stat', 'utf8');
    return Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[4]) || 0;
  } catch (_) { return 0; }
}

// dir: the folder of the windows' records. -> was it written?
function record(dir, args, env = process.env) {
  const { keyFile } = require('./session-notify');
  const { parseSignin } = require('../../public/signin-detect.js');
  const file = keyFile(env);
  const url = args.find((a) => parseSignin(a));
  if (!file || !url) return false;
  const d = path.join(dir, 'browser');
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(d); // (a link is not followed: it could lead anywhere)
  if (!st.isDirectory() || st.uid !== process.getuid()) return false;
  if (st.mode & 0o077) fs.chmodSync(d, 0o700);
  const tmp = path.join(d, `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    // A new file, never one that is there; then in one step into its place,
    // which also replaces a link instead of writing through it.
    fs.writeFileSync(tmp, JSON.stringify({ url, ts: Date.now(), tty: ttyNumber(), server: file.startsWith('tmux_') ? tmuxServer(env) : 0 }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, path.join(d, file));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* none */ }
    throw e;
  }
  return true;
}

// --- 2. the browser of the desk ----------------------------------------------

// "a 'b c' d\ e" -> its words, as a shell would split them (and do no more).
function words(s) {
  const out = [];
  for (const m of String(s).matchAll(/(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/gs)) {
    out.push(m[0].replace(/\\(.)|'([^']*)'|"((?:[^"\\]|\\.)*)"/gs, (_, c, a, b) => (c !== undefined ? c : a !== undefined ? a : b.replace(/\\(["\\$`])/g, '$1'))));
  }
  return out;
}

// $BROWSER without us in it.
function withoutUs(list) {
  return String(list || '').split(':').filter((e) => e.trim() && !OURS.test(path.basename(words(e)[0] || e.trim()))).join(':');
}

const runs = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch (_) { return false; } };
function find(cmd, env) {
  if (!cmd) return null;
  if (cmd.includes('/')) return runs(cmd) ? cmd : null;
  return String(env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':').filter((d) => d.startsWith('/')).map((d) => path.join(d, cmd)).find(runs) || null;
}

// What to start, the best first -> [{ cmd, args, wait }].
function openers(args, env, platform = process.platform) {
  const out = [];
  const add = (cmd, a) => { const f = find(cmd, env); if (f) out.push({ cmd: f, args: a, wait: IN_TERMINAL.test(path.basename(cmd)) }); };
  for (const entry of withoutUs(env.UPTELIER_DESK_BROWSER).split(':')) {
    const e = entry.trim();
    if (!e) continue;
    // "/Applications/My Browser" is one program; "firefox --new-tab" isn't.
    if (e.includes('/') && runs(e)) { add(e, args); continue; }
    const [cmd, ...more] = words(e);
    if (more[more.length - 1] === '&') more.pop(); // Python's sign for "don't wait"
    // (A function: "$&" in an address is not a pattern.)
    add(cmd, more.some((w) => w.includes('%s')) ? more.map((w) => w.replace(/%s/g, () => args[0])) : [...more, ...args]);
  }
  if (platform === 'darwin') add('/usr/bin/open', args);
  else if (env.DISPLAY || env.WAYLAND_DISPLAY) for (const cmd of ['xdg-open', 'x-www-browser']) add(cmd, args);
  return out;
}

// -> Promise: did it start, and not fail at once?
function start({ cmd, args, wait }, env) {
  return new Promise((resolve) => {
    const here = wait && process.stdin.isTTY && process.stdout.isTTY;
    if (wait && !here) return resolve(false); // it has no terminal to show anything in
    // Its own session: it outlives the program that asked for it. What it says is
    // shown in a terminal (BROWSER=echo is a way to have the address printed), but
    // a pipe it does not get: it would hold it open, and the program that reads
    // from it would wait as long as the browser runs.
    const say = (s) => (s.isTTY ? 'inherit' : 'ignore');
    const p = spawn(cmd, args, { env, detached: !here, stdio: here ? 'inherit' : ['ignore', say(process.stdout), say(process.stderr)] });
    const timer = here ? null : setTimeout(() => resolve(true), STARTED_MS);
    if (here) { clearTimeout(limit); process.on('SIGINT', () => {}); }
    p.on('error', () => { clearTimeout(timer); resolve(false); });
    p.on('exit', (code) => { clearTimeout(timer); resolve(here || code === 0); });
    if (!here) p.unref();
  });
}

// -> Promise: was one started?
async function passOn(args, env = process.env) {
  if (!args[0]) return false;
  const theirs = { ...env };
  delete theirs.UPTELIER_DESK_BROWSER;
  delete theirs.UPTELIER_NODE_OPTIONS;
  delete theirs.HEARTHBAY_DESK_BROWSER; // (a terminal can have both names)
  delete theirs.HEARTHBAY_NODE_OPTIONS;
  if (env.UPTELIER_NODE_OPTIONS !== undefined) theirs.NODE_OPTIONS = env.UPTELIER_NODE_OPTIONS;
  const old = withoutUs(env.UPTELIER_DESK_BROWSER);
  if (old) theirs.BROWSER = old; else delete theirs.BROWSER;
  for (const o of openers(args, env)) if (await start(o, theirs)) return true;
  return false;
}

let limit = null;
async function main() {
  // (At the limit too: one that has not proved itself by then may still fail.)
  const bye = (opened) => process.exit(opened === true ? 0 : 1);
  process.on('uncaughtException', () => bye());
  process.on('unhandledRejection', () => bye());
  adoptEnv(); // a terminal opened before the new names: its command and variables are the old ones
  if (process.env.UPTELIER_DESK_BROWSER === undefined || process.platform === 'win32') return bye();
  limit = setTimeout(bye, LIMIT_MS);
  let args = process.argv.slice(2);
  let dir = null;
  if (args[1] === '--' && args[0].startsWith('--dir=')) { dir = args[0].slice(6); args = args.slice(2); }
  try { record(dir || process.env.UPTELIER_AGENT_SESSIONS_DIR || path.join(stateHome(), 'agent-sessions'), args); } catch (_) { /* the browser matters more */ }
  bye(await passOn(args));
}

if (require.main === module) main();
module.exports = { record, openers, withoutUs, words };
