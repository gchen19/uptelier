'use strict';

// Holds the speech model, for lib/speech.js. A process of its own; ends with
// the server.
//
//   { id, load: { engine, dir, config, words, threads } }  -> { id }
//   { id, pcm, rate, words }                               -> { id, value: text }

const path = require('path');

const CHUNK_S = 28; // the models are made for up to about half a minute
let so, rec, biased;

// Where to cut a long recording: the quietest tenth of a second in the last
// third of each piece, so that no word is cut in two.
function pieces(x, rate) {
  const out = [];
  const max = CHUNK_S * rate, step = Math.floor(rate / 10);
  let at = 0;
  while (x.length - at > max) {
    let best = at + max, low = Infinity;
    for (let i = at + Math.floor(max * 0.6); i + step <= at + max; i += step) {
      let e = 0;
      for (let k = i; k < i + step; k++) e += x[k] * x[k];
      if (e < low) { low = e; best = i + (step >> 1); }
    }
    out.push(x.subarray(at, best));
    at = best;
  }
  out.push(x.subarray(at));
  return out;
}

// Some models make words up when nobody speaks.
function silent(x) {
  let e = 0;
  for (let i = 0; i < x.length; i++) e += x[i] * x[i];
  return Math.sqrt(e / Math.max(1, x.length)) < 0.0006;
}

// Cut off in the middle of a word, some models say the last one again and again.
// (Nobody says the same thing five times on end; if they do, once will do.)
function unloop(text) {
  return text.replace(/(\S+(?: \S+){0,5}?)(?: \1){4,}(?=\s|$)/g, '$1');
}

function load({ engine, dir, config, words, threads }) {
  so = require(engine);
  // The paths in the model's settings are names in its folder.
  const paths = (v) => (typeof v === 'string' && v.startsWith('./') ? path.join(dir, v)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, y]) => [k, paths(y)])) : v);
  biased = words;
  rec = new so.OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { ...paths(config), numThreads: threads, provider: 'cpu', debug: 0 },
    // (Without the penalty for "nothing said", the search that takes names drops
    // whole phrases now and then.)
    ...(words ? { decodingMethod: 'modified_beam_search', maxActivePaths: 4, hotwordsScore: 1.5, blankPenalty: 1 } : {}),
  });
}

async function write({ pcm, rate, words }) {
  const n = pcm.length >> 1;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = pcm.readInt16LE(i * 2) / 32768;
  const out = [];
  for (const samples of pieces(x, rate)) {
    if (samples.length < rate / 10 || silent(samples)) continue;
    const s = biased && words.length ? rec.createStream(words.join('/')) : rec.createStream();
    s.acceptWaveform({ sampleRate: rate, samples });
    rec.decode(s);
    out.push(rec.getResult(s).text.trim());
  }
  return unloop(out.filter(Boolean).join(' '));
}

if (require.main === module) {
  process.on('disconnect', () => process.exit(0));
  process.on('message', async (m) => {
    try {
      const value = m.load ? load(m.load) : await write(m);
      process.send({ id: m.id, value });
    } catch (e) { process.send({ id: m.id, error: String((e && e.message) || e).slice(0, 300) }); }
  });
}

module.exports = { pieces, silent, unloop };
