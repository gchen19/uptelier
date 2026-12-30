'use strict';
// lib/signin-records.js (#199): the record is read as if anybody had written it;
// how it reaches the relay and the card; and that nothing of it is there while
// UPTELIER_BROWSER_HOOK is off.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const R = require('./signin-records');
const { TmuxBackend } = require('./terminal-backend');
const NativeTermManager = require('./native-term');
const { SigninRelay } = require('./signin-relay');
const { Watch, fromUrl, SigninCard, GONE_MS } = require('../public/signin.js');
const D = require('../public/signin-detect.js');

const skip = process.platform === 'win32' ? 'not on Windows' : false;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-rec-')));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => { const d = path.join(root, String(++n)); fs.mkdirSync(path.join(d, 'browser'), { recursive: true, mode: 0o700 }); return d; };
const AWS = 'https://us-east-1.signin.aws.amazon.com/v1/authorize'; // a page the relay knows: it asks about none of these
const loop = (state = 'st-1', port = 34855, page = 'https://signin.fakecli.test/authorize') => `${page}?response_type=code&client_id=cli-1&state=${state}&redirect_uri=http%3A%2F%2F127.0.0.1%3A${port}%2Foauth%2Fcallback`;
const put = (dir, o, f = 'tmux_7.json', mode = 0o600) => { const p = path.join(dir, 'browser', f); fs.writeFileSync(p, typeof o === 'string' ? o : JSON.stringify({ url: loop(), ts: Date.now(), tty: 0, ...o }), { mode }); fs.chmodSync(p, mode); return p; };
const F = ['tmux_7.json'];

test('a good record, for ten minutes', { skip }, () => {
  const d = fresh();
  put(d, {});
  assert.strictEqual(R.read(d, F).url, loop());
  assert.strictEqual(R.read(d, ['tmux_8.json']), null, 'another window\'s');
  assert.strictEqual(R.read(d, []), null);
  assert.strictEqual(R.read(d, F, { now: Date.now() + R.TTL_MS + 1000 }), null);
  assert.strictEqual(R.read(d, F, { now: Date.now() - 60000 }), null, 'from the future');
  R.forget(d, F);
  assert.strictEqual(R.read(d, F), null);
});

test('whatever else lies there is no sign-in', { skip }, () => {
  const d = fresh();
  for (const [name, o] of Object.entries({
    http: { url: loop().replace('https', 'http') }, js: { url: 'javascript:alert(1)' }, data: { url: 'data:text/html,x' }, file: { url: 'file:///etc/passwd' },
    'no sign-in': { url: 'https://evil.test/' }, userinfo: { url: loop().replace('//', '//a@') }, bidi: { url: `${loop()}\u202e` }, newline: { url: `${loop()}\r\nX: 1` },
    twice: { url: `${loop()}&state=2` }, long: { url: loop('x'.repeat(9000)) }, number: { url: 5 }, list: { url: [loop()] }, object: { url: { toString: 1 } },
    'no time': { ts: null }, 'time as text': { ts: '1' }, empty: '', null: 'null', number2: '5', half: '{"url": "http', huge: JSON.stringify({ url: loop(), ts: Date.now(), x: 'y'.repeat(R.MAX_FILE) }),
    proto: '{"__proto__": {"url": "https://x"}}',
  })) { put(d, o); assert.strictEqual(R.read(d, F), null, name); }
});

