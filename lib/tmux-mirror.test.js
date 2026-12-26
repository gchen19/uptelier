const test = require('node:test');
const assert = require('node:assert');
const { plan, mirrorName, attachCommand, TmuxMirror, RETRY_MS } = require('./tmux-mirror');

const W = (session, index, title) => ({ session, index, title });

test('mirror session names carry the namespace and are tmux-safe', () => {
  assert.equal(mirrorName('default', 'claude-hub'), 'hearth-claude-hub');
  assert.equal(mirrorName(undefined, 'claude-hub'), 'hearth-claude-hub');
  assert.equal(mirrorName('devchat', 'a.b:c'), 'hearth-devchat-a_b_c');
});

test('attach command is passive, prefix-free and never starts a daemon', () => {
  const c = attachCommand({ node: '/n', cli: '/h', ns: 'x', stateDir: "/s d/it's", target: 'hub:2' });
  assert.match(c, /^exec env HEARTHD_NO_AUTOSTART=1 HEARTHD_STATE_DIR='\/s d\/it'\\''s' '\/n' '\/h' --ns='x' attach --passive --no-prefix 'hub:2'$/);
});

test('first sync makes a session, then windows, with the app\'s numbers', () => {
  const { actions } = plan([W('hub', 2, 'B'), W('hub', 0, 'A')], { sessions: [], windows: [] }, { ns: 'default' });
  assert.deepEqual(actions, [
    { do: 'new-session', session: 'hearth-hub', target: 'hub:0', index: 0, title: 'A' },
    { do: 'new-window', session: 'hearth-hub', target: 'hub:2', index: 2, title: 'B' },
  ]);
});

test('renames, prunes gone terminals and leaves user windows alone', () => {
  const state = {
    sessions: [{ name: 'hearth-hub', ns: 'default' }],
    windows: [
      { session: 'hearth-hub', id: '@1', index: 0, target: 'hub:0', name: 'old' },
      { session: 'hearth-hub', id: '@2', index: 1, target: 'hub:1', name: 'gone' },
      { session: 'hearth-hub', id: '@3', index: 5, target: '', name: 'mine' },
    ],
  };
  const { actions } = plan([W('hub', 0, 'new'), W('hub', 5, 'five')], state, { ns: 'default' });
  assert.deepEqual(actions, [
    { do: 'rename', id: '@1', title: 'new' },
    { do: 'new-window', session: 'hearth-hub', target: 'hub:5', index: null, title: 'five' },
    { do: 'kill-window', id: '@2' },
  ]);
});

test('a mirror with no terminals left is removed; a session with user windows is kept', () => {
  const s = (extra) => ({
    sessions: [{ name: 'hearth-hub', ns: 'default' }],
    windows: [{ session: 'hearth-hub', id: '@1', index: 0, target: 'hub:0', name: 'a' }, ...extra],
  });
  assert.deepEqual(plan([], s([]), { ns: 'default' }).actions, [{ do: 'kill-session', session: 'hearth-hub' }]);
  assert.deepEqual(plan([], s([{ session: 'hearth-hub', id: '@9', index: 1, target: '', name: 'mine' }]), { ns: 'default' }).actions,
    [{ do: 'kill-window', id: '@1' }]);
});

test('never touches a session it did not mark, or another namespace\'s mirror', () => {
  const state = {
    sessions: [{ name: 'hearth-hub', ns: '' }, { name: 'hearth-other-hub', ns: 'other' }],
    windows: [
      { session: 'hearth-hub', id: '@1', index: 0, target: '', name: 'zsh' },
      { session: 'hearth-other-hub', id: '@2', index: 0, target: 'hub:0', name: 'x' },
    ],
  };
  const r = plan([W('hub', 0, 'A')], state, { ns: 'default' });
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.conflicts, ['hearth-hub']);
});

test('a title is no tmux format, and comes back as it was sent', async () => {
  const calls = [];
  const m = new TmuxMirror({ ns: 'default', log: () => {}, exec: async (args) => { calls.push(args); return args[0].startsWith('list-') ? '' : '@7\n'; } });
  await m.sync([W('hub', 0, 'fix #(reboot) #[x] a\\b;')]);
  assert.strictEqual(calls.find((c) => c[0] === 'new-session')[8], 'fix ##(reboot) [x] a/b');
  await m.apply({ do: 'rename', id: '@1', title: '-#12' });
  assert.deepStrictEqual(calls.at(-1), ['rename-window', '-t', '@1', '--', '-##12']);
  assert.strictEqual(plan([W('hub', 0, 'x ##[ y ###[z] ##1')], { sessions: [], windows: [] }).actions[0].title, 'x [ y [z] ##1');
  assert.strictEqual(plan([W('hub', 0, 'x'.repeat(59) + '🚀')], { sessions: [], windows: [] }).actions[0].title, 'x'.repeat(59));
  assert.strictEqual(plan([{ session: 'hub', index: 0, name: 'n', title: ';' }], { sessions: [], windows: [] }).actions[0].title, 'n');
});

test('a view that keeps closing is not re-made at once', () => {
  const now = 1e6;
  const recent = new Map([['hub:0', now - 1000]]);
  const st = { sessions: [], windows: [] };
  assert.deepEqual(plan([W('hub', 0, 'A')], st, { ns: 'default', now, recent }).actions, []);
  assert.equal(plan([W('hub', 0, 'A')], st, { ns: 'default', now: now + RETRY_MS, recent }).actions.length, 1);
});

test('sync runs the plan through tmux and survives failures', async () => {
  const calls = [];
  const m = new TmuxMirror({ ns: 'default', log: () => {}, exec: async (args) => {
    calls.push(args);
    if (args[0] === 'list-sessions' || args[0] === 'list-windows') return '';
    if (args[0] === 'move-window') throw new Error('same index');
    return '@7\n';
  } });
  await m.sync([W('hub', 0, 'A')]);
  const verbs = calls.map((c) => c[0]);
  assert.deepEqual(verbs.slice(0, 4), ['list-sessions', 'list-windows', 'new-session', 'set-option']);
  assert.ok(calls.some((c) => c[0] === 'set-option' && c.includes('@hearth_target') && c.includes('hub:0')));
  assert.deepEqual(m.names, ['hearth-hub']);
});
