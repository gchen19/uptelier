'use strict';
// Every shell of this machine, through the real server and its native engine:
// it opens, runs what is typed, and after `cd` the app knows the new folder and
// finds a relative path from there; all of it still holds when the server is
// restarted. The user's own profile is loaded, as it is in daily use.
//
// WSL distributions are left out, because opening one starts it, unless
// UPTELIER_TEST_WSL=1.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');

const REPO = path.join(__dirname, '..');
const WIN = process.platform === 'win32';
const S = 'claude-hub';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) { const v = await fn(); if (v) return v; }
  return null;
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test('every shell: opens, runs a line, and its folder follows cd', async (t) => {
  const dir = fs.realpathSync.native(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-shcwd-'))));
  const proj = path.join(dir, 'proj');
  const deep = path.join(proj, 'hw parts', 'päd');
  fs.mkdirSync(deep, { recursive: true });
  fs.mkdirSync(path.join(proj, 'cad', 'exports'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'cad', 'plate.step'), 'x');
  if (spawnSync('git', ['-C', proj, 'init', '-q']).status !== 0) return t.skip('needs git'); // what makes it one project
  const port = await freePort();
  const env = {
    ...process.env, UPTELIER_ENGINE: 'native', UPTELIER_HOST: '127.0.0.1', UPTELIER_PORT: String(port), UPTELIER_SESSION_CWD: proj,
    UPTELIER_UPTELD_NS: `shcwd${port}`, UPTELD_STATE_DIR: path.join(dir, 'h'), UPLOAD_DIR: path.join(dir, 'u'), UPTELIER_AGENT_SESSIONS_DIR: path.join(dir, 'a'), UPTELD_LOG_FOLDERS: '1',
    UPTELIER_TMUX_MIRROR: '0', UPTELIER_ADMIN: '0', PUSH_ENABLED: '0', TMUX_SESSIONS: S, UPTELIER_STATUS_POLL_MS: '400',
    UPTELIER_ALLOWED_HOSTS: '', UPTELIER_PUBLIC_URL: '', UPTELIER_REQUIRE_TS_USER: '', FILEBROWSER_ENABLED: '1',
  };
  for (const k of ['TMUX', 'TMUX_PANE', 'UPTEL_WINDOW', 'UPTELD_NS', 'UPTELD_NO_AUTOSTART', 'UPTELIER_UPTELD_SHELL']) delete env[k];

  let child, log = '';
  const api = async (p, opts = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...opts, headers: { 'Content-Type': 'application/json' }, body: opts.body && JSON.stringify(opts.body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const start = async () => {
    child = spawn(process.execPath, [path.join(REPO, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { log += d; });
    assert.ok(await until(() => api('/api/shells').then((r) => r.status === 200, () => false)), `the server did not start: ${log}`);
  };
  const stop = async () => { const c = child; c.kill(); await until(() => c.exitCode !== null || c.signalCode !== null); };
  // For a failure: what the shells said about their folder, and when.
  const said = (what = /\] (?:folder|cwd|UN\w+) /, most = 16) => {
    const from = path.join(dir, 'h');
    try {
      const lines = fs.readdirSync(from, { recursive: true }).filter((f) => /\.log$/.test(String(f))).flatMap((f) => fs.readFileSync(path.join(from, String(f)), 'utf8').split('\n'));
      return `now ${new Date().toISOString()}\n${lines.filter((l) => what.test(l)).slice(-most).join('\n')}`;
    } catch (e) { return e.message; }
  };
  t.after(async () => {
    if (child && child.exitCode === null) await stop();
    spawnSync(process.execPath, [path.join(REPO, 'bin', 'uptel'), `--ns=${env.UPTELIER_UPTELD_NS}`, `--state-dir=${env.UPTELD_STATE_DIR}`, 'shutdown'], { env });
    // Not a failure, but worth seeing: a folder that could not be looked up in time.
    for (const l of said(/\] cwd .* answer/, 40).split('\n').slice(1)) if (l) t.diagnostic(l);
    // The stage of the daemon that has just ended may be held a little longer.
    for (let i = 0; i < 20; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch (_) { await sleep(250); } }
  });
  await start();

  const { shells } = (await api('/api/shells')).json;
  assert.ok(shells.length, 'at least one shell');
  t.diagnostic(`shells: ${shells.map((s) => s.id).join(', ')}`);
  const same = (a, b) => (WIN ? String(a).toLowerCase() === b.toLowerCase() : a === b);
  const open = [];
  const at = async (w) => ((await api('/api/windows')).json || []).find((x) => x.session === S && x.index === w.index);
  const type = (w, text) => api(`/api/paste/${S}/${w.index}`, { method: 'POST', body: { text, submit: true } });
  const screen = async (w) => { const r = await fetch(`http://127.0.0.1:${port}/api/capture/${S}/${w.index}`); return r.text(); };

  const seen = async (w) => {
    const t0 = Date.now();
    const x = await at(w);
    return `${JSON.stringify((x || {}).path)} (asked for ${Date.now() - t0} ms)\n${(await screen(w)).trimEnd().slice(-600)}\n${said()}`;
  };

  for (const sh of shells) {
    const wsl = /wsl/i.test(`${sh.id} ${sh.kind || ''}`);
    // There `cd` in PowerShell leaves its process where it was (docs/limitations.md).
    const unseen = !WIN && /pwsh/.test(sh.id);
    await t.test(sh.id, { skip: unseen ? 'its folder is not known on Unix' : wsl && process.env.UPTELIER_TEST_WSL !== '1' ? 'would start the distribution' : false }, async (t2) => {
      const made = await api(`/api/session/${S}`, { method: 'POST', body: { shell: true, shellId: sh.id, name: 'shcwd' } });
      assert.strictEqual(made.status, 200, JSON.stringify(made.json));
      const w = { index: made.json.index, id: sh.id };
      // Typing before the prompt is there can be lost: ask until it answers.
      const t0 = Date.now();
      assert.ok(await until(async () => {
        await type(w, 'echo hb-re""ady');
        return until(async () => /hb-re(?:"")?ady\s*(?:\\r|\r|\n|\\n|")/.test((await screen(w)).replace(/echo hb-re""ady/g, '')), 2500);
      }, 45000), `no answer from ${sh.id}: ${(await screen(w)).slice(-600)}`);
      t2.diagnostic(`answered after ${Date.now() - t0} ms`);
      if (wsl) return; // its folders are inside the distribution
      // Long enough for a pass over the windows to look at it while a line runs.
      if (/powershell|pwsh/.test(sh.id)) {
        await type(w, 'Start-Sleep -Milliseconds 1500; "sl" + "ept"');
        assert.ok(await until(async () => /^slept\s*$/m.test(await screen(w))), `the line did not end: ${await seen(w)}`);
      }
      await type(w, 'cd "hw parts"');
      const one = await until(async () => { const x = await at(w); return x && same(x.path, path.dirname(deep)) && x; });
      assert.ok(one, `after cd the app says ${await seen(w)}`);
      await type(w, 'cd "päd"');
      const two = await until(async () => { const x = await at(w); return x && same(x.path, deep) && x; });
      assert.ok(two, `after cd to a name with an umlaut the app says ${await seen(w)}`);
      for (const [ref, want] of [['../../cad/plate.step', 'plate.step'], ['../../cad/exports', 'exports'], ['cad/exports/', 'exports'], ['plate.step', 'plate.step']].concat(WIN ? [['..\\..\\cad\\plate.step', 'plate.step']] : [])) {
        const r = await until(async () => { const x = await api(`/api/resolve/${S}/${w.index}?path=${encodeURIComponent(ref)}`); return x.status === 200 && x; }, 5000);
        assert.ok(r, `${ref} was not found from ${sh.id}`);
        assert.strictEqual(r.json.name, want);
        assert.ok(!r.json.outside, `${ref} is inside the project`);
      }
      // What the list and the composer go by: a program, or the shell.
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term/${S}/${w.index}?cols=80&rows=24&ctl=1`);
      t2.after(() => ws.terminate());
      let pane = {};
      ws.on('message', (d, bin) => { if (bin) { try { const m = JSON.parse(d); if (m.type === 'pane') pane = m; } catch (_) { /* output */ } } });
      const fg = () => pane.fg;
      assert.strictEqual(await until(() => fg() === 'shell' && 'shell'), 'shell', 'at its prompt');
      // A phone turned round, or its keyboard opened: the next line is whole,
      // typed or pasted. (Git Bash lost the first key in 1 of 4.)
      for (let n = 0; n < 16; n++) {
        ws.send(JSON.stringify({ type: 'resize', cols: 80 - (n % 2), rows: 24 }));
        await sleep(n % 4 < 2 ? 200 : 20);
        if (n % 3) ws.send(Buffer.from(`echo size-${n}\r`)); else await type(w, `echo size-${n}`);
        assert.ok(await until(async () => new RegExp(`^size-${n}\\s*$`, 'm').test(await screen(w)), 5000), `line ${n} after a resize: ${(await screen(w)).trimEnd().slice(-600)}`);
      }
      assert.strictEqual(await until(() => fg() === 'shell' && 'shell'), 'shell', 'still at its prompt');
      // PowerShell leaves out what doesn't fit, the names first: not on a phone.
      if (/powershell|pwsh/.test(sh.id)) {
        // Which error, and where from: a count alone doesn't tell. Not those of the
        // profile of the person whose machine this is, also one it silenced.
        const errors = '@($Error | Where-Object { $_.ScriptStackTrace -notmatch "profile\\.ps1" })';
        const noErrors = async (when) => {
          await type(w, `cls; "errors: " + ${errors}.Count`);
          if (await until(async () => /^errors: 0\s*$/m.test(await screen(w)), 5000)) return;
          const count = (await screen(w)).trimEnd().slice(-300);
          ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
          await sleep(500);
          await type(w, `cls; ${errors} | Select-Object -First 4 | ForEach-Object { "$_"; $_.FullyQualifiedErrorId; $_.InvocationInfo.PositionMessage; $_.ScriptStackTrace }; "that is" + " all"`);
          await until(async () => /^that is all\s*$/m.test(await screen(w)), 5000);
          assert.fail(`PowerShell has errors ${when}: ${count}\n${(await screen(w)).trimEnd().slice(-4000)}`);
        };
        await noErrors('after typing and resizing');
        const lists = async (cols, re) => {
          ws.send(JSON.stringify({ type: 'resize', cols, rows: 40 }));
          await sleep(500);
          const from = Date.now();
          await type(w, 'cls; ls ..\\..');
          assert.ok(await until(async () => re.test(await screen(w)), 8000), `a folder at ${cols} columns: ${(await screen(w)).trimEnd().slice(-1200)}`);
          t2.diagnostic(`a folder at ${cols} columns after ${Date.now() - from} ms`);
        };
        await lists(41, /^\d\d-\d\d \d\d:\d\d {2}<DIR> cad\s*$/m);
        await lists(120, /LastWriteTime[\s\S]*\d +cad\s*$|LastWriteTime[\s\S]*M +cad\s*$/m);
        await lists(41, /^\d\d-\d\d \d\d:\d\d {2}<DIR> cad\s*$/m);
        await noErrors('after the lists');
      }
      await type(w, `node -e "console.log('has-'+6*7);setTimeout(Date,60000)"`);
      assert.ok(await until(() => fg() === 'program', 8000), `a program runs, not ${fg()}\n${(await screen(w)).slice(-600)}`);
      // Its process is there before it takes a Ctrl-C: Git Bash loses one that
      // comes in between (measured on Windows, 17 of 144; none once it had
      // printed). A person sees that it runs, too.
      assert.ok(await until(async () => /^has-42\s*$/m.test(await screen(w)), 15000), `the program says so\n${(await screen(w)).slice(-600)}`);
      await api(`/api/key/${S}/${w.index}`, { method: 'POST', body: { seq: 'C-c' } });
      assert.ok(await until(() => fg() === 'shell', 8000), `it has ended, not ${fg()}\n${(await screen(w)).slice(-600)}`);
      open.push(w);
    });
  }

  await t.test('the server restarts: the terminals, and where they are, stay', async () => {
    await stop();
    await start();
    for (const w of open) {
      const x = await until(async () => { const y = await at(w); return y && same(y.path, deep) && y; });
      assert.ok(x, `${w.id} after a restart: ${JSON.stringify(await at(w))}`);
      await type(w, 'cd ..');
      assert.ok(await until(async () => { const y = await at(w); return y && same(y.path, path.dirname(deep)); }), `${w.id} still answers`);
    }
  });
});
