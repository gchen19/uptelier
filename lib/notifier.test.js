'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Notifier, wants, tierOf } = require('./notifier');
const ws = require('./window-status');

const HOLD = 120000, REMIND = 600000;
// A notifier with a clock, and devices that write down what they get.
function setup(devices = { phone: {} }) {
  const got = [];
  const log = [];
  const push = {
    subscriptionCount: () => Object.keys(devices).length,
    async send(build) {
      for (const [id, prefs] of Object.entries(devices)) { const m = build({ id, ...prefs }); if (m) got.push({ id, ...m.options, ...m.payload }); }
    },
  };
  const n = new Notifier({ push, holdMs: HOLD, remindMs: REMIND, log: (m) => log.push(m) });
  let now = 1e6;
  const states = {};
  const S = {
    n, got, log,
    // status: what the window is in from now on; more: { viewed, bell, ...state }
    see(index, status, { viewed = false, bell = null, ...more } = {}, by = 2000) {
      now += by;
      const prev = states[index];
      const state = { kind: 'agent', status, ask: null, detail: '', question: '', commandRunning: false, ...more };
      const same = prev && prev.status === status && (!state.ask || state.ask.question === prev.ask.question);
      state.since = same ? prev.since : now;
      states[index] = state;
      const entered = !same && prev && ['asking', 'done', 'stopped'].includes(status) ? status : null;
      n.observe({ session: 'hub', index }, { state, entered, viewed, bell, now, text: () => ws.notification(`t${index}`, state) });
      n.tick(now);
    },
    wait(ms) { now += ms; n.tick(now); },
    now: () => now,
    said: (id = 'phone') => got.filter((g) => g.id === id).map((g) => `${g.title}: ${g.body}`),
  };
  return S;
}
const PERM = { ask: { type: 'permission', question: 'Do you want to proceed?', tool: 'Bash', summary: 'curl -O x' } };

test('tiers', () => {
  const t = (s) => tierOf({ kind: 'agent', ...s });
  assert.deepStrictEqual([t({ status: 'asking' }), t({ status: 'stopped' }), t({ status: 'done' }), t({ status: 'done', commandRunning: true }), t({ status: 'done', commandRunning: true, question: 'x?' }), t({ status: 'working' }), tierOf({ kind: 'shell', status: 'done' })],
    ['high', 'high', 'normal', 'low', 'high', null, 'high']);
});

test('levels and mutes', () => {
  const w = { session: 'hub', index: 1 };
  const all = (prefs) => ['high', 'normal', 'low'].filter((t) => wants(prefs, t, w)).join();
  assert.strictEqual(all({}), 'high,normal', 'a device from before there were levels');
  assert.strictEqual(all({ level: 'nonsense' }), 'high,normal');
  assert.strictEqual(all({ level: 'needs' }), 'high');
  assert.strictEqual(all({ level: 'all' }), 'high,normal,low');
  for (const m of [{ mutedWindows: ['hub:1'] }, { mutedSessions: ['hub'] }]) {
    assert.strictEqual(all({ level: 'all', ...m }), 'high');
    assert.strictEqual(all({ level: 'all', ...m, muteAll: true }), '');
  }
  assert.strictEqual(all({ mutedWindows: ['hub:11'] }), 'high,normal');
});

test('a request goes out at once, urgent, under a tag of its own; it is repeated once', () => {
  const s = setup();
  s.see(1, 'working');
  s.see(1, 'asking', PERM);
  assert.deepStrictEqual(s.said(), ['t1: Needs permission · Bash: curl -O x']);
  const [g] = s.got;
  assert.strictEqual(g.data.at, s.now());
  assert.deepStrictEqual([g.urgency, g.TTL, g.tag, g.renotify, g.topic.length], ['high', 3600, 'ask-hub-1', true, 32]);
  s.see(1, 'asking', PERM, REMIND - 10000);
  assert.strictEqual(s.got.length, 1);
  s.see(1, 'asking', PERM, 20000);
  s.see(1, 'asking', PERM, REMIND * 3);
  assert.deepStrictEqual(s.said().slice(1), ['t1: Still waiting · Needs permission · Bash: curl -O x']);
  assert.deepStrictEqual([s.got[1].tag, s.got[1].replaces.includes('ask-hub-1'), s.got[1].topic === g.topic], ['ask-hub-1-again', true, true]);
  // The next one starts over.
  s.see(1, 'working');
  s.see(1, 'asking', PERM);
  assert.strictEqual(s.got.length, 3);
});

