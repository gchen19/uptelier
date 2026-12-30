'use strict';
// scripts/hooks/browser-open.js, the $BROWSER of UPTELIER_BROWSER_HOOK=1 (#199):
// what it writes down, and that the browser of the desk opens as before. That one
// is a stand-in here: no DISPLAY, and a PATH without any real browser.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const R = require('./signin-records');
const { openers, withoutUs, words } = require('../scripts/hooks/browser-open.js');

// On a Mac the hook ends at /usr/bin/open, whatever PATH says: the made-up pages
// would open in the browser of whoever runs this. So there only with that blocked:
//   sandbox-exec -p '(version 1)(allow default)(deny process-exec* (literal "/usr/bin/open"))' node --test lib/signin-browser.test.js
const MAC = process.platform === 'darwin';
const canOpen = (() => { try { fs.accessSync('/usr/bin/open', fs.constants.X_OK); return true; } catch (_) { return false; } })();
const skip = process.platform === 'win32' ? 'not on Windows' : MAC && canOpen ? 'would open pages in the browser of this Mac' : false;
const HOOK = path.join(__dirname, '..', 'scripts', 'hooks', 'browser-open.js');
const has = (cmd) => !skip && spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000) { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(30)) { const v = await fn(); if (v) return v; } return null; }
const mode = (f) => fs.statSync(f).mode & 0o777;

const loop = (state = 'st-1') => `https://signin.fakecli.test/authorize?response_type=code&client_id=cli-1&state=${state}&redirect_uri=http%3A%2F%2F127.0.0.1%3A34855%2Fcb&x=a%20b;c'd$(id)\`id\`&y=1`;

