'use strict';

// Speaking instead of typing: an add-on that is off until someone downloads it.
//
// A page records, this computer writes it down: the recording goes nowhere
// else and is not kept. What does the listening (sherpa-onnx and a speech
// model) is no dependency of Uptelier: it is fetched into a folder of its own
// when the user asks for it in Settings, and only offered where the computer
// has the memory and the disk space.
//
//   status()              what Settings shows: the models, which fit, which are
//                         here, a download in progress
//   install(id)           fetch it (and the engine, once), try it, use it
//   cancel()              stop a download
//   check()               how fast would they be here? Tells before a large
//                         download, with a very small model
//   use(id) / remove(id)
//   setWords(text)        names it should know, one a line
//   warm()                load the model now: someone started to speak
//   transcribe(pcm, rate, hint) -> text
//
// The model runs in a process of its own (speech-worker.js): it holds up to
// a gigabyte or two, which goes back once nobody has spoken for a while, and a
// crash in it is not a crash of the server.
//
// Some models are there a second time, for the computer's NPU (`npu` in
// speech-models.js; speech-npu-worker.js). They have an engine of their own and
// are only shown where there is such an NPU (npu.js).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { fork, execFile } = require('child_process');
const { ENGINE, NPU_ENGINE, MODELS, SAMPLE, PROBE } = require('./speech-models');
const { findNpu } = require('./npu');

const GB = 1e9;
const REST_OF_SYSTEM = 3 * GB; // what a computer needs besides the model
const SPARE_DISK = 1 * GB;     // never fill the disk up
const IDLE_MS = 10 * 60000;
// Between attempts to go on with a download: over five minutes of patience.
const WAITS = [1, 2, 4, 8, 15, 30, 60, 60, 60, 60].map((s) => s * 1000);
const MAX_SECONDS = 300;
const SLOW = 1.5; // times as fast as speech: below this one waits too long
const MAX_WORDS = 200;

const gb = (n) => `${(n / GB).toFixed(n < 9.95 * GB ? 1 : 0)} GB`;
const fail = (status, message) => Object.assign(new Error(message), { status });

// Of the memory there is, what could be had right now. null: can't tell (macOS
// counts what it would give back at once as used).
function freeMemory(platform = process.platform) {
  if (platform === 'linux') {
    try { return +/^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1] * 1024; } catch (_) { return null; }
  }
  return platform === 'win32' ? os.freemem() : null;
}
// A container may have less than the computer.
function totalMemory() {
  const limit = process.constrainedMemory ? process.constrainedMemory() : 0;
  return limit > 0 && limit < os.totalmem() ? limit : os.totalmem();
}
async function freeDisk(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    try { const s = await fs.promises.statfs(d); return s.bavail * s.bsize; } catch (e) {
      if (e.code !== 'ENOENT' || path.dirname(d) === d) return null;
    }
  }
}

// The files of an npm package (a .tgz), by their names in it. Only plain files
// below package/, only in `dir`.
function unpack(tgz, dir) {
  const tar = zlib.gunzipSync(tgz);
  for (let at = 0; at + 512 <= tar.length;) {
    const str = (a, n) => tar.toString('utf8', at + a, at + a + n).replace(/\0[\s\S]*$/, '');
    const name = str(0, 100);
    if (!name) break;
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const type = str(156, 1) || '0';
    const full = str(345, 155) && str(257, 5) === 'ustar' ? `${str(345, 155)}/${name}` : name;
    at += 512;
    if (type === '0') {
      const rel = full.replace(/^[^/]+\//, '');
      const to = path.resolve(dir, rel);
      if (!to.startsWith(path.resolve(dir) + path.sep)) throw new Error(`Unexpected file in the package: ${full}`);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, tar.subarray(at, at + size));
    }
    at += Math.ceil(size / 512) * 512;
  }
}

