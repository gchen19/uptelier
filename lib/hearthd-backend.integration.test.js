// HearthdBackend (#134) end-to-end: a real server.js on a scratch port running
// HEARTHBAY_ENGINE=native against a real hearthd, ported from the #132 spike's
// dashboard suite (dash-test.js, 5/5 there):
//
//   - a dashboard-created window is visible to `hearth ls`
//   - the launch command lands in the window just created (repeated names)
//   - a browser WebSocket and a `hearth attach` CLI see each other's input
//   - a resize from the browser takes effect even after the CLI took the size
//   - /api/capture (capturePane) returns the window's text
//   - a bell from an unattached window surfaces as hasBell in /api/windows
//   - windows, bells and screens survive a server restart
//   - deleting a window through the API kills it in hearthd
//
// Hygiene: a unique hearthd namespace and a temp --state-dir, the daemon dies
// with this process (--parent-pid) and is shut down at the end, the server is
// killed, and every pty / headless Terminal / socket is disposed.
//
//   node --test lib/hearthd-backend.integration.test.js

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const WIN = process.platform === 'win32';
const skip = false;
// The window shell: PowerShell on Windows, sh with a fixed prompt elsewhere.
const SHELL = WIN ? 'powershell.exe' : '/bin/sh';
// An expression only the shell itself evaluates, so an echo can't pass.
const calc = (e) => (WIN ? `$(${e})` : `$((${e}))`);
const PROMPT = WIN ? /PS .*>/ : /HB\$ /;

const REPO = path.resolve(__dirname, '..');
const HEARTH = path.join(REPO, 'bin', 'hearth');
const SESSION = 'hbtest';
const ns = `btest-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-btest-')));
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hearthd-btest-cwd-')));
const hearthEnv = { ...process.env, HEARTHD_NS: ns, HEARTHD_STATE_DIR: stateDir, HEARTHD_NO_AUTOSTART: '1' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

let pty, Terminal, WebSocket, client, daemonProc, server, port;
const disposers = [];

function hearth(...args) {
  return execFileSync(process.execPath, [HEARTH, ...args], { encoding: 'utf8', env: hearthEnv });
}
const hearthLs = () => JSON.parse(hearth('ls', '--json'));

async function startServer() {
  const env = {
    ...process.env,
    PS1: 'HB$ ',
    HEARTHBAY_PORT: String(port),
    HEARTHBAY_HOST: '127.0.0.1',
    HEARTHBAY_TERM: 'native',
    HEARTHBAY_ENGINE: 'native',
    HEARTHBAY_HEARTHD_NS: ns,
    HEARTHBAY_HEARTHD_SHELL: SHELL,
    HEARTHD_STATE_DIR: stateDir,
    HEARTHD_NO_AUTOSTART: '1',
    TMUX_SESSIONS: SESSION,
    HEARTHBAY_SESSION_CWD: workDir,
    UPLOAD_DIR: path.join(stateDir, 'uploads'),
    PUSH_ENABLED: '0',
    // Not the live server's: its agents' hooks would run from this checkout, and
    // its tmux would show these windows.
    HEARTHBAY_AGENT_SESSIONS_DIR: path.join(stateDir, 'agents'),
    HEARTHBAY_TMUX_MIRROR: '0',
    HEARTHBAY_TOOLS: JSON.stringify({ probe: { label: 'Probe', cmd: WIN ? 'echo launched-$(6*7)' : 'echo launched-$((6*7))' } }),
  };
  const proc = spawn(process.execPath, [path.join(REPO, 'server.js')], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  proc.log = '';
  proc.stdout.on('data', (d) => { proc.log += d; });
  proc.stderr.on('data', (d) => { proc.log += d; });
  proc.exited = new Promise((r) => proc.once('exit', () => { proc.gone = true; r(); }));
  const up = await waitFor(() => fetch(`http://127.0.0.1:${port}/api/hostname`).then((r) => r.ok, () => false), 20000, 200);
  assert.ok(up, `server came up\n${proc.log}`);
  return proc;
}

async function stopServer(proc) {
  if (!proc || proc.gone) return;
  proc.kill();
  await Promise.race([proc.exited, sleep(5000)]);
}

const api = async (p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { 'content-type': 'application/json' }, ...opts });
  const text = await r.text();
  try { return JSON.parse(text); } catch (_) { return text; }
};
const windows = () => api('/api/windows');
const byName = async (name) => (await windows()).filter((w) => w.name === name);

function termText(t) {
  return new Promise((res) => t.write('', () => {
    const b = t.buffer.active;
    const out = [];
    for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true));
    res(out.join('\n'));
  }));
}