const root = skip ? null : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-brw-')));
test.after(() => { if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

// A home with a stand-in for each browser named in `fakes`: name -> sh commands
// after it has written its arguments and what it finds in $BROWSER.
let n = 0;
function desk(fakes = { firefox: '' }, more = {}) {
  const dir = path.join(root, String(++n)), bin = path.join(dir, 'bin'), log = path.join(dir, 'log');
  fs.mkdirSync(bin, { recursive: true });
  for (const p of ['sh', 'sed', 'grep', 'egrep', 'which', 'id', 'cat', 'printf', 'sleep', 'uname', 'tr', 'cut', 'head', 'env', 'dirname', 'basename', 'readlink']) {
    const real = ['/usr/bin', '/bin'].map((d) => path.join(d, p)).find((f) => fs.existsSync(f));
    if (real) fs.symlinkSync(real, path.join(bin, p));
  }
  for (const [name, then] of Object.entries(fakes)) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n{ printf '%s\\n' '${name}' "BROWSER=\${BROWSER-unset}" "OURS=\${UPTELIER_DESK_BROWSER-unset}"; for a in "$@"; do printf '<%s>\\n' "$a"; done; } >> '${log}'\n${then}\n`, { mode: 0o755 });
  }
  const env = { PATH: bin, HOME: dir, UPTELIER_AGENT_SESSIONS_DIR: path.join(dir, 'a'), TMUX_PANE: '%7', UPTELIER_DESK_BROWSER: '', TERM: 'dumb', ...more };
  const w = R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: env.UPTELIER_AGENT_SESSIONS_DIR });
  assert.ok(w.file, w.why);
  env.BROWSER = w.file;
  const file = path.join(env.UPTELIER_AGENT_SESSIONS_DIR, 'browser', 'tmux_7.json');
  return {
    dir, bin, env, file, cmd: w.file,
    log: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
    rec: () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).url : null),
    run: (args, e = {}) => { const t0 = Date.now(); const r = spawnSync(w.file, args, { env: { ...env, ...e }, encoding: 'utf8', timeout: 20000 }); return { ...r, ms: Date.now() - t0 }; },
  };
}
const quiet = (r, what) => assert.deepStrictEqual([r.status, r.stdout, r.stderr], [0, '', ''], what);
// ... and no browser was started: the program has to hear that, or it no longer
// shows the address itself. (It was always 0 before.)
const none = (r, what) => assert.deepStrictEqual([r.status, r.stdout, r.stderr], [1, '', ''], what);

test('the sign-in is written down, whole and for this user only', { skip }, () => {
  const d = desk();
  none(d.run([loop()]));
  assert.strictEqual(d.rec(), loop());
  assert.deepStrictEqual([mode(d.file), mode(path.dirname(d.file)), mode(d.cmd)], [0o600, 0o700, 0o700]);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(d.file)), ['tmux_7.json'], 'nothing left over');
  assert.deepStrictEqual(d.log(), [], 'no $BROWSER, no display: none was there to open');
  none(d.run([loop('st-2')]));
  assert.strictEqual(d.rec(), loop('st-2'), 'the last one counts');
  assert.strictEqual(R.read(d.env.UPTELIER_AGENT_SESSIONS_DIR, ['tmux_7.json']).state, 'st-2');
});

test('nothing but a sign-in is written down', { skip }, () => {
  const d = desk();
  for (const a of [[], [''], ['x'], ['http://127.0.0.1:8888/?token=SECRET'], ['https://example.net/reset?token=SECRET'], ['file:///etc/passwd'], ['javascript:alert(1)'], [loop().replace('https', 'http')],
    [loop().replace('https://', 'https://me@')], [`${loop()}\n`], [`${loop()}\u202e`], [loop('x'.repeat(9000))], ['--help'], ['--dir=/tmp', '--', 'x']]) {
    none(d.run(a), String(a).slice(0, 60));
    assert.strictEqual(d.rec(), null, String(a).slice(0, 60));
  }
});

test('the window\'s name can\'t lead out of the folder; without one, nothing', { skip }, () => {
  const d = desk({});
  const names = () => fs.existsSync(path.dirname(d.file)) ? fs.readdirSync(path.dirname(d.file)).sort() : [];
  for (const e of [{ TMUX_PANE: '%../../x' }, { TMUX_PANE: '' }, { TMUX_PANE: '7' }, { TMUX_PANE: '', UPTEL_WINDOW: '../../x:1' }, { TMUX_PANE: '', UPTEL_WINDOW: 'a/b:1' }, { TMUX_PANE: '', UPTEL_WINDOW: 'hub:-1' }]) none(d.run([loop()], e));
  assert.deepStrictEqual(names(), []);
  none(d.run([loop()], { UPTEL_WINDOW: 'hub:3', UPTELD_NS: 'dev' }));
  none(d.run([loop()], { UPTEL_WINDOW: 'hub:3', UPTELD_NS: '../x' }));
  assert.deepStrictEqual(names(), ['hearthd_hub_3.json', 'hearthd~dev~hub~3.json']);
  assert.deepStrictEqual(fs.readdirSync(d.dir).sort(), ['a', 'bin']);
});

test('no link is written through, neither the file\'s nor the folder\'s', { skip }, () => {
  const d = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
  const victim = path.join(d.dir, 'victim');
  fs.writeFileSync(victim, 'mine');
  fs.mkdirSync(path.dirname(d.file), { recursive: true, mode: 0o755 });
  fs.symlinkSync(victim, d.file);
  quiet(d.run([loop()]));
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'mine');
  assert.ok(fs.lstatSync(d.file).isFile());
  assert.strictEqual(mode(path.dirname(d.file)), 0o700, 'a folder others could read is closed');
  // The folder itself.
  const e = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
  const other = path.join(e.dir, 'other');
  fs.mkdirSync(other);
  fs.mkdirSync(e.env.UPTELIER_AGENT_SESSIONS_DIR, { recursive: true });
  fs.symlinkSync(other, path.dirname(e.file));
  quiet(e.run([loop()]));
  assert.deepStrictEqual(fs.readdirSync(other), []);
  assert.deepStrictEqual(e.log().length, 4, 'and the browser opened all the same');
});

test('a folder that can\'t be written to, a home that is none: the browser opens', { skip }, () => {
  const d = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
  fs.writeFileSync(path.dirname(d.file), 'a file');
  quiet(d.run([loop()]));
  assert.strictEqual(d.log().pop(), `<${loop()}>`);
});

test('the browser of the desk gets the very same address, and its own $BROWSER back', { skip }, () => {
  const d = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
  quiet(d.run([loop()]));
  assert.deepStrictEqual(d.log(), ['firefox', 'BROWSER=firefox', 'OURS=unset', `<${loop()}>`]);
  // Not a sign-in: opens too, as it is.
  const e = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
  for (const a of ['file:///tmp/cov/index.html', 'http://localhost:8888/?token=x', '/tmp/a b.html', '--version']) quiet(e.run([a]));
  assert.deepStrictEqual(e.log().filter((l) => l.startsWith('<')), ['<file:///tmp/cov/index.html>', '<http://localhost:8888/?token=x>', '</tmp/a b.html>', '<--version>']);
});

test('$BROWSER may be a list, have options, quotes and %s', { skip }, () => {
  const u = loop();
  for (const [value, want] of [
    ['nope:firefox', ['firefox', `<${u}>`]],
    ['fails:firefox', ['fails', `<${u}>`, 'firefox', `<${u}>`]],
    ['firefox:fails', ['firefox', `<${u}>`]],
    ['firefox --new-tab', ['firefox', '<--new-tab>', `<${u}>`]],
    ['firefox --url=%s -x', ['firefox', `<--url=${u}>`, '<-x>']],
    ['firefox -P "my profile" \'%s\'', ['firefox', '<-P>', '<my profile>', `<${u}>`]],
    ['firefox %s &', ['firefox', `<${u}>`]],
    [' :: firefox :', ['firefox', `<${u}>`]],
    ['firefox;id', []], ['$(firefox)', []], ['"', []], ['firefox\n', ['firefox', `<${u}>`]],
  ]) {
    const d = desk({ firefox: '', fails: 'exit 3' }, { UPTELIER_DESK_BROWSER: value });
    (want.length ? quiet : none)(d.run([u]), value);
    assert.deepStrictEqual(d.log().filter((l) => !/^(?:BROWSER|OURS)=/.test(l)), want, value);
  }
  const d = desk({ 'My Browser': '' });
  quiet(d.run([u], { UPTELIER_DESK_BROWSER: path.join(d.bin, 'My Browser') }));
  assert.strictEqual(d.log()[0], 'My Browser');
});

test('without $BROWSER: the system\'s opener where there is a display, else none', { skip }, () => {
  const u = loop();
  const of = (env, platform) => openers([u], { PATH: d.bin, UPTELIER_DESK_BROWSER: '', ...env }, platform).map((o) => path.basename(o.cmd));
  const d = desk({ 'xdg-open': '', firefox: '', w3m: '' });
  assert.deepStrictEqual(of({}, 'linux'), []);
  assert.deepStrictEqual(of({ DISPLAY: ':0' }, 'linux'), ['xdg-open']);
  assert.deepStrictEqual(of({ WAYLAND_DISPLAY: 'w' }, 'linux'), ['xdg-open']);
  assert.deepStrictEqual(of({ DISPLAY: ':0', UPTELIER_DESK_BROWSER: 'firefox' }, 'linux'), ['firefox', 'xdg-open'], 'the second only when the first fails');
  if (MAC) return; // it takes open, not xdg-open
  quiet(d.run([u], { DISPLAY: ':99' }));
  assert.deepStrictEqual(d.log(), ['xdg-open', 'BROWSER=unset', 'OURS=unset', `<${u}>`]);
});

test('on a Mac: the system\'s opener, always and last', { skip: !(MAC && canOpen) && 'needs a Mac that may open pages' }, () => {
  // (Only what would be started: nothing is.)
  const of = (list) => openers([loop()], { PATH: '/usr/bin:/bin', UPTELIER_DESK_BROWSER: list }, 'darwin').map((o) => o.cmd);
  assert.deepStrictEqual(of(''), ['/usr/bin/open']);
  assert.deepStrictEqual(of('true'), ['/usr/bin/true', '/usr/bin/open']);
});

test('it never ends up in itself', { skip }, () => {
  for (const list of [(c) => c, (c) => `${c}:firefox`, (c) => `firefox:${c} %s`, () => `${HOOK}:firefox`, (c) => `"${c}"`]) {
    const d = desk({ firefox: '' });
    const r = d.run([loop()], { UPTELIER_DESK_BROWSER: list(d.cmd) });
    (d.log().length ? quiet : none)(r);
    assert.ok(d.log().length <= 4);
    assert.ok(!d.log().some((l) => l.includes('uptelier-browser-open')), String(list));
  }
  // Through somebody else: a script that opens whatever $BROWSER is, ours included.
  const d = desk({});
  const count = path.join(d.dir, 'count');
  fs.writeFileSync(path.join(d.bin, 'wrap'), `#!/bin/sh\necho x >> '${count}'\nBROWSER='${d.cmd}' exec '${d.cmd}' "$@"\n`, { mode: 0o755 });
  none(d.run([loop()], { UPTELIER_DESK_BROWSER: 'wrap' }));
  assert.strictEqual(fs.readFileSync(count, 'utf8'), 'x\n');
  assert.strictEqual(withoutUs(`a:/x/uptelier-browser-open:/x/hearthbay-browser-open -x:b %s`), 'a:b %s');
  assert.deepStrictEqual(words(`a 'b c' "d \\"e" f\\ g`), ['a', 'b c', 'd "e', 'f g']);
});

test('soon done, whatever the browser does, and none of its pipes held open', { skip }, async () => {
  const d = desk({ slow: 'echo NOISE; sleep 4' }, { UPTELIER_DESK_BROWSER: 'slow' });
  const r = d.run([loop()]); // (spawnSync waits for the pipes to close)
  quiet(r);
  assert.ok(r.ms < 2500, `${r.ms} ms`);
  const f = desk({ fails: 'sleep 0.6; exit 1' }, { UPTELIER_DESK_BROWSER: Array(12).fill('fails').join(':') });
  const r2 = f.run([loop()]);
  none(r2);
  assert.ok(r2.ms < 4500, `${r2.ms} ms`);
  // A browser that needs a terminal is not started where there is none.
  const t = desk({ w3m: '' }, { UPTELIER_DESK_BROWSER: 'w3m' });
  none(t.run([loop()]));
  assert.deepStrictEqual(t.log(), []);
});

test('in the terminal, w3m has it to itself until it ends', { skip: skip || !has('python3') && 'needs python3' }, async () => {
  const d = desk({ w3m: 'if [ -t 0 ] && [ -t 1 ]; then echo HAS-TTY; sleep 1.2; echo W3M-ENDS; fi' }, { UPTELIER_DESK_BROWSER: 'w3m' });
  const py = spawn('/usr/bin/env', ['python3', '-c', 'import pty,sys; pty.spawn(sys.argv[1:])', '/bin/sh', '-c', `'${d.cmd}' '${loop().replace(/'/g, "'\\''")}'; echo BACK=$?`], { env: { ...process.env, ...d.env, PATH: `${d.bin}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  py.stdout.on('data', (c) => { out += c; });
  assert.ok(await until(() => /BACK=0/.test(out)), out);
  assert.match(out, /HAS-TTY\s+W3M-ENDS\s+BACK=0/);
});

test('NODE_OPTIONS of the terminal is not for this one, and the browser gets it back', { skip }, () => {
  const seen = (d) => fs.readFileSync(path.join(d.dir, 'opts'), 'utf8');
  for (const v of ['--require ./not-here.js', '--inspect=0', '', undefined, `it's "\$(id)" *`]) {
    const d = desk({}, { UPTELIER_DESK_BROWSER: 'shows', UPTELIER_NODE_OPTIONS: 'stale' });
    fs.writeFileSync(path.join(d.bin, 'shows'), `#!/bin/sh\nprintf '%s' "\${NODE_OPTIONS-unset}/\${UPTELIER_NODE_OPTIONS-unset}" > '${d.dir}/opts'\n`, { mode: 0o755 });
    quiet(d.run([loop()], v === undefined ? {} : { NODE_OPTIONS: v }), v);
    assert.strictEqual(d.rec(), loop(), v);
    assert.strictEqual(seen(d), `${v === undefined ? 'unset' : v}/unset`);
  }
});

test('node is gone, or can\'t run: the browser opens all the same', { skip: skip || MAC && 'a Mac always has one to open' }, async () => {
  const u = loop();
  const run = (value, fakes, how = 'gone', more = {}) => {
    const d = desk(fakes, { UPTELIER_DESK_BROWSER: value, NODE_OPTIONS: '--x', ...more });
    const bad = path.join(d.dir, 'node');
    if (how !== 'gone') fs.writeFileSync(bad, `#!/bin/sh\n${how}\n`, { mode: 0o755 });
    assert.ok(R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: d.env.UPTELIER_AGENT_SESSIONS_DIR }, { node: bad }).file);
    return [d, d.run([u, 'b c'])];
  };
  const args = [`<${u}>`, '<b c>'];
  for (const [value, want, more] of [['firefox', 'firefox'], ['nope:firefox %s:fails', 'firefox'], ['firefox %s &', 'firefox'], ['', 'xdg-open', { DISPLAY: ':99' }], ['nope', 'xdg-open', { WAYLAND_DISPLAY: 'w' }], ['firefox', 'firefox', { DISPLAY: ':99' }]]) {
    for (const how of ['gone', 'exit 134', 'kill -9 $$']) {
      const [d, r] = run(value, { firefox: '', fails: 'exit 1', 'xdg-open': '' }, how, more);
      assert.deepStrictEqual([r.status, r.stdout], [0, ''], `${value} ${how}`);
      if (how !== 'kill -9 $$') assert.strictEqual(r.stderr, '');
      assert.ok(await until(() => d.log().length >= 5), `${value} ${how}`);
      assert.deepStrictEqual(d.log(), [want, `BROWSER=${value || 'unset'}`, 'OURS=unset', ...args]);
    }
  }
  // Options: as with node, but for quotes.
  for (const [value, ...want] of [
    ['firefox --new-tab', '<--new-tab>', ...args], ['firefox --new-tab %s', '<--new-tab>', `<${u}>`], ['firefox --url=%s -x &', `<--url=${u}>`, '<-x>'], ['nope -x:firefox  -a *  -b', '<-a>', '<*>', '<-b>', ...args],
    ['w3m -x:firefox -y', '<-y>', ...args], [' firefox ', ...args], ['firefox -P "my profile":firefox -z', '<-z>', ...args],
  ]) {
    const [d, r] = run(value, { firefox: '', w3m: '' });
    assert.deepStrictEqual([r.status, r.stdout, r.stderr], [0, '', ''], value);
    assert.ok(await until(() => d.log().length >= 3 + want.length), value);
    assert.deepStrictEqual(d.log(), ['firefox', `BROWSER=${value}`, 'OURS=unset', ...want], value);
  }
  {
    const [d, r] = run('PLACE %s', { 'My Browser': '' });
    assert.strictEqual(r.status, 1);
    const r2 = d.run([u], { UPTELIER_DESK_BROWSER: `${path.join(d.bin, 'My Browser')} %s` });
    assert.strictEqual(r2.status, 0, 'a path with a space is one program');
    assert.ok(await until(() => d.log().length >= 4));
    assert.strictEqual(d.log()[3], `<${u}>`);
  }
  // The shell's own words do nothing with the address.
  {
    const [d] = run('nope', {});
    for (const v of ['eval', 'eval %s', '.', 'exec', 'command eval', 'trap']) none(d.run([`touch ${path.join(d.dir, 'RAN')}`], { UPTELIER_DESK_BROWSER: v }), v);
    assert.ok(!fs.existsSync(path.join(d.dir, 'RAN')));
  }
  // None there, one that needs a terminal, us again, something that is no name.
  for (const v of ['', 'nope', 'w3m', 'w3m -x', 'uptelier-browser-open', 'uptelier-browser-open -x', '/x/browser-open.js', '$(firefox)', '$(firefox) -x', 'firefox;id', 'firefox;id -x', 'firefox "-x"', '*', '* -x', '%s', '-x', '-x firefox']) {
    const [d, r] = run(v, { firefox: '', w3m: '' });
    none(r, v);
    assert.deepStrictEqual(d.log(), [], v);
  }
  // Started by itself.
  const d = desk({ firefox: '' });
  R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: d.env.UPTELIER_AGENT_SESSIONS_DIR }, { node: '/gone/node' });
  none(d.run([u], { UPTELIER_DESK_BROWSER: undefined, DISPLAY: ':99' }));
  assert.deepStrictEqual(d.log(), []);
});

