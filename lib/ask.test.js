const test = require('node:test');
const assert = require('node:assert');

const ask = () => import('../public/viewers/ask-logic.js');
const win = (index, o = {}) => ({ session: 's', index, name: `w${index}`, title: '', path: '/work', lastActivity: index, kind: 'agent', agent: 'claude', status: 'idle', ask: null, ...o });
const shell = (index, o = {}) => win(index, { kind: 'shell', agent: null, status: 'shell', ...o });
const here = { session: 's', index: 0 };
const RULE = '─'.repeat(40);

test('ask: the default target is this window, else the latest agent in the same folder, else nobody', async () => {
  const { pickTarget } = await ask();
  assert.strictEqual(pickTarget([win(0), win(1)], here, '/work/a.stl').index, 0);
  assert.strictEqual(pickTarget([shell(0), win(1), win(2), win(3, { path: '/other', lastActivity: 99 })], here, '/work/a.stl').index, 2);
  assert.strictEqual(pickTarget([shell(0, { path: '/work/cad' }), win(1), win(2, { path: '/work/ca' })], here, '/work/cad/a.stl').index, 1);
  assert.strictEqual(pickTarget([shell(0), win(1, { path: '/other' })], here, '/work/a.stl'), null);
  assert.strictEqual(pickTarget([shell(0), shell(1)], here, '/work/a.stl'), null);
  assert.strictEqual(pickTarget([shell(0, { path: 'C:\\Work' }), win(1, { path: 'c:/work/' })], here, 'C:\\Work/a.stl').index, 1);
  assert.strictEqual(pickTarget(null, here, '/x'), null);
});

test('ask: a window goes by the name the list has for it', async () => {
  const { windowName } = await ask();
  const w = win(3, { name: 'web-shop', topic: 'PyPI release 0.0.2' });
  assert.strictEqual(windowName({ ...w, title: 'Mine' }), 'Mine');
  assert.strictEqual(windowName(w), 'PyPI release 0.0.2');
  assert.strictEqual(windowName({ ...w, topic: '' }), 'web-shop');
  assert.strictEqual(windowName({ ...w, topic: undefined, name: '' }), 's:3');
});

test('ask: a chosen agent that goes away is never replaced by another unasked', async () => {
  const { nextTarget } = await ask();
  const o = { here, path: '/work/a.stl' };
  const mine = win(2, { uid: 'a' }), other = win(1, { uid: 'b' });
  for (const held of ['picked', true]) {
    let t = nextTarget([other, mine], { ...o, chosen: mine, held });
    assert.strictEqual(t.chosen, mine);
    // It closes and another agent gets its number; the list comes again and again.
    const list = [other, win(2, { uid: 'c' })];
    t = nextTarget(list, { ...o, chosen: t.chosen, lost: t.lost, held });
    assert.strictEqual(t.chosen, null);
    assert.match(t.gone, /has closed/);
    for (let i = 0; i < 3; i++) {
      t = nextTarget(list, { ...o, chosen: t.chosen, lost: t.lost, held: i ? held : false }); // also with the words deleted
      assert.deepStrictEqual([t.chosen, t.gone], [null, '']);
    }
    // The very one is back (the server had not recognised it for a moment).
    t = nextTarget([other, mine], { ...o, chosen: t.chosen, lost: t.lost, held });
    assert.deepStrictEqual([t.chosen, t.lost], [mine, null]);
  }
  assert.match(nextTarget([other, shell(2, { uid: 'a' })], { ...o, chosen: mine, held: true }).gone, /no longer running/);
  assert.match(nextTarget([other, win(2, { uid: 'a', agent: 'gemini' })], { ...o, chosen: mine, held: true }).gone, /now running Gemini. Choose/);
  // Nothing written, nobody picked: the default follows the list.
  assert.strictEqual(nextTarget([other], { ...o, chosen: mine }).chosen, other);
  assert.strictEqual(nextTarget([other], { ...o, held: true }).chosen, other);
  // "Choose an agent…" picked again is a choice too.
  assert.strictEqual(nextTarget([other], { ...o, held: 'picked' }).chosen, null);
});

