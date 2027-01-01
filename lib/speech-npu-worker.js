'use strict';

// Writes speech down on the computer's NPU, for lib/speech.js: the same
// messages as speech-worker.js, another engine behind them. That engine
// (FastFlowLM) is a program that answers over HTTP. It is started here, on a
// port of this computer only, and ends with this process.
//
//   { id, load: { engine, dir, tag } }  -> { id }
//   { id, pcm, rate }                   -> { id, value: text }

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { pieces, silent, unloop } = require('./speech-worker');

let server = null; // { child, at, tag, said, over }

// An NPU that sleeps (after 5 idle seconds) can fail to wake while an engine
// that used it is going away: after a change of model, or a restart. The next
// one to ask finds it awake.
const TRIES = 3;
const PAUSE_MS = 1000;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// What it printed before it gave up, without colors: the line that says why.
function reason(said) {
  const lines = said.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.reverse().find((l) => /error|fail/i.test(l)) || lines[0] || '';
  return line.replace(/^\[?error\]?:?\s*/i, '').slice(0, 200);
}

async function load(what) {
  for (let n = 1; ; n++) {
    try { await start(what); break; } catch (e) { if (n === TRIES) throw e; }
    await new Promise((r) => setTimeout(r, PAUSE_MS));
  }
  // The first time takes seconds longer. Better now, while someone still
  // speaks, than once they are done: a second of faint noise.
  const noise = Buffer.alloc(32000);
  for (let i = 0; i < noise.length; i += 2) noise.writeInt16LE(Math.round(60 * (Math.random() - 0.5)), i);
  await ask(noise, 16000);
}

async function start({ engine, dir, tag }) {
  const port = await freePort();
  const args = ['serve', '--asr', tag, '--host', '127.0.0.1', '--port', String(port), '--cors', '0', '--quiet'];
  // Should this process be killed, the kernel ends that one too.
  const setpriv = ['/usr/bin/setpriv', '/bin/setpriv'].find((f) => fs.existsSync(f));
  const flm = path.join(engine, 'flm');
  // Only what it needs of the environment; and it is not to ask GitHub for a newer version.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8', FLM_MODEL_PATH: dir, FLM_DISABLE_UPDATE_CHECK: '1' };
  const child = spawn(setpriv || flm, setpriv ? ['--pdeathsig', 'KILL', flm, ...args] : args, { cwd: engine, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const s = server = { child, at: `http://127.0.0.1:${port}`, tag, said: '', over: null };
  for (const out of [child.stdout, child.stderr]) out.on('data', (d) => { s.said = (s.said + d).slice(-4000); });
  child.on('error', (e) => { s.over = e.message; });
  child.on('close', () => { s.over = s.over || reason(s.said) || 'it ended'; if (s.up) { process.stderr.write(`${s.over}\n`); process.exit(1); } });
  // It answers once the model is loaded.
  for (let up = false; !up;) {
    try { up = (await fetch(`${s.at}/v1/models`, { signal: AbortSignal.timeout(2000) })).ok; } catch (_) { /* not yet */ }
    if (s.over) throw new Error(`The NPU can't be used: ${s.over}`);
    if (!up) await new Promise((r) => setTimeout(r, 50));
  }
  s.up = true;
}

function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

async function ask(pcm, rate) {
  const form = new FormData();
  form.append('model', server.tag);
  form.append('response_format', 'json');
  form.append('file', new Blob([wav(pcm, rate)], { type: 'audio/wav' }), 'speech.wav');
  const r = await fetch(`${server.at}/v1/audio/transcriptions`, { method: 'POST', body: form });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || typeof j.text !== 'string') throw new Error(`The NPU's engine answered ${r.status}`);
  return j.text.trim();
}

async function write({ pcm, rate }) {
  const n = pcm.length >> 1;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = pcm.readInt16LE(i * 2) / 32768;
  const out = [];
  let at = 0;
  for (const samples of pieces(x, rate)) {
    const from = at;
    at += samples.length;
    if (samples.length < rate / 10 || silent(samples)) continue;
    out.push(await ask(pcm.subarray(from * 2, at * 2), rate));
  }
  return unloop(out.filter(Boolean).join(' '));
}

if (require.main === module) {
  const end = (code) => { if (server) server.child.kill('SIGKILL'); process.exit(code); };
  process.on('disconnect', () => end(0));
  process.on('SIGTERM', () => end(0));
  // One recording after the other: two at once on an NPU take far longer than
  // both in turn.
  let last = Promise.resolve();
  process.on('message', (m) => { last = last.then(() => answer(m)); });
  const answer = async (m) => {
    try {
      const value = m.load ? await load(m.load) : await write(m);
      process.send({ id: m.id, value });
    } catch (e) {
      // One that failed (the computer slept, the driver was reset) is not asked
      // again: the next recording starts a new one.
      process.send({ id: m.id, error: String((e && e.message) || e).slice(0, 300) }, () => end(0));
    }
  };
}

module.exports = { reason, wav };
