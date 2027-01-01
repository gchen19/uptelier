// TmuxBackend against a real tmux, on a private server (its own socket dir):
// what a phone and a desktop see when both use the same session. Skipped where
// tmux isn't installed.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { endTmux } = require('../scripts/lib/end-tmux');

const have = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;
const skip = have ? false : 'needs tmux';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-tmux-')));
const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX, UPTELIER_BELL_MODE: process.env.UPTELIER_BELL_MODE };
process.env.TMUX_TMPDIR = dir;
delete process.env.TMUX;
delete process.env.UPTELIER_BELL_MODE;

const { TmuxBackend } = require('./terminal-backend');
const { BellSniffer } = require('./bell-sniffer');
const tmux = (...a) => execFileSync('tmux', a, { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(40); }
}
const SH = { cmd: '/bin/sh', args: [] };

let be;
const views = [];
function view(session, index, cols = 80, rows = 24) {
  const { Terminal } = require('@xterm/headless');
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  const p = be.spawnAttach(session, index, { cols, rows, cwd: dir, env: process.env });
  const v = { p, term, exited: false };
  p.onData((d) => term.write(d));
  p.onExit(() => { v.exited = true; });
  v.text = () => { const b = term.buffer.active; const o = []; for (let i = 0; i < rows; i++) o.push(b.getLine(b.baseY + i).translateToString(true)); return o.join('\n'); };
  views.push(v);
  return v;
}

test.before(async () => {
  if (skip) return;
  fs.writeFileSync(path.join(dir, 'rc'), '');
  tmux('-f', path.join(dir, 'rc'), 'new-session', '-d', '-s', 'keep', '/bin/sh');
  be = new TmuxBackend();
  // A session whose name starts like the one we use, and exists first.
  await be.newSession('hub-old', { name: 'decoy', cwd: dir, shell: SH });
});
test.after(async () => {
  for (const v of views) { if (!v.exited) v.p.kill(); }
  if (have) endTmux(process.env);
  await sleep(100);
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a session is never mistaken for one whose name it starts', { skip }, async () => {
  assert.strictEqual(await be.hasSession('hub'), false);
  assert.deepStrictEqual(await be.listWindows(['hub']), []);
  await assert.rejects(be.killWindow('hub', 0));
  assert.strictEqual((await be.listWindows(['hub-old'])).length, 1);
});

test('creating returns the window made, repeated names and all', { skip }, async () => {
  const a = await be.newSession('hub', { name: 'new', cwd: dir, shell: SH });
  const b = await be.newWindow('hub', { name: 'new', cwd: dir, shell: SH });
  const c = await be.newWindow('hub', { name: 'hub', cwd: dir, shell: SH });
  assert.deepStrictEqual([a.index, b.index, c.index], [0, 1, 2]);
  assert.match(b.paneId, /^%\d+$/);
  const d = await be.newWindow('hub', { name: 'x', cwd: dir, shell: SH });
  assert.strictEqual(d.index, 3, 'a window named like the session does not catch the target');
});

