// Unit tests for the TerminalBackend seam itself: engine selection from
// HEARTHBAY_ENGINE (including the fail-fast for the removed Zellij engine) and
// the pty spawn options every engine shares.
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('child_process');

// ---- backend selection ----------------------------------------------------

// A fresh module registry per value: getBackend() caches its instance.
function fresh() {
  for (const k of Object.keys(require.cache)) {
    if (/lib[\\/](terminal-backend|hearthd-backend|wsl-tmux-backend|bell-sniffer)\.js$/.test(k)) delete require.cache[k];
  }
  return require('./terminal-backend');
}

// Without administrator terminals: where they are installed for the person who
// runs this, they are added to the engine.
function withEngine(value, fn) {
  const prev = process.env.HEARTHBAY_ENGINE, admin = process.env.HEARTHBAY_ADMIN;
  try {
    process.env.HEARTHBAY_ADMIN = '0';
    if (value === undefined) delete process.env.HEARTHBAY_ENGINE; else process.env.HEARTHBAY_ENGINE = value;
    return fn();
  } finally {
    if (prev === undefined) delete process.env.HEARTHBAY_ENGINE; else process.env.HEARTHBAY_ENGINE = prev;
    if (admin === undefined) delete process.env.HEARTHBAY_ADMIN; else process.env.HEARTHBAY_ADMIN = admin;
    fresh();
  }
}

test('getBackend: HEARTHBAY_ENGINE selects the engine (fresh module registry per value)', () => {
  const name = (engine) => withEngine(engine, () => fresh().getBackend().constructor.name);
  const wasTmux = process.env.HEARTHBAY_TMUX; // naming a tmux binary also picks tmux
  delete process.env.HEARTHBAY_TMUX;
  try {
    assert.strictEqual(name(undefined), process.platform === 'win32' ? 'HearthdBackend' : 'TmuxBackend');
  } finally { if (wasTmux !== undefined) process.env.HEARTHBAY_TMUX = wasTmux; }
  assert.strictEqual(name('tmux'), 'TmuxBackend');
  assert.strictEqual(name('native'), 'HearthdBackend');
  assert.strictEqual(name('hearthd'), 'HearthdBackend');
  assert.strictEqual(name('wsl'), 'WslTmuxBackend');
});

test('getBackend: the removed zellij engine is a startup error, never a silent fallback', () => {
  for (const value of ['zellij', ' Zellij ', 'ZELLIJ']) {
    withEngine(value, () => {
      const mod = fresh();
      for (const call of [() => mod.getBackend(), () => mod.engineName()]) {
        assert.throws(call, (e) => {
          assert.strictEqual(e.code, 'EENGINEREMOVED');
          assert.match(e.message, /^HEARTHBAY_ENGINE=zellij: Zellij support was removed/);
          assert.match(e.message, /HEARTHBAY_ENGINE=native \(Windows\)/);
          assert.match(e.message, /HEARTHBAY_ENGINE=tmux/);
          assert.ok(!e.message.includes('\n'), 'one line');
          return true;
        });
      }
    });
  }
});

test('engineName: normalizes; the default is tmux where tmux exists, hearthd on Windows', () => {
  const { engineName } = require('./terminal-backend');
  assert.strictEqual(engineName({}, 'linux'), 'tmux');
  assert.strictEqual(engineName({}, 'darwin'), 'tmux');
  assert.strictEqual(engineName({}, 'win32'), 'native');
  assert.strictEqual(engineName({ HEARTHBAY_TMUX: 'C:\\tmux.exe' }, 'win32'), 'tmux', 'a named tmux binary is a choice');
  assert.strictEqual(engineName({ HEARTHBAY_ENGINE: 'hearthd' }), 'native');
  assert.strictEqual(engineName({ HEARTHBAY_ENGINE: ' Native ' }), 'native');
  assert.strictEqual(engineName({ HEARTHBAY_ENGINE: 'wsl' }), 'wsl');
});

// The whole point of the check: the server process must stop, with one line on
// stderr and a non-zero exit, before it constructs a backend or binds a port.
test('server.js exits 1 with a one-line error under HEARTHBAY_ENGINE=zellij', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HEARTHBAY_ENGINE: 'zellij' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.strictEqual(r.status, 1, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.strictEqual(r.stdout, '');
  const lines = r.stderr.split(/\r?\n/).filter(Boolean);
  assert.deepStrictEqual(lines, [
    'hearthbay: HEARTHBAY_ENGINE=zellij: Zellij support was removed; set HEARTHBAY_ENGINE=native (Windows) or HEARTHBAY_ENGINE=tmux (macOS/Linux)',
  ]);
});

// ---- the window list ------------------------------------------------------

