// #106 probe: when does node-pty's conpty_console_list_agent throw
// "AttachConsole failed", can it reach the parent, and what stops it?
//
//   node scripts/win-probe-conpty-agent.js
//
// Background: on Windows/ConPTY, node-pty's WindowsPtyAgent.kill() forks a
// helper process (lib/conpty_console_list_agent.js) to enumerate the doomed
// console's process list, so it can kill the whole tree rather than just the
// shell. The helper calls AttachConsole(innerPid) -- and a Win32 process may be
// attached to only ONE console at a time, which is exactly why node-pty runs it
// out-of-process. But child_process.fork() *inherits the parent's console*: if
// the Node process that owns the PTY was itself started from a terminal, the
// helper is born already-attached, AttachConsole fails, the helper throws, and
// its stack lands on the inherited stderr. node-pty then stalls on an internal
// 5s fallback timer and kills only innerPid -- the console-tree kill is lost.
//
// The probe re-execs itself as a child so it can read the helper's stderr (the
// helper is a separate process; monkey-patching process.stderr here cannot see
// it), and runs each case in three modes:
//   console     - child started with an inherited console (the interactive case)
//   no-console  - child started DETACHED, i.e. no console at all (how the
//                 Windows Scheduled Task runs the server, #90)
//   conpty-dll  - inherited console, but pty.spawn({useConptyDll: true}), which
//                 takes a kill() path that never forks the helper
//
// Cases: kill() a live PTY, kill() an already-exited PTY, and no kill() at all.
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const AGENT_MARK = 'AttachConsole failed';
const MODES = ['console', 'no-console', 'conpty-dll'];

if (process.platform !== 'win32') {
  console.log('SKIP: Windows-only probe (node-pty uses the POSIX path here).');
  process.exit(0);
}