test('names and folders are free text: "|", spaces, accents', { skip }, async () => {
  const odd = path.join(dir, 'a|b é');
  fs.mkdirSync(odd);
  const lang = process.env.LANG; const all = process.env.LC_ALL;
  delete process.env.LANG; process.env.LC_ALL = 'C'; // as under systemd
  try {
    const w = await be.newWindow('hub-old', { name: 'x|y ü', cwd: odd, shell: SH });
    // (Until the shell has got to its folder, tmux names its own.)
    let got;
    await waitFor(async () => { got = (await be.listWindows(['hub-old'])).find((x) => x.index === w.index); return got.path === odd; });
    assert.deepStrictEqual([got.name, got.path], ['x|y ü', odd]);
    tmux('select-pane', '-t', w.paneId, '-T', '✳ OC | a|/b \u2028 ü');
    const titled = (await be.listWindows(['hub-old'])).find((x) => x.index === w.index);
    assert.deepStrictEqual([titled.name, titled.termTitle, titled.path], ['x|y ü', '✳ OC | a|/b \u2028 ü', odd]);
    assert.strictEqual((await be.listPanes()).find((x) => x.paneId === w.paneId).name, 'x|y ü');
    be.sendKeys(`hub-old:${w.index}`, 'echo ┌─┐✓', 'Enter');
    const v = view('hub-old', w.index);
    assert.ok(await waitFor(() => /^┌─┐✓/m.test(v.text())), v.text());
    v.p.kill(); v.exited = true;
  } finally {
    if (lang !== undefined) process.env.LANG = lang;
    if (all === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = all;
  }
});

test('the mirror names a window once, whatever is in the name', { skip }, async () => {
  const { TmuxMirror, plan } = require('./tmux-mirror');
  const lang = process.env.LANG; const all = process.env.LC_ALL;
  delete process.env.LANG; process.env.LC_ALL = 'C';
  try {
    const m = new TmuxMirror({ ns: 'default' });
    const { index } = await be.newWindow('hub-old', { name: 'm', cwd: dir, shell: SH });
    const id = tmux('display-message', '-p', '-t', `=hub-old:${index}`, '#{window_id}');
    const ran = path.join(dir, 'ran');
    for (const title of ['T&M — ü 🚀', `a #(touch ${ran}) #{pid} #S`, '#[fg=red]x', 'a\\b;', '-t', '50% | "q" \'s\'']) {
      const [{ title: name }] = plan([{ session: 'hub', index: 0, title }], { sessions: [], windows: [] }).actions;
      await m.apply({ do: 'rename', id, title: name });
      assert.strictEqual((await m.state()).windows.find((w) => w.id === id).name, name, title);
    }
    assert.ok(!fs.existsSync(ran));
    await be.killWindow('hub-old', index);
  } finally {
    if (lang !== undefined) process.env.LANG = lang;
    if (all === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = all;
  }
});

test('two views, and a desktop client, each keep their own window', { skip }, async () => {
  be.sendKeys('hub:0', 'echo zero-$((1+1))', 'Enter');
  be.sendKeys('hub:1', 'echo one-$((1+1))', 'Enter');
  const desktop = view('hub', 0);
  const pty = require('node-pty');
  const real = pty.spawn('tmux', ['attach', '-t', 'hub:0'], { cols: 100, rows: 30, cwd: dir, env: process.env, name: 'xterm-256color' });
  views.push({ p: real, exited: false });
  assert.ok(await waitFor(() => /zero-2/.test(desktop.text())));
  const phone = view('hub', 1, 40, 20);
  assert.ok(await waitFor(() => /one-2/.test(phone.text())), phone.text());
  await sleep(200);
  assert.match(desktop.text(), /zero-2/);
  assert.doesNotMatch(desktop.text(), /one-2/, 'the phone did not pull the other view along');
  assert.strictEqual(tmux('display-message', '-p', '-t', '=hub:', '#{window_index}'), '0', 'nor the desktop client');
  // No tmux furniture in a view.
  assert.doesNotMatch(phone.text(), /\[hub|_uptelier|_bell-park/);
  // Exact colours reach the browser, not the nearest of 256.
  phone.raw = '';
  phone.p.onData((d) => { phone.raw += d; });
  be.sendKeys('hub:1', "printf '\\033[38;2;1;2;3mrgb\\033[0m\\n'", 'Enter');
  assert.ok(await waitFor(() => /38[;:]2[;:]+1[;:]2[;:]3m/.test(phone.raw)), JSON.stringify(phone.raw));
  // Ctrl-B is the application's.
  be.sendKeys('hub:1', 'cat -v', 'Enter');
  await waitFor(() => /cat -v/.test(phone.text()));
  phone.p.write('\x02c\r');
  assert.ok(await waitFor(() => /\^Bc/.test(phone.text())), phone.text());
  be.sendKeys('hub:1', 'C-c');
  // The bookkeeping stays out of the lists, and goes with the view.
  assert.ok(!(await be.listPanes()).some((x) => x.session.startsWith('_uptelier')));
  assert.strictEqual((await be.listPanes()).filter((x) => x.session === 'hub').length, 4);
  phone.p.kill(); desktop.p.kill();
  phone.exited = desktop.exited = true;
  assert.ok(await waitFor(() => !/_uptelier/.test(tmux('ls', '-F', '#{session_name}'))));
  assert.strictEqual((await be.listWindows(['hub'])).length, 4);
});

test('a view of a window that is gone ends instead of showing another', { skip }, async () => {
  const v = view('hub', 77);
  assert.ok(await waitFor(() => v.exited));
  const w = view('nosuch', 0);
  assert.ok(await waitFor(() => w.exited));
  assert.ok(!(await be.hasSession('nosuch')), 'and creates nothing');
});

test('literal text arrives as typed, a trailing semicolon and a leading dash too', { skip }, async () => {
  be.sendKeys('hub:0', 'cat > typed', 'Enter');
  await sleep(150);
  for (const t of ['a;', '-R x', 'b\\;', ';', "q'\"$HOME #{pane_id}"]) {
    await new Promise((r) => be.sendLiteral('hub:0', t, r));
    be.sendKeys('hub:0', 'Enter');
    await sleep(60);
  }
  be.sendKeys('hub:0', 'C-d');
  await sleep(150);
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'typed'), 'utf8').split('\n').slice(0, 5), ['a;', '-R x', 'b\\;', ';', "q'\"$HOME #{pane_id}"]);
});