const python = (d, code, args, pty = false) => {
  const run = pty ? ['-I', '-c', 'import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)', '/usr/bin/env', 'python3'] : [];
  const p = spawnSync('python3', [...run, '-I', '-c', code, ...args], { env: { ...d.env, PATH: `${d.bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  return p.stdout.replace(/\r/g, '');
};
test('a program without a browser hears that, and prints the address', { skip: skip || MAC && 'a Mac always has one' || !has('python3') && 'needs python3' }, () => {
  const code = 'import webbrowser,sys\nprint("opened" if webbrowser.open(sys.argv[1]) else "go to "+sys.argv[1])';
  const d = desk({}); // no $BROWSER of its own, no display
  assert.strictEqual(python(d, code, [loop()]), `go to ${loop()}\n`);
  assert.strictEqual(d.rec(), loop(), 'and the card has it all the same');
  const e = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
  assert.strictEqual(python(e, code, [loop()]), 'opened\n');
});

test('BROWSER=echo prints in a terminal, and into no pipe', { skip: skip || !has('python3') && 'needs python3' }, () => {
  const code = 'import subprocess,os,sys\nsubprocess.call([os.environ["BROWSER"],sys.argv[1]])';
  const d = desk({}, { UPTELIER_DESK_BROWSER: 'says' });
  fs.writeFileSync(path.join(d.bin, 'says'), '#!/bin/sh\necho "SAID $1"\n', { mode: 0o755 });
  assert.strictEqual(python(d, code, [loop()], true), `SAID ${loop()}\n`);
  assert.strictEqual(python(d, code, [loop()]), '');
});

test('the record says which tmux', { skip }, () => {
  const d = desk({});
  const of = (e) => { none(d.run([loop()], e)); return JSON.parse(fs.readFileSync(d.file, 'utf8')).server; };
  assert.strictEqual(of({ TMUX: '/tmp/tmux-1000/default,4711,0' }), 4711);
  assert.strictEqual(of({ TMUX: '/tmp/a,12,b/x,4712,3' }), 4712, 'a comma in the path of the socket');
  for (const TMUX of [undefined, '', 'x', '/a,b,c', '/a,-5,0', '/a,99999999999,0']) assert.strictEqual(of({ TMUX }), 0, TMUX);
  // A tmux inside a window of upteld: the record is the window's, by its name.
  none(d.run([loop()], { TMUX: '/x,4711,0', UPTEL_WINDOW: 'hub:3' }));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(d.file), 'hearthd_hub_3.json'), 'utf8')).server, 0);
});

test('^C in w3m is for w3m: the terminal is not given back under it', { skip: skip || !has('python3') && 'needs python3' }, async () => {
  const d = desk({ w3m: "trap 'echo HAD-IT' INT; echo READY; sleep 1; sleep 1; echo W3M-ENDS" }, { UPTELIER_DESK_BROWSER: 'w3m' });
  const py = spawn('python3', ['-I', '-c', 'import pty,sys; pty.spawn(sys.argv[1:])', '/bin/sh', '-c', `trap : INT; '${d.cmd}' '${loop().replace(/'/g, "'\\''")}'; echo BACK=$?`], { env: { ...process.env, ...d.env, PATH: `${d.bin}:${process.env.PATH}` }, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  py.stdout.on('data', (c) => { out += c; });
  assert.ok(await until(() => /READY/.test(out)), out);
  py.stdin.write('\x03');
  assert.ok(await until(() => /BACK=/.test(out)), out);
  assert.match(out, /READY[^]*HAD-IT\s+W3M-ENDS\s+BACK=0/);
  py.stdin.end();
});

