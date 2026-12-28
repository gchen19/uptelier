const test = require('node:test');
const assert = require('node:assert');
const T = require('../public/tui-detect.js');

const pad = (lines, rows = 24) => [...Array(Math.max(0, rows - lines.length)).fill(''), ...lines];
const scr = (lines, extra = {}) => {
  const l = pad(lines);
  return { lines: l, cursorRow: extra.cursorRow ?? l.length - 1, cursorCol: extra.cursorCol, ...extra };
};
const rule = '─'.repeat(40);

test('agentFromCommand: agent CLIs, launchers, one-shots', () => {
  assert.strictEqual(T.agentFromCommand('claude'), 'claude');
  assert.strictEqual(T.agentFromCommand('claude --continue'), 'claude');
  assert.strictEqual(T.agentFromCommand('C:\\Users\\me\\.local\\bin\\claude.exe'), 'claude');
  assert.strictEqual(T.agentFromCommand('npx @anthropic-ai/claude-code'), 'claude');
  assert.strictEqual(T.agentFromCommand('wsl claude'), 'claude');
  assert.strictEqual(T.agentFromCommand('FOO=1 gemini -m pro'), 'gemini');
  assert.strictEqual(T.agentFromCommand('agy --mode plan'), 'agy');
  assert.strictEqual(T.agentFromCommand('/home/u/.local/bin/agy'), 'agy');
  assert.strictEqual(T.agentFromCommand('opencode --auto'), 'opencode');
  assert.strictEqual(T.agentFromCommand('npx @opencode/cli'), 'opencode');
  for (const c of ['agy -p "x"', 'agy models', 'opencode run x', 'opencode serve', 'cat agy']) assert.strictEqual(T.launchFromCommand(c), null, c);
  assert.strictEqual(T.agentFromCommand('gh copilot'), 'copilot');
  assert.strictEqual(T.agentFromCommand('aider --model sonnet'), 'generic');
  assert.strictEqual(T.agentFromCommand('ollama run llama3'), 'generic');
  assert.strictEqual(T.agentFromCommand('claude --version'), null, 'prints and exits');
  assert.strictEqual(T.agentFromCommand('claude -p "hi"'), null, 'print mode, no TUI');
  assert.strictEqual(T.agentFromCommand('ollama list'), null);
  assert.strictEqual(T.agentFromCommand('q'), null, 'a bare q is not Amazon Q');
  assert.strictEqual(T.agentFromCommand('cat claude.md'), null);
  assert.strictEqual(T.agentFromCommand('git commit -m claude'), null);
  assert.strictEqual(T.agentFromCommand('myagent', { myagent: 'myagent' }), 'myagent');
});

test('classify: PowerShell at its prompt is the shell', () => {
  const s = scr(['PS C:\\Users\\me> ls', 'a.txt  b.txt', 'PS C:\\Users\\me> '], { cursorCol: 17 });
  assert.strictEqual(T.classify(s).kind, 'shell');
});

test('classify: plain output scrolling by is the shell (busy)', () => {
  const s = scr(['PS C:\\Users\\me> npm test', 'ok 1 - a', 'ok 2 - b'], { cursorCol: 0 });
  assert.strictEqual(T.classify(s).kind, 'shell');
});

test('classify: Claude Code (no adapter needed) reads as an agent', () => {
  const s = scr([
    'PS C:\\Users\\me\\proj> claude',
    '╭───────────────────────────────────────╮',
    '│ ✻ Welcome to Claude Code!              │',
    '╰───────────────────────────────────────╯',
    '',
    rule,
    '> ',
    rule,
    '  ? for shortcuts',
  ], { cursorRow: 21, cursorCol: 2 });
  const r = T.classify(s);
  assert.strictEqual(r.kind, 'agent', r.why.join('; '));
  assert.strictEqual(r.agent, 'claude', 'named by the command on screen');
});

test('classify: an agent with no adapter (aider-like box + hints) reads as one', () => {
  const s = scr([
    'Model: sonnet with diff edit format',
    '╭──────────────────────────────────────╮',
    '│ › fix the failing test                │',
    '╰──────────────────────────────────────╯',
    '  esc to interrupt · ctrl+c to exit',
  ], { cursorRow: 21, cursorCol: 24 });
  const r = T.classify(s);
  assert.strictEqual(r.kind, 'agent', r.why.join('; '));
  assert.strictEqual(r.agent, 'generic');
});

test('classify: a working spinner + hint while the box is hidden', () => {
  const s = scr(['● Reading files', '', '✻ Thinking… (12s · esc to interrupt)'], { cursorCol: 0 });
  assert.strictEqual(T.classify(s).kind, 'agent');
});

