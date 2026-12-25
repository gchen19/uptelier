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
    const files = ['hearthd~t~hub~0.json'];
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
