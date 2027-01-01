// Antigravity CLI and OpenCode, server side: their records as chat events,
// which record is a window's, and how they are launched. The shapes are what
// agy 1.6.4 and OpenCode 2.6.7 wrote.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const A = require('./agents');
const agy = require('./agents/agy');
const oc = require('./agents/opencode');
const { available } = require('./agents/sqlite');

const skip = available() ? false : 'this Node has no node:sqlite';
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uptel-agents-')));
const ID = '6d94f540-fc0d-4978-bb00-5f68678696bd';
const ID2 = '400239c8-7a39-4e0e-a368-2830792fb0df';

// ---- Antigravity ---------------------------------------------------------------

const STEPS = [
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-28T18:16:22Z', content: '<USER_REQUEST>\nRead a and b\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>' },
  { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: 't1', content: 'Reading.', tool_calls: [
    { name: 'read_file', args: { Path: '"/w/a.txt"' } }, { name: 'run_command', args: { CommandLine: '"ls /nope"', WaitMsBeforeAsync: '5000', toolSummary: '"List"' } }] },
  { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: 't2', content: 'Created At: x\nCompleted At: y\nShowing lines 1-1 of 1\none' },
  { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: 'file does not exist', created_at: 't2', content: 'Created At: x\nCompleted At: y\nEncountered error' },
  { step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: 't3', content: 'not from the user' },
  { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: 't4', content: 'Done.' },
];
function agyHome(convs) { // [{ id, cwd, steps, parent }]
  const dir = tmp();
  for (const c of convs) {
    const f = agy.transcriptFor(c.id, { UPTELIER_AGY_DIR: dir });
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, c.steps.map((s) => JSON.stringify(s) + '\n').join(''));
  }
  if (available()) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
    db.exec('CREATE TABLE conversation_summaries (conversation_id text, title text, preview text, workspace_uris text, parent_conversation_id text)');
    for (const c of convs) db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run(c.id, '', 'Read a and b', JSON.stringify([pathToFileURL(c.cwd).href]), c.parent || '');
    db.close();
  }
  return { dir, env: { UPTELIER_AGY_DIR: dir } };
}

test('agy: steps become chat events, each result with the call it answers', async () => {
  const { env } = agyHome([{ id: ID, cwd: '/w', steps: STEPS }]);
  const r = await agy.readEvents(agy.transcriptFor(ID, env), -1);
  assert.deepStrictEqual(r.events.map((e) => [e.k, e.text || e.summary]), [
    ['user', 'Read a and b'], ['text', 'Reading.'], ['tool', '/w/a.txt'], ['tool', 'ls /nope'],
    ['result', 'Showing lines 1-1 of 1\none'], ['result', 'Encountered error'], ['text', 'Done.']]);
  const [read, ls] = r.events.filter((e) => e.k === 'tool');
  const res = r.events.filter((e) => e.k === 'result');
  assert.deepStrictEqual(res.map((e) => [e.for, e.error]), [[read.id, false], [ls.id, true]]);
  assert.strictEqual(read.path, '/w/a.txt');
  assert.strictEqual(ls.detail, 'ls /nope');
  // In two goes, cut between a call and its result: they still belong together.
  const f = agy.transcriptFor(ID, env);
  const cut = STEPS.slice(0, 2).reduce((n, s) => n + Buffer.byteLength(JSON.stringify(s)) + 1, 0);
  assert.strictEqual((await agy.readEvents(f, cut)).events[0].for, read.id);
});

test('agy: only its own transcripts are read', () => {
  const { dir, env } = agyHome([{ id: ID, cwd: '/w', steps: STEPS }]);
  assert.strictEqual(agy.validTranscriptPath(agy.transcriptFor(ID, env), env), agy.transcriptFor(ID, env));
  for (const p of [path.join(dir, 'brain', ID, 'x.jsonl'), path.join(dir, 'settings.json'), '/etc/passwd', path.join(dir, 'brain', '..', '..', 'x', '.system_generated', 'logs', 'transcript.jsonl')]) {
    assert.strictEqual(agy.validTranscriptPath(p, env), null, p);
  }
});

