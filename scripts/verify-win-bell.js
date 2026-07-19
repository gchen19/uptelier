#!/usr/bin/env node
// Live verification of the native-Windows bell fork (#88), driving the REAL
// production classes (TmuxBackend + BellSniffer in 'flag' mode) against a real
// tmux.exe on ConPTY. Proves end-to-end that:
//   - the server can create sessions/windows on tmux-windows (via _startDirArgs),
//   - the flag-mode bell source never calls pipe-pane (which crashes tmux-windows),
//   - a backgrounded window's BEL surfaces as hasBell via window_bell_flag,
//   - CRLF list-windows output is parsed correctly.
//
// This can't run in Linux CI (it needs native tmux-windows on ConPTY); the
// parsing/branch logic it exercises is unit-tested in lib/bell-sniffer.test.js.
//
// Run:  HEARTHBAY_TMUX=<path\to\tmux.exe> node scripts/verify-win-bell.js
const os = require('os');
const { execFile } = require('child_process');
const { getBackend } = require('../lib/terminal-backend');

const TMUX = process.env.HEARTHBAY_TMUX || 'tmux';
const SESSION = 'hbwin';
const CWD = process.env.HEARTHBAY_SESSION_CWD || os.homedir() || process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmux = (args) => new Promise((res) => execFile(TMUX, args, (e, o) => res(e ? null : o)));

async function main() {
  console.log(`tmux binary : ${TMUX}`);
  await tmux(['kill-server']); // fresh server

  const backend = getBackend();
  await backend.newSession(SESSION, { name: 'w0', cwd: CWD });
  await backend.newWindow(SESSION, { name: 'w1', cwd: CWD });
  console.log('created session hbwin (windows w0, w1)');

  const bell = backend.bellSource([SESSION]);
  bell.start();
  console.log(`bellSource  : ${bell.constructor.name} (mode=${bell.mode})`);

  // Let the first ticks create + park on the hidden _bell-park window and set
  // monitor-bell, so w0/w1 are non-current and their bells latch.
  await sleep(2500);
  if ((await tmux(['has-session', '-t', SESSION])) === null) {
    console.log('RESULT: FAIL — server crashed after bellSource started');
    process.exitCode = 1; return;
  }
  console.log('server alive after bellSource ran (no pipe-pane crash)');

  // Ring the bell in background window w0: its cmd.exe pane runs a powershell
  // that writes a lone BEL (0x07) to stdout. Shell-agnostic; matches the probe.
  backend.sendLiteral(`${SESSION}:0`, 'powershell -NoProfile -Command "[Console]::Out.Write([char]7)"');
  backend.sendKeys(`${SESSION}:0`, 'Enter');
  console.log('rang BEL in background window w0 ...');

  // Poll hasBell: powershell startup (~1s) + one sniffer tick (1500ms).
  let w0, w1;
  for (let i = 0; i < 16 && !(w0 && w0.hasBell); i++) {
    await sleep(500);
    const wins = await backend.listWindows([SESSION]);
    w0 = wins.find((w) => w.index === 0);
    w1 = wins.find((w) => w.index === 1);
  }
  console.log(`backend.listWindows -> w0.hasBell=${w0 && w0.hasBell}  w1.hasBell=${w1 && w1.hasBell}`);

  const alive = (await tmux(['has-session', '-t', SESSION])) !== null;
  const pass = alive && w0 && w0.hasBell === true && (!w1 || w1.hasBell === false);
  console.log(`\nRESULT: ${pass ? 'PASS - flag-mode fork reports background bell, tmux stayed up' : 'FAIL'}`);
  if (!pass) process.exitCode = 1;

  bell.stop();
  await tmux(['kill-server']);
}

main().catch((e) => { console.error('harness error:', e); process.exitCode = 1; });