test('no link, pipe or folder, nobody else\'s, none that others can read or write', { skip }, () => {
  const d = fresh(), at = path.join(d, 'browser', F[0]);
  const good = put(d, {}, 'tmux_9.json');
  fs.symlinkSync(good, at);
  assert.strictEqual(R.read(d, F), null);
  fs.unlinkSync(at);
  fs.mkdirSync(at);
  assert.strictEqual(R.read(d, F), null);
  fs.rmdirSync(at);
  if (spawnSync('mkfifo', ['-m', '600', at]).status === 0) { assert.strictEqual(R.read(d, F), null, 'and doesn\'t wait for it'); fs.unlinkSync(at); }
  for (const m of [0o644, 0o620, 0o602, 0o660]) { put(d, {}, F[0], m); assert.strictEqual(R.read(d, F), null, m.toString(8)); }
  put(d, {});
  assert.ok(R.read(d, F));
  assert.strictEqual(R.read(d, F, { me: process.getuid() + 1 }), null);
  // The folder is a link.
  const e = path.join(root, 'linked');
  fs.mkdirSync(e);
  fs.symlinkSync(path.join(d, 'browser'), path.join(e, 'browser'));
  assert.strictEqual(R.read(e, F), null);
  // A name that leads elsewhere.
  fs.copyFileSync(good, path.join(d, 'tmux_1.json'));
  for (const f of ['../tmux_1.json', '/etc/passwd', '..', 'x.json', 'tmux_7.json\0']) { assert.strictEqual(R.read(d, [f]), null, f); R.forget(d, [f]); }
  assert.ok(fs.existsSync(path.join(d, 'tmux_1.json')));
});

test('a tmux inside the window counts its panes from 0 too: the terminal tells', { skip }, () => {
  const d = fresh();
  put(d, { tty: (136 << 8) | 5 }); // pts/5
  assert.ok(R.read(d, F, { tty: '/dev/pts/5' }));
  assert.strictEqual(R.read(d, F, { tty: '/dev/pts/6' }), null);
  assert.ok(R.read(d, F), 'not known');
  put(d, { tty: 0 });
  assert.ok(R.read(d, F, { tty: '/dev/pts/6' }), 'started without one, as agents do');
});

test('a pane number is one in every tmux: its server decides, where the record says it', { skip }, () => {
  const d = fresh(), pts5 = (136 << 8) | 5;
  // Another tmux, by a program without a terminal: that said nothing before.
  put(d, { tty: 0, server: 200 });
  assert.strictEqual(R.read(d, F, { server: 100, tty: '/dev/pts/5' }), null);
  assert.ok(R.read(d, F, { server: 200, tty: '/dev/pts/5' }));
  // The same one, from a terminal inside the window (script, screen): it is ours.
  put(d, { tty: pts5, server: 100 });
  assert.ok(R.read(d, F, { server: 100, tty: '/dev/pts/6' }));
  assert.strictEqual(R.read(d, F, { server: 101, tty: '/dev/pts/5' }), null, 'and a tmux from before is not');
  // Not said, or nonsense: the terminal, as before.
  for (const server of [undefined, 0, -1, '100', null, 1.5]) {
    put(d, { tty: pts5, server });
    assert.ok(R.read(d, F, { server: 100, tty: '/dev/pts/5' }));
    assert.strictEqual(R.read(d, F, { server: 100, tty: '/dev/pts/6' }), null);
  }
  put(d, { tty: 0, server: 200 });
  assert.ok(R.read(d, F, {}), 'upteld has no server to compare');
});

test('Uptelier started from one of its own terminals finds the real $BROWSER', { skip }, async () => {
  const ours = '/x/uptelier-browser-open', before = '/x/hearthbay-browser-open';
  for (const [env, want] of [
    [{}, null], [{ BROWSER: 'firefox' }, 'firefox'], [{ BROWSER: 'firefox', UPTELIER_DESK_BROWSER: 'old' }, 'firefox'],
    [{ BROWSER: ours, UPTELIER_DESK_BROWSER: 'firefox:w3m %s' }, 'firefox:w3m %s'], [{ BROWSER: ours, UPTELIER_DESK_BROWSER: '' }, null], [{ BROWSER: ours }, null],
    [{ BROWSER: `${ours}:lynx`, UPTELIER_DESK_BROWSER: 'firefox' }, 'lynx'],
    // ... also one that was opened before the new names
    [{ BROWSER: before, HEARTHBAY_DESK_BROWSER: 'firefox' }, 'firefox'], [{ BROWSER: before, HEARTHBAY_DESK_BROWSER: '' }, null], [{ BROWSER: before }, null],
  ]) assert.strictEqual(await R.oldBrowser(async (n) => (n in env ? env[n] : null)), want, JSON.stringify(env));
});

