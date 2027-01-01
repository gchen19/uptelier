// Chat view transcript mode (#144 phase 2): lib/claude-transcript.js and the
// session-notify hook.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const T = require('./claude-transcript');

function tmp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-transcript-'))); }

const L = (o) => JSON.stringify(o) + '\n';
const user = (uuid, content, extra = {}) => L({ type: 'user', uuid, timestamp: 't', message: { role: 'user', content }, ...extra });
const asst = (uuid, mid, block) => L({ type: 'assistant', uuid, timestamp: 't', message: { id: mid, role: 'assistant', content: [block] } });

test('normalizes prompts, replies, tool calls and results; skips the rest', () => {
  const lines = [
    L({ type: 'api-request-blob', message: { role: 'user', content: 'dup' } }),
    user('u1', 'fix the bug<system-reminder>noise</system-reminder>'),
    asst('a1', 'm1', { type: 'thinking', thinking: 'hmm' }),
    asst('a2', 'm1', { type: 'text', text: 'Looking.' }),
    asst('a3', 'm1', { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git   status', description: 'x' } }),
    user('u2', [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'clean' }], is_error: false }]),
    user('u3', 'meta', { isMeta: true }),
    user('u4', 'side', { isSidechain: true }),
    user('u5', '<command-name>/clear</command-name><command-args></command-args>'),
    user('u6', '<local-command-stdout>done</local-command-stdout>'),
    L({ type: 'system', uuid: 's1', subtype: 'compact_boundary' }),
  ];
  const evs = lines.flatMap((l) => T.normalizeEntry(JSON.parse(l)));
  assert.deepStrictEqual(evs.map((e) => e.k), ['user', 'text', 'tool', 'result', 'cmd', 'note', 'note']);
  assert.strictEqual(evs[0].text, 'fix the bug');
  assert.strictEqual(evs[1].mid, 'm1');
  assert.strictEqual(evs[2].summary, 'git status');
  assert.strictEqual(evs[2].detail, 'git   status');
  assert.deepStrictEqual([evs[3].for, evs[3].text, evs[3].error], ['tu1', 'clean', false]);
  assert.strictEqual(evs[4].text, '/clear');
});

test('what Claude Code says in the user\'s place is a note, not a message of theirs', () => {
  const task = (s) => `<task-notification>\n<task-id>a1</task-id>\n<output-file>C:\\t\\a1.output</output-file>\n<status>completed</status>\n${s}<note>May notify more than once.</note>\n<result>A long report</result>\n</task-notification>`;
  const one = (text, extra) => T.normalizeEntry(JSON.parse(user('u', text, extra))).map((e) => [e.k, e.text]);
  const origin = { kind: 'task-notification' };
  assert.deepStrictEqual(one(task('<summary>Agent "Look up &lt;x&gt;" finished</summary>\n'), { origin }), [['note', 'Agent "Look up <x>" finished']]);
  assert.deepStrictEqual(one(task('<summary>Agent "a" finished</summary>\n')), [['note', 'Agent "a" finished']], 'without an origin (older versions)');
  assert.strictEqual(one(task(`<summary>${'y'.repeat(900)}</summary>`), { origin })[0][1].length, 200);
  assert.deepStrictEqual(one('This session is being continued from a previous conversation', { isCompactSummary: true }), []);
  // Someone pasting one, or writing about it, did say that.
  assert.strictEqual(one(task(''), { origin: { kind: 'human' } })[0][0], 'user');
  assert.deepStrictEqual(one('what is a <task-notification>?'), [['user', 'what is a <task-notification>?']]);
});

test('long tool results are clipped and flagged', () => {
  const [ev] = T.normalizeEntry(JSON.parse(user('u', [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(10000) }])));
  assert.strictEqual(ev.truncated, true);
  assert.strictEqual(ev.text.length, 4000);
});

