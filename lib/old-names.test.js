'use strict';

// What a machine has from when this was Hearthbay, hearthd and hearth.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const { newName, oldName, adoptEnv, withOldNames, stateHome } = require('./old-names');
const { readDotEnv, loadDotEnv } = require('./settings');
const P = require('./upteld/protocol');
const stage = require('./upteld/stage');

const ROOT = path.join(__dirname, '..');
const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'up-old-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('a setting has one new name for its old one, and back', () => {
  for (const [a, b] of [['HEARTHBAY_PORT', 'UPTELIER_PORT'], ['HEARTHBAY_HEARTHD_NS', 'UPTELIER_UPTELD_NS'], ['HEARTHD_STATE_DIR', 'UPTELD_STATE_DIR'], ['HEARTH_WINDOW', 'UPTEL_WINDOW']]) {
    assert.strictEqual(newName(a), b);
    assert.strictEqual(oldName(b), a);
  }
  for (const n of ['PATH', 'TTYD_PORT', 'MY_HEARTHBAY_PORT', 'UPTELIER_PORT']) assert.strictEqual(newName(n), null);
});

test('old settings count, new ones win', () => {
  assert.deepStrictEqual(adoptEnv({ HEARTHBAY_PORT: '1', HEARTHBAY_HOST: 'a', UPTELIER_HOST: 'b' }),
    { HEARTHBAY_PORT: '1', UPTELIER_PORT: '1', HEARTHBAY_HOST: 'a', UPTELIER_HOST: 'b' });
  // Set to nothing on purpose is set.
  assert.strictEqual(adoptEnv({ HEARTHBAY_HOST: 'a', UPTELIER_HOST: '' }).UPTELIER_HOST, '');
});

test('a .env from before is read, whichever order its lines have', (t) => {
  const file = path.join(temp(t), '.env');
  fs.writeFileSync(file, 'HEARTHBAY_PORT=1\nHEARTHBAY_HOST=old\nUPTELIER_HOST=new\nPUSH_ENABLED=0\n');
  assert.deepStrictEqual(readDotEnv(file), { UPTELIER_HOST: 'new', PUSH_ENABLED: '0', UPTELIER_PORT: '1' });
  // The environment wins over the file, under either name.
  assert.strictEqual(loadDotEnv(file, adoptEnv({ HEARTHBAY_PORT: '2' })).UPTELIER_PORT, '2');
});

test('a terminal has both names of its window', () => {
  assert.deepStrictEqual(withOldNames({ UPTEL_WINDOW: 'hub:0', UPTELD_NS: 'x', A: '1' }),
    { UPTEL_WINDOW: 'hub:0', UPTELD_NS: 'x', A: '1', HEARTH_WINDOW: 'hub:0', HEARTHD_NS: 'x' });
});

test('the state folder: the new one, or the old one as long as it is there', (t) => {
  const home = temp(t);
  assert.strictEqual(stateHome(home), path.join(home, '.uptelier'));
  fs.mkdirSync(path.join(home, '.hearthbay'));
  assert.strictEqual(stateHome(home), path.join(home, '.hearthbay'));
  fs.mkdirSync(path.join(home, '.uptelier')); // made for an agents.json, say
  assert.strictEqual(stateHome(home), path.join(home, '.hearthbay'));
  fs.rmdirSync(path.join(home, '.uptelier'));
  fs.renameSync(path.join(home, '.hearthbay'), path.join(home, '.uptelier')); // moved by hand
  assert.strictEqual(stateHome(home), path.join(home, '.uptelier'));
  fs.symlinkSync(path.join(home, '.uptelier'), path.join(home, '.hearthbay'), 'junction'); // for what asks for the old name
  assert.strictEqual(stateHome(home), path.join(home, '.uptelier'));
});

test('a state folder with hearthd\'s token keeps its names, per namespace', (t) => {
  const dir = temp(t);
  assert.match(P.paths({ ns: 'a', stateDir: dir }).token, /upteld-a\.token$/);
  fs.writeFileSync(path.join(dir, 'hearthd-a.token'), 'x');
  const a = P.paths({ ns: 'a', stateDir: dir });
  for (const f of [a.token, a.log, a.pipe]) assert.match(f, /[\\/]hearthd-/);
  assert.match(P.paths({ ns: 'b', stateDir: dir }).token, /upteld-b\.token$/);
  // Once the new one is there, an older checkout that makes its own changes nothing.
  fs.writeFileSync(path.join(dir, 'upteld-b.token'), 'x');
  fs.writeFileSync(path.join(dir, 'hearthd-b.token'), 'x');
  assert.match(P.paths({ ns: 'b', stateDir: dir }).pipe, /[\\/]upteld-/);
});

test('copies of the old daemon are cleaned up, but not the one that runs', (t) => {
  const dir = temp(t);
  const old = path.join(dir, 'hearthd', '0.1.0-old'), runs = path.join(dir, 'hearthd', '0.1.0-runs');
  for (const d of [old, runs]) { fs.mkdirSync(path.join(d, 'lib', 'hearthd'), { recursive: true }); fs.writeFileSync(path.join(d, '.hearthd-stage-complete'), ''); }
  stage.markInUse(runs, 'default');
  assert.strictEqual(stage.stagedDirOf(path.join(runs, 'lib', 'hearthd', 'hearthd.js')), runs);
  assert.deepStrictEqual(stage.pruneStaged({ stateDir: dir }), { removed: ['0.1.0-old'], kept: ['0.1.0-runs'] });
});

test('`hearth` is `uptel`', () => {
  const run = (f) => spawnSync(process.execPath, [path.join(ROOT, 'bin', f), 'version'], { encoding: 'utf8' });
  assert.match(run('uptel').stdout, /^uptel \d/);
  assert.strictEqual(run('hearth').stdout, run('uptel').stdout);
});

test('the page copies what the browser saved under the old name, once', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const js = /<script>(\s*\/\/ Settings saved while[\s\S]*?)<\/script>/.exec(html)[1];
  const data = new Map([['hearthbay:mode', 'light'], ['hearthbay:macros', '[1]'], ['uptelier:macros', '[2]'], ['other', 'x']]);
  const localStorage = {
    get length() { return data.size; }, key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); }, removeItem: (k) => { data.delete(k); },
  };
  const root = { style: { setProperty() {} }, dataset: {}, setAttribute(k, v) { this[k] = v; } };
  const load = () => vm.runInNewContext(js, { localStorage, window: {}, document: { documentElement: root, querySelector: () => null } });
  load();
  assert.strictEqual(root['data-theme'], 'daylight', 'before the first paint');
  assert.strictEqual(data.get('uptelier:macros'), '[2]');
  assert.strictEqual(data.get('hearthbay:mode'), 'light', 'still there for the version before');
  // Put back to the default: the old value must not return.
  data.delete('uptelier:mode');
  load();
  assert.ok(!data.has('uptelier:mode'));
});
