// Where the chat view's composer sends its text (public/chat-view.js): the
// decision itself, and the readings of a shell's line it rests on.
const test = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const C = require('../public/chat-view.js');
const A = require('../public/agents.js');
const T = require('../public/tui-detect.js');

const label = (id) => ({ claude: 'Claude', gemini: 'Gemini', generic: 'Agent' }[id] || id);
const PS = 'me@box:~$ ';
const target = (pane, screen = {}, pin) => C.composerTarget({
  pane, screen: { ready: true, settled: true, busyMs: -1, before: PS, ...screen }, pin: pin || { mode: 'auto' }, label,
});
const is = (t, kind, name) => assert.deepStrictEqual([t && t.kind, t && t.name], [kind, name]);
const pane = (o) => ({ alt: false, fg: null, cmd: null, agent: null, noEcho: false, copyMode: false, uid: 'w1', ...o });

test('pane: the shell in front is the shell, whatever is left on the screen', () => {
  const p = pane({ fg: 'shell', cmd: 'bash' });
  is(target(p), 'shell', 'bash');
  // An agent died and left its box; the transcript and the detector still say agent.
  is(target(p, { agent: 'claude', agentSeen: 'claude', looksAgent: 'claude', hint: 'claude' }), 'shell', 'bash');
  is(target(p, {}, { mode: 'claude', cmd: 'bash' }), 'shell', 'bash');
  // tmux: the browser's terminal is always on the alternate screen.
  is(target(p, { alt: true }), 'shell', 'bash');
  // A prompt nobody could recognise.
  is(target(p, { before: '~~ who knows ' }), 'shell', 'bash');
});

test('pane: a builtin that reads is not the prompt', () => {
  const p = pane({ fg: 'shell', cmd: 'bash' });
  is(target(p, { prompt: PS, before: 'Name: ', busyMs: 900, lastCmd: 'read' }), 'program', 'read');
  is(target(p, { prompt: PS, before: 'Downloading 45%', busyMs: 900, lastCmd: 'printf' }), 'program', 'printf');
  is(target(p, { prompt: PS, before: '', busyMs: 100, lastCmd: 'ls' }), 'shell', 'bash');
});

test('pane: a running program gets its input, by name', () => {
  is(target(pane({ fg: 'program', cmd: 'python3' }), { before: '>>> ' }), 'program', 'python3');
  is(target(pane({ fg: 'program', cmd: 'sleep' }), { before: '' }), 'program', 'sleep');
  is(target(pane({ fg: 'program', cmd: 'sleep' }), { before: PS }), 'program', 'sleep');
  // Windows knows that a program runs, not which: a shell in the shell shows
  // by its prompt, and a bare mark is no prompt.
  is(target(pane({ fg: 'program', cmd: null }), { before: 'C:\\x>', lastCmd: 'cmd', busyMs: 900 }), 'shell', 'cmd');
  is(target(pane({ fg: 'program', cmd: null }), { before: 'me@far:~$ ', lastCmd: 'ssh', busyMs: 900 }), 'shell', 'ssh');
  is(target(pane({ fg: 'program', cmd: null }), { before: '> ', prompt: 'hearthbay-test> ', agent: 'claude' }), 'agent', 'Claude');
  is(target(pane({ fg: 'program', cmd: null }), { before: '> ', prompt: 'hearthbay-test> ' }), 'program', '');
  // Not told at all (an older engine): a long prompt that wrapped on a phone
  // ends like the box of an agent does.
  is(target({ fg: null, cmd: null, alt: false }, { ready: true, before: '> ', prompt: 'hearthbay-test> ', looksAgent: 'claude' }), 'agent', 'Claude');
  is(target(pane({ fg: 'program', cmd: null }), { before: '' }), 'program', '');
});

test('pane: full-screen programs, and agents that are full-screen too', () => {
  is(target(pane({ fg: 'program', cmd: 'vim', alt: true })), 'fullscreen', 'vim');
  // A transcript open in an editor or a pager is not the agent.
  is(target(pane({ fg: 'program', cmd: 'less', alt: true }), { agent: 'claude', looksAgent: 'claude' }), 'fullscreen', 'less');
  is(target(pane({ fg: 'program', cmd: 'node', alt: true }), { agent: 'claude' }), 'agent', 'Claude');
  is(target(pane({ fg: 'program', cmd: 'claude', agent: 'claude', alt: true })), 'agent', 'Claude');
  // Its box hidden by a picker.
  is(target(pane({ fg: 'program', cmd: 'node' }), { agentSeen: 'gemini', before: '' }), 'agent', 'Gemini');
});

