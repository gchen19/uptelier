// Unit tests for the ZellijBackend (#105): key-name translation, target
// resolution against a fake zellij CLI, window/pane listing off list-tabs /
// list-panes JSON, the scroll-mode fiction, and cwd normalization.
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');

const { ZellijBackend, toZellijKey, normalizeCwd } = require('./zellij-backend');

// ---- fixtures -------------------------------------------------------------

const PANES = JSON.stringify([
  { id: 1, is_plugin: true, is_focused: false, title: 'tab-bar', exited: false, tab_id: 0, tab_position: 0, tab_name: 'claude', pane_cwd: '' },
  { id: 0, is_plugin: false, is_focused: true, title: 'cmd.exe', exited: false, tab_id: 0, tab_position: 0, tab_name: 'claude', pane_cwd: 'C:\\Users\\x\\repo\\', pane_content_rows: 40 },
  { id: 2, is_plugin: false, is_focused: false, title: 'cmd.exe', exited: false, tab_id: 3, tab_position: 1, tab_name: 'gemini', pane_cwd: 'C:\\Users\\x\\other\\', pane_content_rows: 40 },
  { id: 4, is_plugin: false, is_focused: false, title: 'cmd.exe', exited: true, tab_id: 5, tab_position: 2, tab_name: 'dead', pane_cwd: '' },
]);

const TABS = JSON.stringify([
  { tab_id: 0, position: 0, name: 'claude', active: true, has_bell_notification: false },
  { tab_id: 3, position: 1, name: 'gemini', active: false, has_bell_notification: true },
  { tab_id: 7, position: 2, name: '_bell-park', active: false, has_bell_notification: false },
]);

// A fake zellij CLI: records every argv, replies from canned outputs.
function fakeBackend(replies = {}) {
  const calls = [];
  const be = new ZellijBackend({
    bin: 'zellij-fake',
    exec: (args, cb) => {
      calls.push(args);
      const key = args.includes('action') ? args[args.indexOf('action') + 1] : args[0];
      const reply = replies[key];
      if (reply instanceof Error) return process.nextTick(() => cb(reply, '', String(reply.message)));
      process.nextTick(() => cb(null, reply !== undefined ? reply : '', ''));
    },
    execSync: (args) => { calls.push(args); return replies[args.includes('action') ? args[args.indexOf('action') + 1] : args[0]] || ''; },
  });
  return { be, calls };
}

const REPLIES = {
  'list-panes': PANES,
  'list-tabs': TABS,
  'list-sessions': 'claude-hub [Created 5s ago]\ngemini-hub [Created 2m ago]\ndead-hub [Created 1h ago] (EXITED - attach to resurrect)\n',
};

// ---- key translation ---------------------------------------------------------

test('toZellijKey: named keys map to zellij names', () => {
  assert.strictEqual(toZellijKey('Enter'), 'Enter');
  assert.strictEqual(toZellijKey('Escape'), 'Esc');
  assert.strictEqual(toZellijKey('DC'), 'Delete');
  assert.strictEqual(toZellijKey('BSpace'), 'Backspace');
  assert.strictEqual(toZellijKey('PPage'), 'PageUp');
  assert.strictEqual(toZellijKey('NPage'), 'PageDown');
  assert.strictEqual(toZellijKey('PageUp'), 'PageUp');
  // The keybar's Shift+Tab arrives as tmux's BTab (see public/index.html) —
  // it must translate, not pass through to a send-keys rejection.
  assert.strictEqual(toZellijKey('BTab'), 'Shift Tab');
});

test('toZellijKey: modifier prefixes become words, stacking preserved', () => {
  assert.strictEqual(toZellijKey('C-c'), 'Ctrl c');
  assert.strictEqual(toZellijKey('M-b'), 'Alt b');
  assert.strictEqual(toZellijKey('S-Tab'), 'Shift Tab');
  assert.strictEqual(toZellijKey('C-S-r'), 'Ctrl Shift r');
  assert.strictEqual(toZellijKey('C-M-Left'), 'Ctrl Alt Left');
});

test('toZellijKey: bare chars and F-keys pass through', () => {
  assert.strictEqual(toZellijKey('q'), 'q');
  assert.strictEqual(toZellijKey('F5'), 'F5');
});

// ---- cwd normalization ---------------------------------------------------------

test('normalizeCwd: trims trailing separators, keeps roots', () => {
  assert.strictEqual(normalizeCwd('C:\\Users\\x\\repo\\'), 'C:\\Users\\x\\repo');
  assert.strictEqual(normalizeCwd('C:\\'), 'C:\\');
  assert.strictEqual(normalizeCwd('/home/x/'), '/home/x');
  assert.strictEqual(normalizeCwd(''), '');
  assert.strictEqual(normalizeCwd(undefined), '');
});

// ---- listing ------------------------------------------------------------------

