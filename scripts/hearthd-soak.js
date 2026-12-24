#!/usr/bin/env node
// hearthd soak harness (#137). Opt-in, NOT part of `npm test` or per-PR CI.
//
// Runs an isolated hearthd (own namespace + temp state dir, started from a
// staged copy like production, exits on its own if this harness dies) with
//   - a high-output churn window (100 coloured lines every --churn-ms),
//   - a probe TUI (alt screen, mouse, bracketed paste; logs its input),
//   - optionally Claude (--claude; needs `claude` on PATH),
// then cycles attach -> type -> screen-equality check -> detach through a real
// `hearth attach` in an outer ConPTY, rotating targets and sizes (and every
// --inbox-every'th attach on inbox ConPTY instead of the bundled conpty.dll).
//
// Every --sample-sec it appends a JSONL sample: daemon pid / rss / heapUsed /
// heapTotal / external / arrayBuffers / handles, the harness's own rss / heap /
// active handles, and system free memory. At the end it prints a summary with
// first/last/peak and a least-squares slope (MB/hour) for each, and exits
// non-zero on any functional failure (screen mismatch, blank screen, daemon
// restart, cycle error), if harness RSS grows past --max-drift-mb, or if
// system free memory drops past --max-free-drop-mb.
//
// Hygiene is the point of this rewrite: the #132 spike harness never disposed
// its per-cycle outer pty + headless Terminal and leaked ~8-9 MB per cycle
// until the host's memory reaper killed it. Each cycle here closes its outer
// terminal through fixtures/outer.js (dispose listeners, release node-pty
// 1.1.0's exited-PTY handles, dispose the Terminal) and keeps no reference.
//
//   node scripts/hearthd-soak.js --minutes=20 [--claude] [--out=soak.jsonl]
//
// Options (all --key=value):
//   --minutes=20        run length
//   --sample-sec=30     sampling interval
//   --churn-ms=50       churn window output interval
//   --inbox-every=5     every Nth attach uses inbox ConPTY (0 = never)
//   --claude            add a Claude window (answers its folder-trust prompt)
//   --claude-cwd=DIR    Claude's working directory (default: this checkout)
//   --out=FILE          JSONL output (default: <tmp>/hearthd-soak-<time>.jsonl)
//   --max-drift-mb=100  fail if harness RSS grows by more than this
//                       (first vs. last 3 post-warmup samples); the spike's
//                       ~8-9 MB/cycle leak trips it within ~15 cycles
//   --max-free-drop-mb=2048  fail if system free memory drops by more than
//                       this. Host-wide and noisy on a shared machine, hence
//                       the looser bound; the spike drained ~4 GB per 20 min
//   --warmup-min=2      samples before this are recorded but left out of the
//                       summary (module loading, V8 heap sizing)
//   --keep-state        keep the temp state dir (daemon log, probe log)

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const v8 = require('v8');
const vm = require('vm');
const { spawn, execFileSync } = require('child_process');

if (process.platform !== 'win32') {
  console.error('hearthd-soak: hearthd is Windows-only this release');
  process.exit(2);
}

const REPO = path.resolve(__dirname, '..');
const { openOuter } = require('../lib/hearthd/fixtures/outer');
const { ensureStaged, pidAlive } = require('../lib/hearthd/stage');
const { connect } = require('../lib/hearthd/client');

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');

const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m) { console.error(`hearthd-soak: bad argument ${a}`); process.exit(2); }
  argv[m[1]] = m[2] === undefined ? true : m[2];
}
const num = (k, d) => (argv[k] === undefined ? d : Number(argv[k]));
const MINUTES = num('minutes', 20);
const SAMPLE_MS = num('sample-sec', 30) * 1000;
const CHURN_MS = num('churn-ms', 50);
const INBOX_EVERY = num('inbox-every', 5);
const MAX_DRIFT_MB = num('max-drift-mb', 100);
const MAX_FREE_DROP_MB = num('max-free-drop-mb', 2048);
const WARMUP_MIN = num('warmup-min', 2);
const WITH_CLAUDE = !!argv.claude;
const OUT = path.resolve(argv.out || path.join(os.tmpdir(), `hearthd-soak-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`));

