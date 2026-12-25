'use strict';

// Does every line typed into a new Windows terminal arrive whole? Opens cmd.exe
// terminals in a daemon of its own, types `exit` after different waits, and shows
// the screen of each one that is still there. (Once in about 55 CI runs one was.)
//
// With --ctrlc: does Ctrl-C reach a program that has only just started? For
// that, Git Bash (or --bash=PATH), and node as the program.
//
// With --mix: as in the CI test, `exit` in every other terminal, and the ones
// between closed from outside meanwhile.
//
// With --together: eight terminals that end at the same moment. That is the case
// node-pty 1.1.0 gets wrong on Windows: two of its threads change one list, and
// the daemon crashes, or a failed assert() puts up an error box in a process
// nobody looks at. Shows the exit code or the box's title, and goes on with a new
// daemon.
//
//   node scripts/probe-exit.js [--ctrlc | --mix | --together] [--rounds=10] [--dll=0|1]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { connect } = require('../lib/hearthd/client');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const ROUNDS = Number(arg('rounds', 10));
const WAITS = [0, 50, 200, 600, 1500, 3000];
const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ctrl-C at different times after Enter. 'lost' when the program is still in front.
async function ctrlC(c, stayed) {
  const bash = arg('bash', WIN ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash');
  const waits = [30, 100, 200, 400, 800, 2000];
  const text = async (t) => (await c.screen(t)).lines.map((l) => l.trimEnd()).filter(Boolean);
  const until = async (fn, ms) => { for (const end = Date.now() + ms; ;) { if (await fn()) return true; if (Date.now() > end) return false; await sleep(50); } };
  await Promise.all(waits.map(async (wait) => {
    const { target } = await c.newWindow({ session: 'probe', cmd: bash, args: ['--login', '-i'] });
    await until(async () => (await text(target)).some((l) => /[$#]$/.test(l)), 20000);
    await sleep(500);
    for (let n = 0; n < ROUNDS; n++) {
      await c.input(target, 'clear\r'); await sleep(300);
      await c.input(target, `node -e "console.log('up'+${n});setTimeout(Date,60000)"\r`);
      await sleep(wait);
      const up = (await text(target)).includes(`up${n}`);
      await c.input(target, '\x03'); await sleep(1500);
      const back = async (tag) => { await c.input(target, `echo ba""ck${tag}\r`); return until(async () => (await text(target)).includes(`back${tag}`), 3000); };
      if (await back('A')) continue;
      stayed[wait] = (stayed[wait] || 0) + 1;
      await c.input(target, '\x03'); await sleep(1000);
      console.log(JSON.stringify({ round: n, wait, wasUp: up, second: await back('B') ? 'worked' : 'lost too', screen: await text(target) }));
    }
  }));
  return waits.length;
}

async function mix(c, stayed) {
  const slow = [];
  for (let n = 0; n < ROUNDS; n++) {
    const made = [];
    for (let i = 0; i < 6; i++) made.push((await c.newWindow({ session: 'probe', cmd: WIN ? 'cmd.exe' : '/bin/sh', args: [] })).target);
    const pids = Object.fromEntries((await c.ls()).map((w) => [w.target, w.pid]));
    await sleep([100, 700, 1500][n % 3]);
    const did = {};
    const t0 = Date.now();
    for (const [i, t] of made.entries()) {
      const from = Date.now();
      if (i % 2) did[t] = `closed: ${JSON.stringify(await c.kill(t))}`; else { await c.input(t, 'exit\r'); did[t] = 'exit'; }
      if (Date.now() - from > 1500) did[t] += ` took ${Date.now() - from} ms`;
    }
    let left = made;
    for (let i = 0; i < 80 && left.length; i++) { await sleep(100); left = (await c.ls()).map((w) => w.target); }
    slow.push(Date.now() - t0);
    for (const t of left) {
      const how = did[t].startsWith('exit') ? 'exit' : 'closed';
      stayed[how] = (stayed[how] || 0) + 1;
      let alive = true;
      try { process.kill(pids[t], 0); } catch (_) { alive = false; }
      console.log(JSON.stringify({ round: n, did, stayed: t, processAlive: alive, screen: (await c.screen(t)).lines.map((l) => l.trimEnd()).filter(Boolean) }));
      await c.input(t, '\r').catch(() => {}); await sleep(500); await c.input(t, 'exit\r').catch(() => {}); await sleep(2500);
      console.log(`  asked again: ${(await c.ls()).some((w) => w.target === t) ? 'still there' : 'gone'}`);
      await c.kill(t).catch(() => {});
    }
  }
  slow.sort((a, b) => a - b);
  console.log(`until all six were gone, ms: median ${slow[slow.length >> 1]}, longest ${slow[slow.length - 1]}`);
  return 6;
}

// The title of a window that a process has open, such as an error box.
const windowOf = (pid) => new Promise((resolve) => {
  if (!WIN) return resolve('');
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)}).MainWindowTitle`], { windowsHide: true, timeout: 20000 }, (e, out) => resolve(e ? '' : out.trim()));
});

async function together(start) {
  const N = 8, sum = { rounds: 0, stayed: 0, daemonsGone: 0, errorBoxes: 0 };
  let d = await start();
  for (let n = 0; n < ROUNDS; n++) {
    sum.rounds++;
    let bad = '', left = [];
    try {
      const made = [];
      for (let i = 0; i < N; i++) made.push((await d.c.newWindow({ session: 'probe', cmd: WIN ? 'cmd.exe' : '/bin/sh', args: [] })).target);
      await sleep(700);
      await Promise.all(made.map((t) => d.c.input(t, 'exit\r')));
      left = made;
      for (let i = 0; i < 60 && left.length; i++) { await sleep(100); left = (await d.c.ls()).map((w) => w.target); }
      if (left.length) bad = `${left.length} still there`;
    } catch (e) { bad = `the daemon went away: ${e.message}`; sum.daemonsGone++; left = []; }
    if (!bad) continue;
    sum.stayed += left.length;
    const box = await windowOf(d.proc.pid);
    if (box) sum.errorBoxes++;
    await sleep(300);
    console.log(JSON.stringify({ round: n, bad, errorBox: box, daemonExit: d.proc.exitCode, stderr: d.err().slice(-300) }));
    await d.stop();
    d = await start();
  }
  await d.stop();
  console.log(JSON.stringify(sum));
}

let started = 0;
async function startDaemon() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-probe-')));
  const ns = `probe-${process.pid}-${started++}`;
  const dll = arg('dll');
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'lib', 'hearthd', 'hearthd.js'), `--ns=${ns}`, `--state-dir=${dir}`, `--parent-pid=${process.pid}`,
    ...(dll ? [`--conpty-dll=${dll}`] : [])], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let err = '';
  proc.stderr.setEncoding('utf8').on('data', (s) => { err = (err + s).slice(-4000); });
  const gone = new Promise((r) => proc.once('exit', r));
  let c = null;
  for (let i = 0; i < 100 && !c; i++) { c = await connect({ ns, stateDir: dir, autostart: false }).catch(() => null); if (!c) await sleep(100); }
  if (!c) { proc.kill(); throw new Error('the daemon did not start'); }
  const stop = async () => {
    await Promise.race([c.shutdown().catch(() => {}), sleep(3000)]); c.close();
    await Promise.race([gone, sleep(4000)]);
    if (proc.exitCode === null) { proc.kill(); await Promise.race([gone, sleep(4000)]); } // an error box holds it
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  };
  return { c, proc, stop, err: () => err };
}

async function main() {
  if (process.argv.includes('--together')) return together(startDaemon);
  const { c, stop } = await startDaemon();
  const stayed = {};
  let kinds = WAITS.length;
  try {
    if (process.argv.includes('--ctrlc')) kinds = await ctrlC(c, stayed);
    else if (process.argv.includes('--mix')) kinds = await mix(c, stayed);
    else for (let n = 0; n < ROUNDS; n++) {
      const open = [];
      await Promise.all(WAITS.map(async (wait) => {
        const { target } = await c.newWindow({ session: 'probe', cmd: WIN ? 'cmd.exe' : '/bin/sh', args: [] });
        await sleep(wait);
        const before = (await c.screen(target)).lines.map((l) => l.trimEnd()).filter(Boolean);
        await c.input(target, 'exit\r');
        open.push({ target, wait, before });
      }));
      let left = [];
      for (let i = 0; i < 40; i++) { left = (await c.ls()).map((w) => w.target); if (!left.length) break; await sleep(200); }
      for (const o of open.filter((x) => left.includes(x.target))) {
        stayed[o.wait] = (stayed[o.wait] || 0) + 1;
        const lines = (await c.screen(o.target)).lines.map((l) => l.trimEnd()).filter(Boolean);
        console.log(JSON.stringify({ round: n, wait: o.wait, before: o.before, after8s: lines }));
        // Does it take input now?
        await c.input(o.target, '\r'); await sleep(500); await c.input(o.target, 'exit\r'); await sleep(2500);
        console.log(`  asked again: ${(await c.ls()).some((w) => w.target === o.target) ? 'still there' : 'gone'}`);
        await c.kill(o.target).catch(() => {});
      }
    }
  } finally {
    await stop();
  }
  console.log(`${ROUNDS * kinds} tries, still there or lost (by the wait before typing in ms, or how it was ended): ${JSON.stringify(stayed)}`);
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