test('^C while the browser of the desk starts opens it no second time', { skip: skip || !has('python3') && 'needs python3' }, async () => {
  // At different moments: node has not begun yet, or waits to see whether it stays.
  await Promise.all([0, 40, 250, 500].map(async (ms) => {
    const d = desk({ firefox: 'sleep 1.5' }, { UPTELIER_DESK_BROWSER: 'firefox' });
    const py = spawn('python3', ['-I', '-c', 'import pty,sys; pty.spawn(sys.argv[1:])', '/bin/sh', '-c', `trap : INT; echo READY; '${d.cmd}' '${loop().replace(/'/g, "'\\''")}'; echo BACK=$?; sleep 1; echo OVER`], { env: { ...process.env, ...d.env, PATH: `${d.bin}:${process.env.PATH}` }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    py.stdout.on('data', (c) => { out += c; });
    assert.ok(await until(() => (ms < 100 ? /READY/.test(out) : d.log().length >= 4)), out);
    await sleep(ms);
    py.stdin.write('\x03');
    assert.ok(await until(() => /OVER/.test(out)), out);
    assert.match(out, /BACK=130\s/, `${ms} ms`);
    assert.ok(d.log().filter((l) => l === 'firefox').length <= 1, `${ms} ms: ${d.log()}`);
    if (ms >= 100) assert.strictEqual(d.log().length, 4);
    py.stdin.end();
  }));
  // The same for a signal to end; one that nobody sends by hand is a crash.
  for (const [how, status, n] of [['kill -INT $$', 130, 0], ['kill -HUP $$', 129, 0], ['kill -TERM $$', 143, 0], ['kill -SEGV $$', 0, 1]]) {
    const d = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
    const bad = path.join(d.dir, 'node');
    fs.writeFileSync(bad, `#!/bin/sh\n${how}\nsleep 5\n`, { mode: 0o755 });
    R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: d.env.UPTELIER_AGENT_SESSIONS_DIR }, { node: bad });
    assert.strictEqual(d.run([loop()]).status, status, how);
    if (n) assert.ok(await until(() => d.log().length === 4)); else { await sleep(100); assert.deepStrictEqual(d.log(), [], how); }
  }
});