// A browser: WebSocket to /ws/term feeding a headless xterm.
async function openBrowser(index, { cols = 100, rows = 30 } = {}) {
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 5000 });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term/${SESSION}/${index}?cols=${cols}&rows=${rows}`);
  ws.on('message', (d) => term.write(typeof d === 'string' ? d : d.toString('utf8')));
  // The browser terminal answers DA/DSR queries itself.
  const sub = term.onData((r) => { if (ws.readyState === ws.OPEN) ws.send(Buffer.from(r), { binary: true }); });
  const closed = new Promise((r) => ws.once('close', r));
  await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
  const b = {
    term, ws,
    type: (s) => ws.send(Buffer.from(s), { binary: true }),
    resize: (c, r) => { term.resize(c, r); ws.send(JSON.stringify({ type: 'resize', cols: c, rows: r })); },
    text: () => termText(term),
    close: async () => {
      if (b.done) return;
      b.done = true;
      if (ws.readyState !== ws.CLOSED) { ws.close(); await Promise.race([closed, sleep(3000)]); }
      sub.dispose();
      term.dispose();
    },
  };
  disposers.push(b.close);
  return b;
}

// A CLI user: `hearth attach` inside an outer ConPTY feeding a headless xterm.
function openCli(target, { cols = 120, rows = 30 } = {}) {
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  const p = pty.spawn(process.execPath, [HEARTH, 'attach', target], {
    name: 'xterm-256color', cols, rows, cwd: REPO, env: hearthEnv, useConptyDll: true,
  });
  let exited = false;
  const exitP = new Promise((r) => p.onExit(() => { exited = true; r(); }));
  const subs = [
    p.onData((d) => term.write(d)),
    term.onData((r) => { if (!exited) { try { p.write(r); } catch (_) { /* gone */ } } }),
  ];
  const c = {
    term,
    type: (s) => p.write(s),
    text: () => termText(term),
    close: async () => {
      if (c.done) return;
      c.done = true;
      if (!exited) { p.write('\x02d'); await Promise.race([exitP, sleep(3000)]); }
      if (!exited) { try { p.kill(); } catch (_) { /* gone */ } await Promise.race([exitP, sleep(6000)]); }
      for (const s of subs) s.dispose();
      require('./hearthd/daemon').releasePty(p);
      term.dispose();
    },
  };
  disposers.push(c.close);
  return c;
}

test.before(async () => {
  if (skip) return;
  pty = require('node-pty');
  ({ Terminal } = require('@xterm/headless'));
  WebSocket = require('ws');
  daemonProc = spawn(process.execPath, [path.join(__dirname, 'hearthd', 'hearthd.js'), `--ns=${ns}`, `--state-dir=${stateDir}`,
    `--parent-pid=${process.pid}`], { stdio: 'ignore', windowsHide: true, env: { ...process.env, PS1: 'HB$ ' } });
  const { connect } = require('./hearthd/client');
  client = await waitFor(() => connect({ ns, stateDir, autostart: false }).catch(() => null), 10000, 100);
  assert.ok(client, 'daemon came up');
  port = await freePort();
  server = await startServer();
});

test.after(async () => {
  if (skip) return;
  for (const d of disposers.splice(0).reverse()) await d();
  await stopServer(server);
  if (client && !client.closed) {
    const exited = new Promise((r) => daemonProc.once('exit', r));
    await client.shutdown().catch(() => {});
    client.close();
    await Promise.race([exited, sleep(5000)]);
  }
  if (daemonProc && daemonProc.exitCode === null) daemonProc.kill();
  for (const d of [stateDir, workDir]) await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const state = {};

test('the server runs the hearthd engine and tells the client to scroll locally', { skip }, async () => {
  const info = await api('/api/hostname');
  assert.strictEqual(info.localScrollback, true);
  assert.deepStrictEqual(await windows(), []);
});

test('a dashboard-created window is visible to `hearth ls`', { skip }, async () => {
  const r = await api(`/api/session/${SESSION}`, { method: 'POST', body: JSON.stringify({ name: 'fromdash', shell: true }) });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const ls = hearthLs();
  const w = ls.find((x) => x.session === SESSION && x.name === 'fromdash');
  assert.ok(w, JSON.stringify(ls));
  assert.ok(w.cmd.toLowerCase().endsWith(SHELL), w.cmd);
  assert.strictEqual(w.cwd, workDir);
  assert.match(hearth('ls'), new RegExp(`${SESSION}:${w.index}\\s+fromdash`));
  const [api0] = await byName('fromdash');
  assert.strictEqual(api0.index, w.index);
  assert.strictEqual(api0.path, workDir);
  state.target = w.target;
  state.index = w.index;
});

test('the launch command lands in the window it was created for, even with a repeated name', { skip }, async () => {
  for (let i = 0; i < 2; i++) {
    const r = await api(`/api/session/${SESSION}`, { method: 'POST', body: JSON.stringify({ name: 'dup', tool: 'probe' }) });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
  }
  const dups = (await byName('dup')).sort((a, b) => a.index - b.index);
  assert.strictEqual(dups.length, 2);
  const count = async (w) => {
    const text = await api(`/api/capture/${SESSION}/${w.index}?scrollback=all`);
    // Typed before the shell was up, its output can follow the prompt on one line.
    return (String(text).match(/^(?:HB\$ )?launched-42\s*$/gm) || []).length;
  };
  const ok = await waitFor(async () => (await count(dups[0])) === 1 && (await count(dups[1])) === 1, 15000, 250);
  assert.ok(ok, `each dup window ran its own launch command (${await count(dups[0])}, ${await count(dups[1])})`);
  for (const w of dups) {
    assert.deepStrictEqual(await api(`/api/session/${SESSION}/${w.index}`, { method: 'DELETE' }), { ok: true });
  }
});

test('a browser WebSocket and a `hearth attach` CLI see each other\'s input', { skip }, async () => {
  const browser = await openBrowser(state.index, { cols: 100, rows: 30 });
  const cli = openCli(state.target, { cols: 120, rows: 30 });
  state.browser = browser;
  state.cli = cli;
  assert.ok(await waitFor(async () => PROMPT.test(await cli.text()), 15000), 'CLI shows the prompt');
  assert.ok(await waitFor(async () => PROMPT.test(await browser.text()), 15000), 'browser shows the prompt');

  browser.type(`echo from-browser-${calc('6*7')}\r`);
  assert.ok(await waitFor(async () => (await cli.text()).includes('from-browser-42'), 10000), 'browser input reached the CLI');
  cli.type(`echo from-cli-${calc('7*6')}\r`);
  assert.ok(await waitFor(async () => (await browser.text()).includes('from-cli-42'), 10000), 'CLI input reached the browser');
});

test('a browser resize takes effect even after the CLI took the size', { skip }, async () => {
  // The CLI typed last, so hearthd made it the size owner at 120x30.
  const size = () => { const w = hearthLs().find((x) => x.target === state.target); return `${w.cols}x${w.rows}`; };
  assert.ok(await waitFor(() => size() === '120x30', 5000), size());
  state.browser.resize(90, 24);
  assert.ok(await waitFor(() => size() === '90x24', 5000), `window follows the browser's resize (${size()})`);
});

