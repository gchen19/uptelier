'use strict';
// The deploy jobs' first step, as it stands in ci-cd.yml, on a stand-in live
// checkout: the new version is asked about its .env, and nothing in it changes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const STEP = 'Check the live settings against the new version';
const PWSH = process.env.HEARTHBAY_TEST_PWSH || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
const runs = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;

// -> the names of a job's steps, and the commands of the one above.
function job(name) {
  const yml = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci-cd.yml'), 'utf8').replace(/\r\n/g, '\n');
  const from = yml.indexOf(`\n  ${name}:\n`);
  const next = yml.slice(from + 1).search(/\n {2}[\w-]+:\n/);
  const text = next < 0 ? yml.slice(from) : yml.slice(from, from + 1 + next);
  const steps = [...text.matchAll(/^ {6}- name: (.*)$/gm)].map((m) => m[1]);
  const step = text.slice(text.indexOf(`- name: ${STEP}`));
  const run = /\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(step)[1].replace(/^ {10}/gm, '');
  return { steps, run };
}

for (const [name, win] of [['deploy', false], ['deploy-macos', false], ['deploy-win', true]]) {
  const can = win ? runs(PWSH, ['-NoProfile', '-Command', 'exit 0']) : process.platform !== 'win32';
  test(`${name}: a setting the new version refuses stops the update before it changes anything`, { skip: can ? false : 'not on this system' }, (t) => {
    const { steps, run } = job(name);
    assert.strictEqual(steps[1], STEP, 'right after the folder is known');
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-deploy-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const origin = path.join(dir, 'origin'), live = path.join(dir, 'live folder'), temp = path.join(dir, 'temp');
    fs.mkdirSync(origin); fs.mkdirSync(temp);
    git(origin, 'init', '-q'); git(origin, 'checkout', '-q', '-b', 'main');
    fs.writeFileSync(path.join(origin, '.gitignore'), '.env\n');
    git(origin, 'add', '-A'); git(origin, 'commit', '-q', '-m', 'old');
    git(dir, 'clone', '-q', origin, live);
    for (const d of ['lib', 'scripts']) fs.cpSync(path.join(REPO, d), path.join(origin, d), { recursive: true });
    git(origin, 'add', '-A'); git(origin, 'commit', '-q', '-m', 'new');
    const before = git(live, 'rev-parse', 'HEAD');

    const file = path.join(dir, win ? 'step.ps1' : 'step.sh');
    // As the runner starts it.
    fs.writeFileSync(file, win ? `$ErrorActionPreference = 'stop'\n${run}\nif ((Test-Path -LiteralPath variable:\\LASTEXITCODE)) { exit $LASTEXITCODE }` : run);
    const [cmd, args] = win ? [PWSH, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${file}'`]] : ['bash', ['-e', file]];
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HEARTH')));
    const check = (engine) => {
      fs.writeFileSync(path.join(live, '.env'), `HEARTHBAY_ENGINE=${engine}\n`);
      const r = spawnSync(cmd, args, { env: { ...clean, DEPLOY_DIR: live, RUNNER_TEMP: temp, TMPDIR: temp, GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1' }, encoding: 'utf8', timeout: 60000 });
      assert.strictEqual(git(live, 'rev-parse', 'HEAD'), before);
      assert.strictEqual(git(live, 'status', '--porcelain'), '');
      assert.deepStrictEqual(fs.readdirSync(temp), [], 'nothing left behind');
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const bad = check('zellij');
    assert.notStrictEqual(bad.code, 0, bad.out);
    assert.match(bad.out, /Zellij support was removed; set HEARTHBAY_ENGINE=native/);
    const good = check('native');
    assert.strictEqual(good.code, 0, good.out);
    assert.match(good.out, /settings: ok/);
  });
}
