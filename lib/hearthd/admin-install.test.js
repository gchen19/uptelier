// `hearth admin install` for real: writes under Program Files, sets ACLs and
// registers a Scheduled Task. Only on a throwaway Windows machine, elevated:
//   HEARTHD_TEST_ADMIN=1 node --test lib/hearthd/admin-install.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const admin = require('./admin');
const { connect } = require('./client');

const run = process.platform === 'win32' && process.env.HEARTHD_TEST_ADMIN === '1';
const NS = `ci${process.pid}`;
const PASS = 'correct horse 9';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  for (;;) { let v = null; try { v = await fn(); } catch (_) { /* not yet */ } if (v || Date.now() > end) return v; await sleep(250); }
}

test('install, unlock, an elevated shell, uninstall', { skip: run ? false : 'opt-in, on a throwaway elevated Windows', timeout: 180000 }, async () => {
  let direct = null;
  try {
    const p = await admin.install({ ns: NS, passphrase: PASS });
    assert.ok(admin.adminInstalled({ ns: NS }));
    // Nobody but administrators and the system may write where it runs from.
    const acl = (f) => execFileSync('icacls', [f], { encoding: 'utf8' });
    const st = fs.readdirSync(path.join(p.root, 'hearthd')).map((d) => path.join(p.root, 'hearthd', d));
    for (const f of [p.stateDir, p.passphrase, p.token, ...st]) {
      for (const line of acl(f).split(/\r?\n/)) {
        const m = /([^\\\s:]+(?: [^\\\s:]+)*):((?:\([^)]*\))+)\s*$/.exec(line);
        if (!m || /^(Administrators|SYSTEM|TrustedInstaller|CREATOR OWNER)$/i.test(m[1])) continue;
        assert.ok(!/\((F|M|W|WD|AD|GA|GW)[,)]/.test(m[2]), `${f} is writable by ${line.trim()}`);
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
    await assert.rejects(c.newWindow({ session: 'administrator', cols: 100, rows: 30 }), { code: 'ELOCKED' });
    await assert.rejects(c.unlock('wrong passphrase'), { code: 'EBADPASS' });
    const { grant } = await c.unlock(PASS);
    const { target } = await c.newWindow({ session: 'administrator', cmd: 'powershell.exe', args: ['-NoLogo', '-NoProfile'], cols: 120, rows: 30 });
    const a = await connect({ ns: p.ns, stateDir: p.stateDir, autostart: false, grant });
    await a.attach(target, { cols: 120, rows: 30 });
    a.write("'elevated=' + ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')\r");
    const seen = await waitFor(async () => (await c.screen(target)).lines.some((l) => /^elevated=True/.test(l)), 20000);
    assert.ok(seen, (await c.screen(target)).lines.join('\n'));
    await c.kill(target);
    await c.shutdown().catch(() => {});
    a.close(); c.close();
  } finally {
    if (direct) direct.kill();
    await admin.uninstall({ ns: NS });
  }
  assert.ok(!admin.adminInstalled({ ns: NS }));
});