test('bells: seen on any window without adding one to the session; viewing clears', { skip }, async () => {
  const sn = new BellSniffer(['hub'], { tickMs: 100 });
  be.bellSniffer = sn;
  sn.start();
  await sleep(400);
  assert.strictEqual((await be.listWindows(['hub'])).length, 4, 'no park window');
  // Window 0 is the session's current one, which used to be a blind spot.
  be.sendKeys('hub:0', "printf '\\a'", 'Enter');
  be.sendKeys('hub:3', "printf '\\a'", 'Enter');
  assert.ok(await waitFor(() => sn.hasBell('hub', 3)));
  const v = view('hub', 3);
  assert.ok(await waitFor(() => !sn.hasBell('hub', 3)), 'opened: seen');
  v.p.kill(); v.exited = true;
  sn.stop();
});

// ---- a view shows one window, and says when it ends ------------------------

const NativeTermManager = require('./native-term');
const { EventEmitter } = require('events');
// The whole bridge: what a page connected to this window gets.
function page(session, index, opts = {}) {
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, panes: [], text: '', closed: null,
    send(d) { if (Buffer.isBuffer(d)) { const m = JSON.parse(d.toString()); if (m.type === 'pane') ws.panes.push(m); } else ws.text += d; },
    close(code) { if (ws.closed === null) ws.closed = code; ws.readyState = 3; ws.emit('close'); },
  });
  const mgr = new NativeTermManager({ backend: be, sessionCwd: dir });
  mgr.attach(ws, session, index, { cols: 80, rows: 24, ctl: true, ...opts });
  ws.type = (s) => ws.emit('message', Buffer.from(s), true);
  ws.last = () => ws.panes[ws.panes.length - 1];
  return ws;
}
const uidOf = async (session, index) => ((await be.listWindows([session])).find((w) => w.index === index) || {}).uid;

test('the window ends (exit, killed elsewhere): 4404, and no other window is ever shown', { skip }, async () => {
  await be.newSession('gone', { name: 'other', cwd: dir, shell: SH });
  // A user's own settings that used to move the client along.
  tmux('set-option', '-g', 'detach-on-destroy', 'off');
  be.sendKeys('gone:0', 'echo OTHER-$((1+1))', 'Enter');
  for (const end of ['kill', 'exit']) {
    const w = await be.newWindow('gone', { name: 'mine', cwd: dir, shell: SH });
    const p = page('gone', w.index);
    assert.ok(await waitFor(() => p.last() && p.last().uid));
    if (end === 'kill') await be.killWindow('gone', w.index); else p.type('exit\r');
    assert.ok(await waitFor(() => p.closed !== null), 'closed');
    assert.strictEqual(p.closed, 4404, end);
    assert.doesNotMatch(p.text, /OTHER-2/);
  }
  // The last window of the session: the session goes with it.
  const p = page('gone', 0);
  assert.ok(await waitFor(() => p.last() && p.last().uid));
  await be.killWindow('gone', 0);
  assert.ok(await waitFor(() => p.closed !== null));
  assert.strictEqual(p.closed, 4404);
  tmux('set-option', '-gu', 'detach-on-destroy');
  assert.ok(await waitFor(() => !/_uptelier/.test(tmux('ls', '-F', '#{session_name}'))), 'no view left behind');
});

