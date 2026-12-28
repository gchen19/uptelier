// `hearth admin install` for real: writes under Program Files, sets ACLs and
// registers a Scheduled Task, in a folder and under a name of its own, and takes
// them away again. A real install beside it is left alone. On Windows, elevated:
//   HEARTHD_TEST_ADMIN=1 node --test lib/hearthd/admin-install.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const admin = require('./admin');
const { connect } = require('./client');
const { pidAlive } = require('./stage');

const run = process.platform === 'win32' && process.env.HEARTHD_TEST_ADMIN === '1';
const NS = `ci${process.pid}`;
// For as long as the test takes, it opens an elevated shell on this machine.
const PASS = crypto.randomBytes(18).toString('hex');
// All installs of a user share one folder, and the passphrase in it. This one is
// under Program Files too, or its ACLs would say nothing.
if (run) process.env.HEARTHBAY_ADMIN_DIR = path.join(process.env.ProgramW6432 || process.env.ProgramFiles, `Hearthbay-test-${NS}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  for (;;) { let v = null; try { v = await fn(); } catch (_) { /* not yet */ } if (v || Date.now() > end) return v; await sleep(250); }
}

// Ends this test's daemon, whatever state it is in: stopping the task ends only
// the cmd.exe around it.
async function endDaemon(p) {
  let c;
  try { c = await connect({ ns: p.ns, stateDir: p.stateDir, autostart: false }); } catch (_) { return; }
  let pid = 0;
  try {
    pid = (await c.stats()).pid;
    await c.unlock(PASS);
    await c.shutdown();
  } catch (_) { /* gone, or below */ }
  c.close();
  if (!pid) return;
  if (await waitFor(() => !pidAlive(pid), 8000)) return;
  try { process.kill(pid); } catch (_) { /* gone */ }
  await waitFor(() => !pidAlive(pid), 5000);
}

test('install, unlock, an elevated shell, uninstall', { skip: run ? false : 'opt-in, on an elevated Windows', timeout: 180000 }, async () => {
  let direct = null;
  const own = admin.adminPaths({ ns: NS });
  const open = [];
  console.log(`# if this is cut off, these stay: the task "${admin.taskName(NS)}" and ${own.root}`);
  try {
    const p = await admin.install({ ns: NS, passphrase: PASS });
    assert.strictEqual(p.root, process.env.HEARTHBAY_ADMIN_DIR);
    assert.ok(admin.adminInstalled({ ns: NS }));
    // Nobody but administrators and the system may write where it runs from.
    const acl = (f) => execFileSync('icacls', [f], { encoding: 'utf8' });
    const st = fs.readdirSync(path.join(p.root, 'hearthd')).map((d) => path.join(p.root, 'hearthd', d));
    for (const f of [p.stateDir, p.passphrase, p.token, ...st]) {
      for (const line of acl(f).split(/\r?\n/)) {
        const m = /([^\\\s:]+(?: [^\\\s:]+)*):((?:\([^)]*\))+)\s*$/.exec(line);
        if (!m || /^(Administrators|SYSTEM|TrustedInstaller|CREATOR OWNER)$/i.test(m[1])) continue;
        assert.ok(!/[(,](F|M|W|WD|AD|D|DC|WDAC|WO|GA|GW)(?=[,)])/.test(m[2]), `${f} is writable by ${line.trim()}`);
      }
    }
    assert.ok(!/Users:/.test(acl(p.passphrase)), acl(p.passphrase));

    const dial = () => connect({ ns: p.ns, stateDir: p.stateDir, autostart: false });
    let c = await waitFor(dial, 20000);
    if (!c) {
      // An interactive-logon task does not start where nobody is logged on
      // (a CI service account). Its command line, run directly, is the same.
      console.log('# the task did not start here; running its command line directly');
      const t = admin.taskCommand({ dir: st[0], stateDir: p.stateDir, ns: p.ns, passphrase: p.passphrase });
      direct = spawn(t.exe, [t.args], { cwd: st[0], windowsVerbatimArguments: true, stdio: 'ignore', windowsHide: true });
      c = await waitFor(dial, 20000);
    }
    assert.ok(c, 'the elevated hearthd does not answer');
    open.push(c);
    await assert.rejects(c.newWindow({ session: 'administrator', cols: 100, rows: 30 }), { code: 'ELOCKED' });
    await assert.rejects(c.unlock('wrong passphrase'), { code: 'EBADPASS' });
    const { grant } = await c.unlock(PASS);
    const { target } = await c.newWindow({ session: 'administrator', cmd: 'powershell.exe', args: ['-NoLogo', '-NoProfile'], cols: 120, rows: 30 });
    const a = await connect({ ns: p.ns, stateDir: p.stateDir, autostart: false, grant });
    open.push(a);
    await a.attach(target, { cols: 120, rows: 30 });
    a.write("'elevated=' + ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')\r");
    const seen = await waitFor(async () => (await c.screen(target)).lines.some((l) => /^elevated=True/.test(l)), 20000);
    assert.ok(seen, (await c.screen(target)).lines.join('\n'));
    await c.kill(target);
    // Installing again, as after an update: the new daemon runs, not the old one.
    if (!direct) {
      const was = (await c.stats()).pid;
      await admin.install({ ns: NS, passphrase: PASS });
      const now = await waitFor(async () => { const n = await dial(); open.push(n); const { pid } = await n.stats(); return pid !== was && pid; }, 20000);
      assert.ok(now, `the daemon from before (${was}) still answers`);
      assert.ok(!pidAlive(was), `the daemon from before (${was}) still runs`);
    }
  } finally {
    for (const x of open) x.close();
    await endDaemon(own);
    if (direct) direct.kill();
    await admin.uninstall({ ns: NS });
  }
  const left = execFileSync('powershell.exe', ['-NoProfile', '-Command', '@(Get-ScheduledTask | Where-Object TaskName -eq $env:HB_TASK).Count'], { encoding: 'utf8', env: { ...process.env, HB_TASK: admin.taskName(NS) } });
  assert.strictEqual(left.trim(), '0', 'its task is gone');
  assert.ok(!admin.adminInstalled({ ns: NS }));
  assert.ok(!fs.existsSync(process.env.HEARTHBAY_ADMIN_DIR), 'its folder is gone');
});
