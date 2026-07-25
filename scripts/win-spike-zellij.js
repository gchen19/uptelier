#!/usr/bin/env node
// Zellij gate-spike harness for the native-Windows backend (#103, #104; parent
// #102) — and the record of what the spikes found on the deployment host:
//
//   #104 (Claude renders): GREEN. Claude Code's full TUI painted inside a
//   Zellij 0.44.3 pane and the server survived — the exact scenario that
//   crashes every tmux-windows build. `dump-screen --pane-id` confirms the
//   welcome box / prompt text.
//
//   #103 (BEL in `subscribe --ansi`): NO — zellij's renderer consumes the BEL
//   byte before the subscribe stream (the stream carries the *grid*, not raw
//   pane bytes). But the answer to the underlying question (a CLI-only
//   bellSource) is still YES via a different door: `list-tabs -a -j` exposes
//   per-tab `has_bell_notification`, which latches when a *background* tab
//   bells and clears when the tab is next viewed — tmux's window_bell_flag
//   semantics, i.e. exactly what bell-sniffer.js's 'flag' mode consumes.
//   Caveats verified here: the flag only latches while at least one client is
//   attached (hence the ZellijBackend watcher keeps a hidden parked "keeper"
//   client per session), and the zellij server only starts under a real
//   ConPTY client (hence newSession's short-lived midwife attach).
//
// This script re-runs all of those checks end-to-end; use it to validate a
// zellij upgrade on a Windows host before flipping HEARTHBAY_ENGINE=zellij.
//
// Also exercised implicitly: node-pty 1.1.0's conpty_console_list_agent may
// print "AttachConsole failed" when a pty child exits (#106) — that crash is
// confined to the helper child process; the harness (and the server) survive.
//
// Usage: node scripts/win-spike-zellij.js [--keep] [--session <name>]

'use strict';

const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// node-pty's WindowsPtyAgent needs a real file path, not a PATH lookup.
function resolveBin(name) {
  if (process.platform !== 'win32' || /[\\/]/.test(name)) return name;
  try {
    const out = execFileSync('where.exe', [name], { encoding: 'utf8' });
    return out.split(/\r?\n/).filter(Boolean)[0] || name;
  } catch (_) { return name; }
}
const ZELLIJ = process.env.HEARTHBAY_ZELLIJ || resolveBin('zellij');
const SESSION = process.argv.includes('--session')
  ? process.argv[process.argv.indexOf('--session') + 1]
  : 'hb-zellij-spike';
const KEEP = process.argv.includes('--keep');
const OUT_DIR = path.join(os.tmpdir(), 'hb-zellij-spike');

const results = { bellLatch: null, bellClearOnView: null, claudeRendered: null, serverSurvived: null, notes: [] };

process.on('uncaughtException', (err) => {
  // #106: node-pty's console-list agent can throw on child exit. Log, don't die.
  results.notes.push(`uncaughtException (survived): ${err.message}`);
  console.error(`[spike] uncaughtException (survived): ${err.message}`);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function zellijExec(args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(ZELLIJ, args, { maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`zellij ${args.join(' ')} failed: ${stderr || err.message}`));
      resolve(stdout);
    });
  });
}

