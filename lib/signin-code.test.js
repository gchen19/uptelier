'use strict';
// lib/signin-code.js: which code may be typed into which window. With real
// terminals: lib/signin-code.integration.test.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { SigninCode, looksLikeCode, fromPs, reader, asksIn, processes } = require('./signin-code');
const { takesCode } = require('../public/signin.js');

// What something costs, in ms: const ms = cost(); ...; ms(). The clock also
// counts what a busy computer does meanwhile, the processor time also node's
// other threads. It is never more than either.
const cost = () => {
  const t = performance.now(), c = process.cpuUsage().user;
  return () => Math.min(performance.now() - t, (process.cpuUsage().user - c) / 1000);
};
const CODE = 'CANARY-code_1#state-2';
const ASK = 'Enter the authorization code displayed in your browser: ';

test('what looks like a code', () => {
  for (const ok of [
    'Abc1-_x9.Q#5aea0000-dd3b_494b', // Claude: code#state
    Buffer.from('{"code":"x","state":"y"}'.repeat(20)).toString('base64'), `${'QUJD'.repeat(8)}==`, 'ab+/cd==', // aws login --remote
    '4/0AQlEd8x_made-up~value.123', '4%2F0Amade-up', '1234', 'x'.repeat(4096),
    '-Abc123_x', '_Abc123-x', '--Ab', '-rf1', '_-_1', `-${'x'.repeat(4095)}`, // random base64url begins with these, too
  ]) assert.ok(looksLikeCode(ok), ok.slice(0, 40));
  for (const bad of [
    '', 'abc', 'x'.repeat(4097), 'two words', ' abcd', 'abcd ', 'abcd\n', 'abcd\nreboot', 'abcd\r', 'a\tbcd', '/bin/sh', './run', '~/run', '#abcd', '%1234', '=abcd', '+abcd', '.abcd', '~abcd', '----', '_-_-', `-${'x'.repeat(4096)}`, '-a b', '-ab;c',
    'a;reboot', 'a|shx', 'a&bcd', '$(id)', 'a$(id)', 'a`id`', 'a>bcd', 'a<bcd', 'a\'bcd', 'a"bcd', 'a\\bcd', 'a!bcd', 'a*bcd', 'a?bcd', 'a{b,c}', 'a\x1b[201~', 'abcd\u202e', '\u0430bcd', 'abcd\0', null, 5, ['abcd'], { a: 1 },
  ]) assert.ok(!looksLikeCode(bad), JSON.stringify(bad));
});

// --- who reads ---------------------------------------------------------------------

// [pid, ppid, pgid, tpgid, tty, words, piped, exe]
const table = (...rows) => rows.map(([pid, ppid, pgid, tpgid, tty, args, piped = false, exe = '']) => ({ pid, ppid, pgid, tpgid, tty, args: args.split(' '), exe, piped }));
const SH = { shell: true, agent: null }, PROGRAM = { shell: false, agent: null };