test('looked at, a request waits again before it is repeated', () => {
  const s = setup();
  s.see(1, 'working', { viewed: true });
  s.see(1, 'asking', { ...PERM, viewed: true });
  assert.strictEqual(s.got.length, 0);
  s.see(1, 'asking', { ...PERM, viewed: true }, REMIND * 2);
  assert.strictEqual(s.got.length, 0, 'on show the whole time');
  s.see(1, 'asking', PERM, REMIND - 5000);
  assert.strictEqual(s.got.length, 0);
  s.see(1, 'asking', PERM, 6000);
  assert.strictEqual(s.got.length, 1);
});

test('"Done" is held, and dropped when opened or gone on', () => {
  const s = setup();
  for (const [i, next] of [[1, ['working', {}]], [2, ['idle', { viewed: true }]], [3, ['asking', PERM]]]) {
    s.see(i, 'working'); s.see(i, 'done'); s.see(i, ...next);
  }
  s.wait(HOLD * 2);
  assert.deepStrictEqual(s.said(), ['t3: Needs permission · Bash: curl -O x']);
  s.see(3, 'working');
  s.see(1, 'done');
  s.wait(HOLD - 1000);
  assert.strictEqual(s.got.length, 1);
  s.wait(1000);
  assert.deepStrictEqual(s.said()[1], 't1: Done');
  assert.deepStrictEqual([s.got[1].urgency, s.got[1].renotify, s.got[1].tag, s.got[1].replaces.includes('ask-hub-1')], ['normal', false, 'win-hub-1', true]);
  s.wait(HOLD * 5);
  assert.strictEqual(s.got.length, 2, 'once');
});

test('one that is due takes the others along, for each device its own', () => {
  const s = setup({ phone: {}, muted: { mutedWindows: ['hub:2', 'hub:3'] }, needs: { level: 'needs' }, all: { level: 'all' } });
  for (const i of [1, 2, 3, 4]) s.see(i, 'working');
  s.see(1, 'done');
  s.see(2, 'done', {}, 60000);
  s.see(3, 'done');
  s.see(4, 'done', { commandRunning: true });
  s.wait(HOLD);
  assert.deepStrictEqual(s.said('phone'), ['3 terminals finished: t1, t2, t3']);
  assert.deepStrictEqual(s.said('muted'), ['t1: Done']);
  assert.deepStrictEqual(s.said('needs'), []);
  assert.deepStrictEqual(s.said('all'), ['News from 4 terminals: t1, t2, t3, t4']);
  s.wait(HOLD * 2);
  assert.strictEqual(s.got.length, 3);
});

test('many names are cut short', () => {
  const s = setup();
  for (let i = 1; i <= 9; i++) s.see(i, 'working');
  for (let i = 1; i <= 9; i++) s.see(i, 'done', {}, 0);
  s.wait(HOLD);
  assert.deepStrictEqual(s.said(), ['9 terminals finished: t1, t2, t3 and 6 more']);
});

test('something only one device wants does not hurry the others', () => {
  const s = setup({ phone: {}, all: { level: 'all' } });
  s.see(1, 'working'); s.see(2, 'working');
  s.see(1, 'done', { commandRunning: true });
  s.see(2, 'done', {}, 60000);
  s.wait(HOLD - 60000);
  assert.deepStrictEqual([s.said('phone').length, s.said('all').length], [0, 1]);
  s.see(2, 'working');
  s.wait(HOLD);
  assert.deepStrictEqual([s.said('phone').length, s.said('all').length], [0, 1], 'it went on: the phone never heard');
});

test('the command a turn left has ended: "Done" for those who have not heard', () => {
  const s = setup({ phone: {}, all: { level: 'all' } });
  s.see(1, 'working');
  s.see(1, 'done', { commandRunning: true });
  s.see(1, 'done', { commandRunning: true }, HOLD);
  s.see(1, 'done');
  s.see(1, 'done', {}, HOLD);
  assert.deepStrictEqual([s.said('phone'), s.said('all')], [['t1: Done'], ['t1: Turn ended · a command is still running']]);
});

test('a question is told once, also when its words come late or the command ends', () => {
  const s = setup();
  s.see(1, 'working');
  s.see(1, 'done', { commandRunning: true });
  s.see(1, 'done', { commandRunning: true, question: 'Merge it?' });
  assert.deepStrictEqual(s.said(), ['t1: Asks you · Merge it?']);
  s.see(1, 'done', { question: 'Merge it?' });
  s.see(1, 'done', { question: 'Merge it?' }, HOLD * 2);
  assert.strictEqual(s.got.length, 1);
});

