'use strict';

// $BROWSER for the terminals opened here (#199): with UPTELIER_BROWSER_HOOK=1 a
// program that wants a page opened runs scripts/hooks/browser-open.js, and the
// sign-in it was given reaches the page that has the window open.
//
// The way in is a file per window, <agent-sessions>/browser/<window>.json, as for
// the agents' hooks: no port, no route, nothing a website or another device could
// call. Whoever can write there runs as this user already. It is still read as if
// anybody had written it: an own, plain, small, private file; a sign-in and
// nothing else (parseSignin); not older than TTL_MS. One file per window, each
// replacing the last, is also the limit on how often.
//
// Not on Windows: programs there start $BROWSER directly, which takes an .exe. A
// .cmd would go through cmd.exe, which runs what follows a "&" in an address.

const fs = require('fs');
const path = require('path');
const { parseSignin } = require('../public/signin-detect.js');
const { sessionsDir, settingsDir } = require('./claude-transcript');
const { ptsPath } = require('./pane-state');
const { withoutUs } = require('../scripts/hooks/browser-open.js');

const HOOK = path.join(__dirname, '..', 'scripts', 'hooks', 'browser-open.js');
const COMMAND = 'uptelier-browser-open';
const BEFORE = 'hearthbay-browser-open'; // its old name: terminals that are still open have it, and the file stays for them
const TTL_MS = 10 * 60 * 1000;  // AWS and the others give up by about then
const MAX_FILE = 32 * 1024;     // an address has at most 8 KB, more as JSON
const SWEEP_MS = 60 * 1000;     // so an old one is gone within a minute
const FILE = /^(?:tmux_\d{1,6}|hearthd[~_][A-Za-z0-9_.~-]{1,210})\.json$/;

const browserDir = (dir) => path.join(dir, 'browser');
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// The command that $BROWSER names. It has the paths in it: a terminal's PATH may
// have no node, or an old one.
//   - NODE_OPTIONS is for the program's own node. Ours would load a file that is
//     not in this folder and end, or say "Debugger listening". The browser gets
//     it back (browser-open.js, and below).
//   - Where our node can't run (it was updated since: its folder has the version
//     in its name), the browser of the desk is started from here. In a simple
//     way: one after the other, with their options where these have no quotes or
//     backslashes. There is no record then, so no card.
//   - Not after ^C (130) or a signal to end (129, 143): node may have started one
//     by then, which would open the page a second time.
// Exits 0 when a browser was started, else 1, as with none on this computer.
const script = (node, dir) => `#!/bin/sh
# Written by Uptelier (UPTELIER_BROWSER_HOOK=1): the $BROWSER of its terminals.
node=${quote(node)}
hook=${quote(HOOK)}
unset HEARTHBAY_NODE_OPTIONS # its old name, from a terminal around this one
if [ -x "$node" ] && [ -r "$hook" ]; then
  unset UPTELIER_NODE_OPTIONS
  if [ "\${NODE_OPTIONS+x}" ]; then UPTELIER_NODE_OPTIONS=$NODE_OPTIONS; export UPTELIER_NODE_OPTIONS; unset NODE_OPTIONS; fi
  trap : INT # ^C is for w3m, and this waits for it
  "$node" "$hook" ${quote(`--dir=${dir}`)} -- "$@"
  s=$?
  trap - INT
  case $s in 0|1|129|130|143) exit "$s" ;; esac
  if [ "\${UPTELIER_NODE_OPTIONS+x}" ]; then NODE_OPTIONS=$UPTELIER_NODE_OPTIONS; export NODE_OPTIONS; unset UPTELIER_NODE_OPTIONS; fi
fi
# Started by itself: see browser-open.js.
[ "\${UPTELIER_DESK_BROWSER+x}" ] && [ "\${1-}" ] || exit 1
list=$UPTELIER_DESK_BROWSER
unset BROWSER UPTELIER_DESK_BROWSER HEARTHBAY_DESK_BROWSER
if [ "$list" ]; then BROWSER=$list; export BROWSER; fi
if [ "$(uname)" = Darwin ]; then list=$list:/usr/bin/open
elif [ "\${DISPLAY-}\${WAYLAND_DISPLAY-}" ]; then list=$list:xdg-open:x-www-browser; fi
set -f
# start NAME WHAT-TO-OPEN...: only a program that is a file. (A word that the
# shell itself knows, like eval, would do something else with the address.)
start() {
  b=$(command -v "$1" 2>/dev/null) || return 1
  case $b in */*) ;; *) return 1 ;; esac
  shift
  case \${b##*/} in
    ${COMMAND}|${BEFORE}|browser-open.js) return 1 ;;
    www-browser|lynx|links|links2|elinks|w3m|browsh|carbonyl) [ -t 0 ] && [ -t 1 ] || return 1; "$b" "$@"; exit 0 ;;
  esac
  trap '' HUP # it outlives this terminal
  "$b" "$@" </dev/null >/dev/null 2>&1 &
  exit 0
}
# split ENTRY WHAT-TO-OPEN...: "firefox --new-tab %s" is a name and its options.
# Without a %s among them, what to open comes last.
split() {
  case $1 in *[\\'\\"\\\\]*) return 1 ;; esac
  entry=$1 url=$2 has=
  shift
  n=$#
  unset IFS
  for w in $entry; do
    case $w in *%s*) w=\${w%%%s*}$url\${w#*%s} has=1 ;; esac
    set -- "$@" "$w"
  done
  [ "$#" -gt "$n" ] || return 1
  if [ "$has" ]; then shift "$n"; start "$@"; return; fi
  while [ "$n" -gt 0 ]; do set -- "$@" "$1"; shift; n=$((n - 1)); done
  start "$@"
}
IFS=:
for e in $list; do
  e=\${e% &}
  start "\${e% %s}" "$@"
  split "$e" "$@"
done
exit 1
`;