test('a shell that reads commands is one wherever it was started', () => {
  for (const [name, rows, want] of [
    ['at its prompt', table([1, 0, 1, 1, 't1', '-bash']), SH],
    ['a program', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'aws login --remote']), PROGRAM],
    ['bash in bash', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'bash']), SH],
    ['a program in that one', table([1, 0, 1, 6, 't1', '-bash'], [5, 1, 5, 6, 't1', 'bash'], [6, 5, 6, 6, 't1', 'gcloud auth login']), PROGRAM],
    ['a script', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'bash install.sh']), PROGRAM],
    ['a script that started a shell for itself', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'bash install.sh'], [6, 5, 5, 5, 't1', 'bash', true]), PROGRAM],
    ['a shell without job control', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'env X=1 make'], [6, 5, 5, 5, 't1', 'sh -i']), SH],
    ['sudo -s, in the same terminal', table([1, 0, 1, 6, 't1', '-bash'], [5, 1, 5, 6, 't1', 'sudo -s'], [6, 5, 6, 6, 't1', '/bin/bash']), SH],
    ['sudo -s, with one of its own', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'sudo -s'], [6, 5, 6, 7, 't2', 'sudo -s'], [7, 6, 7, 7, 't2', '/bin/bash']), SH],
    ['... and a program in that', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'sudo -s'], [6, 5, 6, 8, 't2', 'sudo -s'], [7, 6, 7, 8, 't2', '/bin/bash'], [8, 7, 8, 8, 't2', 'aws login --remote']), PROGRAM],
    ['poetry shell in sudo', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'sudo -s'], [6, 5, 6, 8, 't2', '/bin/bash'], [8, 6, 8, 8, 't2', 'python /usr/bin/poetry shell'], [9, 8, 9, 9, 't3', '/bin/zsh -i']), SH],
    ['under one without a terminal', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'x'], [6, 5, 6, -1, null, 'y'], [7, 6, 7, 7, 't2', 'fish']), SH],
    ['the program has just gone', table([1, 0, 1, 5, 't1', '-bash']), SH],
    ['an agent', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'claude --resume x'], [6, 5, 6, 6, 't2', 'bash']), { shell: false, agent: 'claude' }],
    ['an agent as root', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'sudo claude'], [7, 5, 7, 7, 't2', 'node /usr/bin/codex']), { shell: false, agent: 'codex' }],
    ['somebody else\'s shell beside it', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'aws login'], [9, 0, 9, 9, 't9', '-bash']), PROGRAM],
    ['a shell in the background', table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'aws login'], [7, 1, 7, 5, 't1', 'bash']), PROGRAM],
  ]) assert.deepStrictEqual(reader(rows, 1), want, name);
  for (const rows of [null, [], table([1, 0, 1, -1, 't1', '-bash']), table([1, 0, 1, 1, null, '-bash'])]) assert.strictEqual(reader(rows, 1), null, 'can\'t be told');
  // Parents that go in a circle (a pid was used again) end all the same.
  assert.deepStrictEqual(reader(table([1, 6, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'x'], [6, 5, 6, 6, 't2', 'y']), 1), PROGRAM);
});