test('ask: only a window that still runs the same agent, and is not asking, may be sent to', async () => {
  const { judge } = await ask();
  const want = win(1);
  assert.ok(judge([win(1, { status: 'working' })], want).ok);
  assert.match(judge([shell(1)], want).why, /no longer running.*shell/);
  assert.match(judge([shell(0)], want).why, /has closed/);
  assert.match(judge([win(1, { agent: 'gemini' })], want).why, /now running Gemini/);
  const q = judge([win(1, { status: 'asking', ask: { type: 'permission', question: 'Do you want to proceed?' } })], want);
  assert.ok(!q.ok && q.asking);
  assert.match(q.why, /Do you want to proceed/);
  assert.ok(!judge(undefined, want).ok);
  // The number of a closed window, given to a new one: another agent.
  assert.match(judge([win(1, { uid: 'b' })], win(1, { uid: 'a' })).why, /has closed/);
  assert.ok(judge([win(1, { uid: 'a' })], win(1, { uid: 'a' })).ok);
  // Says agent but not which: not good enough.
  assert.ok(!judge([win(1, { agent: null })], want).ok);
});

test('ask: the screen must show the input box, not a shell, a dialog or shell mode', async () => {
  const { screenReady } = await ask();
  const box = (g = '❯ ') => ['hello', '', RULE, g, RULE, '  ⏵⏵ auto mode on', '', ''].join('\n');
  assert.ok(screenReady('claude', box()).ok);
  assert.ok(screenReady('claude', box('❯ half a draft\n  that goes on')).ok);
  assert.ok(screenReady('claude', ['╭' + '─'.repeat(30) + '╮', '│ > ' + ' '.repeat(27) + '│', '╰' + '─'.repeat(30) + '╯'].join('\n')).ok);
  assert.match(screenReady('claude', box('! ')).why, /shell mode/);
  assert.ok(!screenReady('claude', '  Rewind\n  filter:\n  esc to close').ok);
  assert.ok(!screenReady('claude', '').ok);
  // Quit or suspended: the old box is still there, a shell prompt under it.
  for (const p of ['user@host:~/work$ ', 'root@vm:/work# ', '[1]+  Stopped   claude\nhost% ', '❯ ', 'PS C:\\work> ', 'C:\\work>']) {
    assert.ok(!screenReady('claude', box() + '\n' + p).ok, p);
  }
  assert.ok(screenReady('gemini', ['▀'.repeat(40), ' > Type your message', '▄'.repeat(40), ' ~/work   no sandbox   gemini-pro'].join('\n')).ok);
  assert.ok(screenReady('codex', ' some output\n\n› Ask Codex to do anything\n\n  ? for shortcuts').ok);
  assert.ok(!screenReady('codex', 'done\nuser@host:~$ ').ok);
  // An agent whose box we can't read: only a visible shell prompt stops it.
  assert.ok(screenReady('aider', 'Aider v0.50\n> ').ok);
  assert.ok(!screenReady('aider', 'bye\nuser@host:~$ ').ok);
});

test('ask: the message names the file, the view and the picture, and cannot smuggle keys', async () => {
  const { composeMessage } = await ask();
  assert.strictEqual(
    composeMessage({ path: '/w/part.step', context: 'front view', picture: '/u/1.png', marked: true, text: ' /clear the hole\nto 5 mm ' }),
    'About the file /w/part.step (on my screen: front view)\nA picture of that view with my marks drawn on it: /u/1.png\n\n/clear the hole\nto 5 mm',
  );
  const bad = composeMessage({ path: '/w/a\u001b[201~\r\nrm -rf x', context: 'layer\nrm\u001b', text: 'x\u0003\r\ny' });
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0009\u000b-\u001f]/.test(bad));
  assert.strictEqual(bad.split('\n').length, 4);
  // Such a name is written out so that it still names the file.
  assert.ok(bad.startsWith('About the file "/w/a\\u001b[201~\\r\\nrm -rf x" ('), bad);
  assert.ok(!composeMessage({ path: '/a', text: 'one\ntwo', picture: '/p', flat: true }).includes('\n'));
});

test('ask: pictures are scaled down, never up', async () => {
  const { fitSize } = await ask();
  assert.deepStrictEqual(fitSize(4000, 1000), [2000, 500]);
  assert.deepStrictEqual(fitSize(300, 200), [300, 200]);
});
