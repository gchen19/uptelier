// #106 regression for hearthd (#137): killing inbox-ConPTY processes must not
// take the daemon down.
//
// node-pty's default (inbox ConPTY) kill() forks conpty_console_list_agent.js,
// whose AttachConsole fails on this host on every call: a stack dump on stderr
// plus a 5 s fallback timer. hearthd closes its own windows without that helper
// (tameKill in lib/terminal-backend.js), but such kills still happen around it:
//   - client side: a terminal hosting `hearth attach` on inbox ConPTY (conhost)
//     gets killed mid-attach, so the daemon sees an abrupt disconnect;
//   - daemon side: `hearth kill` on the daemon's own windows.
// Either way the daemon must keep its pid, keep answering, and keep serving
// the surviving windows with a correct screen.
//
//   node --test lib/hearthd/conpty-kill.test.js

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const WIN = process.platform === 'win32';
const skip = WIN ? false : 'hearthd is Windows-only this release';

const PROBE = path.join(__dirname, 'fixtures', 'probe-app.js');
const KILLS = Number(process.env.HEARTHD_TEST_KILLS) || 10;
// node-pty's inbox kill() gives its console-list helper 5 s, then kills by pid.
const HELPER_FALLBACK_MS = 5500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch (_) { return []; } };

// One isolated daemon (own namespace + temp state dir, exits with this
// process via --parent-pid).
async function startDaemon(tag, extraEnv = {}) {
  const ns = `k106-${tag}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `hearthd-k106-${tag}-`)));
  const proc = spawn(process.execPath, [path.join(__dirname, 'hearthd.js'), `--ns=${ns}`, `--state-dir=${stateDir}`,
    `--parent-pid=${process.pid}`], { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...extraEnv } });
  const { connect } = require('./client');
  const client = await waitFor(() => connect({ ns, stateDir, autostart: false }).catch(() => null), 10000, 100);
  assert.ok(client, `daemon ${tag} came up`);
  const env = { ...process.env, HEARTHD_NS: ns, HEARTHD_STATE_DIR: stateDir, HEARTHD_NO_AUTOSTART: '1' };
  const d = { ns, stateDir, proc, client, env, logFile: path.join(stateDir, `hearthd-${ns}.log`) };
  d.stop = async () => {
    if (!client.closed) {
      const exited = new Promise((r) => proc.once('exit', r));
      await client.shutdown().catch(() => {});
      client.close();
      await Promise.race([exited, sleep(8000)]);
    }
    if (proc.exitCode === null) proc.kill();
    await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return d;
}

// The daemon log must not record a crash.
function assertNoUncaught(d) {
  const log = fs.readdirSync(d.stateDir).filter((f) => f.endsWith('.log'))
    .map((f) => fs.readFileSync(path.join(d.stateDir, f), 'utf8')).join('\n');
  assert.doesNotMatch(log, /UNCAUGHT|UNHANDLED/, 'daemon log records no uncaught error');
}

async function newProbe(client, stateDir, session) {
  const logf = path.join(stateDir, `probe-${session}-${crypto.randomBytes(2).toString('hex')}.log`);
  const r = await client.newWindow({ session, name: 'probe', cmd: process.execPath, args: [PROBE, logf] });
  assert.ok(await waitFor(() => lines(logf).length > 0, 8000), 'probe started');
  return { target: r.target, logf };
}

test(`client side: ${KILLS} hard kills of inbox-ConPTY \`hearth attach\` terminals`, { skip, timeout: 300000 }, async (t) => {
  const { openOuter } = require('./fixtures/outer');
  const d = await startDaemon('client');
  try {
    const pid0 = (await d.client.stats()).pid;
    const { target, logf } = await newProbe(d.client, d.stateDir, 'k');
    for (let i = 0; i < KILLS; i++) {
      const o = openOuter(target, { dll: false, env: d.env, cols: 100 + (i % 3) * 10, rows: 30 });
      assert.ok(await waitFor(() => o.raw.includes('PROBE-READY'), 8000), `attach ${i} drew`);
      const from = lines(logf).length;
      o.write('k');
      assert.ok(await waitFor(() => lines(logf).slice(from).includes('in 6b'), 3000), `attach ${i}: input reached the window`);
      await o.close({ how: 'kill' });
      const st = await d.client.stats();
      assert.strictEqual(st.pid, pid0, `same daemon after kill ${i}`);
    }
    // The killed clients are gone from the window, and it still serves.
    assert.ok(await waitFor(async () => {
      const w = (await d.client.ls()).find((x) => x.target === target);
      return w && w.clients === 0;
    }, 5000), 'no stale clients left on the window');
    const o = openOuter(target, { dll: true, env: d.env });
    assert.ok(await waitFor(() => o.raw.includes('PROBE-READY'), 8000), 'a fresh attach still works');
    await sleep(500);
    const mine = (await o.screenText()).map((l) => l.trimEnd());
    const theirs = (await d.client.screen(target)).lines.map((l) => l.trimEnd());
    assert.deepStrictEqual(mine, theirs, 'reattached screen equals the daemon screen');
    await o.close();
    assertNoUncaught(d);
    t.diagnostic(`${KILLS} inbox-ConPTY client kills; daemon pid ${pid0} unchanged`);
  } finally {
    await d.stop();
    // Each inbox kill() above left a 5 s timer in THIS process: when the
    // console-list helper fails (it does), node-pty falls back to
    // process.kill(<the pty's shell pid>) 5 s later. That pid is long dead by
    // then and Windows may have handed it to a new process; on a fresh CI VM
    // it went to the next test's probe window, which then vanished. Let the
    // timers fire before anything else starts. (hearthd and the server have no
    // such timer: tameKill in lib/terminal-backend.js.)
    await sleep(HELPER_FALLBACK_MS);
  }
});