test('a shell under another name, or with the terminal as its script', () => {
  const one = (args, { exe, piped } = {}) => reader(table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', args, piped, exe]), 1);
  for (const [args, exe] of [
    ['rbash'], ['-rbash'], ['./rbash --norc', 'bash'], ['myprog', 'bash'], ['myprog --norc', 'bash'], ['myprog', 'zsh-5.9'], ['x', 'bash-static'], ['ksh93'], ['yash'],
    ['busybox sh'], ['/bin/busybox ash -i', 'busybox'], ['busybox.static hush'], ['sh', 'busybox'], ['toybox sh'],
    ['bash -'], ['bash -s'], ['bash -s arg'], ['sh -es -- x'], ['bash --norc /dev/stdin'], ['bash /dev/tty'], ['bash /dev/fd/0'], ['dash /dev/pts/3'], ['sh /proc/self/fd/0'], ['busybox sh /dev/stdin'], ['myprog /dev/tty', 'bash'],
  ]) assert.deepStrictEqual(one(args, { exe }), SH, args);
  for (const [args, exe] of [
    ['busybox vi'], ['busybox'], ['busybox sh x.sh'], ['myprog x.sh', 'bash'], ['myprog', 'node'], ['bash -c x /dev/stdin'], ['bash -c x -s'], ['bash x.sh /dev/tty'], ['bash x.sh -s'], ['bash - x.sh'], ['bash /dev/fd/63'], ['aws login --remote', 'python3.12'], ['shutdown1'], ['fishing'], ['cmd2'],
  ]) assert.deepStrictEqual(one(args, { exe }), PROGRAM, args);
  // With a pipe as its input: who feeds it?
  assert.deepStrictEqual(one('bash', { piped: true }), PROGRAM);
  assert.deepStrictEqual(one('bash /dev/tty', { piped: true }), SH, 'it opens the terminal itself');
  const root = [1, 0, 1, 5, 't1', '-bash'];
  assert.deepStrictEqual(reader(table(root, [5, 1, 5, 5, 't1', 'cat'], [6, 1, 5, 5, 't1', 'bash', true]), 1), SH, 'cat | bash');
  assert.deepStrictEqual(reader(table(root, [5, 1, 5, 5, 't1', 'cat'], [6, 1, 5, 5, 't1', 'tee x', true], [7, 1, 5, 5, 't1', 'sudo -E x', true], [8, 7, 5, 5, 't1', 'bash -s', true]), 1), SH, 'further down the line');
  assert.deepStrictEqual(reader(table(root, [6, 1, 5, 5, 't1', 'bash', true], [7, 6, 5, 5, 't1', 'aws login --remote']), 1), PROGRAM, 'curl | bash, and the installer asks');
  assert.deepStrictEqual(reader(table(root, [5, 1, 5, 5, 't1', 'claude'], [6, 5, 5, 5, 't1', 'bash', true]), 1), { shell: false, agent: 'claude' }, 'the shell an agent keeps');
});

test('from the lines of ps', () => {
  const rows = fromPs('  501     1   501   620 ttys001  -zsh\n  620   501   620   620 ttys001  bash --norc\n  700     1   700     0 ??       /usr/sbin/cron\nrubbish\n');
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(rows[2].tty, null);
  assert.deepStrictEqual(reader(rows, 501), SH);
  assert.deepStrictEqual(reader(fromPs('1 0 1 5 ttys001 -zsh\n5 1 5 5 ttys001 bash install.sh'), 1), PROGRAM);
});

test('on Linux the processes are read', { skip: process.platform !== 'linux' && 'needs /proc' }, async () => {
  const me = (await processes()).find((r) => r.pid === process.pid);
  assert.strictEqual(me.ppid, process.ppid);
  if (me.tty) assert.strictEqual(me.exe, path.basename(fs.realpathSync(process.execPath)));
  assert.strictEqual(await processes('win32'), null);
});

// --- what the text says ---------------------------------------------------------------

test('the question has to be the last word', () => {
  const box = ['◆  Paste the code here:', '│  _'.replace('_', ' '), '└'];
  for (const [name, lines, cols, agent] of [
    ['aws', ['$ aws login --remote', 'https://x.test/a', '', ASK]],
    ['blank rows under it', [ASK, '', '', '']],
    ['in a frame', box],
    ['a frame with a field', ['│ Enter the code:', '│ > ', '╰──────']],
    ['and the keys', ['? Paste the token here:', '  esc to cancel']],
    ['on a phone, over two rows', ['Enter the authorization code displayed in you', 'r browser:'], 45],
    ['... with the space at the edge', ['Enter the authorization code displayed in your', 'browser:'], 47],
    ['Claude', ['Paste code here if prompted', ' >  ', '', ' esc to go back'], 80, 'claude'],
  ]) assert.ok(asksIn(lines.join('\n'), cols || 80, agent), name);
  // As the programs print it.
  const real = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', 'signin', `${n}.txt`), 'utf8');
  assert.ok(asksIn(real('aws-login-remote'), 45, null));
  assert.ok(asksIn(real('claude'), 45, 'claude'));
  for (const [name, lines, cols, agent] of [
    ['nothing', ['']],
    ['no question', ['Working...']],
    ['answered', [`${ASK}abcd1234`]],
    ['a prompt nobody knows', [ASK, 'λ']],
    ['a prompt of signs only', [ASK, '>>>']],
    ['a bare one', [ASK, '>']],
    ['output since', [ASK, 'Checking the code']],
    ['done', [ASK, 'Successfully logged in', '']],
    ['a known prompt', [ASK, 'me@pc:~$']],
    ['far above', [ASK, ...Array(20).fill('│')]],
    ['Claude\'s own message box', ['  Paste the code here:', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ? for shortcuts'], 40, 'claude'],
  ]) assert.ok(!asksIn(lines.join('\n'), cols || 80, agent), name);
});

test('an agent\'s message box is no field, whatever is under it', () => {
  const Q = '  Then paste the code here:', R = '─'.repeat(40);
  for (const foot of [[], ['  esc to clear'], ['  ctrl+t to hide todos'], ['  ? for shortcuts'], ['  enter to send', '  tab to complete']]) {
    for (const [name, box] of [
      ['lines', [R, '❯ ', R]], ['with blank rows', ['', R, '❯\u00a0', '', '', R]], ['a frame', [`╭${'─'.repeat(38)}╮`, `│ > ${' '.repeat(35)}│`, `╰${'─'.repeat(38)}╯`]],
      ['half blocks', ['▄'.repeat(40), ' > ', '▀'.repeat(40)]], ['dashed lines', ['╌'.repeat(40), '❯ ', '╌'.repeat(40)]], ['a dashed frame', [`╭${'┄'.repeat(38)}╮`, '│ > ', `╰${'┄'.repeat(38)}╯`]], ['a name in its line', ['──── my task ──', '❯ ', R]], ['its upper line only', [R, '❯ ']], ['its lower line only', ['❯ ', R]], ['the longer line of a wide screen', [R, '─────', '❯ ', R, '─────']],
    ]) for (const cols of [40, 80]) assert.ok(!asksIn([Q, ...box, ...foot].join('\n'), cols, 'claude'), `${name} ${foot} ${cols}`);
    // The question is what somebody has written in it, or is under it.
    assert.ok(!asksIn([R, '❯ paste the code here:', R, ...foot].join('\n'), 80, 'claude'), foot.join());
    assert.ok(!asksIn(['x', R, '❯ ', R, ...foot, Q].join('\n'), 80, 'claude'), foot.join());
  }
  // One that an agent before it left there, and its lines above, are none.
  const page = fs.readFileSync(path.join(__dirname, 'fixtures', 'signin', 'claude.txt'), 'utf8');
  for (const cols of [45, 80]) assert.ok(asksIn([R, '❯ ', R, '  ? for shortcuts', page].join('\n'), cols, 'claude'), cols);
  assert.ok(asksIn(['❯ /login', R, ' Login', '', ' Paste code here if prompted >', '', ' Esc to cancel'].join('\n'), 80, 'claude'));
  // Any other program may draw a frame.
  assert.ok(asksIn(['Enter the code:', `╭${'─'.repeat(38)}╮`, `│ > ${' '.repeat(35)}│`, `╰${'─'.repeat(38)}╯`].join('\n'), 80, null));
});

test('hostile text costs little', () => {
  for (const line of ['| ', '│ > ', ' ', '─', '╌', 'enter paste code ', `${ASK}`, '── ❯ ', '▀', 'https://a.dev/)', '>']) {
    const text = Array(1000).fill(line.repeat(Math.ceil(200 / line.length))).join('\n');
    const ms = cost();
    asksIn(text, 200, 'claude');
    asksIn(text.replace(/\n/g, ''), 200, null);
    assert.ok(ms() < 400, `${JSON.stringify(line)} ${ms()}`);
  }
});

test('an agent takes the code of its own page only', () => {
  assert.ok(takesCode('claude', 'claude.ai'));
  assert.ok(takesCode('claude', 'platform.claude.com'));
  for (const [agent, host] of [['claude', 'us-east-1.signin.aws.amazon.com'], ['claude', 'claude.ai.evil.test'], ['claude', 'evilclaude.ai'], ['claude', ''], ['claude', undefined], ['codex', 'claude.ai'], ['codex', 'auth.openai.com'], ['aws', 'us-east-1.signin.aws.amazon.com'], ['', ''], [null, 'claude.ai']]) assert.ok(!takesCode(agent, host), `${agent} ${host}`);
});

// --- the whole -----------------------------------------------------------------------

function setup(over = {}) {
  const t = { pasted: [], facts: { uid: 'w1', pid: 1 }, screen: ASK, st: { fg: 'program', agent: null }, rows: table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'aws login --remote']), ...over };
  t.s = new SigninCode({
    facts: async () => (typeof t.facts === 'function' ? t.facts() : t.facts), capture: async () => t.screen, cols: async () => 80,
    paste: t.paste || (async (...a) => { t.pasted.push(a); }), state: async () => t.st, table: async () => t.rows, platform: t.platform || 'linux',
  });
  t.send = async (more = {}) => {
    const r = await t.s.send({ session: 'main', index: '3', uid: 'w1', text: CODE, host: 'x.test', submit: true, ...more });
    assert.ok(!JSON.stringify(r).includes('CANARY'));
    return [r.status, r.body.code || r.body.ok];
  };
  return t;
}

test('sent where it is asked for, and nowhere else', async () => {
  const ok = setup();
  assert.deepStrictEqual(await ok.send(), [200, true]);
  assert.deepStrictEqual(ok.pasted, [['main:3', CODE, { submit: true }]]);
  const CLAUDE = { st: { fg: 'program', agent: 'claude' }, rows: table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'claude']), screen: 'Paste code here if prompted\n > ' };
  assert.deepStrictEqual(await setup(CLAUDE).send({ host: 'claude.ai' }), [200, true]);
  assert.deepStrictEqual(await setup({ st: { fg: null, agent: null }, facts: { uid: 'w1', pid: 0 }, rows: null }).send(), [200, true], 'where only the text can tell');
  assert.deepStrictEqual(await setup({ rows: null, platform: 'win32' }).send(), [200, true], 'Windows never says what runs in it');
  for (const [name, over, more, want] of [
    ['a shell', { st: { fg: 'shell' } }, {}, [409, 'NOT_ASKED']],
    ['a shell, and nothing else is known', { st: { fg: 'shell' }, facts: { uid: 'w1' }, rows: null }, {}, [409, 'NOT_ASKED']],
    ['a shell in it', { rows: table([1, 0, 1, 5, 't1', '-bash'], [5, 1, 5, 5, 't1', 'su'], [6, 5, 6, 6, 't2', 'bash']) }, {}, [409, 'NOT_ASKED']],
    ['what runs there can\'t be read just now', { st: { fg: null, agent: null }, rows: null }, {}, [409, 'NOT_ASKED']],
    ['... on a Mac', { rows: null, platform: 'darwin' }, {}, [409, 'NOT_ASKED']],
    ['no question', { screen: 'x' }, {}, [409, 'NOT_ASKED']],
    ['an agent, another page', CLAUDE, {}, [409, 'NOT_ASKED']],
    ['an agent, its host as something else', CLAUDE, { host: ['claude.ai'] }, [409, 'NOT_ASKED']],
    ['an agent that asks for nothing', { ...CLAUDE, screen: '❯ \n? for shortcuts' }, { host: 'claude.ai' }, [409, 'NOT_ASKED']],
    ['an agent nobody told', { ...CLAUDE, st: { fg: 'program', agent: null } }, {}, [409, 'NOT_ASKED']],
    ['no uid', {}, { uid: undefined }, [400, 'NO_WINDOW']],
    ['another window', {}, { uid: 'w2' }, [409, 'OTHER_WINDOW']],
    ['a window without a name', { facts: { uid: null, pid: 1 } }, {}, [409, 'OTHER_WINDOW']],
    ['gone', { facts: null }, {}, [404, 'WINDOW_ENDED']],
    ['no code', {}, { text: 'reboot now CANARY' }, [400, 'NOT_A_CODE']],
  ]) {
    const t = setup(over);
    assert.deepStrictEqual(await t.send(more), want, name);
    assert.deepStrictEqual(t.pasted, [], name);
  }
});

