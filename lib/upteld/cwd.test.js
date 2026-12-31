// The folder an upteld window is in now (lib/upteld/cwd.js).
//
// The PowerShell part needs a `pwsh` on PATH (or UPTELIER_TEST_PWSH) and is
// skipped without one; it runs on any OS, because the prompt works the same.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { reportedCwd, followCwd, promptHook, macCwds, POWERSHELL_HOOK } = require('./cwd');
const { which } = require('../shells');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(100); }
}

test('the newest prompt decides, also when an older folder is looked up more slowly', async () => {
  const slow = { '/x': 60, '/y': 5 };
  const stat = async (d) => { await sleep(slow[d] || 1); return { isDirectory: () => d !== '/file' }; };
  const w = { cwd: '/home' };
  await Promise.all([followCwd(w, '/x', { stat }), followCwd(w, '/y', { stat })]);
  assert.strictEqual(w.cwd, '/y');
  await Promise.all([followCwd(w, '/x', { stat }), followCwd(w, '/y', { stat })]); // there and back
  assert.strictEqual(w.cwd, '/y');
  await followCwd(w, '/file', { stat });
  assert.strictEqual(w.cwd, '/y');
});

test('a folder that could not be looked up for a moment is looked up again', async () => {
  const fail = (code, times) => { let n = 0; return Object.assign(async () => { if (n++ < times) throw Object.assign(new Error(code), { code }); return { isDirectory: () => true }; }, { asked: () => n }); };
  const w = { cwd: '/home', key: 'a:0' }, said = [];
  await followCwd(w, '/x', { stat: fail('EBUSY', 2), retryMs: 5, log: (...x) => said.push(x.join(' ')) });
  assert.strictEqual(w.cwd, '/x');
  assert.deepStrictEqual(said, ['cwd a:0 EBUSY', 'cwd a:0 EBUSY']);
  const no = fail('ENOENT', 99);
  await followCwd(w, '/elsewhere', { stat: no, retryMs: 5 });
  assert.deepStrictEqual([w.cwd, no.asked()], ['/x', 1]);
  const never = fail('EPERM', 99);
  await followCwd(w, '/locked', { stat: never, retryMs: 5 });
  assert.deepStrictEqual([w.cwd, never.asked()], ['/x', 4]);
});

test('a look that gets no answer: the prompt is believed, until an answer says otherwise', async () => {
  // Answers when told to.
  const open = {};
  const stat = (d) => new Promise((ok, no) => { open[d] = { yes: () => ok({ isDirectory: () => true }), no: (code) => no(Object.assign(new Error(code), { code })) }; });
  const said = [];
  const o = { stat, lateMs: 20, retryMs: 5, log: (...x) => said.push(x.join(' ')) };
  const w = { cwd: '/home', key: 'a:0' };
  followCwd(w, '/x', o);
  assert.strictEqual(w.cwd, '/home', 'not at once');
  await waitFor(() => w.cwd === '/x', 2000);
  assert.strictEqual(w.cwd, '/x');
  assert.deepStrictEqual(said, ['cwd a:0 no answer yet; going by the prompt']);
  // Two in a row without an answer; the second turns out not to be here: back
  // to the last one that was sure, not to the other guess.
  const y = followCwd(w, '/y', o);
  await waitFor(() => w.cwd === '/y', 2000);
  open['/y'].no('ENOENT');
  await y;
  assert.strictEqual(w.cwd, '/home');
  // An answer that comes late still counts, and only for the newest prompt.
  const z = followCwd(w, '/z', o);
  await waitFor(() => w.cwd === '/z', 2000);
  assert.strictEqual(followCwd(w, '/z', o), z, 'the same prompt again does not ask again');
  open['/z'].yes();
  await z;
  const v = followCwd(w, '/v', o);
  open['/x'].no('ENOENT');
  open['/v'].no('ENOENT');
  await v;
  assert.strictEqual(w.cwd, '/z');
});

