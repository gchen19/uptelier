'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WindowRecords, KEEP_MS } = require('./window-records');

function setup(t, backend) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-rec-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (f, ms) => { fs.writeFileSync(path.join(dir, f), '{}'); fs.utimesSync(path.join(dir, f), ms / 1000, ms / 1000); };
  const r = new WindowRecords({ backend, dirs: () => [dir, path.join(dir, 'missing')], sessions: ['hub'] });
  return { r, put, ls: () => fs.readdirSync(dir).sort() };
}

test('hearthd: a record older than the window at its index goes, a newer one stays', async (t) => {
  const now = Date.now();
  const backend = { localScrollback: true, ns: 'default', snapshot: { windows: [{ target: 'hub:0', created: now - 60000 }, { target: 'hub:1', created: now - 60000 }, { target: 'hub:2' }] },
    admin: { backend: { snapshot: { windows: [{ target: 'admin:0', created: now - 60000 }] } } } };
  const { r, put, ls } = setup(t, backend);
  put('w0.json', now - 90000); put('w1.json', now - 30000); put('w2.json', now - 90000); put('wA.json', now - 90000);
  const panes = [0, 1, 2].map((i) => ({ paneId: `hub:${i}`, pid: 10 + i, index: i })).concat({ paneId: 'admin:0', pid: 50, index: 'A' });
  const files = (p) => [`w${p.index}.json`];
  await r.adopt(panes, files);
  assert.deepStrictEqual(ls(), ['w1.json', 'w2.json'], 'unknown age: left alone');
  // Once seen it isn't looked at again; a new process there is a new window.
  put('w0.json', now - 90000);
  await r.adopt(panes, files);
  assert.deepStrictEqual(ls(), ['w0.json', 'w1.json', 'w2.json']);
  await r.adopt([{ ...panes[0], pid: 99 }], files);
  assert.deepStrictEqual(ls(), ['w1.json', 'w2.json']);
});

test('prune: only old files of this server\'s dead windows', async (t) => {
  const now = Date.now();
  const old = now - KEEP_MS - 1000;
  const { r, put, ls } = setup(t, { localScrollback: true, ns: 'default' });
  const live = 'hearthd~default~hub~0.json';
  const other = ['hearthd~test~hub~1.json', 'hearthd~default~elsewhere~1.json', 'tmux_4.json', 'notes.json'];
  for (const f of [live, 'hearthd~default~hub~1.json', ...other]) put(f, old);
  put('hearthd~default~hub~2.json', now - 1000);
  await r.prune([], () => []);
  assert.strictEqual(ls().length, 7, 'no windows may mean no answer');
  await r.prune([{ index: 0 }], () => [live], now);
  assert.deepStrictEqual(ls(), [live, 'hearthd~default~hub~2.json', ...other].sort());
});

test('an old record is judged and removed in one go: the new window writes its own right then', (t) => {
  const now = Date.now();
  const { r, put, ls } = setup(t, { localScrollback: true });
  put('w0.json', now - 90000); put('w1.json', now);
  r._dropOlder(['w0.json', 'w1.json'], now - 1000);
  assert.deepStrictEqual(ls(), ['w1.json'], 'done on return, nothing left pending');
});