test('a password prompt wins over everything, pins included', () => {
  is(target(pane({ fg: 'program', cmd: 'sudo', noEcho: true })), 'password', 'sudo');
  is(target(pane({ fg: 'shell', cmd: 'bash', noEcho: true }), { busyMs: 50, lastCmd: 'read' }), 'password', 'read');
  is(target(pane({ fg: 'program', cmd: 'ssh', noEcho: true }), {}, { mode: 'shell', cmd: 'ssh' }), 'password', 'ssh');
  // Echo unknown (Windows), or not reported yet: read off the screen.
  is(target(pane({ fg: 'program', cmd: 'ssh', noEcho: null }), { before: "me@host's password: " }), 'password', 'ssh');
  is(target(pane({ fg: 'program', cmd: 'sudo', noEcho: false }), { before: '[sudo] password for me: ' }), 'password', 'sudo');
  is(target(null, { before: "Enter passphrase for key '/home/me/.ssh/id': ", busyMs: 900, lastCmd: 'ssh' }), 'password', 'ssh');
  // Typed at the prompt, not asked for.
  is(target(null, { before: PS + 'echo password:', prompt: PS }), 'shell', '');
  is(target(null, { before: PS + 'echo password: ' }), 'shell', '');
});

test('a shell inside a program: only at its prompt', () => {
  is(target(pane({ fg: 'program', cmd: 'ssh' }), { before: 'root@far:~# ' }), 'shell', 'ssh');
  is(target(pane({ fg: 'program', cmd: 'ssh' }), { before: 'Are you sure (yes/no)? ' }), 'program', 'ssh');
  is(target(pane({ fg: 'program', cmd: 'bash' }), { before: 'Continue? > ' }), 'program', 'bash');
  is(target(pane({ fg: 'program', cmd: 'node' }), { before: 'app$ ' }), 'program', 'node');
  // Still the shell once a command is typed there.
  is(target(pane({ fg: 'program', cmd: 'ssh' }), { before: 'root@far:~# ls' }), 'shell', 'ssh');
  is(target(pane({ fg: 'program', cmd: 'ssh' }), { before: '[12:30] far ls', prompt: '[12:30] far ', onLine: true }), 'shell', 'ssh');
  is(target(pane({ fg: 'program', cmd: 'ssh' }), { before: 'some output', prompt: 'root@far:~# ' }), 'program', 'ssh');
});

test('pins say what a program is, and only that program', () => {
  is(target(pane({ fg: 'program', cmd: 'ssh' }), { before: 'odd prompt' }, { mode: 'shell', cmd: 'ssh' }), 'shell', 'ssh');
  is(target(pane({ fg: 'program', cmd: 'myagent' }), { before: '' }, { mode: 'generic', cmd: 'myagent' }), 'agent', 'Agent');
  is(target(pane({ fg: 'program', cmd: 'python3' }), { before: '' }, { mode: 'generic', cmd: 'myagent' }), 'program', 'python3');
  is(target(null, {}, { mode: 'claude' }), 'agent', 'Claude');
});

test('no pane feed: the screen decides', () => {
  assert.strictEqual(C.composerTarget({ pane: null, screen: { ready: false } }), null, 'nothing drawn yet: no guess');
  assert.strictEqual(C.composerTarget(), null);
  is(target(null), 'shell', '');
  is(target(null, { agent: 'claude', before: '> ' }), 'agent', 'Claude');
  is(target(null, { agentSeen: 'claude', before: '' }), 'agent', 'Claude');
  is(target(null, { agentSeen: 'claude', tuiShell: true }), 'shell', '');
  is(target(null, { hint: 'claude', prompt: PS }), 'shell', '');
  is(target(null, { alt: true, before: '', lastCmd: '/usr/bin/vim' }), 'fullscreen', 'vim');
  is(target(null, { before: 'Name: ', prompt: PS, busyMs: 900, lastCmd: 'python3' }), 'program', 'python3');
  is(target(null, { before: '' }), 'program', '', 'a window found running something');
  is(target(null, { before: '', blank: true }), 'shell', '');
  // Fields null are the same as no feed.
  is(target(pane({ fg: null, alt: null, noEcho: null })), 'shell', '');
});

