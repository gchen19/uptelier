#!/usr/bin/env node
'use strict';

// Does speaking really work on this computer? With the real engine and a real
// model, which the test suites don't use (they have a stand-in of a few bytes).
//
//   node scripts/speech-check.js                    the smallest model
//   node scripts/speech-check.js --model=parakeet-v3,canary-180m
//   node scripts/speech-check.js --model=all        2 GB to download
//   --dir=FOLDER    where the downloads are kept for the next time
//                   (~/.cache/uptelier-speech-check; the models of the app
//                   itself are not touched)
//
// Fetches what is missing, times this computer as Settings does ("Check this
// computer"), then lets each model write down recordings of people whose words
// are known. Ends with an error if too many are wrong, or if it is slower than
// one can wait for. Needs no npm install. CI: .github/workflows/speech.yml

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Speech } = require('../lib/speech');
const { MODELS } = require('../lib/speech-models');

const MOST_WRONG = 5; // of 100 words, over all the recordings
const SLOWEST = 1.5;   // times as fast as speech

// Read aloud from a book (LibriSpeech, CC-BY-4.0); the last at a telephone's rate.
const AT = 'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base.en/resolve/59eea950fc76df2453efb57e6c0fd334548e8ffe/test_wavs';
const RECORDINGS = [
  { name: 'short', url: `${AT}/0.wav`, size: 212044, sha256: '6bc58a4efdf20daac252b6b1502632601a71efe0308f6757dc1eda34891a7e4f',
    says: 'after early nightfall the yellow lamps would light up here and there the squalid quarter of the brothels' },
  { name: 'long', url: `${AT}/1.wav`, size: 534924, sha256: '5143a6ba93c4b274e2c4ac22deb75c2c48936c853f0519add1de828b6c79cc5a',
    says: 'god as a direct consequence of the sin which man thus punished had given her a lovely child whose place was on that same dishonoured bosom to connect her parent for ever with the race and descent of mortals and to be finally a blessed soul in heaven' },
  { name: '8 kHz', url: `${AT}/8k.wav`, size: 77244, sha256: 'f6f3c8b33e2534cdc154fe773ad2750f1f6a2ca5096179cdf037ae782456613e',
    says: 'yet these thoughts affected hester prynne less with hope than apprehension' },
];

const words = (s) => s.toLowerCase().replace(/dishonored/g, 'dishonoured').replace(/\bforever\b/g, 'for ever').replace(/[^a-z' ]+/g, ' ').split(' ').filter(Boolean);

// How many words were left out, put in or mistaken.
function wrong(says, heard) {
  const a = words(says), b = words(heard);
  let row = b.map((_, j) => j + 1); row.unshift(0);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return { wrong: row[b.length], of: a.length };
}

// The sound in a .wav of 16 bits, one channel.
function sound(wav) {
  if (wav.toString('latin1', 36, 40) !== 'data' || wav.readUInt16LE(22) !== 1 || wav.readUInt16LE(34) !== 16) throw new Error('Not the kind of recording it should be');
  return { pcm: wav.subarray(44), rate: wav.readUInt32LE(24) };
}

async function fetched(rec, dir) {
  const file = path.join(dir, `${rec.sha256.slice(0, 12)}.wav`);
  const good = () => { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === rec.sha256; } catch (_) { return false; } };
  if (!good()) await new Speech({ dir }).download(rec, file, { done: 0, abort: new AbortController() });
  return sound(fs.readFileSync(file));
}

// recordings: [{ name, says, pcm, rate }]. Returns what is not as it should be.
async function check(speech, ids, recordings, say) {
  const bad = [];
  const finished = async (what) => {
    await speech.job.finished;
    if (speech.error) throw new Error(`${what}: ${speech.error.message}`);
  };
  await speech.check();
  await finished('Check of this computer');
  say(`This computer: ${speech.set.probe}x as fast as speech with the small model of the check`);
  for (const id of ids) {
    const m = speech.model(id);
    const guess = speech.set.probe / m.cost;
    if (speech.has(m)) speech.use(id); else { await speech.install(id); await finished(m.name); }
    await speech.warm();
    let n = 0, of = 0, seconds = 0, took = 0;
    for (const r of recordings) {
      const t = performance.now();
      const text = await speech.transcribe(r.pcm, r.rate);
      took += (performance.now() - t) / 1000;
      seconds += r.pcm.length / 2 / r.rate;
      const w = wrong(r.says, text);
      n += w.wrong; of += w.of;
      say(`  ${r.name}: ${w.wrong} of ${w.of} words wrong${w.wrong ? ` - ${text}` : ''}`);
    }
    const nothing = await speech.transcribe(Buffer.alloc(3 * 32000), 16000);
    const share = 100 * n / of, speed = seconds / took;
    say(`${m.name}: ${share.toFixed(1)}% of words wrong, ${speed.toFixed(1)}x as fast as speech (the check says ${guess.toFixed(1)}x)`);
    if (share > MOST_WRONG) bad.push(`${m.name}: ${share.toFixed(1)}% of words wrong; at most ${MOST_WRONG}% are expected`);
    if (speed < SLOWEST) bad.push(`${m.name}: ${speed.toFixed(1)}x as fast as speech; at least ${SLOWEST}x is needed`);
    if (nothing) bad.push(`${m.name}: hears "${nothing}" in silence`);
  }
  await speech.stop();
  return bad;
}

// The downloads of before the new name are as good.
function cacheDir() {
  const [now, before] = ['uptelier', 'hearthbay'].map((n) => path.join(os.homedir(), '.cache', `${n}-speech-check`));
  return !fs.existsSync(now) && fs.existsSync(before) ? before : now;
}

async function main() {
  const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').slice(name.length + 3);
  const dir = path.resolve(arg('dir') || cacheDir());
  const small = [...MODELS].sort((a, b) => a.memory - b.memory)[0].id;
  const ids = arg('model') === 'all' ? MODELS.map((m) => m.id) : (arg('model') || small).split(',');
  fs.mkdirSync(dir, { recursive: true });
  console.log(`${process.platform}-${process.arch}, ${os.cpus().length} x ${(os.cpus()[0] || {}).model}, ${(os.totalmem() / 1e9).toFixed(0)} GB, Node ${process.version}`);
  const recs = [];
  for (const r of RECORDINGS) recs.push({ ...r, ...await fetched(r, dir) });
  // Longer than a model takes at once: it has to be cut, and not in a word.
  const [a, b] = recs;
  recs.push({ name: 'cut in pieces', rate: a.rate, pcm: Buffer.concat([b.pcm, a.pcm, b.pcm]), says: [b.says, a.says, b.says].join(' ') });
  const bad = await check(new Speech({ dir }), ids, recs, (s) => console.log(s));
  for (const x of bad) console.error(`FAILED ${x}`);
  if (!bad.length) console.log('Speaking works on this computer.');
  return bad.length ? 1 : 0;
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { console.error(`FAILED ${e.message}`); process.exit(1); });

module.exports = { check, wrong, sound };