// tmux looked at the freed window of a session it was about to end. On a Mac
// freed memory is cleared, and the server with every terminal was gone; here
// malloc is asked to overwrite it (glibc; without that the test proves little).
test('the last window of a hub that pages are looking at: other sessions stay', { skip }, async (t) => {
  const own = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-last-')));
  const was = process.env.TMUX_TMPDIR;
  process.env.TMUX_TMPDIR = own;
  const open = [];
  t.after(() => {
    for (const x of open) x.kill();
    endTmux({ ...process.env, TMUX_TMPDIR: own });
    process.env.TMUX_TMPDIR = was;
    fs.rmSync(own, { recursive: true, force: true });
  });
  execFileSync('tmux', ['-f', path.join(dir, 'rc'), 'new-session', '-d', '-s', 'other', '/bin/sh'], { env: { ...process.env, MALLOC_PERTURB_: '255' } });
  const pid = tmux('display-message', '-p', '#{pid}');
  const sessions = () => tmux('list-sessions', '-F', '#{pid} #{session_name}').split('\n');
  for (const hub of ['claude-hub', 'hub', 'Work', 'work']) {
    for (const how of ['exit', 'closed']) {
      const w = await be.newSession(hub, { name: 'a', cwd: own, shell: SH });
      const two = [0, 1].map(() => be.spawnAttach(hub, w.index, { cols: 80, rows: 24 }));
      open.push(...two);
      assert.ok(await waitFor(() => sessions().length === 4), `${hub}: two views`);
      await waitFor(() => tmux('list-clients', '-F', 'x').split('\n').length === 2);
      two[1].write(how === 'exit' ? 'exit\r' : ' \r'); // the one used last
      if (how === 'closed') { await sleep(100); await be.killWindow(hub, w.index); }
      assert.ok(await waitFor(() => sessions().length === 1), `${hub}, ${how}`);
      assert.deepStrictEqual(sessions(), [`${pid} other`], `${hub}, ${how}`);
    }
  }
});

test('a window or session that is not there: 4404 at once; a detached view is not the end of its window', { skip }, async () => {
  for (const [s, i] of [['hub', 77], ['nosuch', 0]]) {
    const p = page(s, i);
    assert.ok(await waitFor(() => p.closed !== null));
    assert.strictEqual(p.closed, 4404, `${s}:${i}`);
  }
  const p = page('hub', 0);
  assert.ok(await waitFor(() => p.last() && p.last().uid));
  for (const s of tmux('ls', '-F', '#{session_name}').split('\n')) if (s.startsWith('zz-uptelier-view-')) tmux('kill-session', '-t', `=${s}`);
  assert.ok(await waitFor(() => p.closed !== null));
  assert.strictEqual(p.closed, 1000, 'the page may come back');
});

test('renumber-windows on: indexes stay, for the open page and for the app', { skip }, async () => {
  tmux('set-option', '-g', 'renumber-windows', 'on');
  try {
    await be.newSession('ren', { name: 'a', cwd: dir, shell: SH });
    for (const name of ['b', 'c']) await be.newWindow('ren', { name, cwd: dir, shell: SH });
    const p = page('ren', 1);
    assert.ok(await waitFor(() => p.last() && p.last().uid));
    const uid = p.last().uid;
    await be.killWindow('ren', 0);
    assert.deepStrictEqual((await be.listWindows(['ren'])).map((w) => [w.index, w.name]), [[1, 'b'], [2, 'c']]);
    assert.strictEqual(await uidOf('ren', 1), uid);
    await sleep(300);
    assert.strictEqual(p.closed, null);
    p.emit('close');
    // A new window gets the free index, and is known to be another one.
    await be.killWindow('ren', 1);
    await be.newWindow('ren', { name: 'd', cwd: dir, shell: SH });
    const back = page('ren', 1 === (await be.listWindows(['ren'])).find((w) => w.name === 'd').index ? 1 : 0, { uid });
    assert.ok(await waitFor(() => back.closed !== null));
    assert.strictEqual(back.closed, 4404);
    assert.strictEqual(back.text, '', 'nothing of it was sent');
  } finally { tmux('set-option', '-gu', 'renumber-windows'); }
});