test('prompts by shape', () => {
  for (const ok of ['$ ', '% ', '# ', 'bash-5.2$ ', 'root@vm:/srv# ', 'mac ~ % ', '❯ ', '~/src ❯ ', 'PS C:\\Users\\me> ', '(venv) PS C:\\x> ', 'C:\\Users\\me>', '➜  ~ ', '➜  repo git:(main) ✗ ', 'λ ', 'me@box ~/src> ', '~ \uE0B0 ']) {
    assert.ok(C.genericPrompt(ok), JSON.stringify(ok));
  }
  for (const no of ['', '   ', 'Downloading 45%', '45% ', '######## ', 'Continue? > ', 'Name: ', 'Proceed [y/N] ', '>>> ', 'total $5', 'a line of output']) {
    assert.ok(!C.genericPrompt(no), JSON.stringify(no));
  }
});

test('the window\'s own prompt, through what changes in one', () => {
  const same = [['me@box:~$ ', 'me@box:~/src$ '], ['me@box:~$ ', 'root@box:~# '], ['➜  ~ ', '➜  repo git:(main) ✗ '], ['❯ ', '❯ '], ['~~ odd ', '~~ odd ']];
  for (const [l, b] of same) assert.ok(C.isPrompt(b, l), JSON.stringify([l, b]));
  const not = [['$ ', '45%'], ['% ', '45% '], ['# ', '#### '], ['me@box:~$ ', 'mysql> '], ['me@box:~$ ', 'Name: '], ['➜  ~ ', 'Continue? '], ['me@box:~$ ', 'me@box:~$ ls']];
  for (const [l, b] of not) assert.ok(!C.isPrompt(b, l), JSON.stringify([l, b]));
  assert.ok(C.maybePrompt('[12:30] here we go '));
  for (const no of ['Name: ', 'Overwrite? ', 'Go on [Y/n] ', '45% ', 'half a word']) assert.ok(!C.maybePrompt(no), no);
  assert.strictEqual(C.promptPart('me@box:~$ git st'), 'me@box:~$ ');
  assert.strictEqual(C.promptPart('plain output'), '');
});

test('a draft only goes where it was written for', () => {
  const agent = { kind: 'agent', name: 'Claude' }, bash = { kind: 'shell', name: 'bash' }, py = { kind: 'program', name: 'python3' };
  assert.ok(C.draftFits(agent, agent));
  assert.ok(!C.draftFits(agent, bash));
  assert.ok(!C.draftFits(bash, agent));
  assert.ok(!C.draftFits(bash, py));
  assert.ok(!C.draftFits(py, bash));
  assert.ok(!C.draftFits({ kind: 'shell', name: 'ssh' }, bash), 'another machine');
  assert.ok(C.draftFits({ kind: 'shell', name: '' }, bash), 'the name became known');
  // Typed right behind a command: for whatever that leaves in front, but not an agent.
  assert.ok(C.draftFits({ ...bash, ahead: true }, py));
  assert.ok(C.draftFits({ ...py, ahead: true }, bash));
  assert.ok(!C.draftFits({ ...bash, ahead: true }, agent));
  assert.ok(C.draftFits(null, bash));
});

test('every kind of target is named', () => {
  const l = (kind, name) => C.targetText({ kind, name }).label;
  assert.strictEqual(l('shell', 'bash'), 'Shell · bash');
  assert.strictEqual(l('agent', 'Claude'), 'Claude');
  assert.strictEqual(l('program', 'python3'), 'Input to python3');
  assert.strictEqual(l('program', ''), 'Input to the running program');
  assert.strictEqual(l('password', 'sudo'), 'Password for sudo');
  assert.strictEqual(l('fullscreen', 'vim'), 'vim: use the terminal');
  assert.strictEqual(C.targetText(null).label, 'Connecting…');
  assert.strictEqual(C.targetText({ kind: 'shell' }).send, 'Run');
  assert.strictEqual(C.targetText({ kind: 'agent' }).send, 'Send');
});

test('text a line editor would act on is pasted, not typed', () => {
  assert.ok(C.needsPaste('a\tb'));
  assert.ok(C.needsPaste('a\nb'));
  assert.ok(C.needsPaste('a\x1b[A'));
  assert.ok(!C.needsPaste('echo "naïve — 日本"'));
});