test('agy: a launch finds the conversation of its folder that began after it', { skip }, () => {
  const t0 = Date.parse('2026-12-28T18:16:20Z');
  const cwd = tmp();
  const { env } = agyHome([
    { id: ID, cwd, steps: [{ ...STEPS[0], created_at: '2026-12-28T10:00:00Z' }] }, // before
    { id: ID2, cwd, steps: STEPS },
    { id: '11111111-7a39-4e0e-a368-2830792fb0df', cwd, steps: STEPS, parent: ID2 }, // a subagent's
    { id: '22222222-7a39-4e0e-a368-2830792fb0df', cwd: tmp(), steps: STEPS }, // elsewhere
  ]);
  assert.deepStrictEqual(agy.discover({ cwd, startedAfter: t0 }, env).map((c) => c.id), [ID2]);
  assert.deepStrictEqual(new Set(agy.discover({ cwd }, env).map((c) => c.id)), new Set([ID, ID2]));
  assert.strictEqual(agy.sessionCwd(agy.transcriptFor(ID2, env), env), cwd);

  const e = { ...env, UPTELIER_AGENT_SESSIONS_DIR: tmp() };
  assert.deepStrictEqual(A.launch('agy --mode plan', {}, { platform: 'linux', cwd, now: t0, env: e }), { line: 'command agy --mode plan', agent: 'agy', record: { agent: 'agy' } }, 'the process says it there');
  const l = A.launch('agy --mode plan', {}, { platform: 'darwin', cwd, now: t0, env: e });
  assert.deepStrictEqual(l.record, { agent: 'agy', pending: true, cwd, since: t0 });
  A.writeRecord(['tmux_1.json'], l.record, e);
  A.writeRecord(['tmux_2.json'], { agent: 'agy', session_id: ID2, transcript_path: agy.transcriptFor(ID2, env) }, e);
  assert.strictEqual(A.readRecord(['tmux_1.json'], e).map, null, 'another window shows that one');
  fs.rmSync(path.join(e.UPTELIER_AGENT_SESSIONS_DIR, 'tmux_2.json'));
  assert.strictEqual(A.readRecord(['tmux_1.json'], e).map.sessionId, ID2);
  const named = A.launch(`agy --conversation ${ID}`, {}, { platform: 'linux', cwd, env: e });
  assert.strictEqual(named.record.transcript_path, agy.transcriptFor(ID, env));
  assert.strictEqual(A.launch('agy -p "x"', {}, { platform: 'linux', cwd, env: e }).record, null, 'prints and ends');
});

test('agy: the conversation is the one its process has open, not a neighbour\'s', { skip: skip || (process.platform === 'win32' && 'no symlinks') }, () => {
  const cwd = tmp();
  const SUB = '11111111-7a39-4e0e-a368-2830792fb0df';
  const { dir, env } = agyHome([{ id: ID, cwd, steps: STEPS }, { id: ID2, cwd, steps: STEPS }, { id: SUB, cwd, steps: STEPS, parent: ID }]);
  const proc = tmp();
  const holds = (pid, ...files) => {
    fs.rmSync(path.join(proc, String(pid)), { recursive: true, force: true });
    fs.mkdirSync(path.join(proc, String(pid), 'fd'), { recursive: true });
    files.forEach((f, i) => fs.symlinkSync(f, path.join(proc, String(pid), 'fd', String(i))));
  };
  const conv = (id) => path.join(dir, 'conversations', `${id}.db`);
  holds(7, '/dev/null', path.join(dir, 'conversation_summaries.db'), conv(ID), `${conv(ID)}-wal`, conv(SUB));
  holds(8, '/dev/null', path.join(dir, 'conversation_summaries.db'));
  const s = agy.running(7, env, proc);
  assert.deepStrictEqual([s.id, s.path, s.cwd], [ID, agy.transcriptFor(ID, env), cwd]);
  assert.strictEqual(agy.running(8, env, proc), null, 'nothing said to it yet');
  holds(7, conv(ID2)); // after /clear or /resume
  assert.strictEqual(agy.running(7, env, proc).id, ID2);
  assert.strictEqual(agy.running(9, env, proc), null);
});

test('agy: its commands, and skills as commands', () => {
  const { dir, env } = agyHome([]);
  const add = (name, head) => { fs.mkdirSync(path.join(dir, 'skills', name), { recursive: true }); fs.writeFileSync(path.join(dir, 'skills', name, 'SKILL.md'), `---\n${head}\n---\nx`); };
  add('ship', 'name: ship\ndescription: "Ship it"');
  add('quiet', 'description: no\ndisable-slash-command: true');
  const list = agy.commandList({}, env);
  assert.ok(list.some((c) => c.name === 'help'));
  assert.deepStrictEqual(list.filter((c) => c.kind === 'skill'), [{ name: 'ship', desc: 'Ship it', kind: 'skill' }]);
});

// ---- OpenCode ------------------------------------------------------------------

