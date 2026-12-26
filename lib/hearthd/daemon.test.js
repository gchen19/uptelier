// The daemon's behaviour with real programs in its windows, in this process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Terminal } = require('@xterm/headless');
const { Hearthd, findProgram } = require('./daemon');
const { connect } = require('./client');
const P = require('./protocol');

const unix = process.platform === 'win32' ? { skip: 'Unix' } : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(25); }
}

// Short: a Mac's temp folder is 57 letters deep already, and a socket's path may
// have 100 (protocol.js).
const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hd-')));
const ns = `dtest-${process.pid}`;
const daemon = new Hearthd({ ns, stateDir });
let c;
const open = () => connect({ ns, stateDir, autostart: false });
const node = (code) => ({ session: 't', cmd: process.execPath, args: ['-e', code], cols: 40, rows: 10 });
const screen = async (t) => (await c.screen(t)).lines.join('\n');
// Prints what it reads, as hex.
const HEX = "process.stdin.setRawMode(true);process.stdin.on('data',d=>console.log('<'+d.toString('hex')+'>'));console.log('ready');";

test.before(async () => { await daemon.start(); c = await open(); });
test.after(async () => {
  c.close();
  await daemon.close();
  await fs.promises.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('a program that does not exist is an error, not a window that vanishes', unix, async () => {
  await assert.rejects(c.newWindow({ session: 't', cmd: '/no/such/shell' }), (e) => e.code === 'ENOCMD' && /\/no\/such\/shell/.test(e.message));
  await assert.rejects(c.newWindow({ session: 't', cmd: 'no-such-program-here' }), { code: 'ENOCMD' });
  await assert.rejects(c.newWindow({ session: 't', cmd: stateDir }), { code: 'ENOCMD' }, 'a folder is not a program');
  assert.deepStrictEqual(await c.ls(), []);
  assert.strictEqual(findProgram('sh', { cwd: '/', env: { PATH: '/nowhere:/bin' } }), '/bin/sh');
  assert.strictEqual(findProgram('./sh', { cwd: '/bin' }), './sh');
});

test('a missing $SHELL falls back to one that exists', unix, async () => {
  const was = process.env.SHELL;
  process.env.SHELL = '/no/such/shell';
  try {
    const r = await c.newWindow({ session: 'fb' });
    assert.match(r.window.cmd, /^\/bin\/(ba)?sh$/);
    await c.kill(r.target);
  } finally { if (was === undefined) delete process.env.SHELL; else process.env.SHELL = was; }
});

test('a program that ignores the hangup is killed all the same', unix, async () => {
  const r = await c.newWindow({ session: 't', cmd: '/bin/sh', args: ['-c', "trap '' HUP; echo ready; while :; do sleep 1; done"] });
  assert.ok(await waitFor(async () => /ready/.test(await screen(r.target))));
  assert.strictEqual((await c.kill(r.target)).exited, true);
  assert.deepStrictEqual(await c.ls(), []);
});

test('two terminals attached: a query is answered once, by the active one', async () => {
  const r = await c.newWindow(node(`${HEX}setTimeout(()=>process.stdout.write('\\x1b[c'),1500)`));
  const [a, b] = [await open(), await open()];
  for (const x of [a, b]) {
    const t = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    t.onData((d) => x.write(d));
    x.on('data', (d) => t.write(d));
    await x.attach(r.target, { cols: 40, rows: 10 });
  }
  assert.ok(await waitFor(async () => /<1b5b3f/.test(await screen(r.target))));
  await sleep(300);
  assert.strictEqual((await screen(r.target)).match(/<1b5b3f/g).length, 1, await screen(r.target));
  a.write('k');
  assert.ok(await waitFor(async () => /<6b>/.test(await screen(r.target))), 'typing is still anyone\'s');
  a.close(); b.close();
  await c.kill(r.target);
});

test('arrow keys follow the program\'s cursor key mode', async () => {
  const r = await c.newWindow(node(HEX));
  assert.ok(await waitFor(async () => /ready/.test(await screen(r.target))));
  await c.input(r.target, '\x1b[A', { appCursor: '\x1bOA' });
  assert.ok(await waitFor(async () => /<1b5b41>/.test(await screen(r.target))));
  await c.kill(r.target);
  const q = await c.newWindow(node(`process.stdout.write('\\x1b[?1h');${HEX}`));
  assert.ok(await waitFor(async () => /ready/.test(await screen(q.target))));
  await c.input(q.target, '\x1b[A', { appCursor: '\x1bOA' });
  assert.ok(await waitFor(async () => /<1b4f41>/.test(await screen(q.target))));
  await c.kill(q.target);
});

test('a number names an index, never a terminal called that', async () => {
  const r = await c.newWindow({ ...node('setInterval(()=>{},1e6)'), session: 'num', name: '1' });
  assert.strictEqual(r.target, 'num:0');
  await assert.rejects(c.input('num:1', 'x'), { code: 'ENOWIN' });
  await c.kill('num:0');
});

test('the socket is in the state folder, and comes back when it is removed', unix, async () => {
  const p = P.paths({ ns, stateDir });
  assert.strictEqual(path.dirname(p.pipe), stateDir);
  const r = await c.newWindow(node('setInterval(()=>{},1e6)'));
  fs.unlinkSync(p.pipe);
  await assert.rejects(open(), { code: 'ENOTRUNNING' });
  await daemon._checkSocket();
  const again = await open();
  assert.deepStrictEqual((await again.ls()).map((w) => w.target), [r.target], 'the same daemon');
  assert.strictEqual(fs.statSync(p.pipe).mode & 0o077, 0);
  assert.strictEqual((await c.ls()).length, 1, 'connections made before go on');
  again.close();
  await c.kill(r.target);
});

test('a state folder too deep for a socket gets a short path; a daemon at the old path is found', unix, async () => {
  const deep = path.join(stateDir, 'd'.repeat(90));
  const p = P.paths({ ns: 'deep', stateDir: deep });
  assert.match(p.pipe, /^\/tmp\/hearthd-\d+-[0-9a-f]{16}\.sock$/);
  const d = new Hearthd({ ns: 'deep', stateDir: deep });
  await d.start();
  (await connect({ ns: 'deep', stateDir: deep, autostart: false })).close();
  await d.close();

  const oldNs = `${ns}-old`;
  const old = new Hearthd({ ns: oldNs, stateDir });
  old.paths.pipe = P.legacyPipes(oldNs)[0];
  await old.start();
  const o = await connect({ ns: oldNs, stateDir, autostart: false });
  assert.strictEqual(o.server.ns, oldNs);
  o.close();
  // It has another state folder's token: for that folder nothing is running.
  await assert.rejects(connect({ ns: oldNs, stateDir: path.join(stateDir, 'other'), autostart: false }), { code: 'ENOTRUNNING' });
  await old.close();
});

test('an empty token file is replaced; the daemon refuses a weak token', async () => {
  const f = path.join(stateDir, 'x.token');
  fs.writeFileSync(f, '');
  const t = P.ensureToken(f);
  assert.match(t, /^[0-9a-f]{64}$/);
  assert.strictEqual(P.ensureToken(f), t);
  assert.deepStrictEqual(fs.readdirSync(stateDir).filter((n) => n.startsWith('x.token')), ['x.token']);
  fs.writeFileSync(P.paths({ ns: 'weak', stateDir }).token, 'abc');
  await assert.rejects(new Hearthd({ ns: 'weak', stateDir }).start(), { code: 'ETOKEN' });
});

test('attach and reattach at the same size: the cursor stays where it is', async () => {
  const r = await c.newWindow(node("process.stdin.setRawMode(true);process.stdout.write('| > hello\\r\\n'+'='.repeat(40)+'\\x1b[1;10H');process.stdin.pipe(process.stdout)"));
  assert.ok(await waitFor(async () => /=/.test(await screen(r.target))));
  const a = await open();
  const t = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  a.on('data', (d) => t.write(d));
  await a.attach(r.target, { cols: 40, rows: 10 });
  a.write('W');
  assert.ok(await waitFor(async () => /helloW/.test(await screen(r.target))));
  await waitFor(() => /W/.test(t.buffer.active.getLine(0).translateToString(true)));
  assert.strictEqual(t.buffer.active.getLine(0).translateToString(true), '| > helloW');
  a.close();
  await c.kill(r.target);
});

test('yield: the size goes to another client that has the window open, and back on typing', async () => {
  const r = await c.newWindow(node(HEX));
  const [desk, phone] = [await open(), await open()];
  const size = async () => { const w = (await c.ls()).find((x) => x.target === r.target); return `${w.cols}x${w.rows}`; };
  const is = (s) => waitFor(async () => (await size()) === s, 3000);
  await desk.attach(r.target, { cols: 120, rows: 30 });
  await phone.attach(r.target, { cols: 41, rows: 33 });
  assert.ok(await is('41x33'), await size());
  phone.yieldSize();
  assert.ok(await is('120x30'), await size());
  phone.resize(41, 18);
  await sleep(200);
  assert.strictEqual(await size(), '120x30', 'its size is only noted');
  phone.write('k');
  assert.ok(await is('41x18'), await size());
  desk.close();
  await sleep(200);
  phone.yieldSize(); // alone: there is nobody to give it to
  await sleep(200);
  assert.strictEqual(await size(), '41x18');
  phone.close();
  await c.kill(r.target);
});

test('redraw: the screen once more, to the one who asked, without taking the size', async () => {
  const r = await c.newWindow(node(`console.log('on the screen');${HEX}`));
  const [a, b] = [await open(), await open()];
  const got = { a: '', b: '' };
  a.on('data', (d) => { got.a += d.toString(); }); b.on('data', (d) => { got.b += d.toString(); });
  await a.attach(r.target, { cols: 60, rows: 12 });
  await b.attach(r.target, { cols: 50, rows: 11 });
  assert.ok(await waitFor(() => /ready/.test(got.a) && /ready/.test(got.b)));
  await sleep(200);
  got.a = got.b = '';
  a.redraw();
  assert.ok(await waitFor(() => /on the screen[\s\S]*ready/.test(got.a)), JSON.stringify(got.a));
  assert.strictEqual(got.b, '');
  const w = (await c.ls()).find((x) => x.target === r.target);
  assert.strictEqual(`${w.cols}x${w.rows}`, '50x11');
  a.close(); b.close();
  await c.kill(r.target);
});