// One phrase a line; "/" and ":" mean something to the engine.
function cleanWords(text) {
  const out = [];
  for (const line of String(text || '').split(/[\n,]/)) {
    const w = line.replace(/[/:\0-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (w && !out.includes(w)) out.push(w);
  }
  return out.slice(0, MAX_WORDS);
}

class Speech {
  constructor({ dir, off = false, models = MODELS, engine = ENGINE, npuEngine = NPU_ENGINE, npu = findNpu, sample = SAMPLE, probe = PROBE, platform = process.platform, arch = process.arch,
    fetch = globalThis.fetch, total = totalMemory, free = freeMemory, disk = freeDisk, idleMs = IDLE_MS, waits = WAITS, worker = path.join(__dirname, 'speech-worker.js'), npuWorker = path.join(__dirname, 'speech-npu-worker.js') }) {
    Object.assign(this, { dir, off, models, engine, npuEngine, npu, sample, probe, fetch, total, free, disk, idleMs, waits, workerFile: worker, npuWorkerFile: npuWorker });
    this.lib = engine.platforms[`${platform}-${arch}`] || null;
    this.where = `${platform}-${arch}`;
    this.job = null;     // the download: { id, done, total, abort, step }
    this.error = null;   // why the last one failed: { id, message }
    this.worker = null;  // { id, child, ready, waiting, seq, idle }
    try { this.set = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) || {}; } catch (_) { this.set = {}; }
  }

  save(change) {
    Object.assign(this.set, change);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = path.join(this.dir, 'settings.json');
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(this.set, null, 2), { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
  }

  model(id) {
    const m = this.models.find((x) => x.id === id);
    if (!m) throw fail(404, 'No such speech model');
    return m;
  }
  engineDir(m) { return path.join(this.dir, m.npu ? `engine-npu-${this.npuEngine.version}` : `engine-${this.engine.version}`); }
  engineSize(m) { return this.sample.size + (m.npu ? this.npuEngine.package.size : this.engine.api.size + this.lib.size); }
  modelDir(m) { return path.join(this.dir, 'models', `${m.id}-${m.rev.slice(0, 7)}`); }
  has(m) { return fs.existsSync(this.modelDir(m)) && fs.existsSync(this.engineDir(m)); }
  current() { const m = this.models.find((x) => x.id === this.set.model); return m && this.lib && !this.off && this.has(m) && (!m.npu || this.npu()) ? m : null; }
  toFetch(m) {
    return (fs.existsSync(this.modelDir(m)) ? 0 : m.files.reduce((n, f) => n + f.size, 0))
      + (fs.existsSync(this.engineDir(m)) || !this.lib ? 0 : this.engineSize(m));
  }

  // Why a model can't be had on this computer, or null.
  unfit(m, disk) {
    if (m.npu) { const n = this.npu(); if (!n || n.why) return n ? n.why : 'This computer has no NPU it can run on.'; }
    const total = this.total();
    // (A computer sold with 8 GB says a little less.)
    if (total * 1.07 < m.memory + REST_OF_SYSTEM) return `Needs a computer with ${Math.ceil((m.memory + REST_OF_SYSTEM) / GB)} GB of memory; this one has ${gb(total)}.`;
    const need = this.toFetch(m);
    // (The engine is unpacked beside its package.)
    if (need && disk !== null && disk < need * 1.1 + SPARE_DISK) return `Needs ${gb(need * 1.1 + SPARE_DISK)} of free disk space; there is ${gb(disk)}.`;
    return null;
  }

  // How many times as fast as speech a model is here: as it was measured, else
  // by the check. The one to recommend: of those that fit and keep up with
  // speech, the one that gets the most words right.
  speeds(m) {
    const { speed = {}, probe } = this.set;
    return { speed: speed[m.id] || null, guess: speed[m.id] || !probe || !m.cost ? null : +(probe / m.cost).toFixed(1) };
  }
  recommended(disk) {
    const fit = this.models.filter((m) => !this.unfit(m, disk));
    const quick = fit.filter((m) => { const { speed, guess } = this.speeds(m); return (speed || guess || SLOW) >= SLOW; });
    return quick.sort((a, b) => a.wrong - b.wrong)[0] || null;
  }

  // What the page needs to know to show the microphone, without a look at the disk space.
  ready() { const m = this.current(); return m ? { ready: true, model: m.id, name: m.name, maxSeconds: MAX_SECONDS } : { ready: false }; }

  async status() {
    if (this.off) return { off: true };
    if (!this.lib) return { unsupported: `There is no speech engine for this kind of computer (${this.where}).` };
    const disk = await this.disk(this.dir);
    const now = this.current();
    const npu = this.npu();
    const best = this.recommended(disk);
    const j = this.job;
    return {
      ...this.ready(),
      memory: this.total(), disk,
      models: this.models.filter((m) => !m.npu || npu).map((m) => ({
        id: m.id, name: m.name, about: m.about, languages: m.languages, words: !!m.words, best: m === best,
        memory: m.memory, wrong: m.wrong, size: m.files.reduce((n, f) => n + f.size, 0),
        installed: this.has(m), used: now === m, unfit: this.unfit(m, disk),
        ...this.speeds(m),
      })),
      slow: SLOW,
      check: { size: this.toFetch(this.probe), done: !!this.set.probe, unfit: this.unfit(this.probe, disk) },
      job: j ? { id: j.id, done: j.done, total: j.total, step: j.step } : null,
      error: this.error,
      words: this.set.words || '',
    };
  }

  // ---- getting it ----

  // To a file, checked while it comes in. A connection that drops goes on where
  // it was.
  async download({ url, size, sha256, sha512 }, to, job) {
    const hash = crypto.createHash(sha512 ? 'sha512' : 'sha256');
    const out = await fs.promises.open(to, 'w', 0o600);
    let got = 0;
    try {
      for (let tries = 0; got < size; tries++) {
        const before = got;
        try {
          const r = await this.fetch(url, { signal: job.abort.signal, redirect: 'follow', headers: got ? { range: `bytes=${got}-` } : {} });
          if (!r.ok || (got && r.status !== 206)) {
            // (429: asked too often from this address, which passes in a few minutes.)
            throw Object.assign(new Error(`${new URL(url).hostname} answered ${r.status}`), { final: r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 408 });
          }
          for await (const chunk of r.body) {
            if (got + chunk.length > size) throw Object.assign(new Error('it is larger than it should be'), { final: true });
            await out.write(chunk);
            hash.update(chunk);
            got += chunk.length;
            job.done += chunk.length;
          }
          if (got < size) throw new Error('the connection was cut');
        } catch (e) {
          if (job.abort.signal.aborted) throw fail(499, 'Cancelled');
          if (got > before) tries = 0;
          if (e.final || tries >= this.waits.length) throw fail(502, `Couldn't download ${path.basename(new URL(url).pathname)}: ${(e.cause && e.cause.code) || e.message}`);
          job.step = 'wait';
          await new Promise((r) => { const t = setTimeout(r, this.waits[tries]); job.abort.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
          if (job.abort.signal.aborted) throw fail(499, 'Cancelled');
          job.step = 'download';
        }
      }
    } finally { await out.close(); }
    if (hash.digest(sha512 ? 'base64' : 'hex') !== (sha512 || sha256)) throw fail(502, `${path.basename(to)} is not the file it should be. Nothing was installed.`);
  }

  // A folder is there as a whole or not at all.
  async place(dir, fill) {
    if (fs.existsSync(dir)) return;
    const part = `${dir}.part`;
    await fs.promises.rm(part, { recursive: true, force: true });
    await fs.promises.mkdir(part, { recursive: true, mode: 0o700 });
    try {
      await fill(part);
      await fs.promises.rename(part, dir);
    } catch (e) {
      await fs.promises.rm(part, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      throw e;
    }
  }

  async fetchAll(m, job) {
    await this.place(this.engineDir(m), async (part) => {
      if (m.npu) {
        const tgz = path.join(part, 'engine.tgz');
        await this.download(this.npuEngine.package, tgz, job);
        await new Promise((resolve, reject) => execFile('tar', ['-xzf', tgz, '-C', part, '--no-same-owner', ...this.npuEngine.take],
          (e, _, err) => (e ? reject(new Error(`Can't unpack the engine: ${(err || e.message).trim().slice(-200)}`)) : resolve())));
        await fs.promises.rm(tgz);
      } else for (const p of [this.engine.api, this.lib]) {
        const tgz = path.join(part, `${p.name}.tgz`);
        await this.download(p, tgz, job);
        unpack(await fs.promises.readFile(tgz), path.join(part, 'node_modules', p.name));
        await fs.promises.rm(tgz);
      }
      await this.download(this.sample, path.join(part, 'sample.wav'), job);
    });
    await this.place(this.modelDir(m), async (part) => {
      for (const f of m.files) {
        const to = path.join(part, f.name);
        await fs.promises.mkdir(path.dirname(to), { recursive: true });
        await this.download({ ...f, url: `https://huggingface.co/${f.repo || m.repo}/resolve/${f.rev || m.rev}/${f.path || f.name}` }, to, job);
      }
    });
  }

  // Starts it; status() tells how it goes.
  async install(id) {
    const m = this.model(id);
    const before = this.set.model;
    return this.begin(m, async () => {
      this.save({ model: id });
      await this.tryOut(m);
    }, () => { if (this.set.model === id && before !== id) this.save({ model: before }); });
  }

  // The same with the small model of the check, which is not kept.
  check() {
    const m = this.probe;
    return this.begin(m, async () => {
      const w = this.spawn(m);
      try {
        await w.ready;
        const { pcm, seconds } = await this.sampleSound(m);
        // The first time is slower. Of the others the middle one: the quickest
        // promises too much.
        const took = [];
        for (let i = 0; i < 8; i++) {
          const t = process.hrtime.bigint();
          this.understood(await w.ask({ pcm, rate: this.sample.rate, words: [] }, 60000));
          if (i) took.push(Number(process.hrtime.bigint() - t) / 1e9);
        }
        this.save({ probe: +(seconds / took.sort((a, b) => a - b)[3]).toFixed(1) });
      } finally { await this.end(w); }
    }, () => {}, () => fs.promises.rm(this.modelDir(m), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  }

  async begin(m, then, undo, last = () => {}) {
    const id = m.id;
    if (this.off || !this.lib) throw fail(409, 'Speaking is not available here');
    if (this.job) throw fail(409, 'Another download is under way');
    const total = this.toFetch(m);
    const job = this.job = { id, done: 0, total, abort: new AbortController(), step: 'download' };
    this.error = null;
    try {
      const why = this.unfit(m, await this.disk(this.dir));
      if (why) throw fail(409, why);
    } catch (e) { this.job = null; throw e; }
    job.finished = (async () => {
      try {
        await this.fetchAll(m, job);
        if (job.abort.signal.aborted) throw fail(499, 'Cancelled');
        job.step = 'try';
        await then();
      } catch (e) {
        undo();
        this.error = e.status === 499 ? null : { id, message: e.message };
        if (e.status !== 499) console.error(`Speech model ${id}: ${e.message}`);
      } finally {
        await Promise.resolve(last()).catch(() => {});
        this.job = null;
      }
    })();
  }
  cancel() { if (this.job && this.job.step !== 'try') this.job.abort.abort(); }

  // Does it work here, and how fast? A sentence whose words are known.
  async sampleSound(m) {
    const pcm = (await fs.promises.readFile(path.join(this.engineDir(m), 'sample.wav'))).subarray(44);
    return { pcm, seconds: pcm.length / 2 / this.sample.rate };
  }
  understood(text) {
    const heard = text.toLowerCase();
    if (!this.sample.says.some((w) => heard.includes(w))) throw fail(500, 'The speech model runs here but does not understand its test sentence.');
  }
  async tryOut(m) {
    const { pcm, seconds } = await this.sampleSound(m);
    await this.warm();
    const t = process.hrtime.bigint();
    const text = await this.transcribe(pcm, this.sample.rate);
    const took = Number(process.hrtime.bigint() - t) / 1e9;
    this.understood(text);
    this.save({ speed: { ...this.set.speed, [m.id]: +(seconds / took).toFixed(1) } });
  }

  use(id) {
    const m = this.model(id);
    if (!this.has(m)) throw fail(409, 'That speech model is not downloaded');
    if (this.set.model !== id) this.stop();
    this.save({ model: id });
  }

  async remove(id) {
    const m = this.model(id);
    if (this.job && this.job.id === id) throw fail(409, 'It is being downloaded');
    if (this.worker && this.worker.id === id) await this.stop();
    await fs.promises.rm(this.modelDir(m), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    const left = this.models.find((x) => this.has(x));
    if (this.set.model === id) this.save({ model: left ? left.id : null });
    if (!left) await this.stop();
    // An engine goes with the last model that needs it.
    if (!this.job && !this.models.some((x) => !x.npu === !m.npu && this.has(x))) {
      await fs.promises.rm(this.engineDir(m), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  setWords(text) { this.save({ words: cleanWords(text).join('\n') }); }

  // ---- using it ----

  start() {
    const m = this.current();
    if (!m) throw fail(409, 'No speech model is set up. See Settings.');
    if (this.worker && this.worker.id === m.id) return this.worker;
    this.stop();
    this.worker = this.spawn(m);
    return this.worker;
  }
  // The process, with the model loaded into it: { id, ready, ask(), gone }
  spawn(m) {
    const free = this.free();
    if (free !== null && free < m.memory) throw fail(503, `Not enough free memory for the speech model just now: it needs ${gb(m.memory)}, ${gb(free)} is free.`);
    const npu = m.npu && this.npu();
    if (m.npu && (!npu || npu.why)) throw fail(503, npu ? npu.why : 'The NPU this speech model runs on is not there.');
    const child = fork(m.npu ? this.npuWorkerFile : this.workerFile, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [], windowsHide: true });
    const w = { id: m.id, child, waiting: new Map(), seq: 0, idle: null, said: '' };
    child.stderr.on('data', (d) => { w.said = (w.said + d).slice(-2000); });
    const over = (why) => {
      if (this.worker === w) this.worker = null;
      clearTimeout(w.idle);
      for (const x of w.waiting.values()) x.reject(fail(500, why));
      w.waiting.clear();
    };
    child.on('error', (e) => over(`The speech model can't be started: ${e.message}`));
    w.gone = new Promise((r) => child.on('exit', (code, sig) => {
      if (code || (sig && !w.stopped)) console.error(`Speech model ended (${sig || code}): ${w.said.trim().split('\n').slice(-3).join(' | ')}`);
      over('The speech model stopped unexpectedly.');
      r();
    }));
    child.on('message', ({ id, error, value }) => {
      const x = w.waiting.get(id);
      if (!x) return;
      w.waiting.delete(id);
      if (error) x.reject(fail(500, error)); else x.resolve(value);
    });
    w.ask = (msg, ms) => new Promise((resolve, reject) => {
      const id = ++w.seq;
      clearTimeout(w.idle);
      const t = setTimeout(() => { w.waiting.delete(id); reject(fail(504, 'The speech model took too long.')); this.end(w); }, ms);
      const done = (f) => (v) => {
        clearTimeout(t);
        if (!w.waiting.size && this.worker === w) { w.idle = setTimeout(() => this.stop(), this.idleMs); w.idle.unref(); }
        f(v);
      };
      w.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      child.send({ id, ...msg }, (e) => { const x = e && w.waiting.get(id); if (x) { w.waiting.delete(id); x.reject(fail(500, 'The speech model stopped unexpectedly.')); } });
    });
    w.ready = w.ask({ load: m.npu ? { engine: this.engineDir(m), dir: this.modelDir(m), tag: m.npu } : {
      engine: path.join(this.engineDir(m), 'node_modules', this.engine.api.name),
      dir: this.modelDir(m), config: m.config, words: !!m.words,
      threads: Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))),
    } }, 120000);
    w.ready.catch(() => {});
    return w;
  }
  stop() {
    return this.worker ? this.end(this.worker) : Promise.resolve();
  }
  end(w) {
    if (this.worker === w) this.worker = null;
    w.stopped = true;
    clearTimeout(w.idle);
    w.child.kill();
    return w.gone;
  }

  warm() { return this.start().ready; }

  // pcm: 16-bit samples, one channel. hint: a name or two that may well be said.
  async transcribe(pcm, rate, hint) {
    if (!(rate >= 8000 && rate <= 96000)) throw fail(400, 'Bad sample rate');
    if (!pcm || pcm.length < 2) return '';
    if (pcm.length / 2 / rate > MAX_SECONDS + 5) throw fail(413, 'That recording is too long');
    const w = this.start();
    await w.ready;
    const words = cleanWords([...this.engine.words, this.set.words || '', hint || ''].join('\n'));
    return w.ask({ pcm: Buffer.from(pcm), rate, words }, 60000 + (pcm.length / 2 / rate) * 3000);
  }
}

module.exports = { Speech, unpack, cleanWords, freeMemory, totalMemory, freeDisk, MAX_SECONDS };
