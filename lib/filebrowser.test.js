'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fb = require('./filebrowser');

test('deny-list: logins, histories and agent credentials, wherever they are', () => {
  const h = (p) => path.join(path.sep, 'home', 'u', ...p.split('/'));
  for (const p of ['.claude/.credentials.json', '.config/gh/hosts.yml', '.docker/config.json', '.kube/config', '.bash_history', '.zsh_history',
    '.codex/auth.json', '.hearthbay/vapid.json', '.HEARTHBAY/vapid.json', 'proj/.ENV', 'proj/.git/config', 'keys/server.p12', '.config/gcloud/x/y.db',
    '.cargo/credentials.toml', '.gemini/oauth_creds.json']) assert.ok(fb.isDenied(h(p)), p);
  for (const p of ['.config/nvim/init.lua', '.claude/settings.json', 'proj/.docker/Dockerfile', '.codex/config.toml', 'gh/hosts.yml', 'proj/config/gh/x',
    'proj/history.md', 'proj/.github/workflows/ci.yml', '.cargo/config.toml', '.config']) assert.ok(!fb.isDenied(h(p)), p);
});

test('deny-list: the key of the terminal service, also where its folder was moved', () => {
  const deny = fb.buildDenyConfig();
  const denied = (p) => fb.isDenied(path.normalize(p), deny); // with "\\" on Windows
  for (const p of ['/srv/state/hearthd-main.token', '/x/hearthd-s1.token']) assert.ok(denied(p), p);
  for (const p of ['/srv/state/hearthd-main.log', '/x/design.token']) assert.ok(!denied(p), p);
});

test('deny-list: both slashes on Windows, whoever wrote the path', () => {
  const W = 'win32', cfg = { ...fb.buildDenyConfig(['private/*.csv']), secretPrefixes: ['C:\\Users\\u\\vault', 'D:/keys'] };
  for (const p of ['C:\\srv\\state\\hearthd-main.token', 'C:/srv/state/hearthd-main.token', '/srv/state/hearthd-main.token', 'C:\\p/.config\\gh/hosts.yml', '//nas/s/.env', 'C:/x/private/a.csv',
    'c:/users/U/Vault/a.txt', 'C:\\Users\\u\\vault', 'D:\\keys\\a.txt']) assert.ok(fb.isDenied(p, cfg, W), p);
  for (const p of ['C:/srv/state/hearthd-main.log', 'C:/Users/u/vault2/a.txt', 'C:/Users/u', 'E:/keys/a.txt', 'C:/x/public/a.csv']) assert.ok(!fb.isDenied(p, cfg, W), p);
  assert.ok(!fb.isDenied('/x/a\\.env', cfg, 'linux'), 'one name with a backslash in it');
  assert.ok(fb.isDenied('/x/.env', cfg, 'linux'));
});

test('deny-list: a glob with a slash works for FILEBROWSER_DENY too', () => {
  const cfg = fb.buildDenyConfig(['private/*.csv']);
  assert.ok(fb.isDenied(path.join(path.sep, 'x', 'private', 'a.csv'), cfg));
  assert.ok(!fb.isDenied(path.join(path.sep, 'x', 'public', 'a.csv'), cfg));
});

test('network paths are recognised before anything touches them', () => {
  const W = 'win32';
  assert.strictEqual(fb.networkShare('\\\\Evil\\Share\\x', W), 'evil\\share');
  assert.strictEqual(fb.networkShare('//evil/share/x', W), 'evil\\share');
  assert.strictEqual(fb.networkShare('C:\\work\\x', W), null);
  assert.strictEqual(fb.networkShare('\\work\\x', W), null);
  assert.strictEqual(fb.networkShare('//evil/share', 'linux'), null, 'just a doubled slash elsewhere');
  const roots = ['C:\\work', '\\\\nas\\proj\\repo'];
  assert.ok(fb.needsNetwork('\\\\evil\\s\\x', roots, W));
  assert.ok(fb.needsNetwork('\\\\nas\\other\\x', roots, W));
  assert.ok(!fb.needsNetwork('\\\\NAS\\proj\\repo\\a.ts', roots, W), 'a window already works on that share');
  assert.ok(!fb.needsNetwork('\\\\wsl$\\Ubuntu\\home\\u', ['\\\\wsl.localhost\\Ubuntu\\home'], W));
  assert.ok(!fb.needsNetwork('D:\\x', roots, W));
  for (const p of ['\\\\?\\C:\\x', '\\\\.\\pipe\\x', '\\\\?\\UNC\\evil\\s', '\\\\']) assert.ok(fb.needsNetwork(p, ['\\\\?\\C:\\'], W), p);
});