test('listWindows: tabs become windows keyed by stable tab id', async () => {
  const { be } = fakeBackend(REPLIES);
  const windows = await be.listWindows(['claude-hub']);
  assert.strictEqual(windows.length, 3);
  const [w0, w1, w2] = windows;
  assert.deepStrictEqual(
    { session: w0.session, index: w0.index, name: w0.name, path: w0.path },
    { session: 'claude-hub', index: 0, name: 'claude', path: 'C:\\Users\\x\\repo' });
  // Bell comes straight from has_bell_notification when no watcher runs.
  assert.strictEqual(w1.index, 3);
  assert.strictEqual(w1.hasBell, true);
  // The park tab is still listed (server.js filters it by name).
  assert.strictEqual(w2.name, '_bell-park');
});

test('listWindows: a dead session yields no windows', async () => {
  const { be } = fakeBackend({ 'list-tabs': new Error('no session'), 'list-panes': new Error('no session') });
  assert.deepStrictEqual(await be.listWindows(['gone-hub']), []);
});

test('hasSession: matches exact names from list-sessions', async () => {
  const { be } = fakeBackend(REPLIES);
  assert.strictEqual(await be.hasSession('claude-hub'), true);
  assert.strictEqual(await be.hasSession('claude'), false);
});

test('hasSession: a dead (EXITED) session is not alive', async () => {
  const { be } = fakeBackend(REPLIES);
  assert.strictEqual(await be.hasSession('dead-hub'), false);
});

test('listPanes: exposes cwd (no pid) for worktree attribution, skips plugins and exited panes', () => {
  const { be } = fakeBackend(REPLIES);
  be.sessions = ['claude-hub'];
  const panes = be.listPanes();
  assert.deepStrictEqual(panes, [
    { paneId: 'terminal_0', session: 'claude-hub', index: 0, name: 'claude', pid: null, cwd: 'C:\\Users\\x\\repo' },
    { paneId: 'terminal_2', session: 'claude-hub', index: 3, name: 'gemini', pid: null, cwd: 'C:\\Users\\x\\other' },
  ]);
});

// ---- targets + input -------------------------------------------------------------

test('sendLiteral: resolves session:index to the tab pane and writes chars', (t, done) => {
  const { be, calls } = fakeBackend(REPLIES);
  be.sendLiteral('claude-hub:3', 'hello world', (err) => {
    assert.ifError(err);
    const write = calls.find((c) => c.includes('write-chars'));
    assert.deepStrictEqual(write, ['--session', 'claude-hub', 'action', 'write-chars', '--pane-id', 'terminal_2', 'hello world']);
    done();
  });
});

test('sendLiteral: session:name targets resolve via tab name', (t, done) => {
  const { be, calls } = fakeBackend(REPLIES);
  be.sendLiteral('claude-hub:gemini', 'x', (err) => {
    assert.ifError(err);
    const write = calls.find((c) => c.includes('write-chars'));
    assert.strictEqual(write[write.indexOf('--pane-id') + 1], 'terminal_2');
    done();
  });
});

test('sendLiteral: leading-dash text goes as raw bytes, not flags', (t, done) => {
  const { be, calls } = fakeBackend(REPLIES);
  be.sendLiteral('claude-hub:0', '-rf', (err) => {
    assert.ifError(err);
    const write = calls.find((c) => c.includes('write') && !c.includes('write-chars'));
    assert.deepStrictEqual(write.slice(3), ['write', '--pane-id', 'terminal_0', '45', '114', '102']);
    done();
  });
});

test('sendKeys: named keys go via send-keys, free text via write-chars (tmux parity)', async () => {
  const { be, calls } = fakeBackend(REPLIES);
  await be._sendKeysAsync('claude-hub:0', ['claude --continue', 'Enter']);
  const wc = calls.find((c) => c.includes('write-chars'));
  assert.strictEqual(wc[wc.length - 1], 'claude --continue');
  const sk = calls.find((c) => c.includes('send-keys'));
  assert.deepStrictEqual(sk.slice(3), ['send-keys', '--pane-id', 'terminal_0', 'Enter']);
});

test('scroll fiction: copy-mode PageUp scrolls the viewport, cancel snaps back', async () => {
  const { be, calls } = fakeBackend(REPLIES);
  await be._paneIdForTarget('claude-hub:0'); // warm cache
  be.scrolling.add('claude-hub:0');
  await be._sendKeysAsync('claude-hub:0', ['PageUp']);
  assert.ok(calls.some((c) => c.includes('page-scroll-up')));
  assert.ok(!calls.some((c) => c.includes('send-keys')));
  await be._copyCommandAsync('claude-hub:0', ['cancel']);
  assert.ok(calls.some((c) => c.includes('scroll-to-bottom')));
  assert.ok(!be.scrolling.has('claude-hub:0'));
});

test('sendCopyCommand: -N 3 scroll-up repeats the action and enters scroll state', async () => {
  const { be, calls } = fakeBackend(REPLIES);
  await be._copyCommandAsync('claude-hub:0', ['-N', '3', 'scroll-up']);
  assert.strictEqual(calls.filter((c) => c.includes('scroll-up')).length, 3);
  assert.ok(be.scrolling.has('claude-hub:0'));
});