const S1 = 'ses_d42280b3cffe88jaQOUH44UwEs';
const T = 1798481376457;
function ocHome({ v2 = true } = {}) {
  const data = tmp();
  const env = { XDG_DATA_HOME: data, XDG_CONFIG_HOME: path.join(data, 'config') };
  fs.mkdirSync(path.join(data, 'opencode'), { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(data, 'opencode', 'opencode.db'));
  if (!v2) { db.exec('CREATE TABLE session (id text)'); db.close(); return { env }; }
  db.exec(`CREATE TABLE session_v2 (id text, parent_id text, directory text, title text, time_created integer, time_updated integer);
    CREATE TABLE session_message (id text, session_id text, type text, seq integer, time_created integer, data text);
    CREATE TABLE session_part (message_id text, session_id text, ordinal integer, type text, data text)`);
  const session = (id, dir, at, parent = null) => db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?)').run(id, parent, dir, `About ${id.slice(4, 8)}`, at, at + 500);
  const msg = (sid, id, type, seq, data, parts = []) => {
    db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(id, sid, type, seq, T, JSON.stringify(data));
    parts.forEach((p, i) => db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?)').run(id, sid, i, p.type, JSON.stringify(p)));
  };
  return { env, db, session, msg };
}
const TOOL = { type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { command: 'echo hi; exit 3' }, content: [{ type: 'text', text: 'hi\n' }, { type: 'text', text: 'Exit code: 3' }], metadata: { exit: 3 } } };

test('opencode: messages become chat events; a step still running is held back', { skip }, () => {
  const { env, session, msg, db } = ocHome();
  session(S1, '/w', T);
  msg(S1, 'm1', 'user', 4, { text: 'run it', files: [] });
  msg(S1, 'm2', 'assistant', 5, { time: { created: 1, completed: 2 } }, [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: 'Let me check.' }, TOOL]);
  msg(S1, 'm3', 'idle', 9, { outcome: 'interrupted' });
  msg(S1, 'm4', 'shell', 12, { command: 'ls', time: { completed: 1 }, exit: 0, output: { output: 'notes.txt\n' } });
  msg(S1, 'm5', 'assistant', 15, { time: { created: 1 } }, [{ type: 'text', text: 'half a sen' }]);
  const f = oc.transcriptFor(S1, env);
  const r = oc.readEvents(f, -1);
  assert.deepStrictEqual(r.events.map((e) => [e.k, e.text || e.summary]), [
    ['user', 'run it'], ['text', 'Let me check.'], ['tool', 'echo hi; exit 3'], ['result', 'hi\n\nExit code: 3'],
    ['note', 'Interrupted'], ['tool', 'ls'], ['result', 'notes.txt\n']]);
  assert.strictEqual(r.events[3].for, r.events[2].id);
  assert.deepStrictEqual([r.events[3].error, r.events[6].error], [true, false]);
  assert.deepStrictEqual([r.offset, r.size, r.pending, r.reset], [13, 16, true, false]);
  assert.deepStrictEqual(oc.readEvents(f, 13).events, []);
  db.prepare("UPDATE session_message SET data = ? WHERE id = 'm5'").run(JSON.stringify({ time: { completed: 3 }, error: { type: 'provider.free-limit', message: 'Free usage limit reached.' } }));
  const more = oc.readEvents(f, 13);
  assert.deepStrictEqual(more.events.map((e) => [e.k, e.text]), [['text', 'half a sen'], ['note', 'Free usage limit reached.']]);
  assert.deepStrictEqual([more.offset, more.pending], [16, false]);
  assert.strictEqual(oc.readEvents(f, 99).reset, true);
  assert.strictEqual(oc.sessionCwd(f), '/w');
  db.close();
});

test('opencode: its record says when a turn is over', { skip }, () => {
  const { env, session, msg, db } = ocHome();
  session(S1, '/w', T);
  const f = oc.transcriptFor(S1, env);
  assert.strictEqual(oc.turnOver(f), null);
  msg(S1, 'm1', 'user', 4, { text: 'go' });
  assert.strictEqual(oc.turnOver(f), false);
  msg(S1, 'm2', 'idle', 9, { outcome: 'succeeded' });
  msg(S1, 'm3', 'agent-switched', 11, {});
  assert.strictEqual(oc.turnOver(f), true);
  msg(S1, 'm4', 'user', 14, { text: 'and on' });
  assert.strictEqual(oc.turnOver(f), false);
  assert.strictEqual(oc.turnOver(oc.transcriptFor(S1, { XDG_DATA_HOME: '/nowhere' })), null);
  db.close();
});

