'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Speech, unpack, cleanWords } = require('./speech');
const { ENGINE, NPU_ENGINE, MODELS, SAMPLE, PROBE } = require('./speech-models');
const { pieces, silent, unloop } = require('./speech-worker');
const { reason } = require('./speech-npu-worker');
const { findNpu } = require('./npu');
const { standIn, tgz } = require('../scripts/lib/speech-standin');
const { check: checkHere, wrong } = require('../scripts/speech-check');

const tone = (seconds, rate = 16000) => {
  const b = Buffer.alloc(Math.round(seconds * rate) * 2);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(Math.round(6000 * Math.sin(i / 7)), i);
  return b;
};

async function setup(t, opts = {}, kinds) {
  const s = await standIn({ kinds });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptelier-speech-'));
  const make = (more) => new Speech({ dir, npu: () => null, npuEngine: s.npuEngine, engine: s.engine, models: s.models, sample: s.sample, probe: s.probe, fetch: s.fetch, total: () => 16e9, free: () => 8e9, disk: async () => 50e9, ...opts, ...more });
  const speech = make();
  t.after(async () => { await speech.stop(); await s.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const get = async (id) => { await speech.install(id); await speech.job.finished; };
  return { s, dir, speech, make, get };
}

test('nothing is there, and nothing is downloaded, until a model is asked for', async (t) => {
  const { s, dir, speech } = await setup(t);
  assert.deepEqual(speech.ready(), { ready: false });
  const st = await speech.status();
  assert.deepEqual(st.models.map((m) => [m.id, m.installed, m.unfit]), [['good', false, null], ['small', false, null]]);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.throws(() => speech.warm(), /No speech model is set up/);
});

test('a model is fetched, tried and used; the names it should know are given to it', async (t) => {
  const { dir, speech, get, make } = await setup(t);
  await get('good');
  assert.equal(speech.error, null);
  assert.equal(speech.ready().model, 'good');
  const m = (await speech.status()).models[0];
  assert.ok(m.installed && m.used && m.speed > 0);
  speech.setWords('Blue Heron\n\n a/b:2 , Blue Heron');
  assert.equal(await speech.transcribe(tone(2), 16000, 'my project'), 'hello country 2.0 [KiCad/Blue Heron/a b 2/my project]');
  // Kept over a restart of the server.
  assert.equal(make().ready().model, 'good');
  assert.equal((await make().status()).words, 'Blue Heron\na b 2');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['engine-test', 'models', 'settings.json']);
});

test('another model: used at once, the engine is fetched once, and goes with the last model', async (t) => {
  const { s, dir, speech, get } = await setup(t);
  await get('good');
  await get('small');
  assert.equal(speech.ready().model, 'small');
  assert.equal(s.asked.filter((u) => u === '/stand-in-lib.tgz').length, 1);
  assert.equal(await speech.transcribe(tone(1), 16000), 'hello country 1.0'); // no names for this one
  speech.use('good');
  assert.match(await speech.transcribe(tone(1), 16000), /\[KiCad\]$/);
  await speech.remove('good');
  assert.equal(speech.ready().model, 'small');
  await speech.remove('small');
  assert.deepEqual(speech.ready(), { ready: false });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['models', 'settings.json']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'models')), []);
});

test('a connection that is cut goes on where it was', async (t) => {
  const { s, speech, get } = await setup(t);
  s.state.drop = 2;
  await get('good');
  assert.equal(speech.error, null);
  assert.ok(s.asked.some((u) => / bytes=5-$/.test(u)), s.asked.join('\n'));
});

test('a server that says "too often" is asked again; one that says no is not', async (t) => {
  const { s, speech, get } = await setup(t, { waits: Array(6).fill(5) });
  t.mock.method(console, 'error', () => {});
  s.state.busy = 5;
  await get('good');
  assert.equal(speech.error, null);
  speech.models[1].files[1].url = undefined;
  speech.models[1].files[1].name = 'not-there';
  const before = s.asked.length;
  await get('small');
  assert.match(speech.error.message, /answered 404/);
  assert.equal(s.asked.length, before + 2);
});

test('a file that is not the one it should be: nothing is installed', async (t) => {
  const { s, dir, speech, get } = await setup(t);
  t.mock.method(console, 'error', () => {});
  s.state.spoil = '/weights-good';
  await get('good');
  assert.match(speech.error.message, /not the file it should be/);
  assert.deepEqual(speech.ready(), { ready: false });
  assert.deepEqual(fs.readdirSync(path.join(dir, 'models')), []);
});