// A terminal that was open during the update has the command as it was written
// then, which calls this checkout's hook, and the variables' old names.
test('a terminal opened under the old names', { skip }, () => {
  const d = desk();
  const env = { ...d.env, HEARTHBAY_DESK_BROWSER: 'firefox', HEARTHBAY_NODE_OPTIONS: '--x', HEARTHD_NS: 'dev', HEARTH_WINDOW: 'hub:3' };
  for (const k of ['UPTELIER_DESK_BROWSER', 'TMUX_PANE']) delete env[k];
  env.BROWSER = path.join(d.dir, 'a', 'hearthbay-browser-open');
  const r = spawnSync(process.execPath, [HOOK, `--dir=${path.join(d.dir, 'a')}`, '--', loop()], { env, encoding: 'utf8', timeout: 20000 });
  assert.deepStrictEqual([r.status, r.stdout], [0, '']);
  assert.deepStrictEqual(d.log(), ['firefox', 'BROWSER=firefox', 'OURS=unset', `<${loop()}>`]);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d.dir, 'a', 'browser', 'hearthd~dev~hub~3.json'), 'utf8')).url, loop());
});

test('a terminal with both names: the browser gets neither', { skip }, () => {
  for (const bad of [false, true]) { // by the hook, and by the command itself
    const d = desk({ firefox: `env > "$HOME/env"` }, { UPTELIER_DESK_BROWSER: 'firefox', HEARTHBAY_DESK_BROWSER: 'firefox', HEARTHBAY_NODE_OPTIONS: '--stale' });
    if (bad) R.writeCommand({ UPTELIER_AGENT_SESSIONS_DIR: d.env.UPTELIER_AGENT_SESSIONS_DIR }, { node: '/nope' });
    quiet(d.run([loop()]));
    let out = '';
    for (const t0 = Date.now(); Date.now() - t0 < 4000 && !/^BROWSER=/m.test(out);) try { out = fs.readFileSync(path.join(d.dir, 'env'), 'utf8'); } catch (_) { /* not yet */ }
    assert.match(out, /^BROWSER=firefox$/m);
    assert.doesNotMatch(out, /DESK_BROWSER|NODE_OPTIONS/);
  }
});