test('parseWindowLine: name, title and folder are free text, also from an old tmux', () => {
  const { parseWindowLine } = require('./terminal-backend');
  const len = (s) => Buffer.byteLength(s);
  const line = (n, t, p, counts = true) => `3|1|170|${counts ? len(n) : ''}|${counts ? len(t) : ''}|${n}|${t}|${p}`;
  const read = (l) => { const f = parseWindowLine(l); return f && [f.name, f.title, f.path]; };
  for (const x of [['w', 'host', '/p'], ['a|b ü', '✳ OC | x|/y', '/p|q/r'], ['', '', ''], ['w', '', '/p'], ['w', 'line\u2028two', '/p'], ['w', 'C:\\x.exe', '']]) {
    assert.deepStrictEqual(read(line(...x)), x);
  }
  assert.deepStrictEqual({ ...parseWindowLine(line('w', 't', '/p')) }, { index: '3', bellFlag: '1', activity: '170', name: 'w', title: 't', path: '/p' });
  // Before tmux 3.1 there are no lengths.
  for (const x of [['w', 'OC | x', '/p'], ['w', 'host', '/p|q/r'], ['w', '', '/p'], ['w', 'host', '']]) assert.deepStrictEqual(read(line(...x, false)), x);
  // tmux-windows: "_" for what is not ASCII, so the lengths are off; no folder.
  assert.deepStrictEqual(read(`0||1|1|${len('✳ topic')}|w|_ topic|`), ['w', '_ topic', '']);
  assert.strictEqual(parseWindowLine('nonsense'), null);
});

// ---- pty spawn options (#106) ---------------------------------------------
// Every pty.spawn in the codebase routes its options through ptySpawnOpts, so
// that none forgets which Windows console it runs on. Run both
// platform branches by faking process.platform, so Linux CI covers the Windows
// behavior too.

function asPlatform(value, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', desc); }
}

