const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ws = require('./window-status');
const meta = require('./window-meta');

const PERMISSION = [
  '⏺ Bash(npm test)',
  '',
  '────────────────────────────────────────────',
  ' Bash command',
  '',
  '   npm test',
  '   Run the test suite',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for npm test",
  '   3. No, and tell Claude what to do differently (esc)',
  '',
];
const CHOICE = [
  ' Which database should the cache use?',
  ' ❯ 1. Redis',
  '   2. SQLite',
  '   3. In memory',
  '',
];
const WORKING = [
  '⏺ Reading files',
  '',
  '✻ Wiring the parser… (12s · esc to interrupt)',
  '',
  '────────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────────',
];
const QUIET = [
  '⏺ All 42 tests pass.',
  '',
  '────────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────────',
  '  ? for shortcuts',
];

const obs = (lines, extra = {}) => ({ agent: 'claude', lines, running: false, viewed: false, hook: null, ...extra });

test('a window without an agent is a shell', () => {
  const s = ws.derive(null, { agent: null, running: true, now: 1000 });
  assert.strictEqual(s.kind, 'shell');
  assert.strictEqual(s.status, 'shell');
  assert.strictEqual(s.running, true);
});

test('a numbered prompt asking to proceed is a permission request', () => {
  const s = ws.derive(null, obs(PERMISSION, { now: 1000 }));
  assert.strictEqual(s.status, 'asking');
  assert.strictEqual(s.ask.type, 'permission');
  assert.match(s.ask.question, /proceed/);
  assert.deepStrictEqual(s.ask.options.map((o) => o.n), [1, 2, 3]);
  assert.strictEqual(s.ask.options[0].selected, true);
});

test('a numbered prompt among alternatives is a choice', () => {
  const s = ws.derive(null, obs(CHOICE, { now: 1000 }));
  assert.strictEqual(s.status, 'asking');
  assert.strictEqual(s.ask.type, 'choice');
  assert.deepStrictEqual(s.ask.options.map((o) => o.label), ['Redis', 'SQLite', 'In memory']);
});

test('a permission hook names the tool behind the prompt', () => {
  const hook = { event: 'permission', ts: 1000, tool: 'Bash', summary: 'npm test' };
  const s = ws.derive(null, obs(PERMISSION, { now: 1200, hook }));
  assert.strictEqual(s.ask.tool, 'Bash');
  assert.strictEqual(s.ask.summary, 'npm test');
  const n = ws.notification('api server', s);
  assert.strictEqual(n.title, 'api server');
  assert.strictEqual(n.body, 'Needs permission · Bash: npm test');
});

test('working, then done while away, then idle once seen', () => {
  let s = ws.derive(null, obs(WORKING, { now: 1000 }));
  assert.strictEqual(s.status, 'working');
  assert.strictEqual(s.detail, 'Wiring the parser… (12s · esc to interrupt)');
  const since = s.since;
  s = ws.derive(s, obs(WORKING, { now: 3000 }));
  assert.strictEqual(s.since, since, 'since holds while the state holds');
  s = ws.derive(s, obs(QUIET, { now: 5000, hook: { event: 'stop', ts: 4900, message: 'All 42 tests pass.' } }));
  assert.strictEqual(s.status, 'done');
  assert.strictEqual(s.detail, 'All 42 tests pass.');
  s = ws.derive(s, obs(QUIET, { now: 7000, hook: { event: 'stop', ts: 4900, message: 'All 42 tests pass.' } }));
  assert.strictEqual(s.status, 'done', 'stays done until someone looks');
  s = ws.derive(s, obs(QUIET, { now: 9000, viewed: true }));
  assert.strictEqual(s.status, 'idle');
});

test('a turn that finishes while watched goes straight to idle', () => {
  let s = ws.derive(null, obs(WORKING, { now: 1000, viewed: true }));
  s = ws.derive(s, obs(QUIET, { now: 3000, viewed: true }));
  assert.strictEqual(s.status, 'idle');
});