test('opencode: a long conversation opens at its end; the rest of a backlog follows', { skip }, () => {
  const { env, session, msg, db } = ocHome();
  session(S1, '/w', T);
  db.exec('BEGIN');
  for (let i = 0; i < 700; i++) msg(S1, `m${i}`, 'user', i, { text: `t${i}` });
  db.exec('COMMIT');
  const f = oc.transcriptFor(S1, env);
  const r = oc.readEvents(f, -1);
  assert.deepStrictEqual([r.events.length, r.events[0].text, r.truncatedHead, r.offset], [300, 't400', true, 700]);
  let at = 0, n = 0;
  for (let i = 0; i < 5; i++) { const p = oc.readEvents(f, at); n += p.events.length; at = p.offset; }
  assert.deepStrictEqual([n, at], [700, 700]);
  db.close();
});

test('opencode: a path names its database and one session, nothing else', { skip }, () => {
  const { env, db } = ocHome();
  const f = oc.transcriptFor(S1, env);
  assert.strictEqual(oc.validTranscriptPath(f, env), f);
  for (const p of [f.split('#')[0], `${f}'--`, `/etc/passwd#${S1}`, `${f.split('#')[0].replace('opencode.db', 'other.db')}#${S1}`]) assert.strictEqual(oc.validTranscriptPath(p, env), null, p);
  db.close();
});

test('opencode: Uptelier chooses the session where version 2 is, and never asks version 1 to', { skip }, () => {
  const { env, session, db } = ocHome();
  const go = (cmd, e = env) => A.launch(cmd, {}, { platform: 'linux', cwd: '/w', now: T, env: e });
  const l = go('opencode --auto');
  const m = /^command opencode --session (ses_\w+) --auto$/.exec(l.line);
  assert.ok(m, l.line);
  assert.deepStrictEqual(l.record, { agent: 'opencode', session_id: m[1], transcript_path: oc.transcriptFor(m[1], env) });
  assert.strictEqual(oc.newSessionId(T).slice(0, 13), 'ses_d42280b36', 'sorts among its own');
  assert.strictEqual(go(`opencode -s ${S1}`).record.session_id, S1);
  assert.deepStrictEqual([go('opencode -c').line, go('opencode -c').record], ['command opencode -c', { agent: 'opencode' }]);
  assert.strictEqual(go('opencode run hi').record, null);
  assert.strictEqual(go('opencode mini').record.pending, true);
  const v1 = ocHome({ v2: false }).env;
  assert.deepStrictEqual([go('opencode', v1).line, go('opencode', v1).record.pending], ['command opencode', true]);
  assert.strictEqual(go('opencode', { XDG_DATA_HOME: tmp() }).line, 'command opencode', 'never run here yet');
  // A WSL window has a home of its own.
  assert.deepStrictEqual(A.launch('opencode', {}, { platform: 'linux', local: false, env }).record, { agent: 'opencode' });

  session('ses_aaaaaaaa1', '/w', T - 9000);
  session('ses_bbbbbbbb1', '/w', T + 10);
  session('ses_cccccccc1', '/other', T + 20);
  session('ses_dddddddd1', '/w', T + 30, 'ses_bbbbbbbb1');
  assert.deepStrictEqual(oc.discover({ cwd: '/w', startedAfter: T }, env).map((s) => s.id), ['ses_bbbbbbbb1']);
  db.close();
});

test('opencode: commands from its folders, nested ones by path', { skip }, () => {
  const { env, db } = ocHome();
  const d = path.join(env.XDG_CONFIG_HOME, 'opencode', 'commands', 'team');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'review.md'), '---\ndescription: Review it\n---\nReview $ARGUMENTS');
  assert.deepStrictEqual(oc.commandList({}, env).filter((c) => c.kind === 'custom'), [{ name: 'team/review', desc: 'Review it', kind: 'custom' }]);
  db.close();
});

test('both are told apart by their process, and their helpers are no agents', () => {
  for (const [args, id] of [
    ['agy', 'agy'], ['/home/u/.local/bin/agy --mode plan', 'agy'], ['agy -p hello', null], ['/home/u/.local/bin/agy server run', null],
    ['opencode', 'opencode'], ['/home/u/.opencode/bin/opencode --session ses_1', 'opencode'], ['/home/u/.opencode/bin/opencode serve --service', null],
    ['/opt/x/node_modules/opencode-linux-x64/bin/opencode --model m', 'opencode'], ['npx opencode-ai@latest', 'opencode'], ['npx @opencode/cli', 'opencode'],
    ['vim opencode.json', null], ['less agy', null], ['opencode run hi', null],
  ]) assert.strictEqual(A.detectAgentProcess(1, [{ pid: 2, ppid: 1, args }]), id, args);
});