test('readEvents resumes by offset and never consumes a partial line', async () => {
  const d = tmp();
  const f = path.join(d, 's.jsonl');
  fs.writeFileSync(f, user('u1', 'one') + asst('a1', 'm', { type: 'text', text: 'hi' }));
  const r1 = await T.readEvents(f, 0);
  assert.deepStrictEqual(r1.events.map((e) => e.k), ['user', 'text']);
  const half = user('u2', 'two');
  fs.appendFileSync(f, half.slice(0, 10));
  const r2 = await T.readEvents(f, r1.offset);
  assert.strictEqual(r2.events.length, 0);
  assert.strictEqual(r2.offset, r1.offset);
  fs.appendFileSync(f, half.slice(10));
  const r3 = await T.readEvents(f, r2.offset);
  assert.deepStrictEqual(r3.events.map((e) => e.text), ['two']);
});

test('first load reads only the tail, starting at a line boundary', async () => {
  const d = tmp();
  const f = path.join(d, 's.jsonl');
  const big = 'y'.repeat(4000);
  let s = '';
  for (let i = 0; i < 600; i++) s += user(`u${i}`, `${i} ${big}`);
  fs.writeFileSync(f, s);
  const r = await T.readEvents(f, -1);
  assert.strictEqual(r.truncatedHead, true);
  assert.ok(r.events.length > 0 && r.events.length < 600);
  assert.strictEqual(r.events[r.events.length - 1].text.split(' ')[0], '599');
  assert.strictEqual(r.offset, r.size);
});

test('an offset past the end (file replaced) restarts from the tail', async () => {
  const d = tmp();
  const f = path.join(d, 's.jsonl');
  fs.writeFileSync(f, user('u1', 'new'));
  const r = await T.readEvents(f, 999999);
  assert.strictEqual(r.reset, true);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['new']);
});