// ---- the shell's line on a real screen --------------------------------------
async function screen(cols, rows, data) {
  const t = new Terminal({ cols, rows, allowProposedApi: true });
  await new Promise((r) => t.write(data, r));
  return t;
}
const find = (t, p) => C.findShellLine(t.buffer.active, t.cols, p);

test('findShellLine: a draft the shell itself broke at the edge', async () => {
  const p = 'root@vm:/home/user/hearthbay# '; // 30 columns
  // bash redrawing after a resize: the row is filled, then "\r\n", so the
  // next one is not marked as wrapped.
  const t = await screen(41, 10, `out\r\n${p}echo draft-\r\nkept`);
  assert.deepStrictEqual(find(t, p), { row: 1, text: 'echo draft-kept' });
  const soft = await screen(41, 10, `out\r\n${p}echo draft-kept`);
  assert.deepStrictEqual(find(soft, p), { row: 1, text: 'echo draft-kept' });
});

test('findShellLine: a prompt learned at another width, or in another folder', async () => {
  // At 20 columns the shell broke it in two; at 60 it is whole again.
  const t = await screen(60, 10, 'root@vm:/tmp/some/where/wt# echo half');
  assert.strictEqual(find(t, 'ere/wt# ').text, 'echo half');
  assert.strictEqual(find(t, 'root@vm:~# ').text, 'echo half');
  assert.strictEqual(find(await screen(60, 10, 'root@vm:/tmp/some/where/wt# '), 'ere/wt# ').text, '');
  assert.strictEqual(find(t, 'mysql> '), null);
});

test('findShellLine: output under a command is not its line', async () => {
  const t = await screen(40, 10, '$ make\r\ncompiling\r\nName: ');
  assert.strictEqual(find(t, '$ '), null);
  const next = await screen(40, 10, '$ echo a\r\na\r\n$ ');
  assert.deepStrictEqual(find(next, '$ '), { row: 2, text: '' });
  assert.strictEqual(find(next, ''), null);
});

test('learnPrompt: the last row of a long line is not the prompt', async () => {
  const learn = (t, loose) => C.learnPrompt(t.buffer.active, t.cols, loose);
  // A file attached before the prompt was known; the shell broke its path at
  // the edge itself, so no row is marked as wrapped.
  const path = await screen(20, 10, 'vm# /tmp/uploads/abc\r\ndef/ghijklmnopqrstuv\r\ne50.png ');
  assert.strictEqual(learn(path, true), 'vm# ');
  assert.strictEqual(learn(await screen(20, 10, 'vm# /tmp/uploads/abcdef/ghijklmnopqrstuve50.png '), true), 'vm# ');
  // Its prompt is one that can't be told: then nothing is, not the wrong thing.
  assert.strictEqual(learn(await screen(20, 10, 'here we go /tmp/uplo\r\nads/e50.png '), true), '');
  // One like that on an idle line, short or over two rows.
  assert.strictEqual(learn(await screen(20, 10, 'out\r\nhere we go '), true), 'here we go ');
  assert.strictEqual(learn(await screen(20, 10, 'out\r\nhere we go again and again '), true), 'here we go again and again ');
  assert.strictEqual(learn(await screen(20, 10, 'out\r\nhere we go '), false), '');
});

// (Narrower, xterm cuts the cursor's line until the shell redraws it: that is
// covered with a real shell in e2e/chat-e2e.js.)
test('findShellLine survives a wider window', async () => {
  const p = 'me@box:~/some/where$ ';
  const t = await screen(30, 10, `${p}cat e2e/fake-agent.js`);
  t.resize(44, 10);
  assert.strictEqual(find(t, p).text, 'cat e2e/fake-agent.js');
});

