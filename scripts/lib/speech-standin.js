'use strict';

// For tests of speaking (lib/speech.js): an "engine" and models of a few bytes,
// served from this computer, so that nothing is downloaded and no memory taken.
// The engine is real as a package (a .tgz with two modules); what it "hears" is
// how long the sound is and which names it was given.
//
//   const s = await standIn({ kinds })  -> { engine, models, sample, probe, asked, state, fetch, close }

const crypto = require('crypto');
const http = require('http');
const zlib = require('zlib');

const sum = (kind, enc, b) => crypto.createHash(kind).update(b).digest(enc);

function tgz(files) {
  const parts = [];
  for (const [name, text, type = '0'] of files) {
    const data = Buffer.from(text), h = Buffer.alloc(512);
    h.write(name, 0); h.write('0000644\0', 100); h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write(type, 156); h.write('ustar\0', 257);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

const API = `
const fs = require('fs');
exports.OfflineRecognizer = class {
  constructor(c) {
    this.kind = fs.readFileSync(c.modelConfig.tokens, 'utf8');
    if (this.kind === 'broken') throw new Error('this model is broken');
    this.words = c.decodingMethod === 'modified_beam_search';
  }
  createStream(words) { return { words, acceptWaveform({ samples, sampleRate }) { this.s = (samples.length / sampleRate).toFixed(1); } }; }
  decode(s) { if (this.kind === 'crash' && s.s !== '1.0') process.exit(3); if (this.kind === 'slow') { const t = Date.now() + 700; while (Date.now() < t); } }
  getResult(s) { return { text: this.kind === 'deaf' ? 'mumble' : 'hello country ' + s.s + (s.words ? ' [' + s.words + ']' : '') }; }
};`;

async function standIn({ kinds = ['good', 'small'] } = {}) {
  const served = new Map(); // path -> bytes
  const asked = [];
  const state = { busy: 0, drop: 0, hold: null, spoil: null };
  const server = http.createServer(async (req, res) => {
    asked.push(`${req.url} ${req.headers.range || ''}`.trim());
    let body = served.get(req.url);
    if (!body) { res.writeHead(404); res.end(); return; }
    if (state.busy > 0) { state.busy--; res.writeHead(429); res.end(); return; }
    if (state.spoil === req.url) body = Buffer.alloc(body.length, 120);
    const from = +((/^bytes=(\d+)-/.exec(req.headers.range || '') || [])[1] || 0);
    res.writeHead(from ? 206 : 200, { 'content-length': body.length - from });
    // A connection that is cut half-way; one that stays open.
    if (state.drop > 0 && body.length > 10) { state.drop--; res.write(body.subarray(from, from + 5)); setTimeout(() => res.destroy(), 30); return; }
    if (state.hold) { res.write(body.subarray(from, from + 5)); await state.hold; }
    res.end(body.subarray(from + (state.hold ? 5 : 0)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${server.address().port}`;
  const serve = (p, body) => { const b = Buffer.from(body); served.set(p, b); return { url: at + p, size: b.length, b }; };
  const pkg = (name, files) => { const { b, ...f } = serve(`/${name}.tgz`, tgz(files)); return { name, ...f, sha512: sum('sha512', 'base64', b) }; };
  const plain = (name, body) => { const { b, ...f } = serve(`/${name}`, body); return { name, ...f, sha256: sum('sha256', 'hex', b) }; };

  const wav = Buffer.alloc(44 + 32000);
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.round(8000 * Math.sin(i / 9)), i);
  const engine = {
    version: 'test', words: ['KiCad'],
    api: pkg('stand-in-api', [['package/package.json', '{"main":"main.js"}'], ['package/main.js', 'module.exports = require("stand-in-lib");']]),
    platforms: { [`${process.platform}-${process.arch}`]: pkg('stand-in-lib', [['package/index.js', API]]) },
  };
  const models = kinds.map((kind, i) => ({
    id: kind, name: `Model ${kind}`, best: i === 0, words: i === 0, about: 'For tests.', languages: 'English', memory: 1e6, wrong: 5, cost: 4,
    repo: 'x', rev: '0123456789', files: [plain(`tokens-${kind}`, kind), plain(`weights-${kind}`, `weights of ${kind} `.repeat(20))],
    config: { tokens: `./tokens-${kind}` },
  }));
  const probe = { id: 'check', name: 'The check', memory: 1e6, repo: 'x', rev: '0123456789', files: [plain('tokens-check', 'good')], config: { tokens: './tokens-check' } };
  const sample = { ...plain('sample.wav', wav), rate: 16000, says: ['country'] };
  // (Models are asked for at huggingface.co.)
  const fetchHere = (url, opt) => fetch(url.replace(/^https:\/\/huggingface\.co\/x\/resolve\/\w+/, at), opt);
  return { engine, models, sample, probe, asked, state, fetch: fetchHere, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

module.exports = { standIn, tgz, API };