test('classify: the composer just launched an agent, UI not drawn yet', () => {
  const s = scr(['PS C:\\Users\\me> claude', ''], { cursorCol: 0, launch: { agent: 'claude', at: 1000 }, now: 2000 });
  const r = T.classify(s);
  assert.strictEqual(r.kind, 'agent', r.why.join('; '));
  assert.strictEqual(r.agent, 'claude');
  const stale = T.classify({ ...s, now: 1000 + T.LAUNCH_MS + 1 });
  assert.notStrictEqual(stale.agent, 'claude', 'an old launch no longer counts on its own');
});

test('classify: adapter match wins', () => {
  const s = scr(['anything'], { adapter: 'gemini', boxed: true });
  assert.deepStrictEqual([T.classify(s).kind, T.classify(s).agent], ['agent', 'gemini']);
});

test('classify: back at the prompt after /exit is the shell, despite the old command', () => {
  const s = scr(['PS C:\\Users\\me> claude', '', 'PS C:\\Users\\me> '], { cursorCol: 17 });
  assert.strictEqual(T.classify(s).kind, 'shell');
});

test('classify: an agent box prompt ">" is not a shell prompt', () => {
  const s = scr([rule, '> ', rule], { cursorRow: 22, cursorCol: 2 });
  const r = T.classify(s);
  assert.strictEqual(r.score.shell, 0, r.why.join('; '));
});

test('classify: vim, less, htop, nano are apps', () => {
  const vim = scr(['hello', '~', '~', '~', '~', '~', '~', '"a.txt" 1L, 6B'], { alt: true, cursorRow: 16, cursorCol: 0 });
  assert.strictEqual(T.classify(vim).kind, 'app', T.classify(vim).why.join('; '));
  const insert = scr(['x = 1', '-- INSERT --'], { alt: true });
  assert.strictEqual(T.classify(insert).kind, 'app');
  const less = scr(['line a', 'line b', '(END)'], { alt: true });
  assert.strictEqual(T.classify(less).kind, 'app');
  const htop = scr(['  1  [|||||     23.0%]', 'Tasks: 120 total', 'F1Help  F2Setup F3SearchF4FilterF5Tree  F10Quit'], { alt: true, mouse: true });
  assert.strictEqual(T.classify(htop).kind, 'app');
  const nano = scr(['  GNU nano 7.2   a.txt', '', '^G Help   ^O Write Out   ^X Exit'], { alt: true });
  assert.strictEqual(T.classify(nano).kind, 'app');
});

test('classify: a fullscreen agent on the alt screen is still an agent', () => {
  const s = scr(['● Done.', '', rule, '> ', rule, '  ? for shortcuts · shift+tab to cycle'], { alt: true, mouse: true, cursorRow: 21, cursorCol: 2 });
  assert.strictEqual(T.classify(s).kind, 'agent', T.classify(s).why.join('; '));
});

test('Switcher: holds a new kind before committing; ignores a one-frame flicker', () => {
  const sw = new T.Switcher();
  const shell = { kind: 'shell', agent: null }, agent = { kind: 'agent', agent: 'claude' };
  assert.strictEqual(sw.update(shell, 0), true, 'first reading commits');
  assert.strictEqual(sw.update(agent, 100), false);
  assert.ok(sw.pending(100) > 0);
  assert.strictEqual(sw.update(agent, 100 + T.HOLD.agent), true);
  assert.deepStrictEqual([sw.kind, sw.agent], ['agent', 'claude']);
  // A blank repaint frame reading as the shell for a moment: kept.
  assert.strictEqual(sw.update(shell, 1000), false);
  assert.strictEqual(sw.update(agent, 1100), false);
  assert.strictEqual(sw.kind, 'agent');
  // The shell for real (held): switched.
  sw.update(shell, 2000);
  assert.strictEqual(sw.update(shell, 2000 + T.HOLD.shell), true);
  assert.strictEqual(sw.kind, 'shell');
});

test('Switcher: a generic agent becomes the named one when it is known', () => {
  const sw = new T.Switcher();
  sw.update({ kind: 'agent', agent: 'generic' }, 0);
  assert.strictEqual(sw.update({ kind: 'agent', agent: 'gemini' }, 10), true);
  assert.strictEqual(sw.agent, 'gemini');
});

test('classify: a prompt box with a label in its upper rule is still a box', () => {
  const s = scr(['─'.repeat(28) + ' ultracode ─', '❯ ', rule, '  ⏵⏵ auto mode on (shift+tab to cycle)'], { cursorRow: 21, cursorCol: 2 });
  const r = T.classify(s);
  assert.strictEqual(r.kind, 'agent', r.why.join('; '));
});