test('resolveJailed: links out of the folder are refused, links inside are followed', { skip: process.platform === 'win32' }, (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fb-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(path.join(d, 'root'));
  fs.writeFileSync(path.join(d, 'out.txt'), 'x');
  fs.writeFileSync(path.join(d, 'root', 'in.txt'), 'x');
  fs.symlinkSync(path.join(d, 'out.txt'), path.join(d, 'root', 'bad'));
  fs.symlinkSync('in.txt', path.join(d, 'root', 'good'));
  assert.strictEqual(fb.resolveJailed(path.join(d, 'root'), 'good'), path.join(d, 'root', 'in.txt'));
  assert.throws(() => fb.resolveJailed(path.join(d, 'root'), 'bad'), { status: 403 });
  assert.throws(() => fb.resolveJailed(path.join(d, 'root'), '../out.txt'), { status: 403 });
});

test('resolveJailed: outside the folder, what exists and what does not get the same answer', { skip: process.platform === 'win32' }, (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fb-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const root = path.join(d, 'root'), link = (to, name) => fs.symlinkSync(to, path.join(root, name));
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(d, 'out'));
  fs.writeFileSync(path.join(d, 'out', 'there'), 'x');
  link('../out', 'dir'); link('../out/there', 'one'); link('../out/none', 'two'); link('two', 'three'); link('../nodir/x', 'four');
  link('sub/none', 'inner'); link('loop', 'loop');
  const said = (rel) => { try { return fb.resolveJailed(root, rel); } catch (e) { return `${e.status} ${e.message}`; } };
  const no = '403 Outside working directory';
  for (const rel of ['../out/there', '../out/none', '../nodir/none', '../out', '../none', '../root-2', 'dir/there', 'dir/none', 'dir/a/b', 'one', 'two', 'three', 'four', 'sub/../../out/none']) assert.strictEqual(said(rel), no, rel);
  // In the folder it is still said that a file is missing.
  for (const rel of ['none', 'sub/none', 'none/a/b', 'inner', 'sub/../none', 'loop']) assert.strictEqual(said(rel), '404 Not found', rel);
  assert.strictEqual(said('sub'), path.join(root, 'sub'));
});

test('a mapped Windows drive keeps its letter: its real path is the share behind it', () => {
  const W = 'win32';
  assert.ok(fb.lostDrive('Z:\\proj', '\\\\nas\\team\\proj', W));
  assert.ok(!fb.lostDrive('C:\\proj', 'C:\\Proj', W));
  assert.ok(!fb.lostDrive('\\\\nas\\team\\proj', '\\\\nas\\team\\proj', W), 'opened as a share: stays one');
  assert.ok(!fb.lostDrive('/proj', '//proj', 'linux'));
  for (const drive of ['\\\\nas\\team\\', '\\\\nas\\team']) {
    assert.strictEqual(fb.keepDrive('Z:\\PROJ\\a.ts', '\\\\nas\\Team\\Proj\\a.ts', drive), 'Z:\\Proj\\a.ts');
    assert.strictEqual(fb.keepDrive('z:\\', drive, drive), 'z:\\');
    assert.strictEqual(fb.keepDrive('Z:\\link', '\\\\nas\\team2\\x', drive), '\\\\nas\\team2\\x', 'a link that leaves the drive');
  }
  assert.strictEqual(fb.keepDrive('C:\\link', '\\\\nas\\team\\x', 'C:\\'), '\\\\nas\\team\\x');
  // So its own files are no foreign share to the window working there.
  assert.ok(!fb.needsNetwork(fb.keepDrive('Z:\\proj', '\\\\nas\\team\\proj', '\\\\nas\\team'), ['Z:\\proj'], W));
});