test('an input box its agent left behind is nobody\'s', async () => {
  const rule = '─'.repeat(40);
  const box = `Inline Agent\r\n${rule}\r\n❯ \r\n${rule}\r\n  ? for shortcuts`;
  // In use: the cursor in the box, or parked on an empty spot below it.
  for (const s of [box + '\x1b[2A\r\x1b[2C', box + '\r\n']) {
    const t = await screen(40, 12, s);
    assert.ok(C.readClaudeInput(t.buffer.active, 12), 'live');
    assert.ok(A.detect(t.buffer.active, 12, {}));
  }
  // Suspended or killed: a prompt under it, a command typed there.
  for (const s of ['\r\n[1]+  Stopped\r\nme@box:~$ ', '\r\nme@box:~$ touch x', '\r\n>>> ', '\r\nPassword: ']) {
    const t = await screen(40, 12, box + s);
    assert.strictEqual(C.readClaudeInput(t.buffer.active, 12), null, JSON.stringify(s));
    assert.strictEqual(A.detect(t.buffer.active, 12, {}), null, JSON.stringify(s));
  }
});

test('a program run under a leftover box does not bring the agent back', async () => {
  const rule = '─'.repeat(40);
  const box = `${rule}\r\n❯ \r\n${rule}\r\n  ? for shortcuts`;
  const t = await screen(40, 12, `${box}\r\nme@box:~$ sleep 9\r\n`);
  const long = await screen(20, 12, `${rule.slice(20)}\r\n❯ \r\n${rule.slice(20)}\r\nme@box:~$ echo a long command`);
  assert.strictEqual(C.readClaudeInput(long.buffer.active, 12), null, 'a command that wraps');
  C.setKnownPrompt(PS);
  try {
    assert.strictEqual(C.readClaudeInput(t.buffer.active, 12), null);
    const live = await screen(40, 12, `${PS}claude\r\n${box}\r\n`);
    assert.ok(C.readClaudeInput(live.buffer.active, 12), 'the prompt above the box is its own launch');
  } finally { C.setKnownPrompt(''); }
});

test('tui-detect takes the server\'s word at once', () => {
  const rule = '─'.repeat(40);
  const lines = [rule, '❯ ', rule, '  ? for shortcuts', 'me@box:~$ '];
  assert.strictEqual(T.classify({ lines, cursorRow: 4, cursorCol: 10, adapter: 'claude', fg: 'shell' }).kind, 'shell');
  assert.deepStrictEqual([T.classify({ lines: [''], fg: 'program', running: 'codex' })].map((r) => [r.kind, r.agent]), [['agent', 'codex']]);
  const sw = new T.Switcher();
  sw.update(T.classify({ lines: [''], fg: 'program', running: 'codex' }), 0);
  assert.ok(sw.update(T.classify({ lines: ['$ '], fg: 'shell' }), 1), 'no waiting');
  assert.strictEqual(sw.kind, 'shell');
});

// ---- where the screen alone, or a careless reading of it, was wrong ---------
test('Windows: PowerShell and cmd by their shape, and nothing else for them', () => {
  const WPS = 'PS C:\\Users\\me> ';
  const w = (before, o) => target(pane({ noEcho: null, alt: false }), { prompt: WPS, before, busyMs: 5000, lastCmd: 'python.exe', ...o });
  for (const b of ['>>> ', '... ', '> ', 'sqlite> ', 'irb(main):001:0> ']) is(w(b), 'program', 'python');
  for (const b of [WPS, 'PS D:\\src> ', '(venv) PS D:\\src> ', '[srv]: PS C:\\> ', 'C:\\Users\\me>']) is(w(b), 'shell', '');
  is(w('me@pc:/mnt/c$ ', { lastCmd: 'wsl.exe' }), 'shell', 'wsl');
  is(w('me@pc:/mnt/c$ ls', { lastCmd: 'wsl.exe' }), 'shell', 'wsl');
  // Found running, its start not seen.
  is(target(pane({ noEcho: null }), { prompt: '', before: '>>> ' }), 'program', '');
  assert.ok(C.isWinPrompt(WPS) && !C.isWinPrompt('[me@box ~]> ') && !C.isWinPrompt('me@box:~$ '));
});

test('a password is asked for in more words than "Password:"', () => {
  for (const b of ["Password for 'https://me@github.com': ", 'Passwort: ', 'Mot de passe : ', 'Contraseña: ', 'Пароль: ', 'パスワード: ', '密码：', 'Enter PIN for key: ']) {
    is(target(pane({ noEcho: null }), { before: b, prompt: PS, busyMs: 900, lastCmd: 'git' }), 'password', 'git');
  }
  for (const b of ['Spinning: ', 'Reset the password? [y/N]: ', 'passwords ']) {
    is(target(pane({ noEcho: null }), { before: b, prompt: PS, busyMs: 900, lastCmd: 'x' }), 'program', 'x');
  }
});