test('refused for a shell: where the code may be asked for all the same, that is said', async () => {
  const answer = async (over) => {
    const t = setup(over), r = await t.s.send({ session: 'main', index: '3', uid: 'w1', text: CODE, host: 'x.test', submit: true });
    assert.deepStrictEqual([r.status, r.body.code, t.pasted], [409, 'NOT_ASKED', []]);
    return r.body.error;
  };
  // "curl ... | bash" while its own `read </dev/tty` waits: its input is the terminal.
  const pipe = table([1, 0, 1, 5, 't1', '-bash'], [6, 1, 5, 5, 't1', 'bash']);
  assert.match(await answer({ rows: pipe }), /^A shell is in front .* If an installer there still waits for the code, paste it in the terminal\.$/);
  // Not at the window's own prompt: there it would run.
  assert.doesNotMatch(await answer({ st: { fg: 'shell' }, rows: table([1, 0, 1, 1, 't1', '-bash']) }), /paste/);
});

test('the window is looked at again after its text was read', async () => {
  let n = 0;
  const t = setup({ facts: () => ({ uid: n++ ? 'w2' : 'w1', pid: 1 }) });
  assert.deepStrictEqual(await t.send(), [409, 'OTHER_WINDOW']);
  assert.deepStrictEqual(t.pasted, []);
});

test('one at a time in a window, and free again after an error', async () => {
  let go;
  const t = setup({ paste: () => new Promise((r) => { go = r; }) });
  const first = t.send();
  while (!go) await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(await t.send(), [409, 'BUSY']);
  go();
  assert.deepStrictEqual(await first, [200, true]);
  const e = setup({ paste: async () => { throw new Error('paste-buffer failed'); } });
  for (let i = 0; i < 2; i++) await assert.rejects(e.send(), /^Error: paste-buffer failed$/);
});