test('transcript paths outside Claude projects dirs are refused', (t) => {
  const cfg = tmp();
  const env = { CLAUDE_CONFIG_DIR: cfg };
  const proj = path.join(cfg, 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  const good = path.join(proj, 's.jsonl');
  fs.writeFileSync(good, '');
  assert.strictEqual(T.validTranscriptPath(good, env), fs.realpathSync(good));
  const outside = path.join(tmp(), 'secret.jsonl');
  fs.writeFileSync(outside, '');
  assert.strictEqual(T.validTranscriptPath(outside, env), null);
  assert.strictEqual(T.validTranscriptPath(path.join(proj, '..', '..', '..', 'x.jsonl'), env), null);
  assert.strictEqual(T.validTranscriptPath(path.join(proj, 'notes.txt'), env), null);
  // Not created yet (a fresh session): accepted if its directory is valid.
  assert.strictEqual(T.validTranscriptPath(path.join(proj, 'new.jsonl'), env), path.join(fs.realpathSync(proj), 'new.jsonl'));
  // ...and so is a project dir not created yet, directly under projects.
  const projReal = fs.realpathSync(path.join(cfg, 'projects'));
  assert.strictEqual(T.validTranscriptPath(path.join(cfg, 'projects', 'fresh', 'new.jsonl'), env), path.join(projReal, 'fresh', 'new.jsonl'));
  assert.strictEqual(T.validTranscriptPath(path.join(cfg, 'nope', 'new.jsonl'), env), null);
  assert.strictEqual(T.validTranscriptPath(path.join(cfg, 'projects', 'a', 'b', 'new.jsonl'), env), null);
  // A symlink inside projects pointing outside is resolved and refused.
  const link = path.join(proj, 'link.jsonl');
  try {
    fs.symlinkSync(outside, link);
  } catch (e) {
    // Windows without Developer Mode or admin can't create symlinks.
    if (e.code === 'EPERM') return t.skip('symlinks not permitted here');
    throw e;
  }
  assert.strictEqual(T.validTranscriptPath(link, env), null);
});

test('the hook writes a mapping the server reads back (upteld and tmux keys)', () => {
  const cfg = tmp();
  const sessions = path.join(tmp(), 'agent-sessions');
  const proj = path.join(cfg, 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  const tp = path.join(proj, 'abc.jsonl');
  fs.writeFileSync(tp, '');
  const hook = path.join(__dirname, '..', 'scripts', 'hooks', 'session-notify.js');
  const payload = JSON.stringify({ session_id: 'abc', transcript_path: tp, cwd: '/w', hook_event_name: 'SessionStart', source: 'startup' });
  const env = { ...process.env, UPTELIER_AGENT_SESSIONS_DIR: sessions, CLAUDE_CONFIG_DIR: cfg };
  delete env.TMUX_PANE;
  delete env.UPTELD_NS;
  const out = execFileSync(process.execPath, [hook], { input: payload, env: { ...env, UPTEL_WINDOW: 'claude-hub:3' } });
  assert.strictEqual(out.length, 0, 'the hook prints nothing (SessionStart stdout reaches Claude)');
  execFileSync(process.execPath, [hook], { input: payload, env: { ...env, UPTEL_WINDOW: '', TMUX_PANE: '%12' } });
  const tenv = { UPTELIER_AGENT_SESSIONS_DIR: sessions, CLAUDE_CONFIG_DIR: cfg };
  const m1 = T.readMapping(T.windowKeyFiles('claude-hub', 3, null), tenv);
  assert.strictEqual(m1.sessionId, 'abc');
  assert.strictEqual(m1.path, fs.realpathSync(tp));
  const m2 = T.readMapping(T.windowKeyFiles('other', 0, '%12'), tenv);
  assert.strictEqual(m2.sessionId, 'abc');
  T.forgetMapping(T.windowKeyFiles('claude-hub', 3, null), tenv);
  assert.strictEqual(T.readMapping(T.windowKeyFiles('claude-hub', 3, null), tenv), null);
});

test('the hook is silent and harmless outside an Uptelier window or on junk input', () => {
  const hook = path.join(__dirname, '..', 'scripts', 'hooks', 'session-notify.js');
  const env = { ...process.env, UPTEL_WINDOW: '', TMUX_PANE: '' };
  assert.strictEqual(execFileSync(process.execPath, [hook], { input: '{}', env }).length, 0);
  assert.strictEqual(execFileSync(process.execPath, [hook], { input: 'not json', env: { ...env, UPTEL_WINDOW: 'a:1' } }).length, 0);
});

test('launch command: --settings for claude only; `command` bypasses shell wrappers off Windows', () => {
  assert.strictEqual(T.claudeLaunchCommand('claude', '/h/s.json', 'darwin'), 'command claude --settings "/h/s.json"');
  assert.strictEqual(T.claudeLaunchCommand('claude --model opus', '/h/s.json', 'linux'), 'command claude --settings "/h/s.json" --model opus');
  assert.strictEqual(T.claudeLaunchCommand('claude', '/h/s.json', 'win32'), 'claude --settings "/h/s.json"');
  assert.strictEqual(T.claudeLaunchCommand('claude', null, 'darwin'), 'command claude');
  assert.strictEqual(T.claudeLaunchCommand('claude', '/we"ird/s.json', 'darwin'), 'command claude');
  assert.strictEqual(T.claudeLaunchCommand('claudette', '/h/s.json', 'darwin'), 'claudette');
  assert.strictEqual(T.claudeLaunchCommand('gemini', '/h/s.json', 'darwin'), 'gemini');
});

test('commandList: built-ins plus skills from the transcript, falling back to a sibling', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const t = require('./claude-transcript');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-cmds-')));
  const a = path.join(dir, 'a.jsonl');
  const listing = (names, content) => JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', names, content } });
  fs.writeFileSync(a, [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    listing(['init', 'my-skill', 'plug:do-thing', 'bad name!'], '- my-skill: Does a thing. More text here.\n- plug:do-thing: Plugin thing'),
  ].join('\n') + '\n');
  const l = await t.commandList(a);
  const names = l.map((c) => c.name);
  assert.ok(names.includes('clear'));
  assert.equal(names.filter((n) => n === 'init').length, 1); // built-in wins, no duplicate
  assert.deepEqual(l.filter((c) => c.kind === 'skill').map((c) => [c.name, c.desc]), [['my-skill', 'Does a thing.'], ['plug:do-thing', 'Plugin thing']]);
  // Appended listing is picked up incrementally.
  fs.appendFileSync(a, listing(['later'], '- later: Added later') + '\n');
  assert.ok((await t.commandList(a)).some((c) => c.name === 'later'));
  // A session without a transcript yet uses the newest sibling's listing.
  const fresh = await t.commandList(path.join(dir, 'missing.jsonl'));
  assert.ok(fresh.some((c) => c.name === 'my-skill'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('window records are kept per upteld namespace', () => {
  const cfg = tmp();
  const sessions = path.join(tmp(), 'agent-sessions');
  const proj = path.join(cfg, 'projects', 'p');
  fs.mkdirSync(proj, { recursive: true });
  const hook = path.join(__dirname, '..', 'scripts', 'hooks', 'session-notify.js');
  const env = { ...process.env, UPTELIER_AGENT_SESSIONS_DIR: sessions, CLAUDE_CONFIG_DIR: cfg, UPTEL_WINDOW: 'claude-hub:0' };
  delete env.TMUX_PANE;
  for (const [ns, id] of [['devchat', 'real'], ['e2e-1', 'test']]) {
    const tp = path.join(proj, `${id}.jsonl`);
    fs.writeFileSync(tp, '');
    execFileSync(process.execPath, [hook], { input: JSON.stringify({ session_id: id, transcript_path: tp, hook_event_name: 'SessionStart' }), env: { ...env, UPTELD_NS: ns } });
  }
  const tenv = { UPTELIER_AGENT_SESSIONS_DIR: sessions, CLAUDE_CONFIG_DIR: cfg };
  assert.strictEqual(T.readMapping(T.windowKeyFiles('claude-hub', 0, null, 'devchat'), tenv).sessionId, 'real');
  assert.strictEqual(T.readMapping(T.windowKeyFiles('claude-hub', 0, null, 'e2e-1'), tenv).sessionId, 'test');
  // A test server making its own claude-hub:0 clears only its own record.
  T.forgetMapping(T.windowKeyFiles('claude-hub', 0, null, 'e2e-1'), tenv);
  assert.strictEqual(T.readMapping(T.windowKeyFiles('claude-hub', 0, null, 'devchat'), tenv).sessionId, 'real');
  assert.strictEqual(T.readMapping(T.windowKeyFiles('claude-hub', 0, null, 'e2e-1'), tenv), null);
});

// ---- entries bigger than a read (#144) ---------------------------------------

// These files are large: don't leave them behind.
const big = (t) => { const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return path.join(d, 's.jsonl'); };
const image = (uuid, bytes) => user(uuid, [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { data: 'A'.repeat(bytes) } }] }]);
async function follow(f, offset, polls = 20) {
  const events = [];
  for (let i = 0; i < polls; i++) {
    const r = await T.readEvents(f, offset);
    events.push(...r.events);
    offset = r.offset;
    if (r.pending || r.offset >= r.size) return { events, offset, size: r.size, pending: r.pending, polls: i + 1 };
  }
  assert.fail(`still asking for more after ${polls} polls at ${offset}`);
}

test('a line longer than one read is passed, not polled forever', async (t) => {
  const f = big(t);
  fs.writeFileSync(f, user('u1', 'before'));
  const at = (await T.readEvents(f, -1)).offset;
  fs.appendFileSync(f, image('big', 9 << 20) + user('u2', 'after'));
  const r = await follow(f, at);
  assert.deepStrictEqual(r.events.map((e) => [e.k, e.text]), [['result', '[image]'], ['user', 'after']]);
  assert.strictEqual(r.offset, r.size);
});

test('a line too large to parse is skipped with a note', async (t) => {
  const f = big(t);
  fs.writeFileSync(f, user('u1', 'before'));
  const at = (await T.readEvents(f, -1)).offset;
  fs.appendFileSync(f, image('huge', 33 << 20) + user('u2', 'after'));
  const r = await follow(f, at);
  assert.deepStrictEqual(r.events.map((e) => e.k), ['note', 'user']);
  assert.match(r.events[0].text, /33 MB/);
});

test('a line still being written waits, whatever its size, without a hot loop', async (t) => {
  const f = big(t);
  fs.writeFileSync(f, user('u1', 'before'));
  const at = (await T.readEvents(f, -1)).offset;
  for (const line of [user('u2', 'half'), image('big', 5 << 20)]) {
    fs.truncateSync(f, at);
    fs.appendFileSync(f, line.slice(0, -20));
    let r = await T.readEvents(f, at);
    assert.deepStrictEqual([r.offset, r.events.length, r.pending], [at, 0, true]);
    fs.appendFileSync(f, line.slice(-20));
    r = await T.readEvents(f, at);
    assert.strictEqual(r.events.length, 1);
    assert.strictEqual(r.offset, r.size);
  }
});

test('a first load looks past a last line bigger than the tail', async (t) => {
  const f = big(t);
  fs.writeFileSync(f, user('u0', 'x'.repeat(5000)).repeat(4000) + user('u1', 'one') + user('u2', 'two') + image('big', 2 << 20));
  const r = await T.readEvents(f, -1);
  assert.deepStrictEqual(r.events.slice(-3).map((e) => e.text), ['one', 'two', '[image]']);
  assert.strictEqual(r.truncatedHead, true);
  assert.strictEqual(r.offset, r.size);
  // The big one half written: the same history, resuming at its start.
  fs.truncateSync(f, r.size - 100);
  const h = await T.readEvents(f, -1);
  assert.strictEqual(h.events.at(-1).text, 'two');
  assert.ok(h.pending);
});

test('the command list of a huge transcript does not hold up the event loop', async (t) => {
  const f = big(t);
  const listing = (name) => L({ type: 'attachment', attachment: { type: 'skill_listing', names: [name], content: `- ${name}: Does it` } });
  const filler = user('u', 'z'.repeat(200000)).repeat(50); // 10 MB
  fs.writeFileSync(f, listing('first'));
  for (let i = 0; i < 12; i++) fs.appendFileSync(f, filler);
  fs.appendFileSync(f, image('big', 3 << 20) + listing('last'));
  let worst = 0; let was = performance.now();
  const iv = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - was); was = n; }, 1);
  const [a, b] = await Promise.all([T.commandList(f), T.commandList(f)]);
  clearInterval(iv);
  for (const l of [a, b]) assert.deepStrictEqual(l.filter((c) => c.kind === 'skill').map((c) => c.name), ['first', 'last']);
  assert.ok(worst < 150, `blocked for ${Math.round(worst)} ms`);
});