test('a failed turn is stopped, with the reason', () => {
  let s = ws.derive(null, obs(WORKING, { now: 1000 }));
  s = ws.derive(s, obs(QUIET, { now: 3000, hook: { event: 'fail', ts: 2900, error: 'rate_limit' } }));
  assert.strictEqual(s.status, 'stopped');
  assert.strictEqual(s.detail, 'rate_limit');
  assert.strictEqual(ws.notification('', s).body, 'Stopped · rate_limit');
});

test('an old hook record does not mark a fresh window done', () => {
  const hook = { event: 'stop', ts: 500, message: 'old' };
  let s = ws.derive(null, obs(QUIET, { now: 1000, hook }));
  assert.strictEqual(s.status, 'idle');
  s = ws.derive(s, obs(QUIET, { now: 3000, hook }));
  assert.strictEqual(s.status, 'idle');
});

test('a quick turn the screen never showed still reports done from the hook', () => {
  let s = ws.derive(null, obs(QUIET, { now: 1000 }));
  s = ws.derive(s, obs(QUIET, { now: 3000, hook: { event: 'stop', ts: 2500, message: 'Yes.' } }));
  assert.strictEqual(s.status, 'done');
  assert.strictEqual(s.detail, 'Yes.');
});

// Real screens of Claude Code 2.1.358 with no spinner on them.
const WORKFLOW = [
  '✻ Waiting for 1 dynamic workflow to finish',
  '',
  '────────────────────────────────────────────────────────── ultracode ─',
  '❯ ',
  '──────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent',
];
const SLASH_MENU = [
  '  /remote-control      Control this session from another device',
  '──────────────────────────────────────────────────────────────────────',
  '❯ /remote',
  '──────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
];
const PHONE_BADGE = [
  '✽ Bunning… (thinking with high effort)',
  '',
  '─────────────────────────────────────────',
  '❯ ',
  '─────────────────────────────────────────',
  '  ⏵⏵ auto mode on · PR #193 · esc to i…',
];

test('a Claude that says it is busy is not done, whatever the screen shows', () => {
  for (const [what, screen] of Object.entries({ WORKFLOW, SLASH_MENU, PHONE_BADGE, QUIET })) {
    const t = new ws.StatusTracker();
    t.update('a:0', obs(WORKING, { now: 1000, doing: 'busy' }));
    for (let now = 3000; now < 9000; now += 2000) {
      const r = t.update('a:0', obs(screen, { now, doing: 'busy', hook: { event: 'stop', ts: 2900, message: 'The workflow is running.' } }));
      assert.deepStrictEqual([r.state.status, r.entered, r.state.since], ['working', null, 1000], what);
    }
    // Its work is over: once.
    const end = t.update('a:0', obs(QUIET, { now: 9000, doing: 'idle', hook: { event: 'stop', ts: 8900, message: 'All of it is in.' } }));
    assert.strictEqual(end.entered, 'done', what);
    assert.strictEqual(ws.notification('api', end.state).body, 'Done · All of it is in.');
    assert.strictEqual(t.update('a:0', obs(QUIET, { now: 11000, doing: 'idle' })).entered, null);
  }
});

test('a turn that fails while a workflow runs is told at once, and its end later', () => {
  const t = new ws.StatusTracker();
  const hook = { event: 'fail', ts: 4900, error: 'rate_limit' };
  t.update('a:0', obs(WORKING, { now: 1000, doing: 'busy' }));
  t.update('a:0', obs(WORKFLOW, { now: 3000, doing: 'busy' }));
  const r = t.update('a:0', obs(WORKFLOW, { now: 5000, doing: 'busy', hook }));
  assert.deepStrictEqual([r.entered, ws.notification('api', r.state).body], ['stopped', 'Stopped · rate_limit']);
  assert.strictEqual(t.update('a:0', obs(WORKFLOW, { now: 7000, doing: 'busy', hook })).entered, null, 'once');
  t.update('a:0', obs(WORKING, { now: 9000, doing: 'busy', hook }));
  assert.strictEqual(t.update('a:0', obs(SLASH_MENU, { now: 11000, doing: 'busy', hook })).state.status, 'working', 'an old failure');
  assert.strictEqual(t.update('a:0', obs(QUIET, { now: 13000, doing: 'idle', hook: { event: 'stop', ts: 12900, message: 'In.' } })).entered, 'done');
});

