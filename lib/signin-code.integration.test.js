'use strict';
// The code of a sign-in page, sent from the card (/api/paste with signinCode),
// with the real server.js and real terminals, on tmux and on upteld. The code
// sent here is also the name of a program on the PATH: whatever shell gets it
// runs it, and that leaves a mark.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { endTmux } = require('../scripts/lib/end-tmux');

const skip = process.platform !== 'linux' ? 'needs /proc' : spawnSync('tmux', ['-V']).status !== 0 ? 'needs tmux' : false;
const FAKE = path.join(__dirname, '..', 'e2e', 'fake-signin.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(40)) { const v = await fn(); if (v) return v; }
  return null;
}
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const CODE = `CANARY${crypto.randomBytes(6).toString('hex')}`;
const HASH = crypto.createHash('sha256').update(CODE).digest('hex').slice(0, 12);
const HOST = 'signin.fakecli.test';
const DASH = `-_${CODE}`; // (as random base64url may begin)
const ASK = 'Enter the code here: ';

const booted = [];
async function boot(engine) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-sic-')));
  for (const d of ['home', 't', 'u', 'a', 'h', 'bin']) fs.mkdirSync(path.join(dir, d));
  const port = await freePort(), ns = `sic-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const mark = path.join(dir, 'ran');
  fs.writeFileSync(path.join(dir, 'bin', CODE), `#!/bin/sh\necho x >> ${mark}\n`, { mode: 0o755 });
  // Stand-ins. An agent is known by the name of what runs.
  fs.writeFileSync(path.join(dir, 'bin', 'claude'), `#!${process.execPath}
const crypto=require('crypto'),o=process.stdout;process.stdin.setRawMode(true);
if(process.argv[2]==='signin')o.write('Use the URL below to\\r\\nhttps://claude.ai/oauth/authorize?x=1\\r\\n\\r\\n Paste code here if prompted\\r\\n >  \\r\\n\\r\\n esc to go back');
else o.write('Paste the code here:\\r\\n'+'─'.repeat(40)+'\\r\\n❯ \\r\\n'+'─'.repeat(40)+'\\r\\n'+({esc:'  esc to clear',todos:'  ctrl+t to hide todos',none:''}[process.argv[2]]??'  ? for shortcuts'));
let s='';process.stdin.on('data',(d)=>{s+=d;if(s.includes('\\x03'))process.exit(0);if(!/\\r/.test(s))return;o.write('\\r\\nGOT '+crypto.createHash('sha256').update(s.trim()).digest('hex').slice(0,12));s=''});`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'ask.sh'), `printf '${ASK}'\nread c\nprintf 'GOT %s\\n' "$(printf %s "$c" | sha256sum | cut -c1-12)"\n`);
  const env = {
    ...process.env, HOME: path.join(dir, 'home'), PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, TMUX_TMPDIR: path.join(dir, 't'), UPLOAD_DIR: path.join(dir, 'u'), UPTELIER_AGENT_SESSIONS_DIR: path.join(dir, 'a'),
    UPTELIER_ENGINE: engine, UPTELIER_HOST: '', UPTELIER_PORT: String(port), UPTELIER_SESSION_CWD: dir,
    UPTELIER_UPTELD_NS: ns, UPTELIER_UPTELD_SHELL: '/bin/sh', UPTELD_STATE_DIR: path.join(dir, 'h'), UPTELD_NO_AUTOSTART: '1',
    PUSH_ENABLED: '0', UPTELIER_STATUS_POLL_MS: '300', SHELL: '/bin/sh', TMUX_SESSIONS: 'claude-hub', PS1: '$ ', UPTELIER_TMUX_MIRROR: '0', PYTHONDONTWRITEBYTECODE: '1',
    UPTELIER_ALLOWED_HOSTS: '', UPTELIER_PUBLIC_URL: '', UPTELIER_REQUIRE_TS_USER: '', TTYD_PORT_RANGE_START: '7690', UPTELIER_TERM: 'native',
  };
  delete env.TMUX; delete env.TMUX_PANE; delete env.ENV; delete env.BASH_ENV;
  const srv = { engine, dir, env, mark, log: '', base: `http://127.0.0.1:${port}` };
  booted.push(srv);
  if (engine === 'native') {
    srv.daemon = spawn(process.execPath, [path.join(__dirname, 'upteld', 'upteld.js'), `--ns=${ns}`, `--state-dir=${path.join(dir, 'h')}`, `--parent-pid=${process.pid}`], { env, stdio: 'ignore' });
    const { connect } = require('./upteld/client');
    const c = await until(() => connect({ ns, stateDir: path.join(dir, 'h'), autostart: false }).catch(() => null));
    assert.ok(c, 'upteld came up');
    c.close();
  }
  srv.child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [srv.child.stdout, srv.child.stderr]) s.on('data', (d) => { srv.log += d; });
  srv.post = (p, body) => fetch(srv.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok(await until(() => fetch(srv.base + '/api/hostname').then((r) => r.ok, () => false), 15000), srv.log);
  return srv;
}
const ENGINES = { tmux: null, native: null };
test.before(async () => { if (!skip) [ENGINES.tmux, ENGINES.native] = await Promise.all([boot('tmux'), boot('native')]); });
test.after(async () => {
  for (const s of booted) {
    if (s.engine === 'tmux') endTmux(s.env);
    for (const p of [s.child, s.daemon]) {
      if (!p) continue;
      p.kill('SIGTERM');
      await until(() => p.exitCode !== null || p.signalCode, 4000);
    }
    fs.rmSync(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// A new window -> { i, uid, type(line), screen(), shows(re), send(body) }
async function open(srv) {
  const i = (await (await srv.post('/api/session/claude-hub', { tool: 'shell' })).json()).index;
  const w = { i, screen: async () => (await fetch(`${srv.base}/api/capture/claude-hub/${i}?scrollback=300`)).text() };
  w.uid = await until(async () => ((await (await fetch(srv.base + '/api/windows')).json()).find((x) => x.index === i) || {}).uid);
  assert.ok(w.uid, 'the window has a uid');
  w.type = (text) => srv.post(`/api/paste/claude-hub/${i}`, { text, submit: true });
  w.shows = async (re) => assert.ok(await until(async () => re.test(await w.screen())), `${re}\n${await w.screen()}`);
  w.key = (seq) => srv.post(`/api/key/claude-hub/${i}`, { seq });
  w.send = async (more = {}) => {
    const r = await srv.post(`/api/paste/claude-hub/${i}`, { text: CODE, submit: true, uid: w.uid, signinCode: true, host: HOST, ...more });
    const text = await r.text();
    assert.ok(!text.includes('CANARY'), text);
    const j = JSON.parse(text);
    return [r.status, j.code || j.ok];
  };
  // Refused, and nothing has come to the terminal.
  w.refuses = async (name, more, want = [409, 'NOT_ASKED']) => {
    const before = fs.existsSync(srv.mark);
    assert.deepStrictEqual(await w.send(more), want, `${name}\n${await w.screen()}`);
    await sleep(250);
    assert.ok(!(await w.screen()).includes('CANARY'), `${name}\n${await w.screen()}`);
    assert.strictEqual(fs.existsSync(srv.mark), before, name);
  };
  await w.shows(/\$/);
  return w;
}

for (const engine of ['tmux', 'native']) {
  const t = (name, fn) => test(`${engine}: ${name}`, { skip }, async () => { const srv = ENGINES[engine]; await fn(await open(srv), srv); });

  t('the program that asks has it', async (w, srv) => {
    const log = path.join(srv.dir, 'fake.log');
    await w.type(`node ${FAKE} code --log=${log}`);
    await w.shows(/displayed in your\s+browser:/);
    await w.refuses('not a code', { text: 'CANARY; reboot' }, [400, 'NOT_A_CODE']);
    await w.refuses('no window named', { uid: undefined }, [400, 'NO_WINDOW']);
    await w.refuses('another one', { uid: 'x' }, [409, 'OTHER_WINDOW']);
    assert.deepStrictEqual(await w.send(), [200, true]);
    // (The file is there a moment before its line is.)
    assert.ok(await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').endsWith('\n')));
    assert.strictEqual(JSON.parse(fs.readFileSync(log, 'utf8')).code, HASH);
    // It has ended: the shell is back, the question still on the screen.
    await w.shows(/Successfully logged in/);
    assert.deepStrictEqual(await w.send(), [409, 'NOT_ASKED']);
  });

  t('a shell with a prompt that nobody knows, right under the question', async (w, srv) => {
    await w.type("clear; PS1='λ '; echo 'Enter the code here:'");
    await w.shows(/here:\s+λ/);
    await w.refuses('the window\'s own shell');
    await w.type("clear; PS1=''; echo 'Enter the code here:'");
    await w.shows(/^\s*Enter the code here:\s*$/);
    await w.refuses('without any prompt');
    await w.type("clear; PS1='Enter the code here: '");
    await w.shows(/here: *\s*$/);
    await w.refuses('one that is the question');
    // What would happen: sent as before, it runs.
    await w.type(CODE);
    assert.ok(await until(() => fs.existsSync(srv.mark)), 'a shell runs it');
    fs.rmSync(srv.mark);
  });

  t('a shell in the shell, also in a terminal of its own', async (w) => {
    for (const [name, line] of [['bash', 'bash --norc --noprofile -i'], ['sh', 'sh'], ['a terminal of its own', "python3 -c 'import pty; pty.spawn([\"bash\",\"--norc\",\"--noprofile\"])'"]]) {
      await w.type(`clear; ${line}`);
      await w.shows(/[$#] *\s*$/);
      await sleep(300);
      await w.type("PS1='Enter the code here: '");
      await w.type('clear');
      await w.shows(/^\s*Enter the code here: *\s*$/);
      await w.refuses(name);
      await w.type('exit');
      await w.shows(/\$ *\s*$/);
    }
  });

  t('a shell under another name, or reading the terminal another way', async (w, srv) => {
    fs.rmSync(path.join(srv.dir, 'bin', 'rbash'), { force: true });
    fs.symlinkSync(fs.realpathSync(spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim()), path.join(srv.dir, 'bin', 'rbash'));
    const names = [['rbash', 'rbash --norc --noprofile'], ['exec -a', "bash -c 'exec -a myprog bash --norc --noprofile'"]];
    if (spawnSync('busybox', ['sh', '-c', 'exit 0']).status === 0) names.push(['busybox', 'busybox sh']);
    for (const [name, line] of names) {
      await w.type(`clear; ${line}`);
      await w.shows(/[$#] *\s*$/);
      await sleep(300);
      await w.type("PS1='Enter the code here: '");
      await w.shows(/\n *Enter the code here: *\s*$/);
      await w.refuses(name);
      await w.type('exit');
      await w.shows(/\$ *\s*$/);
    }
    for (const line of ['cat | bash', 'bash /dev/stdin', 'bash /dev/tty', 'bash /dev/fd/0']) {
      await w.type(`clear; printf '${ASK}'; ${line}`);
      await w.shows(/^\s*Enter the code here: *\s*$/);
      await sleep(300);
      await w.refuses(line);
      await w.key('C-c');
      await w.shows(/\$ *\s*$/);
    }
  });

  t('a code that begins with a dash; an installer that came through a pipe', async (w, srv) => {
    const hash = crypto.createHash('sha256').update(DASH).digest('hex').slice(0, 12);
    await w.type(`clear; bash ${path.join(srv.dir, 'ask.sh')}`);
    await w.shows(/here: *\s*$/);
    assert.deepStrictEqual(await w.send({ text: DASH }), [200, true]);
    await w.shows(new RegExp(`GOT ${hash}`));
    await w.type(`clear; echo 'bash ${path.join(srv.dir, 'ask.sh')} </dev/tty' | bash`);
    await w.shows(/^\s*Enter the code here: *\s*$/);
    await sleep(300);
    assert.deepStrictEqual(await w.send(), [200, true]);
    await w.shows(new RegExp(`GOT ${HASH}`));
    // One that asks by itself looks like a shell: refused, and it says what to do.
    await w.type(`clear; echo 'printf "${ASK}"; read c </dev/tty; echo "GOT \$c"' | bash`);
    await w.shows(/^\s*Enter the code here: *\s*$/);
    await sleep(300);
    const r = await srv.post(`/api/paste/claude-hub/${w.i}`, { text: CODE, submit: true, uid: w.uid, signinCode: true, host: HOST });
    const j = await r.json();
    assert.deepStrictEqual([r.status, j.code], [409, 'NOT_ASKED']);
    assert.match(j.error, /installer there still waits for the code, paste it in the terminal\.$/);
    await w.refuses('it asks by itself');
    await w.type('abcd');
    await w.shows(/GOT abcd/);
  });

  t('a script that asks is no shell', async (w, srv) => {
    await w.type(`clear; bash ${path.join(srv.dir, 'ask.sh')}`);
    await w.shows(/here: *\s*$/);
    assert.deepStrictEqual(await w.send(), [200, true]);
    await w.shows(new RegExp(`GOT ${HASH}`));
    // In a shell in a terminal of its own as well.
    await w.type("clear; python3 -c 'import pty; pty.spawn([\"bash\",\"--norc\",\"--noprofile\"])'");
    await w.shows(/[$#] *\s*$/);
    await sleep(300);
    await w.type(`clear; bash ${path.join(srv.dir, 'ask.sh')}`);
    await w.shows(/^\s*Enter the code here: *\s*$/);
    assert.deepStrictEqual(await w.send(), [200, true]);
    await w.shows(new RegExp(`GOT ${HASH}`));
    await w.type('exit');
  });

  t('a program that takes commands of its own', async (w) => {
    for (const [line, prompt] of [["python3 -q -c 'print(\"Enter the code here:\"); import code; code.interact(banner=\"\")'", />>> *\s*$/], [`node -e 'console.log("Enter the code here:"); require("repl").start()'`, /here:\s+> *\s*$/]]) {
      await w.type(`clear; ${line}`);
      await w.shows(prompt);
      await w.refuses(line);
      await w.key('C-d');
      await w.shows(/\$ *\s*$/);
    }
  });

  t('a file with the question in it, in a pager', async (w, srv) => {
    fs.writeFileSync(path.join(srv.dir, 'x.txt'), `${ASK}\nmore of it\n`);
    await w.type(`clear; tail -f ${path.join(srv.dir, 'x.txt')}`);
    await w.shows(/more of it/);
    await w.refuses('tail');
    await w.key('C-c');
  });

  t('an agent has the code of its own page only, and only where it asks', async (w) => {
    await w.type('clear; claude signin');
    await w.shows(/esc to go back/);
    await w.refuses('another page', {});
    await w.refuses('one that only looks like it', { host: 'claude.ai.evil.test' });
    await w.refuses('no page', { host: undefined });
    assert.deepStrictEqual(await w.send({ host: 'claude.ai' }), [200, true], await w.screen());
    await w.shows(new RegExp(`GOT ${HASH}`));
    await w.key('C-c');
    await w.shows(/\$ *\s*$/);
    await w.type('clear; claude');
    await w.shows(/for shortcuts/);
    await w.refuses('its message box', { host: 'claude.ai' });
    // Whatever is under it.
    for (const foot of ['none', 'esc', 'todos']) {
      await w.key('C-c');
      await w.shows(/\$ *\s*$/);
      await w.type(`clear; claude ${foot}`);
      await w.shows({ none: /❯\s+─{40}\s*$/, esc: /esc to clear/, todos: /hide todos/ }[foot]);
      await w.refuses(`its message box, ${foot}`, { host: 'claude.ai' });
      assert.doesNotMatch(await w.screen(), /GOT/);
    }
    await w.key('C-c');
  });

  t('two at once: one is sent', async (w, srv) => {
    await w.type(`clear; bash ${path.join(srv.dir, 'ask.sh')}`);
    await w.shows(/here: *\s*$/);
    const all = await Promise.all(Array.from({ length: 6 }, () => w.send()));
    assert.strictEqual(all.filter((r) => r[0] === 200).length, 1, JSON.stringify(all));
    await w.shows(/GOT/);
    await sleep(300);
    assert.ok(!fs.existsSync(srv.mark), 'and the shell has none');
  });
}

test('without signinCode nothing has changed', { skip }, async () => {
  const srv = ENGINES.tmux, w = await open(srv);
  for (const signinCode of [undefined, false]) {
    const r = await srv.post(`/api/paste/claude-hub/${w.i}`, { text: 'echo a "b" $((40+2))', submit: true, uid: w.uid, signinCode });
    assert.deepStrictEqual([r.status, await r.json()], [200, { ok: true }]);
  }
  await w.shows(/a b 42[\s\S]*a b 42/);
  assert.strictEqual((await srv.post(`/api/paste/claude-hub/${w.i}`, { text: 'x', uid: 'other' })).status, 409);
  // Anything that says yes in some way is taken for it.
  await w.refuses('a string', { signinCode: 'true' });
});

test('the code is in no log', { skip }, () => {
  for (const s of Object.values(ENGINES)) { assert.strictEqual(s.child.exitCode, null, s.log); assert.ok(!s.log.includes('CANARY')); }
});
