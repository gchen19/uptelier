// Unit tests for the WSL engine's path boundary (HEARTHBAY_ENGINE=wsl): the
// server lives on Windows, tmux lives inside the distro, and paths must be
// translated in both directions at the seam.
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');
const { endTmux } = require('../scripts/lib/end-tmux');

const { toWslPath, toWindowsPath } = require('./wsl-tmux-backend');

test('toWslPath: drive paths become /mnt/<drive>', () => {
  assert.strictEqual(toWslPath('C:\\Users\\x\\repo'), '/mnt/c/Users/x/repo');
  assert.strictEqual(toWslPath('D:\\'), '/mnt/d');
  assert.strictEqual(toWslPath('c:/mixed/seps'), '/mnt/c/mixed/seps');
});

test('toWslPath: POSIX paths pass through untouched', () => {
  assert.strictEqual(toWslPath('/home/you/repo'), '/home/you/repo');
  assert.strictEqual(toWslPath('/'), '/');
});

test('toWslPath: \\\\wsl.localhost UNC paths strip to the distro-side path', () => {
  assert.strictEqual(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\george'), '/home/you');
  assert.strictEqual(toWslPath('\\\\wsl$\\Ubuntu\\home\\george'), '/home/you');
});

test('toWindowsPath: /mnt/<drive> comes back as a drive path', () => {
  assert.strictEqual(toWindowsPath('/mnt/c/Users/x/repo', 'Ubuntu'), 'C:\\Users\\x\\repo');
  assert.strictEqual(toWindowsPath('/mnt/d', 'Ubuntu'), 'D:\\');
});

test('toWindowsPath: distro-internal paths become \\\\wsl.localhost UNC', () => {
  assert.strictEqual(toWindowsPath('/home/you/repo', 'Ubuntu'), '\\\\wsl.localhost\\Ubuntu\\home\\george\\repo');
});

test('toWindowsPath: non-POSIX input passes through (already host-side)', () => {
  assert.strictEqual(toWindowsPath('C:\\Users\\x', 'Ubuntu'), 'C:\\Users\\x');
  assert.strictEqual(toWindowsPath('', 'Ubuntu'), '');
});

test('round trip: windows -> wsl -> windows is stable for drive paths', () => {
  const win = 'C:\\Users\\x\\repo';
  assert.strictEqual(toWindowsPath(toWslPath(win), 'Ubuntu'), win);
});

// ---- what the engine asks WSL, against a stand-in wsl.exe -----------------

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { distroNames } = require('./wsl-tmux-backend');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('distroNames: UTF-16 as wsl.exe writes it, and UTF-8', () => {
  assert.deepStrictEqual(distroNames(Buffer.from('\ufeffUbuntu\r\nDebian\r\n', 'utf16le')), ['Ubuntu', 'Debian']);
  assert.deepStrictEqual(distroNames(Buffer.from('Ubuntu-22.04\n')), ['Ubuntu-22.04']);
  assert.deepStrictEqual(distroNames(Buffer.alloc(0)), []);
});

test('a stopped distro is left alone, a slow one does not block the server', {
  skip: process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0 ? false : 'needs tmux',
}, async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-wsl-')));
  const file = (n) => path.join(dir, n);
  fs.writeFileSync(file('wsl'), `#!/bin/sh
echo "$*" >> "${dir}/calls"
if [ "$1" = -l ]; then [ -e "${dir}/up" ] && printf 'U\\0b\\0u\\0n\\0t\\0u\\0\\r\\0\\n\\0'; exit 0; fi
: > "${dir}/up"
[ -e "${dir}/slow" ] && sleep 2
shift 3
exec "$@"
`, { mode: 0o755 });
  const calls = () => { try { return fs.readFileSync(file('calls'), 'utf8').trim().split('\n').filter(Boolean); } catch (_) { return []; } };
  const starts = () => calls().filter((c) => !c.startsWith('-l'));
  const saved = {};
  for (const [k, v] of Object.entries({ HEARTHBAY_WSL: file('wsl'), HEARTHBAY_WSL_DISTRO: 'Ubuntu', TMUX_TMPDIR: dir, HEARTHBAY_BELL_MODE: 'flag', TMUX: undefined })) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const { WslTmuxBackend } = require('./wsl-tmux-backend');
  const be = new WslTmuxBackend();
  let sniffer = null;
  try {
    // Stopped: everything that polls gets an answer, nothing starts it.
    sniffer = be.bellSource(['hub', 'b', 'c']);
    sniffer.start();
    assert.deepStrictEqual(await be.listWindows(['hub']), []);
    assert.deepStrictEqual(await be.listPanes(), []);
    assert.deepStrictEqual(be.panesSnapshot(), []);
    assert.strictEqual(await be.hasSession('hub'), false);
    await sleep(100);
    assert.deepStrictEqual(starts(), []);
    // The user opens a terminal: now it starts.
    const w = await be.newSession('hub', { name: 'a', cwd: dir, shell: { cmd: '/bin/sh', args: [] } });
    const [row] = await be.listWindows(['hub']);
    assert.strictEqual(row.index, w.index); // 0, or the user's base-index
    assert.ok(row.uid);
    // wsl.exe does not mind how the distro's name is written.
    be.distro = 'ubuntu'; be.up = null;
    assert.strictEqual((await be.listWindows(['hub'])).length, 1);
    be.distro = 'Ubuntu';
    // Slow: the event loop stays free, and callers share a process.
    fs.writeFileSync(file('slow'), '');
    const n = starts().length;
    let ticks = 0;
    const t = setInterval(() => { ticks++; }, 20);
    await Promise.all([be.listPanes(), be.listPanes(), be.listPanes(), be.listWindows(['hub'])]);
    clearInterval(t);
    assert.ok(ticks > 50, `${ticks} ticks`);
    assert.ok(starts().slice(n).filter((c) => /list-panes/.test(c)).length <= 2);
    fs.rmSync(file('slow'));
    // Stopped under us (wsl --shutdown): it stays down.
    endTmux({ ...process.env, TMUX_TMPDIR: dir });
    await sleep(100);
    fs.rmSync(file('up'));
    be.up = null;
    const before = starts().length;
    assert.deepStrictEqual(await be.listWindows(['hub']), []);
    await sleep(3200);
    assert.strictEqual(starts().length, before);
    assert.ok(!fs.existsSync(file('up')));
  } finally {
    if (sniffer) { sniffer.stop(); await sleep(200); }
    endTmux({ ...process.env, TMUX_TMPDIR: dir });
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