const action = (args) => zellijExec(['--session', SESSION, 'action', ...args]);
const tabs = async () => JSON.parse(await action(['list-tabs', '-a', '-j']));

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`[spike] zellij: ${ZELLIJ}`);
  console.log(`[spike] output dir: ${OUT_DIR}`);

  // --- Keeper client (Windows: the server both starts and latches bells only
  // --- with a real ConPTY client attached) -----------------------------------
  const pty = require('node-pty');
  const keeper = pty.spawn(ZELLIJ, ['attach', '--create', SESSION], {
    name: 'xterm-256color', cols: 160, rows: 44, cwd: process.cwd(), env: process.env,
  });
  keeper.onData(() => {});
  keeper.onExit(({ exitCode }) => console.log(`[spike] keeper exited (${exitCode})`));
  await sleep(4000);

  // --- Find the shell pane ---------------------------------------------------
  const panesJson = await action(['list-panes', '-a', '-j']);
  fs.writeFileSync(path.join(OUT_DIR, 'list-panes.json'), panesJson);
  const panes = JSON.parse(panesJson);
  const shellPane = panes.find((p) => !p.is_plugin && !p.exited);
  if (!shellPane) throw new Error('no live terminal pane found');
  const paneId = `terminal_${shellPane.id}`;
  console.log(`[spike] shell pane: ${paneId} tab_id=${shellPane.tab_id} cwd=${shellPane.pane_cwd}`);

  // --- Bell gate: park on a second tab, bell the first, expect the flag ------
  await action(['new-tab', '--name', '_bell-park']); // focus moves here = parked
  await sleep(1200);
  await action(['write-chars', '--pane-id', paneId,
    'node -e "process.stdout.write(String.fromCharCode(7)+\'BELLMARK\')"']);
  await action(['write', '--pane-id', paneId, '13']); // Enter
  await sleep(2500);
  let ts = await tabs();
  const belled = ts.find((t) => t.tab_id === shellPane.tab_id);
  results.bellLatch = !!(belled && belled.has_bell_notification);
  console.log(`[spike] bell latched on background tab: ${results.bellLatch}`);

  // Clear-on-view: visiting the tab must drop the flag.
  await action(['go-to-tab-by-id', String(shellPane.tab_id)]);
  await sleep(1500);
  ts = await tabs();
  const viewed = ts.find((t) => t.tab_id === shellPane.tab_id);
  results.bellClearOnView = !!(viewed && !viewed.has_bell_notification);
  console.log(`[spike] bell cleared on view: ${results.bellClearOnView}`);

  // --- Claude-render gate ------------------------------------------------------
  await action(['write-chars', '--pane-id', paneId, 'claude']);
  await action(['write', '--pane-id', paneId, '13']);
  await sleep(15000);

  const screen = await action(['dump-screen', '--pane-id', paneId]);
  fs.writeFileSync(path.join(OUT_DIR, 'claude-screen.txt'), screen);
  const screenAnsi = await action(['dump-screen', '--pane-id', paneId, '-a']);
  fs.writeFileSync(path.join(OUT_DIR, 'claude-screen.ansi'), screenAnsi);

  const markers = ['Welcome to Claude', 'claude.ai', '? for shortcuts', 'Do you trust', 'esc to interrupt', 'Try "', 'bypass permissions'];
  const hit = markers.filter((m) => screen.includes(m));
  results.claudeRendered = hit.length > 0;
  results.notes.push(`dump-screen ${screen.length} chars; markers hit: [${hit.join(', ')}]`);
  console.log(`[spike] Claude rendered: ${results.claudeRendered} — markers: ${hit.join(', ') || 'NONE'}`);

  // --- server survival ----------------------------------------------------------
  const sessions = await zellijExec(['list-sessions', '-n']).catch((e) => `ERR ${e.message}`);
  results.serverSurvived = String(sessions).includes(SESSION);
  console.log(`[spike] server survived: ${results.serverSurvived}`);

  // --- teardown --------------------------------------------------------------------
  await action(['write', '--pane-id', paneId, '3']).catch(() => {}); // Ctrl+C
  await sleep(400);
  await action(['write', '--pane-id', paneId, '3']).catch(() => {});
  await sleep(1500);
  if (!KEEP) {
    await zellijExec(['kill-session', SESSION]).catch(() => {});
    await sleep(500);
    await zellijExec(['delete-session', SESSION, '--force']).catch(() => {});
  }
  keeper.kill();

  console.log('\n[spike] ===== RESULTS =====');
  console.log(JSON.stringify(results, null, 2));
  const pass = results.bellLatch && results.bellClearOnView && results.claudeRendered && results.serverSurvived;
  console.log(`[spike] VERDICT: ${pass ? 'GREEN — the ZellijBackend contract holds on this host' : 'CHECK FAILURES ABOVE'}`);
  process.exit(pass ? 0 : 1);
}

main().catch((err) => {
  console.error(`[spike] FATAL: ${err.stack}`);
  process.exit(2);
});
