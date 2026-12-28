// What an agent's arguments make of it, and its list of earlier conversations
// read off the screen (public/agent-start.js). The screens in fixtures/pickers
// are the agents' own, 42 columns wide: Claude Code 2.1.358, Codex 0.180, Qwen
// Code 0.32, Copilot CLI 1.0.129.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const S = require('../public/agent-start.js');
const T = require('../public/tui-detect.js');
const A = require('./agents');
const PS = require('./pane-state');

const ID = '34f74ad9-e85d-467e-a5ee-cacffc9ac841';
const of = (line) => { const [agent, ...args] = S.split(line); return S.startOf(agent, args); };
const all = (want, lines) => { for (const l of lines) assert.strictEqual(of(l), want, l); };

test('prints and ends: each agent has its own way to say it', () => {
  all('once', [
    'claude -p "fix it"', 'claude --print fix', 'claude "fix it" -p', 'claude --model opus -p x', 'claude -cp "go on"', `claude -r ${ID} -p x`,
    'claude --output-format=json -p x', 'claude update', 'claude mcp list', 'claude --version', 'claude --bg "long job"',
    'codex exec "fix it"', 'codex e x', 'codex -m gpt exec x', 'codex exec resume --last', 'codex login',
    'gemini -p x', 'gemini --prompt=x', 'gemini --list-sessions', 'copilot -p x', 'qwen -p x', 'qwen "say hi"', 'opencode run x', 'opencode api get /x', 'opencode serve --service', 'agy -p x', 'agy --print=x', 'agy --hub', 'agy update', 'agy server run', 'crush run x', 'opencode serve',
  ]);
});

test('the same letter means something else elsewhere', () => {
  all('', ['codex -p work', 'codex -c model=o3', 'crush -c /proj', 'claude --settings /x/s.json', 'claude --add-dir ../a ../b', 'opencode /proj', 'claude -d', 'qwen']);
});

test('a list, an earlier conversation, a first message', () => {
  all('pick', ['claude --resume', 'claude -r', 'claude --resume bracket', 'claude -r --model opus', 'claude --from-pr', 'codex resume', 'codex resume --all', 'codex -m x resume', 'codex fork', 'qwen -r', 'copilot --resume']);
  all('continue', ['claude -c', 'claude --continue', `claude --resume ${ID}`, `claude --resume=${ID}`, 'claude -c "and now"', 'codex resume --last', `codex resume ${ID}`, 'gemini -r', 'gemini -r latest',
    'qwen -c', `qwen -r ${ID}`, 'copilot --continue', 'copilot --resume=abc', 'opencode -c', 'opencode -s ses_1', 'agy -c', `agy --conversation ${ID}`, `agy -r ${ID}`, 'crush -C', 'crush -s 1']);
  all('prompt', ['claude "fix it"', 'claude "update the readme"', 'claude --model opus "explain the -p option"', 'claude -- -p', 'codex "fix it"', 'gemini -i x', 'gemini "fix it"', 'qwen -i x', 'copilot -i x', 'opencode --prompt x']);
  assert.strictEqual(S.startOf('aider', ['-m', 'x']), '', 'one we know nothing of');
});

test('a ps line has lost its quotes', () => {
  const ps = (l) => S.startOf('claude', l.split(' ').slice(1), { lossy: true });
  assert.strictEqual(ps('claude -p fix the bug'), 'once');
  assert.strictEqual(ps('claude explain the -p option'), 'prompt');
  assert.strictEqual(ps('claude update the readme file'), 'prompt', 'words, not a subcommand');
  assert.strictEqual(ps('claude update'), 'once');
  assert.strictEqual(S.startOf('codex', ['exec', 'fix', 'the', 'bug'], { lossy: true }), 'once');
});

test('a command line, as a shell splits it', () => {
  assert.deepStrictEqual(S.split('claude -p "a | b" \'c d\' | tee x'), ['claude', '-p', 'a | b', 'c d']);
  assert.deepStrictEqual(S.split('C:\\x\\claude.exe --resume && dir'), ['C:\\x\\claude.exe', '--resume']);
  assert.deepStrictEqual(S.split('claude "" x'), ['claude', '', 'x']);
});

test('the page: what a typed command starts', () => {
  assert.deepStrictEqual(T.launchFromCommand('claude --resume'), { agent: 'claude', start: 'pick' });
  assert.deepStrictEqual(T.launchFromCommand('npx @openai/codex resume --last'), { agent: 'codex', start: 'continue' });
  assert.deepStrictEqual(T.launchFromCommand('codex -p work'), { agent: 'codex', start: '' }, 'a profile');
  assert.deepStrictEqual(T.launchFromCommand('& "C:\\Program Files\\claude.exe" -c'), { agent: 'claude', start: 'continue' });
  for (const c of ['claude -p "a b"', 'qwen "hi"', 'codex exec x', 'gh copilot -- -p x', 'claude -p x | tee log']) assert.strictEqual(T.launchFromCommand(c), null, c);
});