test('old ones are swept up, and nothing else', { skip }, () => {
  const d = fresh();
  const old = (f) => { fs.utimesSync(f, 1, 1); return f; };
  const stay = [put(d, {}, 'tmux_1.json'), old(put(d, {}, 'notes.txt'))];
  const go = [old(put(d, {}, 'tmux_2.json')), old(put(d, {}, `hearthd~default~hub~1.json.${'a'.repeat(16)}.tmp`))];
  R.sweep(d);
  assert.deepStrictEqual([...stay, ...go].map((f) => fs.existsSync(f)), [true, true, false, false]);
  R.sweep(path.join(root, 'none'));
});

// --- set up --------------------------------------------------------------------

test('off by default: nothing is written, nothing said', { skip }, () => {
  const d = path.join(root, 'off');
  for (const v of [undefined, '', '0', 'true', ' 1x']) assert.strictEqual(R.setUp({ UPTELIER_AGENT_SESSIONS_DIR: d, ...(v === undefined ? {} : { UPTELIER_BROWSER_HOOK: v }) }), null);
  assert.ok(!fs.existsSync(d));
});

test('not on Windows, and not under a path that $BROWSER can\'t name', { skip }, () => {
  const d = path.join(root, 'win');
  assert.match(R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: d }, { platform: 'win32' }).why, /Windows/);
  for (const bad of ['a b', 'a:b', 'a%sb', 'a*b', 'a"b', 'a\nb']) assert.match(R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: path.join(root, bad) }).why, /can't name/, bad);
  assert.match(R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: 'relative' }).why, /can't name/);
  // Quotes and spaces in the path of node or of this checkout are fine.
  const w = R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: d }, { node: '/x/it\'s $(id)/node' });
  assert.strictEqual(spawnSync('sh', ['-n', w.file]).status, 0);
  assert.match(fs.readFileSync(w.file, 'utf8'), /^node='\/x\/it'\\''s \$\(id\)\/node'$/m);
  assert.deepStrictEqual(R.envFor(w, `firefox:${w.file}:lynx`), { BROWSER: w.file, UPTELIER_DESK_BROWSER: 'firefox:lynx' });
  assert.deepStrictEqual(R.envFor(w, null), { BROWSER: w.file, UPTELIER_DESK_BROWSER: '' });
});

// --- tmux ------------------------------------------------------------------------

function fakeTmux(answer = () => '') {
  const be = new TmuxBackend(), calls = [];
  be._exec = (args, cb) => { calls.push(args); let out, err = null; try { out = answer(args); } catch (e) { err = e; } setImmediate(() => cb && cb(err, out || '3|%9')); };
  return { be, calls };
}

test('without more variables tmux is asked exactly what it was', { skip }, async () => {
  const SH = { cmd: '/bin/sh', args: [] };
  for (const env of [undefined, {}]) {
    const { be, calls } = fakeTmux();
    await be.newWindow('hub', { name: 'n', cwd: '/x', shell: SH, ...(env ? { env } : {}) });
    await be.newSession('hub', { name: 'n', cwd: '/x', ...(env ? { env } : {}) });
    const end = [';', 'set-option', '-t', '=hub:', 'renumber-windows', 'off'];
    assert.deepStrictEqual(calls, [
      ['new-window', '-t', '=hub:', '-n', 'n', '-P', '-F', '#{window_index}|#{pane_id}', '-c', '/x', '/bin/sh', ...end],
      ['new-session', '-d', '-s', 'hub', '-n', 'n', '-P', '-F', '#{window_index}|#{pane_id}', '-c', '/x', ...end],
    ]);
  }
});