test('bells: an agent\'s is a request, unless the next pass says what it was', () => {
  const bell = { title: 't1', body: 'Wants your attention' };
  let s = setup();
  s.see(1, 'working');
  s.see(1, 'working', { bell });
  s.see(1, 'done');
  s.wait(HOLD);
  assert.deepStrictEqual(s.said(), ['t1: Done'], 'a Stop hook that rings');
  s = setup();
  s.see(1, 'idle');
  s.see(1, 'idle', { bell });
  assert.strictEqual(s.got.length, 0);
  s.wait(6000);
  assert.deepStrictEqual([s.said(), s.got[0].urgency], [['t1: Wants your attention'], 'high']);
  s = setup({ phone: {}, all: { level: 'all' } });
  s.see(1, 'shell', { kind: 'shell' });
  s.see(1, 'shell', { kind: 'shell', bell: { title: 't1', body: 'Rang the bell' } });
  s.see(1, 'shell', { kind: 'shell' }, HOLD);
  assert.deepStrictEqual([s.said('phone'), s.said('all')], [[], ['t1: Rang the bell']]);
});

test('a server that stops tells what it holds; one that starts repeats nothing', () => {
  let s = setup();
  s.see(1, 'working'); s.see(1, 'done');
  s.n.tick(s.now(), { all: true });
  assert.deepStrictEqual(s.said(), ['t1: Done']);
  s = setup();
  s.see(1, 'done'); s.see(2, 'asking', PERM);
  s.see(1, 'done', {}, REMIND); s.see(2, 'asking', PERM, REMIND);
  s.see(1, 'done', { commandRunning: true }); s.wait(REMIND);
  assert.deepStrictEqual(s.said(), []);
});

test('a window that is gone is forgotten with what was held for it', () => {
  const s = setup();
  s.see(1, 'working'); s.see(1, 'done');
  s.see(2, 'working'); s.see(2, 'asking', PERM);
  s.n.prune(new Set());
  s.wait(REMIND * 2);
  assert.strictEqual(s.got.length, 1, 'only the request, when it was made');
});

test('without a device nothing is said, and a push that fails breaks nothing', async () => {
  const log = [];
  const n = new Notifier({ push: { subscriptionCount: () => 1, send: async (f) => { f({ id: 'x' }); throw new Error('offline'); } }, log: (m) => log.push(m) });
  const state = { kind: 'agent', status: 'stopped', since: 1 };
  n.observe({ session: 'h', index: 0 }, { state, entered: 'stopped', viewed: false, now: 1, text: () => ({ title: 'a', body: 'b' }) });
  await n.tick(2);
  await new Promise((r) => setImmediate(r));
  assert.match(log.join('\n'), /failed: offline/);
});

test('a bell after a "Done" that was taken back is heard', () => {
  const s = setup();
  s.see(1, 'working'); s.see(1, 'done'); s.see(1, 'working');
  s.see(1, 'working', { bell: { title: 't1', body: 'Wants your attention' } });
  s.wait(6000);
  assert.deepStrictEqual(s.said(), ['t1: Wants your attention']);
});

test('a group takes the answered requests of its terminals away', () => {
  const s = setup();
  s.see(1, 'working'); s.see(2, 'working');
  s.see(1, 'asking', PERM); s.see(1, 'working');
  s.see(1, 'done'); s.see(2, 'done');
  s.wait(HOLD);
  assert.strictEqual(s.got[1].title, '2 terminals finished');
  for (const tag of ['ask-hub-1', 'ask-hub-1-again', 'win-hub-2']) assert.ok(s.got[1].replaces.includes(tag), tag);
});

test('stopping, it tells of a request nobody was told of, and of no other', () => {
  const s = setup();
  for (const i of [1, 2, 3]) s.see(i, 'working');
  s.see(1, 'asking', { ...PERM, viewed: true }); s.see(1, 'asking', PERM); // left
  s.see(2, 'asking', { ...PERM, viewed: true }); // still open
  s.see(3, 'asking', PERM); // told
  s.n.tick(s.now(), { all: true });
  assert.deepStrictEqual(s.said().map((x) => x.slice(0, 20)), ['t3: Needs permission', 't1: Still waiting · ']);
});

test('words that come late are in what was held; a question withdrawn is corrected', () => {
  const s = setup();
  s.see(1, 'working'); s.see(1, 'done'); s.see(1, 'done', { detail: 'All 42 pass.' });
  s.wait(HOLD);
  assert.deepStrictEqual(s.said(), ['t1: Done · All 42 pass.']);
  s.see(2, 'working'); s.see(2, 'done', { question: 'Merge it after?' }); s.see(2, 'done', { detail: 'Merged.' });
  s.wait(HOLD);
  assert.deepStrictEqual(s.said().slice(1), ['t2: Asks you · Merge it after?', 't2: Done · Merged.']);
  assert.ok(s.got[2].replaces.includes('ask-hub-2'));
});