test('a last entry larger than a first load ever reads says so instead of showing nothing', async (t) => {
  const f = big(t);
  fs.writeFileSync(f, user('u1', 'one') + image('huge', 25 << 20));
  const r = await T.readEvents(f, -1);
  assert.deepStrictEqual(r.events.map((e) => e.k), ['note']);
  assert.strictEqual(r.offset, r.size);
  fs.appendFileSync(f, user('u2', 'after'));
  assert.deepStrictEqual((await T.readEvents(f, r.offset)).events.map((e) => e.text), ['after']);
});

test('an entry of an unforeseen shape does not hide the others', async (t) => {
  const f = big(t);
  fs.writeFileSync(f, user('u1', 'one') + 'null\n' + user('u2', 'two'));
  const { readJsonl } = require('./jsonl-tail');
  const r = await readJsonl(f, -1, (e) => [{ k: e.type }]);
  assert.deepStrictEqual(r.events.map((e) => e.k), ['user', 'user']);
});

test('the questions Claude asks come whole, with their options', () => {
  const ask = (input) => T.normalizeEntry({ type: 'assistant', uuid: 'u1', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input }] } })[0];
  assert.deepStrictEqual(ask({ questions: [{ question: 'Which one?', header: 'Pick', multiSelect: true, options: [{ label: 'A', description: 'first' }, { label: 'B' }] }] }).asks,
    [{ question: 'Which one?', multi: true, options: [{ label: 'A', desc: 'first' }, { label: 'B', desc: '' }] }]);
  assert.strictEqual(ask({ questions: 'no' }).asks, undefined);
  assert.strictEqual(ask({ questions: [null, { question: 'x' }] }).asks, undefined);
  assert.strictEqual(T.normalizeEntry({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { questions: [{ options: [] }] } }] } })[0].asks, undefined);
});