test('a bell counts for what the state does not say', () => {
  const counts = (lines, extra) => ws.bellCounts(ws.derive(null, obs(lines, { now: 1000, ...extra })));
  assert.strictEqual(counts(WORKFLOW, { doing: 'busy' }), false, 'a Stop hook that rings');
  assert.strictEqual(counts(WORKING, { doing: 'busy' }), true);
  assert.strictEqual(counts(QUIET, { doing: 'idle' }), true);
  assert.strictEqual(counts(PERMISSION), false, 'announced already');
  assert.strictEqual(counts([], { agent: null }), true);
});

test('busy does not hide a question', () => {
  const t = new ws.StatusTracker();
  t.update('a:0', obs(WORKING, { now: 1000, doing: 'busy' }));
  assert.strictEqual(t.update('a:0', obs(PERMISSION, { now: 3000, doing: 'busy' })).entered, 'asking');
});

test('a turn that leaves a command running says so instead of "Done"', () => {
  const t = new ws.StatusTracker();
  const hook = { event: 'stop', ts: 2900, message: 'Should I merge it once CI passes?' };
  t.update('a:0', obs(WORKING, { now: 1000, doing: 'busy' }));
  let r = t.update('a:0', obs(QUIET, { now: 3000, doing: 'shell', hook }));
  assert.strictEqual(r.entered, 'done', 'still announced: it may be a question, or a command that never ends');
  assert.strictEqual(ws.notification('api', r.state).body, 'Turn ended · a command is still running · Should I merge it once CI passes?');
  assert.strictEqual(ws.publicState(r.state).commandRunning, true);
  assert.strictEqual(ws.notification('api', { ...r.state, detail: '' }).body, 'Turn ended · a command is still running', 'typed by hand: no hook');
  // The command ends and Claude does not go on: the list says Done, nothing rings.
  r = t.update('a:0', obs(QUIET, { now: 5000, doing: 'idle', hook }));
  assert.deepStrictEqual([r.state.status, r.state.commandRunning, r.entered, r.state.detail, r.state.since], ['done', false, null, hook.message, 3000]);
  // It goes on by itself, and finishes.
  t.update('a:0', obs(WORKING, { now: 7000, doing: 'busy' }));
  r = t.update('a:0', obs(QUIET, { now: 9000, doing: 'idle' }));
  assert.deepStrictEqual([r.entered, ws.notification('api', r.state).body], ['done', 'Done']);
});

test('an agent that does not say what it is doing is read off the screen, as before', () => {
  for (const doing of [undefined, '', 'idle', 'waiting']) {
    const t = new ws.StatusTracker();
    t.update('a:0', obs(WORKING, { now: 1000, doing }));
    const r = t.update('a:0', obs(QUIET, { now: 3000, doing }));
    assert.deepStrictEqual([r.entered, r.state.commandRunning], ['done', false], String(doing));
  }
});

test('a screen that could not be read ends nothing', () => {
  const t = new ws.StatusTracker();
  t.update('a:0', obs(WORKING, { now: 1000 }));
  let r = t.update('a:0', obs(null, { now: 3000 }));
  assert.deepStrictEqual([r.state.status, r.entered, r.state.since], ['working', null, 1000]);
  assert.strictEqual(t.update('a:0', obs(QUIET, { now: 5000 })).entered, 'done');
  assert.strictEqual(t.update('a:0', obs(null, { now: 7000, viewed: true })).state.status, 'idle', 'looked at');
  t.update('b:0', obs(WORKING, { now: 500 }));
  t.update('b:0', obs(PERMISSION, { now: 1000 }));
  r = t.update('b:0', obs(null, { now: 3000 }));
  assert.deepStrictEqual([r.state.status, r.entered], ['asking', null]);
  assert.strictEqual(t.update('b:0', obs(PERMISSION, { now: 5000 })).entered, null, 'the same question is not asked again');
  assert.strictEqual(ws.derive(null, obs(null, { now: 1000 })).status, 'idle');
});