test('the server: a print run is a program, not a conversation', async () => {
  const at = (args) => A.detectAgentProcess(1, [{ pid: 2, ppid: 1, args }]);
  for (const a of ['claude -p fix the bug', 'node /x/@openai/codex/bin/codex.js exec do it', 'gemini -p x']) assert.strictEqual(at(a), null, a);
  assert.strictEqual(A.screenAgentOf('crush run x'), null);
  assert.strictEqual(at('codex -p work'), 'codex');
  const fg = (args) => PS.foregroundFromPs(`100 100 200 -zsh\n200 200 200 ${args}`, 100);
  assert.deepStrictEqual(fg('claude -p hi'), { fg: 'program', cmd: 'claude', agent: null, start: null });
  assert.deepStrictEqual(fg('claude --resume'), { fg: 'program', cmd: 'claude', agent: 'claude', start: 'pick' });
  assert.strictEqual(fg('node /x/bin/qwen -c').start, 'continue');
  // Launched from a button: nothing to record, and no second session id.
  assert.deepStrictEqual(A.launch('claude -p "x"', { claude: '/s.json' }, { platform: 'linux' }), { line: 'command claude -p "x"', agent: 'claude', record: null });
  assert.deepStrictEqual(A.launch('codex resume', {}, { platform: 'linux' }).record, { agent: 'codex' });
  assert.strictEqual(A.launch('codex', {}, { platform: 'linux' }).record.pending, true);
  assert.strictEqual(A.launch('copilot -r', {}, { platform: 'linux' }).line, 'command copilot -r');
});

const screen = (name) => S.parseSessions(fs.readFileSync(path.join(__dirname, 'fixtures', 'pickers', `${name}.txt`), 'utf8').split('\n'));
const short = (p) => ({ n: p.rows.length, sel: p.sel, first: p.first, up: p.up, down: p.down, search: p.search, query: p.query, ready: p.ready });

test('the lists, as the agents draw them', () => {
  let p = screen('claude-top');
  assert.deepStrictEqual(short(p), { n: 4, sel: 0, first: 0, up: 0, down: 11, search: true, query: '', ready: '' });
  assert.deepStrictEqual(p.rows[1], { label: 'Conversation number 2 about the r…', sub: '14 hours ago · HEAD · 949 bytes', selected: false });
  assert.deepStrictEqual(short(screen('claude-middle')), { n: 4, sel: 3, first: 4, up: 4, down: 7, search: true, query: '', ready: '' });
  p = screen('codex-more');
  assert.deepStrictEqual(short(p), { n: 9, sel: 0, first: 0, up: 0, down: 6, search: true, query: '', ready: '' });
  assert.deepStrictEqual(p.rows[1], { label: 'Conversation number ...', sub: '14h ago', selected: false });
  assert.strictEqual(p.line, 6, 'where a box reader must not see a box');
  assert.deepStrictEqual(short(screen('codex-end')), { n: 15, sel: 14, first: 0, up: 0, down: 0, search: true, query: '', ready: '' });
  assert.deepStrictEqual(short(screen('qwen-top')), { n: 6, sel: 0, first: null, up: 0, down: true, search: false, query: '', ready: '' });
  p = screen('qwen-middle');
  assert.deepStrictEqual([p.up, p.sel, p.rows[0].label, p.rows[5].label], [true, 3, 'Conversation number 5 about t...', 'Conversation number 10 about ...']);
  p = screen('copilot');
  assert.deepStrictEqual([p.rows.length, p.sel, p.first, p.rows[0]], [5, 4, null, { label: 'Conversation number…', sub: '', selected: false }]);
  for (const f of ['claude-nothing', 'codex-nothing']) assert.deepStrictEqual([screen(f).rows, screen(f).query], [[], 'zzz'], f);
});

test('one conversation, with the highlight still on the search line', () => {
  const p = S.parseSessions(['─'.repeat(42), '  Resume session', '', '  ⌕ type to search', '', '  ❯ Circled regions on bracket.stl', '    18 hours ago · HEAD · 799.1KB', '', '  ↓ to navigate · esc to go back', '']);
  assert.deepStrictEqual(p.rows, [{ label: 'Circled regions on bracket.stl', sub: '18 hours ago · HEAD · 799.1KB', selected: true }]);
  assert.strictEqual(p.ready, '\x1b[B');
});

test('no list: the words alone, or other pickers', () => {
  for (const l of [[], ['Resume session'], ['  Resume session', 'I would type:', '  ❯ claude'], ['  Select model', '  ❯ 1. Opus', '    2. Sonnet', '  Enter to confirm · Esc to cancel']]) assert.strictEqual(S.parseSessions(l), null, l.join('|'));
});

test('a narrower screen cuts the hints at the bottom', () => {
  const l = fs.readFileSync(path.join(__dirname, 'fixtures', 'pickers', 'qwen-top.txt'), 'utf8').replace('↑↓ to navigate…', '↑↓ to navigat…').split('\n');
  assert.strictEqual(S.parseSessions(l).rows.length, 6);
});