const ns = `soak-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-soak-'));
const env = { ...process.env, HEARTHD_NS: ns, HEARTHD_STATE_DIR: stateDir, HEARTHD_NO_AUTOSTART: '1' };

const MB = (b) => +(b / 1048576).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rec = (o) => fs.appendFileSync(OUT, `${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);
async function waitFor(fn, ms, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

const CHURN = `let i=0;setInterval(()=>{let s='';for(let k=0;k<100;k++)s+='\\x1b[3'+(k%7+1)+'m'+(i++)+' '+'#'.repeat(60)+'\\x1b[0m\\r\\n';process.stdout.write(s)},${CHURN_MS});`;
const SIZES = [[120, 30], [100, 40], [80, 24], [140, 45]];

let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGBREAK', () => { stopping = true; });

async function main() {
  fs.writeFileSync(OUT, '');
  // Start from a staged copy (as production does, so this checkout's node-pty
  // isn't locked), but as our child with --parent-pid so a crashed harness
  // never leaves a daemon behind.
  const st = ensureStaged({ stateDir });
  const daemon = spawn(process.execPath, [st.script, `--ns=${ns}`, `--state-dir=${stateDir}`, `--parent-pid=${process.pid}`],
    { stdio: 'ignore', windowsHide: true, cwd: st.dir });
  const client = await waitFor(() => connect({ ns, stateDir, autostart: false }).catch(() => null), 15000, 150);
  if (!client) throw new Error('hearthd did not come up');

  const probeLog = path.join(stateDir, 'probe.log');
  const churn = (await client.newWindow({ session: 'soak', name: 'churn', cmd: process.execPath, args: ['-e', CHURN] })).target;
  const probe = (await client.newWindow({ session: 'soak', name: 'probe', cmd: process.execPath,
    args: [path.join(REPO, 'lib', 'hearthd', 'fixtures', 'probe-app.js'), probeLog] })).target;
  const targets = [churn, probe];
  let claude = null;
  if (WITH_CLAUDE) {
    try { execFileSync('where.exe', ['claude'], { stdio: 'ignore' }); } catch (_) { throw new Error('--claude given but claude is not on PATH'); }
    claude = (await client.newWindow({ session: 'soak', name: 'claude', cmd: 'claude', cwd: path.resolve(argv['claude-cwd'] || REPO) })).target;
    targets.push(claude);
    const text = async () => (await client.screen(claude)).lines.join('\n');
    await waitFor(async () => /trust this folder|>|❯/.test(await text()), 30000, 500);
    await sleep(2000);
    if (/trust this folder/i.test(await text())) {
      await client.input(claude, '\r'); // default option: trust
      await waitFor(async () => !/trust this folder/i.test(await text()), 15000, 500);
    }
  }
  const pid0 = (await client.stats()).pid;
  rec({ ev: 'start', ns, stateDir, pid: pid0, targets, minutes: MINUTES, churnMs: CHURN_MS, inboxEvery: INBOX_EVERY, node: process.version });
  console.error(`hearthd-soak: ns ${ns}, daemon pid ${pid0}, ${MINUTES} min, samples -> ${OUT}`);
  await sleep(5000);

  const c = { cycles: 0, mismatches: 0, blank: 0, errors: 0, noOutput: 0, inbox: 0, pidChanged: 0 };
  const samples = [];
  const sample = async () => {
    gc();
    const s = await client.stats();
    const ws = await client.ls();
    const h = process.memoryUsage();
    const row = {
      ev: 'sample', min: +((Date.now() - t0) / 60000).toFixed(2), ...c,
      pid: s.pid, rssMB: MB(s.mem.rss), heapUsedMB: MB(s.mem.heapUsed), heapTotalMB: MB(s.mem.heapTotal),
      externalMB: MB(s.mem.external), arrayBuffersMB: MB(s.mem.arrayBuffers), handles: s.handles,
      windows: s.windows, clients: s.clients,
      churnMB: MB((ws.find((w) => w.target === churn) || {}).bytes || 0),
      harnessRssMB: MB(h.rss), harnessHeapUsedMB: MB(h.heapUsed), harnessExternalMB: MB(h.external),
      harnessHandles: process.getActiveResourcesInfo().length,
      sysFreeMB: MB(os.freemem()), sysTotalMB: MB(os.totalmem()),
    };
    if (s.pid !== pid0) c.pidChanged++;
    samples.push(row);
    rec(row);
    console.error(`  ${row.min.toFixed(1)}m cycles=${c.cycles} daemon rss=${row.rssMB} heap=${row.heapUsedMB}/${row.heapTotalMB} ext=${row.externalMB}`
      + ` | harness rss=${row.harnessRssMB} handles=${row.harnessHandles} | sys free=${row.sysFreeMB} MB`);
  };

  const t0 = Date.now();
  const end = t0 + MINUTES * 60000;
  await sample();
  let lastSample = Date.now();
  while (Date.now() < end && !stopping) {
    c.cycles++;
    const target = targets[c.cycles % targets.length];
    const [cols, rows] = SIZES[c.cycles % SIZES.length];
    const dll = !(INBOX_EVERY > 0 && c.cycles % INBOX_EVERY === 0);
    if (!dll) c.inbox++;
    let o = null;
    try {
      o = openOuter(target, { cols, rows, dll, env });
      if (!(await waitFor(() => o.bytes > 0, 8000))) { c.noOutput++; rec({ ev: 'no-output', target, cycle: c.cycles }); }
      await sleep(1200);
      if (target === probe) { o.write(c.cycles % 10 === 0 ? '#' : 'k'); await sleep(300); }
      if (target === claude && c.cycles % 20 === 0) { o.write('x'); await sleep(200); o.write('\x7f'); await sleep(300); }
      if (target !== churn) {
        await sleep(700);
        const mine = (await o.screenText()).map((l) => l.trimEnd());
        const theirs = (await client.screen(target)).lines.map((l) => l.trimEnd());
        const bad = mine.map((l, i) => (l === theirs[i] ? -1 : i)).filter((i) => i >= 0);
        if (bad.length) {
          c.mismatches++;
          rec({ ev: 'mismatch', target, cycle: c.cycles, size: `${cols}x${rows}`, dll, rows: bad.length,
            client: mine[bad[0]], daemon: theirs[bad[0]] });
        }
        if (!mine.some((l) => l.trim())) { c.blank++; rec({ ev: 'blank', target, cycle: c.cycles }); }
      }
    } catch (e) {
      c.errors++;
      rec({ ev: 'error', cycle: c.cycles, target, msg: e.message });
    } finally {
      if (o) await o.close().catch((e) => { c.errors++; rec({ ev: 'close-error', msg: e.message }); });
      o = null;
    }
    if (Date.now() - lastSample >= SAMPLE_MS) {
      lastSample = Date.now();
      try { await sample(); } catch (e) { c.errors++; rec({ ev: 'stats-error', msg: e.message }); }
    }
  }
  try { await sample(); } catch (e) { c.errors++; rec({ ev: 'stats-error', msg: e.message }); }

  // Tear down: windows, daemon, state.
  await client.shutdown().catch(() => {});
  client.close();
  await waitFor(() => !pidAlive(daemon.pid), 10000);
  if (pidAlive(daemon.pid)) daemon.kill();

  const summary = summarize(samples, c);
  rec({ ev: 'done', ...c, summary });
  printSummary(summary, c);
  if (!argv['keep-state']) await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  else console.error(`state kept in ${stateDir}`);
  return summary.ok ? 0 : 1;
}

// Over the post-warmup samples: first/last = mean of the first/last 3,
// slope = least squares, per hour.
function summarize(all, c) {
  const warm = all.filter((s) => s.min >= WARMUP_MIN);
  const samples = warm.length >= 4 ? warm : all;
  const keys = ['rssMB', 'heapUsedMB', 'heapTotalMB', 'externalMB', 'arrayBuffersMB', 'handles',
    'harnessRssMB', 'harnessHeapUsedMB', 'harnessHandles', 'sysFreeMB'];
  const n = Math.min(3, Math.floor(samples.length / 2)) || 1;
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const out = {};
  for (const k of keys) {
    const ys = samples.map((s) => s[k]);
    const xs = samples.map((s) => s.min / 60);
    const mx = mean(xs);
    const my = mean(ys);
    const den = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    const slope = den ? xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / den : 0;
    out[k] = { first: +mean(ys.slice(0, n)).toFixed(1), last: +mean(ys.slice(-n)).toFixed(1),
      min: Math.min(...ys), max: Math.max(...ys), slopePerHour: +slope.toFixed(1) };
  }
  const harnessGrowth = out.harnessRssMB.last - out.harnessRssMB.first;
  const freeDrop = out.sysFreeMB.first - out.sysFreeMB.last;
  const failures = [];
  if (c.mismatches) failures.push(`${c.mismatches} screen mismatch(es)`);
  if (c.blank) failures.push(`${c.blank} blank screen(s)`);
  if (c.errors) failures.push(`${c.errors} error(s)`);
  if (c.noOutput) failures.push(`${c.noOutput} attach(es) with no output`);
  if (c.pidChanged) failures.push('daemon pid changed');
  if (harnessGrowth > MAX_DRIFT_MB) failures.push(`harness RSS grew ${harnessGrowth.toFixed(1)} MB`);
  if (freeDrop > MAX_FREE_DROP_MB) failures.push(`system free memory dropped ${freeDrop.toFixed(1)} MB`);
  return { samples: samples.length, warmupExcluded: all.length - samples.length,
    minutes: all.length ? all[all.length - 1].min : 0,
    harnessGrowthMB: +harnessGrowth.toFixed(1), sysFreeDropMB: +freeDrop.toFixed(1), metrics: out, failures, ok: !failures.length };
}

function printSummary(s, c) {
  console.error(`\nhearthd-soak: ${c.cycles} cycles (${c.inbox} inbox) in ${s.minutes} min, ${s.samples} samples after warmup -> ${OUT}`);
  console.error('metric                first     last      min       max    slope/h');
  for (const [k, v] of Object.entries(s.metrics)) {
    console.error(`${k.padEnd(20)} ${String(v.first).padStart(7)} ${String(v.last).padStart(8)} ${String(v.min).padStart(8)}`
      + ` ${String(v.max).padStart(8)} ${String(v.slopePerHour).padStart(9)}`);
  }
  console.error(s.ok ? 'PASS' : `FAIL: ${s.failures.join('; ')}`);
}

main().then((code) => process.exit(code), async (e) => {
  console.error(`hearthd-soak: ${e.stack || e.message}`);
  rec({ ev: 'fatal', msg: e.message });
  if (!argv['keep-state']) await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(1);
});