test('a terminal that ended, or was closed, leaves no console process behind', { skip, timeout: 120000 }, async (t) => {
  const d = await startDaemon('left');
  const consoles = () => new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${d.proc.pid}" | Where-Object { $_.Name -in 'conhost.exe','OpenConsole.exe' }).Count`],
    { windowsHide: true, timeout: 30000 }, (e, out) => (e ? reject(e) : resolve(Number(out.trim()))));
  });
  try {
    const before = await consoles();
    const open = () => d.client.newWindow({ session: 'left', cmd: 'cmd.exe', args: [] });
    const made = [];
    for (let i = 0; i < 6; i++) made.push((await open()).target);
    assert.ok(await consoles() >= before + 6, 'each terminal has a console process: this counts them');
    const did = {};
    for (const [i, target] of made.entries()) {
      did[target] = i % 2 ? await d.client.kill(target) : await d.client.input(target, 'exit\r');
    }
    if (!await waitFor(async () => (await d.client.ls()).length === 0, 15000)) {
      // Which, how it was ended, and what is on its screen.
      const stayed = [];
      for (const { target, pid } of await d.client.ls()) {
        let alive = true;
        try { process.kill(pid, 0); } catch (_) { alive = false; }
        const { lines: seen } = await d.client.screen(target);
        stayed.push({ target, told: made.indexOf(target) % 2 ? 'closed' : 'exit', answer: did[target], alive, screen: seen.map((l) => l.trimEnd()).filter(Boolean) });
      }
      assert.fail(`the terminals are not all gone: ${JSON.stringify(stayed, null, 1)}`);
    }
    let left;
    await waitFor(async () => (left = await consoles()) <= before, 15000, 500);
    assert.ok(left <= before, `${left - before} of 6 console processes are left`);
    t.diagnostic(`console processes: ${before} before, ${left} after`);
    assertNoUncaught(d);
  } finally { await d.stop(); }
});

// node-pty 1.1.0 as shipped gets this wrong now and then: scripts/postinstall.js.
test('terminals that end at the same moment all go, and the daemon stays', { skip, timeout: 120000 }, async (t) => {
  const d = await startDaemon('together');
  try {
    const pid0 = (await d.client.stats()).pid;
    const ROUNDS = 10, N = 8;
    for (let r = 0; r < ROUNDS; r++) {
      const made = [];
      for (let i = 0; i < N; i++) made.push((await d.client.newWindow({ session: 'together', cmd: 'cmd.exe', args: [] })).target);
      await sleep(500);
      await Promise.all(made.map((x) => d.client.input(x, 'exit\r')));
      const gone = await waitFor(async () => (await d.client.ls()).length === 0, 15000);
      assert.ok(gone, `round ${r}: still there: ${(await d.client.ls()).map((w) => w.target).join(', ')}`);
    }
    assert.strictEqual((await d.client.stats()).pid, pid0, 'same daemon');
    assertNoUncaught(d);
    t.diagnostic(`${ROUNDS} times ${N} terminals at once`);
  } finally { await d.stop(); }
});

test(`daemon side: ${KILLS} kills of inbox-ConPTY windows inside hearthd`, { skip, timeout: 300000 }, async (t) => {
  const d = await startDaemon('daemon', { HEARTHBAY_CONPTY_DLL: '0' });
  try {
    const pid0 = (await d.client.stats()).pid;
    const keep = await newProbe(d.client, d.stateDir, 'keep');
    for (let i = 0; i < KILLS; i++) {
      const r = await d.client.newWindow({ session: 'victim', cmd: process.execPath,
        args: ['-e', 'console.log("victim"); setInterval(() => {}, 1e9)'] });
      assert.ok(await waitFor(async () => (await d.client.screen(r.target)).lines.join('\n').includes('victim'), 8000),
        `victim ${i} ran`);
      await d.client.kill(r.target);
      assert.strictEqual((await d.client.stats()).pid, pid0, `same daemon after kill ${i}`);
    }
    // Every victim is reaped (the helper's 5 s fallback may delay the exit).
    assert.ok(await waitFor(async () => !(await d.client.ls()).some((w) => w.session === 'victim'), 15000),
      'killed windows are gone');
    // Let the daemon's pending pid-kill fallbacks fire (see the client-side
    // test) before checking that the surviving window is still there.
    await sleep(HELPER_FALLBACK_MS);
    // The surviving window still takes input.
    const from = lines(keep.logf).length;
    await d.client.input(keep.target, 'z');
    assert.ok(await waitFor(() => lines(keep.logf).slice(from).includes('in 7a'), 3000), 'surviving window still served');
    assertNoUncaught(d);
    t.diagnostic(`${KILLS} inbox-ConPTY window kills inside the daemon; pid ${pid0} unchanged`);
  } finally {
    await d.stop();
  }
});
