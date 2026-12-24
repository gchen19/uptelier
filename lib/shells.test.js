const { test } = require('node:test');
const assert = require('node:assert');
const S = require('./shells');

const WIN = {
  SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', ProgramFiles: 'C:\\Program Files',
  LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd',
};
const PS5 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const files = (...list) => (f) => list.includes(f);
const wslOut = (text) => (exe, args, opts, cb) => cb(null, Buffer.from(text, 'utf16le'));
const LIST = '  NAME                   STATE           VERSION\r\n* Ubuntu-24.04           Stopped         2\r\n  Debian                 Running         1\r\n  docker-desktop         Running         2\r\n';

test('windows: every installed shell, WSL distros with their state', async () => {
  const list = await S.detectShells({
    platform: 'win32', env: WIN,
    exists: files(PS5, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\wsl.exe'),
    run: wslOut(LIST),
  });
  assert.deepStrictEqual(list.map((s) => s.id), ['powershell', 'pwsh', 'cmd', 'git-bash', 'wsl-ubuntu-24-04', 'wsl-debian']);
  assert.deepStrictEqual(list.map((s) => s.syntax), ['powershell', 'powershell', 'cmd', 'posix', 'posix', 'posix']);
  const u = list[4];
  assert.deepStrictEqual(u.args, ['-d', 'Ubuntu-24.04']);
  assert.match(u.note, /not running/);
  assert.strictEqual(list[5].note, '');
});

test('windows without WSL, Git or PowerShell 7 still has PowerShell and cmd', async () => {
  const list = await S.detectShells({ platform: 'win32', env: WIN, exists: files(PS5), run: () => { throw new Error('must not run'); } });
  assert.deepStrictEqual(list.map((s) => s.id), ['powershell', 'cmd']);
});

test('windows: WSL installed but broken lists the rest', async () => {
  const list = await S.detectShells({
    platform: 'win32', env: WIN, exists: files(PS5, 'C:\\Windows\\System32\\wsl.exe'),
    run: (e, a, o, cb) => cb(new Error('timed out')),
  });
  assert.deepStrictEqual(list.map((s) => s.id), ['powershell', 'cmd']);
});

test('wsl -l -v: UTF-8 output, localized titles, names with spaces', () => {
  const l = S.parseWslList(Buffer.from('  NOMBRE      ESTADO     VERSIÓN\n  My Distro     Stopped    2\n* kali-linux    Running    2\n'));
  assert.deepStrictEqual(l.map((d) => [d.name, d.isDefault, d.running]), [['kali-linux', true, true], ['My Distro', false, false]]);
  assert.deepStrictEqual(S.parseWslList(Buffer.from('Windows Subsystem for Linux has no installed distributions.\n')), []);
});

test('unix: $SHELL first, each once, login shells', async () => {
  const list = await S.detectShells({ platform: 'linux', env: { SHELL: '/usr/bin/zsh', PATH: '/usr/bin:/bin' }, exists: files('/usr/bin/zsh', '/bin/zsh', '/bin/bash', '/usr/bin/pwsh') });
  assert.deepStrictEqual(list.map((s) => [s.id, s.cmd]), [['zsh', '/usr/bin/zsh'], ['bash', '/bin/bash'], ['pwsh', '/usr/bin/pwsh']]);
  assert.deepStrictEqual(list[0].args, ['-l']);
  assert.strictEqual(list[2].syntax, 'powershell');
  assert.deepStrictEqual((await S.detectShells({ platform: 'linux', env: {}, exists: () => false })).map((s) => s.cmd), ['/bin/sh']);
});

test('HEARTHBAY_SHELLS adds, overrides and hides; bad input is refused', () => {
  const base = [{ id: 'cmd', label: 'Command Prompt', cmd: 'cmd.exe', args: [], syntax: 'cmd' }, { id: 'pwsh', label: 'P', cmd: 'pwsh', args: ['-NoLogo'], syntax: 'powershell' }];
  const out = S.applyConfig(base, '{"cmd":null,"pwsh":{"label":"Mine"},"msys":{"label":"MSYS2","cmd":"C:\\\\msys64\\\\usr\\\\bin\\\\bash.exe","args":["-l"]}}');
  assert.deepStrictEqual(out.map((s) => [s.id, s.label, s.syntax, s.args]), [['pwsh', 'Mine', 'powershell', ['-NoLogo']], ['msys', 'MSYS2', 'posix', ['-l']]]);
  for (const bad of ['{', '[]', '{"a b":{"cmd":"x"}}', '{"x":{"label":"no cmd"}}']) assert.throws(() => S.applyConfig(base, bad), /HEARTHBAY_SHELLS/);
});

test('a malformed HEARTHBAY_SHELLS still lists what was found', async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    const r = new S.ShellRegistry({ platform: 'linux', env: { SHELL: '/bin/bash', HEARTHBAY_SHELLS: '{oops' }, exists: files('/bin/bash') });
    assert.deepStrictEqual((await r.list()).map((s) => s.id), ['bash']);
    assert.strictEqual((await r.get('bash')).cmd, '/bin/bash');
    assert.strictEqual(await r.get('/bin/evil'), null);
  } finally { console.warn = warn; }
});

test('the client never sees a command', () => {
  assert.deepStrictEqual(S.publicShells([{ id: 'x', label: 'X', cmd: '/secret', args: ['a'], note: '' }]), [{ id: 'x', label: 'X' }]);
});