test('a tmux that knows no -e still opens the terminal', { skip }, async () => {
  for (const says of ['new-window: unknown option -- e', 'command new-window: unknown flag -e', 'usage: new-window [-adk]']) {
    const { be, calls } = fakeTmux((a) => { if (a.includes('-e')) throw new Error(`Command failed: tmux\n${says}`); });
    assert.deepStrictEqual(await be.newWindow('hub', { env: { A: '1' } }), { index: 3, paneId: '%9' });
    assert.deepStrictEqual(calls.map((a) => a.includes('-e')), [true, false]);
  }
  const { be, calls } = fakeTmux(() => { throw new Error('create window failed: no space for new pane'); });
  await assert.rejects(be.newWindow('hub', { env: { A: '1' } }));
  assert.strictEqual(calls.length, 1, 'any other failure is one');
});

// --- the page that has the window open ---------------------------------------------

test('told with what the page hears anyway; off, that is what it was', { skip }, async () => {
  const facts = { alt: false, copyMode: false, uid: 'u1', command: 'aws' };
  const run = async (opened) => {
    const said = [], on = {};
    const m = new NativeTermManager({
      backend: { spawnAttach: () => ({ onData() {}, onExit() {}, resize() {}, kill() {}, write() {}, paneFacts: async () => facts }) }, ...(opened ? { opened } : {}),
    });
    const ws = { OPEN: 1, readyState: 1, on: (e, f) => { on[e] = f; }, send: (d, o) => { if (o && o.binary) said.push(JSON.parse(d)); }, close() {} };
    m.attach(ws, 'hub', 0, { ctl: true });
    for (let i = 0; i < 100 && !said.some((x) => x.type === 'pane'); i++) await new Promise((r) => setTimeout(r, 20));
    m.killAll();
    on.close(1000);
    return said.find((x) => x.type === 'pane');
  };
  const plain = { type: 'pane', alt: false, fg: 'program', cmd: 'aws', agent: null, start: null, noEcho: null, copyMode: false, uid: 'u1' };
  assert.deepStrictEqual(await run(), plain);
  assert.deepStrictEqual(await run(async () => null), plain);
  assert.deepStrictEqual(await run(async () => { throw new Error('x'); }), plain);
  assert.deepStrictEqual(await run(async (s, i, f) => (s === 'hub' && i === 0 && f === facts ? loop() : null)), { ...plain, opened: loop() });
});

// --- the relay ------------------------------------------------------------------------