// ---- child: does the real PTY work, prints CASE lines, may inherit a console --

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Count live processes launched inside a PTY, identified by a marker on their
// command line. This is what the console-process-list kill exists to reap: if
// the helper dies, node-pty falls back to killing innerPid alone and anything
// the shell started stays behind.
function countMarked(marker) {
  const ps = require('child_process').spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ` +
    `Where-Object { $_.CommandLine -like '*${marker}*' }).Count`,
  ], { encoding: 'utf8' });
  return parseInt(String(ps.stdout).trim(), 10);
}

function killMarked(marker) {
  require('child_process').spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ` +
    `Where-Object { $_.CommandLine -like '*${marker}*' } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
  ], { encoding: 'utf8' });
}

async function runChild(mode) {
  // Report a crash that actually reaches the PTY-owning process rather than
  // dying silently -- that is the blast-radius question the issue asks.
  process.on('uncaughtException', (err) => { console.log(`PARENT-CRASH uncaughtException ${err.message}`); process.exit(2); });
  process.on('unhandledRejection', (err) => { console.log(`PARENT-CRASH unhandledRejection ${err && err.message}`); process.exit(2); });

  const pty = require('node-pty');
  const spawnShell = () => pty.spawn(process.env.COMSPEC || 'cmd.exe', [], {
    name: 'xterm-256color', cols: 80, rows: 24,
    cwd: os.homedir(), env: process.env,
    ...(mode === 'conpty-dll' ? { useConptyDll: true } : {}),
  });

  // A. kill() a live PTY that has started a long-running grandchild.
  {
    const marker = `HB106MARK-${mode}`;
    const term = spawnShell();
    term.onData(() => {});
    await sleep(1500); // let the shell paint a prompt
    term.write(`node -e "setInterval(()=>{},1e9)" ${marker}\r`);
    // Wait for the grandchild to actually show up before killing.
    let spawned = 0;
    for (let i = 0; i < 40 && spawned === 0; i++) { await sleep(250); spawned = countMarked(marker); }
    term.kill();
    await sleep(6500); // outlast node-pty's internal 5s console-list fallback
    const orphans = countMarked(marker);
    killMarked(marker); // never leave probe processes behind
    console.log(`CASE A spawned=${spawned} orphans=${orphans}`);
  }

  // B. kill() a PTY whose child already exited.
  {
    const term = spawnShell();
    term.onData(() => {});
    let exited = false;
    term.onExit(() => { exited = true; });
    term.write('exit\r');
    for (let i = 0; i < 60 && !exited; i++) await sleep(100);
    await sleep(500);
    term.kill();
    await sleep(6500);
    console.log(`CASE B exitedFirst=${exited}`);
  }

  // C. let it exit, never call kill().
  {
    const term = spawnShell();
    term.onData(() => {});
    let exited = false;
    term.onExit(() => { exited = true; });
    term.write('exit\r');
    for (let i = 0; i < 60 && !exited; i++) await sleep(100);
    await sleep(2000);
    console.log(`CASE C exitedFirst=${exited}`);
  }

  console.log('CHILD-OK');
  process.exit(0);
}

// ---- parent: run the child per mode, count helper throws --------------------

function runMode(mode) {
  return new Promise((resolve) => {
    const args = [__filename, '--child', mode];
    // 'no-console' models the Scheduled Task: detached => DETACHED_PROCESS, so
    // the child (and anything it forks) owns no console at all. Its output must
    // go to files, since a detached child cannot share our stdio handles.
    const detached = mode === 'no-console';
    const outFile = detached ? path.join(os.tmpdir(), `hb-106-${mode}.log`) : null;
    const fd = detached ? fs.openSync(outFile, 'w') : null;
    const child = spawn(process.execPath, args, {
      detached,
      stdio: detached ? ['ignore', fd, fd] : ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    if (!detached) {
      child.stdout.on('data', (d) => { buf += d; });
      child.stderr.on('data', (d) => { buf += d; });
    }
    child.on('exit', (code) => {
      if (detached) {
        fs.closeSync(fd);
        try { buf = fs.readFileSync(outFile, 'utf8'); } catch (_) { buf = ''; }
        try { fs.unlinkSync(outFile); } catch (_) {}
      }
      const throws = buf.split(AGENT_MARK).length - 1;
      const a = /^CASE A spawned=(\d+) orphans=(\d+)/m.exec(buf);
      resolve({
        mode, code, throws,
        spawned: a ? Number(a[1]) : null,
        orphans: a ? Number(a[2]) : null,
        crashed: buf.includes('PARENT-CRASH'),
        ok: buf.includes('CHILD-OK'),
      });
    });
  });
}

async function runParent() {
  console.log('#106 probe — node-pty', require('../node_modules/node-pty/package.json').version,
    '| node', process.version, '|', os.release());
  console.log('Each mode runs 3 cases: A kill-live, B kill-after-exit, C no-kill.\n');

  const results = [];
  for (const mode of MODES) {
    process.stdout.write(`running ${mode} ... `);
    const r = await runMode(mode);
    console.log(`done (exit ${r.code})`);
    results.push(r);
  }

  console.log('\n---- results ----');
  console.log('mode         helper throws   in-pty child reaped by kill()   pty owner survived');
  for (const r of results) {
    const reap = r.spawned === null ? 'unknown'
      : r.spawned === 0 ? 'inconclusive (never started)'
        : r.orphans === 0 ? 'YES' : `NO - ${r.orphans} orphan(s)`;
    console.log(
      `${r.mode.padEnd(12)} ${String(r.throws).padStart(6)}          ${reap.padEnd(30)}` +
      `${r.crashed ? 'NO - CRASHED' : r.ok ? 'yes' : 'unknown (no CHILD-OK)'}`,
    );
  }
  console.log('\nReading: throws>0 means the forked helper died on AttachConsole, so the');
  console.log('console-tree kill silently degraded to "kill innerPid only", 5s late.');
}

// Dispatch last: the mode functions close over consts declared above.
const childMode = process.argv.includes('--child') ? process.argv[process.argv.indexOf('--child') + 1] : null;
if (childMode) runChild(childMode).catch((e) => { console.error(`child fatal: ${e && e.stack}`); process.exit(3); });
else runParent().catch((e) => { console.error(e); process.exit(1); });