// Writes it. -> its path, or { why }.
function writeCommand(env = process.env, { platform = process.platform, node = process.execPath } = {}) {
  if (platform === 'win32') return { why: 'not available on Windows' };
  const file = path.join(settingsDir(env), COMMAND);
  // $BROWSER is a list, split at ":", and by some at spaces; "%s" is the address.
  if (/[\s:%*?[\]'"\\]/.test(file) || !path.isAbsolute(file)) return { why: `$BROWSER can't name ${file}` };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, script(node, path.resolve(sessionsDir(env))), { flag: 'wx', mode: 0o700 });
    fs.renameSync(tmp, file);
    return { file };
  } catch (e) { return { why: e.message }; }
}

// -> null when it is off, or { file }
function setUp(env = process.env, opts = {}) {
  if (env.UPTELIER_BROWSER_HOOK !== '1') return null;
  const { file, why } = writeCommand(env, opts);
  if (!file) { console.warn(`Browser hook: off (${why})`); return null; }
  console.log('Browser hook: on, for terminals opened from now on');
  return { file };
}

// What a new window gets. old: the $BROWSER it would have had.
const envFor = ({ file }, old) => ({ BROWSER: file, UPTELIER_DESK_BROWSER: withoutUs(old) });

// That $BROWSER. get(name) -> Promise of what a new window would have there.
// Uptelier may have been started from one of its own terminals: then it is our
// command, and the real one stands beside it.
async function oldBrowser(get) {
  const has = await get('BROWSER');
  return withoutUs(has) || (has && (await get('UPTELIER_DESK_BROWSER') || await get('HEARTHBAY_DESK_BROWSER'))) || null;
}

// The sign-in a program in this window wanted opened last -> parseSignin()'s
// answer, or null. files: the window's record files, by name. server: the process
// id of our tmux, 0 where there is none. tty: the window's, where it is known.
function read(dir, files, { server = 0, tty = null, now = Date.now(), me = process.getuid && process.getuid() } = {}) {
  const d = browserDir(dir);
  try { const st = fs.lstatSync(d); if (!st.isDirectory() || st.uid !== me) return null; } catch (_) { return null; }
  for (const f of files || []) {
    if (!FILE.test(f)) continue;
    let fd = null;
    try {
      // Not through a link, and not waiting for what a pipe may say.
      fd = fs.openSync(path.join(d, f), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.uid !== me || st.mode & 0o077 || st.size > MAX_FILE) continue;
      const buf = Buffer.alloc(MAX_FILE);
      const j = JSON.parse(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, MAX_FILE, 0)));
      if (!j || typeof j.url !== 'string' || !Number.isFinite(j.ts) || j.ts > now + 5000 || now - j.ts > TTL_MS) continue;
      // Another tmux has a pane with this number too, perhaps one that runs inside
      // some window here. Its server tells them apart, also for a program without
      // a terminal, as agents start them. Where the record doesn't name it, the
      // terminal has to do.
      if (server && Number.isInteger(j.server) && j.server > 0) { if (j.server !== server) continue; }
      else if (tty && Number.isInteger(j.tty) && j.tty > 0 && ptsPath(j.tty) !== tty) continue;
      const s = parseSignin(j.url);
      if (s) return s;
    } catch (_) { /* none, or not one */ } finally { if (fd !== null) fs.closeSync(fd); }
  }
  return null;
}

function forget(dir, files) {
  for (const f of files || []) if (FILE.test(f)) { try { fs.unlinkSync(path.join(browserDir(dir), f)); } catch (_) { /* none */ } }
}

// Those of windows nobody looked at, and of a hook that was killed half way. Also
// for a server whose hook is off: terminals from before still have it and write.
function sweep(dir, now = Date.now()) {
  const d = browserDir(dir);
  let names = [];
  try { if (fs.lstatSync(d).isDirectory()) names = fs.readdirSync(d); } catch (_) { /* none */ }
  for (const f of names) {
    if (!FILE.test(f.replace(/\.[0-9a-f]{16}\.tmp$/, ''))) continue;
    try { if (now - fs.lstatSync(path.join(d, f)).mtimeMs > TTL_MS) fs.unlinkSync(path.join(d, f)); } catch (_) { /* gone */ }
  }
}

module.exports = { setUp, writeCommand, envFor, oldBrowser, read, forget, sweep, browserDir, TTL_MS, SWEEP_MS, MAX_FILE, COMMAND };