// Shapes as Claude Code 2.1.358 writes them.
test('a message sent while Claude works: waits, then is read in the middle of the turn', () => {
  const one = (o) => T.normalizeEntry(o);
  const q = (operation, content, extra = {}) => one({ type: 'queue-operation', operation, timestamp: 't', sessionId: 's', ...(content === undefined ? {} : { content }), ...extra }).map(({ id, ...e }) => { assert.match(id, /^t:\w+:[0-9a-f]{8}$/); return e; });
  assert.deepStrictEqual(q('enqueue', 'also the blue one'), [{ k: 'queue', ts: 't', op: 'add', text: 'also the blue one' }]);
  assert.deepStrictEqual(q('enqueue', '<task-notification>\n<task-id>a</task-id>'), [{ k: 'queue', ts: 't', op: 'add' }], 'not the user\'s: only that there is something');
  assert.deepStrictEqual(q('enqueue'), [{ k: 'queue', ts: 't', op: 'add' }]);
  assert.deepStrictEqual(q('dequeue'), [{ k: 'queue', ts: 't', op: 'next' }]);
  assert.deepStrictEqual(q('popAll', 'also the blue one'), [{ k: 'queue', ts: 't', op: 'clear' }]);
  assert.deepStrictEqual(q('remove', 'also the blue one', { reason: 'absorbed_mid_turn' }), []);
  assert.deepStrictEqual(q('remove', '<task-notification>x', { reason: 'absorbed_mid_turn' }), [{ k: 'queue', ts: 't', op: 'drop' }]);
  const att = (a, extra = {}) => one({ type: 'attachment', uuid: 'q1', timestamp: 't', attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, ...a }, ...extra });
  assert.deepStrictEqual(att({ prompt: 'also the blue one' }), [{ k: 'user', id: 'q1', ts: 't', text: 'also the blue one' }]);
  assert.strictEqual(att({ prompt: [{ type: 'text', text: 'look' }, { type: 'image' }] })[0].text, 'look\n[image]');
  assert.strictEqual(att({ prompt: 'older version', origin: undefined }).length, 1);
  assert.deepStrictEqual(att({ prompt: '<task-notification>x</task-notification>', commandMode: 'task-notification', origin: { kind: 'task-notification' } }), []);
  assert.deepStrictEqual(att({ prompt: 'from an agent', origin: { kind: 'peer' }, isMeta: true }), []);
  assert.deepStrictEqual(att({ prompt: 'x' }, { isSidechain: true }), []);
  assert.deepStrictEqual(one({ type: 'attachment', attachment: { type: 'skill_listing', content: 'x' } }), []);
});

