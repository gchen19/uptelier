'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { oneLine, topicFromTitle, topicOf, displayName, TOPIC_MAX } = require('./window-topic');

const at = { host: 'workstation.local', words: ['proj', 'aider'] };
const topic = (t) => topicFromTitle(t, at);

test('a title that names a topic, without what stands in front of it', () => {
  for (const t of ['✳ PyPI release 0.0.2', '⠋ PyPI release 0.0.2', '◐  PyPI release 0.0.2', '· PyPI release 0.0.2', 'Administrator: PyPI release 0.0.2',
    'Administrator:  ✳ PyPI release 0.0.2', ' PyPI\trelease 0.0.2\n']) assert.strictEqual(topic(t), 'PyPI release 0.0.2', t);
  for (const t of ['(Ultra) Serial terminal review', '#236 password toggle', '"quoted" bug', '/compact forgets the plan', 'proj: fix the login', 'Claude hooks on Windows',
    'a | b', 'node upgrade', 'Fix MINGW64: build', 'MINGW64: fix the build', 'Ready for release', 'Release 1.2.exe-free']) assert.strictEqual(topic(t), t);
  assert.strictEqual(topic('OC | Fix the login'), 'Fix the login');
  assert.strictEqual(topic('OC | a | b'), 'a | b');
});

test('titles that say nothing', () => {
  for (const t of ['', '   ', null, undefined, '✳', '✳ Claude Code', 'claude', 'GitHub Copilot', '🤖 GitHub Copilot', 'OpenCode', 'OC | ', 'proj', '⠋ proj', 'PROJ', 'aider',
    'workstation', 'workstation.local', 'WorkStation.lan', 'Qwen - proj', '◐ Qwen - proj', 'proj - Claude Code', 'Gemini - proj',
    '◇  Ready (proj)     ', '✦  Working… (proj)', '✋  Action Required (proj)', 'Working...',
    'crush /path/to/proj', 'crush ~/x', 'claude --resume', 'command claude --settings "/x y"', '/usr/bin/vim', '/Users/x/My Project', '~/dev', '~', 'C:\\work\\my dir',
    'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'Administrator: C:\\WINDOWS\\system32\\cmd.exe', 'Administrator: Windows PowerShell', 'cmd.exe', 'bash',
    'sam@workstation: ~/dev/proj', 'sam@box', 'MINGW64:/c/work/my dir', 'MINGW64:~', 'MSYS:/tmp/x', 'UCRT64:/c/x', 'npm exec @openai/codex']) assert.strictEqual(topic(t), '', String(t));
  // Nothing known about the window: still no crash, and no empty name matches.
  assert.strictEqual(topicFromTitle('x'), 'x');
});

test('the command line of a custom agent is no topic', () => {
  const custom = (t) => topicFromTitle(t, { ...at, programs: ['aider'] });
  for (const t of ['aider --model sonnet', 'aider -m x', 'aider ~/x', 'command aider ./x']) assert.strictEqual(custom(t), '', t);
  for (const t of ['aider - fix the login', 'aider for the docs', 'proj /login is slow']) assert.strictEqual(custom(t), t);
  assert.deepStrictEqual(topicOf({ agent: 'aider', title: 'aider --model sonnet', programs: ['aider'] }), { topic: '', topicSource: '' });
});

test('tmux-windows prints "_" for a sign', () => {
  for (const t of ['_ Claude Code', '_ proj', '_ Qwen - proj', '_  Ready (proj)', '__  Working_ (proj)', '_']) assert.strictEqual(topic(t), '', t);
  assert.strictEqual(topic('_ PyPI release'), 'PyPI release');
  assert.strictEqual(topic('_private fields'), '_private fields');
});

test('one line, no control characters, at most 120 long', () => {
  assert.strictEqual(oneLine('a\u0000b\r\n c\u0085d\u2028e\u202ef'), 'a b c d ef');
  assert.strictEqual(oneLine('x'.repeat(500)).length, TOPIC_MAX);
  const cut = oneLine('x'.repeat(TOPIC_MAX - 1) + '🚀');
  assert.strictEqual(cut, 'x'.repeat(TOPIC_MAX - 1), 'not half an emoji');
  assert.ok(topic('OC | ' + 'y'.repeat(500)).length <= TOPIC_MAX);
});

test('the agent\'s own name wins over the title; a shell has no topic', () => {
  const title = '✳ From the title';
  assert.deepStrictEqual(topicOf({ agent: 'claude', session: { name: '🚀 Mine\n', source: 'user' }, title }), { topic: '🚀 Mine', topicSource: 'user' });
  assert.deepStrictEqual(topicOf({ agent: 'claude', title }), { topic: 'From the title', topicSource: 'terminal' });
  assert.deepStrictEqual(topicOf({ agent: 'claude', session: { name: ' ', source: 'user' }, title: 'Claude Code' }), { topic: '', topicSource: '' });
  assert.deepStrictEqual(topicOf({ agent: null, session: { name: 'x', source: 'user' }, title }), { topic: '', topicSource: '' });
});

test('displayName: the user\'s title, the topic, the engine\'s name, the address', () => {
  const w = { session: 'hub', index: 3, name: 'win' };
  assert.strictEqual(displayName(w, { title: 'T', topic: 'P' }), 'T');
  assert.strictEqual(displayName(w, { title: '', topic: 'P' }), 'P');
  assert.strictEqual(displayName(w), 'win');
  assert.strictEqual(displayName({ ...w, name: '' }, { title: null, topic: undefined }), 'hub:3');
});