test('/api/capture returns the window text (capturePane)', { skip }, async () => {
  const screen = await api(`/api/capture/${SESSION}/${state.index}`);
  assert.match(String(screen), /from-cli-42/);
  const all = await api(`/api/capture/${SESSION}/${state.index}?scrollback=all`);
  assert.match(String(all), /from-browser-42[\s\S]*from-cli-42/);
});

test('/api/paste and /api/key reach the window', { skip }, async () => {
  assert.deepStrictEqual(await api(`/api/paste/${SESSION}/${state.index}`, {
    method: 'POST', body: JSON.stringify({ text: `echo pasted-${calc('5*5')}`, submit: true }),
  }), { ok: true });
  assert.ok(await waitFor(async () => /^pasted-25\s*$/m.test(await state.cli.text()), 10000), 'paste ran');
  // Meant for a terminal that had this number before.
  for (const [what, body] of [['paste', { text: 'echo stray', submit: true }], ['key', { seq: 'x' }]]) {
    const r = await fetch(`http://127.0.0.1:${port}/api/${what}/${SESSION}/${state.index}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, uid: 'h0-1' }) });
    assert.strictEqual(r.status, 409, what);
  }
  assert.ok(!(await state.cli.text()).includes('stray'));
  // A half-typed line is cleared (Escape in PowerShell, Ctrl-U in sh); Enter
  // then runs nothing.
  state.cli.type('echo never-');
  await waitFor(async () => (await state.cli.text()).includes('echo never-'), 5000);
  assert.deepStrictEqual(await api(`/api/key/${SESSION}/${state.index}`, { method: 'POST', body: JSON.stringify({ seq: WIN ? 'Escape Enter' : 'C-u Enter' }) }), { ok: true });
  await sleep(1500);
  assert.ok(!/^never-\s*$/m.test(await state.cli.text()), 'the line was cleared before Enter');
});

test('a bell from an unattached window surfaces as hasBell', { skip }, async () => {
  const out = hearth('new', '-s', SESSION, '-n', 'ringer', '--', ...(WIN
    ? ['powershell.exe', '-NoProfile', '-Command', 'Start-Sleep 1; [Console]::Write([char]7); Start-Sleep 600']
    : ['/bin/sh', '-c', "sleep 1; printf '\\a'; sleep 600"])).trim();
  const ringer = hearthLs().find((w) => w.name === 'ringer');
  assert.ok(ringer, out);
  state.ringer = ringer;
  const rang = await waitFor(async () => {
    const [w] = await byName('ringer');
    return w && w.hasBell === true;
  }, 15000, 250);
  assert.ok(rang, JSON.stringify(await byName('ringer')));
  const [fromdash] = await byName('fromdash');
  assert.strictEqual(fromdash.hasBell, false);
});

test('windows, bells and screens survive a server restart', { skip }, async () => {
  await state.browser.close();
  // Detaching hands the size back to the CLI; let the shell settle at it.
  await sleep(1500);
  const before = (await windows()).map((w) => [w.index, w.name, w.hasBell]).sort();
  const screenBefore = (await client.screen(state.target)).lines;

  await stopServer(server);
  assert.ok(server.gone, 'old server is gone');
  // The daemon's windows don't depend on the server.
  assert.ok(hearthLs().some((w) => w.target === state.target));
  server = await startServer();

  const after = (await windows()).map((w) => [w.index, w.name, w.hasBell]).sort();
  assert.deepStrictEqual(after, before);
  assert.ok(after.some(([, name, bell]) => name === 'ringer' && bell === true), 'bell still latched');
  assert.deepStrictEqual((await client.screen(state.target)).lines, screenBefore);

  // A new browser gets the same screen back, history included.
  const browser = await openBrowser(state.index, { cols: 90, rows: 24 });
  assert.ok(await waitFor(async () => (await browser.text()).includes('from-cli-42'), 10000), 'snapshot after restart');
  assert.match(await browser.text(), /from-browser-42/);
  // ...and the CLI that stayed attached through the restart still works.
  state.cli.type(`echo after-restart-${calc('2*21')}\r`);
  assert.ok(await waitFor(async () => (await browser.text()).includes('after-restart-42'), 10000));
  await browser.close();
});

test('viewing a window clears its bell', { skip }, async () => {
  const browser = await openBrowser(state.ringer.index, { cols: 80, rows: 24 });
  await sleep(300);
  const [w] = await byName('ringer');
  assert.strictEqual(w.hasBell, false);
  await browser.close();
});

test('a browser attaching late gets history to scroll back through', { skip }, async () => {
  hearth('new', '-s', SESSION, '-n', 'history', '--', ...(WIN
    ? ['powershell.exe', '-NoProfile', '-Command', '1..200 | ForEach-Object { "hist-line-$_" }; Start-Sleep 600']
    : ['/bin/sh', '-c', 'i=1; while [ $i -le 200 ]; do echo hist-line-$i; i=$((i+1)); done; sleep 600']));
  const [w] = await byName('history');
  assert.ok(await waitFor(async () => /hist-line-200/.test(String(await api(`/api/capture/${SESSION}/${w.index}`))), 15000));
  const browser = await openBrowser(w.index, { cols: 80, rows: 24 });
  assert.ok(await waitFor(async () => (await browser.text()).includes('hist-line-200'), 10000));
  const text = await browser.text();
  // Line 1 scrolled off a 24-row screen long ago: only the attach snapshot's
  // scrollback can have put it in the browser's buffer.
  assert.match(text, /^hist-line-1\s*$/m);
  assert.ok(browser.term.buffer.active.baseY > 0, 'browser has scrollback');
  await browser.close();
  assert.deepStrictEqual(await api(`/api/session/${SESSION}/${w.index}`, { method: 'DELETE' }), { ok: true });
});

test('deleting a window through the API kills it in hearthd', { skip }, async () => {
  await state.cli.close();
  for (const name of ['fromdash', 'ringer']) {
    const [w] = await byName(name);
    assert.deepStrictEqual(await api(`/api/session/${SESSION}/${w.index}`, { method: 'DELETE' }), { ok: true });
  }
  assert.deepStrictEqual(hearthLs().filter((w) => w.session === SESSION), []);
  assert.deepStrictEqual(await windows(), []);
});