test('the queue is read from the file, not skipped with the bookkeeping', async () => {
  const f = path.join(tmp(), 't.jsonl');
  fs.writeFileSync(f, user('u1', 'go') + L({ type: 'queue-operation', operation: 'enqueue', content: 'more' })
    + L({ type: 'attachment', uuid: 'q', attachment: { type: 'queued_command', prompt: 'more', commandMode: 'prompt', origin: { kind: 'human' } } })
    + L({ type: 'system', subtype: 'turn_duration', uuid: 'e' }));
  assert.deepStrictEqual((await T.readEvents(f, -1)).events.map((e) => e.k), ['user', 'queue', 'user', 'end']);
});

test('commands recorded as system entries; Stop is not something the user said', () => {
  const sys = (content) => T.normalizeEntry({ type: 'system', subtype: 'local_command', uuid: 's', timestamp: 't', content });
  assert.deepStrictEqual(sys('<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>'), [{ k: 'cmd', id: 's', ts: 't', text: '/context' }]);
  assert.strictEqual(sys('<local-command-stdout> \u001b[1mContext usage\u001b[22m\n  \u001b[38;2;1;2;3m\u26c0 9k\u001b[39m\n</local-command-stdout>')[0].text, ' Context usage\n  \u26c0 9k');
  assert.deepStrictEqual(sys('something else'), []);
  const stop = T.normalizeEntry(JSON.parse(user('u', [{ type: 'text', text: '[Request interrupted by user for tool use]' }])));
  assert.deepStrictEqual(stop.map((e) => [e.k, e.text]), [['note', 'Interrupted'], ['end', undefined]]);
});
