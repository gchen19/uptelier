'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const custom = require('./agents/custom');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-custom-')));
const envWith = (obj, extra = {}) => {
  const f = path.join(tmp, `a-${Math.random().toString(36).slice(2)}.json`);
  if (obj !== undefined) fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return { UPTELIER_AGENTS_FILE: f, ...extra };
};

test('custom agents: a minimal entry gets sensible defaults', () => {
  const { list, errors } = custom.build(envWith({ aider: { cmd: 'aider --no-pretty', prompt: '>', box: 'line', commands: ['/add  Add files', { name: '/drop', desc: 'Drop' }] } }));
  assert.deepStrictEqual(errors, []);
  const a = list[0];
  assert.strictEqual(a.id, 'aider');
  assert.strictEqual(a.label, 'aider');
  assert.strictEqual(a.cmd, 'aider --no-pretty');
  assert.ok(a.proc.test('/opt/homebrew/bin/python3 /opt/homebrew/bin/aider --no-pretty'));
  assert.ok(a.proc.test('aider'));
  assert.ok(!a.proc.test('vim aider-notes.md'));
  assert.deepStrictEqual(a.client.box, ['line']);
  assert.deepStrictEqual(a.commands.map((c) => c.name), ['add', 'drop']);
  assert.strictEqual(a.commands[0].desc, 'Add files');
  assert.ok(!('cmd' in a.client), 'the browser never gets the command');
});

test('custom agents: bad entries are reported and skipped, good ones kept', () => {
  const { list, errors } = custom.build(envWith({
    claude: { cmd: 'x' }, 'Bad Id': {}, ok: { cmd: 'ok' }, broken: { screen: '/([/' }, wrongbox: { box: 'hexagon' },
  }));
  assert.deepStrictEqual(list.map((a) => a.id), ['ok']);
  assert.strictEqual(errors.length, 4, errors.join('\n'));
  const j = custom.build(envWith('{ not json'));
  assert.deepStrictEqual(j.list, []);
  assert.match(j.errors[0], /not valid JSON/);
});

test('custom agents: env JSON merges over the file; no file is fine', () => {
  const env = envWith({ a1: { cmd: 'a1' } }, { UPTELIER_AGENTS: JSON.stringify({ a2: { cmd: 'a2', label: 'Two' } }) });
  assert.deepStrictEqual(custom.build(env).list.map((a) => a.id), ['a1', 'a2']);
  assert.deepStrictEqual(custom.build(envWith(undefined)), { list: [], errors: [] });
});

test('custom agents: edits to the file apply without a restart', () => {
  const env = envWith({ one: { cmd: 'one' } });
  const quiet = () => {};
  assert.deepStrictEqual(custom.load(env, quiet).list.map((a) => a.id), ['one']);
  fs.writeFileSync(env.UPTELIER_AGENTS_FILE, JSON.stringify({ one: { cmd: 'one' }, two: { cmd: 'two' } }));
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(env.UPTELIER_AGENTS_FILE, t, t);
  assert.deepStrictEqual(custom.load(env, quiet).list.map((a) => a.id), ['one', 'two']);
});

test('custom agents: launch, process detection and commands through the registry', () => {
  const f = path.join(tmp, 'reg.json');
  fs.writeFileSync(f, JSON.stringify({ aider: { label: 'Aider', cmd: 'aider', commands: ['/add Add'] }, repl: { cmd: 'node fake.js', process: '/fake\\.js/' } }));
  const prev = process.env.UPTELIER_AGENTS_FILE;
  process.env.UPTELIER_AGENTS_FILE = f;
  try {
    const agents = require('./agents');
    assert.strictEqual(agents.agentForCommand('aider --model x'), 'aider');
    const l = agents.launch('aider', {}, { platform: 'darwin' });
    assert.deepStrictEqual(l, { line: 'command aider', agent: 'aider', record: { agent: 'aider' } });
    // A button whose command is an interpreter: the tool id says which agent.
    assert.strictEqual(agents.launch('node fake.js', {}, { platform: 'darwin', tool: 'repl' }).agent, 'repl');
    assert.strictEqual(agents.launch('node other.js', {}, { platform: 'darwin' }).agent, null);
    const rows = agents.parsePs('  10 1 -zsh\n  11 10 node /x/fake.js\n  12 1 aider\n');
    assert.strictEqual(agents.detectAgentProcess(10, rows), 'repl');
    assert.deepStrictEqual(agents.findAgentProcess(10, 'repl', rows), { pid: 11, args: 'node /x/fake.js' });
    assert.deepStrictEqual(agents.commandList('aider', null, '/tmp').map((c) => c.name), ['add']);
    assert.strictEqual(agents.get('aider').label, 'Aider');
  } finally {
    if (prev === undefined) delete process.env.UPTELIER_AGENTS_FILE; else process.env.UPTELIER_AGENTS_FILE = prev;
  }
});

test('custom agents: any character can be the prompt, a backslash too', () => {
  const { customAdapter } = require('../public/agents');
  for (const prompt of ['\\', ']', '^', '-', '>\\']) assert.doesNotThrow(() => customAdapter({ id: 'mine', prompt }), prompt);
});