// --- those who call it ---------------------------------------------------------

test('Python\'s webbrowser', { skip: skip || !has('python3') && 'needs python3' }, async () => {
  const py = fs.realpathSync(spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim());
  for (const make of [(c) => c, (c) => `${c} %s`, (c) => `nope:${c}`]) {
    const d = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'nope:firefox %s' });
    const r = spawnSync(py, ['-I', '-c', 'import webbrowser,sys; print(webbrowser.open(sys.argv[1]))', loop()], { env: { ...d.env, BROWSER: make(d.cmd) }, encoding: 'utf8', timeout: 20000 });
    assert.deepStrictEqual([r.stdout, r.stderr], ['True\n', '']);
    assert.strictEqual(d.rec(), loop());
    assert.deepStrictEqual(d.log().slice(0, 1).concat(d.log().slice(3)), ['firefox', `<${loop()}>`]);
  }
});

test('xdg-open, called by a program and called by us', { skip: skip || process.platform !== 'linux' || !has('xdg-open') && 'needs xdg-open' }, () => {
  const xdg = spawnSync('sh', ['-c', 'command -v xdg-open'], { encoding: 'utf8' }).stdout.trim();
  // (No %: it takes $BROWSER entries with %s for a printf format.)
  for (const [old, ...want] of [['firefox', 'firefox'], ['xdg-open:firefox', 'firefox'], ['xdg-open']]) {
    const d = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: old });
    fs.symlinkSync(xdg, path.join(d.bin, 'xdg-open'));
    const r = spawnSync('/bin/sh', [path.join(d.bin, 'xdg-open'), loop()], { env: d.env, encoding: 'utf8', timeout: 20000 });
    // None there: it says so, as it does without us.
    if (want.length) assert.strictEqual(r.status, 0, r.stderr); else assert.match(`${r.status} ${r.stderr}`, /^3 .*no method available/s);
    assert.strictEqual(d.rec(), loop());
    assert.deepStrictEqual(d.log().filter((l) => !/=/.test(l) || l.startsWith('<')), want.flatMap((w) => [w, `<${loop()}>`]), old);
  }
});