test('passed on by the record alone, under every rule there is for the text', { skip }, async (t) => {
  const hits = [];
  const srv = http.createServer((q, r) => { hits.push(q.url); r.end('ok'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { port } = srv.address();
  const rec = D.parseSignin(loop('st-9', port, AWS));
  const make = (over = {}) => new SigninRelay({
    facts: async () => ({ uid: 'u1', pid: 1 }), capture: async () => 'a web browser has been opened\n', cols: async () => 80, ownPort: () => false,
    opened: async () => rec, whose: async (_p, hosts) => ({ who: 'ours', hosts, inodes: ['1'] }), ...over,
  });
  const back = (state = 'st-9', p = port) => `http://127.0.0.1:${p}/oauth/callback?code=c1&state=${state}`;
  const pass = (r, text, more = {}) => r.pass({ session: 'hub', index: 0, uid: 'u1', text, ...more }).then((x) => x.body.code || x.body.ok);
  const r = make();
  assert.strictEqual(await pass(r, back('other')), 'OTHER_STATE');
  assert.strictEqual(await pass(r, back('st-9', port + 1)), 'OTHER_PORT');
  assert.strictEqual(await pass(r, back(), { uid: 'u2' }), 'OTHER_WINDOW');
  assert.strictEqual(await pass(make({ whose: async () => ({ who: 'other' }) }), back(), { confirmPort: port }), 'NOT_THIS_TERMINAL');
  assert.strictEqual(await pass(make({ whose: async () => ({ who: 'unknown' }) }), back()), 'CONFIRM');
  assert.strictEqual(await pass(make({ ownPort: (p) => p === port }), back()), 'OWN_PORT');
  assert.strictEqual(await pass(make({ opened: async () => null }), back()), 'NO_SIGNIN');
  assert.strictEqual(await pass(make({ opened: async () => { throw new Error('x'); } }), back()), 'NO_SIGNIN');
  assert.deepStrictEqual(hits, []);
  assert.strictEqual(await pass(r, back()), true);
  assert.strictEqual(await pass(r, back()), 'USED');
  // Printed as well: still once, whichever of the two it is found by.
  const both = make({ capture: async () => `${loop('st-9', port, AWS)}\n`, cols: async () => 400 });
  assert.strictEqual(await pass(both, back()), true);
  both.opened = async () => null;
  assert.strictEqual(await pass(both, back()), 'USED');
  assert.strictEqual(hits.length, 2);
});

test('the record alone, from a page nobody knows: what listens is named first', { skip }, async () => {
  const hits = [], rec = (page) => D.parseSignin(loop('st-9', 40001, page)), back = 'http://127.0.0.1:40001/oauth/callback?code=c1&state=st-9';
  const make = (opened, text = 'x') => new SigninRelay({
    facts: async () => ({ uid: 'u1', pid: 1 }), capture: async () => text, cols: async () => 400, ownPort: () => false, opened: async () => opened,
    whose: async (_p, hosts) => ({ who: 'ours', hosts, inodes: ['1'], pids: [5] }), nameOf: async () => 'node', connect: () => { hits.push(1); throw new Error('no'); },
  });
  const pass = async (r) => (await r.pass({ session: 'h', index: 0, uid: 'u1', text: back })).body.code;
  assert.strictEqual(await pass(make(rec())), 'CONFIRM');
  // Printed for a known page and given for another, or the other way round.
  assert.strictEqual(await pass(make(rec(), `${loop('st-9', 40001, AWS)}\n`)), 'CONFIRM');
  assert.strictEqual(await pass(make(rec(AWS), `${loop('st-9', 40001)}\n`)), 'CONFIRM');
  // One without a state, in either of them.
  const bare = D.parseSignin(loop('x', 40001, AWS).replace('&state=x', ''));
  assert.strictEqual(await pass(make(bare, `${loop('st-9', 40001, AWS)}\n`)), 'NO_STATE');
  assert.strictEqual(await pass(make(rec(AWS), `${bare.url}\n`)), 'NO_STATE');
  assert.deepStrictEqual(hits, []);
});

// --- the card -----------------------------------------------------------------------------

const CLAUDE_SHOWN = 'https://claude.ai/oauth/authorize?code=true&client_id=c1&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=printed';
const CLAUDE_GIVEN = 'https://claude.com/cai/oauth/authorize?code=true&client_id=c1&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A40001%2Fcallback&state=given';
const see = (w, lines, opened, more = {}) => w.step({
  found: D.findSignin(lines, 400), opened: opened && fromUrl(opened), uid: 'w1', rows: 40, now: 0, busy: false,
  over: ({ url }) => D.isOver(lines, 400, { atPrompt: more.atPrompt, url }), ...more,
});

test('the card comes without the address on the screen, and goes with the program', () => {
  const w = new Watch();
  const s = see(w, ['A web browser has been opened.'], loop());
  assert.deepStrictEqual([s.signin.url, s.uid], [loop(), 'w1']);
  assert.ok(see(w, ['...'], loop(), { now: 9e6 }), 'as long as it waits');
  assert.ok(see(w, ['...'], null, { now: 9e6 }), 'a moment without is nothing');
  assert.strictEqual(see(w, ['...'], null, { now: 9e6 + GONE_MS }), null);
  see(w, ['...'], loop());
  assert.ok(see(w, ['...'], null, { now: 1, busy: true, rows: 10 }));
  assert.strictEqual(see(w, ['...'], null, { now: 1 + GONE_MS, busy: true, rows: 10 }), null, 'nor does a field in use keep it');
  see(w, ['...'], loop());
  assert.strictEqual(see(w, ['$ '], loop(), { atPrompt: true }), null);
  assert.strictEqual(see(w, ['an agent goes on'], loop()), null, 'over is over, also when the line has scrolled away');
  assert.strictEqual(see(w, ['x'], loop('st-2')).signin.state, 'st-2', 'the next one is news');
  assert.strictEqual(see(w, ['x'], loop('st-2'), { uid: null }), null);
});

test('dismissed it stays away; in another window it is another one', () => {
  const w = new Watch();
  see(w, ['x'], loop());
  w.dismiss();
  assert.strictEqual(see(w, ['x'], loop()), null);
  assert.ok(see(w, ['x'], loop(), { uid: 'w2' }));
  assert.strictEqual(see(w, ['x'], null, { uid: 'w1', busy: true }), null, 'nor does it stay for the other window');
});

test('Claude prints one address and opens another: one card, all of it from one of them', () => {
  const lines = ['Browser didn\'t open? Use the url below to sign in', '', CLAUDE_SHOWN, '', 'Paste code here if prompted >'];
  const w = new Watch();
  const s = see(w, lines, CLAUDE_GIVEN);
  assert.deepStrictEqual([s.signin.url, s.signin.kind, s.signin.callback], [D.parseSignin(CLAUDE_SHOWN).url, 'code', null]);
  // It draws anew: no change to the other one meanwhile.
  assert.strictEqual(see(w, ['half a frame'], CLAUDE_GIVEN, { now: 1000 }).signin.state, 'printed');
  assert.strictEqual(see(w, lines, CLAUDE_GIVEN, { now: 1100 }).signin.state, 'printed');
  w.dismiss();
  assert.strictEqual(see(w, lines, CLAUDE_GIVEN), null);
  assert.strictEqual(see(w, ['no address now'], CLAUDE_GIVEN), null, 'dismissed with it');
  const other = see(new Watch(), ['Opening the browser...'], CLAUDE_GIVEN);
  assert.deepStrictEqual([other.signin.host, other.signin.state, other.signin.callback.port], ['claude.com', 'given', 40001]);
});

test('the same sign-in: the address as the program gave it', () => {
  const cut = loop('same').replace('client_id=cli-1&', '');
  const s = see(new Watch(), ['$ x login', cut, 'Waiting...'], loop('same'));
  assert.strictEqual(s.signin.url, loop('same'));
});

test('a device page only with its code; a page that shows a code only where one is asked for', () => {
  assert.strictEqual(fromUrl('https://github.com/login/device'), null, 'the code is on the screen');
  assert.strictEqual(fromUrl('https://x.awsapps.com/start/#/device?user_code=ABCD-EFGH').deviceCode, 'ABCD-EFGH');
  for (const u of ['javascript:alert(1)', 'http://a.test/?response_type=code&client_id=x', '', null, 5, {}]) assert.strictEqual(fromUrl(u), null);
  const shown = [];
  const node = () => ({ hidden: true, value: '', dataset: {}, style: {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelectorAll: () => [] });
  const el = { ...node(), ownerDocument: { activeElement: null }, querySelectorAll: () => ['host', 'code', 'warn', 'open', 'copy', 'note', 'form', 'field', 'send', 'say', 'confirm', 'yes', 'no', 'command', 'name', 'close'].map((k) => ({ ...node(), dataset: { si: k } })) };
  let lines = ['Look at your browser'], opened = 'https://signin.fakecli.test/a?response_type=code&client_id=c&redirect_uri=https%3A%2F%2Fsignin.fakecli.test%2Fok&state=s';
  const card = new SigninCard(el, { window: () => ({ session: 'h', index: 0, uid: 'u' }), screen: () => ({ lines, cols: 200, rows: 24, atPrompt: false, full: () => false }), opened: () => opened, place() {}, at: {} });
  card.look();
  shown.push(card.now);
  lines = ['Enter the code shown there: '];
  card.look();
  shown.push(card.now && card.now.signin.kind);
  opened = null;
  card.reset();
  assert.deepStrictEqual(shown, [null, 'code']);
});
