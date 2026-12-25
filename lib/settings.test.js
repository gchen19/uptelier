'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { readDotEnv, loadDotEnv, settingsProblems } = require('./settings');

const REPO = path.join(__dirname, '..');
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HEARTH')));

function folder(t, env) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-settings-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (env !== undefined) fs.writeFileSync(path.join(dir, '.env'), env);
  return dir;
}

test('.env: comments, spaces, CRLF; the environment wins over it', (t) => {
  const file = path.join(folder(t, '\ufeffA = 1\r\n# B=2\r\n\r\nC=x=y\r\n=z\r\nnothing\r\nD=\r\nA=9\r\n'), '.env');
  assert.deepStrictEqual(readDotEnv(file), { A: '1', C: 'x=y', D: '' });
  assert.deepStrictEqual(loadDotEnv(file, { A: '5', C: '' }), { A: '5', C: 'x=y', D: '' });
  assert.deepStrictEqual(readDotEnv(`${file}.none`), {});
});

test('settings the server refuses to start with', () => {
  assert.deepStrictEqual(settingsProblems({}, 'win32'), []);
  assert.deepStrictEqual(settingsProblems({ HEARTHBAY_ENGINE: 'native', HEARTHBAY_PORT: '7682' }), []);
  assert.match(settingsProblems({ HEARTHBAY_ENGINE: 'Zellij' }, 'win32').join(), /HEARTHBAY_ENGINE=native/);
  for (const p of ['abc', '70000', '-1']) assert.match(settingsProblems({ HEARTHBAY_PORT: p }).join(), /not a port/);
});

test('check-settings.js: without node_modules, about another folder, and no secrets', (t) => {
  // What the deploy jobs do: lib and scripts of the new version, nothing else.
  const copy = folder(t);
  for (const d of ['lib', 'scripts']) fs.cpSync(path.join(REPO, d), path.join(copy, d), { recursive: true });
  const check = (dir) => spawnSync(process.execPath, [path.join(copy, 'scripts', 'check-settings.js'), dir], { env: CLEAN, encoding: 'utf8' });
  const good = check(folder(t, 'HEARTHBAY_ENGINE=native\nHEARTHBAY_PORT=7682\n'));
  assert.deepStrictEqual([good.status, good.stdout.trim(), good.stderr], [0, 'settings: ok', '']);
  assert.strictEqual(check(folder(t)).status, 0, 'no .env');
  const bad = check(folder(t, 'VAPID_PRIVATE_KEY=s3cret\nHEARTHBAY_ENGINE=zellij\n'));
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /Zellij support was removed; set HEARTHBAY_ENGINE=native/);
  assert.doesNotMatch(bad.stdout + bad.stderr, /s3cret/);
});

test('check-settings.js: says whether it is the .env or a variable, and one does not hide the other', (t) => {
  const check = (file, engine) => {
    const dir = folder(t, `HEARTHBAY_ENGINE=${file}\n`);
    const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'check-settings.js'), dir], { env: { ...CLEAN, ...(engine && { HEARTHBAY_ENGINE: engine }) }, encoding: 'utf8' });
    return { code: r.status, named: r.stderr.split('\n').filter((l) => /Zellij/.test(l)).map((l) => (l.startsWith(path.join(dir, '.env') + ': ') ? 'file' : /^an environment variable/.test(l) ? 'variable' : l)) };
  };
  assert.deepStrictEqual(check('native', 'zellij'), { code: 1, named: ['variable'] });
  // Who asks may have a variable that the server doesn't get.
  assert.deepStrictEqual(check('zellij', 'native'), { code: 1, named: ['file'] });
  assert.deepStrictEqual(check('zellij', 'zellij'), { code: 1, named: ['file', 'variable'] });
  assert.deepStrictEqual(check('native', 'native'), { code: 0, named: [] });
});

test('the server says the same, in one line, and stops', () => {
  const r = spawnSync(process.execPath, [path.join(REPO, 'server.js')], { env: { ...CLEAN, HEARTHBAY_ENGINE: 'zellij' }, encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /^hearthbay: HEARTHBAY_ENGINE=zellij: .*\n$/);
});