const AWS = !skip && spawnSync('sh', ['-c', 'command -v aws'], { encoding: 'utf8' }).stdout.trim();
test('aws login, up to where a browser would open', { skip: skip || !AWS && 'needs the AWS CLI' }, async (t) => {
  const d = desk({ firefox: '' }, { UPTELIER_DESK_BROWSER: 'firefox' });
  const env = { ...d.env, AWS_CONFIG_FILE: path.join(d.dir, 'aws-config'), AWS_SHARED_CREDENTIALS_FILE: path.join(d.dir, 'aws-cred'), AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '', PYTHONUNBUFFERED: '1' };
  const p = spawn(fs.realpathSync(AWS), ['login', '--region', 'us-east-1'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (c) => { out += c; });
  try {
    const ok = await until(() => d.rec() || p.exitCode !== null, 15000);
    if (!d.rec() && /Invalid choice|invalid choice/.test(out)) return t.skip('this AWS CLI has no `aws login`');
    assert.ok(ok && d.rec(), out);
    const s = R.read(d.env.UPTELIER_AGENT_SESSIONS_DIR, ['tmux_7.json']);
    assert.deepStrictEqual([s.kind, s.tool, s.callback.host], ['loopback', 'aws', '127.0.0.1']);
    assert.ok(await until(() => out.includes(d.rec())), `the one on the screen is the same: ${out}`);
    assert.ok(await until(() => d.log().length === 4));
    assert.strictEqual(d.log()[3], `<${d.rec()}>`);
    assert.strictEqual(p.exitCode, null, 'and it waits');
  } finally { p.kill('SIGKILL'); }
});
