'use strict';
// scripts/restart-service.ps1 with stand-ins for the Scheduled Task and the
// port: nothing real is stopped or started. With Windows PowerShell on Windows,
// elsewhere where there is a pwsh.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { HEADER } = require('./version');

const REPO = path.join(__dirname, '..');
const SHELL = process.env.HEARTHBAY_TEST_PWSH || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
const there = spawnSync(SHELL, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0;

// port: a real server is there (see answering()). commit: the folder is on it.
function restart(t, { env, args = '', answers = false, port = 0, commit = '' }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-restart-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['lib', 'scripts']) fs.cpSync(path.join(REPO, d), path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), env);
  if (commit) { fs.mkdirSync(path.join(dir, '.git')); fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `${commit}\n`); }
  const at = (f) => path.join(dir, f);
  fs.writeFileSync(at('hearthbay.log'), 'an old line\n');
  fs.writeFileSync(at('run.cmd'), `@echo off\r\n"node" server.js >> "${at('hearthbay.log')}" 2>&1\r\n`);
  fs.writeFileSync(at('did.txt'), '');
  const q = (s) => `'${s.replace(/'/g, "''")}'`;
  fs.writeFileSync(at('run.ps1'), `
function Get-ScheduledTask { [pscustomobject]@{ State = 'Ready'; Actions = @([pscustomobject]@{ Arguments = '/c "' + ${q(at('run.cmd'))} + '"' }) } }
function Get-ScheduledTaskInfo { [pscustomobject]@{ LastTaskResult = 1 } }
function Get-NetTCPConnection { }
function Stop-ScheduledTask { Add-Content ${q(at('did.txt'))} 'stop' }
function Start-ScheduledTask { Add-Content ${q(at('did.txt'))} 'start'; Add-Content ${q(at('hearthbay.log'))} 'hearthbay: listen EADDRINUSE' }
${port ? '' : `function Invoke-WebRequest { ${answers ? '[pscustomobject]@{ StatusCode = 200; Headers = @{} }' : "throw 'refused'"} }`}
& ${q(at(path.join('scripts', 'restart-service.ps1')))} -RepoPath ${q(dir)} -Port ${port || 1} -TimeoutSec 1 ${args}
exit $LASTEXITCODE
`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HEARTH')));
  const r = spawnSync(SHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', at('run.ps1')], { env: clean, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: r.stdout + r.stderr, did: fs.readFileSync(at('did.txt'), 'utf8').split(/\s+/).filter(Boolean) };
}

const skip = there ? false : 'no PowerShell';

test('a setting the server refuses: named, and the running server is not stopped', { skip }, (t) => {
  const r = restart(t, { env: 'HEARTHBAY_ENGINE=zellij\n' });
  assert.notStrictEqual(r.code, 0);
  assert.match(r.out, /Zellij support was removed/);
  assert.deepStrictEqual(r.did, []);
});

test('it can still be only stopped', { skip }, (t) => {
  const r = restart(t, { env: 'HEARTHBAY_ENGINE=zellij\n', args: '-StopOnly' });
  assert.strictEqual(r.code, 0, r.out);
  assert.deepStrictEqual(r.did, ['stop']);
});

test('a server that does not answer: what it logged since, not what was there', { skip }, (t) => {
  const r = restart(t, { env: 'HEARTHBAY_ENGINE=native\n' });
  assert.notStrictEqual(r.code, 0);
  assert.deepStrictEqual(r.did, ['stop', 'start']);
  assert.match(r.out, /hearthbay: listen EADDRINUSE/);
  assert.doesNotMatch(r.out, /an old line/);
});

test('a server that answers', { skip }, (t) => {
  const r = restart(t, { env: 'HEARTHBAY_ENGINE=native\n', answers: true });
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /serving on 1 \(HTTP 200\)/);
  assert.doesNotMatch(r.out, /EADDRINUSE/);
});

// Another process, as restart() blocks this one. -> its port
const answering = (t, code, version) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['-e', `const s = require('http').createServer((q, r) => { r.writeHead(${code}, ${JSON.stringify(version ? { [HEADER]: version } : {})}); r.end('x'); }).listen(0, '127.0.0.1', () => console.log(s.address().port))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  child.stdout.once('data', (d) => resolve(Number(d)));
});
const NEW = 'a'.repeat(40), OLD = 'b'.repeat(40);

for (const code of [200, 403]) {
  test(`HTTP ${code} from the version in the folder`, { skip }, async (t) => {
    const r = restart(t, { env: 'HEARTHBAY_ENGINE=native\n', commit: NEW, port: await answering(t, code, NEW) });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`HTTP ${code}\\), version aaaaaaa`));
  });

  test(`HTTP ${code} from an older copy is no success`, { skip }, async (t) => {
    for (const [v, says] of [[OLD, /answeredbyversionbbbbbbb/], ['', /namesnoversion/]]) {
      const r = restart(t, { env: 'HEARTHBAY_ENGINE=native\n', commit: NEW, port: await answering(t, code, v) });
      assert.notStrictEqual(r.code, 0, r.out);
      assert.match(r.out.replace(/\x1b\[[\d;]*m|[\s|]/g, ''), says); // (PowerShell breaks its lines anywhere)
    }
  });
}