test('a folder in a prompt: local and absolute, or nothing', () => {
  const win = (code, data) => reportedCwd(code, data, { platform: 'win32', hostname: 'PC' });
  const nix = (code, data) => reportedCwd(code, data, { platform: 'linux', hostname: 'box' });
  const table = [
    [win, 9, '9;C:\\Users\\me\\hw', 'C:\\Users\\me\\hw'],
    [win, 9, '9;"C:\\Program Files\\x"', 'C:\\Program Files\\x'],
    [win, 9, '9;C:/Users/me/hw', 'C:\\Users\\me\\hw'], // Git Bash, pwd -W
    [win, 7, 'file:///C:/Users/me/a%20b', 'C:\\Users\\me\\a b'],
    [win, 7, 'file://pc/C:/x', 'C:\\x'],
    // Looking at a network folder logs in there: never because of some output.
    [win, 9, '9;\\\\evil\\share', null],
    [win, 9, '9;//evil/share', null],
    [win, 7, 'file://evil/share', null],
    [win, 7, 'file://pc//evil/share', null],
    [win, 9, '9;\\\\?\\C:\\x', null],
    [win, 9, '9;relative\\x', null],
    [win, 9, '9;C:', null],
    [win, 9, '4;1;50', null], // the same OSC number: a progress bar
    [win, 9, 'Build done', null], // and a notification
    [win, 9, '9;C:\\a\nb', null],
    [nix, 7, 'file://box/home/me/%C3%A4', '/home/me/ä'],
    [nix, 7, 'file:///home/me/../you', '/home/you'],
    [nix, 7, 'file://otherbox/home/me', null], // inside ssh
    [nix, 7, 'file:///bad/%zz', null],
    [nix, 7, 'http://box/home', null],
    [nix, 7, `file:///${'x'.repeat(5000)}`, null],
    [nix, 133, 'A', null],
  ];
  for (const [f, code, data, want] of table) assert.strictEqual(f(code, data), want, `${code} ${data.slice(0, 60)}`);
});

test('the prompt hook is only added to a shell that is started as a plain one', () => {
  const ps = promptHook({ cmd: 'C:\\W\\powershell.exe', args: ['-NoLogo'] });
  assert.deepStrictEqual(ps, { args: ['-NoLogo', '-NoExit', '-Command', POWERSHELL_HOOK], env: {} });
  assert.ok(!POWERSHELL_HOOK.includes('"'), 'a double quote would need quoting on the way');
  assert.ok(promptHook({ cmd: 'pwsh', args: ['-NoLogo', '-NoProfile'] }).args.includes('-NoExit'));
  for (const args of [['-Command', 'x'], ['-File', 'a.ps1'], ['a.ps1'], ['-NoLogo', '-NoExit', '-c', 'x'], ['-EncodedCommand', 'x']]) {
    assert.deepStrictEqual(promptHook({ cmd: 'pwsh.exe', args }), { args, env: {} }, args.join(' '));
  }
  assert.strictEqual(promptHook({ cmd: 'C:\\W\\cmd.exe' }).env.PROMPT, '$E]9;9;$P$E\\$P$G');
  assert.strictEqual(promptHook({ cmd: 'cmd', base: { PROMPT: '[$T] $G' } }).env.PROMPT, '$E]9;9;$P$E\\[$T] $G');
  assert.deepStrictEqual(promptHook({ cmd: 'cmd', base: { PROMPT: '$e]9;9;$P$e\\$P$G' } }).env, {}, 'already there');
  const bash = promptHook({ cmd: 'C:\\Git\\bin\\bash.exe', args: ['--login', '-i'], base: { PROMPT_COMMAND: 'mine' } });
  assert.match(bash.env.PROMPT_COMMAND, /^printf .*pwd -W.*; mine$/);
  for (const cmd of ['wsl.exe', 'node.exe', 'claude', 'C:\\x\\nu.exe']) assert.deepStrictEqual(promptHook({ cmd, args: ['a'] }), { args: ['a'], env: {} });
});

test('macOS: one ps and one lsof for all windows; the program in front wins', async () => {
  const asked = [];
  const exec = async (bin, args) => {
    asked.push(bin);
    if (bin === 'ps') return '  10    20\n  11    11\n  12     0\n';
    assert.ok(args.includes('10,11,12,20'), args.join(' '));
    return 'p10\nfcwd\nn/Users/me\np11\nfcwd\nn/Users/me/b\np20\nfcwd\nn/Users/me/a b\np12\nfcwd\nn/private/tmp\n';
  };
  const got = await macCwds([10, 11, 12, 13].slice(0, 3), exec);
  assert.deepStrictEqual([...got], [[10, '/Users/me/a b'], [11, '/Users/me/b'], [12, '/private/tmp']]);
  assert.deepStrictEqual(asked, ['ps', 'lsof']);
});

function daemon(opts = {}) {
  const { Upteld } = require('./daemon');
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upteld-cwd-')));
  return { d: new Upteld({ ns: 'cwd', stateDir, logFile: null, ...opts }), stateDir };
}
const listed = (d) => d._dispatch({}, { op: 'ls' }).then((r) => r.windows);