test('the tracker announces a state once, and never on first sight', () => {
  const t = new ws.StatusTracker();
  assert.strictEqual(t.update('a:0', obs(PERMISSION, { now: 1000 })).entered, null, 'baseline');
  assert.strictEqual(t.update('b:0', obs(WORKING, { now: 1000 })).entered, null);
  assert.strictEqual(t.update('b:0', obs(PERMISSION, { now: 3000 })).entered, 'asking');
  assert.strictEqual(t.update('b:0', obs(PERMISSION, { now: 5000 })).entered, null);
  assert.strictEqual(t.update('b:0', obs(CHOICE, { now: 7000 })).entered, 'asking', 'a new question asks again');
  assert.strictEqual(t.update('b:0', obs(WORKING, { now: 9000 })).entered, null);
  assert.strictEqual(t.update('b:0', obs(QUIET, { now: 11000 })).entered, 'done');
  assert.strictEqual(t.update('a:0', obs(QUIET, { now: 11000 })).state.status, 'idle', 'an answered prompt with no turn after it is idle');
  t.prune(new Set(['a:0']));
  assert.strictEqual(t.get('b:0'), null);
});

test('choice notifications list a short set of options', () => {
  const s = ws.derive(null, obs(CHOICE, { now: 1000 }));
  assert.strictEqual(ws.notification('cache work', s).body, 'Needs a choice · Which database should the cache use? (Redis / SQLite / In memory)');
});