test('copy-mode never eats what is typed, pasted or sent; Escape only leaves it', { skip }, async () => {
  const w = await be.newWindow('hub', { name: 'cm', cwd: dir, shell: SH });
  const t = `hub:${w.index}`;
  const inMode = () => tmux('display-message', '-p', '-t', `=${t}`, '#{pane_in_mode}') !== '0';
  const screen = () => be.capturePane('hub', w.index);
  const scroll = async () => { be.enterCopyMode(t); assert.ok(await waitFor(inMode)); };
  be.sendKeys(t, "PS1='$ '; seq 100", 'Enter');
  await waitFor(async () => /^100$/m.test(await screen()));

  await scroll();
  await be.paste(t, 'echo PASTED-$((1+1))', { submit: true });
  assert.ok(await waitFor(async () => /^PASTED-2/m.test(await screen())), 'pasted and submitted');
  await scroll();
  await new Promise((r) => be.sendLiteral(t, 'echo LIT-$((1+1))', r));
  assert.ok(!inMode());
  await scroll();
  be.sendKeys(t, 'Enter');
  assert.ok(await waitFor(async () => /^LIT-2/m.test(await screen())));
  await scroll();
  be.sendKeys(t, 'PageUp');
  await sleep(100);
  assert.ok(inMode(), 'paging stays in it');
  be.sendChord(t, ['Escape']);
  assert.ok(await waitFor(() => !inMode()));

  // The page: scrolled by a desktop it knows nothing about.
  be.sendKeys(t, 'cat -v', 'Enter');
  const p = page('hub', w.index);
  assert.ok(await waitFor(() => p.last() && p.last().cmd === 'cat'));
  tmux('copy-mode', '-t', `=${t}`);
  assert.ok(await waitFor(() => p.last().copyMode));
  p.type('\x1b');
  assert.ok(await waitFor(() => !inMode() && !p.last().copyMode));
  tmux('copy-mode', '-t', `=${t}`);
  assert.ok(await waitFor(() => p.last().copyMode));
  p.type('q'); p.type('typed\r');
  assert.ok(await waitFor(async () => /^qtyped$/m.test(await screen())), await screen());
  assert.doesNotMatch(await screen(), /\^\[/, 'the program saw no Escape');
  be.sendKeys(t, 'C-c');
  p.emit('close');
  await be.killWindow('hub', w.index);
});

test("the user's own `mouse on` and wheel bindings do not reach the page; a program that asks for the mouse gets it", { skip }, async () => {
  const w = await be.newWindow('hub', { name: 'mouse', cwd: dir, shell: SH });
  const t = `hub:${w.index}`;
  const screen = () => be.capturePane('hub', w.index);
  tmux('set-option', '-g', 'mouse', 'on');
  tmux('bind-key', '-n', 'WheelUpPane', 'send-keys', 'Up');
  try {
    be.sendKeys(t, "PS1='$ '; seq 100", 'Enter');
    const p = page('hub', w.index);
    assert.ok(await waitFor(() => /^\S*100\b/m.test(p.text)));
    await sleep(200);
    assert.doesNotMatch(p.text, /\x1b\[\?100[0-3]h/, 'the page keeps the wheel and the selection to itself');
    assert.strictEqual(tmux('show-options', '-gv', 'mouse'), 'on', "the user's setting stays");
    assert.strictEqual(tmux('show-options', '-t', '=hub:', '-v', 'mouse'), '', 'also for their own session');
    be.sendKeys(t, "printf '\\033[?1000h\\033[?1006h'; cat -v", 'Enter');
    assert.ok(await waitFor(() => /\x1b\[\?1000h/.test(p.text)), 'asked for by a program');
    p.type('\x1b[<64;10;10M'); p.type('\r');
    assert.ok(await waitFor(async () => /^\^\[\[<64;10;10M$/m.test(await screen())), await screen());
    be.sendKeys(t, 'C-c');
    p.emit('close');
  } finally { tmux('set-option', '-gu', 'mouse'); tmux('unbind-key', '-n', 'WheelUpPane'); }
  await be.killWindow('hub', w.index);
});

test('renumber-windows on, in a session the user made: closing a window through the app moves no other', { skip }, async () => {
  tmux('set-option', '-g', 'renumber-windows', 'on');
  try {
    tmux('new-session', '-d', '-s', 'own', '-n', 'a', '/bin/sh');
    for (const n of ['b', 'c']) tmux('new-window', '-d', '-t', '=own:', '-n', n, '/bin/sh');
    await be.killWindow('own', 0);
    assert.deepStrictEqual((await be.listWindows(['own'])).map((w) => [w.index, w.name]), [[1, 'b'], [2, 'c']]);
    await assert.rejects(be.killWindow('own', 7));
  } finally { tmux('set-option', '-gu', 'renumber-windows'); }
});

test('pane feed: shell, program, full screen; same uid as the list', { skip }, async () => {
  const w = await be.newWindow('hub', { name: 'feed', cwd: dir, shell: SH });
  const p = page('hub', w.index);
  assert.ok(await waitFor(() => p.last() && p.last().fg === 'shell'));
  assert.deepStrictEqual([p.last().alt, p.last().copyMode, p.last().uid], [false, false, await uidOf('hub', w.index)]);
  p.type("printf '\\033[?1049h'; sleep 30\r");
  assert.ok(await waitFor(() => p.last().fg === 'program' && p.last().alt));
  assert.strictEqual(p.last().cmd, 'sleep');
  p.type('\x03');
  assert.ok(await waitFor(() => p.last().fg === 'shell'));
  p.emit('close');
  await be.killWindow('hub', w.index);
});

test('what is typed arrives in the order it was sent, however long each tmux takes', { skip }, async () => {
  const b = new TmuxBackend();
  const w = await b.newWindow('hub', { name: 'order', cwd: dir, shell: SH });
  const at = `hub:${w.index}`;
  assert.ok(await waitFor(async () => /[$#%]\s*$/.test((await b.capturePane('hub', w.index)).trimEnd())), 'its prompt');
  b.sendKeys(at, 'cat', 'Enter');
  assert.ok(await waitFor(async () => /cat/.test(await b.capturePane('hub', w.index))));
  // The first of two takes longest: on its own it would be overtaken.
  const real = b._exec.bind(b);
  let n = 0;
  b._exec = (args, cb, opts) => { setTimeout(() => real(args, cb, opts), n++ % 2 ? 0 : 60); };
  b.sendLiteral(at, 'one ');
  b.sendChord(at, ['t', 'w', 'o']);
  b.sendKeys(at, 'Space');
  const pasted = b.paste(at, 'three', { submit: true });
  b.sendLiteral(at, 'four');
  b.sendKeys(at, 'Enter');
  // Another terminal does not wait for this one.
  const other = await new Promise((r) => { const t0 = Date.now(); b.sendLiteral('hub:0', 'x', () => r(Date.now() - t0)); });
  assert.ok(other < 250, `${other} ms`);
  await pasted;
  assert.ok(await waitFor(async () => /^four\nfour$/m.test(await b.capturePane('hub', w.index))), await b.capturePane('hub', w.index));
  assert.match(await b.capturePane('hub', w.index), /^one two three\none two three\nfour\nfour$/m);
  assert.strictEqual(b.turns.size, 0);
  // One that fails does not hold up the next.
  await assert.rejects(b.paste('hub:99', 'x'));
  await b.killWindow('hub', w.index);
});

test('listing: a slow tmux gets one process, not one per caller; callers see their own changes', { skip }, async () => {
  const slow = new TmuxBackend();
  let runs = 0;
  const real = slow._run.bind(slow);
  slow._run = async (a, o) => { if (/^list-/.test(a[0])) { runs++; await sleep(150); } return real(a, o); };
  await Promise.all(Array.from({ length: 10 }, () => slow.listWindows(['hub'])));
  assert.ok(runs <= 2, `${runs} runs`);
  const before = slow.listWindows(['hub']);
  await sleep(20);
  const w = await slow.newWindow('hub', { name: 'late', cwd: dir, shell: SH });
  assert.ok((await slow.listWindows(['hub'])).some((x) => x.index === w.index));
  await before;
  await slow.killWindow('hub', w.index);
  await slow.listPanes();
  assert.ok(slow.panesSnapshot().length);
});

test('bells: the pipe of a server that was killed is taken over, a live server keeps its own', { skip }, async () => {
  const { dirInUse, removeStaleDirs } = require('./bell-sniffer');
  const tmp = fs.mkdtempSync(path.join(dir, 'tmp-'));
  const dead = spawnSync('true').pid;
  const old = path.join(tmp, `hb-bell-${dead}-x`);
  const alive = path.join(tmp, `hb-bell-${process.pid}-x`);
  fs.mkdirSync(old); fs.mkdirSync(alive);
  await be.newSession('bell', { name: 'a', cwd: dir, shell: SH });
  await be.newWindow('bell', { name: 'b', cwd: dir, shell: SH });
  for (const [i, d] of [[0, old], [1, alive]]) {
    tmux('set-option', '-w', '-t', `=bell:${i}`, '@hb_pipe', d);
    tmux('pipe-pane', '-t', `=bell:${i}`, `cat >> "${d}/p"`);
  }
  assert.deepStrictEqual([dirInUse(old), dirInUse(alive)], [false, true]);
  const sn = new BellSniffer(['bell'], { tickMs: 100 });
  sn.start();
  await sleep(500);
  be.sendKeys('bell:0', "printf '\\a'", 'Enter');
  be.sendKeys('bell:1', "printf '\\a'", 'Enter');
  assert.ok(await waitFor(() => sn.hasBell('bell', 0)));
  assert.ok(fs.readFileSync(path.join(alive, 'p'), 'latin1').includes('\x07'), 'still the other server\'s');
  assert.ok(!sn.hasBell('bell', 1));
  removeStaleDirs(tmp);
  assert.deepStrictEqual(fs.readdirSync(tmp), [path.basename(alive)]);
  // A new window at the same index does not inherit the bell.
  await be.killWindow('bell', 0);
  tmux('new-window', '-d', '-t', '=bell:0', '/bin/sh');
  assert.ok(await waitFor(() => !sn.hasBell('bell', 0)));
  sn.stop();
  await sleep(200);
  assert.strictEqual(tmux('display-message', '-p', '-t', '=bell:1', '#{pane_pipe}'), '1', 'stopping leaves the other one alone');
});

test('a terminal at the desk with fewer rows, and a phone: the one used last has the size', { skip }, async (t) => {
  const NativeTermManager = require('./native-term');
  const { EventEmitter } = require('events');
  if (!be._clientFeatures().length) { t.skip('tmux before 3.2'); return; }
  const { index } = await be.newSession('sizes', { name: 'w', cwd: dir, shell: SH });
  const size = () => tmux('display-message', '-p', '-t', `=sizes:${index}`, '#{window_width}x#{window_height}');
  const is = (s) => waitFor(() => size() === s, 4000);
  const pty = require('node-pty');
  // As the shell helpers do it: a session of its own in the group, with a status line.
  const desk = pty.spawn('tmux', ['new-session', '-t', 'sizes', '-s', 'desk'], { name: 'xterm-256color', cols: 80, rows: 24, cwd: dir, env: process.env });
  desk.onData(() => {});
  let deskOpen = true;
  desk.onExit(() => { deskOpen = false; });
  t.after(() => { if (deskOpen) desk.kill(); });
  assert.ok(await is('80x23'), size());

  const m = new NativeTermManager({ backend: be, sessionCwd: dir });
  t.after(() => m.killAll());
  const browser = (cols, rows) => {
    const ws = new EventEmitter();
    Object.assign(ws, { OPEN: 1, readyState: 1, bufferedAmount: 0, out: '', sizes: [], close() { this.readyState = 3; this.emit('close'); } });
    ws.send = (d) => { if (Buffer.isBuffer(d)) { const x = JSON.parse(d); if (x.type === 'size') ws.sizes.push(`${x.cols}x${x.rows}`); } else ws.out += d; };
    ws.say = (type, more) => ws.emit('message', Buffer.from(JSON.stringify({ type, ...more })), false);
    ws.type = (s) => ws.emit('message', Buffer.from(s), true);
    ws.told = () => ws.sizes[ws.sizes.length - 1];
    m.attach(ws, 'sizes', index, { cols, rows, ctl: true });
    return ws;
  };
  const phone = browser(41, 40);
  assert.ok(await is('41x40'), `the phone opens it: ${size()}`);
  await sleep(1500);
  assert.strictEqual(size(), '41x40', 'and keeps it');
  assert.strictEqual(phone.told(), '41x40');
  assert.doesNotMatch(phone.out, /·{5}|~{20}/, 'no filler around the window');

  desk.write('#');
  assert.ok(await is('80x23'), `typing at the desk: ${size()}`);
  assert.ok(await waitFor(() => phone.told() === '80x23', 4000), `the phone is told: ${phone.sizes}`);
  await sleep(700);
  assert.strictEqual(size(), '80x23', 'drawing it at that size takes nothing');
  phone.type('\x1b[I'); // the browser's terminal by itself, not the person
  await sleep(500);
  assert.strictEqual(size(), '80x23');

  phone.say('active');
  assert.ok(await is('41x40'), `a tap on the phone: ${size()}`);
  assert.ok(await waitFor(() => phone.told() === '41x40'), String(phone.sizes));
  desk.write('#');
  assert.ok(await is('80x23'), size());
  assert.ok(await waitFor(() => phone.told() === '80x23', 4000));
  phone.type('#');
  assert.ok(await is('41x40'), `typing on the phone: ${size()}`);
  phone.say('resize', { cols: 41, rows: 22 }); // its keyboard opens
  assert.ok(await is('41x22'), size());

  // A list over the terminal, or the page in the background: the desk has it.
  for (const away of ['yield', 'release']) {
    phone.say(away);
    assert.ok(await is('80x23'), `${away}: ${size()}`);
    phone.say('active');
    assert.ok(await is('41x22'), `back from ${away}: ${size()}`);
  }
  // Quickly there and back: the last one counts.
  for (let i = 0; i < 6; i++) phone.say(i % 2 ? 'active' : 'yield');
  assert.ok(await is('41x22'), size());
  await sleep(1000);
  assert.strictEqual(size(), '41x22');

  const laptop = browser(120, 35);
  assert.ok(await is('120x35'), `another browser: ${size()}`);
  assert.ok(await waitFor(() => phone.told() === '120x35'), String(phone.sizes));
  laptop.close();
  assert.ok(await is('41x22'), `it leaves: ${size()}`);
  desk.kill();
  await sleep(300);
  phone.say('release');
  await sleep(500);
  assert.strictEqual(size(), '41x22', 'nobody else is there: it stays');
});

test('what a terminal says of itself, late or twice, is not typed into the window', { skip }, async () => {
  const { index } = await be.newSession('says', { name: 'w', cwd: dir, shell: { cmd: '/bin/cat', args: ['-v'] } });
  const v = view('says', index);
  await waitFor(() => tmux('list-clients', '-F', '#{client_session}').includes('hbview') || v.text().trim(), 1500);
  await sleep(400);
  for (const s of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1bP>|xterm.js(5.5.0)\x1b\\', '\x1b[?1;2c\x1b[>0;276;0c', '\x1b[?1;2cone']) v.p.write(s);
  v.p.write(' two\r');
  const seen = () => tmux('capture-pane', '-p', '-t', `=says:${index}`);
  assert.ok(await waitFor(() => /two\n[\s\S]*two/.test(seen())), seen());
  assert.deepStrictEqual(seen().split('\n').filter(Boolean), ['one two', 'one two']);
});

test('Escape just before the terminal says its colours: they are not typed at the prompt', { skip }, async () => {
  const { index } = await be.newSession('says-esc', { name: 'w', cwd: dir, shell: { cmd: '/bin/cat', args: ['-v'] } });
  const v = view('says-esc', index);
  await waitFor(() => v.text().trim(), 1500);
  await sleep(700);
  const COLOURS = '\x1b]10;rgb:1c1c/2222/2b2b\x1b\\\x1b]11;rgb:f5f5/f3f3/eeee\x1b\\';
  const seen = () => tmux('capture-pane', '-p', '-t', `=says-esc:${index}`);
  v.p.write('\x1b');
  await sleep(20);
  v.p.write(COLOURS);
  await sleep(1300);
  v.p.write('one\r');
  assert.ok(await waitFor(() => /one\n[\s\S]*one/.test(seen())), seen());
  // And with a key that follows while they wait.
  v.p.write('\x1b');
  v.p.write(COLOURS);
  v.p.write('b two\r');
  assert.ok(await waitFor(() => /two\n[\s\S]*two/.test(seen())), seen());
  assert.deepStrictEqual(seen().split('\n').filter(Boolean), ['^[one', '^[one', '^[b two', '^[b two']);
});