test('pagers and editors take keys, whatever the screen they draw on', () => {
  for (const [cmd, row] of [['git', ':'], ['psql', '(END)'], ['systemctl', 'lines 1-23'], ['more', '--More--(12%)'], ['less', '/look'], ['top', '']]) {
    is(target(pane({ fg: 'program', cmd }), { before: row }), 'fullscreen', cmd);
  }
  // less fills the row above to the edge: its ":" reads as that line's end.
  is(target(pane({ fg: 'program', cmd: 'git' }), { before: 'a full row of text :', row: ':' }), 'fullscreen', 'git');
  is(target(pane({ fg: 'program', cmd: 'python3' }), { before: 'Name:', row: 'Name:' }), 'program', 'python3');
  is(target(null, { before: ':', busyMs: 900, lastCmd: 'git' }), 'fullscreen', 'git');
});

test('no pane feed: typing on the shell\'s line under what an agent left', () => {
  // The screen still reads as the agent; the line starts with the window's prompt.
  is(target(null, { looksAgent: 'claude', prompt: PS, before: PS + 'sleep' }), 'shell', '');
  is(target(null, { looksAgent: 'claude', prompt: '❯ ', before: '❯ fix it' }), 'agent', 'Claude');
  // Windows sees the alternate screen, not who draws on it.
  is(target(pane({ fg: 'program', alt: true, noEcho: null }), { before: '', busyMs: 900, lastCmd: 'vim' }), 'fullscreen', 'vim');
});

test('a program that only looks like an agent is not one', () => {
  is(target(pane({ fg: 'program', cmd: 'python3' }), { before: 'Name: ', looksAgent: 'generic' }), 'program', 'python3');
  is(target(pane({ fg: 'program', cmd: 'ssh' }), { before: '', looksAgent: 'claude' }), 'agent', 'Claude');
  is(target(null, { before: 'Name: ', prompt: PS, looksAgent: 'generic', busyMs: 900, lastCmd: 'npm' }), 'program', 'npm');
});

test('a draft for one program or agent does not go to the next unasked', () => {
  const t = (kind, name, by = 'pane') => ({ kind, name, by });
  assert.ok(!C.draftFits(t('program', 'apt'), t('program', 'rm')));
  assert.ok(C.draftFits(t('program', ''), t('program', 'rm')));
  assert.ok(!C.draftFits(t('agent', 'Claude'), t('agent', 'Codex')));
  assert.ok(C.draftFits(t('agent', 'Agent', 'screen'), t('agent', 'Claude')), 'the first name was a guess');
});

test('lineTail: text right of the cursor, not a shell\'s own suggestion', async () => {
  const tail = async (s, cols = 40) => { const t = await screen(cols, 6, s); return C.lineTail(t.buffer.active, cols); };
  assert.strictEqual(await tail('$ rm build\r\x1b[2C'), 'rm build');
  assert.strictEqual(await tail('$ rm build\r\x1b[4C'), ' build');
  assert.strictEqual(await tail('$ rm build'), '');
  assert.strictEqual(await tail('$ echo a line that wraps\x1b[A\r\x1b[7C', 20), 'a line that wraps');
  for (const grey of ['\x1b[90m', '\x1b[2m', '\x1b[38;5;240m', '\x1b[38;2;110;110;110m']) {
    assert.strictEqual(await tail(`$ gi${grey}t status\x1b[0m\r\x1b[4C`), '', JSON.stringify(grey));
  }
  assert.strictEqual(await tail('$ ls              12:30\r\x1b[4C'), '', 'a prompt on the right');
});

test('a status line that starts like the prompt leaves a live agent alone', async () => {
  const rule = '─'.repeat(40);
  const live = async (prompt, status, runs) => {
    C.setKnownPrompt(prompt, runs);
    try { return !!C.readClaudeInput((await screen(40, 12, `${prompt}claude\r\n${rule}\r\n❯ \r\n${rule}\r\n${status}\r\n`)).buffer.active, 12); } finally { C.setKnownPrompt(''); }
  };
  assert.ok(await live('$ ', '$0.12 so far'));
  assert.ok(await live('➜  dir ', '➜  dir git:(main) Opus', true), 'the server sees the agent');
  assert.ok(!(await live('➜  dir ', '➜  dir npm test', false)));
});
