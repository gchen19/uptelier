'use strict';

// The Scheduled Tasks of scripts/install-service.ps1 and scripts/update.js, for
// real. Only when asked for (CI does): the installer's task has a fixed name, so
// this never runs where Uptelier is installed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { schedule } = require('../scripts/update');

const skip = process.platform !== 'win32' ? 'Windows'
  : !process.env.UPTELIER_TEST_TASKS && 'registers Scheduled Tasks; UPTELIER_TEST_TASKS=1 runs it';
const installer = path.join(__dirname, '..', 'scripts', 'install-service.ps1');

function ps(script, env = {}) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
// Whose task it is, as a SID; '' without such a task.
const owner = (name) => ps(`$t = Get-ScheduledTask -TaskName '${name}' -ErrorAction SilentlyContinue
if ($t) { $u = $t.Principal.UserId; if ($u -notmatch '^S-1-') { $u = (New-Object Security.Principal.NTAccount($u)).Translate([Security.Principal.SecurityIdentifier]).Value }; $u }`).out.trim();
const me = () => ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').out.trim();
const remove = (name) => ps(`Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false -ErrorAction SilentlyContinue`);

// What a session over SSH says on a computer that is in no domain.
const overSsh = { USERDOMAIN: 'WORKGROUP' };

function installable(t) {
  assert.strictEqual(owner('Uptelier'), '', 'Uptelier is installed here; not touching its task');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'up-tasks-'));
  t.after(() => { remove('Uptelier'); fs.rmSync(home, { recursive: true, force: true }); });
  return { ...overSsh, USERPROFILE: home, UPTELIER_ENGINE: 'native', INSTALLER: installer };
}

test('the installer registers its task for this user, also over SSH', { skip }, (t) => {
  const r = ps('& $env:INSTALLER -Native -NoStart', installable(t));
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /Registered Scheduled Task: Uptelier/);
  assert.strictEqual(owner('Uptelier'), me());
});

test('a task that cannot be registered is an error, not "Registered"', { skip }, (t) => {
  const r = ps(`Import-Module ScheduledTasks
function global:New-ScheduledTaskPrincipal { ScheduledTasks\\New-ScheduledTaskPrincipal -UserId 'NOWHERE\\nobody' -LogonType Interactive }
& $env:INSTALLER -Native -NoStart`, installable(t));
  assert.notStrictEqual(r.code, 0, r.out);
  assert.match(r.out, /Failed to register the Scheduled Task/);
  assert.doesNotMatch(r.out, /Registered Scheduled Task/);
  assert.strictEqual(owner('Uptelier'), '');
});

test('the updater registers its task for this user, also over SSH', { skip }, (t) => {
  const service = `up-test-${process.pid}`;
  const name = `${service}-update`;
  t.after(() => remove(name));
  const at = { dir: path.join(__dirname, '..'), channel: 'edge', service, env: { ...process.env, ...overSsh }, say: () => {} };
  schedule(at);
  assert.strictEqual(owner(name), me());
  schedule({ ...at, remove: true });
  assert.strictEqual(owner(name), '');
});
