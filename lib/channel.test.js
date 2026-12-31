'use strict';
// scripts/channel.js, which the workflows run, on a remote of its own.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'channel.js');

test('channels go forward only, and a release needs a tested commit', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-channel-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const work = path.join(root, 'work'), origin = path.join(root, 'origin.git');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(work);
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git('init', '-q'); git('checkout', '-q', '-b', 'main'); git('remote', 'add', 'origin', origin);
  const commit = (version, lock = version) => {
    fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(work, 'package-lock.json'), JSON.stringify({ version: lock }));
    git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', version);
    return git('rev-parse', 'HEAD');
  };
  const output = path.join(root, 'output');
  const run = (...a) => { fs.writeFileSync(output, ''); const r = spawnSync(process.execPath, [SCRIPT, ...a], { cwd: work, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output } }); return { code: r.status, out: r.stdout + r.stderr }; };
  const on = (b) => git('ls-remote', 'origin', `refs/heads/${b}`).split(/\s/)[0];

  const a = commit('1.0.0'), b = commit('1.0.1');
  assert.strictEqual(run('move', 'edge', a).code, 0);
  assert.strictEqual(on('edge'), a);
  git('tag', 'v1.0.1', b);
  assert.match(run('check-release', 'v1.0.1').out, /not on edge/);
  assert.strictEqual(run('move', 'edge', b).code, 0);
  assert.strictEqual(run('move', 'edge', a).code, 0, 'an older run that ends later');
  assert.strictEqual(on('edge'), b, 'does not take it back');

  assert.strictEqual(run('check-release', 'v1.0.1').code, 0);
  assert.strictEqual(fs.readFileSync(output, 'utf8'), `commit=${b}\nprerelease=false\n`);
  git('tag', 'v2.0.0', b);
  assert.match(run('check-release', 'v2.0.0').out, /says 1\.0\.1/);
  for (const bad of ['v1', 'nightly', 'v1.0.1;x']) assert.strictEqual(run('check-release', bad).code, 1, bad);
  const c = commit('1.1.0-rc.1'); git('tag', '-m', 'annotated', 'v1.1.0-rc.1', c); run('move', 'edge', c);
  assert.strictEqual(run('check-release', 'v1.1.0-rc.1').code, 0);
  assert.strictEqual(fs.readFileSync(output, 'utf8'), `commit=${c}\nprerelease=true\n`);

  git('checkout', '-q', '-b', 'side', a);
  const side = commit('9.0.0');
  assert.match(run('move', 'edge', side).out, /does not follow/);
  assert.strictEqual(on('edge'), c);
  assert.strictEqual(run('move', 'main', c).code, 1, 'no other branch');
});
