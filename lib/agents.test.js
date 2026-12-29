// Agent adapters, server side (#144): transcript readers for Gemini CLI,
// Copilot CLI and Codex, window records, launch lines, liveness, discovery.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const A = require('./agents');
const gemini = require('./agents/gemini');
const copilot = require('./agents/copilot');
const codex = require('./agents/codex');
const ct = require('./claude-transcript');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-agents-')));
const HOOK = path.join(__dirname, '..', 'scripts', 'hooks', 'session-notify.js');

// ---- Gemini ------------------------------------------------------------------

// Shape recorded by Gemini CLI 0.31 (ChatRecordingService), trimmed.
const GEMINI_DOC = {
  sessionId: 's-1', projectHash: 'h', startTime: '2026-12-07T12:16:44.927Z', lastUpdated: '2026-12-07T12:17:00.000Z', kind: 'main',
  messages: [
    { id: 'i1', timestamp: 't0', type: 'info', content: 'Gemini CLI update available!' },
    { id: 'u1', timestamp: 't1', type: 'user', content: [{ text: 'list the files' }] },
    {
      id: 'g1', timestamp: 't2', type: 'gemini', content: 'Sure, listing them.', model: 'gemini-3',
      thoughts: [{ subject: 'x', description: 'thinking' }],
      toolCalls: [{ id: 'c1', name: 'list_directory', displayName: 'ReadFolder', args: { dir_path: '/w' }, status: 'success', resultDisplay: 'Listed 3 item(s).', timestamp: 't3' }],
    },
    { id: 'g2', timestamp: 't4', type: 'gemini', content: [{ text: 'There are ' }, { text: '3 files.' }] },
    { id: 'e1', timestamp: 't5', type: 'error', content: '[API Error: quota]' },
    { id: 'u2', timestamp: 't6', type: 'user', content: [{ text: '/compress' }] },
  ],
};

test('gemini: messages become chat events', () => {
  const evs = GEMINI_DOC.messages.flatMap(gemini.normalizeMessage);
  assert.deepStrictEqual(evs.map((e) => e.k), ['user', 'text', 'tool', 'result', 'text', 'note', 'cmd']);
  assert.strictEqual(evs[0].text, 'list the files');
  assert.strictEqual(evs[2].name, 'ReadFolder');
  assert.strictEqual(evs[2].summary, '/w');
  assert.deepStrictEqual([evs[3].for, evs[3].error, evs[3].text], ['c1', false, 'Listed 3 item(s).']);
  assert.strictEqual(evs[4].text, 'There are 3 files.');
  assert.strictEqual(evs[6].text, '/compress');
});

test('gemini: readEvents counts messages and holds back one still being written', () => {
  const dir = path.join(tmp(), 'chats');
  fs.mkdirSync(dir);
  const f = path.join(dir, 'session-x.json');
  const doc = JSON.parse(JSON.stringify(GEMINI_DOC));
  doc.messages = doc.messages.slice(0, 3);
  doc.messages[2].toolCalls[0].status = 'executing';
  fs.writeFileSync(f, JSON.stringify(doc));
  let r = gemini.readEvents(f, -1);
  assert.strictEqual(r.offset, 2, 'the gemini turn with a running tool waits');
  assert.deepStrictEqual(r.events.map((e) => e.k), ['user']);
  assert.ok(r.pending);
  // Tool done but the file was just written: still settling...
  doc.messages[2].toolCalls[0].status = 'success';
  fs.writeFileSync(f, JSON.stringify(doc));
  r = gemini.readEvents(f, 2);
  assert.strictEqual(r.offset, 2);
  // ...a moment later it goes out.
  r = gemini.readEvents(f, 2, Date.now() + 5000);
  assert.strictEqual(r.offset, 3);
  assert.deepStrictEqual(r.events.map((e) => e.k), ['text', 'tool', 'result']);
  // A file shorter than the offset was replaced: start over.
  r = gemini.readEvents(f, 99, Date.now() + 5000);
  assert.ok(r.reset);
});