test('hook records and window meta round-trip through their folders', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-ws-')));
  try {
    const files = ['upteld~t~hub~0.json'];
    assert.strictEqual(ws.readHook(dir, files), null);
    fs.mkdirSync(ws.statusDir(dir), { recursive: true });
    fs.writeFileSync(path.join(ws.statusDir(dir), files[0]), JSON.stringify({ event: 'stop', ts: 5, message: 'hi' }));
    assert.deepStrictEqual(ws.readHook(dir, files), { event: 'stop', ts: 5, message: 'hi', error: '', tool: '', summary: '' });
    ws.forgetHook(dir, files);
    assert.strictEqual(ws.readHook(dir, files), null);

    assert.strictEqual(meta.read(dir, files), null);
    const m = meta.write(dir, files, { title: '  API\tserver \u0007 ', description: 'x'.repeat(500) }, 42);
    assert.strictEqual(m.title, 'API server');
    assert.strictEqual(m.description.length, meta.DESC_MAX);
    assert.strictEqual(meta.write(dir, files, { description: '' }).title, 'API server', 'a patch keeps what it does not name');
    assert.strictEqual(meta.read(dir, files).created, 42);
    meta.forget(dir, files);
    assert.strictEqual(meta.read(dir, files), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the launch hook turns Stop, StopFailure and PermissionRequest into status records', () => {
  const { statusRecord } = require('../scripts/hooks/session-notify.js');
  assert.deepStrictEqual(statusRecord({ hook_event_name: 'Stop', last_assistant_message: 'All  done.\n' }), { event: 'stop', message: 'All done.' });
  assert.deepStrictEqual(statusRecord({ hook_event_name: 'StopFailure', error: 'rate_limit' }), { event: 'fail', error: 'rate_limit', message: '' });
  assert.deepStrictEqual(
    statusRecord({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf node_modules', description: 'x' } }),
    { event: 'permission', tool: 'Bash', summary: 'rm -rf node_modules' },
  );
  assert.strictEqual(statusRecord({ hook_event_name: 'SessionStart' }), null);
  // What it asks is at the end, which the message (its start) may not reach.
  const long = `${'It works. '.repeat(60)}\n\nWant me to merge it?`;
  assert.deepStrictEqual([statusRecord({ hook_event_name: 'Stop', last_assistant_message: long }).message.length, statusRecord({ hook_event_name: 'Stop', last_assistant_message: long }).question], [300, 'Want me to merge it?']);
});

test('a finished turn keeps what its reply asks, from the hook or learned later', () => {
  const t = new ws.StatusTracker();
  const hook = { event: 'stop', ts: 2900, message: 'Ready.', question: 'Merge it?' };
  t.update('a:0', obs(WORKING, { now: 1000 }));
  let r = t.update('a:0', obs(QUIET, { now: 3000, hook }));
  assert.deepStrictEqual([r.state.question, ws.notification('api', r.state).body, ws.publicState(r.state).question], ['Merge it?', 'Asks you · Merge it?', 'Merge it?']);
  r = t.update('a:0', obs(QUIET, { now: 5000, hook }));
  assert.strictEqual(r.state.question, 'Merge it?');
  assert.strictEqual(t.update('a:0', obs(WORKING, { now: 7000, hook })).state.question, undefined);
  // The record comes a pass later.
  t.update('b:0', obs(WORKING, { now: 1000 }));
  assert.strictEqual(t.update('b:0', obs(QUIET, { now: 3000 })).state.question, '');
  assert.strictEqual(t.update('b:0', obs(QUIET, { now: 5000, hook })).state.question, 'Merge it?');
  // No hook at all.
  t.update('c:0', obs(WORKING, { now: 1000 }));
  t.update('c:0', obs(QUIET, { now: 3000 }));
  assert.deepStrictEqual([t.learn('c:0', '**Ready.** Shall I?').detail, t.get('c:0').question], ['Ready. Shall I?', 'Shall I?']);
  assert.strictEqual(t.update('c:0', obs(QUIET, { now: 5000 })).state.question, 'Shall I?');
  t.update('c:0', obs(WORKING, { now: 7000 }));
  assert.strictEqual(t.learn('c:0', 'old?').status, 'working', 'nothing to learn about a turn in progress');
});

test('a watched shell is done when its output stops, until someone looks', () => {
  const t = new ws.StatusTracker();
  t.update('s:0', { agent: null, running: true, now: 1000 });
  const r = t.update('s:0', { agent: null, running: false, quiet: true, now: 9000 });
  assert.strictEqual(r.entered, 'done');
  assert.strictEqual(r.state.kind, 'shell');
  assert.strictEqual(ws.notification('Build box', r.state).body, 'Done · Output stopped');
  assert.strictEqual(t.update('s:0', { agent: null, running: false, now: 11000 }).state.status, 'done');
  assert.strictEqual(t.update('s:0', { agent: null, running: false, viewed: true, now: 13000 }).state.status, 'shell');
});

// Two commands, one after the other: the same words under both.
const RULE = '─'.repeat(41), DASH = '╌'.repeat(41);
const command = (cmd, width = 60) => [RULE, ' Bash command', ' What it is for', '', DASH, ...cmd.match(new RegExp(`.{1,${width}}`, 'g')).map((l) => ` ${l}`), DASH, '',
  ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' esc to cancel'];

test('the next command to be allowed is another request, though it asks the same', () => {
  const perm = (ts, summary) => ({ event: 'permission', ts, tool: 'Bash', summary });
  const body = (r) => ws.notification('api', r.state).body;
  // By hand, without a hook: by what the dialog shows.
  let t = new ws.StatusTracker();
  t.update('a:0', obs(WORKING, { now: 1000 }));
  let r = t.update('a:0', obs(command('npm test'), { now: 3000 }));
  assert.deepStrictEqual([r.entered, body(r)], ['asking', 'Needs permission · Bash command: npm test']);
  assert.strictEqual(t.update('a:0', obs(command('npm test'), { now: 5000 })).entered, null);
  r = t.update('a:0', obs(command('curl -LO https://example.com/toolchain.tar.gz'), { now: 7000 }));
  assert.deepStrictEqual([r.entered, r.state.since, body(r)], ['asking', 7000, 'Needs permission · Bash command: curl -LO https://example.com/toolchain.tar.gz']);
  assert.strictEqual(t.update('a:0', obs(command('curl -LO https://example.com/toolchain.tar.gz', 12), { now: 9000 })).entered, null, 'drawn narrower, it is the same');
  assert.strictEqual(t.update('a:0', obs(command('curl').slice(6), { now: 11000 })).entered, null, 'its top is out of sight');
  // With one, whose record comes a pass late.
  t = new ws.StatusTracker();
  t.update('a:0', obs(WORKING, { now: 1000 }));
  t.update('a:0', obs(command('npm test'), { now: 3000, hook: perm(2900, 'npm test') }));
  r = t.update('a:0', obs(command('curl -O x'), { now: 5000, hook: perm(2900, 'npm test') }));
  assert.deepStrictEqual([r.entered, body(r)], ['asking', 'Needs permission · Bash command: curl -O x'], 'not the last one\'s');
  r = t.update('a:0', obs(command('curl -O x'), { now: 7000, hook: perm(4950, 'curl -O x') }));
  assert.deepStrictEqual([r.entered, body(r)], [null, 'Needs permission · Bash: curl -O x']);
  // The very same command again.
  r = t.update('a:0', obs(command('curl -O x'), { now: 9000, hook: perm(8900, 'curl -O x') }));
  assert.deepStrictEqual([r.entered, r.state.since], ['asking', 8900]);
  assert.strictEqual(t.update('a:0', obs(command('curl -O x'), { now: 11000, hook: perm(8900, 'curl -O x') })).entered, null);
});

test('what a real permission dialog is about', () => {
  for (const f of ['permission-named', 'permission-held']) {
    const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-screens', `${f}.txt`), 'utf8').split('\n');
    assert.strictEqual(ws.notification('api', ws.derive(null, obs(lines, { now: 1 }))).body, 'Needs permission · Bash command: rm -rf build && npm run build');
  }
});

test('a reply that comes after the end of its turn replaces the one before it', () => {
  const t = new ws.StatusTracker();
  t.update('a:0', obs(WORKING, { now: 1000 }));
  t.update('a:0', obs(QUIET, { now: 9000, hook: { event: 'stop', ts: 2000, message: 'Merge it after?', question: 'Merge it after?' } }));
  const { state } = t.update('a:0', obs(QUIET, { now: 11000, hook: { event: 'stop', ts: 9100, message: 'Merged.' } }));
  assert.deepStrictEqual([state.status, state.detail, state.question, state.since], ['done', 'Merged.', '', 9000]);
});

test('a dialog or a command list over the spinner does not end a turn', () => {
  const R = '─'.repeat(41), FOOT = '  ⏵⏵ auto mode on (shift+tab to cycle)';
  const typing = ['● Waiting', '', '  ❯ /effort    Set reasoning effort', R, '❯ /eff', R, FOOT];
  const config = ['  Settings  Status   Config', '', '  ⌕ Search settings…', '    ↓ 32 more'];
  const t = new ws.StatusTracker();
  t.update('w', obs(WORKING, { now: 1000 }));
  for (const [i, screen] of [typing, config].entries()) {
    const { state, entered } = t.update('w', obs(screen, { now: 5000 + i }));
    assert.deepStrictEqual([state.status, state.since, entered], ['working', 1000, null]);
  }
  // The agent says so itself, or its box is back without a spinner: over.
  assert.strictEqual(ws.derive(t.get('w'), obs(config, { now: 9000, hook: { event: 'stop', ts: 8000, message: 'All done' } })).status, 'done');
  assert.strictEqual(t.update('w', obs(QUIET, { now: 9000 })).entered, 'done');
  // Nothing was going on: opening one starts nothing.
  assert.strictEqual(ws.derive(ws.derive(null, obs(QUIET, { now: 1 })), obs(config, { now: 2 })).status, 'idle');
});

test('a list over the working line: it still works, unless its record says the turn is over', () => {
  const list = ['Mock', '', '  Agents                         esc  ', '  Search agents', '', ' ▪ build', '   plan'];
  const at = (extra) => obs(list, { agent: 'opencode', ...extra });
  const was = { kind: 'agent', agent: 'opencode', status: 'working', detail: 'Working', since: 1000 };
  assert.strictEqual(ws.derive(was, at({ now: 9000 })).status, 'working');
  assert.strictEqual(ws.derive(was, at({ now: 9000, turnOver: () => null })).status, 'working');
  assert.strictEqual(ws.derive(was, at({ now: 9000, turnOver: () => false })).status, 'working');
  assert.strictEqual(ws.derive(was, at({ now: 9000, turnOver: () => true })).status, 'done');
  // Not asked for nothing: it is a look into a database.
  ws.derive({ ...was, status: 'idle' }, at({ now: 9000, turnOver: () => assert.fail('asked') }));
});