test('killWindow: closes by stable tab id', async () => {
  const { be, calls } = fakeBackend(REPLIES);
  await be.killWindow('claude-hub', 3);
  assert.deepStrictEqual(calls[0].slice(3), ['close-tab-by-id', '3']);
});

test('paneCwd: live pane_cwd, normalized', async () => {
  const { be } = fakeBackend(REPLIES);
  assert.strictEqual(await be.paneCwd('claude-hub', 0), 'C:\\Users\\x\\repo');
});

test('capturePane: viewport dump by default, --full for scrollback', async () => {
  const dumped = 'line1\nline2\n';
  const { be, calls } = fakeBackend({ ...REPLIES, 'dump-screen': dumped });
  const out = await be.capturePane('claude-hub', 0, {});
  assert.strictEqual(out, dumped);
  assert.ok(!calls.find((c) => c.includes('dump-screen')).includes('--full'));
  await be.capturePane('claude-hub', 0, { scrollback: 'all' });
  assert.ok(calls.filter((c) => c.includes('dump-screen'))[1].includes('--full'));
});

test('paste: chunks long text and submits with Enter byte', async () => {
  const { be, calls } = fakeBackend(REPLIES);
  const text = 'x'.repeat(8001);
  await be.paste('claude-hub:0', text, { submit: true });
  const pastes = calls.filter((c) => c.includes('paste'));
  assert.strictEqual(pastes.length, 2);
  assert.strictEqual(pastes[0][pastes[0].length - 1].length, 8000);
  const enter = calls.find((c) => c.includes('write') && !c.includes('write-chars'));
  assert.deepStrictEqual(enter.slice(3), ['write', '--pane-id', 'terminal_0', '13']);
});

// ---- backend selection --------------------------------------------------------------

test('getBackend: HEARTHBAY_ENGINE selects the engine (fresh module registry per value)', () => {
  const path = require.resolve('./terminal-backend');
  const fresh = () => {
    for (const k of Object.keys(require.cache)) {
      if (/lib[\\/](terminal-backend|zellij-backend|wsl-tmux-backend|bell-sniffer)\.js$/.test(k)) delete require.cache[k];
    }
    return require(path);
  };
  const prev = process.env.HEARTHBAY_ENGINE;
  try {
    delete process.env.HEARTHBAY_ENGINE;
    assert.strictEqual(fresh().getBackend().constructor.name, 'TmuxBackend');
    process.env.HEARTHBAY_ENGINE = 'zellij';
    assert.strictEqual(fresh().getBackend().constructor.name, 'ZellijBackend');
  } finally {
    if (prev === undefined) delete process.env.HEARTHBAY_ENGINE; else process.env.HEARTHBAY_ENGINE = prev;
    fresh();
  }
});

// ---- pty spawn options (#106) -------------------------------------------------------

// Every pty.spawn in the codebase routes its options through ptySpawnOpts so
// the Windows-only useConptyDll flag (which avoids node-pty's crashing
// console-list helper) can never be forgotten at one call site. Run both
// platform branches by faking process.platform, so Linux CI covers the Windows
// behavior too.
function asPlatform(value, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', desc); }
}

test('ptySpawnOpts: adds useConptyDll on Windows only, and preserves caller options', () => {
  const { ptySpawnOpts } = require('./terminal-backend');
  const caller = { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/x' };

  const win = asPlatform('win32', () => ptySpawnOpts(caller));
  assert.strictEqual(win.useConptyDll, true);
  assert.strictEqual(win.cols, 80);
  assert.strictEqual(win.name, 'xterm-256color');
  assert.strictEqual(win.cwd, '/x');

  const posix = asPlatform('linux', () => ptySpawnOpts(caller));
  assert.ok(!('useConptyDll' in posix), 'POSIX must not carry the Windows flag');
  assert.strictEqual(posix.cols, 80);

  // Callers pass no options at all in some paths; must not throw.
  assert.deepStrictEqual(asPlatform('linux', () => ptySpawnOpts()), {});
});

test('ptySpawnOpts: HEARTHBAY_CONPTY_DLL=0 reverts to the system ConPTY', () => {
  const { ptySpawnOpts } = require('./terminal-backend');
  const prev = process.env.HEARTHBAY_CONPTY_DLL;
  try {
    process.env.HEARTHBAY_CONPTY_DLL = '0';
    assert.ok(!('useConptyDll' in asPlatform('win32', () => ptySpawnOpts({}))));
    // Only the explicit '0' opts out; any other value keeps the fix on.
    process.env.HEARTHBAY_CONPTY_DLL = '1';
    assert.strictEqual(asPlatform('win32', () => ptySpawnOpts({})).useConptyDll, true);
  } finally {
    if (prev === undefined) delete process.env.HEARTHBAY_CONPTY_DLL; else process.env.HEARTHBAY_CONPTY_DLL = prev;
  }
});
