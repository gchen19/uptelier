// deploy-win guard (#137): `npm ci` in a checkout must succeed while a hearthd
// staged from that checkout is running.
//
// The trap (#132 spike, deploy-win run 30139924586): a process that has
// node-pty loaded keeps conpty.node, conpty.dll and OpenConsole.exe mapped, and
// Windows refuses to unlink them, so `npm ci` dies with EPERM. hearthd is
// long-lived (restarting it kills every session), so deploy-win can't stop it
// the way it stops the server; instead hearthd runs from a staged copy outside
// the checkout (stage.js). This test proves that on a scratch checkout:
//   1. `hearth start` stages + starts hearthd; a window makes it load node-pty;
//      `npm ci --omit=dev` (what deploy-win runs) then succeeds, and the daemon
//      and its window are unaffected.
//   2. Control: a daemon run straight from the checkout makes the same
//      `npm ci` fail with EPERM, so step 1 is a real test of the staging.
//
// Opt-in (it runs `npm ci` twice-plus against the registry/cache, ~1 min):
//   HEARTHD_TEST_DEPLOY=1 node --test lib/hearthd/deploy-guard.test.js

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const WIN = process.platform === 'win32';
const skip = !WIN ? 'hearthd is Windows-only this release'
  : process.env.HEARTHD_TEST_DEPLOY !== '1' ? 'set HEARTHD_TEST_DEPLOY=1 (runs npm ci)' : false;

const REPO = path.resolve(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

let root; // scratch checkout
let stateDir;
const ns = `dguard-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

function npmCi() {
  // npm is a .cmd shim on Windows; Node refuses to spawn those without a shell.
  // Fixed command string (no interpolated args), so the shell is harmless.
  const r = spawnSync('npm ci --omit=dev --no-audit --no-fund --prefer-offline', {
    cwd: root, shell: true, encoding: 'utf8', timeout: 300000, windowsHide: true,
  });
  return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` };
}

function hearth(args) {
  return spawnSync(process.execPath, [path.join(root, 'bin', 'hearth'), ...args], {
    env: { ...process.env, HEARTHD_NS: ns, HEARTHD_STATE_DIR: stateDir },
    encoding: 'utf8', timeout: 60000, windowsHide: true,
  });
}

// Make sure the daemon has node-pty (and with it the native files) loaded.
async function openWindow(client, marker) {
  const r = await client.newWindow({ session: 'g', cmd: process.execPath,
    args: ['-e', `console.log(${JSON.stringify(marker)}); setInterval(() => {}, 1e9)`] });
  assert.ok(await waitFor(async () => (await client.screen(r.target)).lines.join('\n').includes(marker), 10000),
    `window ${marker} ran`);
  return r.target;
}

async function stopDaemon(client) {
  if (!client || client.closed) return;
  const pid = (await client.stats()).pid;
  await client.shutdown().catch(() => {});
  client.close();
  const { pidAlive } = require('./stage');
  await waitFor(() => !pidAlive(pid), 10000);
}

test.before(() => {
  if (skip) return;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-dguard-repo-')));
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-dguard-state-')));
  // What the stage takes from elsewhere than lib/ too, or it can't be made.
  const others = require('./stage').SOURCES.filter((f) => !f.startsWith('lib/'));
  for (const rel of ['package.json', 'package-lock.json', 'bin', 'lib', path.join('scripts', 'postinstall.js'), ...others]) {
    fs.cpSync(path.join(REPO, rel), path.join(root, rel), { recursive: true });
  }
  const r = npmCi();
  assert.strictEqual(r.status, 0, `initial npm ci failed:\n${r.out}`);
});

test.after(async () => {
  if (skip) return;
  for (const d of [root, stateDir]) {
    if (d) await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

test('npm ci succeeds while a staged hearthd from this checkout is running', { skip, timeout: 600000 }, async () => {
  const s = hearth(['start']);
  assert.strictEqual(s.status, 0, s.stderr);
  const { connect } = require(path.join(root, 'lib', 'hearthd', 'client'));
  const client = await connect({ ns, stateDir, autostart: false });
  try {
    const st = await client.stats();
    assert.ok(!st.script.startsWith(root), `daemon runs from the staged copy, not the checkout (${st.script})`);
    const target = await openWindow(client, 'before-deploy');

    const ci = npmCi();
    assert.strictEqual(ci.status, 0, `npm ci failed with a staged hearthd running:\n${ci.out}`);

    const after = await client.stats();
    assert.strictEqual(after.pid, st.pid, 'deploy did not restart hearthd');
    assert.ok((await client.screen(target)).lines.join('\n').includes('before-deploy'), 'window survived the deploy');
    await openWindow(client, 'after-deploy');
  } finally {
    await stopDaemon(client);
  }
});

test('control: a hearthd running from the checkout itself makes npm ci fail (EPERM)', { skip, timeout: 600000 }, async () => {
  const proc = spawn(process.execPath, [path.join(root, 'lib', 'hearthd', 'hearthd.js'), `--ns=${ns}-direct`,
    `--state-dir=${stateDir}`, `--parent-pid=${process.pid}`], { stdio: 'ignore', windowsHide: true });
  const { connect } = require(path.join(root, 'lib', 'hearthd', 'client'));
  const client = await waitFor(() => connect({ ns: `${ns}-direct`, stateDir, autostart: false }).catch(() => null), 10000);
  assert.ok(client, 'direct daemon came up');
  let ci;
  try {
    assert.ok((await client.stats()).script.startsWith(root), 'control daemon runs from the checkout');
    await openWindow(client, 'direct');
    ci = npmCi();
  } finally {
    await stopDaemon(client);
    if (proc.exitCode === null) proc.kill();
  }
  assert.notStrictEqual(ci.status, 0, 'npm ci unexpectedly succeeded with node-pty locked by a running daemon');
  assert.match(ci.out, /EPERM|EBUSY/, ci.out);
});