test('ls follows `cd`, and the program in front when that is somewhere else', { skip: process.platform === 'win32' }, async (t) => {
  const { d, stateDir } = daemon();
  t.after(async () => { await d.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(stateDir, 'proj-')));
  const sub = path.join(root, 'hw', 'a b');
  fs.mkdirSync(sub, { recursive: true });
  const w = d.createWindow({ session: 's', cmd: '/bin/sh', cwd: root });
  const at = async (dir) => assert.ok(await waitFor(async () => (await listed(d))[0].cwd === dir), `${(await listed(d))[0].cwd} is not ${dir}`);
  await at(root);
  w.pty.write('cd "hw/a b"\r');
  await at(sub);
  // An agent started from the shell and working in its own folder.
  w.pty.write(`"${process.execPath}" -e 'process.chdir("..");setInterval(()=>{},1e9)'\r`);
  await at(path.join(root, 'hw'));
  w.pty.write('\x03');
  await at(sub);
  // A folder that is gone is not reported; the last one stays.
  w.pty.write('mkdir ../gone && cd ../gone && rmdir ../gone\r');
  await sleep(300);
  assert.ok(!/deleted/.test((await listed(d))[0].cwd));
});

test('a locked administrator daemon still says nothing about folders', { skip: process.platform === 'win32' }, async (t) => {
  const { d, stateDir } = daemon();
  t.after(async () => { await d.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  d.guard = { valid: () => false, locked: true };
  d.createWindow({ session: 's', cmd: '/bin/sh', cwd: stateDir });
  assert.strictEqual((await listed(d))[0].cwd, '');
});

test('a prompt that reports is also how the daemon knows that no program runs', { skip: process.platform === 'win32' }, async (t) => {
  const { d, stateDir } = daemon({ promptCwd: true });
  t.after(async () => { await d.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  let pids = [1];
  d.consoleList = async () => pids;
  const w = d.createWindow({ session: 's', cmd: '/bin/bash', args: ['--norc', '--noprofile'], cwd: stateDir, env: { PROMPT_COMMAND: "printf '\\033]9;9;x\\033\\\\'" } });
  const fg = async () => (await d._dispatch({}, { op: 'fg', target: 's:0' })).fg;
  assert.ok(await waitFor(async () => (await fg()) === 'shell'));
  assert.strictEqual((await listed(d))[0].fg, 'shell');
  await sleep(50);
  pids = [1, 2];
  await d._dispatch({}, { op: 'input', target: 's:0', data: 'cat\r' });
  assert.strictEqual(await fg(), 'program');
  assert.strictEqual((await listed(d))[0].fg, 'program');
  await d._dispatch({}, { op: 'input', target: w.key, data: '\x04' });
  assert.ok(await waitFor(async () => (await fg()) === 'shell'));
});

test('Git Bash gets a key it can lose first after a resize, at its prompt only', { skip: process.platform === 'win32' }, async (t) => {
  const { d, stateDir } = daemon({ promptCwd: true });
  t.after(async () => { await d.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  d.consoleList = async () => [1];
  const open = async (cmd, args) => {
    const w = d.createWindow({ session: 's', cmd, args, cwd: stateDir, env: { PROMPT_COMMAND: "printf '\\033]9;9;x\\033\\\\'" } });
    const sent = [];
    const write = w.pty.write.bind(w.pty);
    w.pty.write = (x) => { sent.push(x); write(x); };
    return { w, sent, type: (data) => d._dispatch({}, { op: 'input', target: w.key, data }), text: () => d._bufferText(w, true).join('\n') };
  };
  const atPrompt = (w) => waitFor(() => w.fg.known === 'shell' && w.term.modes.bracketedPasteMode);
  // Bracketed paste is on at the prompt, and off while a command runs. Before
  // 5.1 bash doesn't do that by itself, and a Mac's /bin/bash is 3.2.
  const rc = path.join(stateDir, 'rc');
  fs.writeFileSync(rc, `if [ "\${BASH_VERSINFO[0]}" -lt 5 ] || [ "\${BASH_VERSINFO[0]}\${BASH_VERSINFO[1]}" = 50 ]; then
  PROMPT_COMMAND="$PROMPT_COMMAND; printf '\\033[?2004h'"
  trap "printf '\\033[?2004l'" DEBUG
fi
`);
  const b = await open('/bin/bash', ['--noprofile', '--rcfile', rc, '-i']);
  assert.ok(await atPrompt(b.w), b.text());
  await b.type('a');
  d._resizeWindow(b.w, 90, 30);
  await b.type('b');
  await b.type('c');
  d._resizeWindow(b.w, 90, 30); // the same size is no resize
  await b.type('d');
  assert.deepStrictEqual(b.sent, ['a', '\x00', 'b', 'c', 'd']);
  await b.type('\x15echo it-$((40+2))\r');
  assert.ok(await waitFor(() => /^it-42/m.test(b.text())), b.text());
  // A program is in front: what it gets is what was typed.
  assert.ok(await atPrompt(b.w));
  await b.type('cat -v\r');
  await sleep(200);
  b.sent.length = 0;
  d._resizeWindow(b.w, 80, 24);
  await b.type('x');
  assert.deepStrictEqual(b.sent, ['x']);
  // Other shells don't need it.
  const sh = await open('/bin/sh', []);
  await sleep(200);
  d._resizeWindow(sh.w, 90, 30);
  await sh.type('x');
  assert.deepStrictEqual(sh.sent, ['x']);
});

test('a command for a shell that is still starting waits for its prompt; keys do not', { skip: process.platform === 'win32' }, async (t) => {
  const { d, stateDir } = daemon({ promptCwd: true });
  t.after(async () => { await d.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  // Like Git Bash: what is typed while it starts is lost, here all of it.
  const rc = path.join(stateDir, 'rc');
  fs.writeFileSync(rc, 'sleep 0.6; t=0.01; [ "${BASH_VERSINFO[0]}" -lt 4 ] && t=1; while read -r -t $t -n 1; do :; done; PS1="ready> "\n');
  const w = d.createWindow({ session: 's', cmd: '/bin/bash', args: ['--noprofile', '--rcfile', rc, '-i'], cwd: stateDir });
  const text = () => d._bufferText(w, true).join('\n');
  const t0 = Date.now();
  await d._dispatch({}, { op: 'input', target: 's:0', data: 'x' });
  assert.ok(Date.now() - t0 < 300, 'a key goes at once: something may ask for it');
  await d._dispatch({}, { op: 'input', target: 's:0', data: 'echo it-$((40+2))\r', line: true });
  assert.ok(Date.now() - t0 >= 600);
  assert.ok(await waitFor(() => /^it-42/m.test(text())), text());
  const t1 = Date.now();
  await d._dispatch({}, { op: 'input', target: 's:0', data: 'cat\r', line: true });
  await d._dispatch({}, { op: 'input', target: 's:0', data: 'to cat\r', line: true });
  assert.ok(Date.now() - t1 < 300, 'and later ones never wait');
});

const pwsh = process.env.UPTELIER_TEST_PWSH || which('pwsh');
// (The profile's place and /bin/sh are Unix's. On Windows: lib/shell-cwd.integration.test.js.)
test('PowerShell says where it is, and the prompt stays the user\'s', { skip: process.platform === 'win32' ? 'needs a Unix' : pwsh ? false : 'no pwsh' }, async (t) => {
  const { d, stateDir } = daemon({ promptCwd: true });
  t.after(async () => { await d.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  const home = path.join(stateDir, 'home');
  const sub = path.join(stateDir, 'pro j', 'fw');
  fs.mkdirSync(sub, { recursive: true });
  // A profile with a prompt that shows how the last command ended.
  const prof = path.join(home, '.config', 'powershell');
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, 'profile.ps1'),
    'function global:prompt { $ok = $?; "<" + $ok + "," + $LASTEXITCODE + ">" + (Split-Path -Leaf (Get-Location)) + "$ " }\n');
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off', DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' };
  const w = d.createWindow({ session: 's', cmd: pwsh, args: ['-NoLogo'], cwd: stateDir, env });
  // Only what the prompt says counts here, not /proc: else this proves nothing.
  const dir = () => w.cwd;
  const text = () => d._bufferText(w, true).join('\n');
  // Not before it reads, which is after its prompt (it then asks where the cursor
  // is): an Enter that comes earlier is read as a mere new line.
  let out = '';
  w.pty.onData((s) => { out += s; });
  const line = async (s) => {
    assert.ok(await waitFor(() => /\$ [^$]*\x1b\[6n/.test(out)), `not reading\n${JSON.stringify(out.slice(-500))}`);
    out = '';
    w.pty.write(`${s}\r`);
  };
  assert.ok(await waitFor(() => /<True,>/.test(text()), 30000), text());
  await line(`cd '${path.join('pro j', 'fw')}'`);
  assert.ok(await waitFor(() => dir() === sub), `${dir()}\n${text()}`);
  assert.ok(await waitFor(() => /<True,>fw\$/.test(text())), text());
  await line('Get-Item nothere');
  assert.ok(await waitFor(() => /<False,>fw\$/.test(text())), text());
  await line('/bin/sh -c "exit 3"');
  assert.ok(await waitFor(() => /<False,3>fw\$/.test(text())), text());
  assert.ok(!text().includes('9;9;'), 'the sequence itself is never seen');
  // A place that is no folder keeps the last one.
  await line('cd Env:');
  await sleep(700);
  assert.strictEqual(dir(), sub);
  // A prompt set later replaces ours; one that wraps the old one keeps it.
  await line('cd /; $o = $function:prompt; function global:prompt { "(venv) " + (& $o) }');
  assert.ok(await waitFor(() => /\(venv\) <True,3>/.test(text())), text());
  assert.ok(await waitFor(() => dir() === '/'), dir());
});

test('PowerShell in a narrow window: lists keep the names, and all else is as it was', { skip: pwsh ? false : 'no pwsh' }, async (t) => {
  const { d, stateDir } = daemon({ promptCwd: true });
  t.after(async () => { await d.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  const home = path.join(stateDir, 'home'), dir = path.join(stateDir, 'f');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'part.step'), 'x'.repeat(54323));
  fs.writeFileSync(path.join(dir, 'a-very-long-name-of-an-assembly-drawing-rev-B.step'), 'x');
  fs.writeFileSync(path.join(dir, 'old.txt'), '');
  fs.utimesSync(path.join(dir, 'old.txt'), new Date('2024-02-03T12:00:00Z'), new Date('2024-02-03T12:00:00Z'));
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off', DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' };
  const w = d.createWindow({ session: 's', cmd: pwsh, args: ['-NoLogo', '-NoProfile'], cwd: dir, env, cols: 41, rows: 50 });
  const text = () => d._bufferText(w, true).join('\n');
  // As above, not before it reads. (On Windows ConPTY answers that question itself.)
  let raw = '';
  w.pty.onData((s) => { raw += s; });
  const type = async (s) => {
    if (process.platform !== 'win32') assert.ok(await waitFor(() => /PS [^>]*> [^>]*\x1b\[6n/.test(raw)), `not reading\n${JSON.stringify(raw.slice(-500))}`);
    raw = '';
    w.pty.write(`${s}\r`);
  };
  let n = 0;
  // -> what a line prints, once the one after it has.
  const says = async (line) => {
    const id = `end-${++n}`;
    await type(`cls; ${line}`);
    await sleep(300);
    await type(`'end' + '-${n}'`);
    assert.ok(await waitFor(() => new RegExp(`^${id}\\s*$`, 'm').test(text())), `${line}: ${text()}`);
    return text();
  };
  assert.ok(await waitFor(() => /^PS [^>]*> $/m.test(text()), 30000), text()); // a long folder takes two lines
  // `ls` is a program here, on Windows it is this.
  let out = await says('dir');
  assert.match(out, /^\d\d-\d\d \d\d:\d\d {2}<DIR> sub\s*$/m);
  assert.match(out, /^\d\d-\d\d \d\d:\d\d {2}54323 part\.step\s*$/m);
  assert.match(out, /^2024-02-03 {7}0 old\.txt\s*$/m);
  assert.match(out.replace(/\s+/g, ''), /a-very-long-name-of-an-assembly-drawing-rev-B\.step/, 'a long name goes on below, whole');
  assert.match(out, /Directory: /);
  assert.match(await says('Get-Process -Id $PID'), /^ *\d+ +[\d.]+ +[\d.]+ pwsh\s*$/m);
  // What a script gets, and a layout asked for by name.
  assert.match(await says("(dir | Where-Object Name -like 'part*').Length; dir | ft Name"), /^54323\s*$[\s\S]*^part\.step\s*$/m);
  assert.match(await says('$Error.Count'), /^0\s*$/m);
  // How the last line ended is still known to the next one.
  await type('cls; Get-Item nothere');
  await sleep(500);
  await type('"was $?"');
  assert.ok(await waitFor(() => /^was False\s*$/m.test(text())), text());
  // At the desk, PowerShell's own.
  d._resizeWindow(w, 120, 50);
  out = await says('dir');
  assert.match(out, /LastWriteTime/);
  assert.match(out, /54323 part\.step/);
  assert.doesNotMatch(out, /Modified/);
  d._resizeWindow(w, 41, 50);
  assert.match(await says('dir'), /54323 part\.step/);
});