test('a download is cancelled, and leaves nothing half done', async (t) => {
  const { s, dir, speech } = await setup(t);
  let go; s.state.hold = new Promise((r) => { go = r; });
  await speech.install('good');
  const { finished } = speech.job;
  await assert.rejects(speech.install('small'), /under way/);
  for (let i = 0; i < 100 && !speech.job.done; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok((await speech.status()).job.done > 0);
  speech.cancel();
  await finished;
  go();
  assert.equal(speech.error, null);
  assert.equal(speech.job, null);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('cancelled while it waits for the next attempt', async (t) => {
  const { s, speech } = await setup(t, { waits: [60000] });
  s.state.busy = 1;
  await speech.install('good');
  const { finished } = speech.job;
  for (let i = 0; i < 200 && speech.job.step !== 'wait'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(speech.job.step, 'wait');
  speech.cancel();
  await finished;
  assert.equal(speech.error, null);
});

test('a model that does not work here is not used, and the one before still is', async (t) => {
  const { speech, get } = await setup(t, {}, ['good', 'broken', 'deaf']);
  t.mock.method(console, 'error', () => {});
  await get('good');
  await get('broken');
  assert.match(speech.error.message, /this model is broken/);
  assert.equal(speech.ready().model, 'good');
  await get('deaf');
  assert.match(speech.error.message, /does not understand its test sentence/);
  assert.equal(speech.ready().model, 'good');
  assert.match(await speech.transcribe(tone(1), 16000), /^hello country/);
});

test('a crash of the model is an error, not the end; the next time works', async (t) => {
  const { speech, get } = await setup(t, {}, ['crash']);
  t.mock.method(console, 'error', () => {});
  await get('crash');
  await assert.rejects(speech.transcribe(tone(2), 16000), /stopped unexpectedly/);
  assert.match(await speech.transcribe(tone(1), 16000), /^hello country/);
});

test('its memory goes back when nobody speaks', async (t) => {
  const { speech, get } = await setup(t, { idleMs: 150 });
  await get('good');
  const { child, gone } = speech.worker;
  await gone;
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  assert.equal(speech.worker, null);
  assert.match(await speech.transcribe(tone(1), 16000), /^hello country/);
});

test('only what fits: memory, disk, the kind of computer', async (t) => {
  const { speech, make, get } = await setup(t);
  const big = [{ ...MODELS[0], memory: 2e9 }];
  const why = async (more) => (await make({ models: big, ...more }).status()).models[0].unfit;
  assert.equal(await why({ total: () => 8.3e9 }), null);
  assert.match(await why({ total: () => 4e9 }), /Needs a computer with 5 GB of memory; this one has 4\.0 GB/);
  assert.match(await why({ disk: async () => 1.2e9 }), /free disk space; there is 1\.2 GB/);
  await assert.rejects(make({ total: () => 1e9 }).install('good'), /of memory/);
  assert.match((await make({ platform: 'freebsd' }).status()).unsupported, /freebsd-/);
  assert.deepEqual(await make({ off: true }).status(), { off: true });
  // Set up, but the memory is taken just now.
  await get('good');
  await speech.stop();
  assert.throws(() => make({ free: () => 1e5 }).warm(), /Not enough free memory/);
});

test('the check: how fast each model would be, before a large download', async (t) => {
  const { s, dir, speech, get } = await setup(t);
  const seen = async () => (await speech.status()).models.map((m) => [m.id, m.speed > 0, m.guess > 0]);
  assert.deepEqual(await seen(), [['good', false, false], ['small', false, false]]);
  await speech.check();
  assert.equal(speech.job.id, 'check');
  await assert.rejects(speech.install('good'), /under way/);
  await speech.job.finished;
  assert.equal(speech.error, null);
  assert.deepEqual(await seen(), [['good', false, true], ['small', false, true]]);
  const st = await speech.status();
  assert.ok(st.check.done && st.models[0].guess < speech.set.probe && !st.ready, JSON.stringify(st));
  // The small model is not kept; the engine is there for the one that is chosen.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'models')), []);
  assert.equal(s.asked.filter((u) => /weights/.test(u)).length, 0);
  // Measured with the real one: no estimate any more.
  await get('good');
  assert.equal(s.asked.filter((u) => u === '/stand-in-lib.tgz').length, 1);
  assert.deepEqual(await seen(), [['good', true, false], ['small', false, true]]);
});

test('the check leaves a model that is in use alone, and says when it fails', async (t) => {
  const { s, speech, get } = await setup(t);
  t.mock.method(console, 'error', () => {});
  await get('good');
  const { child } = speech.worker;
  await speech.check(); await speech.job.finished;
  assert.equal(speech.error, null);
  assert.equal(speech.worker.child, child);
  assert.equal(speech.ready().model, 'good');
  const before = speech.set.probe;
  s.state.spoil = '/tokens-check';
  await speech.check(); await speech.job.finished;
  assert.equal(speech.error.id, 'check');
  assert.equal(speech.set.probe, before);
  assert.match(await speech.transcribe(tone(1), 16000), /^hello country/);
});

test('recommended: the most accurate one that fits and keeps up with speech', async (t) => {
  const { make } = await setup(t);
  const m = (id, wrong, cost, memory = 1e9) => ({ ...MODELS[0], id, wrong, cost, memory });
  const models = [m('better', 9, 4), m('best', 7, 20), m('quick', 13, 2), m('huge', 5, 1, 30e9)];
  const best = async (set) => { const x = make({ models }); x.set = set; return (await x.status()).models.filter((y) => y.best).map((y) => y.id); };
  assert.deepEqual(await best({}), ['best']);
  assert.deepEqual(await best({ probe: 40 }), ['best']);
  assert.deepEqual(await best({ probe: 20 }), ['better']);
  assert.deepEqual(await best({ probe: 4 }), ['quick']);
  assert.deepEqual(await best({ probe: 1 }), []);
  assert.deepEqual(await best({ probe: 4, speed: { best: 3 } }), ['best']); // measured: that counts
});

test('scripts/speech-check.js: counts wrong words, and says no to a model that mishears', async (t) => {
  assert.deepEqual(wrong('One, two three four', 'one too three'), { wrong: 2, of: 4 });
  assert.deepEqual(wrong('for ever', 'Forever.'), { wrong: 0, of: 2 });
  const { speech } = await setup(t);
  const said = [];
  const rec = (says) => [{ name: 'a', says, pcm: tone(1), rate: 16000 }];
  assert.deepEqual(await checkHere(speech, ['good'], rec('hello country kicad'), (x) => said.push(x)), []);
  assert.match(said.join('\n'), /0\.0% of words wrong/);
  assert.match((await checkHere(speech, ['good'], rec('something else was said'), () => {})).join(), /of words wrong; at most/);
});

test('bad recordings are refused', async (t) => {
  const { speech, get } = await setup(t);
  await get('good');
  assert.equal(await speech.transcribe(Buffer.alloc(0), 16000), '');
  assert.equal(await speech.transcribe(Buffer.alloc(64000), 16000), ''); // silence
  await assert.rejects(speech.transcribe(tone(1), 5), /sample rate/);
  await assert.rejects(speech.transcribe(Buffer.alloc(8000 * 2 * 400), 8000), /too long/);
});

test('a long recording is cut where it is quiet, and nothing of it is lost', () => {
  const rate = 1000, x = new Float32Array(70 * rate).fill(0.5);
  for (const s of [20, 45]) x.fill(0, s * rate, s * rate + 300);
  const p = pieces(x, rate);
  assert.equal(p.reduce((n, a) => n + a.length, 0), x.length);
  assert.ok(p.every((a) => a.length <= 28 * rate));
  assert.ok(Math.abs(p[0].length - 20.15 * rate) <= 200, String(p[0].length));
  assert.ok(silent(new Float32Array(100)) && !silent(x));
});

test('a word said again and again by the model is said once', () => {
  assert.equal(unloop('Ask not what your car car car car car car'), 'Ask not what your car');
  assert.equal(unloop('go on and on and on and on and on and on now'), 'go on and on now');
  for (const t of ['no no no, that one', 'very very good', 'a b a b', '1 1 1 1']) assert.equal(unloop(t), t);
  const long = 'the quick brown fox jumps over it '.repeat(400), at = Date.now();
  unloop(long);
  assert.ok(Date.now() - at < 500);
});

test('a package is unpacked into its folder only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptelier-speech-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  unpack(tgz([['package/a/b.txt', 'x'.repeat(700)], ['package/link', '', '2'], ['package/c.txt', 'c']]), dir);
  assert.equal(fs.readFileSync(path.join(dir, 'a/b.txt'), 'utf8').length, 700);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'c.txt']);
  assert.throws(() => unpack(tgz([['package/../../out.txt', 'x']]), path.join(dir, 'in')), /Unexpected file/);
});

test('names to listen for: one each, without what the engine takes for a sign', () => {
  assert.deepEqual(cleanWords('a/b :2.0\r\nKiCad, KiCad\n\n'), ['a b 2.0', 'KiCad']);
  assert.equal(cleanWords(Array.from({ length: 500 }, (_, i) => `w${i}`).join('\n')).length, 200);
});

test('everything that can be downloaded is pinned', () => {
  for (const p of [ENGINE.api, ...Object.values(ENGINE.platforms)]) {
    assert.ok(p.size > 0 && Buffer.from(p.sha512, 'base64').length === 64 && p.url.startsWith('https://registry.npmjs.org/'), p.name);
  }
  for (const f of [SAMPLE, ...[PROBE, ...MODELS].flatMap((m) => m.files)]) assert.ok(f.size > 0 && /^[0-9a-f]{64}$/.test(f.sha256), f.name || f.url);
  for (const m of [PROBE, ...MODELS]) {
    assert.match(m.rev, /^[0-9a-f]{40}$/);
    // Each file the settings name is one that is fetched.
    if (m.npu) { assert.ok(NPU_ENGINE.take.some((f) => m.files.every((x) => x.name.startsWith(`${f.replace('xclbins/', 'models/')}/`))), m.id); continue; }
    for (const [, name] of JSON.stringify(m.config).matchAll(/"\.\/([^"]+)"/g)) assert.ok(m.files.some((f) => f.name === name), `${m.id}: ${name}`);
  }
  assert.ok(NPU_ENGINE.package.size > 0 && /^[0-9a-f]{64}$/.test(NPU_ENGINE.package.sha256) && NPU_ENGINE.package.url.includes(`/v${NPU_ENGINE.version}/`));
  for (const m of MODELS) assert.ok((m.npu || m.cost > 1) && m.wrong > 0 && m.memory > 0, m.id);
});

// A folder like the ones the kernel makes up for an NPU.
function fakeNpu(t, { vendor = '0x1022', device = '0x17f0', firmware = '1.1.2.64', lock = 'unlimited', mode = 0o600 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptelier-npu-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = path.join(dir, 'sys', 'accel0', 'device');
  fs.mkdirSync(at, { recursive: true });
  for (const [f, v] of Object.entries({ vendor, device, fw_version: firmware })) fs.writeFileSync(path.join(at, f), `${v}\n`);
  fs.mkdirSync(path.join(dir, 'dev'));
  fs.writeFileSync(path.join(dir, 'dev', 'accel0'), '', { mode });
  fs.writeFileSync(path.join(dir, 'limits'), `Limit                     Soft Limit           Hard Limit           Units     \nMax locked memory         8388608              ${lock}           bytes     \n`);
  return { platform: 'linux', arch: 'x64', sys: path.join(dir, 'sys'), dev: path.join(dir, 'dev'), limits: path.join(dir, 'limits') };
}

test('an NPU: found, or what is in the way of using it', (t) => {
  const why = (o) => findNpu(fakeNpu(t, o)).why;
  assert.deepEqual(findNpu(fakeNpu(t)), { firmware: '1.1.2.64', why: null });
  assert.match(why({ firmware: '1.0.0.63' }), /firmware is too old: 1\.0\.0\.63/);
  for (const firmware of ['1.1.0.0', '1.10.0.1', '2.0.0.0']) assert.equal(why({ firmware }), null, firmware);
  assert.match(why({ lock: '8388608' }), /lock only 8 MB/);
  assert.equal(why({ lock: '7977918464' }), null);
  if (process.platform !== 'win32' && process.getuid()) assert.match(why({ mode: 0o000 }), /usermod -aG render/);
  assert.equal(findNpu(fakeNpu(t, { device: '0x1502' })), null); // XDNA 1
  assert.equal(findNpu(fakeNpu(t, { vendor: '0x8086' })), null);
  assert.equal(findNpu({ ...fakeNpu(t), platform: 'win32' }), null);
  assert.equal(findNpu({ ...fakeNpu(t), sys: '/nowhere' }), null);
});

// (The NPU's engine is only there for Linux; its stand-in is a script with #!.)
const onLinux = { skip: process.platform !== 'linux' };
const gone = async (pid) => { for (let i = 0; i < 100; i++) { try { process.kill(pid, 0); } catch (_) { return true; } await new Promise((r) => setTimeout(r, 20)); } return false; };

test('models for the NPU: only shown where there is one, and only had where it can be used', async (t) => {
  const { s, make } = await setup(t);
  const models = [...s.models, s.npuModels[0]];
  const ids = async (x) => (await x.status()).models.map((m) => m.id);
  assert.deepEqual(await ids(make({ models })), ['good', 'small']);
  await assert.rejects(make({ models }).install('npu'), /has no NPU/);
  const not = make({ models, npu: () => ({ why: 'Not yet.' }) });
  assert.deepEqual(await ids(not), ['good', 'small', 'npu']);
  assert.equal((await not.status()).models[2].unfit, 'Not yet.');
  await assert.rejects(not.install('npu'), /Not yet/);
  // The check is about the processor: no estimate for the NPU. As good a model
  // on the processor is recommended, unless the processor is too slow.
  const yes = make({ models, npu: () => ({ why: null }) });
  yes.set = { probe: 40 };
  assert.deepEqual((await yes.status()).models.map((m) => [m.guess, m.best]), [[10, true], [10, false], [null, false]]);
  yes.set = { probe: 4 };
  assert.deepEqual((await yes.status()).models.map((m) => m.best), [false, false, true]);
});

test('a model on the NPU: fetched, tried, used, and gone with its engine', onLinux, async (t) => {
  process.env.SECRET_FOR_TEST = 'x';
  t.after(() => { delete process.env.SECRET_FOR_TEST; });
  const { s, dir, make } = await setup(t);
  let npu = { why: null };
  const speech = make({ models: [...s.models, s.npuModels[0]], npu: () => npu });
  t.after(() => speech.stop());
  const get = async (id) => { await speech.install(id); await speech.job.finished; assert.equal(speech.error, null); };
  await get('good');
  await get('npu');
  assert.deepEqual(speech.ready(), { ready: true, model: 'npu', name: 'Model npu', maxSeconds: 300 });
  assert.ok((await speech.status()).models[2].speed > 0);
  // Only what is needed of the engine is unpacked, and it sees nothing of the environment.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'engine-npu-test')).sort(), ['flm', 'sample.wav']);
  assert.equal(await speech.transcribe(tone(2), 16000, 'a name'), 'hello country npu 2.0');
  assert.equal(await speech.transcribe(Buffer.alloc(64000), 16000), ''); // silence isn't asked about
  assert.match(await speech.transcribe(tone(40, 8000), 8000), /^hello country npu \d+\.\d hello country npu \d+\.\d$/); // cut in two
  // The program ends with the model.
  const pid = () => +fs.readFileSync(path.join(speech.modelDir(s.npuModels[0]), 'pid'), 'utf8');
  const first = pid();
  await speech.stop();
  assert.ok(await gone(first), 'it still runs');
  // Also when its keeper is killed.
  await speech.warm();
  const second = pid();
  speech.worker.child.kill('SIGKILL');
  if (fs.existsSync('/usr/bin/setpriv')) assert.ok(await gone(second), 'it outlived its keeper');
  // The NPU can't be used any more: said, and the other model still works.
  await speech.stop();
  npu = { why: 'Not any more.' };
  assert.throws(() => speech.warm(), /Not any more/);
  npu = null;
  assert.deepEqual(speech.ready(), { ready: false });
  speech.use('good');
  assert.match(await speech.transcribe(tone(1), 16000), /^hello country 1\.0/);
  await speech.remove('npu');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['engine-test', 'models', 'settings.json']);
  assert.equal(speech.ready().model, 'good');
});

test('the NPU says no: its reason is told; one that fails is started anew', onLinux, async (t) => {
  const { s, make } = await setup(t);
  t.mock.method(console, 'error', () => {});
  const speech = make({ models: s.npuModels, npu: () => ({ why: null }) });
  t.after(() => speech.stop());
  await speech.install('npu-broken'); await speech.job.finished;
  assert.equal(speech.error.message, 'The NPU can\'t be used: Failed to load ASR model: no such NPU');
  assert.deepEqual(speech.ready(), { ready: false });
  await speech.install('npu-fails'); await speech.job.finished;
  assert.equal(speech.error, null);
  await assert.rejects(speech.transcribe(tone(2), 16000), /engine answered 500/);
  for (let i = 0; i < 100 && speech.worker; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(speech.worker, null);
  assert.equal(await speech.transcribe(tone(1), 16000), 'hello country npu 1.0');
  // One that only didn't wake up in time is asked again, within the same start.
  await speech.install('npu-asleep'); await speech.job.finished;
  assert.equal(speech.error, null);
  assert.equal(speech.ready().model, 'npu-asleep');
  assert.equal(reason('\x1b[31m[ERROR]  No NPU device found.\x1b[0m\nbye\n'), 'No NPU device found.');
});
