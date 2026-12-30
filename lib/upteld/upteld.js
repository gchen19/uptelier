#!/usr/bin/env node
// upteld entry point (#133). Normally started by `uptel` (autostart) from a
// staged copy under ~/.uptelier/upteld/<version>/ — never from the deploy
// checkout, whose node-pty files a running daemon would lock (npm ci EPERM).
//
//   node upteld.js [--ns=NAME] [--state-dir=DIR] [--scrollback=N] [--conpty-dll=0|1] [--parent-pid=PID]
//                   [--log-folders=1]   (tests: what the prompts say, and what came right before)
//                   [--guard=FILE [--guard-idle-ms=N]] [--open-pipe=1]   (the administrator daemon: admin.js)
//
// Configuration comes from argv, not the environment: a daemon spawned through
// WMI (to escape the caller's job object) does not inherit the caller's env.
// --parent-pid makes the daemon exit when that process dies; tests use it so a
// crashed test run never leaves a daemon behind.

require('../old-names').adoptEnv(); // before anything reads it
const P = require('./protocol');
const { Upteld } = require('./daemon');
const stage = require('./stage');

function parseArgs(argv) {
  const o = {};
  for (const a of argv) {
    const m = /^--([a-z-]+)=(.*)$/.exec(a);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a['conpty-dll']) process.env.UPTELIER_CONPTY_DLL = a['conpty-dll']; // see lib/terminal-backend.js
  const d = new Upteld({
    ns: a.ns || P.DEFAULT_NS,
    stateDir: a['state-dir'] || P.defaultStateDir(),
    scrollback: a.scrollback !== undefined ? Number(a.scrollback) : undefined,
    guard: a.guard || undefined,
    guardIdleMs: Number(a['guard-idle-ms']) || undefined,
    openPipe: a['open-pipe'] === '1',
    logFolders: a['log-folders'] === '1',
  });
  process.on('uncaughtException', (e) => d.log('UNCAUGHT', e && e.stack));
  process.on('unhandledRejection', (e) => d.log('UNHANDLED', e && (e.stack || e)));
  try {
    await d.start();
  } catch (e) {
    // Another upteld owns the namespace: that's the outcome we wanted.
    if (e.code === 'EADDRINUSE') { d.log('already running; exiting'); process.exit(0); }
    d.log('listen failed', e.code || e.message);
    process.exit(1);
  }
  const stagedDir = stage.stagedDirOf(__filename);
  const unmark = stagedDir ? stage.markInUse(stagedDir, d.ns) : () => {};
  if (!stagedDir) d.log("WARNING: not running from a staged copy; this checkout's node-pty files are now locked");
  process.on('exit', unmark);
  d.on('shutdown', () => process.exit(0));
  const stop = () => d.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGBREAK', stop);

  const parent = Number(a['parent-pid']);
  if (parent > 0) {
    setInterval(() => {
      try { process.kill(parent, 0); } catch (_) { d.log('parent', parent, 'gone; exiting'); stop(); }
    }, 1000).unref();
  }
}

main();