test('gemini: the JSONL session format reads the same, with rewrites and rewinds', () => {
  const lines = [
    { sessionId: 's-1', projectHash: 'h', startTime: 't', kind: 'main' },
    GEMINI_DOC.messages[1],
    { ...GEMINI_DOC.messages[2], content: 'partial' },
    { $set: { lastUpdated: 't9' } },
    GEMINI_DOC.messages[2],
    GEMINI_DOC.messages[3],
    { $rewindTo: 'g1' },
  ];
  const doc = gemini.parseJsonl(lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"partial');
  assert.strictEqual(doc.sessionId, 's-1');
  assert.deepStrictEqual(doc.messages.map((m) => m.id), ['u1', 'g1']);
  assert.strictEqual(doc.messages[1].content, 'Sure, listing them.');
});

test('gemini: transcript paths must be session files under <home>/.gemini/tmp/*/chats', () => {
  const home = tmp();
  const env = { GEMINI_CLI_HOME: home };
  const chats = path.join(home, '.gemini', 'tmp', 'proj', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const ok = path.join(chats, 'session-2026-a.json');
  assert.strictEqual(gemini.validTranscriptPath(ok, env), path.join(fs.realpathSync(chats), 'session-2026-a.json'));
  assert.ok(gemini.validTranscriptPath(path.join(chats, 'session-b.jsonl'), env));
  assert.strictEqual(gemini.validTranscriptPath(path.join(home, '.gemini', 'settings.json'), env), null);
  assert.strictEqual(gemini.validTranscriptPath(path.join(chats, 'other.json'), env), null);
  assert.strictEqual(gemini.validTranscriptPath('/etc/passwd', env), null);
});

test('gemini: commands are built-ins plus .toml files, namespaced by directory', () => {
  const home = tmp();
  const proj = tmp();
  fs.mkdirSync(path.join(home, '.gemini', 'commands', 'git'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'commands', 'git', 'commit.toml'), 'description = "Write a commit message"\nprompt = "x"\n');
  fs.mkdirSync(path.join(proj, '.gemini', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.gemini', 'commands', 'test.toml'), "prompt = 'run tests'\ndescription = 'Run the tests'\n");
  const list = gemini.commandList({ cwd: proj }, { GEMINI_CLI_HOME: home });
  assert.ok(list.some((c) => c.name === 'help' && c.kind === 'builtin'));
  assert.deepStrictEqual(list.find((c) => c.name === 'git:commit'), { name: 'git:commit', desc: 'Write a commit message', kind: 'custom' });
  assert.deepStrictEqual(list.find((c) => c.name === 'test'), { name: 'test', desc: 'Run the tests', kind: 'custom' });
});

test('gemini: launch settings add the hook to any admin defaults, hook notifications off', () => {
  const s = gemini.launchSettings('node hook.js --agent gemini', { GEMINI_CLI_SYSTEM_DEFAULTS_PATH_ORIG: '/nonexistent' });
  for (const ev of ['SessionStart', 'BeforeAgent', 'SessionEnd']) {
    assert.strictEqual(s.hooks[ev][0].hooks[0].command, 'node hook.js --agent gemini');
  }
  assert.strictEqual(s.hooksConfig.notifications, false);
});

// ---- Copilot -----------------------------------------------------------------

// Lines as Copilot CLI 0.0.420/421 writes them to events.jsonl, trimmed.
const COPILOT_EVENTS = [
  { type: 'session.start', data: { sessionId: 'cs', context: { cwd: '/w' } }, id: 'e0', timestamp: 't0' },
  { type: 'user.message', data: { content: 'what is CLAUDE.md for you?', transformedContent: '<current_datetime>…' }, id: 'e1', timestamp: 't1' },
  { type: 'assistant.turn_start', data: { turnId: '0' }, id: 'e2', timestamp: 't2' },
  { type: 'assistant.message', data: { messageId: 'm1', content: '', toolRequests: [
    { toolCallId: 'tc0', name: 'report_intent', arguments: { intent: 'Fetching docs' } },
    { toolCallId: 'tc1', name: 'bash', arguments: { command: 'ls -la', description: 'list' } }] }, id: 'e3', timestamp: 't3' },
  { type: 'tool.execution_start', data: { toolCallId: 'tc1', toolName: 'bash', arguments: { command: 'ls -la' } }, id: 'e4', timestamp: 't4' },
  { type: 'tool.execution_complete', data: { toolCallId: 'tc0', success: true, result: { content: 'Intent logged' } }, id: 'e5a', timestamp: 't5' },
  { type: 'tool.execution_complete', data: { toolCallId: 'tc1', success: false, error: { message: 'not allowed', code: 'failure' } }, id: 'e5', timestamp: 't5' },
  { type: 'assistant.message', data: { messageId: 'm2', content: 'It is **AGENTS.md**.', toolRequests: [] }, id: 'e6', timestamp: 't6' },
  { type: 'abort', data: { reason: 'user' }, id: 'e7', timestamp: 't7' },
];

test('copilot: events.jsonl becomes chat events (intent updates hidden)', () => {
  const evs = COPILOT_EVENTS.flatMap(copilot.normalizeEntry);
  assert.deepStrictEqual(evs.map((e) => e.k), ['user', 'tool', 'result', 'result', 'text', 'note']);
  assert.strictEqual(evs[1].summary, 'ls -la');
  assert.strictEqual(evs[1].detail, 'ls -la');
  assert.deepStrictEqual([evs[3].for, evs[3].error, evs[3].text], ['tc1', true, 'not allowed']);
  assert.strictEqual(evs[4].text, 'It is **AGENTS.md**.');
});

test('copilot: readEvents reads by byte offset; launch picks the session id', async () => {
  const f = path.join(tmp(), 'events.jsonl');
  fs.writeFileSync(f, COPILOT_EVENTS.slice(0, 2).map((e) => JSON.stringify(e)).join('\n') + '\n');
  const r1 = await copilot.readEvents(f, -1);
  assert.deepStrictEqual(r1.events.map((e) => e.k), ['user']);
  fs.appendFileSync(f, JSON.stringify(COPILOT_EVENTS[7]) + '\n{"type":"assistant.mes');
  const r2 = await copilot.readEvents(f, r1.offset);
  assert.deepStrictEqual(r2.events.map((e) => e.k), ['text']);
  assert.ok(r2.offset < r2.size, 'a partial line waits');

  const l = copilot.withSessionId('copilot --model x', 'abc-123');
  assert.deepStrictEqual(l, { cmd: 'copilot --resume abc-123 --model x', sessionId: 'abc-123' });
  assert.strictEqual(copilot.withSessionId('copilot --continue', 'u').sessionId, null);
});

test('copilot: discovery matches workspace.yaml cwd', () => {
  const state = tmp();
  const env = { XDG_STATE_HOME: state };
  const mk = (id, cwd, summary) => {
    const d = path.join(state, '.copilot', 'session-state', id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\nsummary: ${summary}\n`);
    fs.writeFileSync(path.join(d, 'events.jsonl'), '');
  };
  mk('a', '/w/one', 'First');
  mk('b', '/w/two', 'Second');
  const hits = copilot.discover({ cwd: '/w/two' }, env);
  assert.deepStrictEqual(hits.map((h) => [h.id, h.title]), [['b', 'Second']]);
  assert.ok(copilot.validTranscriptPath(hits[0].path, env));
});

// ---- Codex -------------------------------------------------------------------

const CODEX_LINES = [
  { timestamp: '2026-12-07T10:00:00.000Z', type: 'session_meta', payload: { id: 'cx-1', timestamp: '2026-12-07T10:00:00.000Z', cwd: '/w/proj', cli_version: '0.9' } },
  { timestamp: 't1', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…</environment_context>' }] } },
  { timestamp: 't1', type: 'event_msg', payload: { type: 'user_message', message: 'run the tests' } },
  { timestamp: 't2', type: 'response_item', payload: { type: 'reasoning', summary: [] } },
  { timestamp: 't3', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}', call_id: 'call_1' } },
  { timestamp: 't4', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: '{"output":"1 failing","metadata":{"exit_code":1}}' } },
  { timestamp: 't5', type: 'event_msg', payload: { type: 'agent_message', message: 'One test fails.' } },
  { timestamp: 't5', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One test fails.' }] } },
];

test('codex: rollout lines become chat events (typed prompts, not injected context)', () => {
  const evs = CODEX_LINES.flatMap(codex.normalizeEntry);
  assert.deepStrictEqual(evs.map((e) => e.k), ['user', 'tool', 'result', 'text']);
  assert.strictEqual(evs[0].text, 'run the tests');
  assert.strictEqual(evs[1].summary, 'npm test');
  assert.deepStrictEqual([evs[2].for, evs[2].error, evs[2].text], ['call_1', true, '1 failing']);
});

test('codex: a pending launch record resolves to the rollout started after it', () => {
  const home = tmp();
  const sessions = tmp();
  const env = { CODEX_HOME: home, HEARTHBAY_AGENT_SESSIONS_DIR: sessions };
  const day = path.join(home, 'sessions', '2026', '12', '07');
  fs.mkdirSync(day, { recursive: true });
  const write = (name, meta) => fs.writeFileSync(path.join(day, name), [JSON.stringify({ timestamp: meta.timestamp, type: 'session_meta', payload: meta }), JSON.stringify(CODEX_LINES[2])].join('\n') + '\n');
  write('rollout-old.jsonl', { id: 'old', timestamp: '2026-12-07T09:00:00.000Z', cwd: '/w/proj' });
  const files = ['hearthd_s_1.json'];
  const launched = Date.parse('2026-12-07T10:00:00.000Z');
  assert.ok(A.writeRecord(files, { agent: 'codex', pending: true, cwd: '/w/proj', since: launched }, env));
  let r = A.readRecord(files, env);
  assert.strictEqual(r.agent, 'codex');
  assert.strictEqual(r.map, null, 'the older session is not taken');
  write('rollout-new.jsonl', { id: 'new', timestamp: '2026-12-07T10:00:05.000Z', cwd: '/w/proj' });
  r = A.readRecord(files, env);
  assert.strictEqual(r.map.sessionId, 'new');
  assert.strictEqual(path.basename(r.map.path), 'rollout-new.jsonl');
  assert.strictEqual(A.readRecord(files, env).rec.pending, false, 'resolved once, then remembered');
});

// ---- registry, launch, records, liveness ---------------------------------------

test('agentForCommand names the agent a launch command starts', () => {
  assert.strictEqual(A.agentForCommand('claude --dangerously-skip-permissions'), 'claude');
  assert.strictEqual(A.agentForCommand('command gemini'), 'gemini');
  assert.strictEqual(A.agentForCommand('/opt/homebrew/bin/copilot --yolo'), 'copilot');
  assert.strictEqual(A.agentForCommand('FOO=1 codex'), 'codex');
  assert.strictEqual(A.agentForCommand('aider --model x'), null);
  assert.strictEqual(A.agentForCommand(''), null);
});

test('launch lines: Claude unchanged, Gemini gets its settings layer, Copilot its session id', () => {
  const s = { claude: '/h/claude.json', gemini: '/h/gemini.json' };
  assert.strictEqual(A.launch('claude', s, { platform: 'darwin' }).line, ct.claudeLaunchCommand('claude', '/h/claude.json', 'darwin'));
  assert.deepStrictEqual(A.launch('claude', s, { platform: 'darwin' }).record, { agent: 'claude' }, 'names the window until its hook writes the session');
  const g = A.launch('gemini', s, { platform: 'darwin' });
  assert.strictEqual(g.line, 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH="/h/gemini.json" command gemini');
  assert.deepStrictEqual(g.record, { agent: 'gemini' });
  assert.strictEqual(A.launch('gemini', s, { platform: 'win32' }).line, '$env:GEMINI_CLI_SYSTEM_DEFAULTS_PATH="/h/gemini.json"; gemini');
  const c = A.launch('copilot', s, { platform: 'darwin' });
  assert.match(c.line, /^command copilot --resume [0-9a-f-]{36}$/);
  assert.strictEqual(c.record.agent, 'copilot');
  assert.ok(c.record.transcript_path.endsWith(path.join(c.record.session_id, 'events.jsonl')));
  assert.deepStrictEqual(A.launch('codex', s, { cwd: '/w', now: 5 }).record, { agent: 'codex', pending: true, cwd: '/w', since: 5 });
  assert.deepStrictEqual(A.launch('aider', s, {}), { line: 'aider', agent: null, record: null });
});

test('readRecord: an old hook record (no agent) is Claude; an unknown path is refused', () => {
  const cfg = tmp();
  const sessions = tmp();
  const env = { CLAUDE_CONFIG_DIR: cfg, HEARTHBAY_AGENT_SESSIONS_DIR: sessions };
  const proj = path.join(cfg, 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(sessions, 'hearthd_s_2.json'), JSON.stringify({ session_id: 'x', transcript_path: path.join(proj, 'x.jsonl') }));
  const r = A.readRecord(['hearthd_s_2.json'], env);
  assert.strictEqual(r.agent, 'claude');
  assert.strictEqual(r.map.sessionId, 'x');
  A.writeRecord(['hearthd_s_3.json'], { agent: 'gemini', session_id: 'y', transcript_path: '/etc/passwd' }, env);
  const g = A.readRecord(['hearthd_s_3.json'], env);
  assert.strictEqual(g.agent, 'gemini');
  assert.strictEqual(g.map, null);
  assert.strictEqual(A.readRecord(['hearthd_s_9.json'], env), null);
});

test('the hook records the agent, and SessionEnd forgets only its own session', () => {
  const home = tmp();
  const sessions = tmp();
  const chats = path.join(home, '.gemini', 'tmp', 'p', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  const tp = path.join(chats, 'session-1.json');
  const env = { ...process.env, HEARTHBAY_AGENT_SESSIONS_DIR: sessions, HEARTH_WINDOW: 'gemini-hub:4' };
  delete env.TMUX_PANE;
  const run = (ev, sid) => execFileSync(process.execPath, [HOOK, '--agent', 'gemini'], {
    input: JSON.stringify({ session_id: sid, transcript_path: tp, cwd: '/w', hook_event_name: ev }), env,
  });
  assert.strictEqual(run('SessionStart', 'g1').length, 0);
  const tenv = { HEARTHBAY_AGENT_SESSIONS_DIR: sessions, GEMINI_CLI_HOME: home };
  const files = ct.windowKeyFiles('gemini-hub', 4, null);
  assert.strictEqual(A.readRecord(files, tenv).agent, 'gemini');
  assert.strictEqual(A.readRecord(files, tenv).map.sessionId, 'g1');
  run('SessionEnd', 'other'); // some other session ending leaves it alone
  assert.ok(A.readRecord(files, tenv));
  run('SessionEnd', 'g1');
  assert.strictEqual(A.readRecord(files, tenv), null);
});

test('an agent is known by the program that runs, not by a word on the command line', () => {
  const agentOf = (args) => A.detectAgentProcess(1, [{ pid: 2, ppid: 1, args }]);
  for (const [args, id] of [
    ['claude', 'claude'],
    ['claude --resume x /home/u/gemini', 'claude'],
    ['/home/u/.local/bin/claude --verbose', 'claude'],
    ['/home/u/.local/share/claude/versions/2.1.40 --continue', 'claude'],
    ['/Users/u/Library/Application Support/x/claude --verbose', 'claude'],
    ['node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', 'claude'],
    ['node --require /x/hook.js --max-old-space-size=8192 /usr/bin/gemini', 'gemini'],
    ['npm exec @google/gemini-cli', 'gemini'],
    ['npx -y @openai/codex@latest', 'codex'],
    ['/usr/bin/env FOO=1 node /usr/local/bin/codex', 'codex'],
    ['node /home/u/.copilot/pkg/universal/0.0.421/index.js', 'copilot'],
    ['/bin/bash /home/u/bin/claude', 'claude'],
    ['bun run /home/u/.bun/bin/claude', 'claude'],
    ['python3 -u /home/u/bin/gemini', 'gemini'],
    ['env -u CLAUDECODE claude', 'claude'],
    ['bash -o pipefail /home/u/bin/codex', 'codex'],
  ]) assert.strictEqual(agentOf(args), id, args);
  for (const args of [
    'less /etc/passwd claude', 'tail -f /dev/null /home/u/proj/claude', 'python3 -c import time;time.sleep(20) --model gemini',
    'python3 train.py --model gemini', 'vim claude', 'git clone x claude', 'node /home/u/claude/server.js', 'node server.js codex',
    'npm install @openai/codex', 'npm run claude', 'bash -c cd ~/claude && make', '/bin/zsh -lc claude', 'grep -r copilot /x/copilot/', 'ssh box claude',
    'python3 gemini.py', '-zsh', 'node', '', 'bash --rcfile /home/u/claude',
  ]) assert.strictEqual(agentOf(args), null, args);
});

test('processRows reads the process list without blocking, once for concurrent callers', { skip: process.platform === 'win32' }, async () => {
  const [a, b] = await Promise.all([A.processRows(), A.processRows()]);
  assert.strictEqual(a, b);
  assert.ok(a.some((r) => r.pid === process.pid));
  assert.strictEqual(await A.processCwd(process.pid), fs.realpathSync(process.cwd()));
});

test('names every object has are not agents', () => {
  for (const id of ['constructor', '__proto__', 'toString']) {
    assert.strictEqual(A.get(id), null);
    assert.strictEqual(A.agentForCommand(id), null);
  }
});

test('findAgentProcess walks the pane process tree', () => {
  const rows = A.parsePs([
    '  100     1 -zsh',
    '  200   100 claude --settings /h/claude-chat-settings.json',
    '  210   200 /bin/zsh -c npm test',
    '  300     1 -zsh',
    '  310   300 node /opt/homebrew/bin/gemini',
    '  311   310 node --max-old-space-size=8192 /opt/homebrew/Cellar/gemini-cli/0.31.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js',
    '  400     1 -zsh',
    '  410   400 vim claude-notes.md',
    '  500     1 /Applications/Visual Studio Code.app/x/copilot-run',
  ].join('\n'));
  assert.deepStrictEqual(A.findAgentProcess(100, 'claude', rows), { pid: 200, args: 'claude --settings /h/claude-chat-settings.json' });
  assert.strictEqual(A.findAgentProcess(300, 'claude', rows), null);
  assert.strictEqual(A.findAgentProcess(300, 'gemini', rows).pid, 310);
  assert.strictEqual(A.findAgentProcess(400, 'claude', rows), null, 'a file named claude-something is not claude');
  assert.strictEqual(A.detectAgentProcess(300, rows), 'gemini');
  assert.strictEqual(A.detectAgentProcess(400, rows), null);
  assert.strictEqual(A.findAgentProcess(0, 'claude', rows), undefined, 'unknown pane pid: cannot tell');
  assert.strictEqual(A.findAgentProcess(100, 'claude', null), undefined, 'no ps: cannot tell');
});

test('claude discovery: sessions of a cwd, newest first, titled by the first prompt', () => {
  const cfg = tmp();
  const env = { CLAUDE_CONFIG_DIR: cfg };
  const dir = path.join(cfg, 'projects', require('./agents/claude').projectSlug('/w/my.proj'));
  fs.mkdirSync(dir, { recursive: true });
  const id = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', uuid: 'u', message: { role: 'user', content: 'fix the build' } }) + '\n');
  assert.strictEqual(path.basename(dir), '-w-my-proj');
  const hits = require('./agents/claude').discover({ cwd: '/w/my.proj' }, env);
  assert.deepStrictEqual(hits.map((h) => [h.id, h.title]), [[id, 'fix the build']]);
});

test('launch settings of a server with its own sessions dir stay inside it', () => {
  const d = path.join(tmp(), 'agent-sessions-other');
  const s = A.writeLaunchSettings({ HEARTHBAY_AGENT_SESSIONS_DIR: d });
  assert.strictEqual(s.claude, path.join(d, 'claude-chat-settings.json'));
  assert.strictEqual(s.gemini, path.join(d, 'gemini-chat-defaults.json'));
  const g = JSON.parse(fs.readFileSync(s.gemini, 'utf8'));
  assert.match(g.hooks.SessionStart[0].hooks[0].command, /session-notify\.js" --agent gemini$/);
  // The default (no override) is unchanged: ~/.hearthbay next to agent-sessions.
  assert.strictEqual(ct.settingsDir({}), path.join(os.homedir(), '.hearthbay'));
});

test('isStale: a record outlives its agent only while a launch is starting', () => {
  const now = 1e6;
  assert.strictEqual(A.isStale({ ts: now }, { pid: 1 }, now), false, 'running');
  assert.strictEqual(A.isStale({ ts: now - 5 }, undefined, now), false, "can't tell: keep it");
  assert.strictEqual(A.isStale({ ts: now - 5 }, null, now), true, 'hook/attach record, agent gone');
  assert.strictEqual(A.isStale({ ts: now - 5000, launch: true }, null, now), false, 'just launched');
  assert.strictEqual(A.isStale({ ts: now - 60000, launch: true }, null, now), true, 'launched long ago, gone');
});

test('launch: every agent bypasses shell wrappers of the same name', () => {
  const A = require('./agents');
  for (const c of ['claude', 'gemini', 'copilot', 'codex']) {
    const l = A.launch(c, {}, { platform: 'darwin', cwd: '/w' }).line;
    assert.match(l, new RegExp(`(^|\\s)command ${c}(\\s|$)`), `${c}: ${l}`);
  }
  assert.doesNotMatch(A.launch('copilot', {}, { platform: 'win32' }).line, /command/);
});

test('agents read off the screen only: told apart by their process', () => {
  for (const [args, id] of [
    ['node /usr/lib/node_modules/@qwen-code/qwen-code/cli.js', 'qwen'], ['node /home/u/.npm/bin/qwen', 'qwen'],
    ['/usr/bin/crush', 'crush'], ['node C:/n/node_modules/@charmland/crush/bin/crush.js', 'crush'],
    ['less crush', null], ['node build.js --agent qwen', null], ['bash', null],
  ]) assert.strictEqual(A.screenAgentOf(args), id, args);
  assert.strictEqual(A.detectAgentProcess(1, [{ pid: 2, ppid: 1, args: 'crush' }]), null, 'no conversation to look for');
});

test('gemini: the context it adds by itself is not something the user said', () => {
  const G = require('./agents/gemini');
  const ctx = '<session_context>\nToday is Wednesday.\n├───notes.md\n</session_context>';
  const ev = (content, type = 'user') => G.normalizeMessage({ id: 'a', type, content: [{ text: content }] }).map((e) => [e.k, e.text]);
  assert.deepStrictEqual(ev(ctx), []);
  assert.deepStrictEqual(ev(`${ctx}\nmake the plate thicker`), [['user', 'make the plate thicker']]);
  assert.deepStrictEqual(ev('what does <session_context> mean?'), [['user', 'what does <session_context> mean?']]);
  assert.deepStrictEqual(ev(ctx, 'gemini'), [['text', ctx]]);
});

test('what a running Claude calls its session, and who chose the name', () => {
  const env = { CLAUDE_CONFIG_DIR: tmp() };
  const pid = 987654322;
  const dir = path.join(env.CLAUDE_CONFIG_DIR, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const note = (j) => fs.writeFileSync(path.join(dir, `${pid}.json`), typeof j === 'string' ? j
    : JSON.stringify({ pid, sessionId: '11111111-1111-4111-8111-111111111111', cwd: '/w/app', kind: 'interactive', ...j }));
  const rows = [{ pid: 50, ppid: 1, args: '-zsh' }, { pid, ppid: 50, args: 'claude' }];
  const name = (agent = 'claude', at = { rootPid: 50, rows }) => A.sessionName(agent, at, env);
  assert.strictEqual(name(), null, 'no note');
  note({ name: 'PyPI release', nameSource: 'auto', promptedAt: 5 }); // its transcript can't be found, its name can
  assert.deepStrictEqual(name(), { name: 'PyPI release', source: 'agent' });
  note({ name: 'Mine', nameSource: 'user' });
  assert.deepStrictEqual(name(), { name: 'Mine', source: 'user' });
  assert.deepStrictEqual(name('claude', { rootPid: 50, rows: null, pids: [12, pid] }), { name: 'Mine', source: 'user' }, 'Windows');
  assert.deepStrictEqual(name('generic'), { name: 'Mine', source: 'user' }, 'a wrapper');
  assert.strictEqual(name('gemini'), null, 'one that Gemini started');
  assert.strictEqual(name('claude', { rootPid: 60, rows }), null, 'another window');
  assert.strictEqual(name('claude', {}), null);
  for (const j of [{}, { name: 'x' }, { name: 'x', nameSource: 'slug' }, { name: 'x', nameSource: 'constructor' }, { name: '', nameSource: 'user' }, { name: 7, nameSource: 'user' },
    { name: 'x', nameSource: 'user', pid: 3 }, { name: 'x', nameSource: 'user', kind: 'bg' }, { name: 'x', nameSource: 'user', sessionId: 'no' }, '{"pid":']) {
    note(j);
    assert.strictEqual(name(), null, JSON.stringify(j));
  }
});

test('a Claude that this one started does not give the window its name', () => {
  const env = { CLAUDE_CONFIG_DIR: tmp() };
  const [outer, inner] = [987654323, 987654324];
  const dir = path.join(env.CLAUDE_CONFIG_DIR, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const note = (pid, j) => fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: '11111111-1111-4111-8111-111111111111', cwd: '/w/app', kind: 'interactive', ...j }));
  const rows = [{ pid: 50, ppid: 1, args: '-zsh' }, { pid: outer, ppid: 50, args: 'claude' }, { pid: 51, ppid: outer, args: 'bash run.sh' }, { pid: inner, ppid: 51, args: 'claude' }];
  const name = (at = { rootPid: 50, rows }) => A.sessionName('claude', at, env);
  note(inner, { name: 'Nested', nameSource: 'auto' });
  assert.deepStrictEqual(name(), { name: 'Nested', source: 'agent' }, 'the first has no note: a wrapper');
  for (const j of [{}, { name: 'x', nameSource: 'slug' }]) { note(outer, j); assert.strictEqual(name(), null, JSON.stringify(j)); }
  assert.deepStrictEqual(name({ pids: [outer, inner] }), { name: 'Nested', source: 'agent' }, 'no tree: the first with a name');
  note(outer, { name: 'Outer', nameSource: 'auto' });
  assert.deepStrictEqual(name(), { name: 'Outer', source: 'agent' });
});

test('what a Claude says it is doing, by its own note', () => {
  const env = { CLAUDE_CONFIG_DIR: tmp() };
  const [outer, inner] = [987654325, 987654326];
  const dir = path.join(env.CLAUDE_CONFIG_DIR, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const note = (pid, j) => fs.writeFileSync(path.join(dir, `${pid}.json`), typeof j === 'string' ? j
    : JSON.stringify({ pid, sessionId: '11111111-1111-4111-8111-111111111111', cwd: '/w/app', kind: 'interactive', ...j }));
  const rows = [{ pid: 50, ppid: 1, args: '-zsh' }, { pid: outer, ppid: 50, args: 'claude' }, { pid: 51, ppid: outer, args: 'bash run.sh' }, { pid: inner, ppid: 51, args: 'claude' }];
  const doing = (agent = 'claude', at = { rootPid: 50, rows }) => A.sessionStatus(agent, at, env);
  assert.strictEqual(doing(), '', 'no note');
  for (const s of ['busy', 'shell', 'waiting', 'idle']) { note(outer, { status: s }); assert.strictEqual(doing(), s, 'a session without a name too'); }
  note(inner, { status: 'busy' });
  assert.strictEqual(doing(), 'idle', 'not that of one it started');
  assert.strictEqual(doing('claude', { rows: null, pids: [12, outer] }), 'idle', 'Windows');
  assert.strictEqual(doing('generic'), 'idle', 'a wrapper');
  assert.strictEqual(doing('gemini'), '');
  assert.strictEqual(doing('claude', { rootPid: 60, rows }), '', 'another window');
  assert.strictEqual(doing('claude', {}), '');
  for (const s of [undefined, 7, 'compacting', 'constructor']) { note(outer, { status: s }); assert.strictEqual(doing(), '', `${s}: unknown decides nothing`); }
  fs.rmSync(path.join(dir, `${inner}.json`));
  for (const j of ['{"pid":', { status: 'busy', pid: 3 }, { status: 'busy', kind: 'bg' }]) { note(outer, j); assert.strictEqual(doing(), '', JSON.stringify(j)); }
});

test('a Claude nothing was recorded for: linked by its own note of its session', () => {
  const env = { HEARTHBAY_AGENT_SESSIONS_DIR: path.join(tmp(), 'rec'), CLAUDE_CONFIG_DIR: tmp() };
  const [one, two] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const pid = 987654321; // no process has it, so the real ~/.claude says nothing about it
  const folder = path.join(env.CLAUDE_CONFIG_DIR, 'projects', '-w-app');
  const files = ['tmux_7.json'];
  const note = (j) => {
    fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'sessions', `${pid}.json`), JSON.stringify({ pid, cwd: '/w/app', kind: 'interactive', ...j }));
  };
  const talk = (id, dir = folder) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n'); return fs.realpathSync(path.join(dir, `${id}.jsonl`)); };
  const rows = [{ pid: 50, ppid: 1, args: '-zsh' }, { pid, ppid: 50, args: 'claude' }];
  const link = (at = { rootPid: 50, rows }) => A.linkRunning(files, at, env);
  const now = () => { const r = A.readRecord(files, env); return r && r.rec.session_id; };

  assert.strictEqual(link(), false, 'an older Claude writes no note');
  note({ sessionId: one, updatedAt: Date.now() });
  const file = talk(one);
  assert.strictEqual(link({ rootPid: 60, rows }), false, 'another window');
  assert.strictEqual(link(), true);
  assert.strictEqual(A.readRecord(files, env).map.path, file);
  assert.strictEqual(link(), false, 'once');

  // /clear in a Claude that has no hook.
  note({ sessionId: two, updatedAt: Date.now() + 1000 });
  assert.strictEqual(link(), true);
  assert.strictEqual(now(), two);
  // The hook has said something newer than the note.
  A.writeRecord(files, { session_id: one, transcript_path: file, ts: Date.now() + 5000 }, env);
  assert.strictEqual(link(), false);
  assert.strictEqual(now(), one);

  // The window's first process (`tmux new-window claude`), a session resumed
  // from another folder, and Windows, which has only a list of processes.
  const far = talk(two, path.join(env.CLAUDE_CONFIG_DIR, 'projects', '-w-other'));
  for (const at of [{ rootPid: pid, rows: [{ pid, ppid: 1, args: 'claude' }] }, { rootPid: 50, rows: null, pids: [12, pid] }]) {
    fs.rmSync(path.join(env.HEARTHBAY_AGENT_SESSIONS_DIR, files[0]));
    assert.strictEqual(link(at), true);
    assert.strictEqual(A.readRecord(files, env).map.path, far);
  }

  // What must not be linked: a background run, a conversation kept elsewhere,
  // a note that isn't one, and where the messages are switched off.
  fs.rmSync(path.join(env.HEARTHBAY_AGENT_SESSIONS_DIR, files[0]));
  const three = '33333333-3333-4333-8333-333333333333';
  for (const j of [{ sessionId: one, kind: 'bg' }, { sessionId: three, promptedAt: 5 }, { sessionId: '../../x' }, { sessionId: one, pid: 3 }]) {
    note({ updatedAt: Date.now(), ...j });
    assert.strictEqual(link(), false, JSON.stringify(j));
  }
  note({ sessionId: one, updatedAt: Date.now() });
  assert.strictEqual(A.linkRunning(files, { rootPid: 50, rows }, { ...env, HEARTHBAY_CHAT_TRANSCRIPT: '0' }), false);
  // Nothing sent yet: an empty conversation, not the terminal.
  note({ sessionId: three, updatedAt: Date.now() });
  assert.strictEqual(link(), true);
  assert.strictEqual(now(), three);
});