test('ptySpawnOpts: shells on the system ConPTY, programs on the shipped one; the caller\'s options are kept', () => {
  const { ptySpawnOpts } = require('./terminal-backend');
  const caller = { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/x' };

  const win = asPlatform('win32', () => ptySpawnOpts(caller));
  assert.strictEqual(win.useConptyDll, true);
  assert.ok(!('useConptyDll' in asPlatform('win32', () => ptySpawnOpts(caller, { shell: true }))));
  assert.strictEqual(win.cols, 80);
  assert.strictEqual(win.name, 'xterm-256color');
  assert.strictEqual(win.cwd, '/x');

  const posix = asPlatform('linux', () => ptySpawnOpts(caller));
  assert.ok(!('useConptyDll' in posix), 'POSIX must not carry the Windows flag');
  assert.strictEqual(posix.cols, 80);

  // Callers pass no options at all in some paths; must not throw.
  assert.deepStrictEqual(asPlatform('linux', () => ptySpawnOpts()), {});
});

test('ptySpawnOpts: HEARTHBAY_CONPTY_DLL picks one for everything', () => {
  const { ptySpawnOpts } = require('./terminal-backend');
  const prev = process.env.HEARTHBAY_CONPTY_DLL;
  try {
    process.env.HEARTHBAY_CONPTY_DLL = '0';
    assert.ok(!('useConptyDll' in asPlatform('win32', () => ptySpawnOpts({}))));
    process.env.HEARTHBAY_CONPTY_DLL = '1';
    assert.strictEqual(asPlatform('win32', () => ptySpawnOpts({}, { shell: true })).useConptyDll, true);
  } finally {
    if (prev === undefined) delete process.env.HEARTHBAY_CONPTY_DLL; else process.env.HEARTHBAY_CONPTY_DLL = prev;
  }
});

test('isShell: a shell that waits for commands, not one that runs a program', () => {
  const { isShell } = require('./terminal-backend');
  for (const [cmd, args] of [
    ['C:\\Windows\\System32\\cmd.exe', []], ['powershell.exe', ['-NoLogo']], ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', ['-NoLogo']],
    ['C:\\Program Files\\Git\\bin\\bash.exe', ['--login', '-i']], ['wsl.exe', ['-d', 'Ubuntu', '--cd', '~']], ['/bin/zsh', ['-l']], ['nu.exe', undefined],
  ]) assert.ok(isShell(cmd, args), `${cmd} ${args}`);
  for (const [cmd, args] of [
    ['node.exe', []], ['C:\\n\\claude.cmd', []], ['cmd.exe', ['/d', '/s', '/c', 'claude']], ['bash.exe', ['-lc', 'claude']],
    ['powershell.exe', ['-NoProfile', '-Command', 'claude']], ['wsl.exe', ['-d', 'Ubuntu', '--', 'claude']],
  ]) assert.ok(!isShell(cmd, args), `${cmd} ${args}`);
});

test('kill() on the system ConPTY: no helper, closed once, by pid only what is still there', async () => {
  const { tameKill, releasePty } = require('./terminal-backend');
  const make = (extra) => {
    const calls = [];
    const agent = {
      _useConpty: true, _useConptyDll: false, innerPid: 42, exitCode: undefined,
      _getConsoleProcessList() { calls.push('fork'); return Promise.resolve([]); },
      kill() { calls.push('close'); this.pids = this._getConsoleProcessList(); }, ...extra,
    };
    return { calls, agent, p: { _agent: agent, kill() { agent.kill(); } } };
  };
  const a = make();
  assert.strictEqual(tameKill(a.p), a.p);
  a.p.kill();
  releasePty(a.p);
  assert.deepStrictEqual(a.calls, ['close']);
  assert.deepStrictEqual(await a.agent.pids, [42], 'it ignored the closed console');
  const b = make();
  tameKill(b.p).kill();
  b.agent.exitCode = 0;
  assert.deepStrictEqual(await b.agent.pids, [], 'its pid may be another program by now');
  const c = make(); // ended by itself: the console is still to be closed
  releasePty(tameKill(c.p));
  assert.deepStrictEqual(c.calls, ['close']);
  // Not ours to change: the shipped ConPTY, and Unix.
  const d = make({ _useConptyDll: true });
  tameKill(d.p).kill();
  assert.deepStrictEqual(d.calls, ['close', 'fork']);
  const unix = {};
  assert.strictEqual(tameKill(unix), unix);
});

// Recorded from cmd on Windows 11 26300 (system ConPTY): what the console sent
// around its resizes, and 22 times what it really showed.
test('Windows: after a resize the terminal shows what the console holds, and keeps its history', async () => {
  const { windowsPty } = require('./terminal-backend');
  assert.strictEqual(asPlatform('linux', windowsPty), null);
  assert.strictEqual(asPlatform('win32', windowsPty).backend, 'conpty');
  const file = require('path').join(__dirname, 'fixtures', 'conpty', 'resize-cmd.b64');
  const events = JSON.parse(require('zlib').brotliDecompressSync(Buffer.from(require('fs').readFileSync(file, 'utf8'), 'base64')));
  const { Terminal } = require('@xterm/headless');
  const term = new Terminal({ cols: 80, rows: 24, scrollback: 5000, allowProposedApi: true, windowsPty: { backend: 'conpty', buildNumber: 26300 } });
  const buf = term.buffer.active;
  const line = (y) => buf.getLine(y).translateToString(true).trimEnd();
  let looks = 0, typed = 0;
  for (const [kind, x] of events) {
    if (kind === 'o') await new Promise((r) => term.write(x, r));
    else if (kind === 'r') term.resize(...x);
    else if (kind === 'typed' && x === 'echo short') typed++;
    else if (kind === 't') {
      looks++;
      assert.deepStrictEqual(x.rows.map((_, y) => line(buf.baseY + y)), x.rows.map((s) => s.trimEnd()), `look ${looks}, ${term.cols}x${term.rows}`);
      assert.strictEqual(buf.cursorY, x.cy);
    }
  }
  assert.strictEqual(looks, 22);
  let kept = 0;
  for (let y = 0; y < buf.length; y++) if (/>echo short$/.test(line(y))) kept++;
  assert.ok(kept >= typed, `${kept} of ${typed} commands are left in the history`);
  term.dispose();
});

test('Windows: the startable file of an npm command, .cmd through cmd.exe', () => {
  const { pickWindowsBin, windowsCommand } = require('./terminal-backend');
  assert.strictEqual(pickWindowsBin(['C:\\n\\gemini', 'C:\\n\\gemini.cmd', '']), 'C:\\n\\gemini.cmd');
  assert.strictEqual(pickWindowsBin(['C:\\n\\codex.cmd', 'C:\\b\\codex.EXE\r']), 'C:\\b\\codex.EXE');
  assert.strictEqual(pickWindowsBin(['C:\\n\\only']), 'C:\\n\\only');
  assert.strictEqual(pickWindowsBin(['']), null);
  const find = () => 'C:\\Program Files\\n\\gemini.cmd';
  assert.deepStrictEqual(windowsCommand('gemini', ['--resume', 'a & b'], { find, env: { ComSpec: 'C:\\cmd.exe' } }), {
    file: 'C:\\cmd.exe', args: '/d /s /c ""C:\\Program Files\\n\\gemini.cmd" "--resume" "a & b""', found: find(),
  });
  assert.deepStrictEqual(windowsCommand('x', ['a b'], { find: () => 'C:\\x.exe' }), { file: 'C:\\x.exe', args: ['a b'], found: 'C:\\x.exe' });
});
